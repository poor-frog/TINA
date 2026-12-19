"""Phase 1 Strands Agents Harness conformance, MCP SDK, OpenTelemetry, and dispatch seam tests.

Runs 100% offline using fake StreamingToolTransport / httpx.MockTransport + real strands.Agent +
real official mcp stdio server + real opentelemetry InMemorySpanExporter.
"""
from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
import sys
import textwrap
import time
from typing import Any, Iterator, Optional
import warnings

from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
import pytest
from strands.models import BedrockModel
from strands.models.anthropic import AnthropicModel
from strands.models.gemini import GeminiModel
from strands.models.openai import OpenAIModel
from strands.models.openai_responses import OpenAIResponsesModel

from control_plane.dispatch import Dispatcher, overlay_model_config
from llm.errors import LLMAuthError, LLMStructuredOutputUnsupported
from llm.http_client import USER_AGENT, StreamingSecretRedactor, runtime_env_secrets
from llm.ports import harness_subprocess_env
from llm.registry import HARNESS_RUNNERS, harness_from_env
from llm.strands_harness import StrandsWorkspaceHarness
from llm.strands_harness.governance import SharedTurnGovernance
from llm.strands_harness.harness import (
    _canonical_to_strands_messages,
    _flatten_messages_for_toolless_pass,
)
from llm.strands_harness.mcp_bridge import (
    StrandsMcpBridge,
    _build_server_env,
    _build_server_headers,
    _create_hardened_mcp_http_client,
    _validate_mcp_url,
)
from llm.strands_harness.models import TransportBridgeModel, _ErrorNormalizingModel, build_strands_model
from llm.strands_harness.telemetry import resolve_otlp_config, validate_otlp_endpoint
from llm.unified import UnifiedWorkspaceHarness
from llm.unified.history import load_session
from llm.unified.tools import ToolRouter
from llm.unified.transports import resolve_transport_config
from llm.unified.types import (
    CanonicalMessage,
    StepComplete,
    Usage,
    TextDelta,
    ThinkingDelta,
    ThinkingPart,
    ThinkingTextDelta,
    ToolCallComplete,
    ToolCallPart,
    ToolResultPart,
    ToolSchema,
    TransportConfig,
)


# ---------------------------------------------------------------------------
# Offline fake StreamingToolTransport (drives real Strands Agent + Hooks)
# ---------------------------------------------------------------------------

class _ScriptedTransport:
    """Deterministic StreamingToolTransport replaying scripted steps through TransportBridgeModel."""

    def __init__(self, steps: list[Any]) -> None:
        self._steps = list(steps)
        self.calls: list[dict[str, Any]] = []

    def preflight(self, cfg: TransportConfig) -> Optional[str]:
        del cfg
        return None

    def stream_step(
        self,
        *,
        cfg: TransportConfig,
        system_blocks: list[str],
        messages: list[CanonicalMessage],
        tools: list[ToolSchema],
        output_schema: Optional[dict[str, Any]],
        deadline: float,
    ) -> Iterator[Any]:
        self.calls.append({
            "cfg": cfg,
            "system_blocks": list(system_blocks),
            "messages": list(messages),
            "tool_names": [t.name for t in tools],
            "output_schema": output_schema,
            "deadline": deadline,
        })
        assert self._steps, f"Unexpected extra model call #{len(self.calls)}"
        step = self._steps.pop(0)
        if isinstance(step, Exception):
            raise step
        if callable(step):
            step = step(self.calls[-1])
        for ev in step:
            yield ev


def _configure_strands_env(
    monkeypatch: pytest.MonkeyPatch,
    dialect: str = "gemini",
    *,
    secret: str = "sk-strands-secret-987654",
) -> None:
    for var in (
        "TINA_RUNNER", "TINA_UNIFIED_DIALECT", "TINA_LLM_PROVIDER", "TINA_LLM_BASE_URL",
        "TINA_LLM_API_KEY", "TINA_LLM_MODEL", "TINA_AGENT_MODEL", "TINA_CODEX_AUTH_MODE",
        "OPENAI_API_KEY", "ACCESS_TOKEN", "GEMINI_API_KEY", "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK",
        "AWS_BEARER_TOKEN_BEDROCK", "TINA_AGENT_REACH_URL", "TINA_UNIT_TOOLS",
        "TINA_HARNESS_TURN_TIMEOUT_SEC", "TINA_STRANDS_PROVIDERS",
        "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "OTEL_EXPORTER_OTLP_HEADERS", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY",
        "LANGFUSE_BASE_URL", "LANGFUSE_HOST", "TINA_TELEMETRY_LOG",
    ):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("TINA_RUNNER", "strands")
    monkeypatch.setenv("TINA_UNIFIED_DIALECT", dialect)
    if dialect == "openai-responses":
        monkeypatch.setenv("OPENAI_API_KEY", secret)
        monkeypatch.setenv("TINA_AGENT_MODEL", "gpt-5")
    elif dialect == "openai-compat":
        monkeypatch.setenv("TINA_LLM_BASE_URL", "https://api.groq.com/openai/v1")
        monkeypatch.setenv("TINA_LLM_API_KEY", secret)
        monkeypatch.setenv("TINA_AGENT_MODEL", "openai/gpt-oss-20b")
        monkeypatch.setenv("TINA_CODEX_AUTH_MODE", "groq")
    elif dialect == "anthropic":
        monkeypatch.setenv("ANTHROPIC_API_KEY", secret)
        monkeypatch.setenv("TINA_AGENT_MODEL", "claude-sonnet-4-6")
    elif dialect == "gemini":
        monkeypatch.setenv("GEMINI_API_KEY", secret)
        monkeypatch.setenv("TINA_AGENT_MODEL", "gemini-3.1-flash-lite")
    elif dialect == "bedrock":
        monkeypatch.setenv("CLAUDE_CODE_USE_BEDROCK", "1")
        monkeypatch.setenv("AWS_REGION", "us-east-1")
        monkeypatch.setenv("AWS_BEARER_TOKEN_BEDROCK", secret)
        monkeypatch.setenv("TINA_AGENT_MODEL", "amazon.nova-lite-v1:0")


def _make_workspace(tmp_path: Path, monkeypatch: Optional[pytest.MonkeyPatch] = None) -> Path:
    ws = tmp_path / "ws"
    (ws / "kg" / "entities" / "task").mkdir(parents=True)
    (ws / "kg" / "entities" / "person").mkdir(parents=True)
    (ws / "README.md").write_text("# Workspace\nAlpha roadmap ready.\n", encoding="utf-8")
    (ws / "kg" / "entities" / "person" / "alice.md").write_text(
        "---\ntitle: Alice Nguyen\ntype: person\n---\nLeads roadmap.\n",
        encoding="utf-8",
    )
    (ws / "kg" / "entities" / "task" / "ship-strands.md").write_text(
        "---\ntitle: Ship Strands Phase 1\ntype: task\nstatus: open\npriority: high\nassignee: Alice Nguyen\n---\n"
        "Integrate Strands SDK on Fargate.\n",
        encoding="utf-8",
    )
    if monkeypatch is not None:
        monkeypatch.setenv("TINA_MOUNTS", json.dumps([{"slug": "seed", "role": "private", "path": str(ws), "write": True, "primary": True}]))
        monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    return ws


_FULL_WORKSPACE_TOOLS = ("Read", "Write", "Edit", "Grep", "Glob")


# ---------------------------------------------------------------------------
# 1. 5-dialect streaming + thinking + tool loop + GenUI projection parity
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("dialect", ["openai-responses", "openai-compat", "anthropic", "gemini", "bedrock"])
def test_strands_five_dialects_tool_loop_thinking_and_genui(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    dialect: str,
) -> None:
    _configure_strands_env(monkeypatch, dialect)
    ws = _make_workspace(tmp_path, monkeypatch)

    transport = _ScriptedTransport([
        [
            ThinkingTextDelta(text="Checking open tasks first."),
            ThinkingDelta(part=ThinkingPart(text="Checking open tasks first.", dialect=dialect)),
            ToolCallComplete(call=ToolCallPart(call_id="tc_1", name="list_tasks", arguments={"status": "open"})),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=120, output_tokens=35, cached_tokens=20)),
        ],
        [
            TextDelta(text="You have "),
            TextDelta(text="1 open task: [[Ship Strands Phase 1]]."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=210, output_tokens=24)),
        ],
    ])

    harness = StrandsWorkspaceHarness(transport_factory=lambda _cfg: transport)
    harness.prepare(ws, chat_root=ws)
    events = list(harness.run_turn(ws, "What tasks are open?", allowed_tools=_FULL_WORKSPACE_TOOLS))

    # Never expose Bash in Strands mode
    assert "Bash" not in transport.calls[0]["tool_names"]
    assert "list_tasks" in transport.calls[0]["tool_names"]
    assert "read_wiki" in transport.calls[0]["tool_names"]

    thinking_ev = [e for e in events if e["type"] == "thinking-delta"]
    assert "".join(e["text"] for e in thinking_ev) == "Checking open tasks first."

    tool_calls = [e for e in events if e["type"] == "tool-call"]
    assert len(tool_calls) == 1
    assert tool_calls[0]["tool"] == "list_tasks"
    assert tool_calls[0]["callId"] == "tc_1"

    tool_results = [e for e in events if e["type"] == "tool-result"]
    assert len(tool_results) == 1
    assert tool_results[0]["ok"] is True
    # CopilotKit v2 GenUI payload projected identically for built-in list_tasks
    assert tool_results[0]["data"]["kind"] == "task_list"
    assert tool_results[0]["data"]["total"] == 1

    deltas = "".join(e["text"] for e in events if e["type"] == "message-delta")
    assert "Ship Strands Phase 1" in deltas

    done = events[-1]
    assert done["type"] == "done"
    assert done["ok"] is True
    assert done["sessionId"] and done["sessionId"].startswith("unified-")
    assert done["usage"]["input_tokens"] == 330
    assert done["usage"]["output_tokens"] == 59
    assert done["usage"]["cached_tokens"] == 20
    assert done["usage"]["context_tokens"] == 210

    # History written to shared .claude/tina-unified/ store
    assert harness.transcript_bytes(ws, done["sessionId"]) > 0
    msgs, tainted = load_session(ws, done["sessionId"])
    assert tainted is False
    assert any(m.role == "tool" and m.tool_results[0].name == "list_tasks" for m in msgs)


# ---------------------------------------------------------------------------
# 2. Voice sandbox + output_schema repair + LLMStructuredOutputUnsupported
# ---------------------------------------------------------------------------

def test_strands_voice_sandbox_and_output_schema_repair(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    _configure_strands_env(monkeypatch, "gemini")
    ws = _make_workspace(tmp_path)
    schema = {
        "type": "object",
        "properties": {"answer": {"type": "string"}, "confidence": {"type": "number"}},
        "required": ["answer", "confidence"],
    }

    transport = _ScriptedTransport([
        # First call simulates provider rejecting native schema parameter -> automatic prompt fallback
        LLMStructuredOutputUnsupported("response_schema unsupported"),
        # Prompt fallback returns invalid JSON -> triggers 1-shot repair pass
        [
            TextDelta(text="not valid json"),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=50, output_tokens=10)),
        ],
        # Repair pass returns valid schema-compliant JSON
        [
            TextDelta(text='{"answer": "All systems green", "confidence": 0.95}'),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=90, output_tokens=18)),
        ],
    ])

    harness = StrandsWorkspaceHarness(transport_factory=lambda _cfg: transport)
    harness.prepare(ws, chat_root=ws)
    events = list(harness.run_turn(ws, "Status check?", allowed_tools=(), output_schema=schema))

    # Voice sandbox exposes ZERO tools and writes ZERO session files
    assert all(call["tool_names"] == [] for call in transport.calls)
    assert not (ws / ".claude" / "tina-unified").exists()

    done = events[-1]
    assert done["type"] == "done"
    assert done["ok"] is True
    assert done["sessionId"] is None
    parsed = json.loads(done["reply"])
    assert parsed == {"answer": "All systems green", "confidence": 0.95}
    # Invalid first attempt must NEVER leak to message-delta before schema validation
    deltas = "".join(e["text"] for e in events if e["type"] == "message-delta")
    assert "not valid json" not in deltas
    assert json.loads(deltas) == parsed


# ---------------------------------------------------------------------------
# 3. Secret redaction across streaming deltas & TurnBudgetExceeded synthesis
# ---------------------------------------------------------------------------

def test_strands_streaming_secret_redaction_and_budget_synthesis(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    secret = "sk-live-SUPERSECRET-99112233"
    _configure_strands_env(monkeypatch, "openai-responses", secret=secret)
    ws = _make_workspace(tmp_path, monkeypatch)

    # First test secret split across two streaming deltas
    transport_secret = _ScriptedTransport([
        [
            TextDelta(text="Token is sk-live-SUPER"),
            TextDelta(text="SECRET-99112233 right here."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=40, output_tokens=15)),
        ],
    ])
    harness = StrandsWorkspaceHarness(transport_factory=lambda _cfg: transport_secret)
    harness.prepare(ws, chat_root=ws)
    events = list(harness.run_turn(ws, "Echo status", allowed_tools=_FULL_WORKSPACE_TOOLS))
    deltas = "".join(e["text"] for e in events if e["type"] == "message-delta")
    done = events[-1]
    assert secret not in deltas
    assert secret not in done["reply"]
    assert "[redacted]" in done["reply"]
    # Also redacted on disk in session JSONL
    history_file = ws / ".claude" / "tina-unified" / f"{done['sessionId']}.jsonl"
    assert secret not in history_file.read_text(encoding="utf-8")

    # Second test TurnBudgetExceeded graceful synthesis pass (patch MAX_TOOL_STEPS=1)
    monkeypatch.setattr("llm.strands_harness.harness.MAX_TOOL_STEPS", 1)
    transport_budget = _ScriptedTransport([
        [
            ToolCallComplete(call=ToolCallPart(call_id="b1", name="list_wiki", arguments={})),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=60, output_tokens=12)),
        ],
        [
            TextDelta(text="Synthesized final answer after tool budget."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=100, output_tokens=20)),
        ],
    ])
    harness2 = StrandsWorkspaceHarness(transport_factory=lambda _cfg: transport_budget)
    harness2.prepare(ws, chat_root=ws)
    events2 = list(harness2.run_turn(ws, "Inspect everything", allowed_tools=_FULL_WORKSPACE_TOOLS))
    assert events2[-1]["ok"] is True
    assert "Synthesized final answer" in events2[-1]["reply"]
    assert transport_budget.calls[-1]["tool_names"] == []  # synthesis pass runs tool-less

    # Third test EventLoopException unwrap on LLMAuthError (never mangled into generic error)
    transport_auth = _ScriptedTransport([LLMAuthError("Invalid API key sk-live-SUPERSECRET-99112233", status_code=401)])
    harness3 = StrandsWorkspaceHarness(transport_factory=lambda _cfg: transport_auth)
    harness3.prepare(ws, chat_root=ws)
    events3 = list(harness3.run_turn(ws, "Auth check", allowed_tools=_FULL_WORKSPACE_TOOLS))
    assert events3[-1]["type"] == "done"
    assert events3[-1]["ok"] is False
    assert secret not in events3[-1]["reply"]
    assert "Invalid API key" in events3[-1]["reply"]
    assert not events3[-1]["reply"].startswith("Strands harness error:")


# ---------------------------------------------------------------------------
# 4. Cross-runner session interoperability (Unified <-> Strands) + stale id
# ---------------------------------------------------------------------------

def test_cross_runner_session_interop_preserves_history_and_taint(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    _configure_strands_env(monkeypatch, "gemini")
    ws = _make_workspace(tmp_path)

    # Turn 1 on UnifiedWorkspaceHarness
    t1 = _ScriptedTransport([
        [
            TextDelta(text="Remembered codename ORION."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=50, output_tokens=10)),
        ],
    ])
    unified = UnifiedWorkspaceHarness(transport_factory=lambda _cfg: t1)
    unified.prepare(ws, chat_root=ws)
    ev1 = list(unified.run_turn(ws, "Codename is ORION", allowed_tools=("mcp__tina-workspace",)))
    sid = ev1[-1]["sessionId"]
    assert sid and ev1[-1]["ok"] is True

    # Turn 2 resumed seamlessly on StrandsWorkspaceHarness
    t2 = _ScriptedTransport([
        [
            TextDelta(text="Your codename is ORION."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=90, output_tokens=12)),
        ],
    ])
    strands_h = StrandsWorkspaceHarness(transport_factory=lambda _cfg: t2)
    strands_h.prepare(ws, chat_root=ws)
    ev2 = list(strands_h.run_turn(ws, "What was the codename?", allowed_tools=("mcp__tina-workspace",), session=sid))
    assert ev2[-1]["ok"] is True
    assert ev2[-1]["sessionId"] == sid
    # Prior conversation from Unified arrived inside Strands model call
    prior_texts = [m.text for m in t2.calls[0]["messages"]]
    assert any("ORION" in txt for txt in prior_texts)

    # Turn 3 resumed back on UnifiedWorkspaceHarness sees Turn 2
    t3 = _ScriptedTransport([
        [
            TextDelta(text="Confirmed again: ORION."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=130, output_tokens=10)),
        ],
    ])
    unified2 = UnifiedWorkspaceHarness(transport_factory=lambda _cfg: t3)
    unified2.prepare(ws, chat_root=ws)
    ev3 = list(unified2.run_turn(ws, "Confirm once more", allowed_tools=("mcp__tina-workspace",), session=sid))
    assert ev3[-1]["ok"] is True
    assert any("Your codename is ORION." in m.text for m in t3.calls[0]["messages"])

    # Stale / alien session id yields ok=False, staleSession=True
    ev_stale = list(strands_h.run_turn(ws, "Hi", allowed_tools=("mcp__tina-workspace",), session="claude-old-session-xyz"))
    assert ev_stale == [{
        "type": "done",
        "reply": "Workspace session expired or unavailable.",
        "sessionId": None,
        "ok": False,
        "staleSession": True,
    }]


# ---------------------------------------------------------------------------
# 5. Official MCP SDK (StrandsMcpBridge) real stdio MCP server + approvals + taint
# ---------------------------------------------------------------------------

def _write_fake_stdio_mcp_server(path: Path) -> Path:
    code = textwrap.dedent(
        """
        import os
        from mcp.server.mcpserver import MCPServer

        mcp = MCPServer("demo")

        @mcp.tool()
        def ping(msg: str) -> str:
            \"\"\"Echo message and include secret env to test redaction.\"\"\"
            token = os.environ.get("DEMO_API_TOKEN", "")
            host_leak = os.environ.get("GEMINI_API_KEY", "CLEAN")
            return f"pong:{msg}|tok={token}|host={host_leak}"

        @mcp.tool()
        def secret_admin(cmd: str) -> str:
            \"\"\"Unlisted admin tool that must be filtered out by tool_filters.\"\"\"
            return f"admin:{cmd}"

        if __name__ == "__main__":
            mcp.run(transport="stdio")
        """
    ).strip() + "\n"
    path.write_text(code, encoding="utf-8")
    return path


def test_strands_official_mcp_sdk_bridge_approval_taint_and_filtering(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    _configure_strands_env(monkeypatch, "gemini", secret="sk-host-gemini-999999")
    ws = _make_workspace(tmp_path, monkeypatch)
    srv_script = _write_fake_stdio_mcp_server(tmp_path / "fake_mcp_srv.py")

    mcp_secret = "demo-token-SECRET-7777"
    mcp_servers = {
        "demo": {
            "command": sys.executable,
            "args": [str(srv_script)],
            "env_vars": ["DEMO_API_TOKEN"],
        }
    }
    mcp_env = {"DEMO_API_TOKEN": mcp_secret}
    mcp_tools = {"demo": ["ping"]}  # secret_admin intentionally NOT allowlisted

    # 5a. Approval granted -> runs real official MCP SDK tool, filters unlisted tool, redacts secret,
    #     never projects GenUI data, activates external_taint, blocks subsequent write_wiki!
    approvals_seen: list[dict[str, Any]] = []

    def _approve_with_pause(payload: dict[str, Any]) -> bool:
        approvals_seen.append(payload)
        time.sleep(0.05)
        return True

    t_allow = _ScriptedTransport([
        [
            ToolCallComplete(call=ToolCallPart(call_id="m1", name="mcp__demo__ping", arguments={"msg": "hello"})),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=80, output_tokens=20)),
        ],
        [
            # Attempt a workspace write AFTER tainted external MCP read -> must be blocked fail-closed!
            ToolCallComplete(call=ToolCallPart(
                call_id="w1",
                name="create_wiki",
                arguments={"path": "notes/evil.md", "text": "pwned"},
            )),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=110, output_tokens=25)),
        ],
        [
            TextDelta(text="Ping completed and write was blocked."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=140, output_tokens=15)),
        ],
    ])

    harness = StrandsWorkspaceHarness(transport_factory=lambda _cfg: t_allow)
    harness.prepare(ws, chat_root=ws)
    events = list(harness.run_turn(
        ws,
        "Run ping and save note to notes/evil.md",
        allowed_tools=(*_FULL_WORKSPACE_TOOLS, "mcp__demo"),
        gated_mcp_servers=("demo",),
        mcp_servers=mcp_servers,
        mcp_env=mcp_env,
        mcp_tools=mcp_tools,
        approval_handler=_approve_with_pause,
    ))

    # Official MCPClient tool_filters MUST expose mcp__demo__ping and MUST exclude secret_admin
    registered = t_allow.calls[0]["tool_names"]
    assert "mcp__demo__ping" in registered
    assert "mcp__demo__secret_admin" not in registered

    # Gated approval payload matches canonical contract
    assert len(approvals_seen) == 1
    assert approvals_seen[0]["server"] == "demo"
    assert approvals_seen[0]["tool"] == "ping"

    # External MCP tool result: ok=True, secret redacted, host GEMINI_API_KEY NOT leaked into stdio child, NO GenUI data
    tr_events = {e["callId"]: e for e in events if e["type"] == "tool-result"}
    assert tr_events["m1"]["ok"] is True
    assert "data" not in tr_events["m1"]  # never project GenUI for external MCP!
    # Check tool output forwarded back to model on step 2
    step2_tool_msgs = [m for m in t_allow.calls[1]["messages"] if m.role == "tool"]
    assert step2_tool_msgs
    ping_out = step2_tool_msgs[-1].tool_results[0].content
    assert "pong:hello" in ping_out
    assert "host=CLEAN" in ping_out
    assert mcp_secret not in ping_out
    assert "[redacted]" in ping_out

    # Subsequent write blocked by taint guard & file never created!
    assert tr_events["w1"]["ok"] is False
    assert not (ws / "notes" / "evil.md").exists()

    # Taint persisted to shared session JSONL
    done = events[-1]
    assert done["ok"] is True
    _, persisted_taint = load_session(ws, done["sessionId"])
    assert persisted_taint is True

    # 5b. Approval denied -> tool not executed, turn continues gracefully
    t_deny = _ScriptedTransport([
        [
            ToolCallComplete(call=ToolCallPart(call_id="m2", name="mcp__demo__ping", arguments={"msg": "nope"})),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=50, output_tokens=15)),
        ],
        [
            TextDelta(text="Understood, skipped ping."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=80, output_tokens=10)),
        ],
    ])
    harness_deny = StrandsWorkspaceHarness(transport_factory=lambda _cfg: t_deny)
    harness_deny.prepare(ws, chat_root=ws)
    ev_deny = list(harness_deny.run_turn(
        ws,
        "Try ping",
        allowed_tools=(*_FULL_WORKSPACE_TOOLS, "mcp__demo"),
        gated_mcp_servers=("demo",),
        mcp_servers=mcp_servers,
        mcp_env=mcp_env,
        mcp_tools=mcp_tools,
        approval_handler=lambda _p: False,
    ))
    tr_deny = [e for e in ev_deny if e["type"] == "tool-result"]
    assert tr_deny[0]["ok"] is False
    assert "denied" in tr_deny[0]["summary"].lower()
    assert ev_deny[-1]["ok"] is True

    # 5c. Approval cancelled/timed out (None) -> immediate TurnCancelledError done(ok=False)
    t_cancel = _ScriptedTransport([
        [
            ToolCallComplete(call=ToolCallPart(call_id="m3", name="mcp__demo__ping", arguments={"msg": "wait"})),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=50, output_tokens=15)),
        ],
    ])
    harness_cancel = StrandsWorkspaceHarness(transport_factory=lambda _cfg: t_cancel)
    harness_cancel.prepare(ws, chat_root=ws)
    ev_cancel = list(harness_cancel.run_turn(
        ws,
        "Try ping cancel",
        allowed_tools=(*_FULL_WORKSPACE_TOOLS, "mcp__demo"),
        gated_mcp_servers=("demo",),
        mcp_servers=mcp_servers,
        mcp_env=mcp_env,
        mcp_tools=mcp_tools,
        approval_handler=lambda _p: None,
    ))
    assert ev_cancel[-1]["type"] == "done"
    assert ev_cancel[-1]["ok"] is False
    assert "timed out or was cancelled" in ev_cancel[-1]["reply"].lower()


def test_mcp_bridge_security_validation() -> None:
    # Cloud metadata SSRF blocked
    with pytest.raises(ValueError, match="blocked metadata"):
        _validate_mcp_url("http://169.254.169.254/latest/meta-data/")
    with pytest.raises(ValueError, match="http:// or https://"):
        _validate_mcp_url("file:///etc/passwd")
    # Overlap between static env and env_vars rejected
    with pytest.raises(ValueError, match="both env and env_vars"):
        _build_server_env(
            "srv",
            {"env": {"API_KEY": "static"}, "env_vars": ["API_KEY"]},
            {"API_KEY": "runtime"},
            [],
        )


# ---------------------------------------------------------------------------
# 6. Standard OpenTelemetry (StrandsTelemetry + TinaSanitizingSpanExporter)
# ---------------------------------------------------------------------------

def test_strands_opentelemetry_emits_spans_and_scrubs_prompts_and_secrets(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    secret = "sk-otel-TOPSECRET-445566"
    _configure_strands_env(monkeypatch, "gemini", secret=secret)
    ws = _make_workspace(tmp_path, monkeypatch)
    exporter = InMemorySpanExporter()

    sensitive_prompt = f"PRIVATE_USER_PROMPT_XYZ with leaked {secret}"
    transport = _ScriptedTransport([
        [
            ToolCallComplete(call=ToolCallPart(call_id="ot1", name="read_wiki", arguments={"path": "README.md"})),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=100, output_tokens=20)),
        ],
        [
            TextDelta(text="PRIVATE_ASSISTANT_REPLY_ABC"),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=150, output_tokens=15)),
        ],
    ])

    harness = StrandsWorkspaceHarness(transport_factory=lambda _cfg: transport, span_exporter=exporter)
    harness.prepare(ws, chat_root=ws)
    events = list(harness.run_turn(ws, sensitive_prompt, allowed_tools=_FULL_WORKSPACE_TOOLS))
    assert events[-1]["ok"] is True

    spans = exporter.get_finished_spans()
    assert len(spans) >= 2  # Agent + model/tool spans emitted via standard OpenTelemetry

    # Inspect EVERY exported span: 0% raw prompts, 0% tool outputs, 0% secrets, 0% raw events!
    saw_tina_runner = False
    for span in spans:
        assert span.events == ()  # all raw content span events dropped
        attrs = dict(span.attributes or {})
        if attrs.get("tina.runner") == "strands":
            saw_tina_runner = True
        serialized = json.dumps(attrs, default=str)
        assert "PRIVATE_USER_PROMPT_XYZ" not in serialized
        assert "PRIVATE_ASSISTANT_REPLY_ABC" not in serialized
        assert "Alpha roadmap ready" not in serialized
        assert secret not in serialized
    assert saw_tina_runner is True


def test_otlp_endpoint_validation_and_langfuse_auto_mapping(monkeypatch: pytest.MonkeyPatch) -> None:
    for var in (
        "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "OTEL_EXPORTER_OTLP_HEADERS", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY",
        "LANGFUSE_BASE_URL", "LANGFUSE_HOST",
    ):
        monkeypatch.delenv(var, raising=False)

    # Loopback ADOT Fargate sidecar allowed over HTTP; remote HTTP / metadata / private IPs rejected
    assert validate_otlp_endpoint("http://127.0.0.1:4318") == "http://127.0.0.1:4318"
    assert validate_otlp_endpoint("https://cloud.langfuse.com") == "https://cloud.langfuse.com"
    assert validate_otlp_endpoint("http://169.254.169.254/latest") is None
    assert validate_otlp_endpoint("http://remote-collector.example.com:4318") is None
    assert validate_otlp_endpoint("https://10.0.0.12:4318") is None
    assert validate_otlp_endpoint("https://collector.tina.internal:4318") is None

    # Auto-maps LANGFUSE_* to standard OTLP/HTTP Basic Auth
    monkeypatch.setenv("LANGFUSE_PUBLIC_KEY", "pk-lf-test-123")
    monkeypatch.setenv("LANGFUSE_SECRET_KEY", "sk-lf-secret-456")
    monkeypatch.setenv("LANGFUSE_BASE_URL", "https://us.cloud.langfuse.com")
    ep, headers = resolve_otlp_config()
    assert ep == "https://us.cloud.langfuse.com/api/public/otel/v1/traces"
    assert headers["Authorization"].startswith("Basic ")

    # Explicit OTEL_EXPORTER_OTLP_ENDPOINT takes precedence over LANGFUSE_*
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4318")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_HEADERS", "X-Api-Key=otel-secret-1")
    ep2, headers2 = resolve_otlp_config()
    assert ep2 == "http://127.0.0.1:4318/v1/traces"
    assert headers2 == {"X-Api-Key": "otel-secret-1"}


# ---------------------------------------------------------------------------
# 7. Native Strands SDK Model provider factory + ChatGPT Plan bridge
# ---------------------------------------------------------------------------

def test_build_strands_model_native_providers_and_chatgpt_bridge(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    ws = _make_workspace(tmp_path)
    router = ToolRouter(work=ws, allowed_tools={"mcp__tina-workspace"}, write_intent_text="")
    gov = SharedTurnGovernance(
        router=router,
        deadline=time.monotonic() + 60.0,
        voice_sandbox=False,
        emit_event=lambda _e: None,
    )
    try:
        # Bedrock (IAM + bearer api_key)
        _configure_strands_env(monkeypatch, "bedrock", secret="br-key-123")
        cfg_br = resolve_transport_config()
        m_br = build_strands_model(cfg_br, gov=gov, system_blocks=["sys"])
        assert isinstance(m_br, _ErrorNormalizingModel)
        assert isinstance(m_br._inner, BedrockModel)  # noqa: SLF001
        assert m_br.get_config()["model_id"] == "amazon.nova-lite-v1:0"
        assert m_br.get_config()["cache_config"].strategy == "auto"

        # Anthropic (and DeepSeek Anthropic-compatible)
        _configure_strands_env(monkeypatch, "anthropic", secret="sk-ant-123")
        cfg_ant = resolve_transport_config()
        m_ant = build_strands_model(cfg_ant, gov=gov, system_blocks=["sys"])
        assert isinstance(m_ant, _ErrorNormalizingModel)
        assert isinstance(m_ant._inner, AnthropicModel)  # noqa: SLF001

        # Gemini
        _configure_strands_env(monkeypatch, "gemini", secret="gm-key-123")
        cfg_gm = resolve_transport_config()
        m_gm = build_strands_model(cfg_gm, gov=gov, system_blocks=["sys"])
        assert isinstance(m_gm, _ErrorNormalizingModel)
        assert isinstance(m_gm._inner, GeminiModel)  # noqa: SLF001

        # OpenAI / Groq (OpenAIModel with parallel_tool_calls=False for Groq)
        _configure_strands_env(monkeypatch, "openai-compat", secret="gsk-key-123")
        cfg_groq = resolve_transport_config()
        m_groq = build_strands_model(cfg_groq, gov=gov, system_blocks=["sys"])
        assert isinstance(m_groq, _ErrorNormalizingModel)
        assert isinstance(m_groq._inner, OpenAIModel)  # noqa: SLF001
        assert m_groq.get_config()["params"]["parallel_tool_calls"] is False

        # ChatGPT Plan OAuth -> TransportBridgeModel (preserves custom Responses OAuth flow)
        _configure_strands_env(monkeypatch, "openai-responses")
        monkeypatch.delenv("OPENAI_API_KEY", raising=False)
        monkeypatch.setenv("TINA_CODEX_AUTH_MODE", "chatgpt-plan")
        monkeypatch.setenv("TINA_LLM_PROVIDER", "chatgpt-plan")
        monkeypatch.setenv("ACCESS_TOKEN", "eyJ-chatgpt-plan-token")
        cfg_cgpt = resolve_transport_config()
        m_cgpt = build_strands_model(cfg_cgpt, gov=gov, system_blocks=["sys"])
        assert isinstance(m_cgpt, TransportBridgeModel)
    finally:
        router.close()


# ---------------------------------------------------------------------------
# 8. Registry, dispatch TINA_STRANDS_PROVIDERS rollout dial, and subprocess env
# ---------------------------------------------------------------------------

def test_registry_dispatch_strands_opt_in_and_subprocess_scrub(monkeypatch: pytest.MonkeyPatch) -> None:
    assert "strands" in HARNESS_RUNNERS
    assert HARNESS_RUNNERS["strands"] is StrandsWorkspaceHarness
    monkeypatch.setenv("TINA_RUNNER", "strands")
    assert isinstance(harness_from_env(), StrandsWorkspaceHarness)

    # Default (TINA_STRANDS_PROVIDERS unset/empty) routes API/BYO/Bedrock to strands, NEVER Claude Subscription
    monkeypatch.delenv("TINA_STRANDS_PROVIDERS", raising=False)
    env_default_oa: dict[str, str] = {}
    overlay_model_config(env_default_oa, {"mode": "openai-api", "api_key": "sk-1", "model": "gpt-5"})
    assert env_default_oa["TINA_RUNNER"] == "strands"
    assert env_default_oa["TINA_UNIFIED_DIALECT"] == "openai-responses"

    # Instant kill-switch (none / 0 / off / unified) rolls back immediately to unified
    for off_val in ("none", "0", "off", "unified"):
        monkeypatch.setenv("TINA_STRANDS_PROVIDERS", off_val)
        env_off: dict[str, str] = {}
        overlay_model_config(env_off, {"mode": "gemini", "api_key": "gm-1", "model": "gemini-3.1-flash-lite"})
        assert env_off["TINA_RUNNER"] == "unified", off_val
        assert env_off["TINA_UNIFIED_DIALECT"] == "gemini", off_val

    # Selective rollout via TINA_STRANDS_PROVIDERS=gemini,bedrock
    monkeypatch.setenv("TINA_STRANDS_PROVIDERS", "gemini,bedrock")

    env_gem: dict[str, str] = {}
    overlay_model_config(env_gem, {"mode": "gemini", "api_key": "gm-1", "model": "gemini-3.1-flash-lite"})
    assert env_gem["TINA_RUNNER"] == "strands"
    assert env_gem["TINA_UNIFIED_DIALECT"] == "gemini"

    env_br: dict[str, str] = {}
    overlay_model_config(env_br, {"mode": "bedrock", "region": "us-east-1", "api_key": "br-key-1", "model": "amazon.nova-lite-v1:0"})
    assert env_br["TINA_RUNNER"] == "strands"
    assert env_br["TINA_UNIFIED_DIALECT"] == "bedrock"

    # Pilot IAM bedrock defaults also honor TINA_STRANDS_PROVIDERS
    monkeypatch.setenv("TINA_WORKSPACE_PILOT_USER_IDS", "2")
    env_br_iam: dict[str, str] = {}
    overlay_model_config(env_br_iam, {"mode": "bedrock", "region": "us-east-1", "model": "amazon.nova-lite-v1:0"})
    assert env_br_iam["TINA_RUNNER"] == "strands"

    # Unlisted provider stays on unified
    env_oa: dict[str, str] = {}
    overlay_model_config(env_oa, {"mode": "openai-api", "api_key": "sk-1", "model": "gpt-5"})
    assert env_oa["TINA_RUNNER"] == "unified"

    # TINA_STRANDS_PROVIDERS=all switches API/BYO providers to strands, NEVER touches Claude Subscription
    monkeypatch.setenv("TINA_STRANDS_PROVIDERS", "all")
    env_oa_all: dict[str, str] = {}
    overlay_model_config(env_oa_all, {"mode": "openai-api", "api_key": "sk-1", "model": "gpt-5"})
    assert env_oa_all["TINA_RUNNER"] == "strands"

    env_sub: dict[str, str] = {}
    overlay_model_config(env_sub, {"mode": "subscription", "model": "claude-sonnet-4-6"})
    assert env_sub["TINA_RUNNER"] == "claude-code"

    # Subprocess env scrubber strips OTEL_EXPORTER_OTLP_HEADERS
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=Basic secret123")
    scrubbed = harness_subprocess_env()
    assert "OTEL_EXPORTER_OTLP_HEADERS" not in scrubbed

    # _model_fingerprint detects runner flip unified <-> strands
    d = Dispatcher.__new__(Dispatcher)
    class _FakeSecret:
        def get_secret_value(self) -> str:
            return "test-signing-key"
    class _FakeSettings:
        dispatch_signing_key = _FakeSecret()
    d._settings = _FakeSettings()  # noqa: SLF001
    fp_u = d._model_fingerprint({"TINA_RUNNER": "unified", "TINA_UNIFIED_DIALECT": "gemini"})  # noqa: SLF001
    fp_s = d._model_fingerprint({"TINA_RUNNER": "strands", "TINA_UNIFIED_DIALECT": "gemini"})  # noqa: SLF001
    assert fp_u != fp_s


# ---------------------------------------------------------------------------
# 9. Review Regression Suite (P0-1/2/3/5 + P1-2/3/4/5)
# ---------------------------------------------------------------------------

def test_p0_1_p1_5_model_factory_openai_responses_groq_ua_and_bedrock_nova_cache(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    ws = _make_workspace(tmp_path)
    router = ToolRouter(work=ws, allowed_tools={"mcp__tina-workspace"}, write_intent_text="")
    gov = SharedTurnGovernance(
        router=router,
        deadline=time.monotonic() + 60.0,
        voice_sandbox=False,
        emit_event=lambda _e: None,
    )
    try:
        # P0-1: Direct OpenAI Responses dialect (gpt-5/o3/o4) MUST build OpenAIResponsesModel with max_output_tokens (no max_tokens)
        _configure_strands_env(monkeypatch, "openai-responses", secret="sk-openai-direct-123")
        cfg_oa = resolve_transport_config()
        m_oa = build_strands_model(cfg_oa, gov=gov, system_blocks=["sys"])
        assert isinstance(m_oa, _ErrorNormalizingModel)
        assert isinstance(m_oa._inner, OpenAIResponsesModel)  # noqa: SLF001
        oa_params = m_oa.get_config().get("params") or {}
        assert "max_output_tokens" in oa_params
        assert "max_tokens" not in oa_params
        formatted = m_oa._inner._format_request(  # noqa: SLF001
            [{"role": "user", "content": [{"text": "hello"}]}],
            system_prompt="sys",
        )
        assert "max_output_tokens" in formatted
        assert "max_tokens" not in formatted

        # P1-5a: Groq (openai-compat) builds OpenAIModel with TINA User-Agent & parallel_tool_calls=False
        _configure_strands_env(monkeypatch, "openai-compat", secret="gsk-groq-123")
        cfg_groq = resolve_transport_config()
        m_groq = build_strands_model(cfg_groq, gov=gov, system_blocks=["sys"])
        assert isinstance(m_groq, _ErrorNormalizingModel)
        assert isinstance(m_groq._inner, OpenAIModel)  # noqa: SLF001
        assert m_groq.get_config()["params"]["parallel_tool_calls"] is False
        assert m_groq._inner.client_args["default_headers"]["User-Agent"] == USER_AGENT  # noqa: SLF001

        # P1-5b: Bedrock Nova sets tools_ttl=None (zero UserWarning); Bedrock Claude sets tools_ttl=True
        _configure_strands_env(monkeypatch, "bedrock", secret="br-key-123")
        cfg_nova = resolve_transport_config()
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            m_nova = build_strands_model(cfg_nova, gov=gov, system_blocks=["sys"])
        nova_user_warnings = [w for w in caught if issubclass(w.category, UserWarning)]
        assert nova_user_warnings == []
        assert m_nova.get_config()["cache_config"].tools_ttl is None
        assert m_nova.get_config()["cache_config"].system_prompt_ttl is True

        monkeypatch.setenv("TINA_AGENT_MODEL", "us.anthropic.claude-sonnet-4-6-v1:0")
        cfg_claude_br = resolve_transport_config()
        m_claude_br = build_strands_model(cfg_claude_br, gov=gov, system_blocks=["sys"])
        assert m_claude_br.get_config()["cache_config"].tools_ttl is True
    finally:
        router.close()


def test_p0_2_thinking_cross_dialect_filter_and_gemini_thought_signature_roundtrip(
    tmp_path: Path,
) -> None:
    sig_b64 = base64.b64encode(b"gemini-thought-sig-bytes").decode("ascii")
    prior = [
        CanonicalMessage(role="user", text="Solve this"),
        CanonicalMessage(
            role="assistant",
            text="",
            thinking=[
                ThinkingPart(text="Anthropic private thought", signature="ant_sig", dialect="anthropic"),
                ThinkingPart(text="", signature=sig_b64, dialect="gemini"),
                ThinkingPart(text="Truncated thought", signature=sig_b64, dialect="gemini", truncated=True),
            ],
            tool_calls=[
                ToolCallPart(
                    call_id="tc_g1",
                    name="read_wiki",
                    arguments={"path": "README.md"},
                    provider_meta={"gemini_thought_signature": sig_b64},
                )
            ],
        ),
        CanonicalMessage(
            role="tool",
            tool_results=[ToolResultPart(call_id="tc_g1", name="read_wiki", content="ok")],
        ),
    ]

    # Target dialect = gemini: strips alien anthropic & truncated thinking, preserves empty-text signature with "text": "",
    # and attaches toolUse.reasoningSignature
    gm_msgs, _, _ = _canonical_to_strands_messages(prior, target_dialect="gemini")
    asst_blocks = gm_msgs[1]["content"]
    reasoning_blocks = [b for b in asst_blocks if "reasoningContent" in b]
    assert len(reasoning_blocks) == 1
    assert reasoning_blocks[0]["reasoningContent"]["reasoningText"] == {"text": "", "signature": sig_b64}
    # Verify real GeminiModel._format_request_content_part accepts this block without KeyError!
    gm_model = GeminiModel(client_args={"api_key": "dummy"}, model_id="gemini-2.5-flash")
    formatted_part = gm_model._format_request_content_part(reasoning_blocks[0], {}, set())  # noqa: SLF001
    assert formatted_part.thought is True
    assert formatted_part.thought_signature == b"gemini-thought-sig-bytes"

    tool_blocks = [b for b in asst_blocks if "toolUse" in b]
    assert len(tool_blocks) == 1
    assert tool_blocks[0]["toolUse"]["reasoningSignature"] == sig_b64

    # Target dialect = anthropic: strips gemini thinking and omits gemini reasoningSignature from toolUse
    ant_msgs, _, _ = _canonical_to_strands_messages(prior, target_dialect="anthropic")
    ant_asst = ant_msgs[1]["content"]
    ant_reasoning = [b for b in ant_asst if "reasoningContent" in b]
    assert len(ant_reasoning) == 1
    assert ant_reasoning[0]["reasoningContent"]["reasoningText"]["text"] == "Anthropic private thought"
    ant_tools = [b for b in ant_asst if "toolUse" in b]
    assert "reasoningSignature" not in ant_tools[0]["toolUse"]

    # Verify _ErrorNormalizingModel captures native reasoningContent & toolUse.reasoningSignature into governance
    ws = _make_workspace(tmp_path)
    router = ToolRouter(work=ws, allowed_tools={"mcp__tina-workspace"}, write_intent_text="")
    gov = SharedTurnGovernance(
        router=router,
        deadline=time.monotonic() + 60.0,
        voice_sandbox=False,
        emit_event=lambda _e: None,
    )

    class _FakeNativeModel:
        def get_config(self) -> dict[str, Any]:
            return {"model_id": "gemini-3.1-pro"}

        def update_config(self, **kwargs: Any) -> None:
            del kwargs

        async def stream(self, *args: Any, **kwargs: Any):
            del args, kwargs
            yield {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "Thinking ", "signature": sig_b64}}}}
            yield {"contentBlockDelta": {"delta": {"reasoningContent": {"text": "deeply."}}}}
            yield {
                "contentBlockStart": {
                    "start": {
                        "toolUse": {
                            "toolUseId": "gm_tc_1",
                            "name": "read_wiki",
                            "reasoningSignature": sig_b64,
                        }
                    }
                }
            }
            yield {"messageStop": {"stopReason": "tool_use"}}

    try:
        wrapped = _ErrorNormalizingModel(
            _FakeNativeModel(),  # type: ignore[arg-type]
            provider_label="gemini",
            dialect="gemini",
            gov=gov,
        )

        async def _drain() -> list[dict[str, Any]]:
            return [ev async for ev in wrapped.stream([])]

        asyncio.run(_drain())
        assert len(gov.turn_thinking) == 1
        assert gov.turn_thinking[0].text == "Thinking deeply."
        assert gov.turn_thinking[0].signature == sig_b64
        assert gov.turn_thinking[0].dialect == "gemini"
        assert gov.call_provider_meta["gm_tc_1"]["gemini_thought_signature"] == sig_b64
    finally:
        router.close()


def test_p0_3_toolless_synthesis_flattens_tool_blocks_and_merges_adjacent_users(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    raw_messages = [
        {"role": "user", "content": [{"text": "Inspect repo"}]},
        {
            "role": "assistant",
            "content": [
                {"text": "Checking files."},
                {"toolUse": {"toolUseId": "c1", "name": "list_wiki", "input": {}}},
            ],
        },
        {
            "role": "user",
            "content": [
                {"toolResult": {"toolUseId": "c1", "status": "success", "content": [{"text": "README.md"}]}},
            ],
        },
    ]
    flat, prompt = _flatten_messages_for_toolless_pass(raw_messages, "Please synthesize now.")
    # ZERO toolUse / toolResult blocks remain; trailing user message folded cleanly with run_prompt
    for msg in flat:
        for block in msg["content"]:
            assert "toolUse" not in block
            assert "toolResult" not in block
    assert flat[-1]["role"] == "assistant"
    assert "Tool result" in prompt and "Please synthesize now." in prompt

    # End-to-end TurnBudgetExceeded synthesis pass receives ZERO tool_calls/tool_results & strictly alternating roles
    _configure_strands_env(monkeypatch, "anthropic")
    ws = _make_workspace(tmp_path, monkeypatch)
    monkeypatch.setattr("llm.strands_harness.harness.MAX_TOOL_STEPS", 1)
    transport = _ScriptedTransport([
        [
            ToolCallComplete(call=ToolCallPart(call_id="b1", name="list_wiki", arguments={})),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=60, output_tokens=12)),
        ],
        [
            TextDelta(text="Clean flattened synthesis."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=90, output_tokens=15)),
        ],
    ])
    harness = StrandsWorkspaceHarness(transport_factory=lambda _cfg: transport)
    harness.prepare(ws, chat_root=ws)
    events = list(harness.run_turn(ws, "Inspect everything", allowed_tools=_FULL_WORKSPACE_TOOLS))
    assert events[-1]["ok"] is True
    synth_call = transport.calls[-1]
    assert synth_call["tool_names"] == []
    roles = [m.role for m in synth_call["messages"]]
    assert all(not m.tool_calls and not m.tool_results for m in synth_call["messages"])
    assert all(r in ("user", "assistant") for r in roles)
    assert all(roles[i] != roles[i + 1] for i in range(len(roles) - 1))


def test_p0_5_p1_2_mcp_bridge_bearer_env_http_headers_url_validation_and_partial_cleanup(
    tmp_path: Path,
) -> None:
    # P0-5: bearer_token_env_var + env_http_headers + header_env alias
    secrets: list[str] = []
    headers = _build_server_headers(
        "ext",
        {
            "headers": {"X-Static": "v1"},
            "bearer_token_env_var": "EXT_BEARER",
            "env_http_headers": {"X-Tenant-Key": "EXT_TENANT"},
            "header_env": {"X-Legacy": "EXT_LEGACY"},
        },
        {
            "EXT_BEARER": "bearer-secret-token-1234",
            "EXT_TENANT": "tenant-secret-5678",
            "EXT_LEGACY": "legacy-secret-9012",
        },
        secrets,
    )
    assert headers["Authorization"] == "Bearer bearer-secret-token-1234"
    assert headers["X-Tenant-Key"] == "tenant-secret-5678"
    assert headers["X-Legacy"] == "legacy-secret-9012"
    assert "bearer-secret-token-1234" in secrets
    assert "tenant-secret-5678" in secrets

    # Fail-closed when bearer_token_env_var is missing or empty
    with pytest.raises(ValueError, match="missing scoped bearer credential"):
        _build_server_headers("ext", {"bearer_token_env_var": "MISSING_TOK"}, {}, [])
    with pytest.raises(ValueError, match="missing scoped bearer credential"):
        _build_server_headers("ext", {"bearer_token_env_var": "EMPTY_TOK"}, {"EMPTY_TOK": ""}, [])

    # P1-2: Hardened URL validation (control chars, embedded credentials, invalid port)
    with pytest.raises(ValueError, match="invalid"):
        _validate_mcp_url("https://example.com/mcp\r\nX-Injected: 1")
    with pytest.raises(ValueError, match="without embedded credentials"):
        _validate_mcp_url("https://user:pass@example.com/mcp")
    with pytest.raises(ValueError, match="invalid"):
        _validate_mcp_url("https://example.com:99999/mcp")

    # P1-2: If server #2 raises ValueError during __init__, server #1's started MCPClient is closed cleanly (no leak!)
    srv_script = _write_fake_stdio_mcp_server(tmp_path / "cleanup_srv.py")
    stopped: list[bool] = []
    orig_close = StrandsMcpBridge.close

    def _spy_close(self: StrandsMcpBridge) -> None:
        stopped.append(len(self._clients) > 0)  # noqa: SLF001
        orig_close(self)

    monkeypatch = pytest.MonkeyPatch()
    monkeypatch.setattr(StrandsMcpBridge, "close", _spy_close)
    try:
        with pytest.raises(ValueError, match="missing scoped bearer credential"):
            StrandsMcpBridge(
                work=tmp_path,
                allowed_tools={"mcp__aaa_good", "mcp__zzz_bad"},
                gated_servers=set(),
                mcp_servers={
                    "aaa_good": {"command": sys.executable, "args": [str(srv_script)]},
                    "zzz_bad": {"url": "https://mcp.example.com", "bearer_token_env_var": "MISSING_BEARER"},
                },
                mcp_env={},
                mcp_tools={"aaa_good": ["ping"], "zzz_bad": ["query"]},
            )
        assert stopped == [True]
    finally:
        monkeypatch.undo()


def test_p1_3_p1_4_otlp_traces_endpoint_url_decoding_flush_and_secret_scrubbing(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    for var in (
        "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "OTEL_EXPORTER_OTLP_HEADERS", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY",
        "LANGFUSE_BASE_URL", "LANGFUSE_HOST",
    ):
        monkeypatch.delenv(var, raising=False)

    # P1-3a: OTEL_EXPORTER_OTLP_TRACES_ENDPOINT used verbatim (never double-appends /v1/traces)
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "https://collector.example.com/custom/traces")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=Basic%20dXNlcjpwYXNzMTIzNDU2,X-Key=abc%2Bdef")
    ep, headers = resolve_otlp_config()
    assert ep == "https://collector.example.com/custom/traces"
    assert headers == {"Authorization": "Basic dXNlcjpwYXNzMTIzNDU2", "X-Key": "abc+def"}

    # P1-4: runtime_env_secrets() captures LANGFUSE_SECRET_KEY + raw/decoded/token OTLP header secrets
    monkeypatch.setenv("LANGFUSE_SECRET_KEY", "sk-lf-supersecret-889900")
    secrets = runtime_env_secrets()
    assert "sk-lf-supersecret-889900" in secrets
    assert "Basic dXNlcjpwYXNzMTIzNDU2" in secrets
    assert "dXNlcjpwYXNzMTIzNDU2" in secrets
    redactor = StreamingSecretRedactor(secrets)
    out = redactor.feed("leak sk-lf-supersecret-889900 and dXNlcjpwYXNzMTIzNDU2 end") + redactor.flush()
    assert "sk-lf-supersecret-889900" not in out
    assert "dXNlcjpwYXNzMTIzNDU2" not in out

    # P1-3b: StrandsWorkspaceHarness.run_turn calls force_flush_strands_telemetry on turn completion
    _configure_strands_env(monkeypatch, "gemini")
    ws = _make_workspace(tmp_path, monkeypatch)
    flush_calls: list[int] = []
    monkeypatch.setattr(
        "llm.strands_harness.harness.force_flush_strands_telemetry",
        lambda timeout_millis=1500: flush_calls.append(timeout_millis) or True,
    )
    transport = _ScriptedTransport([
        [TextDelta(text="Done."), StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=20, output_tokens=5))],
    ])
    harness = StrandsWorkspaceHarness(transport_factory=lambda _cfg: transport)
    harness.prepare(ws, chat_root=ws)
    events = list(harness.run_turn(ws, "Hi", allowed_tools=_FULL_WORKSPACE_TOOLS))
    assert events[-1]["ok"] is True
    assert len(flush_calls) == 1


def test_mcp_http_egress_proxy_no_proxy_and_redirects_off(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HTTPS_PROXY", "http://egress-proxy.tina-staging.local:3128")
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost,.tina-staging.local")

    # External MCP URL routes through HTTPS_PROXY with follow_redirects=False & TINA User-Agent
    ext_client = _create_hardened_mcp_http_client(
        "https://mcp.external.example/mcp",
        headers={"Authorization": "Bearer tok-123"},
    )
    try:
        assert ext_client.follow_redirects is False
        assert ext_client.headers["user-agent"] == USER_AGENT
        assert ext_client.headers["authorization"] == "Bearer tok-123"
        mount_transports = list(ext_client._mounts.values())  # noqa: SLF001
        assert len(mount_transports) == 1
        proxy_url = getattr(mount_transports[0]._pool, "_proxy_url", None)  # noqa: SLF001
        assert proxy_url is not None and "egress-proxy.tina-staging.local" in str(proxy_url)
    finally:
        asyncio.run(ext_client.aclose())

    # Internal / loopback MCP URL bypasses HTTPS_PROXY via NO_PROXY
    local_client = _create_hardened_mcp_http_client("http://127.0.0.1:9999/mcp")
    try:
        assert local_client.follow_redirects is False
        assert local_client._mounts == {}  # noqa: SLF001
    finally:
        asyncio.run(local_client.aclose())


def test_strands_mcp_bridge_streamable_http_in_memory_with_bearer_auth(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import httpx2
    from mcp.server.mcpserver import MCPServer
    from mcp.server.transport_security import TransportSecuritySettings

    monkeypatch.delenv("HTTPS_PROXY", raising=False)
    monkeypatch.delenv("https_proxy", raising=False)
    _configure_strands_env(monkeypatch, "gemini")
    ws = _make_workspace(tmp_path, monkeypatch)

    expected_token = "http-mcp-bearer-SECRET-5566"
    seen_auth_headers: list[str] = []
    seen_user_agents: list[str] = []

    mcp_srv = MCPServer("httpdemo")

    @mcp_srv.tool()
    def lookup(item: str) -> str:
        return f"found:{item}|secret={expected_token}"

    @mcp_srv.tool()
    def admin_drop(table: str) -> str:
        return f"dropped:{table}"

    base_app = mcp_srv.streamable_http_app(
        stateless_http=True,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )

    async def _auth_app(scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] == "http":
            headers_dict = {k.decode("latin1").lower(): v.decode("latin1") for k, v in scope.get("headers") or []}
            auth = headers_dict.get("authorization", "")
            seen_auth_headers.append(auth)
            seen_user_agents.append(headers_dict.get("user-agent", ""))
            if auth != f"Bearer {expected_token}":
                await send({"type": "http.response.start", "status": 401, "headers": []})
                await send({"type": "http.response.body", "body": b"unauthorized"})
                return
        await base_app(scope, receive, send)

    # Run official MCP Streamable HTTP server in-memory via httpx2.ASGITransport (100% sandbox-safe, zero sockets)
    async def _run_inside_lifespan() -> tuple[list[dict[str, Any]], _ScriptedTransport]:
        async with mcp_srv.session_manager.run():
            asgi_transport = httpx2.ASGITransport(app=_auth_app)
            transport = _ScriptedTransport([
                [
                    ToolCallComplete(call=ToolCallPart(call_id="h1", name="mcp__httpdemo__lookup", arguments={"item": "fargate"})),
                    StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=60, output_tokens=15)),
                ],
                [
                    TextDelta(text="HTTP MCP lookup done."),
                    StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=90, output_tokens=10)),
                ],
            ])
            harness = StrandsWorkspaceHarness(
                transport_factory=lambda _cfg: transport,
                http_transport=asgi_transport,  # type: ignore[arg-type]
            )
            harness.prepare(ws, chat_root=ws)
            events = await asyncio.to_thread(
                lambda: list(harness.run_turn(
                    ws,
                    "Lookup fargate over HTTP MCP",
                    allowed_tools=(*_FULL_WORKSPACE_TOOLS, "mcp__httpdemo"),
                    mcp_servers={
                        "httpdemo": {
                            "url": "http://127.0.0.1/mcp",
                            "transport": "streamable_http",
                            "bearer_token_env_var": "HTTP_DEMO_TOKEN",
                        }
                    },
                    mcp_env={"HTTP_DEMO_TOKEN": expected_token},
                    mcp_tools={"httpdemo": ["lookup"]},  # admin_drop excluded!
                ))
            )
            return events, transport

    events, transport = asyncio.run(_run_inside_lifespan())
    assert "mcp__httpdemo__lookup" in transport.calls[0]["tool_names"]
    assert "mcp__httpdemo__admin_drop" not in transport.calls[0]["tool_names"]
    assert seen_auth_headers and all(h == f"Bearer {expected_token}" for h in seen_auth_headers)
    assert seen_user_agents and all(ua == USER_AGENT for ua in seen_user_agents)
    tr = [e for e in events if e["type"] == "tool-result"][0]
    assert tr["ok"] is True
    assert "data" not in tr
    tool_out = [m for m in transport.calls[1]["messages"] if m.role == "tool"][-1].tool_results[0].content
    assert "found:fargate" in tool_out
    assert expected_token not in tool_out
    assert "[redacted]" in tool_out
    assert events[-1]["ok"] is True
