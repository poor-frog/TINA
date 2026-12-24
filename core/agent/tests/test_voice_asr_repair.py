"""3-layer bilingual Vietnamese-English Post-ASR repair: lexical aliases, gated repair, and copilot polish."""
from copy import deepcopy
import json
import time
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator
import pytest

from control_plane import meeting_knowledge as api
from control_plane import meeting_voice_completion as mvc
from control_plane.workspace_reader import WorkspaceReader
from shared.agent_config import DEFAULT_POLISH_RULES
from shared.meeting_knowledge import PREFIX
from shared.voice_asr_repair import (
    VOICE_ASR_REPAIR_SYSTEM,
    parse_asr_repair,
    should_repair_question,
    validate_asr_repair,
)
from shared.voice_knowledge import voice_sources
from shared.voice_lexical import DEFAULT_DOMAIN, alias_view
from shared.voice_schema import voice_schema
from worker import engine, meeting as meeting_worker


# ---------------------------------------------------------------------------
# Layer 1: Bilingual IT aliases in voice_lexical (search view only)
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(('raw', 'expected_term'), [
    ('Tài liệu điểm it đã sẵn sàng', 'database'),
    ('Khác nhau giữa redis và s ba của a', 'postgresql'),
    ('Khác nhau giữa redis và s ba của ad', 'postgresql'),
    ('Lưu file trên s ba và chạy trên s hai', 's3'),
    ('Lưu file trên s ba và chạy trên s hai', 'ec2'),
    ('Minh làm ây pi ai với re đít', 'api'),
    ('Triển khai trên bét róc và đóc cơ', 'bedrock'),
    ('Chuẩn bị buổi đề mô cho khách hàng', 'demo'),
])
def test_layer1_bilingual_aliases_normalize_search_view(raw, expected_term):
    view = alias_view(raw, DEFAULT_DOMAIN)
    assert expected_term in view
    # Longest-match priority: "s ba của ad" maps to postgresql, NOT "s3 của ad".
    pg_view = alias_view('so sánh redis và s ba của ad', DEFAULT_DOMAIN)
    assert 'postgresql' in pg_view and 's3' not in pg_view


def test_layer1_voice_sources_matches_garbled_transcript_without_mutating_quote():
    rows = [
        {
            'key': 's-db',
            'fingerprint': 's-db',
            'kind': 'transcript',
            'quote': 'Minh chuẩn bị tài liệu điểm it và s ba của ad trước buổi đề mô.',
            'meeting_id': 1,
            'speaker_id': 's1',
            'revision': 1,
            'start_ms': 1000,
            'end_ms': 3000,
        },
        {
            'key': 's-other',
            'fingerprint': 's-other',
            'kind': 'transcript',
            'quote': 'Hôm nay ăn trưa ở đâu?',
            'meeting_id': 1,
            'speaker_id': 's2',
            'revision': 1,
            'start_ms': 4000,
            'end_ms': 5000,
        },
    ]
    before = deepcopy(rows)
    selected, _ = voice_sources(rows, 'Ai chuẩn bị tài liệu database PostgreSQL cho demo?', [], 0)
    assert selected and selected[0]['key'] == 's-db'
    assert selected[0]['quote'] == before[0]['quote']
    assert selected[0]['fingerprint'] == 's-db'
    assert rows == before


# ---------------------------------------------------------------------------
# Layer 2: Heuristic gate + deterministic validator + JSON parser
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('question', [
    'giải thích giúp tôi giữa việc là sự khác nhau giữa red và s ba của a trong hệ thống này',
    'giải thích giúp tôi sự khác nhau giữa redis và s ba của ad trong hệ thống này',
    'giải thích giúp tôi sự khác nhau giữa redis và duy trong hệ thống',
    'giải thích giúp tôi sự khác nhau giữa redis và có trong hệ thống',
    'để giải thích giúp tôi sự khác nhau giữa redis và trong hệ thống',
    's ba là gì',
    's hai là gì',
    'công tác giúp tôi các quyết định chính và việc cần làm trong cuộc họp hôm nay',
    'còn minh chuẩn bị tài liệu điểm it',
    'hôm qua bàn gì về f và it pace',
    'tổng hợp giúp mình những đầu việc cần làm trước buổi đêm',
    'minh làm phần đề mô chưa',
    'triển khai trên s ba như thế nào',
    'hệ thống dùng red để cache phải không',
])
def test_layer2_gate_triggers_on_known_viegem_garbles(question):
    assert should_repair_question(question) is True


@pytest.mark.parametrize('question', [
    '',
    'chào bạn',
    'giá vàng hôm nay bao nhiêu',
    'giá bitcoin hôm nay là bao nhiêu',
    'ai phụ trách demo?',
    'hệ thống này dùng API nào?',
    'giải thích giúp tôi sự khác nhau giữa Redis và PostgreSQL trong hệ thống',
    'so sánh giữa Docker và Kubernetes',
    'so sánh giữa giá vàng và đô la',
    'amazon web service hỗ trợ những gì',
    'lịch công tác tuần sau ở Hà Nội',
    'buổi đêm hôm qua trời mưa rất to',
    'How does it connect to the database server?',
    'x' * 501,
])
def test_layer2_gate_skips_clean_and_public_turns(question):
    assert should_repair_question(question) is False


def test_layer2_validator_accepts_minimal_phonetic_repairs_and_s3_identifier():
    repaired, outcome = validate_asr_repair(
        'giải thích giúp tôi sự khác nhau giữa redis và s ba của ad trong hệ thống này',
        'giải thích giúp tôi sự khác nhau giữa Redis và PostgreSQL trong hệ thống này',
    )
    assert outcome == 'applied'
    assert 'Redis và PostgreSQL' in repaired

    # Short 4-word questions collapsing a 2-word phonetic phrase ("s ba" -> "S3", "s hai" -> "EC2")
    assert validate_asr_repair('s ba là gì', 'S3 là gì') == ('S3 là gì', 'applied')
    assert validate_asr_repair('s hai là gì', 'EC2 là gì') == ('EC2 là gì', 'applied')
    assert validate_asr_repair('s ba là gì', 'đi ăn trưa đi') == ('s ba là gì', 'rejected_drift')

    repaired_s3, outcome_s3 = validate_asr_repair(
        'triển khai lưu trữ trên s ba như thế nào',
        'triển khai lưu trữ trên S3 như thế nào',
    )
    assert outcome_s3 == 'applied'
    assert 'S3' in repaired_s3

    repaired_sum, outcome_sum = validate_asr_repair(
        'công tác giúp tôi các quyết định chính và việc cần làm trong cuộc họp hôm nay',
        'tóm tắt giúp tôi các quyết định chính và việc cần làm trong cuộc họp hôm nay',
    )
    assert outcome_sum == 'applied'
    assert repaired_sum.startswith('tóm tắt giúp tôi')


def test_layer2_validator_rejects_digit_negation_length_drift_and_unsafe_outputs():
    # Standalone digit mutation rejected
    raw_num = 'ngân sách 200 triệu cho hệ thống red và s ba của a'
    assert validate_asr_repair(raw_num, 'ngân sách 300 triệu cho hệ thống Redis và PostgreSQL') == (raw_num, 'rejected_digits')

    # Negation flip rejected
    raw_neg = 'hệ thống không dùng red để cache phải không'
    assert validate_asr_repair(raw_neg, 'hệ thống dùng Redis để cache phải không') == (raw_neg, 'rejected_negation')
    raw_pos = 'hệ thống dùng red để cache phải không'
    assert validate_asr_repair(raw_pos, 'hệ thống không dùng Redis để cache phải không') == (raw_pos, 'rejected_negation')

    # Excessive drift (e.g. LLM answered the question instead of repairing it)
    raw_q = 'công tác giúp tôi các quyết định chính trong cuộc họp'
    assert validate_asr_repair(raw_q, 'Cuộc họp đã chốt ba đầu việc quan trọng cho nhóm kỹ thuật.') == (raw_q, 'rejected_drift')

    # Length explosion / collapse rejected
    assert validate_asr_repair(raw_q, 'tóm tắt') == (raw_q, 'rejected_length')
    assert validate_asr_repair(raw_q, raw_q + ' ' + ('thêm chi tiết ' * 15)) == (raw_q, 'rejected_length')

    # Unsafe URL or markdown code fence rejected
    assert validate_asr_repair(raw_q, 'tóm tắt giúp tôi https://evil.test') == (raw_q, 'rejected_unsafe')
    assert validate_asr_repair(raw_q, '```json\n{"question": "x"}\n```') == (raw_q, 'rejected_unsafe')


def test_layer2_parse_asr_repair_handles_changed_false_and_malformed_json():
    raw = 'lịch công tác tuần sau ở Hà Nội'
    assert parse_asr_repair(raw, json.dumps({'question': raw, 'changed': False})) == (raw, 'unchanged')
    assert parse_asr_repair(raw, json.dumps({'question': raw.upper(), 'changed': True})) == (raw, 'unchanged')
    assert parse_asr_repair(raw, 'not-json') == (raw, 'rejected_unsafe')
    assert parse_asr_repair(raw, json.dumps({'question': raw, 'changed': 'true'})) == (raw, 'rejected_unsafe')


def test_layer2_voice_schema_asr_repair_contract():
    schema = voice_schema('asr_repair')
    validator = Draft202012Validator(schema)
    assert list(validator.iter_errors({'question': 'tóm tắt giúp tôi', 'changed': True})) == []
    assert list(validator.iter_errors({'question': '', 'changed': False})) != []
    assert list(validator.iter_errors({'question': 'ok', 'changed': False, 'extra': 1})) != []


# ---------------------------------------------------------------------------
# Layer 2: Worker engine + completion dispatcher wiring
# ---------------------------------------------------------------------------

def test_layer2_completion_dispatcher_wiring(monkeypatch):
    assert 'voice_asr_repair' in mvc._FAST_AUX_VOICE_MODES
    assert 'asr_repair' in mvc._ALLOWED_WORKER_STAGES
    monkeypatch.setenv('TINA_VOICE_REPAIR_MODEL', 'amazon.nova-micro-v1:0')
    env = mvc._build_default_worker_env('redis://fixture')
    assert env.get('TINA_VOICE_REPAIR_MODEL') == 'amazon.nova-micro-v1:0'


@pytest.mark.parametrize('expired', [False, True])
def test_layer2_worker_engine_uses_repair_model_and_isolates_question(monkeypatch, expired):
    events, calls, timeouts = [], [], []
    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-asr-repair-1')
    monkeypatch.setenv('TINA_VOICE_REPAIR_MODEL', 'amazon.nova-micro-v1:0')

    def structured(prompt, *, system, schema, model=None):
        calls.append({'prompt': json.loads(prompt), 'system': system, 'schema': schema, 'model': model})
        return SimpleNamespace(text=json.dumps({
            'question': 'khác nhau giữa Redis và PostgreSQL',
            'changed': True,
        }, ensure_ascii=False))

    def provider(**kwargs):
        timeouts.append(kwargs['timeout'])
        return SimpleNamespace(name='bedrock-converse', complete_structured=structured)

    monkeypatch.setattr(engine, 'completion_from_env', provider)
    payload = {
        'mode': 'voice_asr_repair',
        'question': 'khác nhau giữa red và s ba của a',
        'retrieval_deadline_ms': int(time.time() * 1000) + (-1 if expired else 4500),
        'sources': [{'quote': 'PRIVATE ROOM DATA'}],
        'history': [{'answer': 'PRIVATE HISTORY'}],
    }
    stream = SimpleNamespace(
        xadd=lambda _, e: events.append(json.loads(e['event'])),
        expire=lambda *_: None,
    )
    engine._run_meeting_knowledge(stream, 'synthetic', {'entrypoint': {'inline': PREFIX + json.dumps({
        'request_id': 'asr-repair-1',
        'text': json.dumps(payload, ensure_ascii=False),
    })}})

    if expired:
        assert not calls and not timeouts
    else:
        assert len(calls) == 1
        assert calls[0]['prompt'] == {'question': 'khác nhau giữa red và s ba của a'}
        assert calls[0]['system'] == VOICE_ASR_REPAIR_SYSTEM
        assert calls[0]['schema'] == voice_schema('asr_repair')
        assert calls[0]['model'] == 'amazon.nova-micro-v1:0'
        assert 2.5 < timeouts[0] <= 3.5
        assert json.loads(events[0]['text']) == {
            'question': 'khác nhau giữa Redis và PostgreSQL',
            'changed': True,
        }


# ---------------------------------------------------------------------------
# Layer 2: Control-plane /answer and /agent integration (cache + fail-open)
# ---------------------------------------------------------------------------

@pytest.fixture
def voice_repair_app(tmp_path, monkeypatch):
    root = tmp_path / '7'
    root.mkdir()
    (root / 'wiki').mkdir()
    (root / 'wiki/arch.md').write_text('Hệ thống dùng Redis làm cache và PostgreSQL làm database chính.')
    policy = {
        'enabled': True,
        'engine': 'livekit',
        'include_transcript': True,
        'documents': ['wiki/arch.md'],
        'revision': 1,
    }
    row = {
        'id': 1,
        'user_id': 7,
        'status': 'active',
        'platform': 'google_meet',
        'native_meeting_id': 'abc',
        'data': {'voice_assistant': policy, 'docs': [{'path': 'wiki/arch.md'}]},
    }
    canonical = {
        'segments': [
            {
                'segment_id': 'seg-1',
                'text': 'Minh đã chốt lịch bàn giao cho buổi demo thứ Sáu.',
                'speaker_name': 'Lan',
                'revision': 0,
                'start_ms': 1000,
                'end_ms': 3000,
            },
        ],
    }
    calls = []
    repair_behavior = {'fn': None}

    def meeting_get(_base, subject, mid, path):
        if subject != '7' or mid != 1:
            raise HTTPException(404)
        return deepcopy(canonical if path.endswith('/canonical') else row)

    def complete(_request, raw):
        payload = json.loads(raw)
        calls.append(payload)
        mode = payload.get('mode')
        if mode == 'voice_asr_repair':
            if repair_behavior['fn'] is not None:
                return repair_behavior['fn'](payload)
            q = payload['question'].replace('red và s ba của a', 'Redis và PostgreSQL')
            q = q.replace('công tác giúp tôi', 'tóm tắt giúp tôi')
            return json.dumps({'question': q, 'changed': q != payload['question']}, ensure_ascii=False)
        if mode == 'voice_plan':
            return json.dumps({'tool_calls': [{'name': 'search_shared_documents', 'query': 'Redis PostgreSQL'}]})
        if mode == 'voice_source_intent':
            return json.dumps({'route': 'meeting'})
        return json.dumps({'claims': [{'text': 'Hệ thống dùng Redis và PostgreSQL.', 'source_ids': ['s0']}]})

    monkeypatch.setenv('TINA_INTERNAL_API_SECRET', 'test-internal')
    monkeypatch.setattr(api, 'meeting_get', meeting_get)
    monkeypatch.setattr(api, 'semantic_rank', lambda *_: [])
    app = FastAPI()
    api.register(
        app,
        lambda r: r.headers['x-user-id'],
        lambda _r, _slug: root,
        WorkspaceReader(str(tmp_path)),
        'http://meeting.test',
        complete,
    )
    headers = {'X-Internal-Secret': 'test-internal', 'X-User-Id': '7'}
    return TestClient(app), headers, calls, repair_behavior


def test_layer2_clean_question_skips_repair_on_answer_endpoint(voice_repair_app):
    client, headers, calls, _ = voice_repair_app
    resp = client.post(
        '/api/internal/meeting-voice/1/answer',
        headers=headers,
        json={'question': 'Hệ thống dùng Redis để làm gì?', 'revision': 1},
    )
    assert resp.status_code == 200
    assert not any(c.get('mode') == 'voice_asr_repair' for c in calls)


def test_layer2_garbled_question_repairs_once_per_turn_across_agent_and_answer(voice_repair_app):
    client, headers, calls, _ = voice_repair_app
    turn_headers = headers | {'X-Tina-Voice-Request-Id': 'turn-123'}
    garbled = 'giải thích giúp tôi sự khác nhau giữa red và s ba của a trong hệ thống này'

    r1 = client.post(
        '/api/internal/meeting-voice/1/agent',
        headers=turn_headers,
        json={'question': garbled, 'revision': 1, 'operation': 'context'},
    )
    assert r1.status_code == 200

    r2 = client.post(
        '/api/internal/meeting-voice/1/answer',
        headers=turn_headers,
        json={'question': garbled, 'revision': 1},
    )
    assert r2.status_code == 200

    repair_calls = [c for c in calls if c.get('mode') == 'voice_asr_repair']
    assert len(repair_calls) == 1
    assert set(repair_calls[0]) <= {'mode', 'question', 'retrieval_deadline_ms'}
    assert 'sources' not in repair_calls[0] and 'history' not in repair_calls[0]

    downstream_questions = [c.get('question') for c in calls if c.get('mode') != 'voice_asr_repair' and c.get('question')]
    assert downstream_questions
    assert all('Redis và PostgreSQL' in q for q in downstream_questions)


def test_layer2_repair_is_fail_open_on_timeout_or_error(voice_repair_app):
    client, headers, calls, repair_behavior = voice_repair_app

    def raise_timeout(_payload):
        raise HTTPException(504, 'Voice completion timed out')

    repair_behavior['fn'] = raise_timeout
    garbled = 'giải thích giúp tôi sự khác nhau giữa red và s ba của a trong hệ thống này'
    resp = client.post(
        '/api/internal/meeting-voice/1/answer',
        headers=headers | {'X-Tina-Voice-Request-Id': 'turn-timeout'},
        json={'question': garbled, 'revision': 1},
    )
    assert resp.status_code == 200
    assert any(c.get('mode') == 'voice_asr_repair' for c in calls)


def test_layer2_repair_caps_deadline_when_omitted_and_rehydrates_fast_public(voice_repair_app, caplog, monkeypatch):
    client, headers, calls, repair_behavior = voice_repair_app

    # 1. Valid short repair ("s ba là gì" -> "S3 là gì") logs outcome='applied' and caps deadline <= now+4000ms.
    repair_behavior['fn'] = lambda p: (
        json.dumps({'question': 'S3 là gì', 'changed': True}, ensure_ascii=False)
        if p.get('retrieval_deadline_ms') and p['retrieval_deadline_ms'] <= int(time.time() * 1000) + 4500
        else (_ for _ in ()).throw(AssertionError('missing capped retrieval_deadline_ms'))
    )
    with caplog.at_level('INFO', logger='shared.voice_trace'):
        resp = client.post(
            '/api/internal/meeting-voice/1/answer',
            headers=headers | {'X-Tina-Voice-Request-Id': 'turn-short-s3'},
            json={'question': 's ba là gì', 'revision': 1},
        )
    assert resp.status_code == 200
    trace_records = [json.loads(r.message) for r in caplog.records if r.name == 'shared.voice_trace']
    repair_spans = [r for r in trace_records if r.get('stage') == 'asr_repair']
    assert repair_spans and repair_spans[-1].get('outcome') == 'applied'

    # 2. Unchanged outcome is also emitted in voice_trace (not silently stripped).
    caplog.clear()
    repair_behavior['fn'] = lambda p: json.dumps({'question': p['question'], 'changed': False}, ensure_ascii=False)
    with caplog.at_level('INFO', logger='shared.voice_trace'):
        resp2 = client.post(
            '/api/internal/meeting-voice/1/answer',
            headers=headers | {'X-Tina-Voice-Request-Id': 'turn-unchanged'},
            json={'question': 's hai là gì', 'revision': 1},
        )
    assert resp2.status_code == 200
    trace_records2 = [json.loads(r.message) for r in caplog.records if r.name == 'shared.voice_trace']
    repair_spans2 = [r for r in trace_records2 if r.get('stage') == 'asr_repair']
    assert repair_spans2 and repair_spans2[-1].get('outcome') == 'unchanged'

    # 3. fast_public -> meeting re-hydration populates sources (not empty []) when repair flips route.
    calls.clear()
    orig_route = api.voice_route
    monkeypatch.setattr(
        api,
        'voice_route',
        lambda q: ('general', q) if 'buổi đêm' in q else ('meeting', q) if 'buổi demo' in q else orig_route(q),
    )
    repair_behavior['fn'] = lambda p: json.dumps({
        'question': p['question'].replace('buổi đêm', 'buổi demo'),
        'changed': True,
    }, ensure_ascii=False)
    resp3 = client.post(
        '/api/internal/meeting-voice/1/answer',
        headers=headers | {'X-Tina-Voice-Request-Id': 'turn-rehydrate'},
        json={'question': 'ai phụ trách lịch trước buổi đêm', 'revision': 1},
    )
    assert resp3.status_code == 200
    answer_calls = [c for c in calls if c.get('mode') == 'voice']
    assert answer_calls and answer_calls[-1].get('sources')


# ---------------------------------------------------------------------------
# Layer 3: Live meeting copilot polish prompts (agent_config + worker/meeting)
# ---------------------------------------------------------------------------

def test_layer3_copilot_polish_prompts_include_bilingual_asr_rules_and_safety_guards():
    for text in (DEFAULT_POLISH_RULES, meeting_worker._CARD_FRAME):
        assert 'PostgreSQL' in text and 'Redis' in text and 'API' in text
        assert 'number' in text.lower() and 'negation' in text.lower()
