"""Tests for Phase 2A ``tool-approval.v2`` (Transform & Restart-Resume) end-to-end backend."""
from __future__ import annotations

import json
from collections import deque
from pathlib import Path
from typing import Any, Callable, Iterator, Optional

import pytest
from fastapi.testclient import TestClient
from jsonschema import ValidationError
from strands import tool

import contracts
from control_plane.api import create_app
from control_plane.dispatch import Dispatcher
from shared.config import load_settings
from llm.strands_harness.governance import ExternalToolMeta
from llm.strands_harness.harness import StrandsWorkspaceHarness
from llm.strands_harness.interventions import INTERRUPT_RESUME_SENTINEL, load_interrupt_checkpoint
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
from worker.engine import ApprovalInputCursor, McpApprovalBroker, serve


_UUID_1 = "00000000-0000-4000-8000-000000000011"
_FULL_TOOLS = ("Read", "Write", "Edit", "Grep", "Glob", "mcp__tina-workspace")


class _Stream:
    def __init__(self, messages=()):
        self.messages = deque(messages)
        self.events: list[dict[str, Any]] = []
        self.reads: list[tuple[str, str, int]] = []

    def xadd(self, topic: str, fields: dict[str, str]) -> None:
        self.events.append({"topic": topic, "event": json.loads(fields["event"])})

    def xread(self, streams: dict[str, str], *, count: int, block: int):
        del count
        topic, cursor = next(iter(streams.items()))
        self.reads.append((topic, cursor, block))
        if not self.messages:
            return []
        item = self.messages.popleft()
        if callable(item):
            req = next(
                ev["event"] for ev in reversed(self.events)
                if ev["event"]["type"] == "tool-approval-request"
            )
            item = item(req)
        entry_id = f"{len(self.reads)}-0"
        return [(topic, [(entry_id, {"turn": json.dumps(item)})])]


class _FakeRuntime:
    def spawn(self, inv, *args, **kwargs):
        return inv["unit_id"] if isinstance(inv, dict) and "unit_id" in inv else "agent-u_jane-chat-thread-v2"

    def await_done(self, *args, **kwargs):
        return "running"


class _FakeIdentity:
    def mint(self, *args, **kwargs):
        return "tok-test"


class _FakeReader:
    def read(self, *args, **kwargs):
        return iter(())


class _ScriptedTransport:
    def __init__(self, handler: Callable[[dict[str, Any]], list[Any]]) -> None:
        self._handler = handler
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
        del deadline
        call = {
            "cfg": cfg,
            "system_text": "\n".join(system_blocks),
            "messages": list(messages),
            "tool_names": [t.name for t in tools],
            "output_schema": output_schema,
        }
        self.calls.append(call)
        yield from self._handler(call)


def _v2_request() -> dict[str, Any]:
    return {
        "server": "demo",
        "tool": "deploy",
        "title": "Deploy service",
        "description": "Deploy build tag",
        "message": "Allow demo tool 'deploy'?",
        "parameters": [
            {"name": "env", "display_name": "env", "value": "prod"},
            {"name": "api_token", "display_name": "api_token", "value": "real-secret-value"},
            {"name": "headers", "display_name": "headers", "value": {"Authorization": "Bearer nested-secret", "X-Trace": "1"}},
        ],
        "raw_arguments": {
            "env": "prod",
            "api_token": "real-secret-value",
            "headers": {"Authorization": "Bearer nested-secret", "X-Trace": "1"},
        },
        "interrupt_id": "strands:tina_mcp_approval:call_1",
        "resumable": True,
        "allow_transform": True,
    }


def _clean_env(monkeypatch: pytest.MonkeyPatch, ws: Path) -> None:
    for var in (
        "TINA_RUNNER", "TINA_UNIFIED_DIALECT", "TINA_LLM_MODEL", "TINA_LLM_API_KEY",
        "TINA_AGENT_MODEL", "GEMINI_API_KEY", "TINA_MOUNTS", "TINA_UNIT_TRIGGER",
        "TINA_STRANDS_MULTIAGENT", "TINA_STRANDS_DECIDER", "TINA_STRANDS_MEMORY",
        "TINA_STRANDS_BACKGROUND_TASKS", "TINA_AGENT_REACH_URL", "TINA_MEETING_BRIDGE_URL",
        "TINA_AGENT_IDENTITY_TOKEN",
    ):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("TINA_RUNNER", "strands")
    monkeypatch.setenv("TINA_UNIFIED_DIALECT", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", "sk-v2-test-secret-4321")
    monkeypatch.setenv("TINA_AGENT_MODEL", "gemini-2.5-pro")
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv(
        "TINA_MOUNTS",
        json.dumps([{"slug": "seed", "role": "private", "path": str(ws), "write": True, "primary": True}]),
    )


# ── Contract validation ─────────────────────────────────────────────────────


@pytest.mark.parametrize("payload", [
    {
        "type": "tool-approval-request",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "server": "demo",
        "tool": "deploy",
        "title": "Deploy",
        "description": "Deploy tag",
        "message": "Allow?",
        "parameters": [
            {"name": "env", "display_name": "env", "value": "prod", "editable": True, "redacted": False},
            {"name": "token", "display_name": "token", "value": "[redacted]", "editable": False, "redacted": True},
        ],
        "editable_arguments": {"env": "prod", "token": "[redacted]"},
        "interrupt_id": "intr-1",
        "resumable": True,
        "expires_at": 1_800_000_000_000,
    },
    {
        "type": "tool-approval-response",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "decision": "transform",
        "arguments": {"env": "staging"},
        "reason": "safe env",
    },
    {
        "type": "tool-approval-response",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "decision": "transform",
        "argument_patch": {"env": "staging"},
    },
    {
        "type": "tool-approval-response",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "decision": "resume",
        "interrupt_id": "intr-1",
    },
    {
        "type": "tool-approval-resolved",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "outcome": "transformed",
        "interrupt_id": "intr-1",
        "reason": "safe env",
    },
    {
        "type": "tool-approval-resolved",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "outcome": "resumed",
        "interrupt_id": "intr-1",
    },
])
def test_tool_approval_v2_accepts_valid_events(payload: dict[str, Any]) -> None:
    contracts.validate_tool_approval_v2_event(payload)


@pytest.mark.parametrize("payload", [
    {
        "type": "tool-approval-response",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "decision": "transform",
    },
    {
        "type": "tool-approval-response",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "decision": "resume",
    },
    {
        "type": "tool-approval-response",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "decision": "approve",
        "arguments": {"env": "staging"},
    },
    {
        "type": "tool-approval-response",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "decision": "allow-always",
    },
])
def test_tool_approval_v2_rejects_invalid_events(payload: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        contracts.validate_tool_approval_v2_event(payload)


# ── Broker Transform & Sensitive Parameter Protection ───────────────────────


def test_broker_v2_transform_preserves_redacted_secrets_and_validates_contract() -> None:
    def _reply(req: dict[str, Any]) -> dict[str, Any]:
        return {
            "type": "tool-approval-response",
            "version": 2,
            "approval_id": req["approval_id"],
            "turn_id": req["turn_id"],
            "decision": "transform",
            "arguments": {
                "env": "staging",
                "api_token": "[redacted]",
                "headers": {"Authorization": "[redacted]", "X-Trace": "2"},
            },
            "reason": "Run against staging first",
        }

    stream = _Stream([_reply])
    cursor = ApprovalInputCursor(stream, "unit:u1:in", "0-0")
    broker = McpApprovalBroker(stream, "unit:u1:out", cursor, turn_id="t1", timeout_seconds=30)

    decision = broker.request(_v2_request())
    assert decision == {
        "decision": "transform",
        "arguments": {
            "env": "staging",
            "api_token": "real-secret-value",
            "headers": {"Authorization": "Bearer nested-secret", "X-Trace": "2"},
        },
        "reason": "Run against staging first",
    }

    req_ev, res_ev = [item["event"] for item in stream.events]
    contracts.validate_tool_approval_v2_event(req_ev)
    contracts.validate_tool_approval_v2_event(res_ev)
    assert req_ev["version"] == 2
    assert req_ev["resumable"] is True
    assert req_ev["interrupt_id"] == "strands:tina_mcp_approval:call_1"
    assert "real-secret-value" not in json.dumps(req_ev)
    assert "nested-secret" not in json.dumps(req_ev)
    by_name = {p["name"]: p for p in req_ev["parameters"]}
    assert by_name["env"]["editable"] is True and by_name["env"]["redacted"] is False
    assert by_name["api_token"]["editable"] is False and by_name["api_token"]["redacted"] is True
    assert res_ev["outcome"] == "transformed"
    assert res_ev["reason"] == "Run against staging first"


def test_broker_v2_transform_patch_and_fail_closed_secret_tampering() -> None:
    # Patch non-sensitive key succeeds and preserves credentials.
    stream_ok = _Stream([
        lambda req: {
            "type": "tool-approval-response",
            "version": 2,
            "approval_id": req["approval_id"],
            "turn_id": req["turn_id"],
            "decision": "transform",
            "argument_patch": {"env": "canary"},
        }
    ])
    broker_ok = McpApprovalBroker(stream_ok, "out", ApprovalInputCursor(stream_ok, "in", "0-0"), turn_id="t1", timeout_seconds=30)
    dec_ok = broker_ok.request(_v2_request())
    assert isinstance(dec_ok, dict)
    assert dec_ok["arguments"]["env"] == "canary"
    assert dec_ok["arguments"]["api_token"] == "real-secret-value"

    # Attempt to overwrite credential-like key fails closed to denied.
    for bad_payload in (
        {"argument_patch": {"api_token": "attacker-token"}},
        {"arguments": {"env": "canary", "api_token": "attacker-token"}},
        {"arguments": {"env": "canary", "new_secret": "injected"}},
    ):
        s_bad = _Stream([
            lambda req, bp=bad_payload: {
                "type": "tool-approval-response",
                "version": 2,
                "approval_id": req["approval_id"],
                "turn_id": req["turn_id"],
                "decision": "transform",
                **bp,
            }
        ])
        b_bad = McpApprovalBroker(s_bad, "out", ApprovalInputCursor(s_bad, "in", "0-0"), turn_id="t1", timeout_seconds=30)
        assert b_bad.request(_v2_request()) is False
        assert s_bad.events[-1]["event"]["outcome"] == "denied"

    # Legacy v1 caller (no allow_transform) rejects transform fail-closed.
    s_legacy = _Stream([
        lambda req: {
            "type": "tool-approval-response",
            "version": 2,
            "approval_id": req["approval_id"],
            "turn_id": req["turn_id"],
            "decision": "transform",
            "argument_patch": {"env": "canary"},
        }
    ])
    legacy_req = {k: v for k, v in _v2_request().items() if k not in ("interrupt_id", "resumable", "allow_transform", "raw_arguments")}
    b_legacy = McpApprovalBroker(s_legacy, "out", ApprovalInputCursor(s_legacy, "in", "0-0"), turn_id="t1", timeout_seconds=30)
    assert b_legacy.request(legacy_req) is False
    assert s_legacy.events[-1]["event"]["outcome"] == "denied"


def test_broker_v2_resume_refreshes_prompt_without_approving() -> None:
    stream = _Stream([
        lambda req: {
            "type": "tool-approval-response",
            "version": 2,
            "approval_id": req["approval_id"],
            "turn_id": req["turn_id"],
            "decision": "resume",
            "interrupt_id": req["interrupt_id"],
        },
        lambda req: {
            "type": "tool-approval-response",
            "approval_id": req["approval_id"],
            "turn_id": req["turn_id"],
            "decision": "approve",
        },
    ])
    broker = McpApprovalBroker(stream, "out", ApprovalInputCursor(stream, "in", "0-0"), turn_id="t1", timeout_seconds=30)
    assert broker.request(_v2_request()) is True
    assert [ev["event"]["type"] for ev in stream.events] == [
        "tool-approval-request",
        "tool-approval-request",
        "tool-approval-resolved",
    ]
    assert stream.events[0]["event"]["approval_id"] == stream.events[1]["event"]["approval_id"]
    assert stream.events[2]["event"]["outcome"] == "approved"


def test_worker_serve_synthesizes_interrupt_resume_prompt() -> None:
    stream = _Stream([
        {
            "type": "tool-approval-response",
            "version": 2,
            "approval_id": _UUID_1,
            "turn_id": "t0",
            "decision": "resume",
            "interrupt_id": "strands:tina_mcp_approval:call_1",
        }
    ])
    seen_prompts: list[str] = []

    def turn(prompt: str, approval_port):
        del approval_port
        seen_prompts.append(prompt)
        yield {"type": "message-delta", "text": "resumed"}

    serve(
        stream, out_topic="unit:u1:out", in_topic="unit:u1:in", turn=turn,
        start={}, idle_ms=1,
    )
    assert len(seen_prompts) == 1
    assert INTERRUPT_RESUME_SENTINEL in seen_prompts[0]
    parsed = json.loads(seen_prompts[0].partition(INTERRUPT_RESUME_SENTINEL)[2].strip())
    assert parsed == {"decision": "resume", "interrupt_id": "strands:tina_mcp_approval:call_1"}


# ── Control Plane API /api/chat/approval v2 ─────────────────────────────────


def test_chat_approval_api_supports_v2_transform_and_resume_with_guards(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-model-credential")
    dispatcher = Dispatcher(load_settings(), _FakeRuntime(), _FakeIdentity())
    delivered: list[tuple[str, dict[str, Any]]] = []
    monkeypatch.setattr(
        dispatcher,
        "respond_mcp_approval",
        lambda unit_id, response: delivered.append((unit_id, response)) or True,
        raising=False,
    )
    client = TestClient(create_app(dispatcher, stream_reader=_FakeReader()))
    headers = {"X-User-Id": "u_jane"}
    r_chat = client.post("/api/chat", headers=headers, json={"prompt": "hello", "session": "thread-v2"})
    assert r_chat.status_code == 200

    # 1. Pure v1 approve stays byte-identical (4 keys, no version field).
    r_v1 = client.post("/api/chat/approval", headers=headers, json={
        "session": "thread-v2",
        "approval_id": _UUID_1,
        "turn_id": "t0",
        "decision": "approve",
    })
    assert r_v1.status_code == 202
    assert delivered[-1][1] == {
        "type": "tool-approval-response",
        "approval_id": _UUID_1,
        "turn_id": "t0",
        "decision": "approve",
    }

    # 2. v2 transform accepted & delivered with version=2.
    r_tr = client.post("/api/chat/approval", headers=headers, json={
        "session": "thread-v2",
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "decision": "transform",
        "arguments": {"env": "staging"},
        "reason": "safe rollout",
    })
    assert r_tr.status_code == 202
    assert delivered[-1][1] == {
        "type": "tool-approval-response",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "decision": "transform",
        "arguments": {"env": "staging"},
        "reason": "safe rollout",
    }

    # 3. v2 resume accepted with interrupt_id.
    r_res = client.post("/api/chat/approval", headers=headers, json={
        "session": "thread-v2",
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "decision": "resume",
        "interrupt_id": "strands:tina_mcp_approval:call_1",
    })
    assert r_res.status_code == 202
    assert delivered[-1][1]["decision"] == "resume"
    assert delivered[-1][1]["version"] == 2
    assert delivered[-1][1]["interrupt_id"] == "strands:tina_mcp_approval:call_1"

    # 4. Invalid payloads fail with 422 and never touch dispatcher.
    count_before = len(delivered)
    for bad in (
        {"session": "thread-v2", "approval_id": _UUID_1, "turn_id": "t1", "decision": "transform"},
        {"session": "thread-v2", "approval_id": _UUID_1, "turn_id": "t1", "decision": "resume"},
        {"session": "thread-v2", "approval_id": _UUID_1, "turn_id": "t1", "decision": "approve", "arguments": {"env": "staging"}},
        {"session": "thread-v2", "approval_id": _UUID_1, "turn_id": "t1", "decision": "transform", "arguments": {"blob": "x" * (65 * 1024)}},
    ):
        assert client.post("/api/chat/approval", headers=headers, json=bad).status_code == 422
    assert len(delivered) == count_before


# ── Strands Harness Restart-Resume with decision="resume" ───────────────────


def test_harness_resume_decision_resurfaces_approval_card_and_handles_missing_checkpoint(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    _clean_env(monkeypatch, ws)

    executed: list[dict[str, Any]] = []

    @tool(name="mcp__demo__deploy")
    def fake_deploy(env: str, tag: str) -> str:
        """Deploy build tag."""
        executed.append({"env": env, "tag": tag})
        return json.dumps({"deployed": True, "env": env, "tag": tag})

    class _FakeMcpBridge:
        def __init__(self, **kwargs: Any) -> None:
            del kwargs
            self.tools = [fake_deploy]
            self.secrets: tuple[str, ...] = ()
            self.metadata = {
                "mcp__demo__deploy": ExternalToolMeta(
                    qualified_name="mcp__demo__deploy",
                    server="demo",
                    raw_name="deploy",
                    description="Deploy build tag.",
                )
            }

        def close(self) -> None:
            return None

    monkeypatch.setattr("llm.strands_harness.harness.StrandsMcpBridge", _FakeMcpBridge)

    class _CrashDuringWait(RuntimeError):
        pass

    step = 0

    def _handler(call: dict[str, Any]) -> list[Any]:
        nonlocal step
        step += 1
        if step == 1:
            return [
                ToolCallComplete(call=ToolCallPart(
                    call_id="c1",
                    name="mcp__demo__deploy",
                    arguments={"env": "prod", "tag": "v2.0"},
                )),
                StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=60, output_tokens=15)),
            ]
        tr_text = "\n".join(tr.content for m in call["messages"] for tr in m.tool_results)
        assert "staging" in tr_text
        return [
            TextDelta(text="Resumed and deployed v2.0 to staging."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=90, output_tokens=20)),
        ]

    # Seed a real persisted session first (Turn 0), then simulate worker crash mid-approval on Turn 1.
    h0 = StrandsWorkspaceHarness(transport_factory=lambda _cfg: _ScriptedTransport(
        lambda _c: [
            TextDelta(text="Ready."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=20, output_tokens=5)),
        ]
    ))
    h0.prepare(ws)
    ev0 = list(h0.run_turn(ws, "hi", allowed_tools=(*_FULL_TOOLS, "mcp__demo")))
    assert ev0[-1]["ok"] is True
    sid = ev0[-1]["sessionId"]
    assert isinstance(sid, str) and sid

    # Pass 1: simulate worker crash while awaiting human approval (checkpoint persisted on disk).
    h1 = StrandsWorkspaceHarness(transport_factory=lambda _cfg: _ScriptedTransport(_handler))
    h1.prepare(ws)

    def _crash_approver(req: dict[str, Any]):
        assert req["resumable"] is True
        assert req["allow_transform"] is True
        assert req.get("interrupt_id")
        raise _CrashDuringWait("simulated container restart")

    ev1 = list(h1.run_turn(
        ws, "Deploy v2.0",
        session=sid,
        allowed_tools=(*_FULL_TOOLS, "mcp__demo"),
        gated_mcp_servers=("demo",),
        mcp_servers={"demo": {"command": "true"}},
        approval_handler=_crash_approver,
    ))
    assert ev1[-1]["ok"] is False
    assert executed == []
    saved = load_interrupt_checkpoint(ws, sid)
    assert saved is not None
    intr_id = saved["pending_approvals"][0]["interrupt_id"]

    # Pass 2: fresh worker receives decision="resume" -> MUST re-surface approval card (NOT deny).
    captured_reqs: list[dict[str, Any]] = []

    def _resurfaced_approver(req: dict[str, Any]) -> dict[str, Any]:
        captured_reqs.append(req)
        return {
            "decision": "transform",
            "arguments": {"env": "staging", "tag": "v2.0"},
            "reason": "safe after restart",
        }

    h2 = StrandsWorkspaceHarness(transport_factory=lambda _cfg: _ScriptedTransport(_handler))
    h2.prepare(ws)
    resume_prompt = f"{INTERRUPT_RESUME_SENTINEL}\n{json.dumps({'decision': 'resume', 'interrupt_id': intr_id})}"
    ev2 = list(h2.run_turn(
        ws, resume_prompt,
        session=sid,
        allowed_tools=(*_FULL_TOOLS, "mcp__demo"),
        gated_mcp_servers=("demo",),
        mcp_servers={"demo": {"command": "true"}},
        approval_handler=_resurfaced_approver,
    ))
    assert ev2[-1]["ok"] is True
    assert len(captured_reqs) == 1
    assert captured_reqs[0]["resumable"] is True
    assert captured_reqs[0]["interrupt_id"] == intr_id
    assert executed == [{"env": "staging", "tag": "v2.0"}]
    assert load_interrupt_checkpoint(ws, sid) is None

    # Pass 3: resuming again with no checkpoint fails cleanly without invoking model.
    empty_transport = _ScriptedTransport(lambda _c: (_ for _ in ()).throw(AssertionError("LLM must not be called")))
    h3 = StrandsWorkspaceHarness(transport_factory=lambda _cfg: empty_transport)
    h3.prepare(ws)
    ev3 = list(h3.run_turn(
        ws, resume_prompt,
        session=sid,
        allowed_tools=_FULL_TOOLS,
        gated_mcp_servers=("demo",),
        mcp_servers={"demo": {"command": "true"}},
        approval_handler=_resurfaced_approver,
    ))
    assert ev3[-1]["ok"] is True
    assert "no pending" in ev3[-1]["reply"].lower() or "không còn" in ev3[-1]["reply"].lower()
    assert empty_transport.calls == []


def test_phase2_review_regressions_backend(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Cover all 2 P0 + 4 P1 + 3 P2 review findings on backend/contract."""
    # P1 #5: schema rejects sending both arguments and argument_patch (oneOf).
    with pytest.raises(ValidationError):
        contracts.validate_tool_approval_v2_event({
            "type": "tool-approval-response",
            "version": 2,
            "approval_id": _UUID_1,
            "turn_id": "t1",
            "decision": "transform",
            "arguments": {"env": "staging"},
            "argument_patch": {"env": "prod"},
        })

    # P1 #5 & P0 #1: API rejects version=1 with v2 fields (422) and cold worker on resume (409).
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-model-credential")

    class _ExitedRuntime:
        def spawn(self, inv, *args, **kwargs):
            return inv["unit_id"] if isinstance(inv, dict) and "unit_id" in inv else "agent-u_jane-chat-cold"

        def await_done(self, *args, **kwargs):
            return "exited"

    disp = Dispatcher(load_settings(), _ExitedRuntime(), _FakeIdentity())
    delivered: list[dict[str, Any]] = []
    monkeypatch.setattr(disp, "respond_mcp_approval", lambda _u, r: delivered.append(r) or True, raising=False)
    client = TestClient(create_app(disp, stream_reader=_FakeReader()))
    headers = {"X-User-Id": "u_jane"}
    assert client.post("/api/chat", headers=headers, json={"prompt": "hi", "session": "cold"}).status_code == 200
    assert client.post("/api/chat/approval", headers=headers, json={
        "session": "cold",
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "version": 1,
        "decision": "approve",
        "reason": "should reject",
    }).status_code == 422
    assert client.post("/api/chat/approval", headers=headers, json={
        "session": "cold",
        "approval_id": _UUID_1,
        "turn_id": "t1",
        "decision": "resume",
        "interrupt_id": "intr-cold",
    }).status_code == 409
    assert delivered == []

    # P0 #2: type confusion on nested credential object/list must fail closed to denied.
    for confused_patch in (
        {"headers": "not-a-dict"},
        {"headers": None},
    ):
        s_conf = _Stream([
            lambda req, cp=confused_patch: {
                "type": "tool-approval-response",
                "version": 2,
                "approval_id": req["approval_id"],
                "turn_id": req["turn_id"],
                "decision": "transform",
                "argument_patch": cp,
            }
        ])
        b_conf = McpApprovalBroker(s_conf, "out", ApprovalInputCursor(s_conf, "in", "0-0"), turn_id="t1", timeout_seconds=30)
        assert b_conf.request(_v2_request()) is False
        assert s_conf.events[-1]["event"]["outcome"] == "denied"

    # P2 #7: nested argument_patch deep-merges non-sensitive sibling keys while preserving credentials.
    rich_req = _v2_request()
    rich_req["raw_arguments"]["headers"] = {"Authorization": "Bearer nested-secret", "X-Env": "prod", "X-Trace": "1"}
    s_merge = _Stream([
        lambda req: {
            "type": "tool-approval-response",
            "version": 2,
            "approval_id": req["approval_id"],
            "turn_id": req["turn_id"],
            "decision": "transform",
            "argument_patch": {"headers": {"X-Trace": "2"}},
        }
    ])
    b_merge = McpApprovalBroker(s_merge, "out", ApprovalInputCursor(s_merge, "in", "0-0"), turn_id="t1", timeout_seconds=30)
    merged = b_merge.request(rich_req)
    assert isinstance(merged, dict)
    assert merged["arguments"]["headers"] == {
        "Authorization": "Bearer nested-secret",
        "X-Env": "prod",
        "X-Trace": "2",
    }

    # P1 #3: pre-redacted editable_arguments from governance prevents secret-value leaks in non-sensitive keys.
    s_sec = _Stream([
        lambda req: {
            "type": "tool-approval-response",
            "approval_id": req["approval_id"],
            "turn_id": req["turn_id"],
            "decision": "approve",
        }
    ])
    sec_req = _v2_request()
    sec_req["raw_arguments"]["payload"] = "sk-raw-env-secret-999"
    sec_req["editable_arguments"] = {
        "env": "prod",
        "api_token": "[redacted]",
        "headers": {"Authorization": "[redacted]", "X-Trace": "1"},
        "payload": "[REDACTED]",
    }
    sec_req["secret_values"] = ("sk-raw-env-secret-999",)
    b_sec = McpApprovalBroker(s_sec, "out", ApprovalInputCursor(s_sec, "in", "0-0"), turn_id="t1", timeout_seconds=30)
    assert b_sec.request(sec_req) is True
    assert "sk-raw-env-secret-999" not in json.dumps(s_sec.events[0]["event"])

    # P1 #6: serve() caps repeated resume messages per (approval_id, interrupt_id) to 3.
    resume_msg = {
        "type": "tool-approval-response",
        "version": 2,
        "approval_id": _UUID_1,
        "turn_id": "t0",
        "decision": "resume",
        "interrupt_id": "intr-spam",
    }
    s_spam = _Stream([resume_msg] * 6)
    spam_runs: list[str] = []
    serve(
        s_spam, out_topic="unit:u1:out", in_topic="unit:u1:in",
        turn=lambda p, _a: (spam_runs.append(p) or iter([{"type": "message-delta", "text": "ok"}])),
        start={}, idle_ms=1,
    )
    assert len(spam_runs) == 3

    # P0 #1: timeout (None -> cancel) preserves checkpoint so Resume can still reopen it.
    ws = tmp_path / "ws_timeout"
    ws.mkdir()
    _clean_env(monkeypatch, ws)

    @tool(name="mcp__demo__deploy")
    def fake_deploy_to(env: str) -> str:
        """Deploy."""
        return env

    class _FakeBridgeTo:
        def __init__(self, **kwargs: Any) -> None:
            del kwargs
            self.tools = [fake_deploy_to]
            self.secrets: tuple[str, ...] = ()
            self.metadata = {
                "mcp__demo__deploy": ExternalToolMeta("mcp__demo__deploy", "demo", "deploy", "Deploy")
            }

        def close(self) -> None:
            return None

    monkeypatch.setattr("llm.strands_harness.harness.StrandsMcpBridge", _FakeBridgeTo)
    h_seed = StrandsWorkspaceHarness(transport_factory=lambda _c: _ScriptedTransport(
        lambda _c: [TextDelta(text="hi"), StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=10, output_tokens=2))]
    ))
    h_seed.prepare(ws)
    sid_to = list(h_seed.run_turn(ws, "hi", allowed_tools=(*_FULL_TOOLS, "mcp__demo")))[-1]["sessionId"]

    h_to = StrandsWorkspaceHarness(transport_factory=lambda _c: _ScriptedTransport(
        lambda _c: [
            ToolCallComplete(call=ToolCallPart(call_id="ct1", name="mcp__demo__deploy", arguments={"env": "prod"})),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=20, output_tokens=5)),
        ]
    ))
    h_to.prepare(ws)
    ev_to = list(h_to.run_turn(
        ws, "deploy",
        session=sid_to,
        allowed_tools=(*_FULL_TOOLS, "mcp__demo"),
        gated_mcp_servers=("demo",),
        mcp_servers={"demo": {"command": "true"}},
        approval_handler=lambda _req: None,  # timeout / cancel
    ))
    assert ev_to[-1]["ok"] is False
    assert load_interrupt_checkpoint(ws, sid_to) is not None

