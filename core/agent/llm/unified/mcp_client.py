"""Minimal JSON-RPC 2.0 MCP client (stdio + HTTP) for external and gated MCP servers.

Used exclusively by ``UnifiedWorkspaceHarness`` for external servers beyond built-in
``tina-workspace`` and ``tina-reach``. Keeps per-server credentials scoped strictly to the declared
server (never leaking host LLM/AWS env vars), enforces fail-closed tool allowlisting, bounds HTTP
responses, blocks cloud metadata SSRF targets, and tears down stdio process groups via ``os.killpg``.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import selectors
import signal
import subprocess
import time
from typing import Any, Optional
from urllib.parse import urlparse

import httpx

from llm.http_client import is_blocked_metadata_url, make_http_client, redact_secrets
from llm.unified.types import ToolSchema

_SAFE_SERVER_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_MAX_RPC_LINE_BYTES = 262_144
_MCP_PROTOCOL_VERSION = "2024-11-05"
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
    """Minimal non-secret environment for external stdio MCP servers (never leaks LLM/AWS/Redis keys)."""
    return {k: v for k in _SAFE_STDIO_BASE_ENV if (v := os.environ.get(k))}


@dataclass(frozen=True)
class McpToolBinding:
    qualified_name: str  # mcp__<server>__<tool>
    server: str
    raw_name: str
    description: str
    schema: ToolSchema


class _StdioMcpConn:
    """One stdio JSON-RPC 2.0 MCP server process."""

    def __init__(
        self,
        server: str,
        spec: dict[str, Any],
        *,
        work: Path,
        mcp_env: dict[str, str],
        secrets: list[str],
    ) -> None:
        self.server = server
        self._secrets = secrets
        self._next_id = 1
        self._read_buf = bytearray()
        self.broken = False
        command = spec.get("command")
        if not isinstance(command, str) or not command.strip():
            raise ValueError(f"MCP server '{server}' missing command.")
        raw_args = spec.get("args") or []
        args = [str(a) for a in raw_args] if isinstance(raw_args, list) else []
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
        cwd = str(spec.get("cwd") or work)
        self._proc = subprocess.Popen(
            [command, *args],
            cwd=cwd,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        if self._proc.stdin is not None:
            os.set_blocking(self._proc.stdin.fileno(), False)

    def _send(self, payload: dict[str, Any], *, deadline: Optional[float] = None) -> None:
        assert self._proc.stdin is not None
        encoded = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        fd = self._proc.stdin.fileno()
        view = memoryview(encoded)
        sent = 0
        limit = deadline if deadline is not None else (time.monotonic() + 10.0)
        sel = selectors.DefaultSelector()
        try:
            sel.register(fd, selectors.EVENT_WRITE)
            while sent < len(view):
                remaining = limit - time.monotonic()
                if remaining <= 0:
                    self.broken = True
                    raise TimeoutError(f"MCP server '{self.server}' stdin write timed out.")
                events = sel.select(timeout=min(remaining, 0.5))
                if not events:
                    if self._proc.poll() is not None:
                        self.broken = True
                        raise RuntimeError(f"MCP server '{self.server}' exited before reading request.")
                    continue
                try:
                    n = os.write(fd, view[sent:])
                except BlockingIOError:
                    continue
                except OSError as exc:
                    self.broken = True
                    raise RuntimeError(f"MCP server '{self.server}' stdin write failed.") from exc
                if n <= 0:
                    self.broken = True
                    raise RuntimeError(f"MCP server '{self.server}' closed stdin.")
                sent += n
        finally:
            sel.close()

    def _readline(self, deadline: float) -> bytes:
        assert self._proc.stdout is not None
        fd = self._proc.stdout.fileno()
        if b"\n" in self._read_buf:
            idx = self._read_buf.index(b"\n")
            line = bytes(self._read_buf[:idx])
            del self._read_buf[: idx + 1]
            return line
        sel = selectors.DefaultSelector()
        try:
            sel.register(fd, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self.broken = True
                    raise TimeoutError(f"MCP server '{self.server}' timed out.")
                events = sel.select(timeout=min(remaining, 0.5))
                if not events:
                    if self._proc.poll() is not None:
                        self.broken = True
                        raise RuntimeError(f"MCP server '{self.server}' exited unexpectedly.")
                    continue
                chunk = os.read(fd, 4096)
                if not chunk:
                    self.broken = True
                    raise RuntimeError(f"MCP server '{self.server}' closed stdout.")
                self._read_buf.extend(chunk)
                if b"\n" in self._read_buf:
                    idx = self._read_buf.index(b"\n")
                    line = bytes(self._read_buf[:idx])
                    del self._read_buf[: idx + 1]
                    if len(line) > _MAX_RPC_LINE_BYTES:
                        self.broken = True
                        raise ValueError(f"MCP server '{self.server}' response exceeded byte limit.")
                    return line
                if len(self._read_buf) > _MAX_RPC_LINE_BYTES:
                    self.broken = True
                    raise ValueError(f"MCP server '{self.server}' response exceeded byte limit.")
        finally:
            sel.close()

    def request(self, method: str, params: Optional[dict[str, Any]] = None, *, timeout: float = 20.0) -> dict[str, Any]:
        if self.broken:
            raise RuntimeError(f"MCP server '{self.server}' connection is closed.")
        req_id = self._next_id
        self._next_id += 1
        deadline = time.monotonic() + timeout
        self._send(
            {"jsonrpc": "2.0", "id": req_id, "method": method, **({"params": params} if params is not None else {})},
            deadline=deadline,
        )
        while True:
            raw = self._readline(deadline)
            if not raw.strip():
                continue
            try:
                msg = json.loads(raw.decode("utf-8", errors="replace"))
            except ValueError:
                continue
            if isinstance(msg, dict) and msg.get("id") == req_id:
                if "error" in msg and msg["error"] is not None:
                    err = msg["error"]
                    detail = err.get("message") if isinstance(err, dict) else str(err)
                    raise RuntimeError(redact_secrets(str(detail or "MCP error"), self._secrets)[:240])
                result = msg.get("result")
                return result if isinstance(result, dict) else {}

    def initialize(self, *, timeout: float = 15.0) -> None:
        self.request(
            "initialize",
            {
                "protocolVersion": _MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "tina-unified", "version": "0.12.0"},
            },
            timeout=timeout,
        )
        self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def list_tools(self, *, timeout: float = 15.0) -> list[dict[str, Any]]:
        res = self.request("tools/list", {}, timeout=timeout)
        tools = res.get("tools")
        return [t for t in tools if isinstance(t, dict)] if isinstance(tools, list) else []

    def call_tool(self, tool_name: str, arguments: dict[str, Any], *, timeout: float = 30.0) -> dict[str, Any]:
        return self.request("tools/call", {"name": tool_name, "arguments": arguments}, timeout=timeout)

    def close(self) -> None:
        self.broken = True
        try:
            if self._proc.stdin:
                self._proc.stdin.close()
        except OSError:
            pass
        # Always terminate the entire process group even if the leader exited leaving grandchildren.
        try:
            os.killpg(self._proc.pid, signal.SIGTERM)
        except (ProcessLookupError, OSError):
            pass
        try:
            self._proc.wait(timeout=1.5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(self._proc.pid, signal.SIGKILL)
            except (ProcessLookupError, OSError):
                pass
            try:
                self._proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
        else:
            # Ensure any lingering descendants in the group after leader exit receive SIGKILL.
            try:
                os.killpg(self._proc.pid, signal.SIGKILL)
            except (ProcessLookupError, OSError):
                pass
        try:
            if self._proc.stdout:
                self._proc.stdout.close()
        except OSError:
            pass


class _HttpMcpConn:
    """One HTTP JSON-RPC 2.0 MCP server endpoint."""

    def __init__(
        self,
        server: str,
        spec: dict[str, Any],
        *,
        mcp_env: dict[str, str],
        secrets: list[str],
        transport: Optional[httpx.BaseTransport] = None,
    ) -> None:
        self.server = server
        self._secrets = secrets
        self._next_id = 1
        self.broken = False
        url = str(spec.get("url") or "").strip()
        if not url or any(ord(c) < 32 or ord(c) == 127 for c in url):
            raise ValueError(f"MCP server '{server}' has an invalid URL.")
        try:
            parsed = urlparse(url)
            _ = parsed.port
        except ValueError as exc:
            raise ValueError(f"MCP server '{server}' has an invalid URL.") from exc
        if (
            parsed.scheme not in ("http", "https")
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or is_blocked_metadata_url(url)
        ):
            raise ValueError(f"MCP server '{server}' URL is not allowed.")
        self._url = url
        self._safe_url_label = f"{parsed.scheme}://{parsed.netloc}{parsed.path}"
        headers: dict[str, str] = {"Content-Type": "application/json", "Accept": "application/json"}
        static_headers = spec.get("headers") if isinstance(spec.get("headers"), dict) else {}
        for k, v in static_headers.items():
            if isinstance(k, str) and isinstance(v, str):
                headers[k] = v
                if _is_sensitive_name(k):
                    secrets.append(v)
        bearer_var = spec.get("bearer_token_env_var")
        # Never inherit ambient host env — require explicit mcp_env delivery.
        if isinstance(bearer_var, str) and bearer_var:
            if bearer_var not in mcp_env or not mcp_env[bearer_var]:
                raise ValueError(f"MCP server '{server}' missing scoped bearer credential.")
            token = mcp_env[bearer_var]
            headers["Authorization"] = f"Bearer {token}"
            secrets.append(token)
        env_headers = spec.get("env_http_headers") if isinstance(spec.get("env_http_headers"), dict) else {}
        for header_name, env_key in env_headers.items():
            if isinstance(header_name, str) and isinstance(env_key, str) and env_key in mcp_env:
                headers[header_name] = mcp_env[env_key]
                secrets.append(mcp_env[env_key])
        self._headers = headers
        self._client = make_http_client(timeout=30.0, transport=transport, target_url=url)

    def request(self, method: str, params: Optional[dict[str, Any]] = None, *, timeout: float = 20.0) -> dict[str, Any]:
        req_id = self._next_id
        self._next_id += 1
        body = {"jsonrpc": "2.0", "id": req_id, "method": method, **({"params": params} if params is not None else {})}
        raw_chunks = bytearray()
        try:
            with self._client.stream("POST", self._url, json=body, headers=self._headers, timeout=timeout) as resp:
                status_code = resp.status_code
                if not 200 <= status_code < 300:
                    raise RuntimeError(f"MCP '{self.server}' answered HTTP {status_code}.")
                for chunk in resp.iter_bytes():
                    raw_chunks.extend(chunk)
                    if len(raw_chunks) > _MAX_RPC_LINE_BYTES:
                        raise RuntimeError(f"MCP '{self.server}' response exceeded byte limit.")
        except RuntimeError:
            raise
        except Exception as exc:
            detail = redact_secrets(str(exc), (*self._secrets, self._url))
            raise RuntimeError(f"MCP '{self.server}' ({self._safe_url_label}) unreachable: {detail}"[:240]) from exc
        try:
            msg = json.loads(raw_chunks.decode("utf-8", errors="replace"))
        except ValueError as exc:
            raise RuntimeError(f"MCP '{self.server}' returned invalid JSON.") from exc
        if not isinstance(msg, dict):
            raise RuntimeError(f"MCP '{self.server}' returned unexpected response.")
        if msg.get("error") is not None:
            err = msg["error"]
            detail = err.get("message") if isinstance(err, dict) else str(err)
            raise RuntimeError(redact_secrets(str(detail or "MCP error"), self._secrets)[:240])
        result = msg.get("result")
        return result if isinstance(result, dict) else {}

    def initialize(self, *, timeout: float = 15.0) -> None:
        self.request(
            "initialize",
            {
                "protocolVersion": _MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "tina-unified", "version": "0.12.0"},
            },
            timeout=timeout,
        )

    def list_tools(self, *, timeout: float = 15.0) -> list[dict[str, Any]]:
        res = self.request("tools/list", {}, timeout=timeout)
        tools = res.get("tools")
        return [t for t in tools if isinstance(t, dict)] if isinstance(tools, list) else []

    def call_tool(self, tool_name: str, arguments: dict[str, Any], *, timeout: float = 30.0) -> dict[str, Any]:
        return self.request("tools/call", {"name": tool_name, "arguments": arguments}, timeout=timeout)

    def close(self) -> None:
        self.broken = True
        self._client.close()


class McpClientPool:
    """Manages external MCP connections for a single turn and exposes strictly allowlisted tools."""

    def __init__(
        self,
        *,
        work: Path,
        mcp_servers: Optional[dict[str, dict[str, Any]]] = None,
        mcp_env: Optional[dict[str, str]] = None,
        mcp_tools: Optional[dict[str, list[str]]] = None,
        skip_servers: set[str] | frozenset[str] = frozenset({"tina-workspace", "tina-reach"}),
        http_transport: Optional[httpx.BaseTransport] = None,
    ) -> None:
        self._conns: dict[str, _StdioMcpConn | _HttpMcpConn] = {}
        self._bindings: dict[str, McpToolBinding] = {}
        self.secrets: list[str] = []
        if not mcp_servers or not isinstance(mcp_tools, dict):
            return
        scoped_env = dict(mcp_env or {})
        try:
            for server, spec in sorted(mcp_servers.items()):
                if server in skip_servers or not _SAFE_SERVER_RE.fullmatch(server) or not isinstance(spec, dict):
                    continue
                raw_allowed = mcp_tools.get(server)
                if not isinstance(raw_allowed, list):
                    continue
                allowed_names = {str(n) for n in raw_allowed if isinstance(n, str) and n}
                if not allowed_names:
                    continue
                conn: _StdioMcpConn | _HttpMcpConn
                if spec.get("command"):
                    conn = _StdioMcpConn(server, spec, work=work, mcp_env=scoped_env, secrets=self.secrets)
                elif spec.get("url"):
                    conn = _HttpMcpConn(
                        server, spec, mcp_env=scoped_env, secrets=self.secrets, transport=http_transport
                    )
                else:
                    continue
                self._conns[server] = conn
                conn.initialize()
                discovered = conn.list_tools()
                for item in discovered:
                    raw_name = item.get("name")
                    if not isinstance(raw_name, str) or not raw_name or raw_name not in allowed_names:
                        continue
                    qualified = f"mcp__{server}__{raw_name}"
                    desc = str(item.get("description") or f"Call {raw_name} on {server}")
                    params = item.get("inputSchema")
                    if not isinstance(params, dict):
                        params = {"type": "object", "properties": {}}
                    binding = McpToolBinding(
                        qualified_name=qualified,
                        server=server,
                        raw_name=raw_name,
                        description=desc,
                        schema=ToolSchema(name=qualified, description=desc, parameters=params),
                    )
                    self._bindings[qualified] = binding
        except Exception:
            self.close()
            raise

    @property
    def bindings(self) -> dict[str, McpToolBinding]:
        return self._bindings

    def schemas(self) -> list[ToolSchema]:
        return [b.schema for b in self._bindings.values()]

    def call(self, qualified_name: str, arguments: dict[str, Any], *, timeout: float = 30.0) -> dict[str, Any]:
        binding = self._bindings.get(qualified_name)
        if binding is None:
            raise ValueError(f"Unknown MCP tool: {qualified_name}")
        conn = self._conns.get(binding.server)
        if conn is None or conn.broken:
            raise RuntimeError(f"MCP server '{binding.server}' is no longer connected.")
        try:
            raw = conn.call_tool(binding.raw_name, arguments, timeout=timeout)
        except Exception:
            if conn.broken:
                self._conns.pop(binding.server, None)
                conn.close()
            raise
        if isinstance(raw, dict) and raw.get("isError") is True:
            text_parts = [
                str(c.get("text") or "")
                for c in (raw.get("content") or [])
                if isinstance(c, dict) and c.get("type") == "text"
            ]
            raise ValueError(redact_secrets(" ".join(text_parts).strip() or "MCP tool returned error.", self.secrets)[:240])
        if isinstance(raw, dict) and isinstance(raw.get("content"), list):
            texts = [
                str(c.get("text") or "")
                for c in raw["content"]
                if isinstance(c, dict) and c.get("type") == "text"
            ]
            joined = "\n".join(t for t in texts if t).strip()
            if joined:
                try:
                    parsed = json.loads(joined)
                    if isinstance(parsed, dict):
                        return parsed
                except ValueError:
                    pass
                return {"text": joined}
        return raw if isinstance(raw, dict) else {"result": raw}

    def close(self) -> None:
        for conn in list(self._conns.values()):
            conn.close()
        self._conns.clear()
