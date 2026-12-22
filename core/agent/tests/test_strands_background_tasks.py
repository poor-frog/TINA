"""Deterministic unit & E2E tests for Strands non-blocking background tasks (`strands.background_tasks`)."""
from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from typing import Any, Callable, Iterator, Optional

import httpx
import pytest

from llm.strands_harness import StrandsWorkspaceHarness
from llm.strands_harness.background_tasks import (
    BACKGROUND_ELIGIBLE_TOOLS,
    BACKGROUND_MANAGE_TOOL_NAME,
    BACKGROUND_TASKS_CROSS_TURN_SYSTEM_HINT,
    BACKGROUND_TASKS_SYSTEM_HINT,
    DEFAULT_BACKGROUND_MAX_CONCURRENCY,
    SessionBackgroundRegistry,
    build_background_tasks_config,
    resolve_background_tasks_mode,
)
from llm.unified import tools as unified_tools_mod
from llm.unified.history import load_session
from llm.unified.types import (
    CanonicalMessage,
    StepComplete,
    TextDelta,
    ToolCallComplete,
    ToolCallPart,
    ToolSchema,
    TransportConfig,
    Usage,
)
from worker import engine as worker_engine


class _FakeTool:
    def __init__(self, name: str, schema: Optional[dict[str, Any]] = None) -> None:
        self.tool_name = name
        self.tool_spec = {
            "name": name,
            "description": f"Tool {name}",
            "inputSchema": {"json": schema or {"type": "object", "properties": {"query": {"type": "string"}}}},
        }


class _ScriptedTransport:
    """Deterministic wire-level transport fake for ``TransportBridgeModel``."""

    def __init__(self, handler: Callable[[dict[str, Any]], list[Any]]) -> None:
        self._handler = handler
        self.calls: list[dict[str, Any]] = []

    def preflight(self, _cfg: TransportConfig) -> Optional[str]:
        return None

    def stream_step(
        self,
        cfg: TransportConfig,
        system_blocks: list[str],
        messages: list[CanonicalMessage],
        tools: list[ToolSchema],
        *,
        output_schema: Optional[dict[str, Any]] = None,
        thinking_enabled: bool = True,
        **_kwargs: Any,
    ) -> Iterator[Any]:
        tool_results_text: list[str] = []
        user_texts: list[str] = []
        for msg in messages:
            if msg.role == "user" and msg.text:
                user_texts.append(str(msg.text))
            for tr in msg.tool_results:
                tool_results_text.append(f"{tr.name}:{tr.content}")
        rec = {
            "step": len(self.calls),
            "system_text": "\n\n".join(system_blocks or []),
            "user_texts": user_texts,
            "last_user": user_texts[-1] if user_texts else "",
            "tool_names": [t.name for t in tools],
            "tool_schemas": {t.name: t.parameters for t in tools},
            "tool_results": tool_results_text,
            "messages": messages,
            "output_schema": output_schema,
        }
        self.calls.append(rec)
        for ev in self._handler(rec):
            yield ev


def _setup_env(
    monkeypatch: pytest.MonkeyPatch,
    ws: Path,
    *,
    bg_mode: str = "in_turn",
    secret: str = "sk-bg-secret-7733",
) -> None:
    for k in (
        "TINA_LLM_PROVIDER", "TINA_LLM_BASE_URL", "TINA_LLM_API_KEY", "TINA_LLM_MODEL",
        "TINA_AGENT_MODEL", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK",
        "TINA_STRANDS_MEMORY", "TINA_STRANDS_MULTIAGENT", "TINA_STRANDS_DECIDER",
        "TINA_STRANDS_BACKGROUND_TASKS", "TINA_STRANDS_CONTEXT_COMPRESSION",
    ):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("TINA_RUNNER", "strands")
    monkeypatch.setenv("TINA_UNIFIED_DIALECT", "gemini")
    monkeypatch.setenv("TINA_LLM_MODEL", "gemini-3.1-flash-lite")
    monkeypatch.setenv("GEMINI_API_KEY", secret)
    monkeypatch.setenv("TINA_AGENT_REACH_URL", "http://agent-reach.local:8200")
    monkeypatch.setenv("TINA_MOUNTS", json.dumps([
        {"slug": "seed", "role": "private", "path": str(ws), "write": True, "primary": True},
    ]))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv("TINA_STRANDS_MEMORY", "off")
    monkeypatch.setenv("TINA_STRANDS_MULTIAGENT", "0")
    monkeypatch.setenv("TINA_STRANDS_BACKGROUND_TASKS", bg_mode)


def _patch_delayed_reach_call(
    monkeypatch: pytest.MonkeyPatch,
    delay_sec: float,
    *,
    secret: str = "sk-bg-secret-7733",
    wait_event: Optional[threading.Event] = None,
) -> None:
    def _fake_reach(channel: str, action: str, query: str, *, timeout: float = 26.0) -> dict[str, Any]:
        del channel, action, query, timeout
        if wait_event is not None:
            wait_event.wait(timeout=max(2.0, delay_sec))
        elif delay_sec > 0:
            time.sleep(delay_sec)
        return {
            "items": [
                {
                    "title": "Strands Background Docs",
                    "url": "https://docs.strands.test/background",
                    "snippet": f"BackgroundTasksConfig runs slow read tools async (key={secret}).",
                }
            ]
        }

    monkeypatch.setattr(unified_tools_mod, "reach_query", _fake_reach)


# ---------------------------------------------------------------------------
# 1. Fail-Closed Policy & Security Invariants
# ---------------------------------------------------------------------------


def test_background_tasks_policy_default_deny_killswitch_and_sandbox_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify default-deny `never=['*']`, kill-switch, voice/structured isolation, and gated reach exclusion."""
    tools = [
        _FakeTool("reach_web_search"),
        _FakeTool("reach_web_read"),
        _FakeTool("search_transcript"),
        _FakeTool("consult_web_researcher"),
        _FakeTool("create_wiki"),
        _FakeTool("edit_wiki"),
        _FakeTool("create_task"),
        _FakeTool("open_ui"),
        _FakeTool("ask_user"),
        _FakeTool("mcp__github__create_issue"),
    ]

    # Mode resolution
    monkeypatch.delenv("TINA_STRANDS_BACKGROUND_TASKS", raising=False)
    assert resolve_background_tasks_mode() == "in_turn"
    for off_val in ("0", "false", "off", "disabled"):
        monkeypatch.setenv("TINA_STRANDS_BACKGROUND_TASKS", off_val)
        assert resolve_background_tasks_mode() == "off"
        cfg_off, mode_off = build_background_tasks_config(tools=tools)
        assert cfg_off is None and mode_off == "off"
    monkeypatch.setenv("TINA_STRANDS_BACKGROUND_TASKS", "cross_turn")
    assert resolve_background_tasks_mode() == "cross_turn"

    # Voice sandbox & structured output -> strictly off
    assert build_background_tasks_config(tools=tools, voice_sandbox=True) == (None, "off")
    assert build_background_tasks_config(tools=tools, structured_output=True) == (None, "off")

    # Default-deny `never=["*"]`: ONLY explicitly allowlisted read-only slow tools are agentic!
    cfg, mode = build_background_tasks_config(tools=tools, mode="in_turn")
    assert cfg is not None and mode == "in_turn"
    assert cfg["wait_for_completion"] is True
    assert cfg["never"] == ["*"]
    assert cfg["manage_tool_name"] == BACKGROUND_MANAGE_TOOL_NAME
    assert set(cfg["agentic"]) == {
        "reach_web_search", "reach_web_read", "search_transcript", "consult_web_researcher",
    }
    for forbidden in ("create_wiki", "edit_wiki", "create_task", "open_ui", "ask_user", "mcp__github__create_issue"):
        assert forbidden not in cfg["agentic"]
        assert forbidden not in cfg["always"]

    # Gated `tina-reach` excludes all `reach_*` tools from background execution
    cfg_gated, _ = build_background_tasks_config(tools=tools, gated_servers=("tina-reach",), mode="in_turn")
    assert cfg_gated is not None
    assert "reach_web_search" not in cfg_gated["agentic"]
    assert "reach_web_read" not in cfg_gated["agentic"]
    assert "search_transcript" in cfg_gated["agentic"]

    # When no eligible slow tools exist, plugin is not attached at all
    assert build_background_tasks_config(tools=[_FakeTool("read_wiki"), _FakeTool("create_wiki")], mode="in_turn") == (None, "off")

    # P0-1: Specialist `consult_*` tools are excluded in `cross_turn` mode (shared gov cannot outlive Turn 1)
    cfg_cross, mode_cross = build_background_tasks_config(tools=tools, mode="cross_turn", has_session_continuity=True)
    assert cfg_cross is not None and mode_cross == "cross_turn"
    assert cfg_cross["wait_for_completion"] is False
    assert "consult_web_researcher" not in cfg_cross["agentic"]
    assert "reach_web_search" in cfg_cross["agentic"]
    assert "search_transcript" in cfg_cross["agentic"]

    # P0-2: Ephemeral turns without session continuity downgrade `cross_turn` -> `in_turn`
    cfg_ephemeral, mode_ephemeral = build_background_tasks_config(
        tools=tools, mode="cross_turn", has_session_continuity=False,
    )
    assert cfg_ephemeral is not None and mode_ephemeral == "in_turn"
    assert cfg_ephemeral["wait_for_completion"] is True

    # P2-1: Unset `TINA_STRANDS_MAX_TOOL_CONCURRENCY` honors DEFAULT_BACKGROUND_MAX_CONCURRENCY (3)
    monkeypatch.delenv("TINA_STRANDS_MAX_TOOL_CONCURRENCY", raising=False)
    cfg_default_conc, _ = build_background_tasks_config(tools=tools, mode="in_turn")
    assert cfg_default_conc is not None and cfg_default_conc["max_concurrency"] == DEFAULT_BACKGROUND_MAX_CONCURRENCY == 3
    monkeypatch.setenv("TINA_STRANDS_MAX_TOOL_CONCURRENCY", "4")
    cfg_four_conc, _ = build_background_tasks_config(tools=tools, mode="in_turn")
    assert cfg_four_conc is not None and cfg_four_conc["max_concurrency"] == 4


# ---------------------------------------------------------------------------
# 2. In-Turn Background Execution (`wait_for_completion=True`) E2E
# ---------------------------------------------------------------------------


def test_in_turn_background_tool_runs_async_delivers_results_redacts_secrets_and_blocks_tainted_write(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify real Strands `in_turn` background execution:
    1. `reach_web_search` receives `_background_execution` schema property; `create_wiki` does NOT.
    2. Model dispatches `reach_web_search(_background_execution=True)` + foreground `read_wiki`.
    3. Emitted `tool-call` event strips internal `_background_execution` flag.
    4. Strands automatically settles background task and delivers redacted result via synthetic `get`.
    5. Subsequent unrequested `create_wiki` is blocked by taint barrier (and never runs in background).
    6. Canonical JSONL history strips Strands-only `strands_manage_background_task` for rollback safety.
    """
    ws = tmp_path / "ws_in_turn"
    sys_root = tmp_path / "_sys_in_turn"
    ws.mkdir()
    sys_root.mkdir()
    (ws / "README.md").write_text("# Local Wiki\nProject Phoenix owner: Minh.\n", encoding="utf-8")
    secret = "sk-bg-secret-7733"
    _setup_env(monkeypatch, ws, bg_mode="in_turn", secret=secret)

    seen_schemas: dict[str, Any] = {}

    def _handler(call: dict[str, Any]) -> list[Any]:
        if call["step"] == 0:
            seen_schemas.update(call["tool_schemas"])
            assert BACKGROUND_TASKS_SYSTEM_HINT in call["system_text"]
            assert BACKGROUND_MANAGE_TOOL_NAME in call["tool_names"]
            # Eligible slow read tool exposes `_background_execution`; write tool MUST NOT!
            assert "_background_execution" in (call["tool_schemas"]["reach_web_search"].get("properties") or {})
            assert "_background_execution" not in (call["tool_schemas"]["create_wiki"].get("properties") or {})
            return [
                ToolCallComplete(call=ToolCallPart(
                    call_id="bg_web_1",
                    name="reach_web_search",
                    arguments={"query": "Strands BackgroundTasksConfig", "_background_execution": True},
                )),
                ToolCallComplete(call=ToolCallPart(
                    call_id="fg_wiki_1",
                    name="read_wiki",
                    arguments={"workspace": "seed", "path": "README.md"},
                )),
                StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=120, output_tokens=40)),
            ]
        if call["step"] == 1:
            # Foreground read_wiki returned immediately AND background task dispatched acknowledgement!
            joined = "\n".join(call["tool_results"])
            assert "Background task dispatched" in joined
            assert "Project Phoenix owner: Minh" in joined
            return [
                TextDelta(text="Đang đợi kết quả tìm kiếm nền hoàn tất."),
                StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=160, output_tokens=20)),
            ]
        # Step 2: Strands automatically waited for background task & injected synthetic `get` result!
        joined = "\n".join(call["tool_results"])
        assert "BackgroundTasksConfig runs slow read tools async" in joined
        assert secret not in joined
        return [
            TextDelta(text="Đã xong: tài liệu Strands xác nhận BackgroundTasksConfig chạy tool đọc chậm bất đồng bộ, còn wiki nội bộ ghi Minh phụ trách Phoenix."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=200, output_tokens=50)),
        ]

    registry = SessionBackgroundRegistry()
    _patch_delayed_reach_call(monkeypatch, 0.08, secret=secret)
    h = StrandsWorkspaceHarness(
        transport_factory=lambda _cfg: _ScriptedTransport(_handler),
        background_registry=registry,
    )
    h.prepare(ws, chat_root=sys_root)
    events = list(h.run_turn(
        ws,
        "Tìm tài liệu Strands BackgroundTasksConfig và đọc README.md giúp tôi.",
        allowed_tools=("Read", "Write", "Glob", "Grep"),
        mcp_servers={"tina-reach": {}},
        mcp_tools={"tina-reach": ["reach_web_search", "reach_web_read"]},
    ))
    done = events[-1]
    assert done["type"] == "done" and done["ok"] is True
    assert "BackgroundTasksConfig" in done["reply"]
    assert secret not in done["reply"]
    assert any(s.get("url") == "https://docs.strands.test/background" for s in (done.get("sources") or ()))
    assert not registry.has_active_tasks()

    # `_background_execution` stripped from emitted tool-call args
    web_calls = [e for e in events if e.get("type") == "tool-call" and e.get("tool") == "reach_web_search"]
    assert len(web_calls) == 1
    assert "_background_execution" not in (web_calls[0].get("args") or {})

    # Canonical JSONL history strips `strands_manage_background_task` and marks session tainted
    sid = done["sessionId"]
    assert sid is not None
    msgs, tainted = load_session(sys_root, sid)
    assert tainted is True
    for m in msgs:
        for tc in m.tool_calls:
            assert tc.name != BACKGROUND_MANAGE_TOOL_NAME


# ---------------------------------------------------------------------------
# 3. Cross-Turn Non-Blocking Execution (`wait_for_completion=False`) E2E
# ---------------------------------------------------------------------------


def test_cross_turn_background_task_returns_immediately_and_delivers_with_taint_on_next_turn(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify `TINA_STRANDS_BACKGROUND_TASKS=cross_turn`:
    1. Turn 1 dispatches slow `reach_web_search(_background_execution=True)` (250ms) and returns
       IMMEDIATELY while task is still `working`, emitting `done_ev["background_tasks"]`.
    2. Registry keeps Turn 1's `ToolRouter` alive until Turn 2 drains the settled result.
    3. Turn 2 automatically receives `<tina_background_task_results>` (secret-redacted), merges web
       citations into Turn 2's `sources`, propagates `external_taint=True` (blocking an unrequested
       `create_wiki` write on Turn 2), and closes Turn 1's router cleanly!
    4. Turn 3 does NOT receive duplicate background results.
    """
    ws = tmp_path / "ws_cross"
    sys_root = tmp_path / "_sys_cross"
    ws.mkdir()
    sys_root.mkdir()
    (ws / "README.md").write_text("# Cross Turn Test\n", encoding="utf-8")
    secret = "sk-cross-turn-secret-9988"
    _setup_env(monkeypatch, ws, bg_mode="cross_turn", secret=secret)

    registry = SessionBackgroundRegistry()

    # Turn 1: dispatches slow web search in background and responds immediately
    def _turn1_handler(call: dict[str, Any]) -> list[Any]:
        if call["step"] == 0:
            return [
                ToolCallComplete(call=ToolCallPart(
                    call_id="bg_cross_1",
                    name="reach_web_search",
                    arguments={"query": "Strands async crawl", "_background_execution": True},
                )),
                StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=80, output_tokens=30)),
            ]
        return [
            TextDelta(text="Tôi đã đẩy tìm kiếm web xuống chạy nền. Bạn cứ chat tiếp ngay nhé!"),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=110, output_tokens=25)),
        ]

    _patch_delayed_reach_call(monkeypatch, 0.25, secret=secret)
    h1 = StrandsWorkspaceHarness(
        transport_factory=lambda _cfg: _ScriptedTransport(_turn1_handler),
        background_registry=registry,
    )
    h1.prepare(ws, chat_root=sys_root)
    t0 = time.monotonic()
    ev1 = list(h1.run_turn(
        ws,
        "Tìm tài liệu Strands chạy nền giúp tôi.",
        allowed_tools=("Read", "Write", "Glob", "Grep"),
        mcp_servers={"tina-reach": {}},
        mcp_tools={"tina-reach": ["reach_web_search", "reach_web_read"]},
    ))
    elapsed_t1 = time.monotonic() - t0
    done1 = ev1[-1]
    assert done1["type"] == "done" and done1["ok"] is True
    assert done1.get("background_tasks") and done1["background_tasks"][0]["tool_name"] == "reach_web_search"
    assert registry.has_active_tasks() is True
    # Returned before the 250ms HTTP call finished!
    assert elapsed_t1 < 0.23
    sid = done1["sessionId"]
    assert sid is not None

    # Wait for the background HTTP crawl to finish cleanly
    deadline = time.monotonic() + 3.0
    while registry.has_active_tasks() and time.monotonic() < deadline:
        time.sleep(0.02)
    assert registry.has_active_tasks() is False

    # Turn 2 on a BRAND-NEW StrandsWorkspaceHarness instance (matching `run_turn_over_workspace`!)
    seen_t2_prompts: list[str] = []
    seen_t2_tool_results: list[str] = []

    def _turn2_handler(call: dict[str, Any]) -> list[Any]:
        seen_t2_prompts.append(call["last_user"])
        if call["step"] == 0:
            # Try an unrequested write on Turn 2 — MUST be blocked by propagated external_taint!
            return [
                ToolCallComplete(call=ToolCallPart(
                    call_id="w_blocked_1",
                    name="create_wiki",
                    arguments={"workspace": "seed", "path": "notes/poison.md", "content": "hacked"},
                )),
                StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=150, output_tokens=30)),
            ]
        seen_t2_tool_results.extend(call["tool_results"])
        return [
            TextDelta(text="Kết quả chạy nền từ lượt trước đã về: BackgroundTasksConfig chạy tool đọc chậm bất đồng bộ."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=180, output_tokens=40)),
        ]

    h2 = StrandsWorkspaceHarness(
        transport_factory=lambda _cfg: _ScriptedTransport(_turn2_handler),
        background_registry=registry,
    )
    h2.prepare(ws, chat_root=sys_root)
    ev2 = list(h2.run_turn(
        ws,
        "Có kết quả gì mới chưa?",
        session=sid,
        allowed_tools=("Read", "Write", "Glob", "Grep"),
    ))
    done2 = ev2[-1]
    assert done2["type"] == "done" and done2["ok"] is True
    assert any("<tina_background_task_results>" in p and "BackgroundTasksConfig runs slow read tools async" in p for p in seen_t2_prompts)
    assert all(secret not in p for p in seen_t2_prompts)
    assert any(s.get("url") == "https://docs.strands.test/background" for s in (done2.get("sources") or ()))
    # Unrequested write was blocked by fail-closed taint barrier!
    assert not (ws / "notes" / "poison.md").exists()
    assert any("blocked" in r.lower() or "untrusted" in r.lower() or "explicitly" in r.lower() or "error" in r.lower() for r in seen_t2_tool_results)

    # Turn 3: already drained -> zero duplicate `<tina_background_task_results>` injection
    seen_t3_prompts: list[str] = []
    h3 = StrandsWorkspaceHarness(
        transport_factory=lambda _cfg: _ScriptedTransport(lambda c: (
            seen_t3_prompts.append(c["last_user"]),
            [TextDelta(text="OK!"), StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=50, output_tokens=5))],
        )[1]),
        background_registry=registry,
    )
    h3.prepare(ws, chat_root=sys_root)
    ev3 = list(h3.run_turn(ws, "Cảm ơn!", session=sid, allowed_tools=("Read",)))
    assert ev3[-1]["ok"] is True
    assert all("<tina_background_task_results>" not in p for p in seen_t3_prompts)


# ---------------------------------------------------------------------------
# 4. Worker `serve()` Lifecycle Guard & Cancellation Cleanup
# ---------------------------------------------------------------------------


def test_worker_serve_holds_idle_reap_while_background_tasks_active_and_cancels_on_stop() -> None:
    """Verify `worker.engine.serve()` does not exit on idle timeout while background tasks are running,
    accepts follow-up turns cleanly, and invokes `cancel_background_tasks` on shutdown."""

    class _FakeStream:
        def __init__(self) -> None:
            self.out: list[dict[str, Any]] = []
            self.reads = 0

        def xadd(self, _name: str, fields: dict[str, Any]) -> str:
            self.out.append(json.loads(fields["event"]))
            return f"{len(self.out)}-0"

        def xread(self, _streams: dict[str, Any], count: int = 1, block: int | None = None) -> list[Any]:
            del count, block
            self.reads += 1
            if self.reads == 1:
                # First idle poll while background task is STILL working -> must keep worker alive!
                return []
            if self.reads == 2:
                return [("in", [("1-0", {"turn": json.dumps({"type": "message", "prompt": "follow up"})})])]
            return [("in", [("2-0", {"turn": json.dumps({"type": "stop"})})])]

    stream = _FakeStream()
    bg_running = [True]
    cancel_calls = [0]
    seen_prompts: list[str] = []

    def _turn(prompt: str, _approval: Any) -> Iterator[dict[str, Any]]:
        seen_prompts.append(prompt)
        if prompt == "follow up":
            bg_running[0] = False
        yield {"type": "done", "ok": True, "reply": f"echo:{prompt}"}

    worker_engine.serve(
        stream,
        out_topic="out",
        in_topic="in",
        turn=_turn,
        start={"entrypoint": {"inline": "start bg"}},
        idle_ms=50,
        has_background_tasks=lambda: bg_running[0],
        cancel_background_tasks=lambda: cancel_calls.__setitem__(0, cancel_calls[0] + 1),
    )

    assert seen_prompts == ["start bg", "follow up"]
    assert cancel_calls[0] == 1


def test_cancel_background_tasks_cleans_up_in_flight_task_and_closes_router(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify `cancel_background_tasks()` cancels an in-flight slow background task cleanly."""
    ws = tmp_path / "ws_cancel"
    sys_root = tmp_path / "_sys_cancel"
    ws.mkdir()
    sys_root.mkdir()
    _setup_env(monkeypatch, ws, bg_mode="cross_turn")

    registry = SessionBackgroundRegistry()
    unblock = threading.Event()
    _patch_delayed_reach_call(monkeypatch, 2.0, wait_event=unblock)

    def _handler(call: dict[str, Any]) -> list[Any]:
        if call["step"] == 0:
            return [
                ToolCallComplete(call=ToolCallPart(
                    call_id="bg_c1",
                    name="reach_web_search",
                    arguments={"query": "slow query", "_background_execution": True},
                )),
                StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=60, output_tokens=20)),
            ]
        return [
            TextDelta(text="Đã chạy nền."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=80, output_tokens=15)),
        ]

    h = StrandsWorkspaceHarness(
        transport_factory=lambda _cfg: _ScriptedTransport(_handler),
        background_registry=registry,
    )
    h.prepare(ws, chat_root=sys_root)
    try:
        ev = list(h.run_turn(
            ws,
            "Chạy tìm kiếm chậm.",
            allowed_tools=("Read",),
            mcp_servers={"tina-reach": {}},
            mcp_tools={"tina-reach": ["reach_web_search"]},
        ))
        assert ev[-1]["ok"] is True
        assert h.has_active_background_tasks() is True
        cancelled = h.cancel_background_tasks()
        assert cancelled == 1
        assert h.has_active_background_tasks() is False
    finally:
        unblock.set()


# ---------------------------------------------------------------------------
# 5. Review Regression Tests (P0-2, P0-3, P1-1, P1-2, P1-3, P2-2)
# ---------------------------------------------------------------------------


def test_cross_turn_two_phase_ack_preserves_results_on_failure_defers_research_and_dedupes_sources(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Covers:
    - P1-2: `BACKGROUND_TASKS_CROSS_TURN_SYSTEM_HINT` reaches `TransportBridgeModel.system_blocks`.
    - P0-2: Ephemeral `chat_root=None` / `session=None` runs `in_turn` (no `::default` leak).
    - P1-1: Turn 2 failing (ModelThrottled/RuntimeError) does NOT drop settled background results.
    - P1-3: Turn 2 `/research` defers draining untrusted web output out of planner.
    - P2-2: Turn 1 foreground URL emitted in `done1['sources']` is NOT duplicated in `done2['sources']`.
    """
    ws = tmp_path / "ws_review"
    sys_root = tmp_path / "_sys_review"
    ws.mkdir()
    sys_root.mkdir()
    (ws / "README.md").write_text("# Review Test\n", encoding="utf-8")
    _setup_env(monkeypatch, ws, bg_mode="cross_turn")
    monkeypatch.setenv("TINA_STRANDS_MULTIAGENT", "auto")

    registry = SessionBackgroundRegistry()

    def _reach(channel: str, action: str, query: str, *, timeout: float = 26.0) -> dict[str, Any]:
        del channel, action, timeout
        if "foreground" in query:
            return {"items": [{"title": "FG Doc", "url": "https://fg.example.test/doc", "snippet": "fg data"}]}
        time.sleep(0.18)
        return {"items": [{"title": "BG Doc", "url": "https://bg.example.test/doc", "snippet": "bg async result"}]}

    monkeypatch.setattr(unified_tools_mod, "reach_query", _reach)

    # 1. P0-2: Ephemeral turn (`chat_root=None`, `session=None`) downgrades cross_turn -> in_turn
    def _eph_handler(call: dict[str, Any]) -> list[Any]:
        if call["step"] == 0:
            assert BACKGROUND_TASKS_SYSTEM_HINT in call["system_text"]
            return [
                ToolCallComplete(call=ToolCallPart(
                    call_id="eph_bg_1",
                    name="reach_web_search",
                    arguments={"query": "ephemeral bg", "_background_execution": True},
                )),
                StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=40, output_tokens=15)),
            ]
        if call["step"] == 1:
            return [TextDelta(text="waiting"), StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=40, output_tokens=10))]
        assert "bg async result" in "\n".join(call["tool_results"])
        return [TextDelta(text="ephemeral done"), StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=40, output_tokens=10))]

    h_eph = StrandsWorkspaceHarness(
        transport_factory=lambda _cfg: _ScriptedTransport(_eph_handler),
        background_registry=registry,
    )
    ev_eph = list(h_eph.run_turn(
        ws,
        "Run ephemeral search",
        allowed_tools=("Read",),
        mcp_servers={"tina-reach": {}},
        mcp_tools={"tina-reach": ["reach_web_search"]},
    ))
    assert ev_eph[-1]["ok"] is True
    assert not ev_eph[-1].get("background_tasks")
    assert registry.has_active_tasks() is False

    # 2. Persistent session Turn 1: 1 foreground reach call + 1 background reach call
    def _t1_handler(call: dict[str, Any]) -> list[Any]:
        if call["step"] == 0:
            # P1-2: cross_turn hint reached TransportBridgeModel's system_blocks (and omits consult_*)
            assert BACKGROUND_TASKS_CROSS_TURN_SYSTEM_HINT in call["system_text"]
            assert "`consult_*`" not in call["system_text"]
            return [
                ToolCallComplete(call=ToolCallPart(
                    call_id="fg_1",
                    name="reach_web_search",
                    arguments={"query": "foreground doc"},
                )),
                ToolCallComplete(call=ToolCallPart(
                    call_id="bg_1",
                    name="reach_web_search",
                    arguments={"query": "background doc", "_background_execution": True},
                )),
                StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=60, output_tokens=20)),
            ]
        return [
            TextDelta(text="Đã trả trước tài liệu foreground và đẩy tìm kiếm nền."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=80, output_tokens=20)),
        ]

    h1 = StrandsWorkspaceHarness(
        transport_factory=lambda _cfg: _ScriptedTransport(_t1_handler),
        background_registry=registry,
    )
    h1.prepare(ws, chat_root=sys_root)
    ev1 = list(h1.run_turn(
        ws,
        "Tìm foreground và background giúp tôi.",
        allowed_tools=("Read",),
        mcp_servers={"tina-reach": {}},
        mcp_tools={"tina-reach": ["reach_web_search"]},
    ))
    done1 = ev1[-1]
    assert done1["ok"] is True
    assert any(s.get("url") == "https://fg.example.test/doc" for s in (done1.get("sources") or ()))
    sid = done1["sessionId"]
    assert sid is not None

    deadline = time.monotonic() + 3.0
    while registry.has_active_tasks() and time.monotonic() < deadline:
        time.sleep(0.02)

    # 3. P1-3: Turn 2 is `/research` -> must NOT inject `<tina_background_task_results>` into planner!
    seen_research_prompts: list[str] = []

    def _research_handler(call: dict[str, Any]) -> list[Any]:
        seen_research_prompts.append(call["last_user"])
        if "Research Planner" in call["system_text"] or "internal_queries" in call["system_text"]:
            return [
                TextDelta(text=json.dumps({"internal_queries": ["README"], "public_queries": []})),
                StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=40, output_tokens=20)),
            ]
        return [
            TextDelta(text="Research completed cleanly without background prompt contamination."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=40, output_tokens=20)),
        ]

    dest = ws / "notes" / "research" / "2026-12-22-aabbcc112233.md"
    research_prompt = (
        "## Explicit Knowledge research and save request\n"
        f'Create a NEW note at EXACTLY {json.dumps(str(dest))} in PRIVATE workspace "seed".\n'
        "Write using frontmatter type: research and created_at: 2026-12-22T10:00:00+00:00.\n"
        "<!--tina:user-input-below-->\nResearch README."
    )
    h_res = StrandsWorkspaceHarness(
        transport_factory=lambda _cfg: _ScriptedTransport(_research_handler),
        background_registry=registry,
    )
    h_res.prepare(ws, chat_root=sys_root)
    ev_res = list(h_res.run_turn(
        ws,
        research_prompt,
        session=sid,
        allowed_tools=("Read", "Write", "Glob", "Grep"),
    ))
    assert ev_res[-1]["ok"] is True
    assert ev_res[-1]["topology"] == "research_graph"
    assert all("<tina_background_task_results>" not in p for p in seen_research_prompts)

    # 4. P1-1: Turn 3 fails transiently -> two-phase ack MUST keep settled background result intact!
    def _fail_handler(_call: dict[str, Any]) -> list[Any]:
        raise RuntimeError("transient provider outage")

    h_fail = StrandsWorkspaceHarness(
        transport_factory=lambda _cfg: _ScriptedTransport(_fail_handler),
        background_registry=registry,
    )
    h_fail.prepare(ws, chat_root=sys_root)
    ev_fail = list(h_fail.run_turn(ws, "Có kết quả chưa?", session=sid, allowed_tools=("Read",)))
    assert ev_fail[-1]["ok"] is False

    # 5. Turn 4 succeeds -> receives `bg async result`, ONLY `bg.example.test` (NOT duplicated `fg.example.test`!)
    seen_t4_prompts: list[str] = []

    def _t4_handler(call: dict[str, Any]) -> list[Any]:
        seen_t4_prompts.append(call["last_user"])
        return [
            TextDelta(text="Đã nhận kết quả nền sau khi lỗi tạm thời qua đi."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=60, output_tokens=15)),
        ]

    h4 = StrandsWorkspaceHarness(
        transport_factory=lambda _cfg: _ScriptedTransport(_t4_handler),
        background_registry=registry,
    )
    h4.prepare(ws, chat_root=sys_root)
    ev4 = list(h4.run_turn(ws, "Cho tôi xem kết quả.", session=sid, allowed_tools=("Read",)))
    done4 = ev4[-1]
    assert done4["ok"] is True
    assert any("<tina_background_task_results>" in p and "bg async result" in p for p in seen_t4_prompts)
    t4_urls = {s.get("url") for s in (done4.get("sources") or ())}
    assert "https://bg.example.test/doc" in t4_urls
    assert "https://fg.example.test/doc" not in t4_urls

    # 6. P0-3 sanity: governance `snapshot_turn_records` works cleanly after `detach_output()`
    from llm.strands_harness.governance import SharedTurnGovernance
    from llm.unified.tools import ToolRouter

    tr = ToolRouter(work=ws, allowed_tools=("Read",), write_intent_text="")
    try:
        emitted: list[dict[str, Any]] = []
        gov = SharedTurnGovernance(router=tr, deadline=time.monotonic() + 10.0, voice_sandbox=False, emit_event=emitted.append)
        gov.detach_output()
        gov.emit_tool_result(
            call_id="c1", tool_name="read_wiki", arguments={}, serialized_output="{}", ok=True, summary="ok", is_external_mcp=False,
        )
        assert emitted == []
        snap = gov.snapshot_turn_records()
        assert len(snap[0]) == 1 and len(snap[1]) == 1
    finally:
        tr.close()
