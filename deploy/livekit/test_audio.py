"""SDK STT preserves source offsets; capability and native-filter boundaries are independent of LLM."""
import asyncio
import base64
import hmac
import hashlib
import io
import json
import sys
from types import SimpleNamespace
import wave

import httpx
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from audio import build_audio_router, NoiseStreams
from audio_stream import AudioWindows


def test_idle_noise_connection_revalidates_and_resumes_but_closes_when_revoked(monkeypatch):
    import threading
    import audio
    from starlette.websockets import WebSocketDisconnect
    current={'current':True,'noise_suppression':True};checks=[];revalidated=threading.Event()
    async def upstream(request):
        checks.append(request)
        if len(checks)>=2:revalidated.set()
        return httpx.Response(200,json=current)
    class Filter:
        def feed(self,value):return [{'seq':value['seq'],'audio':value['audio']}]
        def close(self):pass
    original=asyncio.wait_for
    async def fast_idle(task,timeout):return await original(task,.05 if timeout==15 else timeout)
    monkeypatch.setenv('LIVEKIT_API_SECRET','synthetic-livekit-secret')
    monkeypatch.setattr(audio,'NoiseStreams',Filter)
    monkeypatch.setattr(audio,'noise_ready',lambda:{'id':'webrtc'})
    monkeypatch.setattr(asyncio,'wait_for',fast_idle)
    app=FastAPI();app.include_router(build_audio_router(httpx.AsyncClient(transport=httpx.MockTransport(upstream)),'http://core'))
    with TestClient(app) as client:
        with client.websocket_connect('/audio/1/session-a/noise',subprotocols=['tina-audio-v1','cap.'+token()]) as ws:
            assert ws.receive_json()['ready'] is True
            assert revalidated.wait(2)
            ws.send_json({'type':'audio','seq':1,'audio':'AAAAAA=='})
            assert ws.receive_json()['seq']==1
            current['noise_suppression']=False
            with pytest.raises(WebSocketDisconnect):ws.receive_json()


def token(**changes):
    body={'meeting':1,'session':'session-a','url':'http://asr','token':'synthetic-asr-secret','model':'viegem'}|changes
    payload=base64.urlsafe_b64encode(json.dumps(body).encode()).decode().rstrip('=')
    return payload+'.'+hmac.new(b'synthetic-livekit-secret',b'tina-audio.v1:'+payload.encode(),'sha256').hexdigest()


def wav():
    out=io.BytesIO()
    with wave.open(out,'wb') as w:
        w.setnchannels(1);w.setsampwidth(2);w.setframerate(16000);w.writeframes(b'\0\0'*1024)
    return out.getvalue()


def test_stream_windows_keep_channel_boundaries_and_exact_tail_across_capture_gaps():
    windows=AudioWindows()
    windows.feed('ch-1:1',1000,b'\x01\0'*1024)
    windows.feed('ch-2:1',1000,b'\x02\0'*1024)
    windows.feed('ch-1:1',1200,b'\x03\0'*777)
    assert windows.window('ch-1:1',1032,512+777)==b'\x01\0'*512+b'\x03\0'*777
    assert windows.window('ch-2:1',1000,1024)==b'\x02\0'*1024
    with pytest.raises(ValueError):windows.window('ch-1:1',1064,1)
    with pytest.raises(ValueError):windows.window('ch-1:1',1200,778)


def test_stream_cache_stays_bounded_during_long_audio_and_releases_closed_turns():
    windows=AudioWindows()
    for i in range(2000):windows.feed('ch-0:1',1000+i*64,b'\x01\0'*1024)
    assert windows.held_samples<=32*16000
    with pytest.raises(ValueError):windows.window('ch-0:1',1000,10)
    windows.close('ch-0:1')
    assert windows.held_samples==0


@pytest.fixture
async def bridge(monkeypatch):
    monkeypatch.setenv('LIVEKIT_API_SECRET','synthetic-livekit-secret')
    state={'current':True,'noise_suppression':True};calls=[]
    async def upstream(request):
        calls.append(request)
        if request.url.host=='core':return httpx.Response(200,json=state)
        if state.get('block'):await state['block'].wait()
        if state.get('revoke_after'):state['current']=False
        return httpx.Response(state.get('backend_status',200),json=state.get('backend_json',{
            'text':'Lan phụ trách demo.','segments':[{'start':.1,'end':.06+1,'text':'Lan phụ trách demo.'}],
            'duration':.064,'language':'vi','timing':{'decode_ms':12}}),headers={'Server-Timing':'asr_queue;dur=7'})
    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as upstream_client:
        app=FastAPI();app.include_router(build_audio_router(upstream_client,'http://core'))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://bridge') as client:
            yield client,state,calls


async def recognize(client,cap=None,model='viegem'):
    return await client.post('/audio/1/session-a/v1/audio/transcriptions',headers={
        'Authorization':'Bearer '+(cap or token()),'X-ASR-Request-ID':'request-a'},
        data={'model':model,'response_format':'verbose_json','language':'vi','prompt':'TINA'},
        files={'file':('a.wav',wav(),'audio/wav')})


async def test_sdk_recognizes_selected_backend_once_and_preserves_raw_offsets(bridge):
    client,state,calls=bridge
    response=await recognize(client)
    assert response.status_code==200,response.text
    assert response.json()['segments'][0]['start']==.1 and response.json()['duration']==.064
    assert response.json()['timing']=={'decode_ms':12}
    assert response.headers['server-timing']=='asr_queue;dur=7'
    actual=[r for r in calls if r.url.host=='asr']
    assert len(actual)==1 and actual[0].url.path=='/v1/audio/transcriptions'
    assert actual[0].headers['authorization']=='Bearer synthetic-asr-secret'
    assert actual[0].headers['X-ASR-Request-ID']=='request-a'
    assert b'TINA' in actual[0].content and b'verbose_json' in actual[0].content
    assert len([r for r in calls if r.url.host=='core'])==2


async def test_rejects_tamper_cross_session_changed_model_and_stopped_result(bridge):
    client,state,calls=bridge
    for cap in (token()+'x',token(session='other'),token(meeting=2)):
        assert (await recognize(client,cap)).status_code==403
    assert (await recognize(client,model='gipformer')).status_code==403
    assert not any(r.url.host=='asr' for r in calls)
    state['revoke_after']=True
    assert (await recognize(client)).status_code==409


async def test_backend_rejection_is_not_retried_by_sdk_or_leaked(bridge):
    client,state,calls=bridge;state['backend_status']=400
    # Unrelated 400 must NOT fabricate 'verbose_json' (would falsely downgrade TranscriptionClient).
    state['backend_json']={'detail':'audio too short synthetic-asr-secret'}
    response=await recognize(client)
    assert response.status_code==400 and 'verbose_json' not in response.text
    assert 'synthetic-asr-secret' not in response.text
    assert len([r for r in calls if r.url.host=='asr'])==1
    # Explicit backend verbose_json rejection IS signaled cleanly without leaking raw body.
    state['backend_json']={'detail':'Currently do not support verbose_json synthetic-asr-secret'}
    response2=await recognize(client)
    assert response2.status_code==400 and 'verbose_json' in response2.text
    assert 'synthetic-asr-secret' not in response2.text


async def test_malformed_audio_never_reaches_model(bridge):
    client,state,calls=bridge
    response=await client.post('/audio/1/session-a/v1/audio/transcriptions',headers={'Authorization':'Bearer '+token()},
        files={'file':('a.wav',b'bad','audio/wav')})
    assert response.status_code==422 and not any(r.url.host=='asr' for r in calls)


def test_noise_discontinuity_and_flush_emit_every_pending_packet(monkeypatch):
    class Stream:
        def __init__(self,emit):self.emit=emit;self.frames=[];self.native=SimpleNamespace(close=lambda:None)
        def feed(self,seq,pcm):self.frames.append((seq,pcm))
        def close(self):
            for seq,pcm in self.frames:self.emit(seq,pcm)
            self.frames.clear()
    monkeypatch.setitem(sys.modules,'tina_ns',SimpleNamespace(NsStream=Stream))
    states=NoiseStreams();audio=base64.b64encode(np.zeros(1024,dtype='<f4').tobytes()).decode()
    frame={'channel':0,'seq':1,'stamp':1000,'startSample':0,'audio':audio}
    assert states.feed(frame)==[]
    assert [x['seq'] for x in states.feed(frame|{'seq':2,'stamp':2000,'startSample':1024})]==[1]
    assert [x['seq'] for x in states.flush()]==[2]
    assert not states.rows


def test_websocket_checks_scoped_permission_and_flushes_without_dropping_tail(monkeypatch):
    monkeypatch.setenv('LIVEKIT_API_SECRET','synthetic-livekit-secret')
    class Stream:
        def __init__(self,emit):self.emit=emit;self.frames=[];self.native=SimpleNamespace(close=lambda:None)
        def feed(self,seq,pcm):self.frames.append((seq,pcm))
        def close(self):
            for seq,pcm in self.frames:self.emit(seq,pcm)
    monkeypatch.setitem(sys.modules,'tina_ns',SimpleNamespace(NsStream=Stream,NativeNs=lambda:SimpleNamespace(close=lambda:None)))
    async def upstream(request):return httpx.Response(200,json={'current':True,'noise_suppression':True})
    app=FastAPI();http=httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    app.include_router(build_audio_router(http,'http://core'))
    with TestClient(app) as client:
        with client.websocket_connect('/audio/1/session-a/noise',subprotocols=['tina-audio-v1','cap.'+token()]) as ws:
            assert ws.receive_json()=={'ready':True,'filter':'webrtc'}
            audio=base64.b64encode(np.zeros(1024,dtype='<f4').tobytes()).decode()
            ws.send_json({'type':'audio','seq':1,'channel':0,'stamp':1000,'audio':audio})
            ws.send_json({'type':'flush'})
            assert ws.receive_json()=={'seq':1,'audio':audio}


def test_continuous_stt_assembles_referenced_windows_and_fences_revoked_results(monkeypatch):
    monkeypatch.setenv('LIVEKIT_API_SECRET','synthetic-livekit-secret')
    state={'current':True,'noise_suppression':True};calls=[]
    async def upstream(request):
        if request.url.host=='core':return httpx.Response(200,json=state)
        calls.append(request)
        state['current']=not state.get('revoke_after',False)
        return httpx.Response(200,json={'text':'Lan làm demo.','segments':[{'start':0,'end':.1,'text':'Lan làm demo.'}]},
            headers={'Server-Timing':'asr_queue;dur=4'})
    http=httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    app=FastAPI();app.include_router(build_audio_router(http,'http://core'))
    pcm=b'\x01\0'*1024+b'\x02\0'*777
    command={'type':'window','id':'request-1','stream':'ch-1:1','start_ms':1000,'samples':1801,
        'sha256':hashlib.sha256(pcm).hexdigest(),'fields':{'model':'viegem','response_format':'verbose_json'}}
    with TestClient(app) as client:
        with client.websocket_connect('/audio/1/session-a/stt',subprotocols=['tina-audio-v1','cap.'+token()]) as ws:
            assert ws.receive_json()['ready'] is True
            for i,chunk in enumerate((pcm[:2048],pcm[2048:])):
                ws.send_json({'type':'audio','stream':'ch-1:1','stamp':1000+i*64,'audio':base64.b64encode(chunk).decode()})
            ws.send_json(command)
            result=ws.receive_json()
            assert result['type']=='draft' and result['id']=='request-1'
            assert result['result']['text']=='Lan làm demo.' and result['server_timing']=='asr_queue;dur=4'
            assert len(calls)==1 and pcm in calls[0].content
            ws.send_json(command|{'id':'wrong','sha256':'0'*64})
            assert ws.receive_json()['status']==409 and len(calls)==1
            state['revoke_after']=True
            ws.send_json(command|{'id':'request-2'})
            result=ws.receive_json()
            assert result['id']=='request-2' and result['status']==409 and 'result' not in result


def test_continuous_cancel_does_not_block_audio_or_publish_old_draft(monkeypatch):
    monkeypatch.setenv('LIVEKIT_API_SECRET','synthetic-livekit-secret')
    entered=__import__('threading').Event();cancelled=__import__('threading').Event();calls=[]
    async def upstream(request):
        if request.url.host=='core':return httpx.Response(200,json={'current':True})
        calls.append(request)
        if len(calls)==1:
            entered.set()
            try:await asyncio.Event().wait()
            finally:cancelled.set()
        return httpx.Response(200,json={'text':'new question','segments':[]})
    http=httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    app=FastAPI();app.include_router(build_audio_router(http,'http://core'))
    pcm=b'\x01\0'*1024
    command={'type':'window','id':'old','stream':'ch-0:1','start_ms':1000,'samples':1024,
        'sha256':hashlib.sha256(pcm).hexdigest(),'fields':{'model':'viegem'}}
    with TestClient(app) as client:
        with client.websocket_connect('/audio/1/session-a/stt',subprotocols=['tina-audio-v1','cap.'+token()]) as ws:
            ws.receive_json()
            ws.send_json({'type':'audio','stream':'ch-0:1','stamp':1000,'audio':base64.b64encode(pcm).decode()})
            ws.send_json(command);assert entered.wait(3)
            ws.send_json({'type':'cancel','id':'old'})
            ws.send_json({'type':'audio','stream':'ch-0:1','stamp':1064,'audio':base64.b64encode(pcm).decode()})
            ws.send_json(command|{'id':'new','start_ms':1064})
            result=ws.receive_json()
            assert result['id']=='new' and result['result']['text']=='new question'
            assert cancelled.wait(3)
            ws.send_json({'type':'close_turn','stream':'ch-0:1'})
            ws.send_json(command|{'id':'closed'})
            assert ws.receive_json()['status']==409


def test_idle_stt_connection_revalidates_preserves_window_and_closes_when_revoked(monkeypatch):
    import threading
    from starlette.websockets import WebSocketDisconnect
    current={'current':True,'noise_suppression':True};checks=[];revalidated=threading.Event();asr_calls=[]
    async def upstream(request):
        if request.url.host=='core':
            checks.append(request)
            if len(checks)>=2:revalidated.set()
            return httpx.Response(200,json=current)
        asr_calls.append(request)
        return httpx.Response(200,json={'text':'Sau khoang lang.','segments':[]})
    original=asyncio.wait_for
    async def fast_idle(task,timeout):return await original(task,.05 if timeout==15 else timeout)
    monkeypatch.setenv('LIVEKIT_API_SECRET','synthetic-livekit-secret')
    monkeypatch.setattr(asyncio,'wait_for',fast_idle)
    pcm=b'\x01\0'*1024
    command={'type':'window','id':'after-idle','stream':'ch-0:1','start_ms':1000,'samples':1024,
        'sha256':hashlib.sha256(pcm).hexdigest(),'fields':{'model':'viegem'}}
    app=FastAPI();app.include_router(build_audio_router(httpx.AsyncClient(transport=httpx.MockTransport(upstream)),'http://core'))
    with TestClient(app) as client:
        with client.websocket_connect('/audio/1/session-a/stt',subprotocols=['tina-audio-v1','cap.'+token()]) as ws:
            assert ws.receive_json()['ready'] is True
            ws.send_json({'type':'audio','stream':'ch-0:1','stamp':1000,'audio':base64.b64encode(pcm).decode()})
            assert revalidated.wait(2),'idle STT socket must revalidate permit without closing'
            ws.send_json(command)
            result=ws.receive_json()
            assert result['type']=='draft' and result['id']=='after-idle'
            assert result['result']['text']=='Sau khoang lang.' and len(asr_calls)==1
            current['current']=False
            with pytest.raises(WebSocketDisconnect):ws.receive_json()


async def test_capability_rejects_missing_token_or_model_and_non_bearer_header(bridge):
    client, state, calls = bridge
    # Missing required 'token' or 'model' fields in signed payload must return 403, never 500 KeyError.
    for omitted in ('token', 'model'):
        body = {'meeting': 1, 'session': 'session-a', 'url': 'http://asr', 'token': 'tok', 'model': 'viegem'}
        del body[omitted]
        payload = base64.urlsafe_b64encode(json.dumps(body).encode()).decode().rstrip('=')
        bad_cap = payload + '.' + hmac.new(b'synthetic-livekit-secret', b'tina-audio.v1:' + payload.encode(), 'sha256').hexdigest()
        res = await recognize(client, cap=bad_cap)
        assert res.status_code == 403
    # Non-Bearer Authorization header must be rejected on both /health and /v1/audio/transcriptions.
    no_bearer_health = await client.get('/audio/1/session-a/health', headers={'Authorization': token()})
    assert no_bearer_health.status_code == 403
    no_bearer_stt = await client.post('/audio/1/session-a/v1/audio/transcriptions',
        headers={'Authorization': token()},
        data={'model': 'viegem'}, files={'file': ('a.wav', wav(), 'audio/wav')})
    assert no_bearer_stt.status_code == 403


async def test_transcriptions_validates_payload_before_acquiring_shared_stt_slots(monkeypatch):
    monkeypatch.setenv('LIVEKIT_API_SECRET', 'synthetic-livekit-secret')
    gate = asyncio.Event()
    entered = asyncio.Event()
    async def upstream(request):
        if request.url.host == 'core': return httpx.Response(200, json={'current': True})
        entered.set()
        await gate.wait()
        return httpx.Response(200, json={'text': 'ok', 'segments': []})
    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as upstream_client:
        app = FastAPI()
        app.include_router(build_audio_router(upstream_client, 'http://core'))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://bridge') as client:
            # Fill all 8 slots.
            holders = [asyncio.create_task(recognize(client)) for _ in range(8)]
            try:
                await asyncio.wait_for(entered.wait(), 2)
                await asyncio.sleep(0.05)
                # Malformed audio and wrong model must be rejected with 422/403 before hitting 503 busy.
                bad_wav = await client.post('/audio/1/session-a/v1/audio/transcriptions',
                    headers={'Authorization': 'Bearer ' + token()}, files={'file': ('a.wav', b'not-wav', 'audio/wav')})
                assert bad_wav.status_code == 422
                bad_model = await recognize(client, model='other-model')
                assert bad_model.status_code == 403
                # Valid request hits 503 while slots are full.
                overflow = await recognize(client)
                assert overflow.status_code == 503
            finally:
                gate.set()
                await asyncio.gather(*holders, return_exceptions=True)


def test_noise_streams_close_uses_stream_close_not_private_native(monkeypatch):
    closed = []
    class Stream:
        def __init__(self, emit): self.emit = emit
        def feed(self, seq, pcm): pass
        def close(self): closed.append('stream.close')
    monkeypatch.setitem(sys.modules, 'tina_ns', SimpleNamespace(NsStream=Stream))
    states = NoiseStreams()
    audio_b64 = base64.b64encode(np.zeros(1024, dtype='<f4').tobytes()).decode()
    states.feed({'channel': 0, 'seq': 1, 'stamp': 1000, 'audio': audio_b64})
    states.close()
    assert closed == ['stream.close']
    assert not states.rows


def test_noise_streams_tolerates_clock_sample_jitter_and_glow_flips_without_resetting(monkeypatch):
    created = []
    class Stream:
        def __init__(self, emit):
            self.emit = emit; self.frames = []; self.closed = False
            created.append(self)
        def feed(self, seq, pcm): self.frames.append((seq, pcm))
        def close(self):
            self.closed = True
            for seq, pcm in self.frames: self.emit(seq, pcm)
            self.frames.clear()
    monkeypatch.setitem(sys.modules, 'tina_ns', SimpleNamespace(NsStream=Stream))
    states = NoiseStreams()
    audio = base64.b64encode(np.zeros(1024, dtype='<f4').tobytes()).decode()
    # Frame 1: stamp=1000 -> end=1064, sample=0 -> next=1024
    assert states.feed({'channel': 0, 'seq': 1, 'stamp': 1000, 'startSample': 0, 'participant': 'alice', 'audio': audio}) == []
    # Frame 2: +25ms clock jitter, +64 sample jitter, speaker glow flipped to bob -> MUST NOT reset stream
    assert states.feed({'channel': 0, 'seq': 2, 'stamp': 1089, 'startSample': 1088, 'participant': 'bob', 'audio': audio}) == []
    assert len(created) == 1 and not created[0].closed
    # Frame 3: >80ms gap -> MUST flush & recreate
    flushed = states.feed({'channel': 0, 'seq': 3, 'stamp': 1300, 'startSample': 2112, 'participant': 'bob', 'audio': audio})
    assert [x['seq'] for x in flushed] == [1, 2]
    assert len(created) == 2 and created[0].closed
    states.close()


def test_active_noise_hot_path_does_not_block_inline_on_permit_checks(monkeypatch):
    monkeypatch.setenv('LIVEKIT_API_SECRET', 'synthetic-livekit-secret')
    permit_calls = []
    async def upstream(request):
        permit_calls.append(request)
        return httpx.Response(200, json={'current': True, 'noise_suppression': True})
    class Filter:
        def feed(self, value): return [{'seq': value['seq'], 'audio': value['audio']}]
        def close(self): pass
    import audio as audio_mod
    monkeypatch.setattr(audio_mod, 'NoiseStreams', Filter)
    monkeypatch.setattr(audio_mod, 'noise_ready', lambda: {'id': 'webrtc'})
    app = FastAPI(); app.include_router(build_audio_router(httpx.AsyncClient(transport=httpx.MockTransport(upstream)), 'http://core'))
    with TestClient(app) as client:
        with client.websocket_connect('/audio/1/session-a/noise', subprotocols=['tina-audio-v1', 'cap.' + token()]) as ws:
            assert ws.receive_json()['ready'] is True
            # Send 10 active frames -> zero inline permit checks during frame processing (only initial handshake check)
            for seq in range(1, 11):
                ws.send_json({'type': 'audio', 'seq': seq, 'audio': 'AAAAAA=='})
                assert ws.receive_json()['seq'] == seq
            assert len(permit_calls) == 1


async def test_multi_ip_asr_round_robins_and_fails_over_on_429_and_connect_error(monkeypatch):
    import audio as audio_mod
    monkeypatch.setenv('LIVEKIT_API_SECRET', 'synthetic-livekit-secret')
    monkeypatch.setattr(audio_mod, '_dns_cache', {})
    monkeypatch.setattr(audio_mod, '_dns_rr', {})

    async def fake_resolve(host, port):
        return ['10.42.1.10', '10.42.1.20'] if host == 'viegem.tina-staging.local' else []

    monkeypatch.setattr(audio_mod, '_resolve_ips', fake_resolve)
    hits = []
    fail_mode = {'429_on': None, 'connect_err_on': None}

    async def upstream(request):
        if request.url.host == 'core':
            return httpx.Response(200, json={'current': True})
        hits.append((request.url.host, request.headers.get('host'), request.headers.get('x-asr-priority')))
        if fail_mode['connect_err_on'] == request.url.host:
            raise httpx.ConnectError('task draining')
        if fail_mode['429_on'] == request.url.host:
            return httpx.Response(429, json={'detail': 'ASR worker is busy'})
        return httpx.Response(200, json={'text': 'Xin chào', 'segments': []})

    cap = token(url='http://viegem.tina-staging.local:8000')
    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as upstream_client:
        app = FastAPI()
        app.include_router(build_audio_router(upstream_client, 'http://core'))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://bridge') as client:
            for prio in ('high', 'normal'):
                res = await client.post(
                    '/audio/1/session-a/v1/audio/transcriptions',
                    headers={'Authorization': 'Bearer ' + cap, 'X-ASR-Priority': prio},
                    data={'model': 'viegem'},
                    files={'file': ('a.wav', wav(), 'audio/wav')},
                )
                assert res.status_code == 200
            # Alternating 50/50 across both IPs with original Host header and forwarded X-ASR-Priority.
            assert hits == [
                ('10.42.1.10', 'viegem.tina-staging.local:8000', 'high'),
                ('10.42.1.20', 'viegem.tina-staging.local:8000', 'normal'),
            ]
            # 429 on primary IP immediately fails over to backup IP within same request.
            hits.clear()
            fail_mode['429_on'] = '10.42.1.10'
            res = await recognize(client, cap=cap)
            assert res.status_code == 200
            assert [h[0] for h in hits] == ['10.42.1.10', '10.42.1.20']
            # ConnectError on primary IP immediately fails over to backup IP.
            hits.clear()
            fail_mode['429_on'] = None
            fail_mode['connect_err_on'] = '10.42.1.20'
            res = await recognize(client, cap=cap)
            assert res.status_code == 200
            assert [h[0] for h in hits] == ['10.42.1.20', '10.42.1.10']


async def test_multi_ip_asr_routes_least_inflight_and_fails_over_on_503(monkeypatch):
    import audio as audio_mod
    monkeypatch.setenv('LIVEKIT_API_SECRET', 'synthetic-livekit-secret')
    monkeypatch.setattr(audio_mod, '_dns_cache', {})
    monkeypatch.setattr(audio_mod, '_dns_rr', {})
    monkeypatch.setattr(audio_mod, '_ip_inflight', {})

    async def fake_resolve(host, port):
        return ['10.42.1.10', '10.42.1.20'] if host == 'viegem.tina-staging.local' else []

    monkeypatch.setattr(audio_mod, '_resolve_ips', fake_resolve)
    hold_first = asyncio.Event()
    first_entered = asyncio.Event()
    hits = []
    return_503_on = {'ip': None}

    async def upstream(request):
        if request.url.host == 'core':
            return httpx.Response(200, json={'current': True})
        ip = request.url.host
        hits.append((ip, request.headers.get('x-asr-priority')))
        if return_503_on['ip'] == ip:
            return httpx.Response(503, json={'detail': 'ASR queue wait expired'})
        if len(hits) == 1:
            first_entered.set()
            await hold_first.wait()
        return httpx.Response(200, json={'text': f'ok-{ip}', 'segments': []})

    cap = token(url='http://viegem.tina-staging.local:8000')
    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as upstream_client:
        app = FastAPI()
        app.include_router(build_audio_router(upstream_client, 'http://core'))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://bridge') as client:
            # Start a slow normal request on IP #1; concurrent high-priority request must pick idle IP #2.
            t1 = asyncio.create_task(client.post(
                '/audio/1/session-a/v1/audio/transcriptions',
                headers={'Authorization': 'Bearer ' + cap, 'X-ASR-Priority': 'normal'},
                data={'model': 'viegem'},
                files={'file': ('a.wav', wav(), 'audio/wav')},
            ))
            await asyncio.wait_for(first_entered.wait(), 2)
            # Even if round-robin pointer were back on IP #1, least-inflight MUST choose idle IP #2.
            audio_mod._dns_rr[('viegem.tina-staging.local', 8000)] = 0
            r2 = await client.post(
                '/audio/1/session-a/v1/audio/transcriptions',
                headers={'Authorization': 'Bearer ' + cap, 'X-ASR-Priority': 'high'},
                data={'model': 'viegem'},
                files={'file': ('b.wav', wav(), 'audio/wav')},
            )
            assert r2.status_code == 200
            assert r2.json()['text'] == 'ok-10.42.1.20'
            hold_first.set()
            r1 = await t1
            assert r1.status_code == 200
            assert audio_mod._ip_inflight == {}

            # 503 queue timeout on primary IP immediately fails over to secondary IP.
            hits.clear()
            audio_mod._dns_rr[('viegem.tina-staging.local', 8000)] = 0
            return_503_on['ip'] = '10.42.1.10'
            r3 = await recognize(client, cap=cap)
            assert r3.status_code == 200
            assert [h[0] for h in hits] == ['10.42.1.10', '10.42.1.20']


def test_continuous_stt_forwards_priority_and_keeps_audio_frames_off_permit_hot_path(monkeypatch):
    monkeypatch.setenv('LIVEKIT_API_SECRET', 'synthetic-livekit-secret')
    permit_calls = []
    asr_headers = []

    async def upstream(request):
        if request.url.host == 'core':
            permit_calls.append(request)
            return httpx.Response(200, json={'current': True})
        asr_headers.append(dict(request.headers))
        return httpx.Response(200, json={'text': 'Chào Tina', 'segments': []})

    http = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    app = FastAPI()
    app.include_router(build_audio_router(http, 'http://core'))
    pcm = b'\x01\0' * 1024
    with TestClient(app) as client:
        with client.websocket_connect('/audio/1/session-a/stt', subprotocols=['tina-audio-v1', 'cap.' + token()]) as ws:
            assert ws.receive_json()['ready'] is True
            assert len(permit_calls) == 1
            for i in range(6):
                ws.send_json({'type': 'audio', 'stream': 'ch-0:1', 'stamp': 1000 + i * 64, 'audio': base64.b64encode(pcm).decode()})
            # Zero inline permit calls during PCM frame ingestion.
            assert len(permit_calls) == 1
            ws.send_json({
                'type': 'window', 'id': 'prio-1', 'stream': 'ch-0:1', 'start_ms': 1000, 'samples': 1024,
                'sha256': hashlib.sha256(pcm).hexdigest(), 'fields': {'model': 'viegem'}, 'priority': 'high',
            })
            result = ws.receive_json()
            assert result['type'] == 'draft' and result['id'] == 'prio-1'
            assert asr_headers[0].get('x-asr-priority') == 'high'
            # Only handshake + post-ASR revocation fence (no redundant pre-ASR permit call!).
            assert len(permit_calls) == 2


async def test_native_double_cancellation_still_waits_for_worker_thread_before_returning():
    """Gói C P0 #10: double CancelledError must NEVER return while C++ native thread is still running."""
    import threading
    import audio as audio_mod

    started = threading.Event()
    release = threading.Event()
    finished = threading.Event()

    def blocking_native():
        started.set()
        release.wait(timeout=2.0)
        finished.set()
        return 'done'

    task = asyncio.create_task(audio_mod.native(blocking_native))
    assert await asyncio.to_thread(started.wait, 1.0)
    # Send TWO consecutive cancellations while native thread is running.
    task.cancel()
    await asyncio.sleep(0.02)
    assert not task.done(), 'native() must not return after 1st cancel while worker runs'
    task.cancel()
    await asyncio.sleep(0.02)
    assert not task.done(), 'native() must NOT return after 2nd cancel while C++ worker still runs (UAF guard)'
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert finished.is_set(), 'worker thread must have fully exited before native() returned'


def test_noise_streams_flush_channel_isolates_and_close_frees_all_native_handles_on_error(monkeypatch):
    """Gói C P0 #3 & P1 #31: flush_channel flushes 1 channel; close() frees remaining native handles even if one fails."""
    closed_natives = []

    class Stream:
        def __init__(self, emit, ch_tag):
            self.emit = emit
            self.ch_tag = ch_tag
            self.frames = []
            self.native = SimpleNamespace(close=lambda: closed_natives.append(ch_tag))
        def feed(self, seq, pcm): self.frames.append((seq, pcm))
        def close(self):
            if self.ch_tag == 'boom':
                raise RuntimeError('tail error')
            for seq, pcm in self.frames:
                self.emit(seq, pcm)
            self.frames.clear()
            self.native.close()

    tags = iter(['ch0', 'boom', 'ch2'])
    monkeypatch.setitem(sys.modules, 'tina_ns', SimpleNamespace(NsStream=lambda emit: Stream(emit, next(tags))))
    states = NoiseStreams()
    audio_b64 = base64.b64encode(np.zeros(1024, dtype='<f4').tobytes()).decode()
    states.feed({'channel': 0, 'seq': 1, 'stamp': 1000, 'audio': audio_b64})
    states.feed({'channel': 1, 'seq': 2, 'stamp': 1000, 'audio': audio_b64})
    states.feed({'channel': 2, 'seq': 3, 'stamp': 1000, 'audio': audio_b64})
    # flush_channel(0) flushes ONLY channel 0 while channels 1 and 2 remain active.
    flushed = states.flush_channel(0)
    assert [m['seq'] for m in flushed] == [1]
    assert set(states.rows.keys()) == {1, 2}
    # close() must free BOTH channel 1 (via native fallback) and channel 2 despite channel 1 raising.
    states.close()
    assert not states.rows
    assert set(closed_natives) == {'ch0', 'boom', 'ch2'}


def test_audio_windows_evicts_idle_stream_at_capacity_instead_of_crashing():
    """Gói C P2 #12: AudioWindows evicts an idle >60s stream at capacity 32 instead of raising."""
    now = [100.0]
    windows = AudioWindows(clock=lambda: now[0])
    pcm = b'\x01\0' * 160
    for i in range(32):
        windows.feed(f'ch-{i}:1', 1000.0, pcm)
    # All 32 active -> 33rd fails capacity check.
    with pytest.raises(ValueError, match='Stream capacity exceeded'):
        windows.feed('ch-32:1', 1000.0, pcm)
    # Advance clock > 60s -> oldest idle stream is evicted cleanly and 33rd succeeds.
    now[0] = 200.0
    windows.feed('ch-32:1', 2000.0, pcm)
    assert 'ch-32:1' in windows.rows and 'ch-0:1' not in windows.rows


async def test_continuous_stt_survives_done_callback_race_and_noise_feed_eviction_closes_native(monkeypatch):
    """Gói C review P0 #1 & P2 #6: /stt sequential/concurrent drafts never crash with KeyError on
    pending.pop, NoiseStreams.feed() eviction frees native handle on close error, and DNS negative
    cache records post-timeout monotonic timestamp."""
    import audio as audio_mod

    # 1) /stt sequential & overlapping drafts + audio frames do not trigger KeyError disconnect.
    monkeypatch.setenv('LIVEKIT_API_SECRET', 'synthetic-livekit-secret')
    async def upstream(request):
        if request.url.host == 'core':
            return httpx.Response(200, json={'current': True})
        return httpx.Response(200, json={'text': 'ok', 'segments': []})

    http = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    app = FastAPI()
    app.include_router(build_audio_router(http, 'http://core'))
    pcm = b'\x01\0' * 1024
    digest = hashlib.sha256(pcm).hexdigest()
    with TestClient(app) as client:
        with client.websocket_connect('/audio/1/session-a/stt', subprotocols=['tina-audio-v1', 'cap.' + token()]) as ws:
            assert ws.receive_json()['ready'] is True
            ws.send_json({'type': 'audio', 'stream': 'ch-0:1', 'stamp': 1000, 'audio': base64.b64encode(pcm).decode()})
            for idx in range(4):
                req_id = f'seq-{idx}'
                ws.send_json({
                    'type': 'window', 'id': req_id, 'stream': 'ch-0:1', 'start_ms': 1000,
                    'samples': 1024, 'sha256': digest, 'fields': {'model': 'viegem'},
                })
                # Interleave audio frames to exercise the receive-loop done-task cleanup alongside done_callback.
                ws.send_json({'type': 'audio', 'stream': 'ch-0:1', 'stamp': 1064 + idx * 64, 'audio': base64.b64encode(pcm).decode()})
                reply = ws.receive_json()
                assert reply['type'] == 'draft' and reply['id'] == req_id

    # 2) NoiseStreams.feed() eviction calls native.close() even when retired stream.close() raises.
    closed_natives = []
    class EvictStream:
        def __init__(self, emit, fail_close=False):
            self.emit = emit
            self.fail_close = fail_close
            self.native = SimpleNamespace(close=lambda: closed_natives.append(fail_close))
        def feed(self, seq, pcm): pass
        def close(self):
            if self.fail_close:
                raise RuntimeError('evict close failed')
            self.native.close()

    created = {'n': 0}
    def make_stream(emit):
        is_first = created['n'] == 0
        created['n'] += 1
        return EvictStream(emit, fail_close=is_first)

    monkeypatch.setitem(sys.modules, 'tina_ns', SimpleNamespace(NsStream=make_stream))
    states = NoiseStreams()
    audio_b64 = base64.b64encode(np.zeros(1024, dtype='<f4').tobytes()).decode()
    for ch in range(16):
        states.feed({'channel': ch, 'seq': ch + 1, 'stamp': 1000 + ch * 10, 'audio': audio_b64})
    with pytest.raises(RuntimeError, match='evict close failed'):
        states.feed({'channel': 16, 'seq': 17, 'stamp': 2000, 'audio': audio_b64})
    assert True in closed_natives, 'evicted stream native handle must still be closed on error'
    states.close()

    # 3) _resolve_ips() records post-timeout timestamp so negative TTL survives a 1s DNS timeout.
    calls = {'n': 0}
    async def slow_timeout(*_args, **_kwargs):
        calls['n'] += 1
        await asyncio.sleep(0.05)
        raise TimeoutError()

    monkeypatch.setattr(audio_mod, '_NEGATIVE_DNS_TTL_SEC', 0.08)
    audio_mod._dns_cache.clear()
    loop = asyncio.get_running_loop()
    monkeypatch.setattr(loop, 'getaddrinfo', slow_timeout)
    assert await audio_mod._resolve_ips('slow.invalid.local', 8000) == []
    assert await audio_mod._resolve_ips('slow.invalid.local', 8000) == []
    assert calls['n'] == 1, 'post-timeout negative cache must suppress immediate retry stampede'
    audio_mod._dns_cache.clear()


def test_noise_and_stt_close_ws_swallow_websocket_disconnect_on_abrupt_drop(monkeypatch):
    """Abrupt client drop (code 1006) makes Starlette socket.close() raise WebSocketDisconnect;
    close_ws() must absorb it cleanly so ASGI teardown never leaks unhandled tracebacks."""
    from starlette.websockets import WebSocket, WebSocketDisconnect
    import audio as audio_mod

    monkeypatch.setenv('LIVEKIT_API_SECRET', 'synthetic-livekit-secret')
    close_calls = []

    async def abrupt_close(self, code=1000, reason=None):
        close_calls.append(code)
        raise WebSocketDisconnect(code=1006)

    class Filter:
        def feed(self, value): return [{'seq': value['seq'], 'audio': value['audio']}]
        def close(self): pass

    async def upstream(request):
        return httpx.Response(200, json={'current': True, 'noise_suppression': True})

    monkeypatch.setattr(WebSocket, 'close', abrupt_close)
    monkeypatch.setattr(audio_mod, 'NoiseStreams', Filter)
    monkeypatch.setattr(audio_mod, 'noise_ready', lambda: {'id': 'webrtc'})

    app = FastAPI()
    app.include_router(build_audio_router(httpx.AsyncClient(transport=httpx.MockTransport(upstream)), 'http://core'))
    with TestClient(app, raise_server_exceptions=True) as client:
        with client.websocket_connect('/audio/1/session-a/noise', subprotocols=['tina-audio-v1', 'cap.' + token()]) as ws:
            assert ws.receive_json()['ready'] is True
        with client.websocket_connect('/audio/1/session-a/stt', subprotocols=['tina-audio-v1', 'cap.' + token()]) as ws:
            assert ws.receive_json()['ready'] is True

    assert len(close_calls) == 2


def test_noise_streams_contiguous_samples_tolerate_100ms_os_clock_jitter(monkeypatch):
    """P1.3: when startSample is contiguous, up to 120ms OS clock jitter does not reset WebRTC NS."""
    created = []
    class Stream:
        def __init__(self, emit):
            self.emit = emit; self.frames = []; self.closed = False
            created.append(self)
        def feed(self, seq, pcm): self.frames.append((seq, pcm))
        def close(self):
            self.closed = True
            for seq, pcm in self.frames: self.emit(seq, pcm)
            self.frames.clear()
    monkeypatch.setitem(sys.modules, 'tina_ns', SimpleNamespace(NsStream=Stream))
    states = NoiseStreams()
    audio = base64.b64encode(np.zeros(1024, dtype='<f4').tobytes()).decode()
    assert states.feed({'channel': 0, 'seq': 1, 'stamp': 1000, 'startSample': 0, 'audio': audio}) == []
    # Contiguous startSample=1024 with +100ms OS wall-clock jitter (1064 -> 1164) must NOT reset NS.
    assert states.feed({'channel': 0, 'seq': 2, 'stamp': 1164, 'startSample': 1024, 'audio': audio}) == []
    assert len(created) == 1 and not created[0].closed
    # Without startSample, +100ms (>80ms) still resets cleanly.
    assert states.feed({'channel': 1, 'seq': 3, 'stamp': 1000, 'audio': audio}) == []
    flushed = states.feed({'channel': 1, 'seq': 4, 'stamp': 1164, 'audio': audio})
    assert [x['seq'] for x in flushed] == [3]
    states.close()


def test_continuous_stt_offloads_large_sha256_and_queues_brief_slot_contention(monkeypatch):
    """P1.4 + P1.6: >64KB window sha256 runs off-loop via to_thread, and brief slot contention queues instead of instant 503."""
    import audio_stream as stream_mod
    monkeypatch.setenv('LIVEKIT_API_SECRET', 'synthetic-livekit-secret')
    offloaded = []
    orig_to_thread = asyncio.to_thread

    async def spy_to_thread(fn, *args, **kwargs):
        if fn is stream_mod._sha256_hex:
            offloaded.append(len(args[0]))
        return await orig_to_thread(fn, *args, **kwargs)

    monkeypatch.setattr(asyncio, 'to_thread', spy_to_thread)
    monkeypatch.setattr(stream_mod, '_SLOT_WAIT_HIGH_SEC', 0.5)
    monkeypatch.setattr(stream_mod, '_SLOT_WAIT_NORMAL_SEC', 0.05)

    first_in_asr = asyncio.Event()
    release_first = asyncio.Event()

    async def upstream(request):
        if request.url.host == 'core':
            return httpx.Response(200, json={'current': True})
        if request.headers.get('x-asr-request-id') == 'hold-1':
            first_in_asr.set()
            await release_first.wait()
        return httpx.Response(200, json={'text': 'ok', 'segments': []})

    http = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    app = FastAPI()
    # Use a 1-slot semaphore directly on a custom route to deterministically test slot contention queueing.
    from audio import build_audio_router as _ignored  # keep import checked
    from fastapi import APIRouter
    router = APIRouter()
    slots = asyncio.Semaphore(1)
    async def fake_auth(mid, session, tok): return ('http://asr', {'current': True})
    async def fake_rec(target, pcm, fields, headers):
        req_id = headers.get('X-ASR-Request-ID')
        if req_id == 'hold-1':
            first_in_asr.set()
            await asyncio.sleep(0.08)
        return ({'text': f'done-{req_id}', 'segments': []}, {})
    stream_mod.add_stream_route(router, fake_auth, fake_rec, slots)
    app.include_router(router)

    # 3 chunks of 16000 samples (32000 bytes each -> 96000 bytes > 65536 offload threshold).
    chunk = b'\x01\0' * 16000
    full_pcm = chunk * 3
    digest = hashlib.sha256(full_pcm).hexdigest()
    small_pcm = b'\x01\0' * 1024
    small_digest = hashlib.sha256(small_pcm).hexdigest()

    with TestClient(app) as client:
        with client.websocket_connect('/audio/1/session-a/stt', subprotocols=['tina-audio-v1', 'cap.' + token()]) as ws:
            assert ws.receive_json()['ready'] is True
            for i in range(3):
                ws.send_json({'type': 'audio', 'stream': 'ch-0:1', 'stamp': 1000 + i * 1000, 'audio': base64.b64encode(chunk).decode()})
            # Large window (>64KB) verifies sha256 via asyncio.to_thread.
            ws.send_json({
                'type': 'window', 'id': 'hold-1', 'stream': 'ch-0:1', 'start_ms': 1000,
                'samples': 48000, 'sha256': digest, 'fields': {'model': 'viegem'},
            })
            # While hold-1 occupies the sole slot (~80ms), high-priority queued-hi waits and succeeds;
            # normal-priority wait (50ms) times out with 503 if slot stays busy.
            ws.send_json({
                'type': 'window', 'id': 'queued-hi', 'stream': 'ch-0:1', 'start_ms': 1000,
                'samples': 1024, 'sha256': small_digest, 'fields': {'model': 'viegem'}, 'priority': 'high',
            })
            r1 = ws.receive_json()
            r2 = ws.receive_json()
            by_id = {r['id']: r for r in (r1, r2)}
            assert by_id['hold-1']['type'] == 'draft' and by_id['hold-1']['result']['text'] == 'done-hold-1'
            assert by_id['queued-hi']['type'] == 'draft' and by_id['queued-hi']['result']['text'] == 'done-queued-hi'
            assert offloaded == [len(full_pcm)]


async def test_warmup_proxy_authorizes_strips_suffix_and_sanitizes_response(bridge):
    client, state, calls = bridge
    # Reject missing, non-Bearer, tampered, cross-session, and revoked sessions before hitting ASR.
    assert (await client.post('/audio/1/session-a/warmup')).status_code == 403
    assert (await client.post('/audio/1/session-a/warmup', headers={'Authorization': token()})).status_code == 403
    for bad in (token() + 'x', token(session='other'), token(meeting=2)):
        assert (await client.post('/audio/1/session-a/warmup', headers={'Authorization': 'Bearer ' + bad})).status_code == 403
    state['current'] = False
    assert (await client.post('/audio/1/session-a/warmup', headers={'Authorization': 'Bearer ' + token()})).status_code == 409
    assert not any(r.url.host == 'asr' for r in calls)
    state['current'] = True

    # Strips /v1/audio/transcriptions, forwards Bearer token, returns only safe allowlisted fields.
    state['backend_status'] = 200
    state['backend_json'] = {'status': 'warm', 'warmup_ms': 85.4329, 'secret': 'synthetic-asr-secret'}
    cap_v1 = token(url='http://asr/v1/audio/transcriptions/')
    res = await client.post('/audio/1/session-a/warmup', headers={'Authorization': 'Bearer ' + cap_v1})
    assert res.status_code == 200
    assert res.json() == {'status': 'warm', 'warmup_ms': 85.433}
    assert 'synthetic-asr-secret' not in res.text
    asr_calls = [r for r in calls if r.url.host == 'asr']
    assert len(asr_calls) == 1
    assert asr_calls[0].method == 'POST' and asr_calls[0].url.path == '/warmup'
    assert asr_calls[0].headers['authorization'] == 'Bearer synthetic-asr-secret'

    # Drops invalid warmup_ms values (bool, negative, string) and handles /v1 suffix.
    cap_only_v1 = token(url='http://asr/v1')
    for bad_ms in (True, -1.0, '85'):
        state['backend_json'] = {'status': 'warm', 'warmup_ms': bad_ms}
        r_bad = await client.post('/audio/1/session-a/warmup', headers={'Authorization': 'Bearer ' + cap_only_v1})
        assert r_bad.status_code == 200 and r_bad.json() == {'status': 'warm'}
    assert calls[-1].url.path == '/warmup'

    # Backend 200 {"status": "unsupported"}, 404, and 405 map cleanly to 200 {"status": "unsupported"}.
    state['backend_json'] = {'status': 'unsupported'}
    r_unsup = await client.post('/audio/1/session-a/warmup', headers={'Authorization': 'Bearer ' + token()})
    assert r_unsup.status_code == 200 and r_unsup.json() == {'status': 'unsupported'}
    for code in (404, 405):
        state['backend_status'] = code
        state['backend_json'] = {'detail': 'missing synthetic-asr-secret'}
        r_miss = await client.post('/audio/1/session-a/warmup', headers={'Authorization': 'Bearer ' + token()})
        assert r_miss.status_code == 200 and r_miss.json() == {'status': 'unsupported'}

    # 429 preserves backpressure; 401/500 map to 503 without leaking upstream body.
    state['backend_status'] = 429
    state['backend_json'] = {'detail': 'queue full synthetic-asr-secret'}
    r_429 = await client.post('/audio/1/session-a/warmup', headers={'Authorization': 'Bearer ' + token()})
    assert r_429.status_code == 429 and 'synthetic-asr-secret' not in r_429.text
    for err_code in (401, 500, 503):
        state['backend_status'] = err_code
        state['backend_json'] = {'detail': 'boom synthetic-asr-secret'}
        r_err = await client.post('/audio/1/session-a/warmup', headers={'Authorization': 'Bearer ' + token()})
        assert r_err.status_code == 503 and 'synthetic-asr-secret' not in r_err.text


async def test_warmup_proxy_handles_non_json_and_transport_error(monkeypatch):
    monkeypatch.setenv('LIVEKIT_API_SECRET', 'synthetic-livekit-secret')
    mode = {'kind': 'text'}

    async def upstream(request):
        if request.url.host == 'core':
            return httpx.Response(200, json={'current': True})
        if mode['kind'] == 'error':
            raise httpx.ConnectError('refused synthetic-asr-secret')
        return httpx.Response(200, text='ok')

    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as upstream_client:
        app = FastAPI()
        app.include_router(build_audio_router(upstream_client, 'http://core'))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://bridge') as client:
            r_text = await client.post('/audio/1/session-a/warmup', headers={'Authorization': 'Bearer ' + token()})
            assert r_text.status_code == 200 and r_text.json() == {'status': 'warm'}
            mode['kind'] = 'error'
            r_err = await client.post('/audio/1/session-a/warmup', headers={'Authorization': 'Bearer ' + token()})
            assert r_err.status_code == 503 and 'synthetic-asr-secret' not in r_err.text


