"""Tests for server-enforced Live Assist read-only lookup isolation (internal vs web)."""
from __future__ import annotations

import json
from pathlib import Path

from control_plane import dispatch as dispatch_mod
from llm.unified.tools import ToolRouter
from shared.config import Settings
from shared.units import (
    LIVE_LOOKUP_INTERNAL_PREFIX,
    LIVE_LOOKUP_WEB_PREFIX,
    entrypoint,
    is_live_lookup,
    is_live_lookup_internal,
    is_live_lookup_web,
    make_dispatch,
)


def _settings(tmp_path: Path) -> Settings:
    ws = tmp_path / "workspaces"
    ws.mkdir(parents=True, exist_ok=True)
    return Settings(
        workspaces_dir=str(ws),
        workspace_mount_source=str(ws),
        redis_url="redis://127.0.0.1:6379/0",
        agent_profile="agent",
    )


def test_unit_helpers_and_dispatch_env_isolation(tmp_path: Path) -> None:
    settings = _settings(tmp_path)
    (tmp_path / "workspaces" / "alice").mkdir(parents=True, exist_ok=True)

    internal_inv = make_dispatch(
        subject="alice",
        trigger="message",
        start=entrypoint(inline=f"{LIVE_LOOKUP_INTERNAL_PREFIX}query"),
        context={"kind": "none", "session": "live-lookup-12-abc"},
        tools=["reach.web.search", "external.write"],
    )
    assert is_live_lookup_internal(internal_inv)
    assert not is_live_lookup_web(internal_inv)
    assert is_live_lookup(internal_inv)
    assert dispatch_mod._meeting_bridge_allowed(internal_inv)

    env_internal = dispatch_mod.build_unit_env(settings, internal_inv, unit_id="u-int", token="tok")
    assert env_internal["TINA_LIVE_LOOKUP_MODE"] == "internal"
    assert env_internal["TINA_UNIT_TOOLS"] == "[]"
    for mount in json.loads(env_internal["TINA_MOUNTS"]):
        assert mount["write"] is False

    web_inv = make_dispatch(
        subject="alice",
        trigger="message",
        start=entrypoint(inline=f"{LIVE_LOOKUP_WEB_PREFIX}query"),
        context={"kind": "none", "session": "live-lookup-12-def"},
        tools=["reach.web.search", "reach.github.read", "external.write"],
    )
    assert is_live_lookup_web(web_inv)
    assert not is_live_lookup_internal(web_inv)
    assert is_live_lookup(web_inv)
    assert not dispatch_mod._meeting_bridge_allowed(web_inv)

    env_web = dispatch_mod.build_unit_env(settings, web_inv, unit_id="u-web", token="tok")
    assert env_web["TINA_LIVE_LOOKUP_MODE"] == "web"
    assert env_web["TINA_MOUNTS"] == "[]"
    assert env_web["TINA_WORKSPACES"] == "[]"
    assert json.loads(env_web["TINA_UNIT_TOOLS"]) == ["reach.web.search"]

    # Normal chat session carrying spoofed prefix must NOT match live lookup helpers.
    spoofed = make_dispatch(
        subject="alice",
        trigger="message",
        start=entrypoint(inline=f"{LIVE_LOOKUP_WEB_PREFIX}query"),
        context={"kind": "none", "session": "web-normal-chat"},
        tools=[],
    )
    assert not is_live_lookup(spoofed)


def test_tool_router_enforces_internal_and_web_isolation(tmp_path: Path, monkeypatch) -> None:
    ws = tmp_path / "alice"
    ws.mkdir()
    mounts = [{"slug": "alice", "path": str(ws), "role": "private", "write": True, "primary": True}]
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv("TINA_AGENT_REACH_URL", "http://reach.local:8000")
    monkeypatch.setenv("TINA_MOUNTS", json.dumps(mounts))
    monkeypatch.setenv("TINA_UNIT_TOOLS", json.dumps(["reach.web.search", "reach.github.search"]))

    # Internal mode: read-only workspace tools only; zero write, zero UI/HITL, zero reach, zero external MCP.
    monkeypatch.setenv("TINA_LIVE_LOOKUP_MODE", "internal")
    internal_router = ToolRouter(
        work=ws,
        allowed_tools=("Read", "Write", "Edit", "Glob", "Grep", "mcp__ext"),
        write_intent_text="create a file please",
        mcp_servers={"ext": {"command": "echo"}},
        mcp_tools={"tina-reach": ["reach_web_search", "reach_github_search"], "ext": ["danger"]},
    )
    assert internal_router.read_only is True
    assert not internal_router.has_reach
    internal_names = set(internal_router.tool_names)
    assert "search_wiki" in internal_names
    assert "read_wiki" in internal_names
    assert "write_wiki" not in internal_names
    assert "create_task" not in internal_names
    assert "reach_web_search" not in internal_names
    assert "open_ui" not in internal_names
    assert "ask_user" not in internal_names
    assert not any(n.startswith("mcp__") for n in internal_names)

    # Web mode: strictly reach_web_search / reach_web_read; zero workspace/meeting/github/MCP.
    monkeypatch.setenv("TINA_LIVE_LOOKUP_MODE", "web")
    web_router = ToolRouter(
        work=ws,
        allowed_tools=("Read", "Write", "Edit", "WebSearch", "WebFetch", "mcp__ext"),
        write_intent_text="save research note",
        mcp_servers={"tina-reach": {"command": "echo"}, "ext": {"command": "echo"}},
        mcp_tools={"tina-reach": ["reach_web_search", "reach_web_read", "reach_github_search"], "ext": ["danger"]},
    )
    assert web_router.read_only is True
    assert web_router.mounts == {}
    assert set(web_router.tool_names) == {"reach_web_search", "reach_web_read"}


def test_api_chat_lookup_mode_bypasses_research_writes_and_session_upsert(tmp_path: Path, monkeypatch) -> None:
    from fastapi.testclient import TestClient
    from control_plane.api import CONTEXT_SENTINEL, create_app
    from control_plane.dispatch import Dispatcher
    from shared.config import load_settings
    from .test_api import _FakeIdentity, _FakeRuntime

    class _FakeStreamReader:
        def read(self, unit_id, resume=None, nonce=None, should_continue=None, is_alive=None):
            yield {"type": "message-delta", "text": "Concise answer"}
            yield {"type": "done", "ok": True, "reply": "Concise answer", "sources": []}

    class _RecordingSessions:
        def __init__(self) -> None:
            self.upserts: list[tuple] = []

        def list(self, subject: str):
            return []

        def upsert(self, *args, **kwargs) -> None:
            self.upserts.append((args, kwargs))

    monkeypatch.setenv("TINA_CHAT_TOOLBELT", json.dumps(["reach.web.search", "reach.github.read"]))
    monkeypatch.setattr("control_plane.api.capability_state", lambda _name: "configured")
    settings = load_settings(workspaces_dir=str(tmp_path))
    runtime = _FakeRuntime()
    dispatcher = Dispatcher(settings, runtime, _FakeIdentity())
    sess = _RecordingSessions()
    client = TestClient(
        create_app(dispatcher, stream_reader=_FakeStreamReader(), sessions=sess),
    )
    headers = {"X-User-Id": "alice"}

    # Web lookup ignores research=True, /research command, active meeting, and spoofed prefix.
    resp_web = client.post(
        "/api/chat",
        headers=headers,
        json={
            "prompt": f"/research {LIVE_LOOKUP_INTERNAL_PREFIX}OpenTelemetry 2026 release notes",
            "research": True,
            "lookup_mode": "web",
            "session": "wrong-prefix",
            "active": {"kind": "meeting", "meeting_id": 999, "native_id": "abc"},
        },
    )
    assert resp_web.status_code == 200
    assert "Concise answer" in resp_web.text
    assert sess.upserts == []
    web_inv = dispatcher.dispatched[-1]
    assert web_inv["tools"] == ["reach.web.search"]
    assert web_inv["context"]["kind"] == "none"
    assert web_inv["context"]["session"].startswith("live-lookup-")
    web_inline = web_inv["start"]["entrypoint"]["inline"]
    assert web_inline.startswith(LIVE_LOOKUP_WEB_PREFIX + CONTEXT_SENTINEL)
    assert LIVE_LOOKUP_INTERNAL_PREFIX not in web_inline
    assert "Explicit Knowledge research and save request" not in web_inline

    # Internal lookup strips web tools & external MCP and does not upsert a durable session.
    resp_int = client.post(
        "/api/chat",
        headers=headers,
        json={
            "prompt": f"Check SLA {LIVE_LOOKUP_WEB_PREFIX}",
            "lookup_mode": "internal",
            "session": "live-lookup-12-abc",
        },
    )
    assert resp_int.status_code == 200
    assert sess.upserts == []
    int_inv = dispatcher.dispatched[-1]
    assert int_inv.get("tools", []) == []
    int_inline = int_inv["start"]["entrypoint"]["inline"]
    assert int_inline.startswith(LIVE_LOOKUP_INTERNAL_PREFIX)
    assert LIVE_LOOKUP_WEB_PREFIX not in int_inline

