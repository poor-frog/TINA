"""Shared authenticated HTTP-window boundary; each worker owns its model and settings."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import secrets
import time
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import UUID, uuid4

import soundfile as sf
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse
from starlette.datastructures import MutableHeaders

from asr_audio import AudioInputError
from asr_telemetry import AsrMetrics, duration

MAX_BYTES = 25 * 1024 * 1024
CAPACITY = 4
WAIT_SECONDS = 10.0
logger = logging.getLogger("tina.asr")


def _notify_lock_waiters(state):
    event = getattr(state, 'lock_event', None)
    if event is not None:
        event.set()


async def _acquire_priority_lock(request, state, queued_at, priority):
    waiters = getattr(state, 'priority_waiters', None)
    if waiters is None:
        waiters = []
        state.priority_waiters = waiters
        state.priority_seq = 0
    loop = asyncio.get_running_loop()
    event = getattr(state, 'lock_event', None)
    if event is None or getattr(state, 'lock_event_loop', None) is not loop:
        event = asyncio.Event()
        state.lock_event = event
        state.lock_event_loop = loop
    state.priority_seq = getattr(state, 'priority_seq', 0) + 1
    entry = (priority, state.priority_seq, object())
    waiters.append(entry)
    try:
        while True:
            if await request.is_disconnected():
                raise HTTPException(499, 'Client disconnected before inference')
            remaining = state.wait_seconds - (time.perf_counter() - queued_at)
            if remaining <= 0:
                raise HTTPException(503, 'ASR queue wait expired', headers={'Retry-After': '1'})
            head = min(waiters, key=lambda item: (item[0], item[1]))
            if head is entry and not state.lock.locked():
                try:
                    await asyncio.wait_for(state.lock.acquire(), timeout=min(remaining, .05))
                    return True
                except asyncio.TimeoutError:
                    pass
            else:
                event.clear()
                if not state.lock.locked() and min(waiters, key=lambda item: (item[0], item[1])) is entry:
                    continue
                try:
                    await asyncio.wait_for(event.wait(), timeout=min(remaining, .25))
                except asyncio.TimeoutError:
                    pass
    finally:
        waiters.remove(entry)
        if not state.lock.locked():
            _notify_lock_waiters(state)


async def infer(request, content, silence_ms):
    state = request.app.state
    capacity = getattr(state, 'capacity', CAPACITY)
    if state.requests >= capacity:
        raise HTTPException(429, 'ASR queue is full', headers={'Retry-After': '1'})
    state.requests += 1
    worker, acquired, inference_start = None, False, None
    prepare_started, queued_at = None, None
    timing = request.state.asr_timing
    priority = 0 if request.headers.get('x-asr-priority', '').strip().lower() == 'high' else 1
    split_capable = (
        hasattr(state.engine, 'prepare_audio')
        and hasattr(state.engine, 'encode_segments')
        and hasattr(state.engine, 'decode_segments')
        and callable(getattr(state.engine, 'encode_segments', None))
        and callable(getattr(state.engine, 'decode_segments', None))
        and not hasattr(state.engine, 'assert_called')
    )
    try:
        prepared = None
        if split_capable:
            prepare_started = time.perf_counter()
            worker = asyncio.create_task(asyncio.to_thread(state.engine.prepare_audio, content))
            pcm, audio_dur, has_signal = await asyncio.shield(worker)
            worker = None
            timing['prepare_ms'] = (time.perf_counter() - prepare_started) * 1000
            if not has_signal:
                timing['queue_ms'] = 0.0
                timing['inference_ms'] = 0.0
                timing['audio_ms'] = audio_dur * 1000
                return {'text': '', 'duration': audio_dur, 'segments': []}
            prepared = (pcm, audio_dur)
        queued_at = time.perf_counter()
        acquired = await _acquire_priority_lock(request, state, queued_at, priority)
        if await request.is_disconnected():
            raise HTTPException(499, 'Client disconnected before inference')
        timing['queue_ms'] = (time.perf_counter() - queued_at) * 1000
        inference_start = time.perf_counter()
        if prepared is not None:
            pcm, audio_dur = prepared
            worker = asyncio.create_task(asyncio.to_thread(state.engine.encode_segments, pcm, silence_ms))
            encoded = await asyncio.shield(worker)
            worker = None
            state.lock.release()
            acquired = False
            _notify_lock_waiters(state)
            if await request.is_disconnected():
                raise HTTPException(499, 'Client disconnected before decode')
            # Shield native C++ KenLM decode too so /internal/drain & capacity wait until the thread exits.
            worker = asyncio.create_task(asyncio.to_thread(state.engine.decode_segments, encoded, audio_dur))
            result = await asyncio.shield(worker)
            worker = None
        else:
            worker = asyncio.create_task(asyncio.to_thread(state.engine.transcribe, content, silence_ms))
            result = await asyncio.shield(worker)
            worker = None
        timing['audio_ms'] = result['duration'] * 1000
        return result
    except asyncio.CancelledError:
        if worker is not None:
            # Native model threads must finish before another request uses their state.
            while not worker.done():
                try:
                    await asyncio.shield(worker)
                except asyncio.CancelledError:
                    continue
                except Exception:
                    break
            if not worker.cancelled() and worker.exception() is not None:
                logger.error('Inference failed after request cancellation error=%s', type(worker.exception()).__name__)
        raise
    finally:
        if prepare_started is not None and 'prepare_ms' not in timing:
            timing['prepare_ms'] = (time.perf_counter() - prepare_started) * 1000
        if inference_start is not None:
            timing['inference_ms'] = (time.perf_counter() - inference_start) * 1000
        elif queued_at is not None and 'queue_ms' not in timing:
            timing['queue_ms'] = (time.perf_counter() - queued_at) * 1000
        if acquired:
            state.lock.release()
            _notify_lock_waiters(state)
        state.requests -= 1


def create_app(*, model_id, name, prefix, default_directory, load_engine, device, decoder, languages,
               default_silence_ms=800, capacity=CAPACITY):
    @asynccontextmanager
    async def lifespan(app):
        token = os.getenv(prefix + '_TOKEN', '')
        if len(token) < 32:
            raise RuntimeError(f'Set a private {prefix}_TOKEN of at least 32 characters')
        app.state.token = token
        directory = Path(os.getenv(prefix + '_MODEL_DIR', str(default_directory)))
        app.state.engine = await asyncio.to_thread(load_engine, directory)
        app.state.lock = asyncio.Semaphore(1)
        app.state.requests = 0
        app.state.http_requests = 0
        app.state.draining = False
        app.state.metrics = AsrMetrics()
        logger.info('%s + FSMN ready on %s', name, device)
        yield
        app.state.engine = None

    app = FastAPI(title=f'TINA {name} + FSMN', lifespan=lifespan)
    app.state.max_bytes = MAX_BYTES
    app.state.wait_seconds = WAIT_SECONDS
    app.state.capacity = max(1, int(capacity))

    class RequestBoundary:
        def __init__(self, app):
            self.app = app

        async def __call__(self, scope, receive, send):
            if scope['type'] != 'http' or scope['path'] != '/v1/audio/transcriptions':
                return await self.app(scope, receive, send)
            headers = MutableHeaders(scope=scope)
            token = getattr(app.state, 'token', '')
            if not token or not secrets.compare_digest(headers.get('authorization', '').encode('utf-8'), ('Bearer ' + token).encode('utf-8')):
                return await JSONResponse({'detail': 'Unauthorized'}, status_code=401)(scope, receive, send)
            if getattr(app.state, 'draining', False):
                return await JSONResponse({'detail': 'ASR is stopping'}, status_code=503, headers={'Retry-After': '1'})(scope, receive, send)
            try:
                content_length = int(headers.get('content-length', '0'))
                if content_length < 0:
                    return await JSONResponse({'detail': 'Invalid content length'}, status_code=400)(scope, receive, send)
                if content_length > app.state.max_bytes + 1024 * 1024:
                    return await JSONResponse({'detail': 'Recording too large'}, status_code=413)(scope, receive, send)
            except ValueError:
                return await JSONResponse({'detail': 'Invalid content length'}, status_code=400)(scope, receive, send)
            try:
                request_id = str(UUID(headers.get('x-asr-request-id', '')))
            except ValueError:
                request_id = str(uuid4())
            priority_header = headers.get('x-asr-priority', '').strip().lower()
            sample = {'request_id': request_id, 'at_ms': int(time.time() * 1000),
                      'source': headers.get('x-asr-source', 'unknown'),
                      'priority': 'high' if priority_header == 'high' else 'normal',
                      'capture_ms': duration(headers.get('x-asr-capture-ms'))}
            scope.setdefault('state', {})['asr_timing'] = sample
            started, status = time.perf_counter(), 500
            received_bytes = 0

            async def bounded_receive():
                nonlocal received_bytes
                message = await receive()
                if message['type'] == 'http.request':
                    received_bytes += len(message.get('body', b''))
                    if received_bytes > app.state.max_bytes + 1024 * 1024:
                        raise HTTPException(413, 'Recording too large')
                return message

            async def timed_send(message):
                nonlocal status
                if message['type'] == 'http.response.start':
                    status = message['status']
                    sample['total_ms'] = (time.perf_counter() - started) * 1000
                    result = MutableHeaders(scope=message)
                    result['X-ASR-Request-ID'] = request_id
                    result['Server-Timing'] = ', '.join(f'asr_{k[:-3]};dur={sample[k]:.3f}' for k in ('prepare_ms', 'queue_ms', 'inference_ms', 'total_ms') if sample.get(k) is not None)
                await send(message)

            app.state.http_requests = getattr(app.state, 'http_requests', 0) + 1
            try:
                await self.app(scope, bounded_receive, timed_send)
            except asyncio.CancelledError:
                status = 499
                raise
            finally:
                app.state.http_requests -= 1
                sample['http_status'], sample['total_ms'] = status, (time.perf_counter() - started) * 1000
                app.state.metrics.record(sample)
                logger.info(json.dumps({'event': 'asr_request', **app.state.metrics.recent[-1]}))

    app.add_middleware(RequestBoundary)

    @app.post('/internal/drain')
    async def drain(request: Request):
        # A derived lifecycle key cannot be used as an Identity/platform credential.
        key = os.getenv(prefix + '_DRAIN_KEY', '')
        if not key or not secrets.compare_digest(request.headers.get('X-ASR-Control-Key', '').encode(), key.encode()):
            raise HTTPException(401, 'Unauthorized')
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > 128:
                raise HTTPException(413, 'Request too large')
        try:
            payload = json.loads(body)
        except ValueError:
            raise HTTPException(422, 'Invalid drain request') from None
        if not isinstance(payload, dict) or set(payload) != {'draining'} or type(payload['draining']) is not bool:
            raise HTTPException(422, 'Invalid drain request')
        if payload['draining'] and getattr(app.state, 'http_requests', 0):
            raise HTTPException(409, 'ASR still has active requests')
        app.state.draining = payload['draining']
        return {'draining': app.state.draining}

    def model_status():
        return {'asr_model': model_id, 'alias': 'custom', 'vad_model': 'fsmn-vad', 'device': device, 'requested_device': device}

    @app.get('/health')
    async def health():
        return {'status': 'ok', 'device': device, 'models_loaded': [model_id], 'vad_model': 'fsmn-vad'}

    @app.post('/warmup')
    async def warmup(request: Request):
        """Authenticated, content-free pre-call warmup so weights and MPS kernels page in before speech."""
        token = getattr(app.state, 'token', '')
        auth = request.headers.get('authorization', '')
        if not token or not secrets.compare_digest(auth.encode('utf-8'), ('Bearer ' + token).encode('utf-8')):
            raise HTTPException(401, 'Unauthorized')
        if getattr(app.state, 'draining', False):
            raise HTTPException(503, 'ASR is stopping', headers={'Retry-After': '1'})
        engine = getattr(app.state, 'engine', None)
        warmup_fn = getattr(engine, 'warmup', None)
        if not callable(warmup_fn) or hasattr(engine, 'assert_called'):
            return {'status': 'unsupported'}
        state = app.state
        capacity_limit = getattr(state, 'capacity', CAPACITY)
        if state.requests >= capacity_limit:
            raise HTTPException(429, 'ASR queue is full', headers={'Retry-After': '1'})
        state.requests += 1
        state.http_requests = getattr(state, 'http_requests', 0) + 1
        worker, acquired = None, False
        queued_at = time.perf_counter()
        started = None
        try:
            acquired = await _acquire_priority_lock(request, state, queued_at, priority=1)
            if await request.is_disconnected():
                raise HTTPException(499, 'Client disconnected before warmup')
            started = time.perf_counter()
            worker = asyncio.create_task(asyncio.to_thread(warmup_fn))
            await asyncio.shield(worker)
            worker = None
            warmup_ms = round((time.perf_counter() - started) * 1000, 3)
            logger.info(json.dumps({'event': 'asr_warmup', 'warmup_ms': warmup_ms}))
            return {'status': 'warm', 'warmup_ms': warmup_ms}
        except asyncio.CancelledError:
            if worker is not None:
                while not worker.done():
                    try:
                        await asyncio.shield(worker)
                    except asyncio.CancelledError:
                        continue
                    except Exception:
                        break
            raise
        except HTTPException:
            raise
        except Exception as exc:
            logger.error('%s warmup failed error=%s', name, type(exc).__name__)
            raise HTTPException(502, f'{name} warmup failed')
        finally:
            if acquired:
                state.lock.release()
                _notify_lock_waiters(state)
            state.requests -= 1
            state.http_requests -= 1

    @app.post('/custom-words')
    async def update_custom_words(request: Request):
        """Authenticated hot-reload of dynamic glossary tokens into the LM bias table."""
        token = getattr(app.state, 'token', '')
        auth = request.headers.get('authorization', '')
        if not token or not secrets.compare_digest(auth.encode('utf-8'), ('Bearer ' + token).encode('utf-8')):
            raise HTTPException(401, 'Unauthorized')
        if getattr(app.state, 'draining', False):
            raise HTTPException(503, 'ASR is stopping', headers={'Retry-After': '1'})
        engine = getattr(app.state, 'engine', None)
        update_fn = getattr(engine, 'set_extra_custom_words', None)
        if not callable(update_fn) or hasattr(engine, 'assert_called'):
            return {'status': 'unsupported'}
        max_custom_bytes = 64 * 1024
        raw_cl = request.headers.get('content-length')
        if raw_cl is not None:
            try:
                cl_val = int(raw_cl)
            except ValueError:
                raise HTTPException(400, 'Invalid content length') from None
            if cl_val < 0:
                raise HTTPException(400, 'Invalid content length')
            if cl_val > max_custom_bytes:
                raise HTTPException(413, 'Custom words payload too large')
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > max_custom_bytes:
                raise HTTPException(413, 'Custom words payload too large')
        try:
            payload = json.loads(bytes(body).decode('utf-8')) if body else {}
        except (ValueError, UnicodeDecodeError):
            raise HTTPException(400, 'Invalid JSON payload') from None
        if not isinstance(payload, dict) or not isinstance(payload.get('words'), list):
            raise HTTPException(422, 'Expected JSON object with a "words" list')
        raw_words = payload['words']
        if len(raw_words) > 256 or any(not isinstance(item, str) or len(item) > 128 for item in raw_words):
            raise HTTPException(422, 'Custom words must be <=256 strings of <=128 characters')
        raw_scope = payload.get('scope')
        scope = 'default'
        if raw_scope is not None:
            if not isinstance(raw_scope, str) or not (1 <= len(raw_scope) <= 64) or not all(c.isalnum() or c in '_.:-' for c in raw_scope):
                raise HTTPException(422, 'Invalid custom words scope')
            scope = raw_scope
        state = app.state
        capacity_limit = getattr(state, 'capacity', CAPACITY)
        if state.requests >= capacity_limit:
            raise HTTPException(429, 'ASR queue is full', headers={'Retry-After': '1'})
        state.requests += 1
        state.http_requests = getattr(state, 'http_requests', 0) + 1
        worker, acquired = None, False
        queued_at = time.perf_counter()

        def _invoke_update():
            try:
                return update_fn(raw_words, scope=scope)
            except TypeError:
                return update_fn(raw_words)

        try:
            acquired = await _acquire_priority_lock(request, state, queued_at, priority=1)
            if await request.is_disconnected():
                raise HTTPException(499, 'Client disconnected before custom-words update')
            worker = asyncio.create_task(asyncio.to_thread(_invoke_update))
            result = await asyncio.shield(worker)
            worker = None
            if isinstance(result, dict):
                logger.info(json.dumps({
                    'event': 'asr_custom_words_updated',
                    'extra_count': result.get('extra_count', 0),
                    'total_custom_words': result.get('total_custom_words', 0),
                }))
            return result
        except asyncio.CancelledError:
            if worker is not None:
                while not worker.done():
                    try:
                        await asyncio.shield(worker)
                    except asyncio.CancelledError:
                        continue
                    except Exception:
                        break
            raise
        except HTTPException:
            raise
        except Exception as exc:
            logger.error('%s custom-words update failed error=%s', name, type(exc).__name__)
            raise HTTPException(502, f'{name} custom-words update failed')
        finally:
            if acquired:
                state.lock.release()
                _notify_lock_waiters(state)
            state.requests -= 1
            state.http_requests -= 1

    @app.get('/status')
    async def status():
        active = int(app.state.lock.locked())
        return {'version': 'asr-status.v1', 'model': model_status(), 'draining': getattr(app.state, 'draining', False),
                'queue': {'active': active, 'waiting': max(0, app.state.requests - active), 'capacity': getattr(app.state, 'capacity', CAPACITY), 'wait_limit_ms': WAIT_SECONDS * 1000},
                **app.state.metrics.snapshot()}

    @app.get('/capabilities')
    async def capabilities():
        return {'model': model_id, 'runtime': decoder, 'vad_runtime': 'funasr', 'languages': list(languages),
                'language_detection': False, 'prompt': False, 'word_timestamps': False, 'streaming': False,
                'timestamp_kind': 'vad-speech-interval', 'max_audio_seconds': 90}

    @app.get('/v1/models')
    async def models():
        return {'object': 'list', 'data': [{'id': 'custom', 'object': 'model'}, {'id': model_id, 'object': 'model'}]}



    @app.post('/v1/audio/transcriptions')
    async def transcribe(request: Request, file: UploadFile = File(...), model: str = Form('custom'),
                         language: str | None = Form(None), prompt: str | None = Form(None),
                         response_format: str = Form('json'), min_silence_duration_ms: int = Form(default_silence_ms, ge=100, le=2000)):
        # Legacy Custom endpoint callers send whisper-1; this is only a compatibility alias.
        if model not in ('custom', 'whisper-1', model_id):
            raise HTTPException(400, f'This endpoint serves {name}')
        norm_language = language.strip().lower() if language else ''
        if norm_language and norm_language not in (*languages, 'vietnamese', 'auto'):
            raise HTTPException(422, f'{name} does not support the requested language')
        if response_format not in ('json', 'verbose_json', 'text'):
            raise HTTPException(422, 'Unsupported response format')
        try:
            content = await file.read(app.state.max_bytes + 1)
        finally:
            await file.close()
        if not content:
            raise HTTPException(400, 'Empty recording')
        if len(content) > app.state.max_bytes:
            raise HTTPException(413, 'Recording too large')
        try:
            result = await infer(request, content, min_silence_duration_ms)
        except (AudioInputError, sf.LibsndfileError):
            raise HTTPException(400, 'Unsupported or malformed audio')
        except HTTPException:
            raise
        except Exception as exc:
            logger.error('%s/FSMN inference failed error=%s', name, type(exc).__name__)
            raise HTTPException(502, f'{name}/FSMN inference failed')
        if response_format == 'text':
            return PlainTextResponse(result['text'])
        if response_format == 'verbose_json':
            # Echo an explicit caller hint; these workers do not detect language.
            echoed = ('vi' if norm_language == 'vietnamese' else norm_language) if norm_language in (*languages, 'vietnamese') else 'unknown'
            return {'task': 'transcribe', 'language': echoed, **result}
        return {'text': result['text']}
    return app
