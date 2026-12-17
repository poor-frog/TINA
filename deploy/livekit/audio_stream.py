"""Bounded per-turn PCM16 storage for the private, continuous STT connection."""
import math
import re
import asyncio
import base64
import hashlib
import json
import time
from collections import deque

from fastapi import HTTPException, WebSocket, WebSocketDisconnect
import httpx


class AudioWindows:
    IDLE_EVICT_SEC=60.0
    def __init__(self,clock=time.monotonic):self.rows={};self._clock=clock

    @property
    def held_samples(self):return sum(row['samples'] for row in self.rows.values())

    def feed(self,key,stamp,pcm):
        if (not isinstance(key,str) or not re.fullmatch(r'ch-\d{1,5}:\d{1,10}',key)
                or type(stamp) not in (int,float) or not math.isfinite(stamp)
                or not isinstance(pcm,bytes) or not pcm or len(pcm)>32000 or len(pcm)%2):raise ValueError()
        now=self._clock()
        row=self.rows.get(key)
        if row is None:
            if len(self.rows)>=32:
                oldest_key,oldest_row=min(self.rows.items(),key=lambda kv:kv[1]['seen'])
                if now-oldest_row['seen']>=self.IDLE_EVICT_SEC:
                    del self.rows[oldest_key]
                else:
                    raise ValueError('Stream capacity exceeded')
            row={'chunks':deque(),'samples':0,'seen':now};self.rows[key]=row
        if row['chunks'] and stamp<row['chunks'][-1][0]:raise ValueError('Capture clock reversed')
        row['chunks'].append((stamp,pcm));row['samples']+=len(pcm)//2;row['seen']=now
        while row['samples']>32*16000:
            old_stamp,old=row['chunks'].popleft()
            trim=min(row['samples']-32*16000,len(old)//2)
            row['samples']-=trim
            if trim<len(old)//2:row['chunks'].appendleft((old_stamp+trim/16,old[trim*2:]))

    def window(self,key,stamp,count):
        if (not isinstance(key,str) or type(stamp) not in (int,float) or not math.isfinite(stamp)
                or type(count) is not int or not 0<count<=30*16000):raise ValueError()
        row=self.rows.get(key)
        if row is None:raise ValueError('Window unavailable')
        output=[];remaining=count;started=False
        for at,pcm in row['chunks']:
            if not started:
                offset=round((stamp-at)*16)
                if offset<0 or offset>=len(pcm)//2 or abs(at+offset/16-stamp)>.0625:continue
                pcm=pcm[offset*2:];started=True
            take=min(remaining,len(pcm)//2)
            output.append(pcm[:take*2]);remaining-=take
            if not remaining:return b''.join(output)
        raise ValueError('Window unavailable')

    def close(self,key):self.rows.pop(key,None)


def _sha256_hex(pcm: bytes) -> str:
    return hashlib.sha256(pcm).hexdigest()


_OFFLOAD_SHA256_BYTES = 65536
_SLOT_WAIT_HIGH_SEC = 1.0
_SLOT_WAIT_NORMAL_SEC = 0.25


def add_stream_route(router,authorize,recognize,slots):
    connections=set()

    @router.websocket('/audio/{mid}/{session}/stt')
    async def continuous(socket:WebSocket,mid:int,session:str):
        protocols=socket.scope.get('subprotocols',[])
        token=next((p.strip()[4:] for p in protocols if p.strip().startswith('cap.')),'')
        windows=AudioWindows();pending={};cancelled_tasks=set();send_lock=asyncio.Lock();slot=object()
        permit_task=None;revoked=False;cached_target=None
        async def send(value):
            try:
                async with send_lock:await socket.send_json(value)
            except (WebSocketDisconnect,RuntimeError,OSError):pass
        async def close_ws(code=None):
            async with send_lock:
                try:
                    if code is not None:await socket.close(code=code)
                    else:await socket.close()
                except (WebSocketDisconnect,RuntimeError,OSError):pass
        async def watch_permit():
            nonlocal revoked
            try:
                while True:
                    await asyncio.sleep(5)
                    await authorize(mid,session,token)
            except asyncio.CancelledError:
                raise
            except (HTTPException,RuntimeError,OSError):
                revoked=True
                await close_ws(code=1008)
        async def request(value,pcm):
            nonlocal revoked
            identifier=value['id']
            try:
                expected_sha=value.get('sha256')
                if not isinstance(expected_sha,str):raise HTTPException(409,'STT window unavailable')
                digest=await asyncio.to_thread(_sha256_hex,pcm) if len(pcm)>_OFFLOAD_SHA256_BYTES else _sha256_hex(pcm)
                if expected_sha!=digest:raise HTTPException(409,'STT window unavailable')
                if revoked:raise HTTPException(409,'Audio session is not current')
                target=cached_target
                if target is None:target,_=await authorize(mid,session,token)
                priority=value.get('priority')
                norm_priority=priority.strip().lower() if isinstance(priority,str) and priority.strip().lower() in ('high','normal') else None
                wait_sec=_SLOT_WAIT_HIGH_SEC if norm_priority=='high' else _SLOT_WAIT_NORMAL_SEC
                try:
                    await asyncio.wait_for(slots.acquire(),timeout=wait_sec)
                except TimeoutError:
                    raise HTTPException(503,'STT bridge is busy')
                try:
                    if revoked:raise HTTPException(409,'Audio session is not current')
                    fields=value.get('fields',{})
                    allowed={'model','response_format','language','timestamp_granularities','max_speech_duration_s','min_silence_duration_ms','prompt'}
                    if (not isinstance(fields,dict) or not set(fields)<=allowed
                            or any(not isinstance(v,str) or len(v)>16000 for v in fields.values())):raise ValueError()
                    headers={'X-ASR-Request-ID':identifier,'X-ASR-Source':'meeting-bot'}
                    capture=value.get('capture_ms')
                    if type(capture) in (int,float) and math.isfinite(capture) and 0<=capture<=3600000:
                        headers['X-ASR-Capture-Ms']=str(capture)
                    if norm_priority is not None:
                        headers['X-ASR-Priority']=norm_priority
                    result,reply_headers=await recognize(target,pcm,fields,headers)
                    try:
                        await authorize(mid,session,token)
                    except HTTPException:
                        revoked=True
                        raise
                    await send({'type':'draft','id':identifier,'result':result,'server_timing':reply_headers.get('server-timing','')})
                finally:
                    slots.release()
            except HTTPException as error:
                await send({'id':identifier,'status':error.status_code,'detail':error.detail})
            except (ValueError,TypeError):await send({'id':identifier,'status':422,'detail':'Invalid STT window'})
            except (httpx.HTTPError,TimeoutError):await send({'id':identifier,'status':503,'detail':'ASR transport unavailable'})
            except Exception:await send({'id':identifier,'status':502,'detail':'STT bridge failed'})

        try:
            cached_target,_=await authorize(mid,session,token)
            if len(connections)>=8:raise HTTPException(503,'STT connection capacity exceeded')
            connections.add(slot)
            await socket.accept(subprotocol='tina-audio-v1')
            await send({'ready':True})
            permit_task=asyncio.create_task(watch_permit())
            while True:
                if revoked:raise HTTPException(409,'Audio session is not current')
                try:line=await asyncio.wait_for(socket.receive_text(),15)
                except TimeoutError:
                    await authorize(mid,session,token)
                    for key,task in list(pending.items()):
                        if task.done():
                            await asyncio.gather(task,return_exceptions=True)
                            if pending.get(key) is task:pending.pop(key,None)
                    continue
                if revoked:raise HTTPException(409,'Audio session is not current')
                if len(line)>100000:raise ValueError()
                value=json.loads(line)
                if not isinstance(value,dict):raise ValueError()
                for key,task in list(pending.items()):
                    if task.done():
                        await asyncio.gather(task,return_exceptions=True)
                        if pending.get(key) is task:pending.pop(key,None)
                kind=value.get('type')
                if kind=='audio':
                    raw=base64.b64decode(value['audio'],validate=True)
                    windows.feed(value['stream'],value['stamp'],raw)
                elif kind=='close_turn':windows.close(value['stream'])
                elif kind=='cancel':
                    task=pending.pop(value.get('id'),None)
                    if task:
                        cancelled_tasks.add(task)
                        task.add_done_callback(cancelled_tasks.discard)
                        task.cancel()
                elif kind=='window':
                    identifier=value.get('id')
                    if not isinstance(identifier,str) or not re.fullmatch(r'[A-Za-z0-9-]{1,64}',identifier):raise ValueError()
                    if identifier in pending:raise ValueError()
                    if len(pending)>=8:
                        await send({'id':identifier,'status':503,'detail':'STT bridge is busy'});continue
                    try:
                        pcm=windows.window(value.get('stream'),value.get('start_ms'),value.get('samples'))
                    except (ValueError,TypeError):
                        await send({'id':identifier,'status':409,'detail':'STT window unavailable'});continue
                    t=asyncio.create_task(request(value,pcm))
                    pending[identifier]=t
                    t.add_done_callback(lambda done,k=identifier:pending.pop(k,None) if pending.get(k) is done else None)
                else:raise ValueError()
        except (WebSocketDisconnect,HTTPException,TimeoutError,ValueError,KeyError,TypeError,RuntimeError,OSError):pass
        finally:
            connections.discard(slot)
            windows.rows.clear()
            if permit_task is not None:
                permit_task.cancel()
            all_tasks=list(pending.values())+list(cancelled_tasks)
            for task in all_tasks:task.cancel()
            try:
                if permit_task is not None:
                    await asyncio.gather(permit_task,return_exceptions=True)
            finally:
                try:
                    if all_tasks:
                        await asyncio.gather(*all_tasks,return_exceptions=True)
                finally:
                    await close_ws()
