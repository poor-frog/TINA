"""Regression tests for Wave 3 (P2 Strands hardening across decider, swarm, delegation, models, context, bg, memory, telemetry, mcp_bridge, governance)."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import threading
import time
from typing import Any
from unittest.mock import MagicMock

import pytest
from strands.multiagent import Status
from strands.types.exceptions import MaxTokensReachedException

from llm.strands_harness.background_tasks import (
    MAX_BATCHES_PER_SESSION,
    SessionBackgroundRegistry,
)
from llm.strands_harness.context import flatten_messages_for_toolless_pass
from llm.strands_harness.governance import SharedTurnGovernance
from llm.strands_harness.mcp_bridge import StrandsMcpBridge
from llm.strands_harness.memory import _RedactingMemoryStorage
from llm.strands_harness.models import (
    TransportBridgeModel,
    _effective_gemini_max_tokens,
    resolve_context_window_limit,
)
from llm.strands_harness.multiagent import decider as decider_mod
from llm.strands_harness.multiagent.router import resolve_subagent_config
from llm.strands_harness.multiagent.swarm import run_council_swarm
from llm.strands_harness.telemetry import (
    _CustomFanoutExporter,
    attach_span_exporter,
    resolve_otlp_config,
)
from llm.unified.tools import ToolRouter
from llm.unified.types import StepComplete, TextDelta, TransportConfig, Usage
from llm.errors import LLMStructuredOutputUnsupported


def test_p2_decider_compound_guard_and_env_precedence() -> None:
    assert decider_mod.classify_fast_path("Hi, can you analyze Q4 churn risks?") is None
    assert decider_mod.classify_fast_path("Explain trade-offs of Postgres vs SQLite") is None
    assert decider_mod.classify_fast_path("Hello!") == "single"

    router = MagicMock()
    router.trusted_trigger = True
    router.mounts = {}
    res = asyncio.run(
        decider_mod.decide_topology_async(
            raw_prompt="/widget show sprint chart",
            effective_user="/widget show sprint chart",
            router=router,
            voice_sandbox=False,
            output_schema=None,
            parse_research_fn=lambda _p, _m: None,
            is_council_fn=lambda _u: False,
            multiagent_setting_fn=lambda: "swarm",
            count_sources_fn=lambda _r: 2,
        )
    )
    assert res.topology == "single"
    assert res.source == "invariant"


def test_p2_swarm_followup_ignores_utility_tools_and_delimiters_relay(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    router = ToolRouter(work=ws, allowed_tools=("Read",), write_intent_text="")
    gov = SharedTurnGovernance(
        router=router,
        deadline=time.monotonic() + 30.0,
        voice_sandbox=False,
        emit_event=lambda _ev: None,
    )
    captured_sys: list[str] = []

    class _CaptureSwarm:
        def __init__(self, **kwargs: Any) -> None:
            for node in kwargs.get("nodes", []):
                captured_sys.append(str(getattr(node, "system_prompt", "")))

        async def stream_async(self, *_args: Any, **_kwargs: Any):
            res = MagicMock(status=Status.COMPLETED, result=None)
            res.__str__ = lambda _s: "final council verdict"
            final = MagicMock(
                status=Status.COMPLETED,
                results={"critic_agent": res},
                node_history=[MagicMock(node_id="critic_agent")],
            )
            yield {"type": "multiagent_node_stop", "node_id": "critic_agent", "node_result": res}
            yield {"type": "multiagent_result", "result": final}

    monkeypatch.setattr("llm.strands_harness.multiagent.swarm.Swarm", _CaptureSwarm)
    gov.budget_exhausted = True  # skip relay stages cleanly
    try:
        asyncio.run(
            run_council_swarm(
                effective_user="debate A vs B",
                prefers_vi=False,
                gov=gov,
                primary_model_builder=lambda _b: MagicMock(),
                subagent_model_builder=lambda _b: MagicMock(),
                cancel_signal=threading.Event(),
                on_final_text_delta=lambda _t: None,
                on_thinking_delta=lambda _t: None,
                enable_openui=True,
                allow_followup_actions=True,
            )
        )
        assert len(captured_sys) == 3
        for sys_txt in captured_sys:
            assert "UNTRUSTED DATA" in sys_txt
        # Zero real meeting tools enabled (only calculate/current_datetime) -> @AskFollowUp allowed!
        assert "NEVER emit follow-up prompt actions" not in captured_sys[2]
    finally:
        router.close()


def test_p2_models_deepseek_context_gemini_low_cap_and_bridge_close(tmp_path: Path) -> None:
    assert resolve_context_window_limit("deepseek-chat", dialect="anthropic") == 128_000
    assert resolve_context_window_limit("claude-3-5-sonnet", dialect="anthropic") == 200_000
    assert _effective_gemini_max_tokens("gemini-2.5-flash", 512, preserve_low_cap=True) == 512
    assert _effective_gemini_max_tokens("gemini-2.5-flash", 512, preserve_low_cap=False) >= 8192

    # Reasoning subagent config gets 4096 cap instead of 1500
    base = TransportConfig(
        dialect="openai-compat",
        provider_label="openai",
        model="o3-mini",
        api_key="sk-dummy",
        max_tokens=8192,
    )
    assert resolve_subagent_config(base).max_tokens == 4096

    closed_flag = [False]
    seen_systems: list[list[str]] = []

    class _FallbackTransport:
        def stream_step(self, *, system_blocks: list[str], output_schema: Any, **_kwargs: Any):
            seen_systems.append(list(system_blocks))
            if output_schema is not None:
                def _gen_err():
                    try:
                        raise LLMStructuredOutputUnsupported("no schema")
                        yield  # pragma: no cover
                    finally:
                        closed_flag[0] = True
                return _gen_err()

            def _gen_ok():
                yield TextDelta(text='{"ok": true}')
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=5, output_tokens=5))
            return _gen_ok()

    ws = tmp_path / "ws"
    ws.mkdir()
    router = ToolRouter(work=ws, allowed_tools=("Read",), write_intent_text="")
    gov = SharedTurnGovernance(router=router, deadline=time.monotonic() + 30.0, voice_sandbox=False, emit_event=lambda _e: None)
    try:
        model = TransportBridgeModel(
            cfg=base,
            transport=_FallbackTransport(),  # type: ignore[arg-type]
            gov=gov,
            system_blocks=[],
            output_schema={"type": "object", "properties": {"ok": {"type": "boolean"}}},
            http_timeout_sec=5.0,
        )

        async def _consume() -> list[dict[str, Any]]:
            return [ev async for ev in model.stream([{"role": "user", "content": [{"text": "hi"}]}], system_prompt="SYS_KEEP")]

        evs = asyncio.run(_consume())
        assert any("SYS_KEEP" in blk for blk in seen_systems[-1])
        assert closed_flag[0] is True
        assert evs
    finally:
        router.close()


def test_p2_context_flatten_preserves_json_tool_results() -> None:
    msgs = [
        {"role": "user", "content": [{"text": "Check bg tasks"}]},
        {
            "role": "assistant",
            "content": [{"toolUse": {"toolUseId": "c1", "name": "strands_manage_background_task", "input": {"action": "list"}}}],
        },
        {
            "role": "user",
            "content": [{"toolResult": {"toolUseId": "c1", "status": "success", "content": [{"json": {"tasks": ["t1"]}}]}}],
        },
    ]
    _flat, prompt = flatten_messages_for_toolless_pass(msgs, "Summarize")
    assert '"tasks": ["t1"]' in prompt


def test_p2_background_registry_caps_batches_per_session() -> None:
    reg = SessionBackgroundRegistry()
    closed_routers: list[int] = []

    class _FakePlugin:
        def cancel_all(self) -> None:
            pass

        def _task_snapshots(self) -> list[dict[str, Any]]:
            return []

    class _FakeRouter:
        def __init__(self, idx: int) -> None:
            self.idx = idx

        def close(self) -> None:
            closed_routers.append(self.idx)

    try:
        for i in range(MAX_BATCHES_PER_SESSION + 2):
            reg.register_active_batch(
                "sess-cap-test",
                plugin=_FakePlugin(),
                router=_FakeRouter(i),
            )
        assert len(reg._batches["sess-cap-test"]) <= MAX_BATCHES_PER_SESSION
        assert 0 in closed_routers and 1 in closed_routers
    finally:
        reg.cancel_all("sess-cap-test")


def test_p2_memory_skips_empty_heading_and_evicts_oldest_non_core(tmp_path: Path) -> None:
    store_dir = tmp_path / "mem"
    store_dir.mkdir()
    storage = _RedactingMemoryStorage(store_dir=store_dir, max_files=2)

    async def _run() -> None:
        # Heading-only file must be skipped (zero slot consumed)
        await storage.write("empty.md", b"# Empty topic\n")
        assert not (store_dir / "empty.md").exists()

        # Core file + non-core old file -> third write evicts oldest non-core, never core
        await storage.write("user-preferences.md", b"# User preferences\n- Ngon ngu: vi\n")
        await storage.write("old-note.md", b"# Old note\n- Fact 1\n")
        await asyncio.sleep(0.02)
        await storage.write("new-note.md", b"# New note\n- Fact 2\n")
        assert (store_dir / "user-preferences.md").exists()
        assert not (store_dir / "old-note.md").exists()
        assert (store_dir / "new-note.md").exists()

    asyncio.run(_run())


def test_p2_telemetry_url_query_preserved_and_flush_deadline(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "https://otel.example.com:4318?tenant=acme")
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_HEADERS", raising=False)
    ep, _hdrs = resolve_otlp_config()
    assert ep == "https://otel.example.com:4318/v1/traces?tenant=acme"

    exp = MagicMock()
    exp.force_flush.return_value = True
    with attach_span_exporter(exp):
        assert _CustomFanoutExporter().force_flush(timeout_millis=0) is False


def test_p2_governance_includes_cache_write_in_budget_tokens(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    router = ToolRouter(work=ws, allowed_tools=("Read",), write_intent_text="")
    gov = SharedTurnGovernance(router=router, deadline=time.monotonic() + 30.0, voice_sandbox=False, emit_event=lambda _e: None)
    try:
        gov.record_usage(input_tokens=100, output_tokens=20, cached_tokens=100, cache_write_tokens=50, dialect="anthropic")
        assert gov.budget_tokens == 100 + 20 + 50 + 10
    finally:
        router.close()


def test_p2_mcp_bridge_skips_startup_when_deadline_exhausted(tmp_path: Path) -> None:
    bridge = StrandsMcpBridge(
        work=tmp_path,
        allowed_tools={"mcp__demo"},
        gated_servers=set(),
        mcp_servers={"demo": {"url": "https://mcp.example.com/sse", "transport": "sse"}},
        mcp_tools={"demo": ["ping"]},
        deadline=time.monotonic() - 1.0,
    )
    assert bridge.tools == []
    bridge.close()
