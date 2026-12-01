import asyncio
import io
import json
import logging
import sys
import urllib.error

from fastapi.testclient import TestClient
import httpx
import pytest

import runner
import server


@pytest.mark.parametrize('body', [
    {'channel':'reddit','action':'read','query':'https://example.com'},
    {'channel':'github','action':'delete','query':'redis/redis'},
    {'channel':'web','action':'read','query':'http://127.0.0.1/admin'},
    {'channel':'web','action':'read','query':'http://host.docker.internal/'},
    {'channel':'web','action':'read','query':'http://169.254.169.254/'},
    {'channel':'github','action':'read','query':'https://github.com.evil.test/redis/redis'},
    {'channel':'github','action':'read','query':'redis/redis; rm -rf /'},
    {'channel':'web','action':'search','query':'x','token':'private'},
    {'channel':'web','action':'search','query':'\n'},
])
def test_request_validation_precedes_subprocess(monkeypatch, body):
    def forbidden(*args, **kwargs): raise AssertionError('no subprocess allowed')
    monkeypatch.setattr(server.asyncio, 'create_subprocess_exec', forbidden)
    with TestClient(server.create_app()) as client:
        assert client.post('/query', json=body).status_code == 422
        assert client.post('/query', content=b'x'*4097).status_code == 413


def test_runner_uses_only_public_api_and_projects_bounded_sources(monkeypatch):
    seen = []
    def run(channel, action, params, **kwargs):
        seen.append((channel.name,action,params,kwargs))
        return {'ok':True,'backend':'github-api','items':[
            {'title':'Redis','url':'https://github.com/redis/redis','text':'x'*9000,'raw':{'private':'discard'}},
            {'url':'http://127.0.0.1','text':'discard'},
        ]}
    monkeypatch.setattr(runner, 'run_action', run)
    result = runner.execute({'channel':'github','action':'read','query':'redis/redis'})
    assert seen == [('github','read',{'target':'redis/redis'},{'timeout':20,'only_backend':'github-api'})]
    assert len(result['items']) == 1 and len(result['items'][0]['text']) == 5000
    assert 'raw' not in result['items'][0]


@pytest.mark.asyncio
async def test_collection_rejects_oversized_subprocess_output():
    process = await asyncio.create_subprocess_exec(sys.executable, '-c', 'print("x"*220000)', stdout=asyncio.subprocess.PIPE)
    try:
        with pytest.raises(ValueError): await server.collect(process)
    finally:
        await process.wait()


def test_server_subprocess_has_scrubbed_env_and_cleanup(monkeypatch):
    monkeypatch.delenv('TAVILY_API_KEY', raising=False)
    original = asyncio.create_subprocess_exec
    seen = []
    async def spawn(*args, **kwargs):
        seen.append(kwargs)
        return await original(sys.executable, '-c', 'import json,sys; json.load(sys.stdin); print(json.dumps({"ok":True,"items":[]}))', **kwargs)
    monkeypatch.setattr(server.asyncio, 'create_subprocess_exec', spawn)
    with TestClient(server.create_app()) as client:
        health = client.get('/health').json()
        assert health['channels'] == ['web', 'github']
        assert health['capacity'] == server.MAX_CONCURRENCY == 4
        assert health['tavily_configured'] is False
        for _ in range(3):
            assert client.post('/query', json={'channel': 'web', 'action': 'search', 'query': 'public'}).status_code == 200
    assert len(seen) == 3
    assert all(set(call['env']) == {'PATH', 'HOME', 'PYTHONUNBUFFERED'} and call['start_new_session'] for call in seen)


@pytest.mark.asyncio
async def test_capacity_and_cancel_kill_exact_children_and_release_slots(monkeypatch):
    original = asyncio.create_subprocess_exec
    children = []
    async def spawn(*args, **kwargs):
        child = await original(sys.executable, '-c', 'import sys,time; sys.stdin.read(); time.sleep(30)', **kwargs)
        children.append(child)
        return child
    monkeypatch.setattr(server.asyncio, 'create_subprocess_exec', spawn)
    app = server.create_app()
    cap = server.MAX_CONCURRENCY
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        body = {'channel': 'web', 'action': 'search', 'query': 'public'}
        requests = [asyncio.create_task(client.post('/query', json=body)) for _ in range(cap)]
        try:
            async with asyncio.timeout(3):
                while len(children) < cap:
                    await asyncio.sleep(.01)
            assert (await client.post('/query', json=body)).status_code == 429
        finally:
            for request in requests:
                request.cancel()
            await asyncio.gather(*requests, return_exceptions=True)
        assert all(child.returncode is not None for child in children)
        # Re-admission works after cancellation; it reaches a new child instead of returning 429.
        task = asyncio.create_task(client.post('/query', json=body))
        try:
            async with asyncio.timeout(3):
                while len(children) < cap + 1:
                    await asyncio.sleep(.01)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        assert all(child.returncode is not None for child in children)


class _FakeUrlResponse:
    def __init__(self, payload: bytes):
        self._buf = io.BytesIO(payload)

    def read(self, size: int = -1) -> bytes:
        return self._buf.read(size)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


def test_tavily_primary_search_projects_bounded_sources_and_uses_bearer_auth(monkeypatch):
    monkeypatch.setenv('TAVILY_API_KEY', json.dumps({'TAVILY_API_KEY': 'tvly-test-secret-value'}))
    captured = {}

    def fake_open(req, timeout=None):
        captured['url'] = req.full_url
        captured['auth'] = req.get_header('Authorization')
        captured['body'] = json.loads(req.data.decode('utf-8'))
        captured['timeout'] = timeout
        return _FakeUrlResponse(json.dumps({
            'results': [
                {
                    'title': 'AWS S3 Docs',
                    'url': 'https://docs.aws.amazon.com/s3/',
                    'content': 'A' * 7000,
                    'published_date': '2026-01-15',
                    'raw_content': 'ignored',
                },
                {'title': 'Internal', 'url': 'http://127.0.0.1/secret', 'content': 'drop me'},
            ],
        }).encode('utf-8'))

    def forbidden_exa(*args, **kwargs):
        raise AssertionError('Exa fallback should not run when Tavily succeeds')

    monkeypatch.setattr(runner._TAVILY_OPENER, 'open', fake_open)
    monkeypatch.setattr(runner, 'run_action', forbidden_exa)
    result = runner.execute({'channel': 'web', 'action': 'search', 'query': 'aws s3 pricing'})
    assert captured['url'] == 'https://api.tavily.com/search'
    assert captured['auth'] == 'Bearer tvly-test-secret-value'
    assert captured['timeout'] == 5.0
    assert captured['body']['query'] == 'aws s3 pricing'
    assert captured['body']['max_results'] == 5
    assert result['ok'] is True
    assert result['backend'] == 'tavily'
    assert len(result['items']) == 1
    assert result['items'][0]['url'] == 'https://docs.aws.amazon.com/s3/'
    assert len(result['items'][0]['text']) == 5000
    assert result['items'][0]['published_at'] == '2026-01-15'
    assert 'raw_content' not in result['items'][0]
    assert 'fallback_from' not in result

    # Redirect handler must block 3xx redirects instead of forwarding Authorization.
    req = runner.urllib.request.Request('https://api.tavily.com/search', headers={'Authorization': 'Bearer secret'})
    with pytest.raises(urllib.error.HTTPError) as exc_info:
        runner._NoRedirectHandler().redirect_request(req, io.BytesIO(b''), 302, 'Found', {}, 'https://evil.test/')
    assert exc_info.value.code == 302


def test_tavily_failure_falls_back_to_exa_without_leaking_key(monkeypatch):
    secret = 'tvly-never-leak-this-key'
    monkeypatch.setenv('TAVILY_API_KEY', secret)

    def rate_limited(req, timeout=None):
        raise urllib.error.HTTPError(
            req.full_url, 429, f'rate limited for {secret}', hdrs=None, fp=io.BytesIO(b'{}'),
        )

    exa_calls = []

    def fake_exa(channel, action, params, **kwargs):
        exa_calls.append((channel.name, action, params, kwargs))
        return {
            'ok': True,
            'backend': 'exa',
            'items': [{'title': 'Exa Hit', 'url': 'https://example.com/a', 'text': 'hello'}],
        }

    monkeypatch.setattr(runner._TAVILY_OPENER, 'open', rate_limited)
    monkeypatch.setattr(runner, 'run_action', fake_exa)
    result = runner.execute({'channel': 'web', 'action': 'search', 'query': 'redis streams'})
    assert result['ok'] is True
    assert result['backend'] == 'exa'
    assert result['fallback_from'] == 'tavily:RATE_LIMITED'
    assert len(result['items']) == 1
    assert len(exa_calls) == 1
    assert secret not in json.dumps(result)

    # URLError wrapping TimeoutError maps to TIMEOUT, and double failure never leaks key.
    def timeout_urlerror(req, timeout=None):
        raise urllib.error.URLError(TimeoutError(f'timed out with {secret}'))

    def exa_down(channel, action, params, **kwargs):
        return {'ok': False, 'backend': 'exa', 'items': [], 'error': {}}

    monkeypatch.setattr(runner._TAVILY_OPENER, 'open', timeout_urlerror)
    monkeypatch.setattr(runner, 'run_action', exa_down)
    failed = runner.execute({'channel': 'web', 'action': 'search', 'query': 'redis streams'})
    assert failed['ok'] is False
    assert failed['error'] == {'code': 'TIMEOUT'}
    assert failed['fallback_from'] == 'tavily:TIMEOUT'
    assert secret not in json.dumps(failed)


def test_tavily_key_env_scoped_strictly_to_web_search(monkeypatch):
    monkeypatch.setenv('TAVILY_API_KEY', json.dumps({'api_key': 'tvly-scoped-key'}))
    original = asyncio.create_subprocess_exec
    seen = []

    async def spawn(*args, **kwargs):
        seen.append(dict(kwargs['env']))
        return await original(
            sys.executable, '-c',
            'import json,sys; json.load(sys.stdin); print(json.dumps({"ok":True,"items":[]}))',
            **kwargs,
        )

    monkeypatch.setattr(server.asyncio, 'create_subprocess_exec', spawn)
    with TestClient(server.create_app()) as client:
        assert client.get('/health').json()['tavily_configured'] is True
        assert client.post('/query', json={'channel': 'web', 'action': 'search', 'query': 'public'}).status_code == 200
        assert client.post('/query', json={'channel': 'web', 'action': 'read', 'query': 'https://example.com/doc'}).status_code == 200
        assert client.post('/query', json={'channel': 'github', 'action': 'search', 'query': 'redis'}).status_code == 200
        assert client.post('/query', json={'channel': 'github', 'action': 'read', 'query': 'redis/redis'}).status_code == 200
    assert len(seen) == 4
    assert seen[0].get('TAVILY_API_KEY') == 'tvly-scoped-key'
    assert set(seen[0]) == {'PATH', 'HOME', 'PYTHONUNBUFFERED', 'TAVILY_API_KEY'}
    for env in seen[1:]:
        assert 'TAVILY_API_KEY' not in env
        assert set(env) == {'PATH', 'HOME', 'PYTHONUNBUFFERED'}


def test_ttl_cache_hits_non_empty_results_and_skips_errors_or_empty(monkeypatch):
    monkeypatch.delenv('TAVILY_API_KEY', raising=False)
    monkeypatch.setattr(server, 'SEARCH_CACHE_TTL', 60.0)
    monkeypatch.setattr(server, 'READ_CACHE_TTL', 120.0)
    monkeypatch.setattr(server, 'CACHE_MAX_ENTRIES', 3)
    clock = [1000.0]
    monkeypatch.setattr(server, '_monotonic', lambda: clock[0])

    original = asyncio.create_subprocess_exec
    spawns = []
    next_payload = [
        {'ok': True, 'backend': 'tavily', 'items': [{'title': 'A', 'url': 'https://example.com/a', 'text': 'body'}]},
        {'ok': False, 'backend': 'exa', 'items': [], 'error': {'code': 'RATE_LIMITED'}},
        {'ok': True, 'backend': 'exa', 'items': []},
        {'ok': True, 'backend': 'jina', 'items': [{'title': 'Doc', 'url': 'https://EXAMPLE.COM/doc', 'text': 'page-upper'}]},
        {'ok': True, 'backend': 'jina', 'items': [{'title': 'Doc', 'url': 'https://example.com/doc', 'text': 'page-lower'}]},
        {'ok': True, 'backend': 'tavily', 'items': [{'title': 'A2', 'url': 'https://example.com/a2', 'text': 'fresh'}]},
    ]

    async def spawn(*args, **kwargs):
        payload = next_payload.pop(0)
        spawns.append(payload)
        script = f'import json,sys; json.load(sys.stdin); print({json.dumps(json.dumps(payload))})'
        return await original(sys.executable, '-c', script, **kwargs)

    monkeypatch.setattr(server.asyncio, 'create_subprocess_exec', spawn)
    with TestClient(server.create_app()) as client:
        # 1st search spawns subprocess; 2nd search with different case/spacing hits cache.
        r1 = client.post('/query', json={'channel': 'web', 'action': 'search', 'query': 'Redis   Streams'})
        r2 = client.post('/query', json={'channel': 'web', 'action': 'search', 'query': 'redis streams'})
        assert r1.status_code == 200 and r2.status_code == 200
        assert r1.json() == r2.json()
        assert len(spawns) == 1

        # Errors and empty results are NOT cached.
        assert client.post('/query', json={'channel': 'web', 'action': 'search', 'query': 'fail query'}).json()['ok'] is False
        assert client.post('/query', json={'channel': 'web', 'action': 'search', 'query': 'fail query'}).json()['items'] == []
        assert len(spawns) == 3

        # Read cache preserves exact URL casing so read_pages exact URL matching never mismatches.
        rd_upper = client.post('/query', json={'channel': 'web', 'action': 'read', 'query': 'https://EXAMPLE.COM/doc'})
        rd_lower_1 = client.post('/query', json={'channel': 'web', 'action': 'read', 'query': 'https://example.com/doc'})
        rd_lower_2 = client.post('/query', json={'channel': 'web', 'action': 'read', 'query': 'https://example.com/doc'})
        assert rd_upper.json()['items'][0]['url'] == 'https://EXAMPLE.COM/doc'
        assert rd_lower_1.json()['items'][0]['url'] == 'https://example.com/doc'
        assert rd_lower_1.json() == rd_lower_2.json()
        assert len(spawns) == 5

        # Advancing clock past search TTL invalidates search entry and re-runs subprocess.
        clock[0] += 61.0
        r3 = client.post('/query', json={'channel': 'web', 'action': 'search', 'query': 'redis streams'})
        assert r3.json()['items'][0]['title'] == 'A2'
        assert len(spawns) == 6


def test_structured_logs_are_content_free_and_record_fallback(monkeypatch):
    secret_key = 'tvly-super-secret-log-test'
    secret_query = 'unique_sensitive_phrase_998877'
    monkeypatch.setenv('TAVILY_API_KEY', secret_key)

    records = []

    class _Capture(logging.Handler):
        def emit(self, record):
            records.append(record.getMessage())

    handler = _Capture()
    server.log.addHandler(handler)
    original = asyncio.create_subprocess_exec
    payload = {
        'ok': True,
        'backend': 'exa',
        'fallback_from': 'tavily:RATE_LIMITED',
        'items': [{'title': 'T', 'url': 'https://example.com/secret-path', 'text': 'snippet'}],
    }

    async def spawn(*args, **kwargs):
        script = f'import json,sys; json.load(sys.stdin); print({json.dumps(json.dumps(payload))})'
        return await original(sys.executable, '-c', script, **kwargs)

    monkeypatch.setattr(server.asyncio, 'create_subprocess_exec', spawn)
    try:
        with TestClient(server.create_app()) as client:
            resp1 = client.post('/query', json={'channel': 'web', 'action': 'search', 'query': secret_query})
            resp2 = client.post('/query', json={'channel': 'web', 'action': 'search', 'query': secret_query})
            assert resp1.status_code == 200 and resp2.status_code == 200
            # Internal fallback_from metadata is stripped from HTTP JSON body.
            assert 'fallback_from' not in resp1.json()
            assert 'fallback_from' not in resp2.json()
    finally:
        server.log.removeHandler(handler)

    assert len(records) == 2
    parsed = [json.loads(line) for line in records]
    assert parsed[0]['type'] == 'reach_query'
    assert parsed[0]['channel'] == 'web'
    assert parsed[0]['action'] == 'search'
    assert parsed[0]['backend'] == 'exa'
    assert parsed[0]['fallback_from'] == 'tavily:RATE_LIMITED'
    assert parsed[0]['ok'] is True
    assert parsed[0]['items'] == 1
    assert parsed[0]['cache_hit'] is False
    assert parsed[1]['cache_hit'] is True
    assert 'fallback_from' not in parsed[1]
    joined = '\n'.join(records)
    assert secret_key not in joined
    assert secret_query not in joined
    assert 'secret-path' not in joined


@pytest.mark.asyncio
async def test_cancelled_request_logs_499_and_kills_child(monkeypatch):
    records = []

    class _Capture(logging.Handler):
        def emit(self, record):
            records.append(record.getMessage())

    handler = _Capture()
    server.log.addHandler(handler)
    original = asyncio.create_subprocess_exec
    children = []

    async def spawn(*args, **kwargs):
        child = await original(sys.executable, '-c', 'import sys,time; sys.stdin.read(); time.sleep(30)', **kwargs)
        children.append(child)
        return child

    monkeypatch.setattr(server.asyncio, 'create_subprocess_exec', spawn)
    app = server.create_app()
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            task = asyncio.create_task(client.post('/query', json={'channel': 'web', 'action': 'search', 'query': 'slow'}))
            async with asyncio.timeout(3):
                while not children:
                    await asyncio.sleep(.01)
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    finally:
        server.log.removeHandler(handler)

    assert len(children) == 1 and children[0].returncode is not None
    parsed = [json.loads(line) for line in records]
    assert len(parsed) == 1
    assert parsed[0]['http_status'] == 499
    assert parsed[0]['error_code'] == 'CANCELLED'
