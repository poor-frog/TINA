"""Voice harness isolation, bounded cancellation and independent source verification."""
import json
from types import SimpleNamespace

import pytest

from worker import voice_sandbox


def test_meeting_assistant_uses_the_chat_harness_and_checks_citations(monkeypatch):
    from shared.meeting_knowledge import PREFIX
    from worker import engine

    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-test')
    monkeypatch.setattr(engine, 'completion_from_env', lambda **_: pytest.fail('Expected the chat harness'))
    calls, events = [], []

    def complete(prompt, system, schema, **options):
        calls.append(options)
        assert options['current']()
        assert json.loads(prompt)['question'] == 'Who owns the demo?'
        return '{"claims":[{"text":"Lan owns it.","source_ids":["s0"]}]}'

    monkeypatch.setattr(voice_sandbox, 'complete', complete)
    stream = SimpleNamespace(xadd=lambda _, frame: events.append(json.loads(frame['event'])), expire=lambda *_: None)
    text = json.dumps({'mode': 'meeting_assistant', 'question': 'Who owns the demo?',
                       'sources': [{'id': 's0', 'quote': 'Lan owns the demo.'}]})
    engine._run_meeting_knowledge(stream, 'out', {'entrypoint': {'inline': PREFIX + json.dumps({'request_id': 'test', 'text': text})}})
    assert calls[0]['meeting_assistant'] is True
    assert json.loads(events[0]['text'])['claims'][0]['source_ids'] == ['s0']
    assert events[-1]['type'] == 'turn-complete'


def test_runner_has_no_native_tools_mcp_writes_or_cli_resume(tmp_path):
    calls=[]
    class Harness:
        def prepare(self, work, chat_root=None): assert work==chat_root==tmp_path
        def run_turn(self, work, prompt, **kwargs):
            calls.append((prompt,kwargs))
            yield {'type':'message-delta','text':'Unverified draft must not escape'}
            yield {'type':'done','ok':True,'reply':'{"tool_calls":[]}'}
    result=voice_sandbox.run({'system':'JSON only','prompt':'Authorized question and excerpts','schema':{},'model':'chosen'},tmp_path,Harness())
    assert result=={'ok':True,'reply':'{"tool_calls":[]}'}
    assert calls[0][1]['allowed_tools']==() and calls[0][1]['session'] is None
    assert calls[0][1]['output_schema']=={}
    assert calls[0][1]['mcp_servers']=={} and json.loads((tmp_path/'mcp-empty.json').read_text())=={'mcpServers':{}}
    assert (tmp_path/'CLAUDE.md').read_text()=='JSON only'
    assert not (tmp_path/'GEMINI.md').exists()


@pytest.mark.parametrize('mode,repaired,valid', [
    ('voice', '{"claims":[{"text":"Lan phụ trách demo.","source_ids":["s0"]}]}', True),
    ('voice', 'still malformed', False),
    ('voice', '{"claims":[],"tool_calls":[{"name":"search_meeting","query":"demo"}]}', False),
    ('voice_plan', '{"tool_calls":[{"name":"search_meeting","arguments":{"query":"demo"}}]}', True),
    ('voice_plan', '{"tool_calls":[{"name":"search_web","query":"private demo"}]}', False),
])
@pytest.mark.parametrize('stopped', [False, True])
def test_sandbox_format_repairs_once_with_existing_validators_and_turn_fences(monkeypatch, mode, repaired, valid, stopped):
    from worker import engine
    from shared.meeting_knowledge import PREFIX
    from shared.voice_knowledge import VOICE_FORMAT_SYSTEM, VOICE_PLAN_SYSTEM, VERIFY_SYSTEM
    from shared.voice_schema import voice_schema
    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-format')
    monkeypatch.setenv('REDIS_URL', 'redis://synthetic')
    held = ['session:turn']; events = []; candidates = []; repairs = []; reviews = []
    monkeypatch.setattr('redis.from_url', lambda *a, **k: SimpleNamespace(get=lambda _: held[0], close=lambda: None))
    def candidate(prompt, system, schema, **kwargs):
        candidates.append(schema)
        expected = voice_schema('plan', tools=['search_meeting']) if mode == 'voice_plan' else voice_schema('answer', [{'id':'s0'}])
        assert schema == expected
        return 'Prose around {"claims":[]} must not be spoken.'
    def structured(prompt, *, system, schema):
        if system == VERIFY_SYSTEM:
            reviews.append(True); return SimpleNamespace(text='{"approved":true}')
        if mode == 'voice_plan': assert system.startswith(VOICE_PLAN_SYSTEM)
        else: assert system == VOICE_FORMAT_SYSTEM
        repairs.append(json.loads(prompt))
        if stopped: held[0] = None
        return SimpleNamespace(text=repaired)
    monkeypatch.setattr(voice_sandbox, 'complete', candidate)
    monkeypatch.setattr(engine, 'completion_from_env', lambda **_: SimpleNamespace(complete_structured=structured))
    source = {'mode':mode, 'question':'Ai phụ trách demo?', 'use_sandbox_agent':True, 'tools_remaining':0,
              'sources':[{'id':'s0','quote':'Lan phụ trách demo.'}], 'available_tools':['search_meeting']}
    payload = {'request_id':'format', 'voice_turn':{'meeting_id':1,'holder':'session:turn'}, 'text':json.dumps(source)}
    stream = SimpleNamespace(xadd=lambda _, e: events.append(json.loads(e['event'])), expire=lambda *_: None)
    engine._run_meeting_knowledge(stream, 'out', {'entrypoint':{'inline':PREFIX+json.dumps(payload)}})
    assert len(candidates) == len(repairs) == 1
    assert 'Prose around' in repairs[0]['invalid_output']
    output = [json.loads(e['text']) for e in events if e['type']=='message-delta']
    if stopped or not valid and mode == 'voice_plan':
        assert not output and not reviews
    elif valid:
        if mode == 'voice_plan': assert output == [json.loads(repaired)]
        else: assert output[0]['verification'] == ['approved']
        assert len(reviews) == int(mode == 'voice')
    else:
        assert output == [{'claims':[], 'reason':'generation_format_invalid'}] and not reviews
    assert events[-1] == {'type':'turn-complete'}


@pytest.mark.parametrize('mode', ['voice', 'voice_plan'])
def test_harness_service_failure_does_not_become_a_format_retry_or_direct_fallback(monkeypatch, mode):
    from worker import engine
    from shared.meeting_knowledge import PREFIX
    monkeypatch.setenv('TINA_CHAT_SESSION', 'meeting-knowledge-service-error')
    monkeypatch.setenv('REDIS_URL', 'redis://synthetic')
    monkeypatch.setattr('redis.from_url', lambda *a, **k: SimpleNamespace(get=lambda _: 'session:turn', close=lambda: None))
    def unavailable(*a, **k): raise RuntimeError('synthetic harness unavailable')
    def unexpected(*a, **k): pytest.fail('Service failures must not trigger format repair')
    monkeypatch.setattr(voice_sandbox, 'complete', unavailable)
    monkeypatch.setattr(engine, 'completion_from_env', lambda **_: SimpleNamespace(complete_structured=unexpected))
    source = {'mode':mode, 'question':'Ai?', 'use_sandbox_agent':True, 'sources':[], 'available_tools':[]}
    events = []; payload = {'request_id':'error', 'voice_turn':{'meeting_id':1,'holder':'session:turn'}, 'text':json.dumps(source)}
    engine._run_meeting_knowledge(SimpleNamespace(xadd=lambda _, e:events.append(json.loads(e['event'])),expire=lambda *_:None),
        'out', {'entrypoint':{'inline':PREFIX+json.dumps(payload)}})
    assert events == [{'type':'turn-complete'}]


def test_well_formed_but_unsupported_sandbox_answer_is_not_a_format_error(monkeypatch):
    from worker import engine
    from shared.meeting_knowledge import PREFIX
    from shared.voice_knowledge import VERIFY_SYSTEM, VOICE_REPAIR_SYSTEM
    monkeypatch.setenv('TINA_CHAT_SESSION','meeting-knowledge-unsupported')
    monkeypatch.setenv('REDIS_URL','redis://synthetic')
    monkeypatch.setattr('redis.from_url',lambda *a,**k:SimpleNamespace(get=lambda _:'session:turn',close=lambda:None))
    raw='{"claims":[{"text":"Minh phụ trách demo.","source_ids":["s0"]}]}'
    monkeypatch.setattr(voice_sandbox,'complete',lambda *a,**k:raw)
    systems=[];events=[]
    def structured(prompt,*,system,schema):
        systems.append(system)
        assert system in (VERIFY_SYSTEM,VOICE_REPAIR_SYSTEM)
        return SimpleNamespace(text=raw if system==VOICE_REPAIR_SYSTEM else '{"approved":false,"reason":"contradiction","claim_indexes":[0]}')
    monkeypatch.setattr(engine,'completion_from_env',lambda **_:SimpleNamespace(complete_structured=structured))
    source={'mode':'voice','question':'Ai?','use_sandbox_agent':True,'sources':[{'id':'s0','quote':'Lan phụ trách demo.'}]}
    payload={'request_id':'unsupported','voice_turn':{'meeting_id':1,'holder':'session:turn'},'text':json.dumps(source)}
    engine._run_meeting_knowledge(SimpleNamespace(xadd=lambda _,e:events.append(json.loads(e['event'])),expire=lambda *_:None),
        'out',{'entrypoint':{'inline':PREFIX+json.dumps(payload)}})
    assert json.loads(events[0]['text'])['reason']=='verification_rejected'
    assert systems.count(VOICE_REPAIR_SYSTEM)==1 and systems.count(VERIFY_SYSTEM)==2


@pytest.mark.parametrize('cancel', [False,True])
def test_process_deadline_and_stop_kill_the_harness_group(monkeypatch,cancel):
    monkeypatch.setenv('TINA_MOUNTS','[]')
    monkeypatch.setenv('REDIS_URL','private-data-plane')
    monkeypatch.setenv('TINA_AGENT_IDENTITY_TOKEN','private-identity-token')
    real=voice_sandbox.subprocess.Popen;processes=[]
    def spawn(args,**kwargs):
        assert 'REDIS_URL' not in kwargs['env'] and 'TINA_AGENT_IDENTITY_TOKEN' not in kwargs['env']
        process=real([args[0],'-c','import time;time.sleep(60)'],**kwargs)
        processes.append(process);return process
    monkeypatch.setattr(voice_sandbox.subprocess,'Popen',spawn)
    checks=[]
    def current():
        checks.append(True);return not cancel or len(checks)==1
    with pytest.raises((TimeoutError,RuntimeError)):
        voice_sandbox.complete('input','system',{},timeout=.1,current=current)
    assert processes and processes[0].poll() is not None


def test_personal_workspace_mounts_refuse_sandbox_start(monkeypatch):
    monkeypatch.setenv('TINA_MOUNTS','[{"path":"/private/workspace"}]')
    with pytest.raises(RuntimeError,match='must not mount'):
        voice_sandbox.complete('input','system',{},timeout=1,current=lambda:True)


def test_timeout_kills_descendants_after_the_group_leader_exits(monkeypatch,tmp_path):
    import os
    import signal
    import sys
    import time
    monkeypatch.setenv('TINA_MOUNTS','[]')
    heartbeat=tmp_path/'heartbeat';real=voice_sandbox.subprocess.Popen;processes=[]
    child="import sys,time;from pathlib import Path\np=Path(sys.argv[1])\nwhile True:p.write_text(str(time.monotonic_ns()));time.sleep(.01)"
    parent=("import subprocess,sys,time,json;from pathlib import Path;"
            "subprocess.Popen([sys.executable,'-c',sys.argv[1],sys.argv[2]]);"
            "p=Path(sys.argv[2])\nwhile not p.exists():time.sleep(.01)\n"
            "print(json.dumps({'ok':True,'reply':'{}'}),flush=True)")
    def spawn(args,**kwargs):
        process=real([sys.executable,'-c',parent,child,str(heartbeat)],**kwargs)
        processes.append(process);return process
    monkeypatch.setattr(voice_sandbox.subprocess,'Popen',spawn)
    try:
        with pytest.raises(TimeoutError):voice_sandbox.complete('input','system',{},timeout=1,current=lambda:True)
        assert processes[0].poll()==0 and heartbeat.exists()
        last=heartbeat.read_text();time.sleep(.15)
        assert heartbeat.read_text()==last, 'no descendant may keep running after timeout'
    finally:
        for process in processes:
            try:os.killpg(process.pid,signal.SIGKILL)
            except ProcessLookupError:pass
            process.communicate(timeout=2)


def test_finally_cleanup_timeout_does_not_mask_original_error(monkeypatch):
    import subprocess as sp
    monkeypatch.setenv('TINA_MOUNTS', '[]')
    closed = []

    class FakePipe:
        def __init__(self, name): self.name = name
        def close(self): closed.append(self.name)

    class StuckProcess:
        pid = 999999
        returncode = None
        stdin = FakePipe('stdin')
        stdout = FakePipe('stdout')
        stderr = None

        def communicate(self, input=None, timeout=None):
            raise sp.TimeoutExpired(cmd='python', timeout=timeout or 1)

        def wait(self, timeout=None):
            raise sp.TimeoutExpired(cmd='python', timeout=timeout or 1)

    monkeypatch.setattr(voice_sandbox.subprocess, 'Popen', lambda *a, **kw: StuckProcess())
    monkeypatch.setattr(voice_sandbox.os, 'killpg', lambda *a, **kw: None)
    checks = []
    def current():
        checks.append(True)
        return len(checks) == 1
    with pytest.raises(RuntimeError, match='Voice sandbox turn cancelled'):
        voice_sandbox.complete('input', 'system', {}, timeout=1, current=current)
    assert 'stdin' in closed and 'stdout' in closed


@pytest.mark.parametrize('stop_at',['candidate','verify'])
def test_stop_prevents_later_model_calls_and_worker_publication(monkeypatch,stop_at):
    from worker import engine
    from shared.meeting_knowledge import PREFIX
    from shared.voice_knowledge import VERIFY_SYSTEM
    monkeypatch.setenv('TINA_CHAT_SESSION','meeting-knowledge-stopped')
    monkeypatch.setenv('REDIS_URL','redis://synthetic')
    held=['session:turn'];events=[];calls=[];closed=[]
    monkeypatch.setattr('redis.from_url',lambda *a,**kw:SimpleNamespace(get=lambda _:held[0],close=lambda:closed.append(True)))
    def candidate(*args,**kwargs):
        if stop_at=='candidate':held[0]=None
        return '{"claims":[{"text":"Lan phụ trách demo.","source_ids":["s0"]}]}'
    def structured(prompt,*,system,schema):
        calls.append(system);held[0]=None
        return SimpleNamespace(text='{"approved":false,"reason":"unsupported_claim","claim_indexes":[0]}')
    monkeypatch.setattr(voice_sandbox,'complete',candidate)
    monkeypatch.setattr(engine,'completion_from_env',lambda **_:SimpleNamespace(complete_structured=structured))
    payload={'request_id':'stopped','voice_turn':{'meeting_id':1,'holder':'session:turn'},
             'text':json.dumps({'mode':'voice','question':'Ai?','use_sandbox_agent':True,'sources':[{'id':'s0','quote':'Lan phụ trách demo.'}]})}
    stream=SimpleNamespace(xadd=lambda _,e:events.append(json.loads(e['event'])),expire=lambda *_:None)
    engine._run_meeting_knowledge(stream,'out',{'entrypoint':{'inline':PREFIX+json.dumps(payload)}})
    assert calls==([VERIFY_SYSTEM] if stop_at=='verify' else [])
    assert events==[{'type':'turn-complete'}] and closed==[True]


@pytest.mark.parametrize('cancel',[False,True])
def test_planning_timeout_fallback_requires_a_current_turn(monkeypatch,cancel):
    from worker import engine
    from shared.meeting_knowledge import PREFIX
    monkeypatch.setenv('TINA_CHAT_SESSION','meeting-knowledge-plan-timeout')
    monkeypatch.setenv('REDIS_URL','redis://synthetic')
    held=['session:turn'];events=[]
    monkeypatch.setattr('redis.from_url',lambda *a,**kw:SimpleNamespace(get=lambda _:held[0],close=lambda:None))
    def timeout(*a,**kw):
        if cancel:held[0]=None
        raise TimeoutError()
    monkeypatch.setattr(voice_sandbox,'complete',timeout)
    monkeypatch.setattr(engine,'completion_from_env',lambda **_:SimpleNamespace())
    payload={'request_id':'plan-timeout','voice_turn':{'meeting_id':1,'holder':'session:turn'},
             'text':json.dumps({'mode':'voice_plan','question':'Ai?','use_sandbox_agent':True,'available_tools':[]})}
    stream=SimpleNamespace(xadd=lambda _,e:events.append(json.loads(e['event'])),expire=lambda *_:None)
    engine._run_meeting_knowledge(stream,'out',{'entrypoint':{'inline':PREFIX+json.dumps(payload)}})
    assert any(e.get('type')=='message-delta' for e in events) is not cancel
    assert events[-1]=={'type':'turn-complete'}


@pytest.mark.parametrize('mode',['voice_source_intent','voice_summary_verify'])
def test_api_only_sandbox_stages_also_discard_results_after_stop(monkeypatch,mode):
    from worker import engine
    from shared.meeting_knowledge import PREFIX
    monkeypatch.setenv('TINA_CHAT_SESSION','meeting-knowledge-api-stage')
    monkeypatch.setenv('REDIS_URL','redis://synthetic')
    held=['session:turn'];events=[];calls=[]
    monkeypatch.setattr('redis.from_url',lambda *a,**kw:SimpleNamespace(get=lambda _:held[0],close=lambda:None))
    def completion(*args,**kwargs):
        calls.append(True);held[0]=None
        return SimpleNamespace(text='{"route":"meeting"}')
    monkeypatch.setattr(engine,'completion_from_env',lambda **_:SimpleNamespace(complete_structured=completion,complete=completion))
    def unexpected_harness(*a,**kw):raise AssertionError('API-only stages must not start CLI')
    monkeypatch.setattr(voice_sandbox,'complete',unexpected_harness)
    source={'mode':mode,'question':'Synthetic','sources':[],'use_sandbox_agent':True}
    if mode=='voice_summary_verify':
        source.update(sources=[{'id':'s0','quote':'Lan phụ trách demo.'}],
                      proposed_reply={'claims':[{'text':'Lan phụ trách demo.','source_ids':['s0']}]})
    payload={'request_id':'api-stage','voice_turn':{'meeting_id':1,'holder':'session:turn'},'text':json.dumps(source)}
    stream=SimpleNamespace(xadd=lambda _,e:events.append(json.loads(e['event'])),expire=lambda *_:None)
    engine._run_meeting_knowledge(stream,'out',{'entrypoint':{'inline':PREFIX+json.dumps(payload)}})
    assert calls==[True] and events==[{'type':'turn-complete'}]


def test_knowledge_dispatch_removes_all_account_mounts_and_chat_tools(monkeypatch):
    from control_plane import dispatch
    from shared.config import load_settings
    from shared.units import make_dispatch,entrypoint,MEETING_KNOWLEDGE_PREFIX
    monkeypatch.setattr(dispatch,'build_mount_set',lambda *_:[{'path':'/private/alice','write':True,'primary':True},
        {'path':'/private/shared-project','write':True}])
    invocation=make_dispatch(subject='alice',trigger='message',start=entrypoint(inline=MEETING_KNOWLEDGE_PREFIX+'{}'),
        workspaces=[{'id':'alice','mode':'ro'}],context={'kind':'none','session':'meeting-knowledge-opaque'})
    env=dispatch.build_unit_env(load_settings(),invocation,unit_id='synthetic',token='synthetic')
    assert env['TINA_MOUNTS']==env['TINA_WORKSPACES']==env['TINA_UNIT_TOOLS']=='[]'
    assert env['TINA_WORKSPACE_PATH'].startswith('/tmp/')


@pytest.mark.parametrize('approved',[True,False])
def test_harness_candidate_still_requires_independent_verification(monkeypatch,approved):
    from worker import engine
    from shared.meeting_knowledge import PREFIX
    from shared.voice_knowledge import VERIFY_SYSTEM
    monkeypatch.setenv('TINA_CHAT_SESSION','meeting-knowledge-sandbox-test')
    monkeypatch.setenv('REDIS_URL','redis://synthetic')
    monkeypatch.setattr('redis.from_url', lambda *args,**kwargs:SimpleNamespace(get=lambda _:'session:turn',close=lambda:None))
    calls=[];events=[]
    def candidate(prompt,system,schema,**kwargs):
        assert kwargs['current']();calls.append(json.loads(prompt))
        return '{"claims":[{"text":"Lan phụ trách demo.","source_ids":["s0"]}]}'
    monkeypatch.setattr(voice_sandbox,'complete',candidate)
    def structured(prompt,*,system,schema):
        return SimpleNamespace(text=json.dumps({'approved':approved}) if system==VERIFY_SYSTEM else '{"claims":[]}')
    monkeypatch.setattr(engine,'completion_from_env',lambda **_:SimpleNamespace(complete_structured=structured))
    source={'mode':'voice','question':'Ai phụ trách demo?','sources':[{'id':'s0','quote':'Lan phụ trách demo.'}], 'use_sandbox_agent':True}
    payload={'request_id':'sandbox-test','text':json.dumps(source),'voice_turn':{'meeting_id':1,'holder':'session:turn'}}
    stream=SimpleNamespace(get=lambda _:'session:turn',xadd=lambda _,e:events.append(json.loads(e['event'])),expire=lambda *_:None)
    engine._run_meeting_knowledge(stream,'out',{'entrypoint':{'inline':PREFIX+json.dumps(payload)}})
    result=json.loads(events[0]['text'])
    assert len(calls)==1
    assert bool(result['claims']) is approved
    if approved: assert result['verification']==['approved']


def test_explicit_empty_tool_grant_disables_claude_and_unified_native_access(tmp_path, monkeypatch):
    import httpx
    from llm.claude_code import build_argv
    from llm.unified import UnifiedWorkspaceHarness

    argv = build_argv('Synthetic', allowed_tools=[])
    assert argv[argv.index('--tools') + 1] == ''

    # Phase 3: UnifiedWorkspaceHarness executes voice_sandbox.run() with zero tools, native output_schema,
    # and zero session persistence on disk.
    monkeypatch.setenv('TINA_UNIFIED_DIALECT', 'gemini')
    monkeypatch.setenv('GEMINI_API_KEY', 'test-voice-key')
    monkeypatch.setenv('TINA_AGENT_MODEL', 'gemini-3.1-flash-lite')
    monkeypatch.setenv('TINA_MOUNTS', '[]')
    seen_bodies = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_bodies.append(json.loads(request.content.decode('utf-8')))
        sse = 'data: ' + json.dumps({
            'candidates': [{'content': {'role': 'model', 'parts': [{'text': '{"tool_calls":[]}'}]}, 'finishReason': 'STOP'}]
        }) + '\n\n'
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=sse.encode('utf-8'))

    harness = UnifiedWorkspaceHarness(http_transport=httpx.MockTransport(handler))
    schema = {'type': 'object', 'properties': {'tool_calls': {'type': 'array'}}, 'required': ['tool_calls']}
    result = voice_sandbox.run(
        {'system': 'JSON only', 'prompt': 'Authorized question', 'schema': schema, 'model': 'gemini-3.1-flash-lite'},
        tmp_path,
        harness,
    )
    assert result == {'ok': True, 'reply': '{"tool_calls": []}'}
    assert len(seen_bodies) == 1
    assert 'tools' not in seen_bodies[0]
    assert seen_bodies[0]['generationConfig']['responseMimeType'] == 'application/json'
    assert not (tmp_path / '.claude' / 'tina-unified').exists()
    # P1 #6: unified voice sandbox puts system + rules in systemInstruction (CLAUDE.md) without duplicating in user turn
    sys_text = seen_bodies[0]['systemInstruction']['parts'][0]['text']
    user_text = seen_bodies[0]['contents'][0]['parts'][0]['text']
    assert 'JSON only' in sys_text and 'read-only TINA voice agent' in sys_text
    assert 'JSON only' not in user_text and 'Authorized question' in user_text


def test_phase3_voice_sandbox_relays_fallback_markers_propagates_timeout_and_rejects_oversize(tmp_path, monkeypatch):
    import sys

    monkeypatch.setenv('TINA_MOUNTS', '[]')
    monkeypatch.setenv('LANGFUSE_SECRET_KEY', 'sk-lf-must-not-leak')
    monkeypatch.setenv('LANGFUSE_PUBLIC_KEY', 'pk-lf-must-not-leak')

    seen_env: dict[str, str] = {}
    written_fd2: list[bytes] = []
    real_popen = voice_sandbox.subprocess.Popen
    real_write = voice_sandbox.os.write

    def _capture_write(fd, data):
        if fd == 2:
            written_fd2.append(data)
            return len(data)
        return real_write(fd, data)

    monkeypatch.setattr(voice_sandbox.os, 'write', _capture_write)

    child_code = (
        "import sys; sys.stdin.read(); "
        "sys.stderr.write('noisy-secret-stacktrace\\n'); "
        "sys.stderr.write('TINA_PROVIDER_FALLBACK_ELIGIBLE:rate_limit\\n'); "
        "sys.stderr.write('TINA_CHATGPT_PLAN_USAGE_LIMIT\\n'); "
        "sys.stderr.flush(); print('{\"ok\":false}'); sys.exit(1)"
    )

    def _spawn(args, **kwargs):
        seen_env.update(kwargs['env'])
        return real_popen([sys.executable, '-c', child_code], **kwargs)

    monkeypatch.setattr(voice_sandbox.subprocess, 'Popen', _spawn)
    with pytest.raises(RuntimeError, match='Voice sandbox failed'):
        voice_sandbox.complete('input', 'system', {}, timeout=12.5, current=lambda: True)

    # P0 #6: allowlisted markers relayed to fd 2; noisy stderr dropped; P0 #2: LANGFUSE_* stripped; P1 #6: timeout propagated
    relayed = b''.join(written_fd2).decode('ascii')
    assert 'TINA_PROVIDER_FALLBACK_ELIGIBLE:rate_limit' in relayed
    assert 'TINA_CHATGPT_PLAN_USAGE_LIMIT' in relayed
    assert 'noisy-secret-stacktrace' not in relayed
    assert 'LANGFUSE_SECRET_KEY' not in seen_env and 'LANGFUSE_PUBLIC_KEY' not in seen_env
    assert float(seen_env['TINA_HARNESS_TURN_TIMEOUT_SEC']) == pytest.approx(12.5, abs=0.1)

    # Oversize reply (>64KB) and done(ok=False) both fail closed in voice_sandbox.run()
    class _FailHarness:
        name = 'unified'
        def prepare(self, work, chat_root=None): pass
        def run_turn(self, work, prompt, **kwargs):
            yield {'type': 'done', 'ok': False, 'reply': 'bad'}

    with pytest.raises(RuntimeError, match='did not complete'):
        voice_sandbox.run({'system': 's', 'prompt': 'p', 'schema': {}, 'model': 'm'}, tmp_path, _FailHarness())

    class _HugeHarness:
        name = 'unified'
        def prepare(self, work, chat_root=None): pass
        def run_turn(self, work, prompt, **kwargs):
            yield {'type': 'done', 'ok': True, 'reply': 'x' * 65000}

    with pytest.raises(RuntimeError, match='did not complete'):
        voice_sandbox.run({'system': 's', 'prompt': 'p', 'schema': {}, 'model': 'm'}, tmp_path, _HugeHarness())


def test_provider_summary_without_original_web_excerpts_cannot_authorize_voice(monkeypatch):
    from worker import engine
    from shared.meeting_knowledge import PREFIX
    from shared.voice_knowledge import VERIFY_SYSTEM
    monkeypatch.delenv('TINA_AGENT_REACH_URL',raising=False)
    monkeypatch.setenv('TINA_CHAT_SESSION','meeting-knowledge-web-sandbox')
    monkeypatch.setenv('REDIS_URL','redis://synthetic')
    monkeypatch.setattr('redis.from_url',lambda *a,**kw:SimpleNamespace(get=lambda _:'session:turn',close=lambda:None))
    class Provider:
        def search(self,question):
            assert question=='What is Redis?'
            return SimpleNamespace(text='Redis is a database.',sources=[{'url':'https://redis.io','title':'Redis'}])
        def complete(self,prompt,*,system):
            assert system==VERIFY_SYSTEM and 'PRIVATE ROOM' not in prompt
            return SimpleNamespace(text='{"approved":true}')
    monkeypatch.setattr(engine,'completion_from_env',lambda **_:Provider())
    def candidate(prompt,system,schema,**kwargs):
        assert 'PRIVATE ROOM' not in prompt and kwargs['current']()
        return '{"claims":[{"text":"Redis is a database.","source_ids":["s0"]}]}'
    monkeypatch.setattr(voice_sandbox,'complete',candidate)
    source={'mode':'voice_web','question':'What is Redis?','use_sandbox_agent':True,'sources':[{'quote':'PRIVATE ROOM'}]}
    payload={'request_id':'web-sandbox','text':json.dumps(source),'voice_turn':{'meeting_id':1,'holder':'session:turn'}}
    events=[];stream=SimpleNamespace(xadd=lambda _,e:events.append(json.loads(e['event'])),expire=lambda *_:None)
    engine._run_meeting_knowledge(stream,'out',{'entrypoint':{'inline':PREFIX+json.dumps(payload)}})
    result=json.loads(events[0]['text'])
    assert result=={'reason':'web_unavailable'}


def test_cancelable_reader_polls_voice_without_changing_chat_interval(monkeypatch):
    from shared.adapters import RedisStreamReader
    blocks=[];closed=[]
    class Connection:
        def xread(self,*args,block,**kwargs):blocks.append(block);return []
        def close(self):closed.append(True)
    monkeypatch.setattr('redis.from_url',lambda *a,**kw:Connection())
    reader=RedisStreamReader('redis://synthetic');alive=[True]
    stream=reader.read_cancelable('voice',resume='0-0',should_continue=lambda:alive[0])
    assert next(stream) is None
    alive[0]=False
    assert list(stream)==[] and blocks==[250] and closed==[True]
    chat=reader.read('chat',resume='0-0');assert next(chat) is None;chat.close()
    assert blocks==[250,15000] and closed==[True,True]


def test_p0_6_voice_sandbox_strands_harness_uses_clean_claude_md_without_prompt_duplication(tmp_path):
    seen_calls = []

    class _FakeStrandsHarness:
        name = 'strands'

        def prepare(self, work, chat_root=None):
            assert work == chat_root == tmp_path

        def run_turn(self, work, prompt, **kwargs):
            seen_calls.append((prompt, kwargs))
            yield {'type': 'done', 'ok': True, 'reply': '{"claims":[]}'}

    result = voice_sandbox.run(
        {
            'system': 'STRICT VOICE SYSTEM PROMPT',
            'prompt': 'Authorized transcript excerpt',
            'schema': {'type': 'object', 'properties': {'claims': {'type': 'array'}}},
            'model': 'gemini-3.1-flash-lite',
        },
        tmp_path,
        _FakeStrandsHarness(),
    )
    assert result == {'ok': True, 'reply': '{"claims":[]}'}
    claude_md = (tmp_path / 'CLAUDE.md').read_text(encoding='utf-8')
    assert 'STRICT VOICE SYSTEM PROMPT' in claude_md
    assert 'read-only TINA voice agent' in claude_md
    prompt_sent, kwargs_sent = seen_calls[0]
    assert 'Authorized transcript excerpt' in prompt_sent
    assert 'STRICT VOICE SYSTEM PROMPT' not in prompt_sent
    assert 'Return ONLY valid JSON' not in prompt_sent
    assert kwargs_sent['allowed_tools'] == ()
    assert kwargs_sent['session'] is None
    assert kwargs_sent['output_schema'] == {'type': 'object', 'properties': {'claims': {'type': 'array'}}}
