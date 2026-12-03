import json
import threading
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import fakeredis
import pytest
from worker.workspace_stream import _valkey_url, handler_for, topics


def test_valkey_url_fails_closed_to_tls_on_aws(monkeypatch):
    monkeypatch.delenv('TINA_WORKSPACE_STREAM_INSECURE_LOCAL', raising=False)
    monkeypatch.delenv('AWS_ENDPOINT_URL', raising=False)
    assert _valkey_url('valkey.internal.amazonaws.com', 's/e+c').startswith(
        'rediss://:s%2Fe%2Bc@valkey.internal.amazonaws.com:6379/0?'
    )
    assert 'ssl_cert_reqs=required' in _valkey_url('redis', 'pw')

    # Even if flag is accidentally set on AWS (no local AWS_ENDPOINT_URL or remote host), fail closed to TLS.
    monkeypatch.setenv('TINA_WORKSPACE_STREAM_INSECURE_LOCAL', '1')
    assert _valkey_url('redis', 'pw').startswith('rediss://')
    monkeypatch.setenv('AWS_ENDPOINT_URL', 'https://floci:4566')
    assert _valkey_url('redis', 'pw').startswith('rediss://')
    monkeypatch.setenv('AWS_ENDPOINT_URL', 'http://floci:4566')
    assert _valkey_url('valkey.serverless.use1.cache.amazonaws.com', 'pw').startswith('rediss://')

    # Only local host + http:// local emulator endpoint + explicit flag unlocks plaintext redis://.
    assert _valkey_url('redis', 'pw') == 'redis://redis:6379/0'


def test_sidecar_only_serves_its_two_topics():
    client = fakeredis.FakeRedis(decode_responses=True)
    inbox, outbox = topics('2', 'agent-2-chat-main')
    with pytest.raises(ValueError):
        topics('5', 'agent-2-chat-main')
    with ThreadingHTTPServer(('127.0.0.1', 0), handler_for(client, inbox, outbox)) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        def post(path, data):
            request = Request(f'http://127.0.0.1:{server.server_port}/{path}', data=json.dumps(data).encode())
            with urlopen(request, timeout=3) as result:
                return json.load(result)
        try:
            client.xadd(inbox, {'turn':'owned'})
            assert post('tail', {})[0][1] == {'turn':'owned'}
            assert post('read', {'after':'0-0', 'ms':1})[0][0] == inbox
            post('event', {'event':'{"type":"turn-complete"}'})
            assert client.xlen(outbox) == 1
            with pytest.raises(HTTPError) as exc:
                post('read', {'after':'0-0','ms':1,'key':'unit:agent-5-chat-main:in'})
            assert exc.value.code == 400
        finally:
            server.shutdown()
            thread.join()
