"""Public read-only Agent Reach boundary, executed in a disposable subprocess."""
import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request

from agent_reach.channels.github import GitHubChannel
from agent_reach.channels.web import WebChannel
from agent_reach.runtime.dispatch import run_action
from agent_reach.utils.url import normalize_public_http_url

REVISION = 'c70ae6da5d39bc90e09ad2ae0575ccc89f31e284'
_TAVILY_SEARCH_URL = 'https://api.tavily.com/search'
_TAVILY_MAX_BYTES = 512_000
_TAVILY_TIMEOUT = 5.0


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Block 3xx redirects so Authorization headers can never be forwarded off-origin."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, 'redirect blocked', headers, fp)


_TAVILY_OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}),
    _NoRedirectHandler(),
)


def extract_tavily_key(raw: str | None) -> str:
    """Accept plaintext keys or AWS Secrets Manager single-key JSON objects."""
    value = (raw or '').strip()
    if not value:
        return ''
    if value.startswith('{'):
        try:
            parsed = json.loads(value)
        except ValueError:
            return value
        if isinstance(parsed, dict):
            for field in ('TAVILY_API_KEY', 'tavily_api_key', 'api_key'):
                candidate = parsed.get(field)
                if isinstance(candidate, str) and candidate.strip():
                    return candidate.strip()
            strings = [v.strip() for v in parsed.values() if isinstance(v, str) and v.strip()]
            if len(strings) == 1:
                return strings[0]
            return ''
    return value


def _project_items(raw_items):
    items = []
    for item in (raw_items or [])[:5]:
        if not isinstance(item, dict):
            continue
        try:
            url = normalize_public_http_url(item.get('url', ''))
        except ValueError:
            continue
        raw_text = item.get('text')
        text = raw_text if isinstance(raw_text, str) and raw_text.strip() else item.get('content')
        if not isinstance(text, str) or not text.strip():
            continue
        items.append({
            'title': str(item.get('title') or url)[:300],
            'url': url,
            'text': text.strip()[:5000],
            'author': str(item.get('author') or '')[:200],
            'published_at': str(item.get('published_at') or item.get('published_date') or '')[:100],
        })
    return items


def tavily_search(query: str, *, limit: int = 5, timeout: float = _TAVILY_TIMEOUT, api_key: str) -> dict:
    """Query Tavily REST Search API using stdlib urllib; never leaks the API key."""
    payload = json.dumps({
        'query': query,
        'max_results': limit,
        'search_depth': 'basic',
        'include_answer': False,
        'include_raw_content': False,
    }, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(
        _TAVILY_SEARCH_URL,
        data=payload,
        method='POST',
        headers={
            'Authorization': f'Bearer {api_key}',
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': 'TINA-Agent-Reach/0.1',
        },
    )
    try:
        with _TAVILY_OPENER.open(req, timeout=timeout) as resp:
            raw = resp.read(_TAVILY_MAX_BYTES + 1)
            if len(raw) > _TAVILY_MAX_BYTES:
                return {'ok': False, 'backend': 'tavily', 'items': [], 'error': {'code': 'UPSTREAM_BROKEN'}}
            data = json.loads(raw.decode('utf-8', errors='replace'))
    except urllib.error.HTTPError as exc:
        code = (
            'RATE_LIMITED' if exc.code == 429 else
            'NEED_SETUP' if exc.code in (401, 403) else
            'BAD_INPUT' if exc.code in (400, 422) else
            'TIMEOUT' if exc.code in (408, 504) else
            'UPSTREAM_BROKEN'
        )
        return {'ok': False, 'backend': 'tavily', 'items': [], 'error': {'code': code}}
    except (TimeoutError, socket.timeout):
        return {'ok': False, 'backend': 'tavily', 'items': [], 'error': {'code': 'TIMEOUT'}}
    except urllib.error.URLError as exc:
        code = 'TIMEOUT' if isinstance(exc.reason, (TimeoutError, socket.timeout)) else 'UPSTREAM_BROKEN'
        return {'ok': False, 'backend': 'tavily', 'items': [], 'error': {'code': code}}
    except (ValueError, OSError):
        return {'ok': False, 'backend': 'tavily', 'items': [], 'error': {'code': 'UPSTREAM_BROKEN'}}
    if not isinstance(data, dict) or not isinstance(data.get('results'), list):
        return {'ok': False, 'backend': 'tavily', 'items': [], 'error': {'code': 'UPSTREAM_BROKEN'}}
    items = _project_items(data['results'])
    if not items:
        return {'ok': False, 'backend': 'tavily', 'items': [], 'error': {'code': 'NOT_FOUND'}}
    return {'ok': True, 'backend': 'tavily', 'items': items, 'error': None}


def execute(body):
    started = time.monotonic()
    tavily_error = None
    if body['channel'] == 'web' and body['action'] == 'search':
        tavily_key = extract_tavily_key(os.environ.get('TAVILY_API_KEY'))
        if tavily_key:
            tavily = tavily_search(body['query'], limit=5, timeout=_TAVILY_TIMEOUT, api_key=tavily_key)
            if tavily.get('ok') and tavily.get('items'):
                return {
                    'ok': True,
                    'channel': 'web',
                    'action': 'search',
                    'backend': 'tavily',
                    'items': tavily['items'],
                    'error': None,
                }
            tavily_error = (tavily.get('error') or {}).get('code') or 'UPSTREAM_BROKEN'
    channel = GitHubChannel() if body['channel'] == 'github' else WebChannel()
    params = {'query': body['query'], 'limit': 5} if body['action'] == 'search' else {'target': body['query']}
    # The GitHub public API runs without gh, account cookies, browser sessions or provider keys.
    backend = 'github-api' if body['channel'] == 'github' else None
    remaining = max(4.0, 20.0 - (time.monotonic() - started)) if tavily_error else 20
    result = run_action(channel, body['action'], params, timeout=remaining, only_backend=backend)
    items = _project_items(result.get('items', []))
    error = result.get('error') or {}
    ok = result.get('ok') is True
    error_code = None if ok else (error.get('code') or tavily_error or 'UPSTREAM_BROKEN')
    envelope = {
        'ok': ok,
        'channel': body['channel'],
        'action': body['action'],
        'backend': result.get('backend'),
        'items': items,
        'error': None if ok else {'code': error_code},
    }
    if tavily_error:
        envelope['fallback_from'] = f'tavily:{tavily_error}'
    return envelope


if __name__ == '__main__':
    print(json.dumps(execute(json.load(sys.stdin)), ensure_ascii=False))
