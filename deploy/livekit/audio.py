"""Local LiveKit SDK STT + WebRTC NS bridge. TINA's bot remains the transcript writer."""
import asyncio
import base64
from email.parser import BytesParser
from email.policy import default
import hmac
import io as bytes_io
import ipaddress
import json
import math
import os
import socket
import time
from urllib.parse import urlsplit, urlunsplit
import wave

from fastapi import APIRouter, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
import httpx
import numpy as np
from livekit import rtc
from livekit.agents import stt
from livekit.agents.types import APIConnectOptions

MAX_BODY=4*1024*1024
BODY_READ_TIMEOUT=15.0
_DNS_TTL_SEC=10.0
_NEGATIVE_DNS_TTL_SEC=1.0
_dns_cache:dict[tuple[str,int],tuple[float,list[str]]]={}
_dns_rr:dict[tuple[str,int],int]={}
_ip_inflight:dict[tuple[str,int],int]={}


def _is_ip_literal(host:str)->bool:
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


async def _resolve_ips(host:str,port:int)->list[str]:
    key=(host,port)
    now=time.monotonic()
    cached=_dns_cache.get(key)
    if cached is not None:
        ttl=_DNS_TTL_SEC if cached[1] else _NEGATIVE_DNS_TTL_SEC
        if now-cached[0]<ttl:
            return cached[1]
    try:
        infos=await asyncio.wait_for(
            asyncio.get_running_loop().getaddrinfo(host,port,type=socket.SOCK_STREAM),
            timeout=1.0,
        )
    except (OSError,TimeoutError):
        _dns_cache[key]=(time.monotonic(),[])
        return []
    v4=sorted({info[4][0] for info in infos if info[0]==socket.AF_INET})
    v6=sorted({info[4][0] for info in infos if info[0]==socket.AF_INET6})
    ips=v4+v6
    _dns_cache[key]=(time.monotonic(),ips)
    return ips


async def _resolve_http_targets(url:str)->list[tuple[str,str|None,tuple[str,int]|None]]:
    """Select multi-IP DNS A-records by least-inflight with round-robin tie-breaking."""
    parts=urlsplit(url)
    host=parts.hostname
    if parts.scheme!='http' or not host or _is_ip_literal(host):
        return [(url,None,None)]
    port=parts.port or 80
    ips=await _resolve_ips(host,port)
    if len(ips)<2:
        return [(url,None,None)]
    key=(host,port)
    idx=_dns_rr.get(key,0)%len(ips)
    _dns_rr[key]=idx+1
    ordered=ips[idx:]+ips[:idx]
    ordered.sort(key=lambda ip:_ip_inflight.get((ip,port),0))
    host_header=parts.netloc
    targets=[]
    for ip in ordered:
        netloc=f'[{ip}]:{port}' if ':' in ip else f'{ip}:{port}'
        targets.append((urlunsplit((parts.scheme,netloc,parts.path,parts.query,'')),host_header,(ip,port)))
    return targets


def denoiser():
    choice=os.environ.get('TINA_AUDIO_DENOISER','webrtc')
    if choice not in ('webrtc','dtln'):raise ValueError('Unsupported audio denoiser')
    return choice


def noise_ready():
    choice=denoiser()
    if choice=='dtln':
        from dtln import sessions
        sessions()
    else:
        from tina_ns import NativeNs
        probe=NativeNs();probe.close()
    return {'id':choice,'label':'DTLN' if choice=='dtln' else 'WebRTC NS Low','device':'cpu',
            'sample_rate':16000,'delay_samples':384 if choice=='dtln' else 96}


def _bearer_token(authorization):
    if not isinstance(authorization,str) or not authorization.startswith('Bearer ') or len(authorization)<=7:
        raise HTTPException(403,'Audio capability rejected')
    return authorization[7:]


def capability(token, mid, session):
    try:
        secret=os.environ.get('LIVEKIT_API_SECRET','')
        if not secret or not isinstance(token,str) or len(token)>7200: raise ValueError()
        payload,signature=token.rsplit('.',1)
        expected=hmac.new(secret.encode(),b'tina-audio.v1:'+payload.encode(),'sha256').hexdigest()
        if not hmac.compare_digest(signature,expected):raise ValueError()
        body=json.loads(base64.urlsafe_b64decode(payload+'='*(-len(payload)%4)))
        if not isinstance(body,dict):raise ValueError()
        url=urlsplit(body['url'])
        if (body['meeting']!=mid or body['session']!=session or url.scheme not in ('http','https')
                or not url.hostname or url.username or url.password or url.query or url.fragment
                or 'token' not in body or 'model' not in body
                or not isinstance(body['token'],str) or len(body['token'])>4096
                or not isinstance(body['model'],str) or len(body['model'])>256):raise ValueError()
        return body
    except (ValueError,KeyError,TypeError,AttributeError):
        raise HTTPException(403,'Audio capability rejected') from None


def parse_window(content_type, raw):
    if not isinstance(content_type,str) or '\r' in content_type or '\n' in content_type:raise ValueError()
    message=BytesParser(policy=default).parsebytes(('Content-Type: '+content_type+'\r\nMIME-Version: 1.0\r\n\r\n').encode()+raw)
    if message.get_content_type()!='multipart/form-data' or not message.is_multipart():raise ValueError()
    fields={};audio=None
    allowed={'model','response_format','language','timestamp_granularities','max_speech_duration_s','min_silence_duration_ms','prompt'}
    parts=list(message.iter_parts())
    if len(parts)>10:raise ValueError()
    for part in parts:
        name=part.get_param('name',header='content-disposition');data=part.get_payload(decode=True)
        if not isinstance(data,bytes):raise ValueError()
        if name=='file':
            if audio is not None or len(data)>MAX_BODY:raise ValueError()
            audio=data
        else:
            if name not in allowed or name in fields or len(data)>16000:raise ValueError()
            fields[name]=data.decode('utf-8')
    if audio is None:raise ValueError()
    with wave.open(bytes_io.BytesIO(audio),'rb') as wav:
        if wav.getnchannels()!=1 or wav.getframerate()!=16000 or wav.getsampwidth()!=2 or wav.getnframes()>90*16000:raise ValueError()
        pcm=wav.readframes(wav.getnframes())
        if len(pcm)!=wav.getnframes()*2:raise ValueError()
    return pcm,fields


class BackendSTT(stt.STT):
    """Use SDK recognition/metrics with a pinned non-streaming backend; retain its raw offsets."""
    def __init__(self,http,target,fields,headers):
        super().__init__(capabilities=stt.STTCapabilities(streaming=False,interim_results=False))
        self.http,self.target,self.fields,self.headers=http,target,fields,headers
        self.response_headers={}

    @property
    def model(self):return self.target.get('model') or 'tina-selected-stt'
    @property
    def provider(self):return 'tina-local-asr'

    async def _recognize_impl(self,buffer,*,language,conn_options):
        pcm=bytes(buffer.data)
        out=bytes_io.BytesIO()
        with wave.open(out,'wb') as wav:
            wav.setnchannels(1);wav.setsampwidth(2);wav.setframerate(16000);wav.writeframes(pcm)
        url=self.target['url'].rstrip('/')
        if not url.endswith('/v1/audio/transcriptions'):
            url+='/v1/audio/transcriptions'
        base_headers=dict(self.headers)
        if self.target['token']:base_headers['Authorization']='Bearer '+self.target['token']
        wav_bytes=out.getvalue()
        targets=await _resolve_http_targets(url)
        attempts=targets[:2]
        raw=None
        for attempt,(candidate_url,host_header,ip_key) in enumerate(attempts):
            headers=dict(base_headers)
            if host_header:headers['Host']=host_header
            if ip_key is not None:
                _ip_inflight[ip_key]=_ip_inflight.get(ip_key,0)+1
            try:
                async with self.http.stream('POST',candidate_url,headers=headers,data=self.fields,
                        files={'file':('audio.wav',wav_bytes,'audio/wav')},timeout=90) as response:
                    if response.status_code in (429,503) and attempt+1<len(attempts):
                        continue
                    if response.status_code!=200:
                        detail='ASR backend rejected request'
                        if response.status_code==400 and self.fields.get('response_format')=='verbose_json':
                            err_head=bytearray()
                            async for chunk in response.aiter_bytes():
                                err_head.extend(chunk)
                                if len(err_head)>=2048:break
                            if b'verbose_json' in bytes(err_head).lower():
                                detail+=': verbose_json'
                        raise HTTPException(response.status_code,detail)
                    self.response_headers={k:response.headers[k] for k in ('server-timing',) if k in response.headers}
                    buf=bytearray()
                    async for chunk in response.aiter_bytes():
                        buf.extend(chunk)
                        if len(buf)>200000:raise HTTPException(502,'ASR response exceeds bound')
                    raw=buf
                    break
            except (httpx.ConnectError,httpx.ConnectTimeout):
                if host_header:
                    parts=urlsplit(url)
                    if parts.hostname:_dns_cache.pop((parts.hostname,parts.port or 80),None)
                if attempt+1<len(attempts):
                    continue
                raise
            finally:
                if ip_key is not None:
                    left=_ip_inflight.get(ip_key,0)-1
                    if left>0:_ip_inflight[ip_key]=left
                    else:_ip_inflight.pop(ip_key,None)
        try:result=json.loads(raw)
        except (ValueError,UnicodeError):raise HTTPException(502,'ASR returned invalid transcript') from None
        if not isinstance(result,dict) or not isinstance(result.get('text'),str) or not isinstance(result.get('segments',[]),list):
            raise HTTPException(502,'ASR returned invalid transcript')
        return stt.SpeechEvent(type=stt.SpeechEventType.FINAL_TRANSCRIPT,alternatives=[stt.SpeechData(
            language=result.get('language') or 'vi',text=result['text'],metadata={'tina_result':result})])


class NoiseStreams:
    def __init__(self):
        self.rows={};self.choice=denoiser()
    def feed(self,value):
        # Reuse the existing exact-count/delay-compensated WebRTC NS implementation.
        from tina_ns import NsStream
        channel,seq,stamp=value['channel'],value['seq'],value['stamp']
        if (type(channel) is not int or not 0<=channel<65536 or type(seq) is not int or seq<0
                or type(stamp) not in (float,int) or not math.isfinite(stamp)):raise ValueError()
        raw=base64.b64decode(value['audio'],validate=True)
        if not raw or len(raw)>64000 or len(raw)%4:raise ValueError()
        pcm=np.frombuffer(raw,dtype='<f4')
        if not np.isfinite(pcm).all():raise ValueError()
        sample=value.get('startSample');participant=value.get('participant')
        if sample is not None and (type(sample) is not int or sample<0):raise ValueError()
        if participant is not None and (not isinstance(participant,str) or len(participant)>512):raise ValueError()
        row=self.rows.get(channel);output=[]
        def emit(identifier,clean):output.append({'seq':identifier,'audio':base64.b64encode(clean.astype('<f4').tobytes()).decode()})
        if row:row['stream'].emit=emit
        sample_contiguous = sample is not None and row is not None and row['sample'] is not None and abs(sample - row['sample']) <= 160
        clock_gap_limit = 120 if sample_contiguous else 80
        if row and (
            abs(stamp - row['end']) > clock_gap_limit
            or (sample is not None and row['sample'] is not None and abs(sample - row['sample']) > 160)
        ):
            self._close_one(self.rows.pop(channel)['stream'],silent=False);row=None
        if row is None:
            if len(self.rows)>=16:
                oldest=min(self.rows,key=lambda k:self.rows[k]['end']);retired=self.rows.pop(oldest)['stream']
                retired.emit=emit;self._close_one(retired,silent=False)
            if self.choice=='dtln':
                from dtln import stream
                filtering=stream(emit)
            else:filtering=NsStream(emit)
            row={'stream':filtering};self.rows[channel]=row
        # Each NsStream may retain one original packet; attach the current emission sink per call.
        row['stream'].emit=emit
        row.update(end=stamp+len(pcm)/16,sample=None if sample is None else sample+len(pcm),participant=participant)
        row['stream'].feed(seq,pcm)
        return output
    def _close_one(self,stream,*,silent=False):
        if silent and hasattr(stream,'emit'):stream.emit=lambda *_args:None
        try:
            if hasattr(stream,'close'):stream.close()
            elif hasattr(stream,'native'):stream.native.close()
        except Exception:
            native_obj=getattr(stream,'native',None)
            if native_obj is not None:
                try:native_obj.close()
                except Exception:pass
            if not silent:raise
    def flush_channel(self,channel):
        if type(channel) is not int or not 0<=channel<65536:raise ValueError()
        row=self.rows.pop(channel,None)
        if row is None:return []
        output=[]
        row['stream'].emit=lambda seq,pcm:output.append({'seq':seq,'audio':base64.b64encode(pcm.astype('<f4').tobytes()).decode()})
        self._close_one(row['stream'],silent=False)
        return output
    def flush(self):
        output=[]
        rows=list(self.rows.values())
        self.rows.clear()
        first_err=None
        for row in rows:
            row['stream'].emit=lambda seq,pcm:output.append({'seq':seq,'audio':base64.b64encode(pcm.astype('<f4').tobytes()).decode()})
            try:self._close_one(row['stream'],silent=False)
            except Exception as err:
                if first_err is None:first_err=err
        if first_err is not None:raise first_err
        return output
    def close(self):
        rows=list(self.rows.values())
        self.rows.clear()
        for row in rows:
            self._close_one(row['stream'],silent=True)


def build_audio_router(http,core):
    router=APIRouter();slots=asyncio.Semaphore(8);noise_connections=set()
    async def authorize(mid,session,token):
        target=capability(token,mid,session)
        try:
            response=await http.get(f'{core}/bots/audio/{mid}/{session}/permit',headers={'Authorization':'Bearer '+token},timeout=5)
            if response.status_code!=200:raise HTTPException(response.status_code,'Audio session rejected')
            policy=response.json()
            if policy.get('current') is not True:raise HTTPException(409,'Audio session is not current')
            return target,policy
        except (httpx.HTTPError,ValueError,AttributeError):raise HTTPException(503,'Audio authorization unavailable') from None

    async def recognize(target,pcm,fields,headers):
        if target['model'] and fields.get('model')!=target['model']:raise HTTPException(403,'ASR model selection changed')
        adapter=BackendSTT(http,target,fields,headers)
        frame=rtc.AudioFrame(data=pcm,sample_rate=16000,num_channels=1,samples_per_channel=len(pcm)//2)
        event=await adapter.recognize(frame,conn_options=APIConnectOptions(max_retry=0,timeout=95))
        return event.alternatives[0].metadata['tina_result'],adapter.response_headers

    from audio_stream import add_stream_route
    add_stream_route(router,authorize,recognize,slots)
    from vad_shadow import add_vad_route
    add_vad_route(router,authorize,native)

    def _backend_base(url:str)->str:
        return url.rstrip('/').removesuffix('/audio/transcriptions').removesuffix('/v1')

    @router.get('/audio/{mid}/{session}/health')
    async def health(mid:int,session:str,authorization:str=Header(default='')):
        target,_=await authorize(mid,session,_bearer_token(authorization))
        base=_backend_base(target['url'])
        headers={'Authorization':'Bearer '+target['token']} if target['token'] else {}
        try:
            response=await http.get(base+'/health',headers=headers,timeout=5)
            if response.status_code!=200:raise HTTPException(503,'ASR backend unavailable')
        except httpx.HTTPError:raise HTTPException(503,'ASR backend unavailable') from None
        return {'ready':True,'stt_runtime':'livekit-agents'}

    @router.post('/audio/{mid}/{session}/warmup')
    async def warmup(mid:int,session:str,authorization:str=Header(default='')):
        """Authorized, content-free pre-call warmup proxy for STT backends supporting POST /warmup."""
        target,_=await authorize(mid,session,_bearer_token(authorization))
        base=_backend_base(target['url'])
        headers={'Authorization':'Bearer '+target['token']} if target['token'] else {}
        try:
            response=await http.post(base+'/warmup',headers=headers,timeout=25.0)
        except httpx.HTTPError:
            raise HTTPException(503,'ASR warmup unavailable') from None
        if response.status_code in (404,405):
            return {'status':'unsupported'}
        if response.status_code==429:
            raise HTTPException(429,'ASR warmup busy')
        if response.status_code!=200:
            raise HTTPException(503,'ASR warmup unavailable')
        try:
            body=response.json()
        except ValueError:
            body=None
        if isinstance(body,dict) and body.get('status')=='unsupported':
            return {'status':'unsupported'}
        out:dict[str,str|float]={'status':'warm'}
        if isinstance(body,dict):
            warmup_ms=body.get('warmup_ms')
            if type(warmup_ms) in (int,float) and math.isfinite(warmup_ms) and warmup_ms>=0:
                out['warmup_ms']=round(float(warmup_ms),3)
        return out

    @router.post('/audio/{mid}/{session}/v1/audio/transcriptions')
    async def transcribe(mid:int,session:str,request:Request,authorization:str=Header(default='')):
        token=_bearer_token(authorization)
        target,_=await authorize(mid,session,token)
        raw=bytearray()
        try:
            async with asyncio.timeout(BODY_READ_TIMEOUT):
                async for block in request.stream():
                    raw.extend(block)
                    if len(raw)>MAX_BODY:raise HTTPException(413,'Audio request exceeds bound')
        except TimeoutError:raise HTTPException(408,'Audio upload timed out') from None
        try:pcm,fields=parse_window(request.headers.get('content-type'),bytes(raw))
        except (ValueError,UnicodeError,wave.Error,EOFError):raise HTTPException(422,'Expected bounded mono PCM16 16kHz WAV') from None
        if target['model'] and fields.get('model')!=target['model']:raise HTTPException(403,'ASR model selection changed')
        if slots.locked():raise HTTPException(503,'STT bridge is busy')
        async with slots:
            headers={k:request.headers[k] for k in ('X-ASR-Request-ID','X-ASR-Source','X-ASR-Capture-Ms') if k in request.headers and len(request.headers[k])<256}
            priority=request.headers.get('X-ASR-Priority','').strip().lower()
            if priority in ('high','normal'):headers['X-ASR-Priority']=priority
            task=asyncio.create_task(recognize(target,pcm,fields,headers))
            try:
                while not task.done():
                    if await request.is_disconnected():raise HTTPException(499,'ASR request cancelled')
                    await asyncio.wait({task},timeout=.05)
                result,response_headers=await task
                await authorize(mid,session,token)
                return JSONResponse(result,headers=response_headers)
            except httpx.HTTPError:raise HTTPException(503,'ASR transport unavailable') from None
            finally:
                if not task.done():task.cancel()
                await asyncio.gather(task,return_exceptions=True)

    @router.websocket('/audio/{mid}/{session}/noise')
    async def noise(socket:WebSocket,mid:int,session:str):
        protocols=socket.scope.get('subprotocols',[])
        token=next((v.strip()[4:] for v in protocols if v.strip().startswith('cap.')),'')
        states=NoiseStreams();slot=object();permit_task=None;revoked=False;send_lock=asyncio.Lock()
        async def send_ws(payload):
            async with send_lock:
                await socket.send_json(payload)
        async def close_ws(code=None):
            async with send_lock:
                try:
                    if code is not None:await socket.close(code=code)
                    else:await socket.close()
                except (WebSocketDisconnect,RuntimeError,OSError):pass
        async def check_permit():
            _,policy=await authorize(mid,session,token)
            if policy.get('noise_suppression') is not True:raise HTTPException(409,'Noise suppression disabled')
        async def watch_permit():
            nonlocal revoked
            try:
                while True:
                    await asyncio.sleep(5)
                    await check_permit()
            except asyncio.CancelledError:
                raise
            except (HTTPException,RuntimeError,OSError):
                revoked=True
                await close_ws(code=1008)
        try:
            await check_permit()
            if len(noise_connections)>=8:raise HTTPException(503,'Noise bridge is busy')
            noise_connections.add(slot)
            await socket.accept(subprotocol='tina-audio-v1')
            info=await native(noise_ready)
            await send_ws({'ready':True,'filter':info['id']})
            permit_task=asyncio.create_task(watch_permit())
            while True:
                if revoked:raise HTTPException(409,'Noise suppression disabled')
                try:line=await asyncio.wait_for(socket.receive_text(),15)
                except TimeoutError:
                    await check_permit()
                    continue
                if revoked:raise HTTPException(409,'Noise suppression disabled')
                if len(line)>100000:raise ValueError()
                value=json.loads(line)
                kind=value.get('type')
                if kind=='flush':
                    for result in await native(states.flush):await send_ws(result)
                    break
                if kind=='flush_channel':
                    for result in await native(states.flush_channel,value.get('channel')):await send_ws(result)
                    continue
                if kind!='audio':raise ValueError()
                results=await native(states.feed,value)
                for result in results:await send_ws(result)
        except (WebSocketDisconnect,TimeoutError,HTTPException,ValueError,KeyError,TypeError,RuntimeError,OSError):
            pass
        finally:
            if permit_task is not None:
                permit_task.cancel()
            noise_connections.discard(slot)
            try:
                try:await native(states.close)
                except Exception:pass
            finally:
                try:
                    if permit_task is not None:
                        await asyncio.gather(permit_task,return_exceptions=True)
                finally:
                    await close_ws()
    return router


async def native(fn,*args):
    # Never return while a worker thread still holds C++ native state, even under double cancellation.
    task=asyncio.create_task(asyncio.to_thread(fn,*args))
    try:return await asyncio.shield(task)
    except asyncio.CancelledError:
        while not task.done():
            try:await asyncio.shield(task)
            except asyncio.CancelledError:continue
            except Exception:break
        raise
