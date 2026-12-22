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


def test_exa_rate_limit_falls_back_to_ddg_lite_and_decodes_uddg(monkeypatch):
    monkeypatch.delenv('TAVILY_API_KEY', raising=False)

    def exa_rate_limited(channel, action, params, **kwargs):
        return {'ok': False, 'backend': 'exa', 'items': [], 'error': {'code': 'RATE_LIMITED'}}

    ddg_html = (
        '<html><body>'
        '<div class="result">'
        '  <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fstrandsagents.com%2Flatest%2F">Strands Agents Docs</a>'
        '  <a class="result__snippet">Model-driven <b>agent SDK</b> for multi-agent workflows.</a>'
        '</div>'
        '<div class="result">'
        '  <a class="result__a" href="//duckduckgo.com/l/?uddg=http%3A%2F%2F127.0.0.1%2Fadmin">Local Admin</a>'
        '  <a class="result__snippet">Must be dropped by public URL guard.</a>'
        '</div>'
        '<div class="result">'
        '  <a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Sponsored Ad</a>'
        '  <a class="result__snippet">Ignored ad redirect.</a>'
        '</div>'
        '</body></html>'
    ).encode('utf-8')

    class _DdgResp(_FakeUrlResponse):
        status = 200

    monkeypatch.setattr(runner, 'run_action', exa_rate_limited)
    monkeypatch.setattr(runner._PUBLIC_OPENER, 'open', lambda req, timeout=None: _DdgResp(ddg_html))
    result = runner.execute({'channel': 'web', 'action': 'search', 'query': 'AWS Strands Agents SDK'})
    assert result['ok'] is True
    assert result['backend'] == 'ddg-lite'
    assert result['fallback_from'] == 'exa:RATE_LIMITED'
    assert len(result['items']) == 1
    assert result['items'][0]['url'] == 'https://strandsagents.com/latest/'
    assert result['items'][0]['title'] == 'Strands Agents Docs'
    assert 'Model-driven agent SDK' in result['items'][0]['text']


def test_ddg_bot_challenge_falls_back_to_wikipedia_vi_then_en(monkeypatch):
    monkeypatch.delenv('TAVILY_API_KEY', raising=False)
    seen_urls: list[str] = []

    def exa_rate_limited(channel, action, params, **kwargs):
        return {'ok': False, 'backend': 'exa', 'items': [], 'error': {'code': 'RATE_LIMITED'}}

    class _Resp(_FakeUrlResponse):
        def __init__(self, payload: bytes, status: int = 200):
            super().__init__(payload)
            self.status = status

    def fake_open(req, timeout=None):
        seen_urls.append(req.full_url)
        if 'html.duckduckgo.com' in req.full_url:
            return _Resp(b'<html><body>Unfortunately, bots use DuckDuckGo too (anomaly-modal).</body></html>', status=200)
        if 'vi.wikipedia.org' in req.full_url:
            return _Resp(json.dumps({'query': {'search': []}}).encode('utf-8'))
        if 'en.wikipedia.org' in req.full_url:
            return _Resp(json.dumps({
                'query': {
                    'search': [
                        {
                            'title': 'LangChain',
                            'snippet': '<span class="searchmatch">LangGraph</span> is a graph orchestration library.',
                            'timestamp': '2026-06-01T00:00:00Z',
                        }
                    ]
                }
            }).encode('utf-8'))
        raise AssertionError(f'Unexpected URL: {req.full_url}')

    monkeypatch.setattr(runner, 'run_action', exa_rate_limited)
    monkeypatch.setattr(runner._PUBLIC_OPENER, 'open', fake_open)
    result = runner.execute({'channel': 'web', 'action': 'search', 'query': 'So sánh LangGraph mới nhất'})
    assert result['ok'] is True
    assert result['backend'] == 'wikipedia'
    assert result['fallback_from'] == 'exa:RATE_LIMITED,ddg:RATE_LIMITED'
    assert len(result['items']) == 1
    assert result['items'][0]['url'] == 'https://en.wikipedia.org/wiki/LangChain'
    assert 'LangGraph is a graph orchestration library.' in result['items'][0]['text']
    assert any('vi.wikipedia.org' in u for u in seen_urls)
    assert any('en.wikipedia.org' in u for u in seen_urls)


def test_direct_http_read_ssrf_defenses_and_html_extraction(monkeypatch):
    # 1. DNS resolving to private / loopback / link-local / IPv4-mapped IPv6 MUST be blocked before connect
    for bad_ip in ('127.0.0.1', '10.0.0.5', '169.254.169.254', '::1', '::ffff:169.254.169.254'):
        monkeypatch.setattr(
            runner.socket,
            'getaddrinfo',
            lambda host, port, type=0, _ip=bad_ip: [(runner.socket.AF_INET6 if ':' in _ip else runner.socket.AF_INET, 1, 6, '', (_ip, port))],
        )
        monkeypatch.setattr(
            runner,
            '_open_pinned_connection',
            lambda *a, **kw: (_ for _ in ()).throw(AssertionError('connect must not be called for non-public IP')),
        )
        res = runner.direct_http_read('https://rebind.example.com/docs')
        assert res['ok'] is False
        assert res['error'] == {'code': 'PLATFORM_BLOCKED'}

    # 2. Mixed public + private DNS answer MUST fail closed
    monkeypatch.setattr(
        runner.socket,
        'getaddrinfo',
        lambda host, port, type=0: [
            (runner.socket.AF_INET, 1, 6, '', ('93.184.216.34', port)),
            (runner.socket.AF_INET, 1, 6, '', ('169.254.169.254', port)),
        ],
    )
    mixed_res = runner.direct_http_read('https://dual.example.com/docs')
    assert mixed_res['ok'] is False
    assert mixed_res['error'] == {'code': 'PLATFORM_BLOCKED'}

    # 3. Redirect to loopback/internal URL MUST be blocked on hop 2
    monkeypatch.setattr(
        runner.socket,
        'getaddrinfo',
        lambda host, port, type=0: [(runner.socket.AF_INET, 1, 6, '', ('93.184.216.34', port))],
    )

    class _FakeResp:
        def __init__(self, status: int, headers: dict[str, str], body: bytes):
            self.status = status
            self._headers = {k.lower(): v for k, v in headers.items()}
            self._buf = io.BytesIO(body)

        def getheader(self, name: str, default=None):
            return self._headers.get(name.lower(), default)

        def read(self, size: int = -1) -> bytes:
            return self._buf.read(size)

    class _FakeConn:
        def __init__(self, resp: _FakeResp):
            self._resp = resp

        def request(self, method, path, headers=None):
            self.req = (method, path, headers)

        def getresponse(self):
            return self._resp

        def close(self):
            pass

    monkeypatch.setattr(
        runner,
        '_open_pinned_connection',
        lambda *a, **kw: _FakeConn(_FakeResp(302, {'Location': 'http://169.254.169.254/latest/meta-data/'}, b'')),
    )
    redir_res = runner.direct_http_read('https://example.com/start')
    assert redir_res['ok'] is False
    assert redir_res['error'] == {'code': 'PLATFORM_BLOCKED'}

    # 4. Binary Content-Type MUST be rejected
    monkeypatch.setattr(
        runner,
        '_open_pinned_connection',
        lambda *a, **kw: _FakeConn(_FakeResp(200, {'Content-Type': 'image/png'}, b'\x89PNG\r\n')),
    )
    bin_res = runner.direct_http_read('https://example.com/logo.png')
    assert bin_res['ok'] is False
    assert bin_res['error'] == {'code': 'PLATFORM_BLOCKED'}

    # 5. Clean HTML response extracts title, headings, list items, strips script/nav, and feeds web/read fallback
    html_page = (
        '<html><head><title>Strands Release Notes</title><script>alert("xss")</script></head>'
        '<body><nav>Home | Pricing</nav><main>'
        '<h1>Strands Agents 1.x</h1>'
        '<p>Model-driven SDK with native graph orchestration, swarm handoffs, and MCP tool integration.</p>'
        '<ul><li>Deterministic multi-agent Graph builder</li><li>Native OpenTelemetry tracing</li></ul>'
        '</main><footer>Copyright</footer></body></html>'
    ).encode('utf-8')
    pinned_calls = []

    def _fake_good_conn(scheme, host, port, *, pinned_ip, pinned_family=None, timeout=8.0):
        pinned_calls.append((scheme, host, port, pinned_ip))
        return _FakeConn(_FakeResp(200, {'Content-Type': 'text/html; charset=utf-8'}, html_page))

    monkeypatch.setattr(runner, '_open_pinned_connection', _fake_good_conn)
    monkeypatch.setattr(
        runner,
        'run_action',
        lambda channel, action, params, **kw: {'ok': False, 'backend': 'jina', 'items': [], 'error': {'code': 'RATE_LIMITED'}},
    )
    read_res = runner.execute({'channel': 'web', 'action': 'read', 'query': 'https://example.com/releases'})
    assert read_res['ok'] is True
    assert read_res['backend'] == 'direct-http'
    assert read_res['fallback_from'] == 'jina:RATE_LIMITED'
    assert pinned_calls == [('https', 'example.com', 443, '93.184.216.34')]
    item = read_res['items'][0]
    assert item['title'] == 'Strands Release Notes'
    assert '# Strands Agents 1.x' in item['text']
    assert '- Deterministic multi-agent Graph builder' in item['text']
    assert 'alert("xss")' not in item['text']
    assert 'Home | Pricing' not in item['text']


def test_ssrf_ipv6_site_local_scoped_nat64_6to4_teredo_blocked_everywhere(monkeypatch):
    for bad_ip in (
        '100.64.0.1',
        '224.0.0.1',
        'fec0::1',
        '2606:2800:220:1:248:1893:25c8:1946%eth0',
        '64:ff9b::169.254.169.254',
        '64:ff9b:1::10.0.0.1',
        '2002:a9fe:a9fe::1',
        '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    ):
        assert runner._is_strictly_public_ip(bad_ip) is False, bad_ip
    assert runner._is_strictly_public_ip('93.184.216.34') is True
    assert runner._is_strictly_public_ip('2606:2800:220:1:248:1893:25c8:1946') is True

    # Server-level pre-validation rejects non-public literal IPv6/multicast URLs before spawning subprocess.
    monkeypatch.setattr(server.asyncio, 'create_subprocess_exec', lambda *a, **kw: (_ for _ in ()).throw(AssertionError('no subprocess')))
    with TestClient(server.create_app()) as client:
        for bad_url in ('http://[fec0::1]/', 'http://[64:ff9b::169.254.169.254]/', 'http://224.0.0.1/'):
            assert client.post('/query', json={'channel': 'web', 'action': 'read', 'query': bad_url}).status_code == 422


def test_direct_http_read_unicode_idn_ipv6_host_ports_redirects_and_compression(monkeypatch):
    import zlib

    class _FakeResp:
        def __init__(self, status: int, headers: dict[str, str], body: bytes):
            self.status = status
            self._headers = {k.lower(): v for k, v in headers.items()}
            self._buf = io.BytesIO(body)

        def getheader(self, name: str, default=None):
            return self._headers.get(name.lower(), default)

        def read(self, size: int = -1) -> bytes:
            return self._buf.read(size)

    requests_seen: list[tuple[str, str, dict[str, str]]] = []

    class _FakeConn:
        def __init__(self, resp: _FakeResp):
            self._resp = resp

        def request(self, method, path, headers=None):
            requests_seen.append((method, path, dict(headers or {})))

        def getresponse(self):
            return self._resp

        def close(self):
            pass

    monkeypatch.setattr(
        runner.socket,
        'getaddrinfo',
        lambda host, port, type=0: [(runner.socket.AF_INET, 1, 6, '', ('93.184.216.34', port))],
    )

    # 1. Unicode Vietnamese path + IDN hostname + ;params + quoted charset + x-gzip multi-member body
    body_text = ('<html><head><title>Hà Nội Docs</title></head><body><form id="aspnetForm">'
                 '<h1>Nội dung chính</h1><p>' + ('Thông tin chi tiết về kiến trúc hệ thống phân tán. ' * 4) +
                 '</p></form></body></html>').encode('utf-8')
    gz_part1 = zlib.compress(body_text[:100])  # used below for deflate
    del gz_part1
    c1 = zlib.compressobj(wbits=16 + zlib.MAX_WBITS)
    m1 = c1.compress(body_text[:120]) + c1.flush()
    c2 = zlib.compressobj(wbits=16 + zlib.MAX_WBITS)
    m2 = c2.compress(body_text[120:]) + c2.flush()

    monkeypatch.setattr(
        runner,
        '_open_pinned_connection',
        lambda *a, **kw: _FakeConn(_FakeResp(200, {'Content-Type': 'text/html; charset="utf-8"', 'Content-Encoding': 'x-gzip'}, m1 + m2)),
    )
    res_uni = runner.direct_http_read('https://münchen.de/wiki/Hà_Nội;v=2?lang=vi')
    assert res_uni['ok'] is True
    assert requests_seen[-1][2]['Host'] == 'xn--mnchen-3ya.de'
    assert '%C3%A0' in requests_seen[-1][1] and ';v=2?lang=vi' in requests_seen[-1][1]
    assert 'Nội dung chính' in res_uni['items'][0]['text']

    # 2. Raw deflate + IPv6 bracketed Host header with non-default allowed port 8443
    raw_def = zlib.compressobj(wbits=-zlib.MAX_WBITS)
    raw_def_bytes = raw_def.compress(('Plain markdown report ' * 10).encode('utf-8')) + raw_def.flush()
    monkeypatch.setattr(
        runner.socket,
        'getaddrinfo',
        lambda host, port, type=0: [(runner.socket.AF_INET6, 1, 6, '', ('2606:2800:220:1:248:1893:25c8:1946', port, 0, 0))],
    )
    monkeypatch.setattr(
        runner,
        '_open_pinned_connection',
        lambda *a, **kw: _FakeConn(_FakeResp(200, {'Content-Type': 'text/plain', 'Content-Encoding': 'deflate'}, raw_def_bytes)),
    )
    res_v6 = runner.direct_http_read('https://[2606:2800:220:1:248:1893:25c8:1946]:8443/report.txt')
    assert res_v6['ok'] is True
    assert requests_seen[-1][2]['Host'] == '[2606:2800:220:1:248:1893:25c8:1946]:8443'

    # 3. Non-web ports (:0, :6379), unsupported Content-Encoding (br), missing Content-Type, 304/204 -> rejected
    assert runner.direct_http_read('http://example.com:0/')['error'] == {'code': 'PLATFORM_BLOCKED'}
    assert runner.direct_http_read('http://example.com:6379/')['error'] == {'code': 'PLATFORM_BLOCKED'}

    monkeypatch.setattr(
        runner.socket,
        'getaddrinfo',
        lambda host, port, type=0: [(runner.socket.AF_INET, 1, 6, '', ('93.184.216.34', port))],
    )
    monkeypatch.setattr(
        runner,
        '_open_pinned_connection',
        lambda *a, **kw: _FakeConn(_FakeResp(200, {'Content-Type': 'text/html', 'Content-Encoding': 'br'}, b'compressed')),
    )
    assert runner.direct_http_read('https://example.com/br')['error'] == {'code': 'UPSTREAM_BROKEN'}

    monkeypatch.setattr(
        runner,
        '_open_pinned_connection',
        lambda *a, **kw: _FakeConn(_FakeResp(200, {}, b'missing content type body ' * 10)),
    )
    assert runner.direct_http_read('https://example.com/no-ct')['error'] == {'code': 'PLATFORM_BLOCKED'}

    monkeypatch.setattr(
        runner,
        '_open_pinned_connection',
        lambda *a, **kw: _FakeConn(_FakeResp(304, {'Content-Type': 'text/html'}, b'')),
    )
    assert runner.direct_http_read('https://example.com/not-modified')['error'] == {'code': 'UPSTREAM_BROKEN'}

    # 4. Canonical same-site redirect preserves requested URL (voice read_pages match), HTTPS->HTTP downgrade blocked
    hop_resps = [
        _FakeResp(301, {'Location': 'https://www.example.com/docs/'}, b''),
        _FakeResp(200, {'Content-Type': 'text/plain'}, ('Canonical documentation content. ' * 6).encode('utf-8')),
    ]
    monkeypatch.setattr(runner, '_open_pinned_connection', lambda *a, **kw: _FakeConn(hop_resps.pop(0)))
    res_canon = runner.direct_http_read('http://example.com/docs')
    assert res_canon['ok'] is True
    assert res_canon['items'][0]['url'] == 'http://example.com/docs'

    monkeypatch.setattr(
        runner,
        '_open_pinned_connection',
        lambda *a, **kw: _FakeConn(_FakeResp(302, {'Location': 'http://example.com/plain'}, b'')),
    )
    assert runner.direct_http_read('https://example.com/secure')['error'] == {'code': 'PLATFORM_BLOCKED'}

    # 5. RSS/Atom XML preserves article titles in text; unclosed <title> stops at <body>
    rss_xml = (b'<?xml version="1.0"?><rss><channel><title>Feed</title>'
               b'<item><title>Strands 1.2 Released</title><description>' + (b'Release details ' * 10) + b'</description></item></channel></rss>')
    monkeypatch.setattr(
        runner,
        '_open_pinned_connection',
        lambda *a, **kw: _FakeConn(_FakeResp(200, {'Content-Type': 'application/rss+xml'}, rss_xml)),
    )
    res_rss = runner.direct_http_read('https://example.com/feed.xml')
    assert res_rss['ok'] is True and 'Strands 1.2 Released' in res_rss['items'][0]['text']

    unclosed_title_html = (b'<html><head><title>Broken Title</head><body><svg><title>Icon</title></svg>'
                           b'<p>' + (b'Actual article paragraph content here. ' * 5) + b'</p></body></html>')
    monkeypatch.setattr(
        runner,
        '_open_pinned_connection',
        lambda *a, **kw: _FakeConn(_FakeResp(200, {'Content-Type': 'text/html'}, unclosed_title_html)),
    )
    res_unclosed = runner.direct_http_read('https://example.com/unclosed')
    assert res_unclosed['ok'] is True
    assert res_unclosed['items'][0]['title'] == 'Broken Title'
    assert 'Actual article paragraph content' in res_unclosed['items'][0]['text']


def test_ddg_parser_ad_isolation_void_tags_malformed_href_and_long_fallback_log(monkeypatch):
    # Ad immediately following organic result must NOT overwrite organic snippet; <br> void tags must not drop result #2;
    # malformed IPv6 href must not raise ValueError.
    ddg_html = (
        '<html><body>'
        '<div class="result">'
        '  <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2F1">Organic One</a>'
        '  <a class="result__snippet">Line 1<br><br>Line 2<img src="x"></a>'
        '</div>'
        '<div class="result">'
        '  <a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad Title</a>'
        '  <a class="result__snippet">SPONSORED AD COPY MUST NOT OVERWRITE</a>'
        '</div>'
        '<div class="result">'
        '  <a class="result__a" href="http://[broken">Malformed Link</a>'
        '  <a class="result__snippet">Malformed snippet</a>'
        '</div>'
        '<div class="result">'
        '  <a class="result__a" href="https://notduckduckgo.com/page2">Organic Two</a>'
        '  <a class="result__snippet">Second organic snippet survives void tags.</a>'
        '</div>'
        '</body></html>'
    )
    parser = runner._DdgHtmlParser()
    parser.feed(ddg_html)
    parser.close()
    assert len(parser.results) == 2
    assert parser.results[0]['title'] == 'Organic One'
    assert 'Line 1 Line 2' in parser.results[0]['text']
    assert 'SPONSORED AD COPY' not in parser.results[0]['text']
    assert parser.results[1]['url'] == 'https://notduckduckgo.com/page2'
    assert 'Second organic snippet' in parser.results[1]['text']

    # web/read ok=True items=[] triggers direct-http fallback; TAVILY_API_KEY is popped before run_action.
    monkeypatch.setenv('TAVILY_API_KEY', 'tvly-pop-me')
    env_in_run_action = []

    def fake_read_empty(channel, action, params, **kw):
        env_in_run_action.append(runner.os.environ.get('TAVILY_API_KEY'))
        return {'ok': True, 'backend': 'jina', 'items': []}

    monkeypatch.setattr(runner, 'run_action', fake_read_empty)
    monkeypatch.setattr(
        runner,
        'direct_http_read',
        lambda url, timeout=8.0: {
            'ok': True,
            'backend': 'direct-http',
            'items': [{'title': 'Doc', 'url': url, 'text': 'Fallback direct text'}],
            'error': None,
        },
    )
    res_empty_fb = runner.execute({'channel': 'web', 'action': 'read', 'query': 'https://example.com/empty'})
    assert res_empty_fb['ok'] is True
    assert res_empty_fb['backend'] == 'direct-http'
    assert res_empty_fb['fallback_from'] == 'jina:EMPTY'
    assert env_in_run_action == [None]

    # server.py logs fallback_from > 48 chars up to 128 chars without truncation.
    long_fb = 'tavily:RATE_LIMITED,exa:RATE_LIMITED,ddg:RATE_LIMITED'
    records: list[str] = []

    class _Cap(logging.Handler):
        def emit(self, record):
            records.append(record.getMessage())

    h = _Cap()
    server.log.addHandler(h)
    try:
        server._log_query(
            channel='web', action='search', http_status=200, elapsed_ms=10,
            backend='wikipedia', ok=True, items=2, fallback_from=long_fb,
        )
    finally:
        server.log.removeHandler(h)
    assert json.loads(records[0])['fallback_from'] == long_fb
