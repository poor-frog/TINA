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
from typing import Any, Iterable, Optional
from urllib.parse import urlparse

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
