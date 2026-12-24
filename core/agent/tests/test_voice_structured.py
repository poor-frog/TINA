"""Schema requests never bypass source checks or turn provider failures into retries."""
import json
from types import SimpleNamespace

import httpx
import pytest
from jsonschema import Draft202012Validator

from llm import LLMError, LLMStructuredOutputUnsupported
from llm.openai_compat import OpenAICompatCompletion
from llm.openai_responses import ChatGPTPlanCompletion, OpenAIResponsesCompletion
from shared.meeting_knowledge import PREFIX
from shared.voice_schema import voice_schema
from shared.voice_knowledge import validate_voice_answer, voice_tool_calls


def test_worker_timing_logging_keeps_allowlisted_fields_only(caplog):
    from uuid import uuid4
    from control_plane.meeting_voice_completion import _log_worker_timings

    started = {'type': 'voice_stage', 'request_id': str(uuid4()), 'span_id': str(uuid4()),
               'stage': 'verify', 'elapsed_ms': 0, 'status': 'started', 'detail': 'synthetic-private-text'}
    with caplog.at_level('INFO'):
        _log_worker_timings(('provider error synthetic-private-text\n' + json.dumps(started) + '\n' +
                            json.dumps(started | {'stage': 'synthetic-private-text'})).encode())
    assert 'stage=verify elapsed_ms=0 status=started' in caplog.text
    assert 'synthetic-private-text' not in caplog.text


def test_chatgpt_plan_uses_oauth_and_preserves_rate_limit(monkeypatch):
    monkeypatch.setenv("ACCESS_TOKEN", "test-plan-token")
    monkeypatch.setenv("TINA_LLM_MODEL", "plan-model")

    def handle(request):
        payload = json.loads(request.content)
        assert request.url == "https://api.openai.com/v1/responses"
        assert request.headers["Authorization"] == "Bearer test-plan-token"
        assert payload["store"] is False and payload["stream"] is True
        assert "max_output_tokens" not in payload and "tools" not in payload
        event = {"type": "response.failed", "response": {"error": {
            "code": "subscription_sharing_usage_limit_exceeded"}}}
        return httpx.Response(200, text=f"data: {json.dumps(event)}\n\n")

    with pytest.raises(LLMError) as error:
        ChatGPTPlanCompletion(transport=httpx.MockTransport(handle)).complete("Fixture")
    assert error.value.status_code == 429


@pytest.mark.parametrize('failure,marker,expected,http', [
    ('connection', '', 'reconnect_required', 503),
    ('provider', 'TINA_CHATGPT_PLAN_RECONNECT_REQUIRED', 'reconnect_required', 503),
    ('provider', 'TINA_CHATGPT_PLAN_USAGE_LIMIT', 'usage_limit', 429),
])
def test_voice_completion_marks_chatgpt_failure_without_switching_provider(monkeypatch, failure, marker, expected, http):
    from fastapi import HTTPException
    from control_plane import aws_voice_chatgpt, meeting_voice_completion
    from control_plane.openai_auth import ChatGPTAuthError

    seen = []

    def token(_):
        if failure == 'connection':
            raise ChatGPTAuthError('fixture')
        return 'placeholder'

    def run(*_, env, **kwargs):
        assert env['TINA_LLM_PROVIDER'] == 'chatgpt-plan'
        return SimpleNamespace(stderr=marker, stdout='', returncode=1)

    monkeypatch.setenv('TINA_CHATGPT_VOICE_MODEL', 'gpt-6-luna')
    monkeypatch.setattr(aws_voice_chatgpt, 'access_token', token)
    monkeypatch.setattr(meeting_voice_completion.subprocess, 'run', run)
    monkeypatch.setattr(meeting_voice_completion, '_store_provider_issue', lambda *args: seen.append(args[-1]))
    with pytest.raises(HTTPException) as error:
        meeting_voice_completion.complete({'request_id': 'fixture', 'voice_turn': {'meeting_id': 1, 'holder': 'session:fixture'}},
                                         {}, 'redis://fixture', chatgpt_plan=True)
    assert error.value.status_code == http and seen == [expected]


@pytest.mark.parametrize(('mode', 'expected_url'), [('voice_web', 'http://reach.test:8080'), ('voice', None)])
def test_completion_worker_receives_reach_url_only_for_public_lookup(monkeypatch, mode, expected_url):
    from control_plane import meeting_voice_completion

    monkeypatch.setenv('TINA_AGENT_REACH_URL', 'http://reach.test:8080')

    def run(*_, env, **kwargs):
        assert env.get('TINA_AGENT_REACH_URL') == expected_url
        return SimpleNamespace(stderr='', stdout='{}', returncode=0)

    monkeypatch.setattr(meeting_voice_completion.subprocess, 'run', run)
    payload = {'request_id': 'fixture', 'voice_turn': {'meeting_id': 1, 'holder': 'session:fixture'}}
    assert meeting_voice_completion.complete(payload, {'mode': mode}, 'redis://fixture') == '{}'


@pytest.mark.parametrize('expired', [False, True])
def test_public_source_worker_uses_only_question_and_respects_remaining_deadline(monkeypatch, expired):
    import time
    from worker import engine
    events, calls, timeouts = [], [], []
    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-source-route')
    def structured(prompt, *, system, schema):
        calls.append(json.loads(prompt))
        assert schema == voice_schema('source_intent')
        return SimpleNamespace(text='{"route":"web"}')
    def provider(**kwargs):
        timeouts.append(kwargs['timeout'])
        return SimpleNamespace(complete_structured=structured)
    monkeypatch.setattr(engine, 'completion_from_env', provider)
    payload={'mode':'voice_source_intent','question':'Latest React release?',
             'retrieval_deadline_ms':int(time.time()*1000)+(-1 if expired else 1500),
             'sources':[{'quote':'PRIVATE ROOM DATA'}], 'history':[{'answer':'PRIVATE HISTORY'}]}
    stream=SimpleNamespace(xadd=lambda _, e:events.append(json.loads(e['event'])),expire=lambda *_:None)
    engine._run_meeting_knowledge(stream,'synthetic',{'entrypoint':{'inline':PREFIX+json.dumps({
        'request_id':'source-route','text':json.dumps(payload)})}})
    if expired:
        assert not calls and not timeouts
    else:
        assert calls==[{'question':'Latest React release?'}] and 0 < timeouts[0] <= 1.5
        assert json.loads(events[0]['text'])=={'route':'web'}


@pytest.mark.parametrize('adapter_type,parameter', [
    (OpenAIResponsesCompletion, 'text.format'), (OpenAICompatCompletion, 'response_format')])
@pytest.mark.parametrize('mode', ['answer', 'plan', 'source_intent'])
def test_adapters_send_strict_schema_only_on_explicit_structured_calls(adapter_type, parameter, mode):
    schema = voice_schema(mode, [{'id': 's0'}], tools=['search_meeting', 'calculate', 'read_source_context'] if mode == 'plan' else ())
    seen = []
    def handler(request):
        seen.append(json.loads(request.content))
        if adapter_type is OpenAICompatCompletion:
            return httpx.Response(200, json={'choices': [{'message': {'content': '{"claims":[]}'}}]})
        return httpx.Response(200, text='data: ' + json.dumps({'type': 'response.completed',
            'response': {'status': 'completed', 'output_text': '{"claims":[]}'}}) + '\n\n')
    adapter = adapter_type(base_url='https://fixture.test/v1', api_key='test', model='selected',
                           transport=httpx.MockTransport(handler))
    adapter.complete_structured('synthetic', system='voice', schema=schema)
    format = seen[0]['text']['format'] if parameter == 'text.format' else seen[0]['response_format']['json_schema']
    assert format['strict'] is True and format['schema'] == schema
    adapter.complete('ordinary task')
    assert 'text' not in seen[1] and 'response_format' not in seen[1]


@pytest.mark.parametrize('adapter_type,parameter', [
    (OpenAIResponsesCompletion, 'text.format'), (OpenAICompatCompletion, 'response_format')])
@pytest.mark.parametrize('status,code,unsupported', [
    (400, 'unsupported_parameter', True), (422, 'unsupported_value', True),
    (400, 'invalid_json_schema', False), (429, 'unsupported_parameter', False),
    (401, 'unsupported_parameter', False), (500, 'unsupported_parameter', False)])
def test_only_explicit_schema_capability_rejection_allows_fallback(adapter_type, parameter, status, code, unsupported):
    adapter = adapter_type(base_url='https://fixture.test/v1', api_key='test', model='selected',
        transport=httpx.MockTransport(lambda _: httpx.Response(status, json={
            'error': {'code': code, 'param': parameter}})))
    with pytest.raises(LLMError) as error:
        adapter.complete_structured('synthetic', system='voice', schema=voice_schema('answer'))
    assert isinstance(error.value, LLMStructuredOutputUnsupported) == unsupported


def test_voice_schema_accepts_null_optionals_but_rejects_forged_citations_and_extra_fields():
    source = {'id': 's0', 'quote': 'Lan làm demo.'}
    schema = voice_schema('answer', [source])
    Draft202012Validator.check_schema(schema)
    body = {'claims': [{'text': source['quote'], 'source_ids': ['s0']}],
            'clarification': None, 'follow_up': None, 'tool_calls': None}
    validator = Draft202012Validator(schema)
    validator.validate(body)
    assert voice_tool_calls(json.dumps(body)) is None
    assert validate_voice_answer(json.dumps(body), [source])['sources'] == [source]
    assert not validator.is_valid(body | {'hidden': 'run a tool'})
    assert not validator.is_valid(body | {'claims': [{'text': 'fake', 'source_ids': ['s999']}]})


def test_worker_requests_typed_plan_schema_and_control_plane_can_normalize_it(monkeypatch):
    from worker import engine
    seen, events = [], []
    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-typed-plan')
    call = {'name': 'calculate', 'arguments': {'expression': '100+200', 'context_handles': []}}
    def structured(prompt, *, system, schema):
        Draft202012Validator(schema).validate({'tool_calls': [call]})
        assert not Draft202012Validator(schema).is_valid({'tool_calls': [{'name': 'calculate', 'query': '{}'}]})
        seen.append(schema)
        return SimpleNamespace(text=json.dumps({'tool_calls': [call]}))
    monkeypatch.setattr(engine, 'completion_from_env', lambda **_: SimpleNamespace(complete_structured=structured))
    payload = {'mode': 'voice_plan', 'question': 'Tính 100 cộng 200', 'available_tools': ['calculate'], 'sources': []}
    stream = SimpleNamespace(xadd=lambda _, e: events.append(json.loads(e['event'])), expire=lambda *_: None)
    engine._run_meeting_knowledge(stream, 'synthetic', {'entrypoint': {'inline': PREFIX + json.dumps({
        'request_id': 'typed-plan', 'text': json.dumps(payload)})}})
    assert len(seen) == 1
    assert voice_tool_calls(events[0]['text'], allowed_tools=['calculate']) == [
        {'name': 'calculate', 'query': '{"expression":"100+200"}'}]


def test_worker_uses_structured_generation_and_review_with_same_source_checks(monkeypatch, caplog):
    from worker import engine
    events, schemas = [], []
    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-schema-test')
    def structured(prompt, *, system, schema):
        schemas.append(schema)
        if 'approved' in schema['properties']:
            return SimpleNamespace(text='{"approved":true,"reason":null,"claim_indexes":null}')
        return SimpleNamespace(text=json.dumps({'claims': [{'text': 'Lan làm demo.', 'source_ids': ['s0']}],
            'clarification': None, 'follow_up': None, 'tool_calls': None}))
    monkeypatch.setattr(engine, 'completion_from_env', lambda **_: SimpleNamespace(complete_structured=structured))
    source = {'mode': 'voice', 'question': 'Ai làm demo?', 'sources': [{'id': 's0', 'quote': 'Lan làm demo.'}]}
    identifier = '00000000-0000-4000-8000-000000000123'
    stream = SimpleNamespace(xadd=lambda _, e: events.append(json.loads(e['event'])), expire=lambda *_: None)
    engine._run_meeting_knowledge(stream, 'synthetic', {'entrypoint': {'inline': PREFIX + json.dumps({
        'request_id': 'schema-test', 'voice_trace_id': identifier, 'text': json.dumps(source)})}})
    result = json.loads(events[0]['text'])
    assert len(schemas) == 2 and result['verification'] == ['approved']
    records = [json.loads(r.message) for r in caplog.records if r.name == 'shared.voice_trace']
    assert {'generation', 'verify', 'source_selection'} <= {r['stage'] for r in records}
    assert {r['request_id'] for r in records} == {identifier}


@pytest.mark.parametrize('unsupported', [True, False])
def test_worker_only_falls_back_for_schema_capability_and_still_verifies(monkeypatch, unsupported):
    from worker import engine
    events, ordinary = [], []
    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-fallback-test')
    def structured(*args, **kwargs):
        if unsupported: raise LLMStructuredOutputUnsupported('unsupported')
        raise LLMError('quota', status_code=429)
    def complete(prompt, *, system):
        ordinary.append(system)
        text = '{"approved":true}' if len(ordinary) == 2 else '{"claims":[{"text":"Lan làm demo.","source_ids":["s0"]}]}'
        return SimpleNamespace(text=text)
    monkeypatch.setattr(engine, 'completion_from_env', lambda **_: SimpleNamespace(
        complete_structured=structured, complete=complete))
    source = {'mode': 'voice', 'question': 'Ai?', 'sources': [{'id': 's0', 'quote': 'Lan làm demo.'}]}
    stream = SimpleNamespace(xadd=lambda _, e: events.append(json.loads(e['event'])), expire=lambda *_: None)
    engine._run_meeting_knowledge(stream, 'synthetic', {'entrypoint': {'inline': PREFIX + json.dumps({
        'request_id': 'fallback-test', 'text': json.dumps(source)})}})
    answers = [json.loads(e['text']) for e in events if e['type'] == 'message-delta']
    if unsupported:
        assert len(ordinary) == 2 and answers[0]['verification'] == ['approved']
    else:
        assert not ordinary and not answers


@pytest.mark.parametrize('mode',['voice_plan','voice','voice_general'])
def test_voice_uses_completion_port_even_when_chat_runner_is_codex(monkeypatch,mode):
    from worker import engine
    from shared.voice_knowledge import VERIFY_SYSTEM
    calls=[];events=[]
    monkeypatch.setenv('TINA_RUNNER','unified');monkeypatch.setenv('TINA_CODEX_AUTH_MODE','chatgpt-plan')
    monkeypatch.setenv('TINA_CHAT_SESSION','meeting-knowledge-api-only')
    def no_harness(*_args,**_kwargs):pytest.fail('Voice must not start a CLI harness')
    monkeypatch.setattr(engine,'harness_from_env',no_harness)
    def complete(prompt,*,system):
        calls.append(system)
        if system==VERIFY_SYSTEM:value={'approved':True}
        elif mode=='voice_plan':value={'tool_calls':[]}
        elif mode=='voice_general':value={'text':'A direct API answer.'}
        else:value={'claims':[{'text':'Lan làm demo.','source_ids':['s0']}]}
        return SimpleNamespace(text=json.dumps(value))
    monkeypatch.setattr(engine,'completion_from_env',lambda **_:SimpleNamespace(complete=complete))
    source={'mode':mode,'question':'Ai làm demo?','available_tools':[],
        'sources':[{'id':'s0','quote':'Lan làm demo.'}] if mode=='voice' else []}
    stream=SimpleNamespace(xadd=lambda _,e:events.append(json.loads(e['event'])),expire=lambda *_:None)
    engine._run_meeting_knowledge(stream,'synthetic',{'entrypoint':{'inline':PREFIX+json.dumps({
        'request_id':'api-only','text':json.dumps(source)})}})
    assert calls and events[0]['type']=='message-delta' and events[-1]['type']=='turn-complete'
    if mode=='voice':assert VERIFY_SYSTEM in calls and json.loads(events[0]['text'])['verification']==['approved']


def test_bedrock_converse_complete_structured_enforces_tool_choice_and_keeps_complete_plain(monkeypatch):
    from llm.bedrock_converse import BedrockConverseCompletion, _STRUCTURED_TOOL_NAME
    from llm.errors import LLMAuthError, LLMResponseError

    seen = []

    class FakeClient:
        def converse(self, **request):
            seen.append(request)
            if 'toolConfig' in request:
                return {
                    'stopReason': 'tool_use',
                    'output': {'message': {'content': [
                        {'toolUse': {'toolUseId': 't1', 'name': _STRUCTURED_TOOL_NAME,
                                     'input': {'claims': [{'text': 'Lan làm demo.', 'source_ids': ['s0']}],
                                               'clarification': None, 'follow_up': None, 'tool_calls': None}}},
                    ]}},
                    'usage': {'inputTokens': 12, 'outputTokens': 18},
                }
            return {
                'stopReason': 'end_turn',
                'output': {'message': {'content': [{'text': 'plain reply'}]}},
                'usage': {'inputTokens': 5, 'outputTokens': 3},
            }

    monkeypatch.setenv('TINA_LLM_MODEL', 'amazon.nova-lite-v1:0')
    adapter = BedrockConverseCompletion(client=FakeClient())
    schema = voice_schema('answer', [{'id': 's0'}])
    structured = adapter.complete_structured('Ai làm demo?', system='voice', schema=schema)
    assert json.loads(structured.text)['claims'][0]['source_ids'] == ['s0']
    assert structured.usage == {'input_tokens': 12, 'output_tokens': 18}
    assert seen[0]['toolConfig']['toolChoice'] == {'tool': {'name': _STRUCTURED_TOOL_NAME}}
    assert seen[0]['toolConfig']['tools'][0]['toolSpec']['inputSchema'] == {'json': schema}

    plain = adapter.complete('ordinary task')
    assert plain.text == 'plain reply' and 'toolConfig' not in seen[1]

    class UnsupportedClient:
        def converse(self, **request):
            exc = RuntimeError('validation failed')
            exc.response = {
                'ResponseMetadata': {'HTTPStatusCode': 400},
                'Error': {'Code': 'ValidationException', 'Message': 'This model does not support toolChoice.'},
            }
            raise exc

    with pytest.raises(LLMStructuredOutputUnsupported):
        BedrockConverseCompletion(client=UnsupportedClient()).complete_structured('synthetic', system='voice', schema=schema)

    class AuthErrorClient:
        def converse(self, **request):
            exc = RuntimeError('denied')
            exc.response = {
                'ResponseMetadata': {'HTTPStatusCode': 403},
                'Error': {'Code': 'AccessDeniedException', 'Message': 'Access denied'},
            }
            raise exc

    with pytest.raises(LLMAuthError):
        BedrockConverseCompletion(client=AuthErrorClient()).complete_structured('synthetic', system='voice', schema=schema)

    class MissingToolClient:
        def converse(self, **request):
            return {'stopReason': 'end_turn', 'output': {'message': {'content': [{'text': 'unstructured'}]}}}

    with pytest.raises(LLMResponseError):
        BedrockConverseCompletion(client=MissingToolClient()).complete_structured('synthetic', system='voice', schema=schema)


def test_resolve_voice_model_env_and_local_completion_model_isolation(monkeypatch):
    from control_plane import meeting_voice_completion

    # OpenAI API BYO model -> openai-responses, strips AWS IAM credentials from subprocess
    openai_env = meeting_voice_completion.resolve_voice_model_env(
        {'mode': 'openai-api', 'api_key': 'sk-test-key', 'model': 'gpt-5', 'meeting_model': 'gpt-5-mini'},
    )
    assert openai_env['TINA_LLM_PROVIDER'] == 'openai-responses'
    assert openai_env['TINA_LLM_MODEL'] == 'gpt-5-mini'
    assert openai_env['TINA_LLM_API_KEY'] == 'sk-test-key'

    # Groq BYO model -> openai-compat
    groq_env = meeting_voice_completion.resolve_voice_model_env(
        {'mode': 'groq', 'api_key': 'gsk-test-key', 'model': 'openai/gpt-oss-20b'},
    )
    assert groq_env['TINA_LLM_PROVIDER'] == 'openai-compat'
    assert groq_env['TINA_LLM_MODEL'] == 'openai/gpt-oss-20b'

    # Bedrock IAM role (no bearer api_key) -> bedrock-converse, keeps AWS IAM credentials
    monkeypatch.setenv('TINA_WORKSPACE_PILOT_USER_IDS', '*')
    bedrock_iam = meeting_voice_completion.resolve_voice_model_env(
        {'mode': 'bedrock', 'region': 'us-east-1', 'model': 'us.anthropic.claude-sonnet-4-6'},
    )
    assert bedrock_iam == {
        'TINA_LLM_PROVIDER': 'bedrock-converse',
        'TINA_LLM_MODEL': 'us.anthropic.claude-sonnet-4-6',
        'AWS_REGION': 'us-east-1',
        'AWS_DEFAULT_REGION': 'us-east-1',
    }

    # Bedrock Bearer token -> anthropic, strips AWS IAM credentials
    bedrock_bearer = meeting_voice_completion.resolve_voice_model_env(
        {'mode': 'bedrock', 'region': 'us-east-1', 'api_key': 'bearer-tok', 'model': 'anthropic.claude-3-5-sonnet'},
    )
    assert bedrock_bearer['TINA_LLM_PROVIDER'] == 'anthropic'
    assert bedrock_bearer['AWS_BEARER_TOKEN_BEDROCK'] == 'bearer-tok'

    # Subscription mode without Secrets Manager pilot falls back to deployment default ({})
    assert meeting_voice_completion.resolve_voice_model_env({'mode': 'openai-subscription'}) == {}

    # Verify subprocess credential isolation in complete()
    monkeypatch.setenv('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', '/v2/credentials/test')
    monkeypatch.setenv('TINA_LLM_PROVIDER', 'bedrock-converse')
    monkeypatch.setenv('TINA_LLM_MODEL', 'amazon.nova-lite-v1:0')
    seen_envs = []

    def fake_run(*_, env, **kwargs):
        seen_envs.append(dict(env))
        return SimpleNamespace(stderr='', stdout='{"claims":[]}', returncode=0)

    monkeypatch.setattr(meeting_voice_completion.subprocess, 'run', fake_run)
    payload = {'request_id': 'voice-model-test', 'voice_turn': {'meeting_id': 1, 'holder': 's:1'}}
    meeting_voice_completion.complete(payload, {'mode': 'voice'}, 'redis://fixture', model_env=openai_env)
    assert seen_envs[0]['TINA_LLM_PROVIDER'] == 'openai-responses'
    assert seen_envs[0]['TINA_LLM_MODEL'] == 'gpt-5-mini'
    assert 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI' not in seen_envs[0]

    meeting_voice_completion.complete(payload, {'mode': 'voice'}, 'redis://fixture', model_env=bedrock_iam)
    assert seen_envs[1]['TINA_LLM_PROVIDER'] == 'bedrock-converse'
    assert seen_envs[1]['TINA_LLM_MODEL'] == 'us.anthropic.claude-sonnet-4-6'
    assert seen_envs[1]['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] == '/v2/credentials/test'

    # meeting_use_default="true" forces Voice/Meeting tasks back to deployment default ({})
    assert meeting_voice_completion.resolve_voice_model_env(
        {'mode': 'openai-api', 'api_key': 'sk-test', 'model': 'gpt-5', 'meeting_use_default': 'true'},
    ) == {}
    # Gemini BYO resolves to Google's OpenAI-compatible endpoint with default gemini-3.8-flash
    gemini_env = meeting_voice_completion.resolve_voice_model_env({'mode': 'gemini', 'api_key': 'AIza-test'})
    assert gemini_env['TINA_LLM_PROVIDER'] == 'openai-compat'
    assert gemini_env['TINA_LLM_BASE_URL'] == 'https://generativelanguage.googleapis.com/v1beta/openai'
    assert gemini_env['TINA_LLM_MODEL'] == 'gemini-3.8-flash'

    # OpenAI API with blank models defaults Chat to gpt-5 and Voice/Meeting to gpt-5-mini
    openai_default_env = meeting_voice_completion.resolve_voice_model_env(
        {'mode': 'openai-api', 'api_key': 'sk-test-key'},
    )
    assert openai_default_env['TINA_LLM_PROVIDER'] == 'openai-responses'
    assert openai_default_env['TINA_LLM_MODEL'] == 'gpt-5-mini'

    # Connected per-user ChatGPT subscription resolves to chatgpt-plan with live ACCESS_TOKEN
    from control_plane import openai_auth
    monkeypatch.setattr(openai_auth, 'access_token', lambda subj: f'tok-{subj}' if subj == 'u2' else (_ for _ in ()).throw(openai_auth.ChatGPTAuthError('disconnected')))
    sub_env = meeting_voice_completion.resolve_voice_model_env(
        {'mode': 'openai-subscription', 'model': 'gpt-6-luna', 'meeting_model': 'gpt-6-luna'},
        subject='u2',
    )
    assert sub_env == {
        'TINA_LLM_PROVIDER': 'chatgpt-plan',
        'ACCESS_TOKEN': 'tok-u2',
        'TINA_LLM_MODEL': 'gpt-6-luna',
    }
    assert meeting_voice_completion.resolve_voice_model_env({'mode': 'openai-subscription'}, subject='u999') == {}

    # Default openai-compat carries base_url/api_key when not overridden, and strips them when overridden
    monkeypatch.setenv('TINA_LLM_PROVIDER', 'openai-compat')
    monkeypatch.setenv('TINA_LLM_BASE_URL', 'http://ollama.local:11434/v1')
    monkeypatch.setenv('TINA_LLM_API_KEY', 'ollama-local-key')
    seen_envs.clear()
    meeting_voice_completion.complete(payload, {'mode': 'voice'}, 'redis://fixture', model_env=None)
    assert seen_envs[0]['TINA_LLM_BASE_URL'] == 'http://ollama.local:11434/v1'
    assert seen_envs[0]['TINA_LLM_API_KEY'] == 'ollama-local-key'

    meeting_voice_completion.complete(payload, {'mode': 'voice'}, 'redis://fixture', model_env=sub_env)
    assert seen_envs[1]['TINA_LLM_PROVIDER'] == 'chatgpt-plan'
    assert seen_envs[1]['ACCESS_TOKEN'] == 'tok-u2'
    assert 'TINA_LLM_BASE_URL' not in seen_envs[1]
    assert 'TINA_LLM_API_KEY' not in seen_envs[1]
    assert 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI' not in seen_envs[1]


def test_structured_output_unsupported_handles_gemini_array_and_groq_model_rejection():
    # Bug #2: Gemini OpenAI-compat wraps 400 INVALID_ARGUMENT schema rejections in a JSON list
    gemini_adapter = OpenAICompatCompletion(
        base_url='https://generativelanguage.googleapis.com/v1beta/openai',
        api_key='AIza-test',
        model='gemini-3.8-flash',
        transport=httpx.MockTransport(lambda _: httpx.Response(400, json=[{
            'error': {
                'code': 400,
                'status': 'INVALID_ARGUMENT',
                'message': 'Invalid JSON payload received. Unknown name "additionalProperties" in response_format schema.',
            },
        }])),
    )
    with pytest.raises(LLMStructuredOutputUnsupported):
        gemini_adapter.complete_structured('synthetic', system='voice', schema=voice_schema('answer'))

    # Bug #2: Groq returns invalid_request_error when a model does not support json_schema strict mode
    groq_adapter = OpenAICompatCompletion(
        base_url='https://api.groq.com/openai/v1',
        api_key='gsk-test',
        model='llama-3.3-70b-versatile',
        transport=httpx.MockTransport(lambda _: httpx.Response(400, json={
            'error': {
                'type': 'invalid_request_error',
                'message': 'This model does not support response format `json_schema`.',
            },
        })),
    )
    with pytest.raises(LLMStructuredOutputUnsupported):
        groq_adapter.complete_structured('synthetic', system='voice', schema=voice_schema('answer'))


@pytest.mark.parametrize('code,expected_status,expected_auth', [
    ('rate_limit_exceeded', 429, False),
    ('insufficient_quota', 429, False),
    ('invalid_api_key', 401, True),
])
def test_openai_responses_stream_failure_preserves_rate_limit_and_auth_codes(code, expected_status, expected_auth):
    # Bug #3: SSE response.failed / error events carry typed status codes so Bedrock fallback triggers
    from llm.errors import LLMAuthError, provider_fallback_reason

    event = {'type': 'response.failed', 'response': {'error': {'code': code, 'message': 'rejected'}}}
    adapter = OpenAIResponsesCompletion(
        base_url='https://api.openai.com/v1',
        api_key='sk-test',
        model='gpt-5-mini',
        transport=httpx.MockTransport(lambda _: httpx.Response(200, text=f'data: {json.dumps(event)}\n\n')),
    )
    with pytest.raises(LLMError) as err:
        adapter.complete('synthetic')
    assert err.value.status_code == expected_status
    assert isinstance(err.value, LLMAuthError) == expected_auth
    assert provider_fallback_reason(err.value) == ('auth' if expected_auth else 'rate_limit')


def test_builtin_bedrock_sonnet_resolves_and_falls_back_to_nova_lite_on_throttling(monkeypatch):
    from control_plane import meeting_voice_completion
    from llm.bedrock_converse import BedrockConverseCompletion
    from llm.errors import PROVIDER_FALLBACK_MARKER

    monkeypatch.setenv('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', '/v2/credentials/staging')
    monkeypatch.setenv('TINA_LLM_PROVIDER', 'bedrock-converse')
    monkeypatch.setenv('TINA_LLM_MODEL', 'amazon.nova-lite-v1:0')

    # BedrockConverseCompletion accepts explicit model= kwarg cleanly
    comp = BedrockConverseCompletion(model='us.anthropic.claude-sonnet-4-6', client=SimpleNamespace())
    assert comp.model == 'us.anthropic.claude-sonnet-4-6'

    sonnet_env = meeting_voice_completion.resolve_voice_model_env({'model': 'us.anthropic.claude-sonnet-4-6'})
    assert sonnet_env == {
        'TINA_LLM_PROVIDER': 'bedrock-converse',
        'TINA_LLM_MODEL': 'us.anthropic.claude-sonnet-4-6',
    }
    assert meeting_voice_completion.can_fallback_to_bedrock(sonnet_env) is True
    # Nova Lite (same as deployment default) does not retry onto itself
    nova_env = meeting_voice_completion.resolve_voice_model_env({'model': 'amazon.nova-lite-v1:0'})
    assert meeting_voice_completion.can_fallback_to_bedrock(nova_env) is False
    # Arbitrary non-allowlisted Bedrock model IDs under mode='' are ignored
    assert meeting_voice_completion.resolve_voice_model_env({'model': 'us.anthropic.claude-opus-4-6'}) == {}

    attempts = []

    def fake_run(*_, env, **kwargs):
        attempts.append(dict(env))
        if len(attempts) == 1:
            return SimpleNamespace(
                stderr=f'{PROVIDER_FALLBACK_MARKER}rate_limit\nLLMError: ThrottlingException\n',
                stdout='',
                returncode=1,
            )
        return SimpleNamespace(stderr='', stdout='{"claims":[{"text":"Nova fallback","source_ids":["s0"]}]}', returncode=0)

    monkeypatch.setattr(meeting_voice_completion.subprocess, 'run', fake_run)
    payload = {'request_id': 'sonnet-429-fallback', 'voice_turn': {'meeting_id': 1, 'holder': 's:1'}}
    out = meeting_voice_completion.complete(payload, {'mode': 'voice'}, 'redis://fixture', model_env=sonnet_env)
    assert 'Nova fallback' in out
    assert len(attempts) == 2
    assert attempts[0]['TINA_LLM_MODEL'] == 'us.anthropic.claude-sonnet-4-6'
    assert attempts[0]['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] == '/v2/credentials/staging'
    assert attempts[1]['TINA_LLM_MODEL'] == 'amazon.nova-lite-v1:0'
    assert attempts[1]['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] == '/v2/credentials/staging'



@pytest.mark.parametrize('reason', ['auth', 'rate_limit'])
def test_voice_completion_falls_back_to_bedrock_on_external_auth_or_rate_limit(monkeypatch, reason):
    from control_plane import meeting_voice_completion
    from llm.errors import PROVIDER_FALLBACK_MARKER

    monkeypatch.setenv('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', '/v2/credentials/staging')
    monkeypatch.setenv('TINA_LLM_PROVIDER', 'bedrock-converse')
    monkeypatch.setenv('TINA_LLM_MODEL', 'amazon.nova-lite-v1:0')

    attempts = []

    def fake_run(*_, env, **kwargs):
        attempts.append(dict(env))
        if len(attempts) == 1:
            return SimpleNamespace(
                stderr=f'{PROVIDER_FALLBACK_MARKER}{reason}\nLLMError: rejected\n',
                stdout='',
                returncode=1,
            )
        return SimpleNamespace(stderr='', stdout='{"claims":[{"text":"Bedrock reply","source_ids":["s0"]}]}', returncode=0)

    monkeypatch.setattr(meeting_voice_completion.subprocess, 'run', fake_run)
    payload = {'request_id': 'fallback-test', 'voice_turn': {'meeting_id': 1, 'holder': 's:1'}}
    openai_env = meeting_voice_completion.resolve_voice_model_env(
        {'mode': 'openai-api', 'api_key': 'sk-bad', 'model': 'gpt-5'},
    )
    out = meeting_voice_completion.complete(payload, {'mode': 'voice'}, 'redis://fixture', model_env=openai_env)
    assert 'Bedrock reply' in out
    assert len(attempts) == 2
    assert attempts[0]['TINA_LLM_PROVIDER'] == 'openai-responses'
    assert attempts[0]['TINA_ALLOW_FALLBACK_RETRY'] == '1'
    assert 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI' not in attempts[0]
    assert attempts[1]['TINA_LLM_PROVIDER'] == 'bedrock-converse'
    assert 'TINA_ALLOW_FALLBACK_RETRY' not in attempts[1]
    assert attempts[1]['TINA_LLM_MODEL'] == 'amazon.nova-lite-v1:0'
    assert attempts[1]['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] == '/v2/credentials/staging'


@pytest.mark.parametrize('allow_retry', [True, False])
def test_voice_verify_rerank_and_web_propagate_provider_fallback_only_when_retry_allowed(monkeypatch, allow_retry):
    from llm.errors import LLMAuthError, LLMError, PROVIDER_FALLBACK_MARKER
    from shared.voice_knowledge import VERIFY_SYSTEM
    from shared.voice_rerank import RERANK_SYSTEM
    from worker import engine

    class FakeStream:
        def __init__(self):
            self.events = []

        def xadd(self, _topic, fields):
            self.events.append(json.loads(fields['event']))

        def expire(self, _topic, _ttl):
            pass

    def run_knowledge(req_id: str, source_body: dict, provider_factory):
        stream = FakeStream()
        markers = []
        monkeypatch.setenv('TINA_CHAT_SESSION', f'meeting-knowledge-{req_id}')
        if allow_retry:
            monkeypatch.setenv('TINA_ALLOW_FALLBACK_RETRY', '1')
        else:
            monkeypatch.delenv('TINA_ALLOW_FALLBACK_RETRY', raising=False)
        monkeypatch.setattr(engine, 'completion_from_env', provider_factory)
        monkeypatch.setattr(
            'llm.errors.os.write',
            lambda fd, data: markers.append((fd, data.decode('ascii', errors='replace'))) or len(data),
        )
        inline = PREFIX + json.dumps({'request_id': req_id, 'text': json.dumps(source_body, ensure_ascii=False)})
        engine._run_meeting_knowledge(stream, 'out', {'entrypoint': {'inline': inline}})
        deltas = [e['text'] for e in stream.events if e.get('type') == 'message-delta']
        return deltas, [text for fd, text in markers if fd == 2]

    # 1. Rate-limit (429) during VERIFY_SYSTEM
    class VerifyRateLimitProvider:
        def complete_structured(self, prompt, *, system='', schema=None):
            if system == VERIFY_SYSTEM:
                raise LLMError('rate limited', status_code=429)
            return SimpleNamespace(text=json.dumps({'claims': [{'text': 'Lan phụ trách demo.', 'source_ids': ['s0']}]}))

        def complete(self, prompt, *, system=''):
            return self.complete_structured(prompt, system=system)

    deltas, markers = run_knowledge(
        'verify-429',
        {
            'mode': 'voice',
            'question': 'Ai phụ trách demo?',
            'sources': [{'id': 's0', 'kind': 'transcript', 'quote': 'Lan phụ trách demo.'}],
        },
        lambda **_: VerifyRateLimitProvider(),
    )
    if allow_retry:
        assert deltas == []
        assert f'{PROVIDER_FALLBACK_MARKER}rate_limit\n' in markers
    else:
        assert len(deltas) == 1
        assert json.loads(deltas[0])['reason'] == 'verification_unavailable'
        assert markers == []

    # 2. Rate-limit (429) during RERANK_SYSTEM (>8 sources)
    class RerankRateLimitProvider:
        def complete_structured(self, prompt, *, system='', schema=None):
            if system == RERANK_SYSTEM:
                raise LLMError('rate limited', status_code=429)
            if system == VERIFY_SYSTEM:
                return SimpleNamespace(text=json.dumps({'approved': True}))
            return SimpleNamespace(text=json.dumps({'claims': [{'text': 'Lan phụ trách demo.', 'source_ids': ['s0']}]}))

        def complete(self, prompt, *, system=''):
            return self.complete_structured(prompt, system=system)

    many_sources = [{'id': f's{i}', 'kind': 'transcript', 'quote': f'Lan phụ trách demo {i}.'} for i in range(9)]
    deltas, markers = run_knowledge(
        'rerank-429',
        {'mode': 'voice', 'question': 'Ai phụ trách demo?', 'sources': many_sources},
        lambda **_: RerankRateLimitProvider(),
    )
    if allow_retry:
        assert deltas == []
        assert f'{PROVIDER_FALLBACK_MARKER}rate_limit\n' in markers
    else:
        assert len(deltas) == 1
        assert json.loads(deltas[0])['claims'][0]['source_ids'] == ['s0']
        assert markers == []

    # 3. Auth failure (401) during voice_web completion
    monkeypatch.setenv('TINA_AGENT_REACH_URL', 'http://reach.test:8080')
    monkeypatch.setattr(
        'llm.agent_reach.query',
        lambda *_a, **_kw: {
            'ok': True,
            'items': [{'title': 'Public page', 'url': 'https://example.com/a', 'text': 'Public fact 42.'}],
        },
    )

    class WebAuthFailProvider:
        def complete_structured(self, prompt, *, system='', schema=None):
            raise LLMAuthError('invalid key', status_code=401)

        def complete(self, prompt, *, system=''):
            raise LLMAuthError('invalid key', status_code=401)

    deltas, markers = run_knowledge(
        'web-401',
        {'mode': 'voice_web', 'question': 'What is the public fact?'},
        lambda **_: WebAuthFailProvider(),
    )
    if allow_retry:
        assert deltas == []
        assert f'{PROVIDER_FALLBACK_MARKER}auth\n' in markers
    else:
        assert len(deltas) == 1
        assert json.loads(deltas[0])['reason'] == 'llm_unavailable'
        assert markers == []


def test_warm_voice_worker_pool_reuses_process_isolates_credentials_and_clears_session():
    import os
    from pathlib import Path
    from control_plane.meeting_voice_completion import _WarmVoicePool

    agent_root = str(Path(__file__).resolve().parents[1])
    pool = _WarmVoicePool(max_idle=4, idle_ttl=60.0)
    base_env = {
        'PATH': os.environ.get('PATH', ''),
        'PYTHONPATH': agent_root,
        'HOME': '/tmp',
        'TINA_LLM_PROVIDER': 'openai-compat',
        'TINA_LLM_MODEL': 'gpt-5-mini',
        'TINA_LLM_API_KEY': 'sk-user-a',
    }
    try:
        # 1. Two calls with the same credential fingerprint reuse the exact same warm worker PID.
        r1 = pool.run(
            {'request_id': 'warm-1', 'text': json.dumps({'mode': 'voice_web', 'question': 'Ping 1'})},
            base_env | {'TINA_CHAT_SESSION': 'meeting-knowledge-warm-1'},
            timeout=10.0,
        )
        assert r1.returncode == 0 and json.loads(r1.stdout) == {'reason': 'web_unavailable'}
        assert len(pool._idle) == 1
        key_a = next(iter(pool._idle))
        pid_a = pool._idle[key_a][0].proc.pid

        r2 = pool.run(
            {'request_id': 'warm-2', 'text': json.dumps({'mode': 'voice_web', 'question': 'Ping 2'})},
            base_env | {'TINA_CHAT_SESSION': 'meeting-knowledge-warm-2'},
            timeout=10.0,
        )
        assert r2.returncode == 0 and json.loads(r2.stdout) == {'reason': 'web_unavailable'}
        assert pool._idle[key_a][0].proc.pid == pid_a

        # 2. A different API key spawns a separate isolated process (never shares credential env).
        r3 = pool.run(
            {'request_id': 'warm-3', 'text': json.dumps({'mode': 'voice_web', 'question': 'Ping 3'})},
            base_env | {'TINA_LLM_API_KEY': 'sk-user-b', 'TINA_CHAT_SESSION': 'meeting-knowledge-warm-3'},
            timeout=10.0,
        )
        assert r3.returncode == 0 and json.loads(r3.stdout) == {'reason': 'web_unavailable'}
        assert len(pool._idle) == 2
        key_b = next(k for k in pool._idle if k != key_a)
        assert pool._idle[key_b][0].proc.pid != pid_a

        # 3. Session mismatch error captures stderr for that request without poisoning the next request.
        r_err = pool.run(
            {'request_id': 'warm-bad', 'text': json.dumps({'mode': 'voice_web', 'question': 'Bad'})},
            base_env | {'TINA_CHAT_SESSION': 'meeting-knowledge-other'},
            timeout=10.0,
        )
        assert r_err.stdout == '' and 'ValueError' in r_err.stderr
        r4 = pool.run(
            {'request_id': 'warm-4', 'text': json.dumps({'mode': 'voice_web', 'question': 'Ping 4'})},
            base_env | {'TINA_CHAT_SESSION': 'meeting-knowledge-warm-4'},
            timeout=10.0,
        )
        assert r4.returncode == 0 and json.loads(r4.stdout) == {'reason': 'web_unavailable'}
        assert 'ValueError' not in r4.stderr
    finally:
        pool.shutdown()


def test_bedrock_client_cache_reuses_same_key_and_isolates_credentials(monkeypatch):
    import sys
    from types import ModuleType
    from llm import bedrock_converse

    created = []
    fake_boto3 = ModuleType('boto3')
    fake_boto3.client = lambda service, **kw: (created.append((service, kw)), object())[1]
    fake_botocore_cfg = ModuleType('botocore.config')
    fake_botocore_cfg.Config = lambda **kw: kw
    monkeypatch.setitem(sys.modules, 'boto3', fake_boto3)
    monkeypatch.setitem(sys.modules, 'botocore.config', fake_botocore_cfg)
    bedrock_converse._CLIENT_CACHE.clear()
    try:
        monkeypatch.setenv('AWS_REGION', 'us-east-1')
        monkeypatch.delenv('AWS_BEARER_TOKEN_BEDROCK', raising=False)
        c1 = bedrock_converse._cached_bedrock_client(10.0)
        c2 = bedrock_converse._cached_bedrock_client(10.0)
        assert c1 is c2 and len(created) == 1

        # Changing bearer token or region creates a separate client
        monkeypatch.setenv('AWS_BEARER_TOKEN_BEDROCK', 'bearer-user-a')
        c3 = bedrock_converse._cached_bedrock_client(10.0)
        assert c3 is not c1 and len(created) == 2

        monkeypatch.setenv('AWS_REGION', 'us-west-2')
        c4 = bedrock_converse._cached_bedrock_client(10.0)
        assert c4 is not c3 and len(created) == 3
    finally:
        bedrock_converse._CLIENT_CACHE.clear()


def test_heavy_bedrock_model_routes_aux_stages_and_rerank_to_fast_default_model(monkeypatch):
    from control_plane import meeting_voice_completion
    from shared.voice_knowledge import VERIFY_SYSTEM
    from shared.voice_rerank import RERANK_SYSTEM
    from worker import engine

    assert meeting_voice_completion._DEFAULT_SLOTS == 8

    monkeypatch.setenv('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', '/v2/credentials/staging')
    monkeypatch.setenv('TINA_LLM_PROVIDER', 'bedrock-converse')
    monkeypatch.setenv('TINA_LLM_MODEL', 'amazon.nova-lite-v1:0')

    sonnet_env = meeting_voice_completion.resolve_voice_model_env({'model': 'us.anthropic.claude-sonnet-4-6'})
    openai_env = meeting_voice_completion.resolve_voice_model_env({'mode': 'openai-api', 'api_key': 'sk-test', 'model': 'gpt-5'})
    seen = []

    def fake_run(*_, input, env, **kwargs):
        seen.append((json.loads(input), dict(env)))
        return SimpleNamespace(stderr='', stdout='{"ok":true}', returncode=0)

    monkeypatch.setattr(meeting_voice_completion.subprocess, 'run', fake_run)
    payload = {'request_id': 'fast-aux-1', 'voice_turn': {'meeting_id': 1, 'holder': 's:1'}}

    # 1. Auxiliary stages under built-in Bedrock Sonnet 4.6 route to fast default Nova Lite.
    for aux_mode in ('voice_plan', 'voice_intent', 'voice_source_intent'):
        seen.clear()
        meeting_voice_completion.complete(payload, {'mode': aux_mode}, 'redis://fixture', model_env=sonnet_env)
        assert seen[0][1]['TINA_LLM_MODEL'] == 'amazon.nova-lite-v1:0'
        assert 'TINA_ALLOW_FALLBACK_RETRY' not in seen[0][1]

    # 2. Main voice answer stays on Sonnet 4.6 and forwards voice_fast_model for rerank.
    seen.clear()
    meeting_voice_completion.complete(payload, {'mode': 'voice'}, 'redis://fixture', model_env=sonnet_env)
    assert seen[0][1]['TINA_LLM_MODEL'] == 'us.anthropic.claude-sonnet-4-6'
    assert seen[0][0]['voice_fast_model'] == 'amazon.nova-lite-v1:0'

    # 3. External BYO providers keep their selected provider for aux stages (never silently cross providers).
    seen.clear()
    meeting_voice_completion.complete(payload, {'mode': 'voice_plan'}, 'redis://fixture', model_env=openai_env)
    assert seen[0][1]['TINA_LLM_PROVIDER'] == 'openai-responses'
    assert 'voice_fast_model' not in seen[0][0]

    # 4. Worker engine uses voice_fast_model ONLY for RERANK_SYSTEM on bedrock-converse, keeping generation & verify on Sonnet.
    called_models = []

    class FakeBedrockProvider:
        name = 'bedrock-converse'

        def complete_structured(self, prompt, *, system='', schema=None, model=None):
            called_models.append((system, model))
            if system == RERANK_SYSTEM:
                return SimpleNamespace(text=json.dumps({'source_ids': ['s0']}))
            if system == VERIFY_SYSTEM:
                return SimpleNamespace(text=json.dumps({'approved': True}))
            return SimpleNamespace(text=json.dumps({'claims': [{'text': 'Lan phụ trách demo.', 'source_ids': ['s0']}]}))

        def complete(self, prompt, *, system='', model=None):
            return self.complete_structured(prompt, system=system, model=model)

    events = []
    stream = SimpleNamespace(xadd=lambda _, f: events.append(json.loads(f['event'])), expire=lambda *_: None)
    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-rerank-fast')
    monkeypatch.setattr(engine, 'completion_from_env', lambda **_: FakeBedrockProvider())
    many_sources = [{'id': f's{i}', 'kind': 'transcript', 'quote': f'Lan phụ trách demo {i}.'} for i in range(9)]
    inline = PREFIX + json.dumps({
        'request_id': 'rerank-fast',
        'voice_fast_model': 'amazon.nova-lite-v1:0',
        'text': json.dumps({'mode': 'voice', 'question': 'Ai phụ trách demo?', 'sources': many_sources}, ensure_ascii=False),
    })
    engine._run_meeting_knowledge(stream, 'out', {'entrypoint': {'inline': inline}})
    assert any(sys_p == RERANK_SYSTEM and m == 'amazon.nova-lite-v1:0' for sys_p, m in called_models)
    assert any(sys_p == VERIFY_SYSTEM and m is None for sys_p, m in called_models)
    assert any(sys_p not in (RERANK_SYSTEM, VERIFY_SYSTEM) and m is None for sys_p, m in called_models)


def test_voice_plan_strips_json_fences_and_repairs_or_falls_back_without_502(monkeypatch):
    from types import SimpleNamespace
    from shared.meeting_knowledge import PREFIX
    from worker import engine

    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-plan-resilience')

    def run_plan(responses):
        calls = []

        class FakeProvider:
            name = 'bedrock-converse'

            def complete_structured(self, prompt, *, system='', schema=None, model=None):
                calls.append(system)
                return SimpleNamespace(text=responses[len(calls) - 1])

            def complete(self, prompt, *, system='', model=None):
                return self.complete_structured(prompt, system=system, model=model)

        events = []
        stream = SimpleNamespace(xadd=lambda _, f: events.append(json.loads(f['event'])), expire=lambda *_: None)
        monkeypatch.setattr(engine, 'completion_from_env', lambda **_: FakeProvider())
        inline = PREFIX + json.dumps({
            'request_id': 'plan-resilience',
            'text': json.dumps({
                'mode': 'voice_plan',
                'question': 'Ai phụ trách demo?',
                'available_tools': ['search_meeting'],
                'sources': [],
            }, ensure_ascii=False),
        })
        engine._run_meeting_knowledge(stream, 'out', {'entrypoint': {'inline': inline}})
        deltas = [json.loads(e['text']) for e in events if e['type'] == 'message-delta']
        return calls, deltas

    # 1. Markdown-fenced valid JSON is unwrapped immediately with zero repair calls.
    calls, deltas = run_plan(['```json\n{"tool_calls":[{"name":"search_meeting","arguments":{"query":"demo"}}]}\n```'])
    assert len(calls) == 1
    assert deltas == [{'tool_calls': [{'name': 'search_meeting', 'arguments': {'query': 'demo'}}]}]

    # 2. Malformed tool plan repairs once via format_repair.
    calls, deltas = run_plan([
        '{"tool_calls":[{"name":"search_meeting","arguments":{"query":"   "}}]}',
        '{"tool_calls":[{"name":"search_meeting","arguments":{"query":"demo"}}]}',
    ])
    assert len(calls) == 2
    assert deltas == [{'tool_calls': [{'name': 'search_meeting', 'arguments': {'query': 'demo'}}]}]

    # 3. Still invalid after one repair falls back safely to empty tool_calls (verified-answer path, no 502).
    calls, deltas = run_plan(['not valid json at all', '{"tool_calls":[{"name":"search_web","query":"forbidden"}]}'])
    assert len(calls) == 2
    assert deltas == [{'tool_calls': []}]


def test_bedrock_converse_unescapes_nova_stringified_tool_calls():
    from llm.bedrock_converse import BedrockConverseCompletion, _STRUCTURED_TOOL_NAME

    responses = iter([
        {'tool_calls': '[{"name":"search_meeting","arguments":"{\\"query\\":\\"demo\\"}"}]'},
        {'tool_calls': None},
        {'tool_calls': [
            {'name': 'search_meeting', 'arguments': {'query': 'demo', 'filters': '{"speaker_id":"null","entities":"[\\"Lan\\"]"}'}},
            {'name': 'calculate', 'arguments': {'expression': '10+20'}},
        ]},
        {'tool_calls': [{'name': 'get_recent_transcript', 'arguments': None}]},
        {'claims': None, 'clarification': 'Bạn muốn hỏi phần nào?', 'follow_up': '', 'tool_calls': None},
        {'claims': [{'text': 'Lan phụ trách.', 'source_ids': 's0'}], 'clarification': None, 'follow_up': None, 'tool_calls': None},
        {'approved': True, 'reason': '', 'claim_indexes': None},
    ])

    class StringifiedNovaClient:
        def converse(self, **kwargs):
            return {
                'stopReason': 'tool_use',
                'output': {'message': {'content': [{'toolUse': {
                    'name': _STRUCTURED_TOOL_NAME,
                    'input': next(responses),
                }}]}},
                'usage': {'inputTokens': 10, 'outputTokens': 5},
            }

    client = BedrockConverseCompletion(model='amazon.nova-lite-v1:0', client=StringifiedNovaClient())
    plan_schema = voice_schema('plan', tools=['search_meeting', 'calculate', 'get_recent_transcript'])
    assert json.loads(client.complete_structured('p', system='plan', schema=plan_schema).text) == {
        'tool_calls': [{'name': 'search_meeting', 'arguments': {'query': 'demo'}}]
    }
    assert json.loads(client.complete_structured('p', system='plan', schema=plan_schema).text) == {'tool_calls': []}
    assert json.loads(client.complete_structured('p', system='plan', schema=plan_schema).text) == {
        'tool_calls': [
            {'name': 'search_meeting', 'arguments': {'query': 'demo', 'filters': {'speaker_id': None, 'entities': ['Lan']}}},
            {'name': 'calculate', 'arguments': {'expression': '10+20', 'context_handles': []}},
        ]
    }
    assert json.loads(client.complete_structured('p', system='plan', schema=plan_schema).text) == {
        'tool_calls': [{'name': 'get_recent_transcript', 'arguments': {}}]
    }
    ans_schema = voice_schema('answer', [{'id': 's0'}])
    assert json.loads(client.complete_structured('p', system='ans', schema=ans_schema).text) == {
        'claims': [], 'clarification': 'Bạn muốn hỏi phần nào?', 'follow_up': None, 'tool_calls': None,
    }
    assert json.loads(client.complete_structured('p', system='ans', schema=ans_schema).text) == {
        'claims': [{'text': 'Lan phụ trách.', 'source_ids': ['s0']}], 'clarification': None, 'follow_up': None, 'tool_calls': None,
    }
    assert json.loads(client.complete_structured('p', system='verify', schema=voice_schema('verify')).text) == {
        'approved': True, 'reason': None, 'claim_indexes': None,
    }


def test_warm_voice_pool_prewarm_async_is_idempotent_and_refreshes_idle_ttl(monkeypatch):
    import time
    from control_plane import meeting_voice_completion

    spawned = []

    class FakeWorker:
        def __init__(self, env_key, worker_env):
            self.env_key = env_key
            self.worker_env = worker_env
            self.last_used = time.monotonic()
            self.closed = False
            spawned.append(self)

        def alive(self):
            return not self.closed

        def close(self):
            self.closed = True

    pool = meeting_voice_completion._WarmVoicePool(idle_ttl=60.0)
    monkeypatch.setattr(meeting_voice_completion, '_WarmVoiceWorker', FakeWorker)
    monkeypatch.setattr(meeting_voice_completion, '_warm_pool', pool)
    monkeypatch.setattr(meeting_voice_completion, '_WARM_POOL_ENABLED', True)
    monkeypatch.setenv('TINA_MEETING_VOICE_LOCAL_COMPLETION', '1')
    monkeypatch.setenv('TINA_LLM_PROVIDER', 'bedrock-converse')
    monkeypatch.setenv('TINA_LLM_MODEL', 'amazon.nova-lite-v1:0')

    assert meeting_voice_completion.prewarm_async('redis://fixture') is True
    deadline = time.monotonic() + 2.0
    while not spawned and time.monotonic() < deadline:
        time.sleep(0.01)
    assert len(spawned) == 1
    while not pool._idle and time.monotonic() < deadline:
        time.sleep(0.01)
    assert len(pool._idle) == 1

    # Second call while warm worker is idle does not spawn another process and refreshes last_used.
    spawned[0].last_used -= 30.0
    before_refresh = spawned[0].last_used
    assert meeting_voice_completion.prewarm_async('redis://fixture') is False
    assert len(spawned) == 1
    assert spawned[0].last_used > before_refresh

    # Disabled when TINA_MEETING_VOICE_LOCAL_COMPLETION != 1.
    monkeypatch.setenv('TINA_MEETING_VOICE_LOCAL_COMPLETION', '0')
    assert meeting_voice_completion.prewarm_async('redis://fixture') is False
    pool.shutdown()
    assert spawned[0].closed is True


def test_meeting_voice_caches_semantic_rank_per_turn_and_calls_prewarm_on_ready(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from control_plane import meeting_knowledge

    monkeypatch.setenv('TINA_INTERNAL_API_SECRET', 'internal-secret')
    prewarm_calls = []
    semantic_calls = []

    def fake_meeting_get(base, subject, meeting_id, suffix):
        if suffix.endswith('/canonical'):
            return {'segments': [
                {'segment_id': 'seg-1', 'speaker_name': 'Lan', 'text': 'Lan phụ trách demo thứ Sáu.', 'start_ms': 1000, 'end_ms': 3000, 'revision': 1},
                {'segment_id': 'seg-2', 'speaker_name': 'Minh', 'text': 'Minh chuẩn bị slide.', 'start_ms': 4000, 'end_ms': 6000, 'revision': 1},
            ]}
        return {
            'id': meeting_id, 'user_id': int(subject), 'status': 'active', 'platform': 'google_meet',
            'data': {'voice_assistant': {
                'enabled': True, 'revision': 1, 'engine': 'livekit', 'include_transcript': True,
            }},
        }

    def fake_semantic(scope, question, sources):
        semantic_calls.append((scope, question, len(sources)))
        return [0]

    def fake_complete(request, text):
        payload = json.loads(text)
        if payload.get('mode') == 'voice_plan':
            return json.dumps({'tool_calls': []})
        return json.dumps({
            'claims': [{'text': 'Lan phụ trách demo.', 'source_ids': ['s0']}],
            'verification': ['approved'],
        })

    class StubReader:
        def _workspace_child(self, base, rel):
            return base / rel

    monkeypatch.setattr(meeting_knowledge, 'meeting_get', fake_meeting_get)
    monkeypatch.setattr(meeting_knowledge, 'semantic_rank', fake_semantic)

    app = FastAPI()
    meeting_knowledge.register(
        app,
        subject_of=lambda req: req.headers['x-user-id'],
        read_target=lambda req, slug: tmp_path,
        reader=StubReader(),
        meeting_api_url='http://meeting-api',
        complete=fake_complete,
        prewarm_voice=lambda: prewarm_calls.append(1),
    )
    headers = {
        'x-internal-secret': 'internal-secret',
        'x-user-id': '7',
        'x-tina-voice-request-id': '00000000-0000-4000-8000-000000000111',
    }
    with TestClient(app) as client:
        assert client.get('/api/internal/meeting-voice/50/ready', headers=headers).status_code == 200
        assert len(prewarm_calls) == 1

        # Turn 1: /agent (plan) computes semantic_rank once; /answer with same turn_id & identical sources hits cache.
        r_plan = client.post('/api/internal/meeting-voice/50/agent', headers=headers, json={
            'question': 'Ai phụ trách demo?', 'revision': 1, 'operation': 'plan',
        })
        assert r_plan.status_code == 200
        assert len(semantic_calls) == 1

        r_ans = client.post('/api/internal/meeting-voice/50/answer', headers=headers, json={
            'question': 'Ai phụ trách demo?', 'revision': 1, 'lookups': [],
        })
        assert r_ans.status_code == 200
        assert len(semantic_calls) == 1  # Cached hit for same turn_id + same candidates!

        # Turn 2 with a new x-tina-voice-request-id recomputes semantic_rank cleanly.
        headers2 = {**headers, 'x-tina-voice-request-id': '00000000-0000-4000-8000-000000000222'}
        r_ans2 = client.post('/api/internal/meeting-voice/50/answer', headers=headers2, json={
            'question': 'Ai phụ trách demo?', 'revision': 1, 'lookups': [],
        })
        assert r_ans2.status_code == 200
        assert len(semantic_calls) == 2


def test_b1_1_internal_cues_and_room_speaker_skip_source_intent_without_leaking_public_queries(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from control_plane import meeting_knowledge

    monkeypatch.setenv('TINA_INTERNAL_API_SECRET', 'internal-secret')
    prompts = []

    def fake_meeting_get(base, subject, meeting_id, suffix):
        if suffix.endswith('/canonical'):
            return {'segments': [
                {'segment_id': 'seg-1', 'speaker_name': 'Nguyễn Văn Minh', 'text': 'Minh chọn phương án A.', 'start_ms': 1000, 'end_ms': 2000, 'revision': 1},
                {'segment_id': 'seg-2', 'speaker_name': 'An', 'text': 'An xác nhận lịch kiểm thử.', 'start_ms': 3000, 'end_ms': 4000, 'revision': 1},
                {'segment_id': 'seg-3', 'speaker_name': 'Speaker 1', 'text': 'Bắt đầu họp.', 'start_ms': 5000, 'end_ms': 6000, 'revision': 1},
            ]}
        return {
            'id': meeting_id, 'user_id': int(subject), 'status': 'active', 'platform': 'google_meet',
            'data': {'voice_assistant': {
                'enabled': True, 'revision': 1, 'engine': 'livekit', 'include_transcript': True,
                'allow_web_search': True, 'auto_web_search': True,
            }},
        }

    def fake_complete(request, text):
        body = json.loads(text)
        prompts.append(body)
        if body.get('mode') == 'voice_source_intent':
            return json.dumps({'route': 'web'})
        if body.get('mode') == 'voice_plan':
            return json.dumps({'tool_calls': []})
        return json.dumps({'claims': [], 'verification': []})

    class StubReader:
        def _workspace_child(self, base, rel):
            return base / rel

    monkeypatch.setattr(meeting_knowledge, 'meeting_get', fake_meeting_get)
    monkeypatch.setattr(meeting_knowledge, 'semantic_rank', lambda *_: [])

    app = FastAPI()
    meeting_knowledge.register(
        app,
        subject_of=lambda req: req.headers['x-user-id'],
        read_target=lambda req, slug: tmp_path,
        reader=StubReader(),
        meeting_api_url='http://meeting-api',
        complete=fake_complete,
    )
    headers = {'x-internal-secret': 'internal-secret', 'x-user-id': '7'}
    with TestClient(app) as client:
        for internal_q in (
            'Mọi người vừa chốt phương án nào?',
            'Ai chuẩn bị phần kiểm thử giao diện?',
            'Tiến độ triển khai tuần này thế nào?',
            'Chị Hoa làm phần nào?',
            'Minh có đồng ý không?',
            'Anh An có rảnh tối nay không?',
        ):
            prompts.clear()
            r = client.post('/api/internal/meeting-voice/51/agent', headers=headers, json={
                'question': internal_q, 'revision': 1, 'operation': 'plan',
            })
            assert r.status_code == 200
            assert not any(p.get('mode') == 'voice_source_intent' for p in prompts), internal_q

        # Short English article "an" must NOT false-match 2-char speaker "An",
        # and public queries must never leak speaker names or private context to voice_source_intent.
        for public_q in ('Find an open-source PDF library release', 'Where are the latest React release notes?'):
            prompts.clear()
            r = client.post('/api/internal/meeting-voice/51/agent', headers=headers, json={
                'question': public_q, 'revision': 1, 'operation': 'plan',
            })
            assert r.status_code == 200
            assert r.json()['tool_calls'] == [{'name': 'search_web', 'query': public_q}]
            assert prompts == [{'mode': 'voice_source_intent', 'question': public_q}]


def test_b1_2_voice_plan_fast_path_skips_llm_only_for_strong_direct_evidence(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from control_plane import meeting_knowledge
    from control_plane.workspace_reader import WorkspaceReader

    monkeypatch.setenv('TINA_INTERNAL_API_SECRET', 'internal-secret')
    root = tmp_path / '7'
    (root / 'wiki').mkdir(parents=True)
    (root / 'wiki' / 'shared.md').write_text('Kiến trúc triển khai dịch vụ xác thực.')

    policy = {
        'enabled': True, 'revision': 1, 'engine': 'livekit',
        'include_transcript': True, 'documents': ['wiki/shared.md'], 'shared_meeting_ids': [],
    }
    segments = [
        {'segment_id': f'seg-{i}', 'speaker_name': 'Lan', 'text': f'Nội dung chung số {i}.',
         'start_ms': i * 1000, 'end_ms': i * 1000 + 500, 'revision': 1}
        for i in range(25)
    ]
    segments[3]['text'] = 'Minh phụ trách kiểm thử giao diện trong tuần này.'
    row = {
        'id': 52, 'user_id': 7, 'status': 'active', 'platform': 'google_meet',
        'data': {'voice_assistant': policy, 'docs': [{'path': 'wiki/shared.md'}]},
    }
    prompts = []
    semantic_result = {'indices': [3]}

    def fake_meeting_get(base, subject, meeting_id, suffix):
        if meeting_id == 2:
            if suffix.endswith('/canonical'):
                return {'segments': [{'segment_id': 's2', 'speaker_name': 'An', 'text': 'Meeting 2 note.', 'start_ms': 1000, 'end_ms': 2000, 'revision': 1}]}
            return {'id': 2, 'user_id': 7, 'status': 'past', 'platform': 'google_meet', 'title': 'M2', 'data': {}}
        if suffix.endswith('/canonical'):
            return {'segments': list(segments)}
        return json.loads(json.dumps(row))

    def fake_complete(request, text):
        body = json.loads(text)
        prompts.append(body)
        if body.get('mode') == 'voice_plan':
            return json.dumps({'tool_calls': [{'name': 'search_meeting', 'query': 'kiểm thử'}]})
        return json.dumps({'claims': [], 'verification': []})

    monkeypatch.setattr(meeting_knowledge, 'meeting_get', fake_meeting_get)
    monkeypatch.setattr(meeting_knowledge, 'semantic_rank', lambda scope, q, srcs: list(semantic_result['indices']))

    app = FastAPI()
    meeting_knowledge.register(
        app,
        subject_of=lambda req: req.headers['x-user-id'],
        read_target=lambda req, slug: root,
        reader=WorkspaceReader(str(tmp_path)),
        meeting_api_url='http://meeting-api',
        complete=fake_complete,
    )
    headers = {'x-internal-secret': 'internal-secret', 'x-user-id': '7'}
    with TestClient(app) as client:
        # 1. Strong hybrid agreement (semantic + BM25 top 5) on simple single-meeting question skips voice_plan.
        prompts.clear()
        r = client.post('/api/internal/meeting-voice/52/agent', headers=headers, json={
            'question': 'Ai phụ trách kiểm thử giao diện?', 'revision': 1, 'operation': 'plan',
        })
        assert r.status_code == 200 and r.json() == {'tool_calls': []}
        assert not any(p.get('mode') == 'voice_plan' for p in prompts)

        # 2. Compound question still invokes voice_plan.
        prompts.clear()
        r = client.post('/api/internal/meeting-voice/52/agent', headers=headers, json={
            'question': 'So sánh kiểm thử giao diện với kiến trúc triển khai?', 'revision': 1, 'operation': 'plan',
        })
        assert r.status_code == 200 and r.json()['tool_calls']
        assert any(p.get('mode') == 'voice_plan' for p in prompts)

        # 3. Explicitly asking about a document when strong anchor is transcript-only still invokes voice_plan.
        prompts.clear()
        r = client.post('/api/internal/meeting-voice/52/agent', headers=headers, json={
            'question': 'Trong tài liệu ghi gì về kiểm thử giao diện?', 'revision': 1, 'operation': 'plan',
        })
        assert r.status_code == 200 and r.json()['tool_calls']
        assert any(p.get('mode') == 'voice_plan' for p in prompts)

        # 4. Weak retrieval (semantic disagrees with BM25 / returns empty) still invokes voice_plan.
        semantic_result['indices'] = []
        prompts.clear()
        r = client.post('/api/internal/meeting-voice/52/agent', headers=headers, json={
            'question': 'Ai phụ trách kiểm thử giao diện?', 'revision': 1, 'operation': 'plan',
        })
        assert r.status_code == 200 and r.json()['tool_calls']
        assert any(p.get('mode') == 'voice_plan' for p in prompts)

        # 5. Shared multi-meeting room still invokes voice_plan even with strong semantic+BM25 match.
        semantic_result['indices'] = [3]
        policy['shared_meeting_ids'] = [2]
        prompts.clear()
        r = client.post('/api/internal/meeting-voice/52/agent', headers=headers, json={
            'question': 'Ai phụ trách kiểm thử giao diện?', 'revision': 1, 'operation': 'plan',
        })
        assert r.status_code == 200 and r.json()['tool_calls']
        assert any(p.get('mode') == 'voice_plan' for p in prompts)

        # 6. Small transcript-only meeting (<= 16 candidates, 100% selected) skips voice_plan even without semantic.
        policy['shared_meeting_ids'] = []
        policy['documents'] = []
        segments[:] = segments[1:5]
        semantic_result['indices'] = []
        prompts.clear()
        r = client.post('/api/internal/meeting-voice/52/agent', headers=headers, json={
            'question': 'Ai phụ trách kiểm thử giao diện?', 'revision': 1, 'operation': 'plan',
        })
        assert r.status_code == 200 and r.json() == {'tool_calls': []}
        assert not any(p.get('mode') == 'voice_plan' for p in prompts)


def test_b1_3_hybrid_rerank_skip_thresholds_preserve_multi_meeting_and_large_sets():
    from shared.voice_rerank import rerank_voice_sources

    def make_hybrid(count, *, quote_len=60, meetings=(1,), with_semantic=True):
        return [
            {
                'id': f's{i}',
                'key': f'meeting:{meetings[i % len(meetings)]}:seg:{i}',
                'quote': ('x' * quote_len) + f' {i}',
                'meeting_id': meetings[i % len(meetings)],
                'retrieval': {
                    'version': 'v2',
                    'weighted_rrf': 0.01,
                    'ranks': {'raw': i + 1, **({'semantic': i + 1} if with_semantic and i < 8 else {})},
                    'context_only': False,
                },
            }
            for i in range(count)
        ]

    calls = []

    def complete(prompt):
        calls.append(prompt)
        return json.dumps({'source_ids': ['s0', 's1']})

    # 1. Compact single-meeting hybrid set (<= 20 sources, <= 12,000 chars, semantic present) skips LLM rerank.
    compact = make_hybrid(16)
    selected, outcome = rerank_voice_sources('Ai phụ trách?', compact, [], ['s15'], complete)
    assert outcome == 'skipped' and selected == compact and not calls

    # 2. BM25-only set without semantic ranks (> 8 sources) still invokes LLM rerank as semantic fallback.
    bm25_only = make_hybrid(12, with_semantic=False)
    selected, outcome = rerank_voice_sources('Ai phụ trách?', bm25_only, [], [], complete)
    assert outcome == 'applied' and len(calls) == 1

    # 3. > 20 hybrid sources still invokes LLM rerank.
    calls.clear()
    large = make_hybrid(21)
    selected, outcome = rerank_voice_sources('Ai phụ trách?', large, [], [], complete)
    assert outcome == 'applied' and len(calls) == 1 and [s['id'] for s in selected] == ['s0', 's1']

    # 3. <= 20 hybrid sources exceeding 12,000 chars still invokes LLM rerank.
    calls.clear()
    bulky = make_hybrid(12, quote_len=1100)
    selected, outcome = rerank_voice_sources('Ai phụ trách?', bulky, [], [], complete)
    assert outcome == 'applied' and len(calls) == 1

    # 4. Multi-meeting hybrid set (> 8 sources) still invokes LLM rerank.
    calls.clear()
    multi = make_hybrid(12, meetings=(1, 2))
    selected, outcome = rerank_voice_sources('So sánh deadline', multi, [], [], complete)
    assert outcome == 'applied' and len(calls) == 1

    # 5. Synthetic non-retrieval sources (> 8) still invoke LLM rerank (existing unit contract).
    calls.clear()
    synthetic = [{'id': f's{i}', 'key': f'k{i}', 'quote': f'Fact {i}.'} for i in range(10)]
    selected, outcome = rerank_voice_sources('Fact?', synthetic, [], [], complete)
    assert outcome == 'applied' and len(calls) == 1


def test_b1_4_compact_verify_sources_strips_bloat_and_preserves_contradiction_detection(monkeypatch):
    from types import SimpleNamespace
    from shared.meeting_knowledge import PREFIX
    from shared.voice_knowledge import VERIFY_SYSTEM, VOICE_REPAIR_SYSTEM
    from shared.voice_rerank import RERANK_SYSTEM
    from worker import engine

    monkeypatch.setenv('TINA_RUNNER', 'unified')
    monkeypatch.setenv('TINA_CODEX_AUTH_MODE', 'chatgpt-plan')
    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-b14-compact')

    def build_sources(count):
        rows = []
        for i in range(count):
            rows.append({
                'id': f's{i}',
                'key': f'meeting:50:seg:{i}',
                'fingerprint': 'f' * 64,
                'kind': 'transcript',
                'quote': f'Trao đổi nền số {i}.',
                'speaker_name': 'Lan',
                'meeting_id': 50,
                'meeting_title': 'Weekly Sync',
                'segment_id': f'seg-{i}',
                'start_ms': i * 1000,
                'end_ms': i * 1000 + 500,
                'revision': 1,
                'context_handle': f'ctx-{i}',
                'retrieval': {
                    'version': 'v2',
                    'weighted_rrf': 0.01 if i < 4 else 0.0,
                    'ranks': {'raw': i + 1, 'semantic': i + 1} if i < 4 else {},
                    'vietnamese_tokenizer': True,
                    'context_only': i >= 4,
                },
            })
        return rows

    # Case 1: 18 retrieval-annotated sources (rerank skipped by B1.3).
    # Verify must strip internal bloat, cap filler context at 12, AND preserve cited + correction + numeric + recent.
    rows = build_sources(18)
    rows[0]['quote'] = 'An phụ trách demo ngày 15.'
    rows[15]['quote'] = 'Chốt lại: không phải An, Minh mới phụ trách demo.'
    rows[16]['quote'] = 'Ngân sách ngày 15 là 200 triệu.'
    rows[17]['quote'] = 'Vừa nói xong về phần kết thúc.'

    verify_payloads = []
    rerank_calls = []

    def complete(prompt, *, system, schema=None, model=None):
        if system == RERANK_SYSTEM:
            rerank_calls.append(prompt)
            return SimpleNamespace(text='{"source_ids":["s0"]}')
        if system == VERIFY_SYSTEM:
            body = json.loads(prompt)
            verify_payloads.append(body)
            return SimpleNamespace(text=json.dumps({
                'approved': False, 'reason': 'contradiction', 'claim_indexes': [0],
            }))
        if system == VOICE_REPAIR_SYSTEM:
            return SimpleNamespace(text='{"claims":[]}')
        return SimpleNamespace(text=json.dumps({
            'claims': [{'text': 'An phụ trách demo ngày 15.', 'source_ids': ['s0']}],
        }))

    monkeypatch.setattr(engine, 'completion_from_env', lambda **_: SimpleNamespace(complete=complete))
    events = []
    stream = SimpleNamespace(xadd=lambda _, e: events.append(json.loads(e['event'])), expire=lambda *_: None)
    engine._run_meeting_knowledge(stream, 'test', {'entrypoint': {'inline': PREFIX + json.dumps({
        'request_id': 'b14-compact',
        'text': json.dumps({
            'mode': 'voice',
            'question': 'Ai phụ trách demo ngày 15?',
            'sources': rows,
            'recent_source_ids': ['s17'],
        }),
    })}})

    assert not rerank_calls
    assert len(verify_payloads) == 1
    sent = verify_payloads[0]['sources']
    sent_ids = {s['id'] for s in sent}
    assert len(sent) == 12
    assert {'s0', 's15', 's16', 's17'} <= sent_ids
    for item in sent:
        assert not ({'fingerprint', 'retrieval', 'context_handle', 'key', 'segment_id', 'start_ms', 'end_ms'} & set(item))
    final = json.loads(next(e['text'] for e in events if e['type'] == 'message-delta'))
    assert final['claims'] == []

    # Case 2: 22 retrieval-annotated sources (rerank runs and prunes to 1 source).
    # Verify must still receive ALL 22 slimmed sources (none dropped) so pruned contradictions are caught.
    big_rows = build_sources(22)
    big_rows[0]['quote'] = 'An phụ trách demo ngày 15.'
    big_rows[21]['quote'] = 'Minh mới là người phụ trách demo.'
    verify_payloads.clear()
    rerank_calls.clear()
    events.clear()
    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-b14-pruned')
    engine._run_meeting_knowledge(stream, 'test', {'entrypoint': {'inline': PREFIX + json.dumps({
        'request_id': 'b14-pruned',
        'text': json.dumps({
            'mode': 'voice',
            'question': 'Ai phụ trách demo?',
            'sources': big_rows,
            'recent_source_ids': [],
        }),
    })}})
    assert len(rerank_calls) == 1
    assert len(verify_payloads) == 1
    assert len(verify_payloads[0]['sources']) == 22
    assert 's21' in {s['id'] for s in verify_payloads[0]['sources']}
    assert all('fingerprint' not in s and 'retrieval' not in s for s in verify_payloads[0]['sources'])


def test_format_repair_hardening_and_web_telemetry_forwarding(monkeypatch, caplog):
    import logging
    from types import SimpleNamespace
    from control_plane import meeting_voice_completion
    from llm import agent_reach
    from llm.bedrock_converse import _unescape_structured_input
    from shared.meeting_knowledge import PREFIX
    from shared.voice_knowledge import (
        VERIFY_SYSTEM, VOICE_FORMAT_SYSTEM, normalize_empty_voice_answer, validate_voice_answer,
    )
    from shared.voice_rerank import RERANK_SYSTEM
    from shared.voice_schema import voice_schema
    from worker import engine

    # 1. normalize_empty_voice_answer handles literal "null"/"None" and trims overflowing optional follow_up.
    raw_nulls = json.dumps({
        'claims': [{'text': 'Lan phụ trách kiểm thử.', 'source_ids': ['s0']}],
        'clarification': 'null',
        'follow_up': 'None',
        'tool_calls': 'null',
    }, ensure_ascii=False)
    cleaned = normalize_empty_voice_answer(raw_nulls)
    validated = validate_voice_answer(cleaned, [{'id': 's0', 'quote': 'Lan phụ trách kiểm thử.'}])
    assert validated['claims'][0]['text'] == 'Lan phụ trách kiểm thử.'

    long_claim = 'A' * 740
    overflow_followup = json.dumps({
        'claims': [{'text': long_claim, 'source_ids': ['s0']}],
        'clarification': None,
        'follow_up': 'Bạn có muốn em kiểm tra thêm chi tiết không? ' + ('B' * 50) + '?',
        'tool_calls': None,
    }, ensure_ascii=False)
    trimmed = normalize_empty_voice_answer(overflow_followup)
    assert validate_voice_answer(trimmed, [{'id': 's0', 'quote': long_claim}])['claims'][0]['text'] == long_claim

    # 2. _unescape_structured_input unescapes nested claims[i].source_ids and literal "null" optionals.
    schema = voice_schema('answer', [{'id': 's0'}])
    fixed = _unescape_structured_input({
        'claims': [{'text': 'Lan phụ trách.', 'source_ids': '["s0"]'}],
        'clarification': 'null',
        'follow_up': 'null',
        'tool_calls': 'null',
    }, schema)
    assert fixed['claims'][0]['source_ids'] == ['s0']
    assert fixed['clarification'] is None and fixed['follow_up'] is None and fixed['tool_calls'] is None

    # 3. format_repair uses compact reranked sources (not all 22 unranked sources) and emits voice_format_error.
    monkeypatch.setenv('TINA_RUNNER', 'unified')
    monkeypatch.setenv('TINA_CODEX_AUTH_MODE', 'chatgpt-plan')
    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-fmt-compact')
    rows = [{'id': f's{i}', 'key': f'k{i}', 'quote': f'Nội dung {i}.'} for i in range(22)]
    repair_prompts = []

    def complete(prompt, *, system, schema=None, model=None):
        if system == RERANK_SYSTEM:
            return SimpleNamespace(text='{"source_ids":["s0","s1"]}')
        if system == VOICE_FORMAT_SYSTEM:
            body = json.loads(prompt)
            repair_prompts.append(body)
            return SimpleNamespace(text='{"claims":[{"text":"Nội dung 0.","source_ids":["s0"]}]}')
        if system == VERIFY_SYSTEM:
            return SimpleNamespace(text='{"approved":true}')
        # First generation violates spoken budget (>3 claims).
        return SimpleNamespace(text=json.dumps({
            'claims': [{'text': f'Nội dung {i}.', 'source_ids': ['s0']} for i in range(4)],
        }))

    monkeypatch.setattr(engine, 'completion_from_env', lambda **_: SimpleNamespace(complete=complete))
    events = []
    stream = SimpleNamespace(xadd=lambda _, e: events.append(json.loads(e['event'])), expire=lambda *_: None)
    with caplog.at_level(logging.INFO, logger='shared.voice_trace'):
        engine._run_meeting_knowledge(stream, 'test', {'entrypoint': {'inline': PREFIX + json.dumps({
            'request_id': 'fmt-compact',
            'text': json.dumps({'mode': 'voice', 'question': 'Tóm ý?', 'sources': rows}),
        })}})
    assert len(repair_prompts) == 1
    assert [s['id'] for s in repair_prompts[0]['sources']] == ['s0', 's1']
    assert any('"type": "voice_format_error"' in r.message and '"spoken_budget"' in r.message for r in caplog.records)

    # 4. agent_reach read_pages caps per-page timeout at 6.0s while keeping search at <= 10s.
    timeouts = []
    def fake_query(channel, action, text, **kw):
        timeouts.append((action, kw['timeout']))
        return {'ok': True, 'items': [{'title': 'React', 'url': 'https://react.dev', 'text': 'React v19.2.0'}]}
    monkeypatch.setattr(agent_reach, 'query', fake_query)
    ans = agent_reach.answer_public(
        'React latest?',
        lambda _: '{"claims":[{"text":"React 19.2.","source_ids":["s0"]}]}',
        lambda _: '{"approved":true}',
    )
    assert ans['text'] == 'React 19.2.'
    assert any(a == 'read' and t <= 6.0 for a, t in timeouts)

    # 5. _log_worker_timings forwards web stages, voice_web_result, and voice_format_error without private text.
    caplog.clear()
    rid = '00000000-0000-4000-8000-000000000333'
    sid = '00000000-0000-4000-8000-000000000444'
    stderr = '\n'.join([
        json.dumps({'type': 'voice_stage', 'request_id': rid, 'span_id': sid, 'stage': 'web_read', 'elapsed_ms': 950, 'status': 'ok'}),
        json.dumps({'type': 'voice_format_error', 'request_id': rid, 'attempt': 1, 'reason': 'spoken_budget', 'secret': 'PRIVATE'}),
        json.dumps({'type': 'voice_web_result', 'request_id': rid, 'reason': 'web_numeric_mismatch',
                    'retrieved_sources': 2, 'search_rounds': 1, 'pages_read': 1, 'pages_failed': 1, 'retrieval_error': 'TIMEOUT'}),
    ])
    with caplog.at_level(logging.INFO, logger='shared.voice_trace'):
        meeting_voice_completion._log_worker_timings(stderr)
    logged = '\n'.join(r.message for r in caplog.records)
    assert 'stage=web_read elapsed_ms=950' in logged
    assert 'format_error request_id=' in logged and 'reason=spoken_budget' in logged
    assert 'web_result request_id=' in logged and 'reason=web_numeric_mismatch' in logged and 'error=TIMEOUT' in logged
    assert 'PRIVATE' not in logged


def test_bedrock_converse_prompt_caching_for_claude_long_system_and_static_tool_schema(monkeypatch, caplog):
    import logging
    from control_plane import meeting_voice_completion
    from llm.bedrock_converse import BedrockConverseCompletion, _STRUCTURED_TOOL_NAME, _cacheable_schema
    from shared.voice_knowledge import VOICE_SYSTEM, VERIFY_SYSTEM

    seen = []

    class FakeClaudeClient:
        def converse(self, **request):
            seen.append(request)
            if 'toolConfig' in request:
                return {
                    'stopReason': 'tool_use',
                    'output': {'message': {'content': [
                        {'toolUse': {'toolUseId': 't1', 'name': _STRUCTURED_TOOL_NAME,
                                     'input': {'claims': [{'text': 'Lan làm demo.', 'source_ids': ['s0']}],
                                               'clarification': None, 'follow_up': None, 'tool_calls': None}}},
                    ]}},
                    'usage': {
                        'inputTokens': 420,
                        'outputTokens': 35,
                        'cacheReadInputTokens': 2100,
                        'cacheWriteInputTokens': 0,
                    },
                }
            return {
                'stopReason': 'end_turn',
                'output': {'message': {'content': [{'text': 'ok'}]}},
                'usage': {'inputTokens': 10, 'outputTokens': 2, 'cacheWriteInputTokens': 1800},
            }

    adapter = BedrockConverseCompletion(model='us.anthropic.claude-sonnet-4-6', client=FakeClaudeClient())
    # Two turns with different source ID lists must produce IDENTICAL toolSpec JSON for prompt caching!
    s1 = voice_schema('answer', [{'id': 's0'}, {'id': 's1'}])
    s2 = voice_schema('answer', [{'id': 's0'}, {'id': 's1'}, {'id': 's2'}, {'id': 's3'}])
    r1 = adapter.complete_structured('Câu 1?', system=VOICE_SYSTEM, schema=s1)
    r2 = adapter.complete_structured('Câu 2?', system=VOICE_SYSTEM, schema=s2)
    assert r1.usage == {'input_tokens': 420, 'output_tokens': 35, 'cache_read_tokens': 2100, 'cache_write_tokens': 0}
    assert seen[0]['system'] == [{'text': VOICE_SYSTEM}, {'cachePoint': {'type': 'default'}}]
    assert seen[0]['toolConfig']['tools'][0]['toolSpec']['inputSchema'] == seen[1]['toolConfig']['tools'][0]['toolSpec']['inputSchema']
    item_schema = seen[0]['toolConfig']['tools'][0]['toolSpec']['inputSchema']['json']['properties']['claims']['items']['properties']['source_ids']['items']
    assert item_schema == {'type': 'string', 'pattern': '^s[0-9]+$'}
    # Original voice_schema object must NOT be mutated.
    assert s1['properties']['claims']['items']['properties']['source_ids']['items']['enum'] == ['s0', 's1']

    # Short system prompt (VERIFY_SYSTEM < 3400 chars) and uncached Bedrock models must NOT attach cachePoint,
    # whereas Amazon Nova models attach cachePoint when system prompt meets the threshold.
    adapter.complete_structured('Verify?', system=VERIFY_SYSTEM, schema=voice_schema('verify'))
    assert seen[2]['system'] == [{'text': VERIFY_SYSTEM}]
    assert _cacheable_schema(voice_schema('verify')) == voice_schema('verify')

    nova = BedrockConverseCompletion(model='amazon.nova-lite-v1:0', client=FakeClaudeClient())
    r_nova = nova.complete_structured('Câu 3?', system=VOICE_SYSTEM, schema=s1)
    assert seen[3]['system'] == [{'text': VOICE_SYSTEM}, {'cachePoint': {'type': 'default'}}]
    assert seen[3]['toolConfig']['tools'][0]['toolSpec']['inputSchema'] == seen[0]['toolConfig']['tools'][0]['toolSpec']['inputSchema']
    assert r_nova.usage == {'input_tokens': 420, 'output_tokens': 35, 'cache_read_tokens': 2100, 'cache_write_tokens': 0}

    other = BedrockConverseCompletion(model='meta.llama3-3-70b-instruct-v1:0', client=FakeClaudeClient())
    other.complete_structured('Câu 3b?', system=VOICE_SYSTEM, schema=s1)
    assert seen[4]['system'] == [{'text': VOICE_SYSTEM}]
    assert seen[4]['toolConfig']['tools'][0]['toolSpec']['inputSchema'] == {'json': s1}

    # Fail-open retry if Bedrock ever rejects cachePoint with ValidationException.
    retry_calls = []

    class NoCacheClient:
        def converse(self, **request):
            retry_calls.append(request)
            if any('cachePoint' in block for block in request.get('system', [])):
                exc = RuntimeError('validation failed')
                exc.response = {
                    'ResponseMetadata': {'HTTPStatusCode': 400},
                    'Error': {'Code': 'ValidationException', 'Message': 'cachePoint is not supported for this profile'},
                }
                raise exc
            return {
                'stopReason': 'tool_use',
                'output': {'message': {'content': [
                    {'toolUse': {'toolUseId': 't1', 'name': _STRUCTURED_TOOL_NAME,
                                 'input': {'claims': [{'text': 'Fallback ok.', 'source_ids': ['s0']}],
                                           'clarification': None, 'follow_up': None, 'tool_calls': None}}},
                ]}},
                'usage': {'inputTokens': 20, 'outputTokens': 10},
            }

    fallback_adapter = BedrockConverseCompletion(model='us.anthropic.claude-sonnet-4-6', client=NoCacheClient())
    res = fallback_adapter.complete_structured('Câu 4?', system=VOICE_SYSTEM, schema=s1)
    assert json.loads(res.text)['claims'][0]['text'] == 'Fallback ok.'
    assert len(retry_calls) == 2
    assert retry_calls[1]['system'] == [{'text': VOICE_SYSTEM}]
    assert retry_calls[1]['toolConfig']['tools'][0]['toolSpec']['inputSchema'] == {'json': s1}

    # Worker timing forwarder includes cache_read/cache_write counts safely.
    caplog.clear()
    rid = '00000000-0000-4000-8000-000000000555'
    sid = '00000000-0000-4000-8000-000000000666'
    stderr = json.dumps({
        'type': 'voice_stage', 'request_id': rid, 'span_id': sid,
        'stage': 'generation', 'elapsed_ms': 710, 'status': 'ok',
        'cache_read_tokens': 2100, 'cache_write_tokens': 0,
    })
    with caplog.at_level(logging.INFO, logger='shared.voice_trace'):
        meeting_voice_completion._log_worker_timings(stderr)
    logged = '\n'.join(r.message for r in caplog.records)
    assert 'stage=generation elapsed_ms=710 status=ok cache_read=2100 cache_write=0' in logged


def test_voice_transient_retry_recovers_verify_and_generation_and_raises_verify_timeout(monkeypatch, caplog):
    import logging
    from uuid import uuid4
    from control_plane import meeting_voice_completion
    from shared.voice_knowledge import VERIFY_SYSTEM
    from worker import engine

    monkeypatch.setattr(engine, '_VOICE_TRANSIENT_RETRY_BACKOFF_S', 0.0)
    rid = str(uuid4())
    monkeypatch.setenv('TINA_CHAT_SESSION', f'meeting-knowledge-{rid}')
    monkeypatch.delenv('TINA_ALLOW_FALLBACK_RETRY', raising=False)

    timeouts_seen: list[tuple[str, float | None]] = []
    attempts = {'gen': 0, 'verify': 0}

    def factory(*, timeout=None):
        def _complete(prompt, *, system='', schema=None):
            stage = 'verify' if system == VERIFY_SYSTEM else 'gen'
            timeouts_seen.append((stage, timeout))
            attempts[stage] += 1
            if stage == 'gen' and attempts['gen'] == 1:
                raise LLMError('PRIVATE read timeout') from httpx.ReadTimeout('PRIVATE socket')
            if stage == 'verify' and attempts['verify'] == 1:
                raise LLMError('PRIVATE 503 body', status_code=503)
            if stage == 'verify':
                return SimpleNamespace(text='{"approved":true,"reason":null,"claim_indexes":[]}')
            return SimpleNamespace(text=json.dumps({
                'claims': [{'text': 'Lan phụ trách demo.', 'source_ids': ['s0']}],
                'clarification': None, 'follow_up': None, 'tool_calls': None,
            }))
        return SimpleNamespace(name='openai-compat', complete_structured=_complete, complete=_complete)

    monkeypatch.setattr(engine, 'completion_from_env', factory)
    events = []
    stream = SimpleNamespace(xadd=lambda _, e: events.append(json.loads(e['event'])), expire=lambda *_: None)
    source = {'mode': 'voice', 'question': 'Ai phụ trách demo?',
              'sources': [{'id': 's0', 'kind': 'transcript', 'quote': 'Lan phụ trách demo.'}]}
    with caplog.at_level(logging.INFO, logger='shared.voice_trace'):
        engine._run_meeting_knowledge(stream, 'out', {'entrypoint': {'inline': PREFIX + json.dumps({
            'request_id': rid, 'text': json.dumps(source, ensure_ascii=False)})}})

    assert attempts == {'gen': 2, 'verify': 2}
    verify_timeouts = [t for s, t in timeouts_seen if s == 'verify']
    assert verify_timeouts and all(10 < t <= 15 for t in verify_timeouts)
    gen_timeouts = [t for s, t in timeouts_seen if s == 'gen']
    assert gen_timeouts and all(15 <= t <= 20 for t in gen_timeouts)

    deltas = [json.loads(e['text']) for e in events if e.get('type') == 'message-delta']
    assert len(deltas) == 1 and deltas[0]['claims'][0]['text'] == 'Lan phụ trách demo.'
    assert deltas[0]['verification'] == ['approved']
    assert 'PRIVATE' not in caplog.text

    # Forward emitted JSON spans through _log_worker_timings and verify retries=1 is surfaced cleanly.
    raw_stderr = '\n'.join(r.message for r in caplog.records if r.name == 'shared.voice_trace')
    caplog.clear()
    with caplog.at_level(logging.INFO, logger='shared.voice_trace'):
        meeting_voice_completion._log_worker_timings(raw_stderr)
    forwarded = '\n'.join(r.message for r in caplog.records)
    assert 'stage=generation' in forwarded and 'status=ok retries=1' in forwarded
    assert 'stage=verify' in forwarded and 'status=ok retries=1' in forwarded
    assert 'PRIVATE' not in forwarded


def test_voice_verify_failure_logs_safe_error_details_without_retrying_non_transient(monkeypatch, caplog):
    import logging
    from uuid import uuid4
    from control_plane import meeting_voice_completion
    from llm.errors import LLMAuthError
    from shared.voice_knowledge import VERIFY_SYSTEM
    from worker import engine

    monkeypatch.setattr(engine, '_VOICE_TRANSIENT_RETRY_BACKOFF_S', 0.0)
    monkeypatch.delenv('TINA_ALLOW_FALLBACK_RETRY', raising=False)

    # 1. Persistent 503 on verify retries once then logs status_code=503 error=LLMError reason=unavailable (no secrets).
    rid1 = str(uuid4())
    monkeypatch.setenv('TINA_CHAT_SESSION', f'meeting-knowledge-{rid1}')
    verify_calls = []

    def factory_503(*, timeout=None):
        def _complete(prompt, *, system='', schema=None):
            if system == VERIFY_SYSTEM:
                verify_calls.append(timeout)
                raise LLMError('SECRET-API-KEY upstream overloaded', status_code=503)
            return SimpleNamespace(text='{"claims":[{"text":"Lan làm demo.","source_ids":["s0"]}]}')
        return SimpleNamespace(name='openai-compat', complete_structured=_complete, complete=_complete)

    monkeypatch.setattr(engine, 'completion_from_env', factory_503)
    events = []
    stream = SimpleNamespace(xadd=lambda _, e: events.append(json.loads(e['event'])), expire=lambda *_: None)
    source = {'mode': 'voice_summary_map', 'question': 'Tóm tắt cuộc họp',
              'sources': [{'id': 's0', 'kind': 'transcript', 'quote': 'Lan làm demo.'}]}
    with caplog.at_level(logging.INFO, logger='shared.voice_trace'):
        engine._run_meeting_knowledge(stream, 'out', {'entrypoint': {'inline': PREFIX + json.dumps({
            'request_id': rid1, 'text': json.dumps(source, ensure_ascii=False)})}})
    assert len(verify_calls) == 2
    assert json.loads(events[0]['text'])['reason'] == 'verification_unavailable'
    stderr_503 = '\n'.join(r.message for r in caplog.records if r.name == 'shared.voice_trace')
    assert 'SECRET-API-KEY' not in stderr_503
    caplog.clear()
    with caplog.at_level(logging.INFO, logger='shared.voice_trace'):
        meeting_voice_completion._log_worker_timings(stderr_503)
    forwarded = '\n'.join(r.message for r in caplog.records)
    assert 'stage=verify' in forwarded
    assert 'status=error retries=1 reason=unavailable status_code=503 error=LLMError' in forwarded
    assert 'verify_error' in forwarded and 'status_code=503 error=LLMError' in forwarded
    assert 'SECRET-API-KEY' not in forwarded

    # 2. Non-transient 401 LLMAuthError on verify is NOT retried and logs status_code=401 error=LLMAuthError.
    rid2 = str(uuid4())
    monkeypatch.setenv('TINA_CHAT_SESSION', f'meeting-knowledge-{rid2}')
    auth_calls = []

    def factory_401(*, timeout=None):
        def _complete(prompt, *, system='', schema=None):
            if system == VERIFY_SYSTEM:
                auth_calls.append(1)
                raise LLMAuthError('SECRET-TOKEN rejected', status_code=401)
            return SimpleNamespace(text='{"claims":[{"text":"Lan làm demo.","source_ids":["s0"]}]}')
        return SimpleNamespace(name='openai-compat', complete_structured=_complete, complete=_complete)

    monkeypatch.setattr(engine, 'completion_from_env', factory_401)
    caplog.clear()
    events2 = []
    stream2 = SimpleNamespace(xadd=lambda _, e: events2.append(json.loads(e['event'])), expire=lambda *_: None)
    with caplog.at_level(logging.INFO, logger='shared.voice_trace'):
        engine._run_meeting_knowledge(stream2, 'out', {'entrypoint': {'inline': PREFIX + json.dumps({
            'request_id': rid2, 'text': json.dumps(source, ensure_ascii=False)})}})
    assert len(auth_calls) == 1
    stderr_401 = '\n'.join(r.message for r in caplog.records if r.name == 'shared.voice_trace')
    caplog.clear()
    with caplog.at_level(logging.INFO, logger='shared.voice_trace'):
        meeting_voice_completion._log_worker_timings(stderr_401)
    forwarded_401 = '\n'.join(r.message for r in caplog.records)
    assert 'status=error reason=auth status_code=401 error=LLMAuthError' in forwarded_401
    assert 'retries=' not in forwarded_401
    assert 'SECRET-TOKEN' not in forwarded_401

    # 3. HTTP-200 malformed JSON verdict on verify emits voice_verify_error with JSONDecodeError (no secrets).
    rid3 = str(uuid4())
    monkeypatch.setenv('TINA_CHAT_SESSION', f'meeting-knowledge-{rid3}')

    def factory_bad_json(*, timeout=None):
        def _complete(prompt, *, system='', schema=None):
            if system == VERIFY_SYSTEM:
                return SimpleNamespace(text='PRIVATE NOT JSON')
            return SimpleNamespace(text='{"claims":[{"text":"Lan làm demo.","source_ids":["s0"]}]}')
        return SimpleNamespace(name='openai-compat', complete_structured=_complete, complete=_complete)

    monkeypatch.setattr(engine, 'completion_from_env', factory_bad_json)
    caplog.clear()
    events3 = []
    stream3 = SimpleNamespace(xadd=lambda _, e: events3.append(json.loads(e['event'])), expire=lambda *_: None)
    with caplog.at_level(logging.INFO, logger='shared.voice_trace'):
        engine._run_meeting_knowledge(stream3, 'out', {'entrypoint': {'inline': PREFIX + json.dumps({
            'request_id': rid3, 'text': json.dumps(source, ensure_ascii=False)})}})
    assert json.loads(events3[0]['text'])['reason'] == 'verification_unavailable'
    stderr_json = '\n'.join(r.message for r in caplog.records if r.name == 'shared.voice_trace')
    assert 'PRIVATE NOT JSON' not in stderr_json
    caplog.clear()
    with caplog.at_level(logging.INFO, logger='shared.voice_trace'):
        meeting_voice_completion._log_worker_timings(stderr_json)
    forwarded_json = '\n'.join(r.message for r in caplog.records)
    assert 'verify_error' in forwarded_json and 'error=JSONDecodeError' in forwarded_json
    assert 'PRIVATE' not in forwarded_json

    # 4. chatgpt-plan 429 is NOT retried.
    assert engine._is_transient_voice_error(LLMError('quota', status_code=429), provider_name='chatgpt-plan') is False
    assert engine._is_transient_voice_error(LLMError('quota', status_code=429), provider_name='openai-compat') is True
    assert engine._is_transient_voice_error(LLMError('503', status_code=503), provider_name='chatgpt-plan') is True
    assert engine._is_transient_voice_error(LLMError('400', status_code=400), provider_name='openai-compat') is False






