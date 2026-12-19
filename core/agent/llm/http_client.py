"""Hardened HTTP primitives shared across TINA's unified LLM transports and MCP HTTP client.

Provides explicit HTTPS_PROXY + NO_PROXY validation (for AWS Fargate egress allowlist proxies),
cloud metadata SSRF blocking, product User-Agent headers (avoiding Cloudflare 1010 rejections on
Groq), longest-first secret redaction (string & structured values), JSON error extraction, and
bounded retry/backoff helpers. Zero product imports.
"""
from __future__ import annotations

import ipaddress
import json
import os
import random
import re
from typing import Any, Iterable, Optional
from urllib.parse import unquote, urlparse

import httpx

USER_AGENT = "TINA/0.12"
RETRYABLE_STATUSES = frozenset({408, 429, 500, 502, 503, 504, 529})
_METADATA_HOSTS = frozenset({
    "metadata.google.internal",
    "metadata.goog",
    "metadata.azure.internal",
    "instance-data",
})
_AWS_IMDS_IPV6 = ipaddress.IPv6Address("fd00:ec2::254")


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def configured_https_proxy() -> Optional[str]:
    """Return a validated http(s) proxy URL from HTTPS_PROXY/https_proxy, or None."""
    raw = (os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or "").strip()
    if not raw or _has_control_chars(raw):
        return None
    try:
        parsed = urlparse(raw)
        _ = parsed.port  # Validates port range & syntax
    except ValueError:
        return None
    if parsed.scheme in ("http", "https") and parsed.hostname:
        return raw
    return None


def configured_https_proxy_secrets() -> tuple[str, ...]:
    """Return proxy password credentials (if any) so error logs/redaction scrub them."""
    proxy = configured_https_proxy()
    if not proxy:
        return ()
    try:
        parsed = urlparse(proxy)
    except ValueError:
        return ()
    if parsed.password:
        return (parsed.password,)
    return ()


def _no_proxy_entries() -> list[str]:
    raw = (os.environ.get("NO_PROXY") or os.environ.get("no_proxy") or "").strip()
    if not raw:
        return []
    return [item.strip() for item in raw.split(",") if item.strip()]


def url_bypasses_proxy(url: str) -> bool:
    """Return True when ``url`` matches ``NO_PROXY`` / ``no_proxy`` host, suffix, or CIDR rules."""
    entries = _no_proxy_entries()
    if not entries:
        return False
    try:
        parsed = urlparse(url)
        host = (parsed.hostname or "").strip().lower().rstrip(".")
        port = parsed.port
    except ValueError:
        return False
    if not host:
        return False
    host_ip: Optional[ipaddress.IPv4Address | ipaddress.IPv6Address] = None
    try:
        host_ip = ipaddress.ip_address(host)
    except ValueError:
        host_ip = None

    for entry in entries:
        if entry == "*":
            return True
        if "/" in entry and host_ip is not None:
            try:
                if host_ip in ipaddress.ip_network(entry, strict=False):
                    return True
            except ValueError:
                pass
            continue
        pattern = entry.lower()
        entry_port: Optional[int] = None
        if pattern.startswith("[") and "]:" in pattern:
            raw_h, raw_p = pattern[1:].split("]:", 1)
            pattern = raw_h
            if raw_p.isdigit():
                entry_port = int(raw_p)
        elif pattern.count(":") == 1:
            raw_h, raw_p = pattern.split(":", 1)
            if raw_p.isdigit():
                pattern = raw_h
                entry_port = int(raw_p)
        pattern = pattern.strip("[]").rstrip(".")
        if entry_port is not None and port is not None and entry_port != port:
            continue
        if pattern.startswith("."):
            suffix = pattern[1:]
            if host == suffix or host.endswith("." + suffix):
                return True
        elif host == pattern or host.endswith("." + pattern):
            return True
    return False


def is_blocked_metadata_url(url: str) -> bool:
    """Return True if ``url`` targets a cloud metadata or link-local endpoint."""
    try:
        parsed = urlparse(url)
        host = (parsed.hostname or "").strip().lower().rstrip(".")
    except ValueError:
        return True
    if not host or host in _METADATA_HOSTS:
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv4Address):
        return ip.is_link_local or ip.is_unspecified
    return ip.is_link_local or ip.is_unspecified or ip == _AWS_IMDS_IPV6


def _no_proxy_mounts(proxy: str) -> Optional[dict[str, httpx.BaseTransport]]:
    """Build httpx mounts honoring simple NO_PROXY host/domain patterns when target_url is unset."""
    entries = _no_proxy_entries()
    if not entries:
        return None
    if "*" in entries:
        return None
    mounts: dict[str, httpx.BaseTransport] = {}
    for entry in entries:
        if "/" in entry:
            continue
        pat = entry.lower().strip()
        if not pat:
            continue
        if pat.startswith("."):
            suffix = pat[1:].rstrip(".")
            if suffix:
                mounts[f"all://*{pat.rstrip('.')}"] = httpx.HTTPTransport()
                mounts[f"all://{suffix}"] = httpx.HTTPTransport()
        else:
            clean = pat.rstrip(".")
            mounts[f"all://{clean}"] = httpx.HTTPTransport()
            if not clean.replace(".", "").isdigit() and ":" not in clean:
                mounts[f"all://*.{clean}"] = httpx.HTTPTransport()
    if not mounts:
        return None
    mounts["all://"] = httpx.HTTPTransport(proxy=proxy)
    return mounts


def make_http_client(
    *,
    timeout: float | httpx.Timeout = 60.0,
    transport: Optional[httpx.BaseTransport] = None,
    extra_headers: Optional[dict[str, str]] = None,
    target_url: Optional[str] = None,
) -> httpx.Client:
    """Create a hardened httpx.Client honoring validated HTTPS_PROXY + NO_PROXY with redirects off."""
    proxy: Optional[str] = None
    mounts: Optional[dict[str, httpx.BaseTransport]] = None
    if transport is None:
        raw_proxy = configured_https_proxy()
        if raw_proxy:
            if target_url is not None:
                proxy = None if url_bypasses_proxy(target_url) else raw_proxy
            else:
                if "*" in _no_proxy_entries():
                    proxy = None
                else:
                    mounts = _no_proxy_mounts(raw_proxy)
                    proxy = None if mounts is not None else raw_proxy
    headers = {"User-Agent": USER_AGENT}
    if extra_headers:
        headers.update(extra_headers)
    if isinstance(timeout, (int, float)):
        effective_timeout: httpx.Timeout = httpx.Timeout(float(timeout), connect=min(15.0, float(timeout)))
    else:
        effective_timeout = timeout
    return httpx.Client(
        transport=transport,
        proxy=proxy,
        mounts=mounts,
        timeout=effective_timeout,
        follow_redirects=False,
        trust_env=False,
        headers=headers,
    )


def _ordered_secrets(secrets: Iterable[str]) -> list[str]:
    unique = {s for s in secrets if isinstance(s, str) and len(s) >= 6}
    return sorted(unique, key=len, reverse=True)


def redact_secrets(text: str, secrets: Iterable[str] = ()) -> str:
    """Scrub non-trivial secret values longest-first from logs, tool summaries, or error messages."""
    if not text:
        return ""
    cleaned = text
    for secret in _ordered_secrets(secrets):
        cleaned = cleaned.replace(secret, "[redacted]")
    return cleaned


def redact_value(value: Any, secrets: Iterable[str] = ()) -> Any:
    """Recursively scrub secrets inside nested Python dicts/lists/strings without JSON round-trips."""
    ordered = _ordered_secrets(secrets)
    if not ordered:
        return value

    def _walk(node: Any) -> Any:
        if isinstance(node, str):
            out = node
            for secret in ordered:
                out = out.replace(secret, "[redacted]")
            return out
        if isinstance(node, dict):
            return {_walk(k) if isinstance(k, str) else k: _walk(v) for k, v in node.items()}
        if isinstance(node, list):
            return [_walk(item) for item in node]
        if isinstance(node, tuple):
            return tuple(_walk(item) for item in node)
        return node

    return _walk(value)


_SENSITIVE_ARG_KEY_RE = re.compile(
    r"(?:^|[_\-\s])(password|passwd|pwd|secret|token|api[_\-]?key|access[_\-]?key|private[_\-]?key|authorization|auth[_\-]?header|bearer|cookie|credential|session[_\-]?key)(?:$|[_\-\s])",
    re.IGNORECASE,
)

_ENV_SECRET_KEYS = (
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GROQ_API_KEY",
    "DEEPSEEK_API_KEY",
    "TINA_LLM_API_KEY",
    "TINA_AGENT_IDENTITY_TOKEN",
    "ACCESS_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
    "LANGFUSE_SECRET_KEY",
)


def runtime_env_secrets(extra: Iterable[str] = ()) -> tuple[str, ...]:
    """Collect active credential env values + proxy password + OTLP auth headers for redaction."""
    vals: list[str] = []
    for key in _ENV_SECRET_KEYS:
        val = (os.environ.get(key) or "").strip()
        if len(val) >= 6:
            vals.append(val)
    raw_otel_headers = (os.environ.get("OTEL_EXPORTER_OTLP_HEADERS") or "").strip()
    if raw_otel_headers:
        if len(raw_otel_headers) >= 6:
            vals.append(raw_otel_headers)
        for part in raw_otel_headers.split(","):
            if "=" not in part:
                continue
            _, raw_val = part.split("=", 1)
            raw_val = raw_val.strip()
            if len(raw_val) >= 6:
                vals.append(raw_val)
            decoded_val = unquote(raw_val).strip()
            if len(decoded_val) >= 6:
                vals.append(decoded_val)
                parts = decoded_val.split()
                if len(parts) >= 2 and len(parts[-1]) >= 6:
                    vals.append(parts[-1])
    vals.extend(configured_https_proxy_secrets())
    for item in extra:
        if isinstance(item, str) and len(item) >= 6:
            vals.append(item)
    return tuple(_ordered_secrets(vals))


def is_sensitive_arg_key(key: str) -> bool:
    return bool(key and _SENSITIVE_ARG_KEY_RE.search(key))


def compact_and_redact_tool_args(
    args: Any,
    secrets: Iterable[str] = (),
    *,
    max_keys: int = 16,
    max_str: int = 320,
    max_list: int = 8,
    max_depth: int = 3,
    max_total_chars: int = 3600,
) -> dict[str, Any]:
    """Bound & redact tool arguments for live SSE/Redis events and history projection.

    Scrubs both exact secret values and sensitive parameter names (``password``, ``token``,
    ``api_key``, ``authorization``, etc.) and caps nested sizes so huge file-write payloads never
    trigger Redis/SSE 413 limits or browser sessionStorage quota overflows.
    """
    if not isinstance(args, dict):
        return {}
    ordered = tuple(_ordered_secrets(secrets))

    def _scrub_str(text: str, limit: int) -> str:
        clean = redact_secrets(text, ordered) if ordered else text
        return clean if len(clean) <= limit else clean[:limit] + "…"

    def _walk(node: Any, depth: int) -> Any:
        if isinstance(node, str):
            return _scrub_str(node, max_str)
        if isinstance(node, (int, float, bool)) or node is None:
            return node
        if depth <= 0:
            raw = json.dumps(node, ensure_ascii=False, separators=(",", ":"), default=str)
            return _scrub_str(raw, max_str)
        if isinstance(node, list):
            items = [_walk(item, depth - 1) for item in node[:max_list]]
            if len(node) > max_list:
                items.append(f"…(+{len(node) - max_list} more)")
            return items
        if isinstance(node, dict):
            nested: dict[str, Any] = {}
            for idx, (k, v) in enumerate(node.items()):
                if idx >= max_keys:
                    nested["…"] = f"+{len(node) - max_keys} more keys"
                    break
                ks = _scrub_str(str(k), 80)
                if is_sensitive_arg_key(ks):
                    nested[ks] = "[redacted]"
                else:
                    nested[ks] = _walk(v, depth - 1)
            return nested
        return _scrub_str(str(node), max_str)

    out: dict[str, Any] = {}
    used = 2
    for idx, (k, v) in enumerate(args.items()):
        if idx >= max_keys:
            out["…"] = f"+{len(args) - max_keys} more"
            break
        ks = _scrub_str(str(k), 80)
        val = "[redacted]" if is_sensitive_arg_key(ks) else _walk(v, max_depth - 1)
        entry_len = len(json.dumps({ks: val}, ensure_ascii=False, separators=(",", ":"), default=str))
        if used + entry_len > max_total_chars:
            if isinstance(val, str):
                room = max(32, max_total_chars - used - len(ks) - 16)
                out[ks] = val[:room] + "…"
            else:
                out["…"] = "truncated"
            break
        out[ks] = val
        used += entry_len
    return out


class StreamingSecretRedactor:
    """Zero-latency sliding-tail secret redactor safe against chunk splits & prefix overlaps.

    Unlike fixed-holdback redactors that buffer ``max(len(secret))`` chars (stalling live
    streaming whenever a ~1.5KB JWT is in ``secrets``), this redactor computes the exact
    dynamic holdback: the longest proper prefix of any secret matching a suffix of the buffer.
    On normal text the holdback is 0 bytes (immediate emission). Complete secrets inside the
    buffer are redacted first (longest-first), while deferring any trailing match that is a
    proper prefix of a longer secret until more bytes arrive or ``flush()`` is called.
    """

    def __init__(self, secrets: Iterable[str] = ()) -> None:
        self._secrets = tuple(_ordered_secrets(secrets))
        # Secrets that are a proper prefix of another longer secret must not be eagerly replaced
        # when matched at the exact end of the buffer (the next chunk may complete the longer one).
        self._proper_prefix_secrets = frozenset(
            s for i, s in enumerate(self._secrets)
            if any(longer.startswith(s) for longer in self._secrets[:i])
        )
        self._buf = ""

    def _tail_prefix_holdback(self, text: str) -> int:
        if not text or not self._secrets:
            return 0
        hold = 0
        tlen = len(text)
        for s in self._secrets:
            max_k = min(len(s) - 1, tlen)
            if max_k <= hold:
                continue
            for k in range(max_k, hold, -1):
                if text.endswith(s[:k]):
                    hold = k
                    break
        return hold

    def _redact_complete(self, text: str) -> str:
        buf = text
        for secret in self._secrets:
            if secret not in buf:
                continue
            if secret in self._proper_prefix_secrets and buf.endswith(secret):
                # Redact all earlier occurrences, but keep the trailing match intact until next chunk.
                prefix_part = buf[: len(buf) - len(secret)].replace(secret, "[redacted]")
                buf = prefix_part + secret
            else:
                buf = buf.replace(secret, "[redacted]")
        return buf

    def feed(self, chunk: str) -> str:
        if not chunk:
            return ""
        if not self._secrets:
            return chunk
        self._buf = self._redact_complete(self._buf + chunk)
        pending_hold = self._tail_prefix_holdback(self._buf)
        safe_end = len(self._buf) - pending_hold
        if safe_end <= 0:
            return ""
        emit = self._buf[:safe_end]
        self._buf = self._buf[safe_end:]
        return emit

    def flush(self) -> str:
        if not self._buf:
            return ""
        out = redact_secrets(self._buf, self._secrets)
        self._buf = ""
        return out


def extract_error_reason(body: str, secrets: Iterable[str] = (), *, limit: int = 300) -> str:
    """Extract a concise, secret-redacted provider error message from JSON or plain text."""
    raw = (body or "").strip()
    reason = ""
    if raw:
        try:
            payload = json.loads(raw)
        except (ValueError, TypeError):
            payload = None
        if isinstance(payload, list) and payload and isinstance(payload[0], dict):
            payload = payload[0]
        if isinstance(payload, dict):
            err = payload.get("error")
            if isinstance(err, dict) and isinstance(err.get("message"), str):
                reason = err["message"].strip()
            elif isinstance(err, str) and err.strip():
                reason = err.strip()
            elif isinstance(payload.get("message"), str):
                reason = payload["message"].strip()
            elif isinstance(payload.get("detail"), str):
                reason = payload["detail"].strip()
        if not reason:
            lines = raw.splitlines()
            reason = lines[0].strip() if lines else ""
    return redact_secrets(reason, secrets)[:limit]


def retry_delay(attempt: int, retry_after: Optional[str], remaining_sec: float) -> Optional[float]:
    """Compute a bounded retry sleep duration, or None when insufficient budget remains."""
    if remaining_sec <= 1.0:
        return None
    delay: Optional[float] = None
    if retry_after:
        try:
            parsed = float(retry_after.strip())
            if parsed >= 0:
                delay = min(parsed, 10.0)
        except ValueError:
            delay = None
    if delay is None:
        delay = min(4.0, 0.35 * (2 ** attempt)) + random.uniform(0.0, 0.2)
    if delay >= remaining_sec - 0.5:
        return None
    return delay
