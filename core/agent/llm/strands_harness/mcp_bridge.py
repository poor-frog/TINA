"""Official MCP SDK bridge for StrandsWorkspaceHarness using ``strands.tools.mcp.MCPClient``.

Replaces the custom JSON-RPC 2.0 client in ``llm/unified/mcp_client.py`` with the official ``mcp``
Python SDK transports (``stdio``, ``SSE``, and ``Streamable HTTP``) while preserving all TINA
security invariants:
- Fail-closed server + tool allowlisting (never exposes tools outside explicit ``mcp_tools[srv]``)
- Minimal scrubbed stdio environment (never leaks host LLM/AWS/Redis credentials)
- Overlap rejection between static ``env`` and ``env_vars``
- Cloud metadata SSRF guard + scheme check for HTTP/SSE MCP endpoints
- Canonical tool names ``mcp__<server>__<tool>`` matching TINA approval & UI contracts
"""
from __future__ import annotations

from contextlib import asynccontextmanager
import logging
import os
from pathlib import Path
import re
import time
from typing import Any, Optional
from urllib.parse import urlparse

import httpx
import httpx2
from mcp import StdioServerParameters
from mcp.client.sse import sse_client
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamable_http_client
from strands.tools.mcp import MCPClient
from strands.types.tools import AgentTool

from llm.http_client import (
    USER_AGENT,
    configured_https_proxy,
    is_blocked_metadata_url,
    url_bypasses_proxy,
)
from llm.strands_harness.governance import ExternalToolMeta

logger = logging.getLogger("tina.strands.mcp")

_SAFE_SERVER_RE = re.compile(r"^(?!.*__)[A-Za-z0-9_-]{1,64}$")
_SENSITIVE_KEY_TOKENS = ("KEY", "TOKEN", "SECRET", "PASS", "AUTH", "CREDENTIAL", "COOKIE", "BEARER")
_SAFE_STDIO_BASE_ENV = (
    "PATH", "HOME", "USER", "LANG", "LC_ALL", "TZ", "TMPDIR",
    "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy",
    "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR",
)


def _is_sensitive_name(name: str) -> bool:
    upper = name.upper()
    return any(tok in upper for tok in _SENSITIVE_KEY_TOKENS)


def _minimal_stdio_env() -> dict[str, str]:
    """Minimal non-secret environment for external stdio MCP servers."""
    return {k: v for k in _SAFE_STDIO_BASE_ENV if (v := os.environ.get(k))}


def _validate_mcp_url(url: str) -> str:
    cleaned = (url or "").strip()
    if not cleaned or any(ord(c) < 32 or ord(c) == 127 for c in cleaned):
        raise ValueError("MCP HTTP server URL is invalid.")
    try:
        parsed = urlparse(cleaned)
        _ = parsed.port
    except ValueError as exc:
        raise ValueError("MCP HTTP server URL is invalid.") from exc
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
    ):
        raise ValueError("MCP HTTP server URL must use http:// or https:// without embedded credentials.")
    if is_blocked_metadata_url(cleaned):
        raise ValueError("MCP HTTP server URL targets a blocked metadata host.")
    return cleaned


def _build_server_env(
    server: str,
    spec: dict[str, Any],
    mcp_env: dict[str, str],
    secrets: list[str],
) -> dict[str, str]:
    env = _minimal_stdio_env()
    static_env = spec.get("env") if isinstance(spec.get("env"), dict) else {}
    env_vars = spec.get("env_vars") if isinstance(spec.get("env_vars"), list) else []
    overlap = set(static_env).intersection(str(k) for k in env_vars)
    if overlap:
        raise ValueError(f"MCP server '{server}' declares keys in both env and env_vars.")
    for k, v in static_env.items():
        if isinstance(k, str) and isinstance(v, str):
            env[k] = v
            if _is_sensitive_name(k):
                secrets.append(v)
    for k in env_vars:
        if isinstance(k, str) and k in mcp_env:
            env[k] = mcp_env[k]
            secrets.append(mcp_env[k])
    return env


def _build_server_headers(
    server: str,
    spec: dict[str, Any],
    mcp_env: dict[str, str],
    secrets: list[str],
) -> dict[str, str]:
    headers: dict[str, str] = {}
    raw_headers = spec.get("headers") if isinstance(spec.get("headers"), dict) else {}
    for k, v in raw_headers.items():
        if isinstance(k, str) and isinstance(v, str):
            headers[k] = v
            if _is_sensitive_name(k):
                secrets.append(v)
    bearer_var = spec.get("bearer_token_env_var")
    # Never inherit ambient host env — require explicit scoped delivery via mcp_env (fail-closed).
    if isinstance(bearer_var, str) and bearer_var:
        if bearer_var not in mcp_env or not mcp_env[bearer_var]:
            raise ValueError(f"MCP server '{server}' missing scoped bearer credential.")
        token = mcp_env[bearer_var]
        headers["Authorization"] = f"Bearer {token}"
        secrets.append(token)
    for field_name in ("header_env", "env_http_headers"):
        raw_env_headers = spec.get(field_name) if isinstance(spec.get(field_name), dict) else {}
        for header_name, env_key in raw_env_headers.items():
            if isinstance(header_name, str) and isinstance(env_key, str) and env_key in mcp_env:
                headers[header_name] = mcp_env[env_key]
                secrets.append(mcp_env[env_key])
    return headers


def _create_hardened_mcp_http_client(
    url: str,
    *,
    headers: Optional[dict[str, str]] = None,
    timeout: Optional[httpx2.Timeout] = None,
    auth: Optional[httpx2.Auth] = None,
    transport: Optional[httpx2.AsyncBaseTransport] = None,
) -> httpx2.AsyncClient:
    """Create an ``httpx2.AsyncClient`` honoring validated ``HTTPS_PROXY`` + ``NO_PROXY`` with redirects off."""
    proxy: Optional[str] = None
    if transport is None:
        raw_proxy = configured_https_proxy()
        if raw_proxy and not url_bypasses_proxy(url):
            proxy = raw_proxy
    merged_headers: dict[str, str] = {"User-Agent": USER_AGENT}
    if headers:
        merged_headers.update(headers)
    effective_timeout = timeout or httpx2.Timeout(20.0, connect=15.0, read=60.0)
    kwargs: dict[str, Any] = {
        "headers": merged_headers,
        "timeout": effective_timeout,
        "proxy": proxy,
        "follow_redirects": False,
        "trust_env": False,
    }
    if transport is not None:
        kwargs["transport"] = transport
    if auth is not None:
        kwargs["auth"] = auth
    return httpx2.AsyncClient(**kwargs)


class StrandsMcpBridge:
    """Manages official Strands ``MCPClient`` sessions for external & gated MCP servers."""

    def __init__(
        self,
        *,
        work: Path,
        allowed_tools: set[str],
        gated_servers: set[str],
        mcp_servers: Optional[dict[str, dict[str, Any]]] = None,
        mcp_env: Optional[dict[str, str]] = None,
        mcp_tools: Optional[dict[str, list[str]]] = None,
        http_transport: Optional[httpx.BaseTransport] = None,
        deadline: Optional[float] = None,
    ) -> None:
        self._work = work
        self._clients: list[MCPClient] = []
        self._tools: list[AgentTool] = []
        self._meta: dict[str, ExternalToolMeta] = {}
        self.secrets: list[str] = []

        if not mcp_servers:
            return
        env_map = dict(mcp_env or {})
        tools_map = mcp_tools if isinstance(mcp_tools, dict) else {}

        try:
            for server, spec in sorted(mcp_servers.items()):
                if server in ("tina-workspace", "tina-reach"):
                    continue
                if not isinstance(server, str) or not _SAFE_SERVER_RE.fullmatch(server):
                    continue
                if not isinstance(spec, dict):
                    continue
                # Fail-closed authorization: require explicit mcp__<server> or gated listing AND explicit mcp_tools[server].
                if f"mcp__{server}" not in allowed_tools and server not in gated_servers:
                    continue
                raw_allowed = tools_map.get(server)
                if not isinstance(raw_allowed, list):
                    continue
                allowed_names = [str(n).strip() for n in raw_allowed if isinstance(n, str) and str(n).strip()]
                if not allowed_names:
                    continue

                startup_budget = 15
                if deadline is not None:
                    rem_startup = deadline - time.monotonic()
                    if rem_startup <= 0.5:
                        logger.warning("Skipping MCP server %r startup: turn deadline exhausted.", server)
                        continue
                    startup_budget = max(1, min(15, int(rem_startup)))

                client = self._create_client(
                    server=server,
                    spec=spec,
                    mcp_env=env_map,
                    allowed_names=allowed_names,
                    http_transport=http_transport,
                    startup_timeout=startup_budget,
                )
                if client is None:
                    continue
                try:
                    client.start()
                    loaded = client.list_tools_sync()
                    self._clients.append(client)
                    for tool in loaded:
                        qname = tool.tool_name
                        if qname in self._meta:
                            logger.warning(
                                "Skipping colliding MCP tool name %r from server %r (already registered by %r).",
                                qname,
                                server,
                                self._meta[qname].server,
                            )
                            continue
                        prefix_token = f"mcp__{server}__"
                        raw_name = qname[len(prefix_token):] if qname.startswith(prefix_token) else qname
                        desc = str(tool.tool_spec.get("description") or "")
                        self._tools.append(tool)
                        self._meta[qname] = ExternalToolMeta(
                            qualified_name=qname,
                            server=server,
                            raw_name=raw_name,
                            description=desc,
                        )
                except Exception as exc:  # noqa: BLE001 — fail-soft per external MCP server
                    logger.warning("Failed to start Strands MCPClient for server %r: %s", server, type(exc).__name__)
                    try:
                        client.stop(None, None, None)
                    except Exception:  # noqa: BLE001
                        pass
        except BaseException:
            self.close()
            raise

    def _create_client(
        self,
        *,
        server: str,
        spec: dict[str, Any],
        mcp_env: dict[str, str],
        allowed_names: list[str],
        http_transport: Optional[httpx.BaseTransport],
        startup_timeout: int = 15,
    ) -> Optional[MCPClient]:
        # Strands MCPClient formats prefixed names as f"{prefix}_{tool.name}" -> trailing "_" yields mcp__<server>__<tool>.
        prefix = f"mcp__{server}_"
        tool_filters = {"allowed": allowed_names}

        if isinstance(spec.get("command"), str) and spec["command"].strip():
            command = spec["command"].strip()
            raw_args = spec.get("args") or []
            args = [str(a) for a in raw_args] if isinstance(raw_args, list) else []
            env = _build_server_env(server, spec, mcp_env, self.secrets)
            cwd = str(spec.get("cwd") or self._work)
            params = StdioServerParameters(command=command, args=args, env=env, cwd=cwd)
            return MCPClient(
                lambda p=params: stdio_client(p),
                prefix=prefix,
                tool_filters=tool_filters,
                startup_timeout=startup_timeout,
            )

        if isinstance(spec.get("url"), str) and spec["url"].strip():
            url = _validate_mcp_url(spec["url"])
            headers = _build_server_headers(server, spec, mcp_env, self.secrets)
            transport_kind = str(spec.get("transport") or "streamable_http").strip().lower()
            if http_transport is not None and not isinstance(http_transport, httpx2.AsyncBaseTransport):
                logger.warning(
                    "Ignoring incompatible sync http_transport (%s) for async MCP server %r; expected httpx2.AsyncBaseTransport.",
                    type(http_transport).__name__,
                    server,
                )
            async_transport = http_transport if isinstance(http_transport, httpx2.AsyncBaseTransport) else None
            if transport_kind == "sse":
                def _sse_client_factory(
                    headers: Optional[dict[str, str]] = None,
                    timeout: Optional[httpx2.Timeout] = None,
                    auth: Optional[httpx2.Auth] = None,
                    _u: str = url,
                    _t: Optional[httpx2.AsyncBaseTransport] = async_transport,
                ) -> httpx2.AsyncClient:
                    return _create_hardened_mcp_http_client(
                        _u, headers=headers, timeout=timeout, auth=auth, transport=_t
                    )

                return MCPClient(
                    lambda u=url, h=headers, f=_sse_client_factory: sse_client(
                        u,
                        headers=h,
                        timeout=float(startup_timeout),
                        httpx_client_factory=f,
                    ),
                    prefix=prefix,
                    tool_filters=tool_filters,
                    startup_timeout=startup_timeout,
                )

            @asynccontextmanager
            async def _make_streamable_http(
                u: str = url,
                h: dict[str, str] = headers,
                t: Optional[httpx2.AsyncBaseTransport] = async_transport,
            ):
                async with _create_hardened_mcp_http_client(u, headers=h, transport=t) as client:
                    async with streamable_http_client(u, http_client=client) as streams:
                        yield streams

            return MCPClient(
                _make_streamable_http,
                prefix=prefix,
                tool_filters=tool_filters,
                startup_timeout=startup_timeout,
            )

        return None

    @property
    def tools(self) -> list[AgentTool]:
        return list(self._tools)

    @property
    def metadata(self) -> dict[str, ExternalToolMeta]:
        return dict(self._meta)

    def close(self) -> None:
        for client in self._clients:
            try:
                client.stop(None, None, None)
            except Exception:  # noqa: BLE001
                pass
        self._clients.clear()
        self._tools.clear()
        self._meta.clear()
