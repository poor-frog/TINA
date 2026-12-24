"""Whole-meeting recaps wait for background stages and never publish partial coverage."""
import json
from concurrent.futures import ThreadPoolExecutor
import threading

import pytest
from fastapi import HTTPException

from control_plane import voice_summary as summary
from shared.voice_summary import wants_summary


def test_stop_ends_the_wait_before_a_running_provider_finishes_and_never_schedules_selection():
    entered,release,finished=threading.Event(),threading.Event(),threading.Event()
    current=[True];modes=[];scope='cancel-wait-test'
    def permit():
        if not current[0]:raise HTTPException(409,'Stopped')
    def complete(payload):
        modes.append(payload['mode']);entered.set();assert release.wait(3)
        return '{"claims":[]}'
    source={'key':'a','kind':'transcript','quote':'Backend dùng PostgreSQL.'}
    with ThreadPoolExecutor(max_workers=1) as caller:
        result=caller.submit(summary.recap,'Tổng hợp quyết định cuộc họp.',[source],scope,complete,current=permit)
        try:
            assert entered.wait(2);current[0]=False
            with pytest.raises(HTTPException) as error:result.result(timeout=1)
            assert error.value.status_code==409 and modes==['voice_summary_map']
        finally:
            with summary._lock:
                jobs=[job for key,(_,job) in summary._cache.items() if key[0]==scope]
            for job in jobs:job.add_done_callback(lambda _:finished.set())
            release.set();assert finished.wait(2)


def test_refined_scope_reaches_map_selection_and_verification_as_one_question():
    question='Tổng hợp quyết định cuộc họp.\nYêu cầu cập nhật: Chỉ lấy phần backend thôi.'
    source={'key':'a','kind':'transcript','quote':'Backend dùng PostgreSQL.'};payloads=[]
    def complete(payload):
        payloads.append(payload)
        assert payload['question']==question
        return '{"claims":[{"text":"Backend dùng PostgreSQL.","source_ids":["s0"]}],"verification":["approved"]}'
    result=summary.recap(question,[source],'refined-scope-test',complete)
    assert wants_summary(question) and result['reason']=='answered'
    assert [p['mode'] for p in payloads]==['voice_summary_map','voice_summary_select','voice_summary_verify']


@pytest.mark.parametrize('question', ['Tổng hợp toàn bộ quyết định trong cuộc họp.',
    'Tóm tắt cuộc họp', 'Summarize the entire meeting', 'Tổng hợp các công việc trong cuộc họp',
    'Tổng hợp những gì tôi đã nói trong cuộc họp này',
    'Tóm tắt lại những điều mọi người đã bàn trong buổi họp',
    'Summarize what I said in this meeting'])
def test_full_recap_intents_include_decisions_and_tasks(question):
    assert wants_summary(question)


@pytest.mark.parametrize('question', ['Cách tóm tắt cuộc họp?', 'Tóm tắt 5 phút vừa rồi', 'Ai phụ trách demo?',
    'Tổng hợp quyết định đã duyệt trong cuộc họp', 'Summarize saved decisions in this meeting',
    'Trước đó tôi đã nói những gì?', 'Tóm tắt những gì tôi nói 5 phút vừa rồi trong cuộc họp'])
def test_local_questions_do_not_trigger_whole_meeting_work(question):
    assert not wants_summary(question)


def test_recap_waits_for_background_map_select_and_verification_without_a_repeat(monkeypatch):
    source = {'id': 's0', 'key': 'segment:a', 'fingerprint': 'a' * 64,
              'kind': 'transcript', 'quote': 'Lan làm demo.', 'start_ms': 1, 'end_ms': 2}
    entered, release = threading.Event(), threading.Event()
    modes = []
    def complete(payload):
        modes.append(payload['mode'])
        if payload['mode'] == 'voice_summary_map':
            entered.set()
            assert release.wait(3)
        return '{"claims":[{"text":"Lan làm demo.","source_ids":["s0"]}],"verification":["approved"]}'
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(summary.recap, 'Tóm tắt cuộc họp', [source], 'auto-complete-test', complete, budget=3)
        assert entered.wait(2)
        assert not future.done(), 'Pending work must not ask the caller to repeat.'
        release.set()
        result = future.result(timeout=3)
    assert result['reason'] == 'answered' and result['sources'][0]['key'] == source['key']
    assert modes == ['voice_summary_map', 'voice_summary_select', 'voice_summary_verify']


def test_every_stage_shares_one_waiting_deadline_instead_of_returning_after_map_window(monkeypatch):
    deadlines = []
    monkeypatch.setattr(summary.time, 'monotonic', lambda: 0)
    claim = {'text': 'Lan làm demo.', 'source_ids': ['s0']}
    def gather(jobs, deadline, current=None):
        deadlines.append(deadline)
        stage = jobs[0][0][1]
        return ([json.dumps({'claims': [claim]})] if stage == 'verify' else [[claim]]), 1
    monkeypatch.setattr(summary, 'gather', gather)
    row = {'id': 's0', 'key': 'a', 'kind': 'transcript', 'quote': 'Lan làm demo.'}
    assert summary.recap('Tóm tắt cuộc họp', [row], 'deadline-test', lambda _: None)['reason'] == 'answered'
    assert deadlines == [120, 120, 120]


def test_timeout_never_publishes_partial_facts_or_promises_automatic_later_playback(monkeypatch):
    monkeypatch.setattr(summary, 'gather', lambda *_: (None, 1))
    row = {'key': 'a', 'kind': 'transcript', 'quote': 'Lan làm demo.'}
    result = summary.recap('Tóm tắt cuộc họp', [row], 'timeout-test', lambda _: None, budget=.01)
    assert result['reason'] == 'summary_pending' and result['sources'] == []
    assert 'hỏi lại' not in result['text'] and 'chưa hoàn tất' in result['text']


def test_busy_background_pool_waits_for_a_slot_then_finishes_without_another_request():
    acquired = 0
    try:
        for _ in range(3):
            assert summary._slots.acquire(blocking=False)
            acquired += 1
        with ThreadPoolExecutor(max_workers=1) as caller:
            future = caller.submit(summary.gather, [(('busy-pool-test',), lambda: 'finished')],
                                   summary.time.monotonic() + 3)
            summary.time.sleep(.1)
            assert not future.done()
            for _ in range(acquired): summary._slots.release()
            acquired = 0
            assert future.result(timeout=3) == (['finished'], 1)
    finally:
        for _ in range(acquired): summary._slots.release()


def test_summary_parts_packs_short_spoken_turns_up_to_36_within_char_budget():
    from shared.voice_summary import summary_parts

    # 600 short 60-char spoken segments pack into 17 chronological parts instead of 50.
    short_rows = [
        {'id': f's{i}', 'key': f'seg:{i}', 'kind': 'transcript', 'quote': 'x' * 60,
         'start_ms': i * 1000, 'end_ms': i * 1000 + 500}
        for i in range(600)
    ]
    parts = summary_parts(short_rows)
    assert len(parts) == 17
    assert all(1 <= len(part) <= 36 for part in parts)
    assert sum(len(part) for part in parts) == 600

    # Long segments still obey the 12,000-character per-part cap strictly.
    long_rows = [
        {'id': f'l{i}', 'key': f'lseg:{i}', 'kind': 'transcript', 'quote': 'y' * 2500,
         'start_ms': i * 1000, 'end_ms': i * 1000 + 500}
        for i in range(10)
    ]
    long_parts = summary_parts(long_rows)
    assert len(long_parts) == 3
    assert all(sum(len(s['quote']) for s in part) <= 12000 for part in long_parts)


def test_recap_logs_secret_free_stage_warnings_with_allowlisted_inner_reason(caplog):
    import json
    from llm.errors import LLMError

    row = {'key': 'a', 'kind': 'transcript', 'quote': 'SECRET_TRANSCRIPT_TEXT'}

    # 1. map stage: allowlisted inner reason logged cleanly without leaking payload.
    caplog.clear()
    with caplog.at_level('WARNING', logger='agent_api.voice_summary'):
        res = summary.recap(
            'Tóm tắt', [row], 'log-map-allow',
            lambda _payload: json.dumps({'claims': [], 'reason': 'verification_rejected'}),
        )
    assert res['reason'] == 'verification_unavailable'
    assert any(
        'voice recap stage failed' in r.message
        and 'stage=map' in r.message
        and 'inner_reason=verification_rejected' in r.message
        and 'error=ValueError' in r.message
        and 'SECRET_TRANSCRIPT_TEXT' not in r.message
        for r in caplog.records
    )

    # 2. map stage: unknown reason collapses to 'other' (never echoed).
    caplog.clear()
    with caplog.at_level('WARNING', logger='agent_api.voice_summary'):
        res = summary.recap(
            'Tóm tắt', [row], 'log-map-other',
            lambda _payload: json.dumps({'claims': [], 'reason': 'SECRET_REASON_VALUE'}),
        )
    assert res['reason'] == 'verification_unavailable'
    assert any(
        'stage=map' in r.message
        and 'inner_reason=other' in r.message
        and 'SECRET_REASON_VALUE' not in r.message
        for r in caplog.records
    )

    # 3. map stage: format error records voice_format_category.
    caplog.clear()
    with caplog.at_level('WARNING', logger='agent_api.voice_summary'):
        res = summary.recap(
            'Tóm tắt', [row], 'log-map-fmt',
            lambda _payload: json.dumps({'claims': [{'text': 'SECRET', 'source_ids': ['s99']}]}),
        )
    assert res['reason'] == 'verification_unavailable'
    assert any(
        'stage=map' in r.message
        and 'inner_reason=invalid_citation' in r.message
        and 'SECRET' not in r.message
        for r in caplog.records
    )

    # 4. select & verify stages log status_code/cause without leaking exception text.
    def _select_fail(payload):
        if payload['mode'] == 'voice_summary_map':
            return json.dumps({'claims': [{'text': 'Lan làm demo.', 'source_ids': ['s0']}]})
        raise LLMError('SECRET_SELECT_ERR', status_code=429)

    caplog.clear()
    with caplog.at_level('WARNING', logger='agent_api.voice_summary'):
        res = summary.recap('Tóm tắt', [row], 'log-select-err', _select_fail)
    assert res['reason'] == 'llm_unavailable'
    assert any(
        'stage=select' in r.message
        and 'status_code=429' in r.message
        and 'error=LLMError' in r.message
        and 'SECRET_SELECT_ERR' not in r.message
        for r in caplog.records
    )

    def _verify_fail(payload):
        if payload['mode'] in ('voice_summary_map', 'voice_summary_select'):
            return json.dumps({'claims': [{'text': 'Lan làm demo.', 'source_ids': ['s0']}]})
        raise LLMError('SECRET_VERIFY_ERR') from TimeoutError('SECRET_TIMEOUT')

    caplog.clear()
    with caplog.at_level('WARNING', logger='agent_api.voice_summary'):
        res = summary.recap('Tóm tắt', [row], 'log-verify-err', _verify_fail)
    assert res['reason'] == 'verification_unavailable'
    assert any(
        'stage=verify' in r.message
        and 'status_code=none' in r.message
        and 'error=LLMError' in r.message
        and 'cause=TimeoutError' in r.message
        and 'SECRET_VERIFY_ERR' not in r.message
        and 'SECRET_TIMEOUT' not in r.message
        for r in caplog.records
    )

    # 5. select & verify format failures fall back to voice_format_category cleanly without crashing.
    def _select_bad_citation(payload):
        if payload['mode'] == 'voice_summary_map':
            return json.dumps({'claims': [{'text': 'Lan làm demo.', 'source_ids': ['s0']}]})
        return json.dumps({'claims': [{'text': 'SECRET_SEL', 'source_ids': ['s99']}]})

    caplog.clear()
    with caplog.at_level('WARNING', logger='agent_api.voice_summary'):
        res = summary.recap('Tóm tắt', [row], 'log-select-fmt', _select_bad_citation)
    assert res['reason'] == 'llm_unavailable'
    assert any(
        'stage=select' in r.message
        and 'inner_reason=invalid_citation' in r.message
        and 'error=ValueError' in r.message
        and 'SECRET_SEL' not in r.message
        for r in caplog.records
    )

    def _verify_bad_json(payload):
        if payload['mode'] in ('voice_summary_map', 'voice_summary_select'):
            return json.dumps({'claims': [{'text': 'Lan làm demo.', 'source_ids': ['s0']}]})
        return 'NOT_JSON SECRET_VERIFY_BODY'

    caplog.clear()
    with caplog.at_level('WARNING', logger='agent_api.voice_summary'):
        res = summary.recap('Tóm tắt', [row], 'log-verify-fmt', _verify_bad_json)
    assert res['reason'] == 'verification_unavailable'
    assert any(
        'stage=verify' in r.message
        and 'inner_reason=invalid_json' in r.message
        and 'error=JSONDecodeError' in r.message
        and 'SECRET_VERIFY_BODY' not in r.message
        for r in caplog.records
    )

