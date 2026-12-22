"""Shared public retrieval worker; no user credentials, workspace mounts or host port."""
import asyncio
from collections import OrderedDict
import json
import logging
import os
from pathlib import Path
import signal
import sys
import tempfile
import time
from typing import Literal
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from agent_reach.channels.github import _parse_target
from agent_reach.runtime.result import ReachError
from agent_reach.utils.url import normalize_public_http_url
from runner import REVISION, _is_strictly_public_ip, extract_tavily_key

MAX_CONCURRENCY = 4
SEARCH_CACHE_TTL = 300.0
READ_CACHE_TTL = 600.0
CACHE_MAX_ENTRIES = 256
_monotonic = time.monotonic

log = logging.getLogger('tina.agent_reach')
if not log.handlers:
    _handler = logging.StreamHandler(sys.stdout)
    _handler.setFormatter(logging.Formatter('%(message)s'))
    log.addHandler(_handler)
log.setLevel(logging.INFO)
log.propagate = False


def _log_query(*, channel: str, action: str, http_status: int, elapsed_ms: int,
               backend: str | None = None, ok: bool = False, items: int = 0,
               cache_hit: bool = False, error_code: str | None = None,
               fallback_from: str | None = None) -> None:
    """Emit content-free structured metrics (never logs queries, URLs, or credentials)."""
    record = {
        'type': 'reach_query',
        'channel': channel,
        'action': action,
        'http_status': http_status,
        'ok': ok,
        'items': items,
        'cache_hit': cache_hit,
        'elapsed_ms': elapsed_ms,
    }
    if isinstance(backend, str) and backend:
        record['backend'] = backend[:32]
    if isinstance(error_code, str) and error_code:
        record['error_code'] = error_code[:32]
    if isinstance(fallback_from, str) and fallback_from:
        record['fallback_from'] = fallback_from[:128]
    log.info('%s', json.dumps(record, ensure_ascii=False))


class Query(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    channel: Literal['web', 'github']
    action: Literal['search', 'read']
    query: str = Field(min_length=1, max_length=2000)


async def collect(process):
    output = bytearray()
    while chunk := await process.stdout.read(8192):
        output.extend(chunk)
        if len(output) > 200000:
            raise ValueError('Retrieval output exceeds bound')
    await process.wait()
    if process.returncode:
        raise ValueError('Retrieval failed')
    return json.loads(output)


def _cache_key(channel: str, action: str, query_text: str) -> tuple[str, str, str]:
    normalized = ' '.join(query_text.split()).casefold() if action == 'search' else query_text.strip()
    return (channel, action, normalized)


def _cache_ttl(action: str) -> float:
    return SEARCH_CACHE_TTL if action == 'search' else READ_CACHE_TTL


def create_app():
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    running = set()
    cache: OrderedDict[tuple[str, str, str], tuple[float, dict]] = OrderedDict()

    @app.get('/health')
    async def health():
        return {
            'ready': True,
            'service': 'agent-reach',
            'revision': REVISION,
            'channels': ['web', 'github'],
            'capacity': MAX_CONCURRENCY,
            'tavily_configured': bool(extract_tavily_key(os.environ.get('TAVILY_API_KEY'))),
        }

    @app.post('/query')
    async def query(request: Request):
        started = time.monotonic()
        raw = bytearray()
        async for part in request.stream():
            raw.extend(part)
            if len(raw) > 4096:
                raise HTTPException(413, 'Retrieval request exceeds bound')
        try:
            body = Query.model_validate_json(raw)
            if not body.query.strip() or any(ord(c) < 32 for c in body.query):
                raise ValueError('Invalid query')
            cache_query = body.query
            if body.action == 'read':
                if body.channel == 'github':
                    _parse_target(body.query)
                else:
                    cache_query = normalize_public_http_url(body.query)
                    parsed_host = (urlsplit(cache_query).hostname or '').strip()
                    if parsed_host and (':' in parsed_host or parsed_host.replace('.', '').isdigit()):
                        if not _is_strictly_public_ip(parsed_host):
                            raise ValueError('Non-public literal IP')
        except (ValueError, ReachError):
            raise HTTPException(422, 'Expected a public web or GitHub search/read request') from None

        now = _monotonic()
        for old_key, (expires_at, _) in list(cache.items()):
            if now >= expires_at:
                cache.pop(old_key, None)
        key = _cache_key(body.channel, body.action, cache_query)
        cached = cache.get(key)
        if cached is not None and now < cached[0]:
            cache.move_to_end(key)
            result = dict(cached[1])
            _log_query(
                channel=body.channel, action=body.action, http_status=200,
                elapsed_ms=round((time.monotonic() - started) * 1000),
                backend=result.get('backend'), ok=True,
                items=len(result.get('items') or ()), cache_hit=True,
            )
            return result

        if len(running) >= MAX_CONCURRENCY:
            _log_query(
                channel=body.channel, action=body.action, http_status=429,
                elapsed_ms=round((time.monotonic() - started) * 1000),
                error_code='WORKER_BUSY',
            )
            raise HTTPException(429, 'Public retrieval worker is busy')
        slot = object()
        running.add(slot)
        process = task = None
        ephemeral_home = tempfile.TemporaryDirectory(prefix='tina-reach-', dir='/tmp')
        try:
            child_env = {'PATH': os.defpath, 'HOME': ephemeral_home.name, 'PYTHONUNBUFFERED': '1'}
            tavily_key = extract_tavily_key(os.environ.get('TAVILY_API_KEY'))
            if tavily_key and body.channel == 'web' and body.action == 'search':
                child_env['TAVILY_API_KEY'] = tavily_key
            process = await asyncio.create_subprocess_exec(
                sys.executable, str(Path(__file__).with_name('runner.py')),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                start_new_session=True, env=child_env,
            )
            process.stdin.write(body.model_dump_json().encode())
            await process.stdin.drain()
            process.stdin.close()
            task = asyncio.create_task(collect(process))
            async with asyncio.timeout(24):
                while not task.done():
                    if await request.is_disconnected():
                        _log_query(
                            channel=body.channel, action=body.action, http_status=499,
                            elapsed_ms=round((time.monotonic() - started) * 1000),
                            error_code='CANCELLED',
                        )
                        raise HTTPException(499, 'Retrieval cancelled')
                    await asyncio.sleep(.1)
                result = await task
                fallback_from = result.pop('fallback_from', None) if isinstance(result, dict) else None
                if isinstance(result, dict) and result.get('ok') is True and result.get('items'):
                    cache[key] = (_monotonic() + _cache_ttl(body.action), dict(result))
                    cache.move_to_end(key)
                    while len(cache) > CACHE_MAX_ENTRIES:
                        cache.popitem(last=False)
                err_code = (result.get('error') or {}).get('code') if isinstance(result, dict) else None
                _log_query(
                    channel=body.channel, action=body.action, http_status=200,
                    elapsed_ms=round((time.monotonic() - started) * 1000),
                    backend=result.get('backend') if isinstance(result, dict) else None,
                    ok=bool(isinstance(result, dict) and result.get('ok') is True),
                    items=len(result.get('items') or ()) if isinstance(result, dict) else 0,
                    cache_hit=False, error_code=err_code, fallback_from=fallback_from,
                )
                return result
        except asyncio.CancelledError:
            _log_query(
                channel=body.channel, action=body.action, http_status=499,
                elapsed_ms=round((time.monotonic() - started) * 1000),
                error_code='CANCELLED',
            )
            raise
        except TimeoutError:
            _log_query(
                channel=body.channel, action=body.action, http_status=504,
                elapsed_ms=round((time.monotonic() - started) * 1000),
                error_code='TIMEOUT',
            )
            raise HTTPException(504, 'Public retrieval timed out') from None
        except (ValueError, OSError):
            _log_query(
                channel=body.channel, action=body.action, http_status=502,
                elapsed_ms=round((time.monotonic() - started) * 1000),
                error_code='SUBPROCESS_FAILED',
            )
            raise HTTPException(502, 'Public retrieval is unavailable') from None
        finally:
            if process is not None:
                if process.returncode is None:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                await process.wait()
            if task is not None:
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            ephemeral_home.cleanup()
            running.discard(slot)

    return app


if __name__ == '__main__':
    import uvicorn
    uvicorn.run(create_app(), host='0.0.0.0', port=8080, access_log=False)
