"""Public read-only Agent Reach boundary, executed in a disposable subprocess."""
from html.parser import HTMLParser
import html
import http.client
import ipaddress
import json
import os
import re
import socket
import ssl
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import zlib

from agent_reach.channels.github import GitHubChannel
from agent_reach.channels.web import WebChannel
from agent_reach.runtime.dispatch import run_action
from agent_reach.utils.url import normalize_public_http_url

REVISION = 'c70ae6da5d39bc90e09ad2ae0575ccc89f31e284'
_TAVILY_SEARCH_URL = 'https://api.tavily.com/search'
_DDG_HTML_URL = 'https://html.duckduckgo.com/html/'
_TAVILY_MAX_BYTES = 512_000
_HTTP_MAX_BYTES = 512_000
_SUBPROCESS_BUDGET_SEC = 19.0
_TAVILY_TIMEOUT = 5.0
_EXA_SEARCH_TIMEOUT = 7.0
_WEB_READ_PRIMARY_TIMEOUT = 7.0
_DDG_TIMEOUT = 5.5
_WIKI_TIMEOUT = 4.5
_DIRECT_READ_TIMEOUT = 8.0
_DIRECT_READ_MAX_REDIRECTS = 3
_PUBLIC_UA = 'TINA-Agent-Reach/0.2 (+https://github.com/tina-ai; public-retrieval)'

_FALLBACK_ERROR_CODES = frozenset({
    'RATE_LIMITED',
    'UPSTREAM_BROKEN',
    'TIMEOUT',
    'PLATFORM_BLOCKED',
    'NOT_FOUND',
})

_ALLOWED_READ_CONTENT_TYPES = frozenset({
    'text/html',
    'application/xhtml+xml',
    'text/plain',
    'text/markdown',
    'text/x-markdown',
    'application/json',
    'application/xml',
    'text/xml',
    'application/rss+xml',
    'application/atom+xml',
})

_PLAIN_TEXT_CONTENT_TYPES = frozenset({
    'text/plain',
    'text/markdown',
    'text/x-markdown',
    'application/json',
    'application/xml',
    'text/xml',
    'application/rss+xml',
    'application/atom+xml',
})

_ALLOWED_WEB_PORTS = frozenset({80, 443, 8080, 8443})
_NAT64_WELL_KNOWN = ipaddress.IPv6Network('64:ff9b::/96')
_NAT64_LOCAL = ipaddress.IPv6Network('64:ff9b:1::/48')
_HTML_VOID_TAGS = frozenset({
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr',
})

_VI_DIACRITICS_RE = re.compile(
    r'[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]',
    re.IGNORECASE,
)
_HTML_TAG_RE = re.compile(r'<[^>]+>')
_WS_RE = re.compile(r'[ \t\r\f\v]+')
_BLANK_LINES_RE = re.compile(r'\n{3,}')
_CHARSET_RE = re.compile(r'charset=["\']?([A-Za-z0-9._-]+)', re.IGNORECASE)
_BOT_CHALLENGE_MARKERS = (
    'anomaly-modal',
    'bots use duckduckgo',
    'cc=botnet',
    'cf-browser-verification',
    'cf-turnstile',
    'g-recaptcha',
    'h-captcha',
    'verify you are human',
    'enable javascript and cookies to continue',
    'just a moment...',
)


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Block 3xx redirects so Authorization headers can never be forwarded off-origin."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, 'redirect blocked', headers, fp)


_TAVILY_OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}),
    _NoRedirectHandler(),
)
_PUBLIC_OPENER = urllib.request.build_opener(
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
    for item in (raw_items or []):
        if len(items) >= 5:
            break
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


def _has_bot_challenge(raw_html: str) -> bool:
    lowered = raw_html[:16_000].lower()
    return any(marker in lowered for marker in _BOT_CHALLENGE_MARKERS)


def _decode_ddg_href(href: str) -> str:
    raw = (href or '').strip()
    if not raw:
        return ''
    if raw.startswith('//'):
        raw = 'https:' + raw
    elif raw.startswith('/'):
        raw = 'https://duckduckgo.com' + raw
    try:
        parsed = urllib.parse.urlsplit(raw)
    except ValueError:
        return ''
    host = (parsed.hostname or '').lower()
    if host == 'duckduckgo.com' or host.endswith('.duckduckgo.com'):
        if parsed.path.startswith('/y.js'):
            return ''
        if parsed.path.startswith('/l/'):
            uddg = urllib.parse.parse_qs(parsed.query).get('uddg')
            if uddg and uddg[0]:
                return uddg[0]
        return ''
    return raw


class _DdgHtmlParser(HTMLParser):
    """Extract search results from DuckDuckGo's static HTML endpoint without regex fragility."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.results: list[dict[str, str]] = []
        self._capture: str | None = None
        self._capture_tag: str | None = None
        self._depth = 0
        self._buf: list[str] = []
        self._skip_current = False

    def _finish_capture(self) -> None:
        if self._capture is None:
            return
        text = _WS_RE.sub(' ', ''.join(self._buf)).strip()
        if self.results and text and not self.results[-1][self._capture]:
            self.results[-1][self._capture] = text
        self._capture = None
        self._capture_tag = None
        self._depth = 0
        self._buf = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = dict(attrs)
        classes = set((attr_map.get('class') or '').split())
        if t == 'a' and 'result__a' in classes:
            self._finish_capture()
            url = _decode_ddg_href(attr_map.get('href') or '')
            if not url:
                self._skip_current = True
                return
            self._skip_current = False
            self.results.append({'title': '', 'url': url, 'text': ''})
            self._capture = 'title'
            self._capture_tag = t
            self._depth = 1
            self._buf = []
            return
        if t in ('a', 'div', 'span') and 'result__snippet' in classes:
            self._finish_capture()
            if self._skip_current or not self.results or self.results[-1]['text']:
                return
            self._capture = 'text'
            self._capture_tag = t
            self._depth = 1
            self._buf = []
            return
        if self._capture is not None:
            if t in _HTML_VOID_TAGS:
                if t in ('br', 'hr'):
                    self._buf.append(' ')
                return
            self._depth += 1

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        del attrs
        if self._capture is not None and tag.lower() in ('br', 'hr'):
            self._buf.append(' ')

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if self._capture is None or t in _HTML_VOID_TAGS:
            return
        self._depth -= 1
        if self._depth <= 0 or (t == self._capture_tag and self._depth <= 0):
            self._finish_capture()

    def handle_data(self, data: str) -> None:
        if self._capture is not None:
            self._buf.append(data)

    def close(self) -> None:
        self._finish_capture()
        super().close()


class _HtmlTextExtractor(HTMLParser):
    """Convert public HTML documents into bounded readable text with headings and list markers."""

    # Keep HTML5 RCDATA semantics for <title> (so <!-- or <tag attr=" inside <title> stay literal
    # text), while allowing an unclosed <title> to break out cleanly at </head>, </svg>, or <body>.
    _TITLE_CLOSE_RE = re.compile(
        r'</(?:title|head|svg)(?=[\t\n\r\f />])|<body(?=[\t\n\r\f />])',
        re.IGNORECASE | re.ASCII,
    )

    _SKIP_TAGS = frozenset({
        'script', 'style', 'noscript', 'svg', 'template', 'iframe',
        'nav', 'footer', 'aside', 'button', 'canvas',
        'input', 'select', 'option', 'textarea',
    })
    _HEADING_PREFIX = {
        'h1': '\n# ',
        'h2': '\n## ',
        'h3': '\n### ',
        'h4': '\n#### ',
        'h5': '\n##### ',
        'h6': '\n###### ',
    }
    _BLOCK_TAGS = frozenset({
        'p', 'div', 'section', 'article', 'main', 'header',
        'pre', 'blockquote', 'tr', 'ul', 'ol', 'dl', 'dt', 'dd',
    })

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._skip_depth = 0
        self._in_title = False
        self._title_done = False
        self._in_cell = 0
        self._title_parts: list[str] = []
        self._parts: list[str] = []

    def set_cdata_mode(self, elem: str, *args, **kwargs) -> None:
        super().set_cdata_mode(elem, *args, **kwargs)
        if elem.lower() == 'title':
            self.interesting = self._TITLE_CLOSE_RE

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        del attrs
        t = tag.lower()
        if t == 'body' and (self._in_title or self.cdata_elem == 'title'):
            self._in_title = False
            self._title_done = True
            self.clear_cdata_mode()
        if t == 'title' and self._skip_depth == 0 and not self._title_done:
            self._in_title = True
            return
        if self._in_title:
            return
        if t in self._SKIP_TAGS:
            if t not in _HTML_VOID_TAGS:
                self._skip_depth += 1
            return
        if self._skip_depth > 0:
            return
        if t in self._HEADING_PREFIX:
            self._parts.append(self._HEADING_PREFIX[t])
        elif t == 'li':
            self._parts.append('\n- ')
        elif t in ('br', 'hr'):
            self._parts.append(' ' if self._in_cell > 0 else '\n')
        elif t in ('td', 'th'):
            self._in_cell += 1
            self._parts.append(' | ')
        elif t in self._BLOCK_TAGS:
            self._parts.append(' ' if self._in_cell > 0 else '\n')

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ('title', 'head') and self._in_title:
            self._in_title = False
            self._title_done = True
            return
        if t in self._SKIP_TAGS and t not in _HTML_VOID_TAGS and self._skip_depth > 0:
            self._skip_depth -= 1
            return
        if self._skip_depth > 0 or self._in_title:
            return
        if t in ('td', 'th'):
            if self._in_cell > 0:
                self._in_cell -= 1
            return
        if t in self._HEADING_PREFIX or t in self._BLOCK_TAGS or t == 'li':
            self._parts.append(' ' if self._in_cell > 0 else '\n')

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self._title_parts.append(data)
            return
        if self._skip_depth > 0:
            return
        self._parts.append(data)

    @property
    def title(self) -> str:
        return _WS_RE.sub(' ', ''.join(self._title_parts)).strip()[:300]

    @property
    def text(self) -> str:
        cleaned_lines: list[str] = []
        for raw_line in ''.join(self._parts).splitlines():
            line = _WS_RE.sub(' ', raw_line).strip()
            if line.startswith('|') and '|' in line[1:]:
                line = line.strip('| ').strip()
            cleaned_lines.append(line)
        joined = '\n'.join(cleaned_lines)
        return _BLANK_LINES_RE.sub('\n\n', joined).strip()


def _is_strictly_public_ip(ip_str: str) -> bool:
    if not isinstance(ip_str, str) or not ip_str or '%' in ip_str:
        return False
    try:
        addr = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address):
        if getattr(addr, 'scope_id', None) is not None:
            return False
        if addr.ipv4_mapped is not None:
            addr = addr.ipv4_mapped
        elif (
            addr.is_site_local
            or addr.sixtofour is not None
            or addr.teredo is not None
            or addr in _NAT64_WELL_KNOWN
            or addr in _NAT64_LOCAL
        ):
            return False
    return (
        addr.is_global
        and not addr.is_private
        and not addr.is_loopback
        and not addr.is_link_local
        and not addr.is_multicast
        and not addr.is_reserved
        and not addr.is_unspecified
    )


def _getaddrinfo_with_timeout(hostname: str, port: int, *, timeout: float):
    """Run blocking socket.getaddrinfo on a daemon thread with a hard wall-clock timeout."""
    box: dict[str, object] = {}

    def _worker() -> None:
        try:
            box['infos'] = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
        except BaseException as exc:  # noqa: BLE001
            box['exc'] = exc

    t = threading.Thread(target=_worker, daemon=True)
    t.start()
    t.join(max(0.1, timeout))
    if t.is_alive():
        raise TimeoutError('DNS resolution timed out')
    if 'exc' in box:
        raise box['exc']  # type: ignore[misc]
    return box.get('infos') or []


def _resolve_public_ips(hostname: str, port: int, *, timeout: float = 3.0) -> list[tuple[int, str]]:
    """Resolve DNS once under a timeout and require EVERY returned IP to be strictly public."""
    infos = _getaddrinfo_with_timeout(hostname, port, timeout=timeout)
    if not infos:
        raise ValueError('DNS resolution returned no addresses')
    ipv4_candidates: list[tuple[int, str]] = []
    ipv6_candidates: list[tuple[int, str]] = []
    seen: set[str] = set()
    for family, _socktype, _proto, _canon, sockaddr in infos:
        ip_str = sockaddr[0]
        if not _is_strictly_public_ip(ip_str):
            raise ValueError('Blocked non-public address')
        if ip_str in seen:
            continue
        seen.add(ip_str)
        if family == socket.AF_INET:
            ipv4_candidates.append((family, ip_str))
        elif family == socket.AF_INET6:
            ipv6_candidates.append((family, ip_str))
    candidates = ipv4_candidates + ipv6_candidates
    if not candidates:
        raise ValueError('No supported public IP address')
    return candidates


def _resolve_public_ip(hostname: str, port: int, *, timeout: float = 3.0) -> str:
    """Backwards-compatible single-IP helper returning the first strictly public address."""
    return _resolve_public_ips(hostname, port, timeout=timeout)[0][1]


def _connect_pinned_socket(family: int, pinned_ip: str, port: int, timeout: float) -> socket.socket:
    sock = socket.socket(family, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect((pinned_ip, port))
    except Exception:
        sock.close()
        raise
    return sock


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """Connect directly to a pre-validated IP to prevent DNS-rebinding TOCTOU."""

    def __init__(
        self,
        host: str,
        port: int,
        *,
        pinned_ip: str,
        pinned_family: int = socket.AF_INET,
        timeout: float,
    ) -> None:
        super().__init__(host, port, timeout=timeout)
        self._pinned_ip = pinned_ip
        self._pinned_family = pinned_family

    def connect(self) -> None:
        self.sock = _connect_pinned_socket(self._pinned_family, self._pinned_ip, self.port, self.timeout)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """Connect directly to a pre-validated IP while verifying TLS SNI + cert against hostname."""

    def __init__(
        self,
        host: str,
        port: int,
        *,
        pinned_ip: str,
        pinned_family: int = socket.AF_INET,
        timeout: float,
        context: ssl.SSLContext,
    ) -> None:
        super().__init__(host, port, timeout=timeout, context=context)
        self._pinned_ip = pinned_ip
        self._pinned_family = pinned_family

    def connect(self) -> None:
        raw_sock = _connect_pinned_socket(self._pinned_family, self._pinned_ip, self.port, self.timeout)
        try:
            self.sock = self._context.wrap_socket(raw_sock, server_hostname=self.host)
        except Exception:
            raw_sock.close()
            raise


def _decompress_gzip_bounded(raw: bytes, *, max_bytes: int) -> bytes:
    """Decompress single- or multi-member gzip safely within max_bytes output memory."""
    out = bytearray()
    buf = raw
    while buf and len(out) < max_bytes:
        decomp = zlib.decompressobj(16 + zlib.MAX_WBITS)
        chunk = decomp.decompress(buf, max_bytes - len(out) + 1)
        out.extend(chunk)
        if len(out) >= max_bytes:
            break
        if decomp.unused_data and decomp.unused_data != buf:
            buf = decomp.unused_data
            continue
        break
    return bytes(out[:max_bytes])


def _read_bounded_http_body(
    resp: http.client.HTTPResponse,
    *,
    max_bytes: int,
    deadline: float | None = None,
) -> bytes:
    chunks = bytearray()
    target = max_bytes + 1
    sock = getattr(getattr(resp, 'fp', None), 'raw', None)
    sock_obj = getattr(sock, '_sock', None)
    while len(chunks) < target:
        if deadline is not None:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError('Response body read timed out')
            if sock_obj is not None and hasattr(sock_obj, 'settimeout'):
                try:
                    sock_obj.settimeout(max(0.1, rem))
                except OSError:
                    pass
        part = resp.read(min(16_384, target - len(chunks)))
        if not part:
            break
        chunks.extend(part)
    raw = bytes(chunks[:max_bytes])
    encoding = (resp.getheader('Content-Encoding') or '').strip().lower()
    if encoding in ('', 'identity'):
        return raw
    if encoding in ('gzip', 'x-gzip'):
        return _decompress_gzip_bounded(raw, max_bytes=max_bytes)
    if encoding == 'deflate':
        try:
            return zlib.decompressobj(zlib.MAX_WBITS).decompress(raw, max_bytes + 1)[:max_bytes]
        except zlib.error:
            return zlib.decompressobj(-zlib.MAX_WBITS).decompress(raw, max_bytes + 1)[:max_bytes]
    raise http.client.HTTPException(f'Unsupported Content-Encoding: {encoding}')


def _open_pinned_connection(
    scheme: str,
    host: str,
    port: int,
    *,
    pinned_ip: str,
    pinned_family: int = socket.AF_INET,
    timeout: float,
):
    if scheme == 'https':
        ctx = ssl.create_default_context()
        return _PinnedHTTPSConnection(
            host,
            port,
            pinned_ip=pinned_ip,
            pinned_family=pinned_family,
            timeout=timeout,
            context=ctx,
        )
    return _PinnedHTTPConnection(
        host,
        port,
        pinned_ip=pinned_ip,
        pinned_family=pinned_family,
        timeout=timeout,
    )


def _encode_ascii_hostname(hostname: str) -> str:
    if not hostname:
        raise ValueError('Missing hostname')
    try:
        ipaddress.ip_address(hostname)
        return hostname
    except ValueError:
        pass
    ascii_host = hostname.encode('idna').decode('ascii')
    if not ascii_host or any(ord(c) < 33 or ord(c) > 126 for c in ascii_host):
        raise ValueError('Invalid hostname')
    return ascii_host


def _encode_request_target(parsed: urllib.parse.SplitResult) -> str:
    raw_path = parsed.path or '/'
    encoded_path = urllib.parse.quote(raw_path, safe="/:@!$&'()*+,;=%-._~")
    if parsed.query:
        encoded_query = urllib.parse.quote(parsed.query, safe="/?:@!$&'()*+,;=%-._~")
        return f'{encoded_path}?{encoded_query}'
    return encoded_path


def _is_canonical_same_site(requested_url: str, final_url: str) -> bool:
    try:
        req_p = urllib.parse.urlsplit(requested_url)
        fin_p = urllib.parse.urlsplit(final_url)
    except ValueError:
        return False
    req_host = (req_p.hostname or '').lower().removeprefix('www.')
    fin_host = (fin_p.hostname or '').lower().removeprefix('www.')
    return bool(req_host and req_host == fin_host)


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
    items = _project_items(data['results'])[:limit]
    if not items:
        return {'ok': False, 'backend': 'tavily', 'items': [], 'error': {'code': 'NOT_FOUND'}}
    return {'ok': True, 'backend': 'tavily', 'items': items, 'error': None}


def ddg_lite_search(query: str, *, limit: int = 5, timeout: float = _DDG_TIMEOUT) -> dict:
    """Zero-key DuckDuckGo HTML fallback when primary hosted search is rate-limited."""
    body = urllib.parse.urlencode({'q': query, 'kl': ''}).encode('utf-8')
    req = urllib.request.Request(
        _DDG_HTML_URL,
        data=body,
        method='POST',
        headers={
            'Content-Type': 'application/x-www-form-urlencoded',
            'Accept': 'text/html,application/xhtml+xml',
            'Accept-Language': 'en-US,en;q=0.9,vi;q=0.8',
            'User-Agent': _PUBLIC_UA,
        },
    )
    try:
        with _PUBLIC_OPENER.open(req, timeout=timeout) as resp:
            status = getattr(resp, 'status', 200)
            raw = resp.read(_HTTP_MAX_BYTES + 1)
            if status == 202:
                return {'ok': False, 'backend': 'ddg-lite', 'items': [], 'error': {'code': 'RATE_LIMITED'}}
            page_html = raw[:_HTTP_MAX_BYTES].decode('utf-8', errors='replace')
    except urllib.error.HTTPError as exc:
        code = (
            'RATE_LIMITED' if exc.code in (202, 429) else
            'PLATFORM_BLOCKED' if exc.code in (401, 403) else
            'TIMEOUT' if exc.code in (408, 504) else
            'UPSTREAM_BROKEN'
        )
        return {'ok': False, 'backend': 'ddg-lite', 'items': [], 'error': {'code': code}}
    except (TimeoutError, socket.timeout):
        return {'ok': False, 'backend': 'ddg-lite', 'items': [], 'error': {'code': 'TIMEOUT'}}
    except urllib.error.URLError as exc:
        code = 'TIMEOUT' if isinstance(exc.reason, (TimeoutError, socket.timeout)) else 'UPSTREAM_BROKEN'
        return {'ok': False, 'backend': 'ddg-lite', 'items': [], 'error': {'code': code}}
    except (ValueError, OSError):
        return {'ok': False, 'backend': 'ddg-lite', 'items': [], 'error': {'code': 'UPSTREAM_BROKEN'}}

    if _has_bot_challenge(page_html):
        return {'ok': False, 'backend': 'ddg-lite', 'items': [], 'error': {'code': 'RATE_LIMITED'}}

    parser = _DdgHtmlParser()
    parser.feed(page_html)
    parser.close()
    candidates = []
    for entry in parser.results:
        text = entry.get('text') or entry.get('title') or ''
        if text:
            candidates.append({'title': entry.get('title') or entry['url'], 'url': entry['url'], 'text': text})
    items = _project_items(candidates)[:limit]
    if not items:
        return {'ok': False, 'backend': 'ddg-lite', 'items': [], 'error': {'code': 'NOT_FOUND'}}
    return {'ok': True, 'backend': 'ddg-lite', 'items': items, 'error': None}


def wikipedia_search(query: str, *, limit: int = 5, timeout: float = _WIKI_TIMEOUT) -> dict:
    """Zero-key Wikipedia Search API fallback (Vietnamese + English)."""
    normalized_q = unicodedata.normalize('NFC', query).strip()[:300]
    langs = ('vi', 'en') if _VI_DIACRITICS_RE.search(normalized_q) else ('en',)
    deadline = time.monotonic() + max(1.0, timeout)
    last_code = 'NOT_FOUND'
    for idx, lang in enumerate(langs):
        remaining = deadline - time.monotonic()
        if remaining < 0.8:
            break
        per_call = remaining / max(1, len(langs) - idx)
        qs = urllib.parse.urlencode({
            'action': 'query',
            'list': 'search',
            'srsearch': normalized_q,
            'srlimit': str(min(limit, 5)),
            'format': 'json',
            'utf8': '1',
        })
        url = f'https://{lang}.wikipedia.org/w/api.php?{qs}'
        req = urllib.request.Request(
            url,
            method='GET',
            headers={
                'Accept': 'application/json',
                'User-Agent': _PUBLIC_UA,
            },
        )
        try:
            with _PUBLIC_OPENER.open(req, timeout=per_call) as resp:
                raw = resp.read(_HTTP_MAX_BYTES + 1)
                if len(raw) > _HTTP_MAX_BYTES:
                    last_code = 'UPSTREAM_BROKEN'
                    continue
                data = json.loads(raw.decode('utf-8', errors='replace'))
        except urllib.error.HTTPError as exc:
            last_code = (
                'RATE_LIMITED' if exc.code == 429 else
                'TIMEOUT' if exc.code in (408, 504) else
                'UPSTREAM_BROKEN'
            )
            continue
        except (TimeoutError, socket.timeout):
            last_code = 'TIMEOUT'
            continue
        except urllib.error.URLError as exc:
            last_code = 'TIMEOUT' if isinstance(exc.reason, (TimeoutError, socket.timeout)) else 'UPSTREAM_BROKEN'
            continue
        except (ValueError, OSError):
            last_code = 'UPSTREAM_BROKEN'
            continue

        hits = (data.get('query') or {}).get('search') if isinstance(data, dict) else None
        if not isinstance(hits, list) or not hits:
            last_code = 'NOT_FOUND'
            continue
        candidates = []
        for hit in hits:
            if not isinstance(hit, dict):
                continue
            title = str(hit.get('title') or '').strip()
            snippet = _WS_RE.sub(' ', html.unescape(_HTML_TAG_RE.sub('', str(hit.get('snippet') or '')))).strip()
            if not title or not snippet:
                continue
            slug = urllib.parse.quote(title.replace(' ', '_'), safe=':/()')
            candidates.append({
                'title': f'{title} — Wikipedia ({lang})',
                'url': f'https://{lang}.wikipedia.org/wiki/{slug}',
                'text': snippet,
                'published_at': str(hit.get('timestamp') or '')[:100],
            })
        items = _project_items(candidates)[:limit]
        if items:
            return {'ok': True, 'backend': 'wikipedia', 'items': items, 'error': None}
        last_code = 'NOT_FOUND'
    return {'ok': False, 'backend': 'wikipedia', 'items': [], 'error': {'code': last_code}}


def direct_http_read(url: str, *, timeout: float = _DIRECT_READ_TIMEOUT) -> dict:
    """SSRF-safe, DNS-pinned direct HTTP(S) page reader fallback for web/read."""
    try:
        requested_url = normalize_public_http_url(url)
    except ValueError:
        return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'BAD_INPUT'}}

    current_url = requested_url
    deadline = time.monotonic() + max(1.0, timeout)
    for hop in range(_DIRECT_READ_MAX_REDIRECTS + 1):
        remaining = deadline - time.monotonic()
        if remaining < 0.5:
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'TIMEOUT'}}

        try:
            parsed = urllib.parse.urlsplit(current_url)
            scheme = parsed.scheme.lower()
            default_port = 443 if scheme == 'https' else 80
            port = default_port if parsed.port is None else parsed.port
            if port not in _ALLOWED_WEB_PORTS:
                return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'PLATFORM_BLOCKED'}}
            ascii_host = _encode_ascii_hostname(parsed.hostname or '')
            request_target = _encode_request_target(parsed)
        except (UnicodeError, ValueError):
            code = 'BAD_INPUT' if hop == 0 else 'UPSTREAM_BROKEN'
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': code}}

        try:
            pinned_targets = _resolve_public_ips(ascii_host, port, timeout=min(3.0, remaining))
        except ValueError:
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'PLATFORM_BLOCKED'}}
        except (TimeoutError, socket.timeout):
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'TIMEOUT'}}
        except OSError:
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'UPSTREAM_BROKEN'}}

        host_token = f'[{ascii_host}]' if ':' in ascii_host else ascii_host
        host_header = host_token if port == default_port else f'{host_token}:{port}'

        resp_status = 0
        resp_location = ''
        content_type_header = ''
        raw = b''
        last_err: str | None = None
        for idx, (family, pinned_ip) in enumerate(pinned_targets):
            rem_conn = deadline - time.monotonic()
            if rem_conn < 0.3:
                last_err = 'TIMEOUT'
                break
            conn = None
            try:
                conn = _open_pinned_connection(
                    scheme,
                    ascii_host,
                    port,
                    pinned_ip=pinned_ip,
                    pinned_family=family,
                    timeout=rem_conn,
                )
                conn.request(
                    'GET',
                    request_target,
                    headers={
                        'Host': host_header,
                        'Accept': 'text/markdown, text/html;q=0.9, text/plain;q=0.8, application/json;q=0.5',
                        'Accept-Encoding': 'gzip, identity',
                        'User-Agent': _PUBLIC_UA,
                        'Connection': 'close',
                    },
                )
                resp = conn.getresponse()
                resp_status = resp.status
                if resp_status in (301, 302, 303, 307, 308):
                    resp_location = (resp.getheader('Location') or '').strip()
                    last_err = None
                    break
                if 200 <= resp_status < 300 and resp_status not in (204, 205):
                    content_type_header = resp.getheader('Content-Type') or ''
                    mime_type = content_type_header.split(';', 1)[0].strip().lower()
                    if mime_type not in _ALLOWED_READ_CONTENT_TYPES:
                        return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'PLATFORM_BLOCKED'}}
                    raw = _read_bounded_http_body(resp, max_bytes=_HTTP_MAX_BYTES, deadline=deadline)
                last_err = None
                break
            except (TimeoutError, socket.timeout):
                last_err = 'TIMEOUT'
                if idx + 1 >= len(pinned_targets):
                    break
            except (ssl.SSLError, http.client.HTTPException, zlib.error, UnicodeError, ValueError):
                return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'UPSTREAM_BROKEN'}}
            except OSError:
                last_err = 'UPSTREAM_BROKEN'
                if idx + 1 >= len(pinned_targets):
                    break
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except OSError:
                        pass

        if last_err is not None:
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': last_err}}

        if resp_status in (301, 302, 303, 307, 308):
            if not resp_location or hop >= _DIRECT_READ_MAX_REDIRECTS:
                return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'UPSTREAM_BROKEN'}}
            next_url = urllib.parse.urljoin(current_url, resp_location)
            try:
                next_normalized = normalize_public_http_url(next_url)
                next_scheme = urllib.parse.urlsplit(next_normalized).scheme.lower()
            except ValueError:
                return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'PLATFORM_BLOCKED'}}
            # Block HTTPS -> HTTP downgrade redirects.
            if scheme == 'https' and next_scheme == 'http':
                return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'PLATFORM_BLOCKED'}}
            current_url = next_normalized
            continue

        if resp_status == 429:
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'RATE_LIMITED'}}
        if resp_status in (401, 403):
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'PLATFORM_BLOCKED'}}
        if resp_status in (404, 410, 204, 205):
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'NOT_FOUND'}}
        if resp_status in (408, 504):
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'TIMEOUT'}}
        if not (200 <= resp_status < 300):
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'UPSTREAM_BROKEN'}}

        mime_type = content_type_header.split(';', 1)[0].strip().lower()
        charset = 'utf-8'
        m_charset = _CHARSET_RE.search(content_type_header)
        if m_charset:
            charset = m_charset.group(1)
        try:
            decoded = raw.decode(charset, errors='replace')
        except LookupError:
            decoded = raw.decode('utf-8', errors='replace')

        if mime_type in _PLAIN_TEXT_CONTENT_TYPES:
            text = _BLANK_LINES_RE.sub('\n\n', decoded).strip()
            title = current_url
        else:
            extractor = _HtmlTextExtractor()
            extractor.feed(decoded)
            extractor.close()
            text = extractor.text
            title = extractor.title or current_url
            if _has_bot_challenge(decoded) and len(text) < 400:
                return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'PLATFORM_BLOCKED'}}

        if len(text) < 80:
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'NOT_FOUND'}}

        # Preserve requested URL for canonical same-site redirects (http->https, www., trailing /)
        # so exact URL matching in voice read_pages succeeds without misattributing cross-domain redirects.
        reported_url = requested_url if _is_canonical_same_site(requested_url, current_url) else current_url
        items = _project_items([{'title': title, 'url': reported_url, 'text': text}])
        if not items:
            return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'NOT_FOUND'}}
        return {'ok': True, 'backend': 'direct-http', 'items': items, 'error': None}

    return {'ok': False, 'backend': 'direct-http', 'items': [], 'error': {'code': 'UPSTREAM_BROKEN'}}


def execute(body):
    started = time.monotonic()
    overall_deadline = started + _SUBPROCESS_BUDGET_SEC
    fallbacks: list[str] = []
    tavily_error = None
    tavily_key = extract_tavily_key(os.environ.get('TAVILY_API_KEY'))
    if body['channel'] == 'web' and body['action'] == 'search' and tavily_key:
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
        fallbacks.append(f'tavily:{tavily_error}')

    channel = GitHubChannel() if body['channel'] == 'github' else WebChannel()
    params = {'query': body['query'], 'limit': 5} if body['action'] == 'search' else {'target': body['query']}
    # The GitHub public API runs without gh, account cookies, browser sessions or provider keys.
    backend = 'github-api' if body['channel'] == 'github' else None
    remaining_before_primary = overall_deadline - time.monotonic()
    # Scrub TAVILY_API_KEY from os.environ while third-party run_action executes (restored on exit for in-process callers).
    saved_tavily_env = os.environ.pop('TAVILY_API_KEY', None)
    try:
        if body['channel'] == 'github':
            primary_timeout = 20
            result = run_action(channel, body['action'], params, timeout=primary_timeout, only_backend=backend)
        elif remaining_before_primary < 1.5:
            result = {'ok': False, 'backend': 'exa', 'items': [], 'error': {'code': 'TIMEOUT'}}
        else:
            cap = _EXA_SEARCH_TIMEOUT if body['action'] == 'search' else _WEB_READ_PRIMARY_TIMEOUT
            primary_timeout = min(cap, remaining_before_primary)
            result = run_action(channel, body['action'], params, timeout=primary_timeout, only_backend=backend)
    finally:
        if saved_tavily_env is not None:
            os.environ['TAVILY_API_KEY'] = saved_tavily_env

    items = _project_items(result.get('items', []))
    error = result.get('error') or {}
    ok = result.get('ok') is True
    raw_error_code = error.get('code')
    last_fallback_error: str | None = None

    # Automatic zero-key search fallback (DuckDuckGo HTML -> Wikipedia API) when Exa fails or returns 0 hits.
    should_fallback_search = (
        body['channel'] == 'web'
        and body['action'] == 'search'
        and (
            (not ok and raw_error_code in _FALLBACK_ERROR_CODES)
            or (ok and not items)
        )
    )
    if should_fallback_search:
        primary_backend = str(result.get('backend') or 'exa')
        primary_reason = raw_error_code or 'EMPTY'
        fallbacks.append(f'{primary_backend}:{primary_reason}')
        rem = overall_deadline - time.monotonic()
        if rem >= 1.5:
            ddg = ddg_lite_search(body['query'], limit=5, timeout=min(_DDG_TIMEOUT, max(1.0, rem - 0.5)))
            if ddg.get('ok') and ddg.get('items'):
                return {
                    'ok': True,
                    'channel': 'web',
                    'action': 'search',
                    'backend': 'ddg-lite',
                    'items': ddg['items'],
                    'error': None,
                    'fallback_from': ','.join(fallbacks),
                }
            ddg_code = (ddg.get('error') or {}).get('code') or 'UPSTREAM_BROKEN'
            fallbacks.append(f'ddg:{ddg_code}')
            if ddg_code != 'NOT_FOUND':
                last_fallback_error = ddg_code
        rem = overall_deadline - time.monotonic()
        if rem >= 1.5:
            wiki = wikipedia_search(body['query'], limit=5, timeout=min(_WIKI_TIMEOUT, rem))
            if wiki.get('ok') and wiki.get('items'):
                return {
                    'ok': True,
                    'channel': 'web',
                    'action': 'search',
                    'backend': 'wikipedia',
                    'items': wiki['items'],
                    'error': None,
                    'fallback_from': ','.join(fallbacks),
                }
            wiki_code = (wiki.get('error') or {}).get('code') or 'UPSTREAM_BROKEN'
            fallbacks.append(f'wiki:{wiki_code}')
            if wiki_code != 'NOT_FOUND':
                last_fallback_error = wiki_code

    # Automatic SSRF-safe direct HTTPS fallback for web/read when Jina/Exa fails or returns 0 items.
    should_fallback_read = (
        body['channel'] == 'web'
        and body['action'] == 'read'
        and (
            (not ok and raw_error_code in _FALLBACK_ERROR_CODES)
            or (ok and not items)
        )
    )
    if should_fallback_read:
        primary_backend = str(result.get('backend') or 'web-read')
        primary_reason = raw_error_code or 'EMPTY'
        fallbacks.append(f'{primary_backend}:{primary_reason}')
        rem = overall_deadline - time.monotonic()
        if rem >= 1.5:
            direct = direct_http_read(body['query'], timeout=min(_DIRECT_READ_TIMEOUT, rem))
            if direct.get('ok') and direct.get('items'):
                return {
                    'ok': True,
                    'channel': 'web',
                    'action': 'read',
                    'backend': 'direct-http',
                    'items': direct['items'],
                    'error': None,
                    'fallback_from': ','.join(fallbacks),
                }
            direct_code = (direct.get('error') or {}).get('code') or 'UPSTREAM_BROKEN'
            fallbacks.append(f'direct:{direct_code}')
            if direct_code != 'NOT_FOUND':
                last_fallback_error = direct_code

    if ok and not items and last_fallback_error:
        ok = False
        raw_error_code = last_fallback_error

    error_code = None if ok else (raw_error_code or tavily_error or 'UPSTREAM_BROKEN')
    envelope = {
        'ok': ok,
        'channel': body['channel'],
        'action': body['action'],
        'backend': result.get('backend'),
        'items': items,
        'error': None if ok else {'code': error_code},
    }
    if fallbacks:
        envelope['fallback_from'] = ','.join(fallbacks)
    return envelope


if __name__ == '__main__':
    print(json.dumps(execute(json.load(sys.stdin)), ensure_ascii=False))
