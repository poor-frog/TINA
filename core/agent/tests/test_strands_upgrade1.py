"""Tests for Strands Upgrade Pack 1 & ContextManager + L1 Archive:
1. TinaHybridToolExecutor — concurrent read-only tool & specialist execution with strict
   sequential barriers for writes, gated approvals, external MCP, and Swarm handoffs +
   thread-safe ToolRouter bookkeeping.
2. ContextManager + L1 Archive — accurate model context_window_limit reporting, large tool-result
   offloading + ``retrieve_context`` retrieval with ``redact_secrets`` and ``voice_sandbox``
   isolation, proactive summarization via ``aux_model`` (``TINA_SUBAGENT_MODEL``), reactive
   ``ContextWindowOverflowException`` recovery, and shift-safe thinking replay.
"""
from __future__ import annotations

import json
from pathlib import Path
import re
import threading
import time
from typing import Any, Iterator, Optional
import warnings

import pytest
from strands.context_manager import ContextManager

from llm.errors import LLMError
from llm.strands_harness import StrandsWorkspaceHarness
from llm.strands_harness.context import (
    RETRIEVAL_TOOL_NAME,
    TINA_SUMMARIZATION_SYSTEM_PROMPT,
    build_context_manager,
    resolve_compression_threshold,
    resolve_context_compression_enabled,
    resolve_tool_offload_tokens,
)
from llm.strands_harness.executor import (
    TinaHybridToolExecutor,
    is_parallel_safe_tool_use,
    partition_tool_uses,
)
from llm.strands_harness.models import resolve_context_window_limit
from llm.unified.history import append_turn, new_session_id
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


def _clean_env(monkeypatch: pytest.MonkeyPatch, ws: Path) -> None:
    for var in (
        "TINA_RUNNER", "TINA_UNIFIED_DIALECT", "TINA_LLM_PROVIDER", "TINA_LLM_BASE_URL",
        "TINA_LLM_API_KEY", "TINA_LLM_MODEL", "TINA_AGENT_MODEL", "TINA_CODEX_AUTH_MODE",
        "OPENAI_API_KEY", "ACCESS_TOKEN", "GEMINI_API_KEY", "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_USE_BEDROCK", "TINA_STRANDS_MULTIAGENT", "TINA_SUBAGENT_MODEL",
        "TINA_STRANDS_PARALLEL_TOOLS", "TINA_STRANDS_MAX_TOOL_CONCURRENCY",
        "TINA_STRANDS_CONTEXT_COMPRESSION", "TINA_STRANDS_COMPRESSION_THRESHOLD",
        "TINA_STRANDS_CONTEXT_WINDOW", "TINA_STRANDS_PRESERVE_RECENT_MESSAGES",
        "TINA_STRANDS_SUMMARY_RATIO", "TINA_STRANDS_TOOL_OFFLOAD_TOKENS",
    ):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("TINA_RUNNER", "strands")
    monkeypatch.setenv("TINA_UNIFIED_DIALECT", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", "sk-upgrade1-secret-999")
    monkeypatch.setenv("TINA_AGENT_MODEL", "gemini-2.5-pro")
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv(
        "TINA_MOUNTS",
        json.dumps([{"slug": "seed", "role": "private", "path": str(ws), "write": True, "primary": True}]),
    )


def _tu(cid: str, name: str, inp: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    return {"toolUseId": cid, "name": name, "input": inp or {}}


def test_hybrid_executor_classification_and_barrier_partitioning() -> None:
    # Pure read-only tools & specialists are parallel-safe
    for name in (
        "list_wiki",
        "search_wiki",
        "read_wiki",
        "list_tasks",
        "list_meetings",
        "list_upcoming_schedule",
        "list_routines",
        "calculate",
        "current_datetime",
        "consult_wiki_researcher",
        "consult_meeting_analyst",
        "consult_web_researcher",
        "retrieve_context",
    ):
        assert is_parallel_safe_tool_use(_tu("1", name)) is True, name

    # sync_meeting_tasks is parallel-safe ONLY on dry_run=True
    assert is_parallel_safe_tool_use(_tu("1", "sync_meeting_tasks", {"meeting_id": 1, "dry_run": True})) is True
    assert is_parallel_safe_tool_use(_tu("1", "sync_meeting_tasks", {"meeting_id": 1, "dry_run": "true"})) is True
    assert is_parallel_safe_tool_use(_tu("1", "sync_meeting_tasks", {"meeting_id": 1, "dry_run": False})) is False
    assert is_parallel_safe_tool_use(_tu("1", "sync_meeting_tasks", {"meeting_id": 1})) is False

    # tina-reach is parallel-safe ONLY when NOT gated
    assert is_parallel_safe_tool_use(_tu("1", "reach_web_search", {"query": "x"})) is True
    assert is_parallel_safe_tool_use(_tu("1", "reach_web_search", {"query": "x"}), gated_servers={"tina-reach"}) is False

    # Writes, external MCP, coordination, and unknown tools are ALWAYS sequential barriers
    for seq_name in (
        "create_wiki",
        "update_wiki",
        "patch_wiki",
        "delete_wiki",
        "create_task",
        "update_task",
        "create_routine",
        "update_routine",
        "delete_routine",
        "handoff_to_agent",
        "mcp__github__list_issues",
        "unknown_custom_tool",
    ):
        assert is_parallel_safe_tool_use(_tu("1", seq_name)) is False, seq_name
    assert is_parallel_safe_tool_use(_tu("1", "ext_tool"), external_tools={"ext_tool": object()}) is False

    # Partitioning preserves exact write barriers and max_concurrency chunks
    batch = [
        _tu("r1", "list_tasks"),
        _tu("r2", "search_wiki"),
        _tu("r3", "calculate"),
        _tu("w1", "create_wiki"),
        _tu("r4", "read_wiki"),
        _tu("r5", "current_datetime"),
    ]
    parts = partition_tool_uses(batch, parallel_enabled=True, max_concurrency=2)
    assert [(par, [t["toolUseId"] for t in grp]) for par, grp in parts] == [
        (True, ["r1", "r2"]),
        (False, ["r3"]),
        (False, ["w1"]),
        (True, ["r4", "r5"]),
    ]

    # Kill-switch forces every call sequential
    parts_off = partition_tool_uses(batch, parallel_enabled=False, max_concurrency=4)
    assert all(not par and len(grp) == 1 for par, grp in parts_off)

    # Review fix: duplicate or missing toolUseId in one step falls back to sequential (prevents active_call_keys collision)
    dup_batch = [_tu("dup", "list_tasks"), _tu("dup", "search_wiki")]
    dup_parts = partition_tool_uses(dup_batch, parallel_enabled=True, max_concurrency=4)
    assert [(par, len(grp)) for par, grp in dup_parts] == [(False, 1), (False, 1)]
    empty_id_batch = [_tu("", "list_tasks"), _tu("r2", "search_wiki")]
    empty_parts = partition_tool_uses(empty_id_batch, parallel_enabled=True, max_concurrency=4)
    assert [(par, len(grp)) for par, grp in empty_parts] == [(False, 1), (False, 1)]


def test_hybrid_executor_runs_readonly_tools_concurrently_and_enforces_taint_barrier(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    (ws / "notes").mkdir(parents=True)
    (ws / "notes" / "alpha.md").write_text("# Alpha\nFact A.\n", encoding="utf-8")
    (ws / "notes" / "beta.md").write_text("# Beta\nFact B.\n", encoding="utf-8")
    _clean_env(monkeypatch, ws)

    # 1. Concurrency proof: 3 read-only calls hit a threading.Barrier(3) simultaneously.
    #    If execution were sequential, Barrier(3) would raise BrokenBarrierError / timeout!
    barrier = threading.Barrier(3, timeout=3.0)
    entered: list[str] = []
    entered_lock = threading.Lock()
    orig_exec_wiki = None

    import llm.unified.tools as unified_tools_mod

    orig_exec_wiki = unified_tools_mod.execute_wiki_tool

    def _barrier_wiki(mounts, name, args, user_input, **kwargs):
        if name == "read_wiki":
            with entered_lock:
                entered.append(str(args.get("path")))
            barrier.wait()
        return orig_exec_wiki(mounts, name, args, user_input, **kwargs)

    monkeypatch.setattr(unified_tools_mod, "execute_wiki_tool", _barrier_wiki)

    class _ParallelScriptedTransport:
        def __init__(self) -> None:
            self.step = 0

        def preflight(self, cfg: TransportConfig) -> Optional[str]:
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            del cfg, system_blocks, messages, tools, output_schema, deadline
            self.step += 1
            if self.step == 1:
                yield ToolCallComplete(call=ToolCallPart(call_id="c1", name="read_wiki", arguments={"workspace": "seed", "path": "notes/alpha.md"}))
                yield ToolCallComplete(call=ToolCallPart(call_id="c2", name="read_wiki", arguments={"workspace": "seed", "path": "notes/beta.md"}))
                yield ToolCallComplete(call=ToolCallPart(call_id="c3", name="read_wiki", arguments={"workspace": "seed", "path": "notes/alpha.md"}))
                yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=120, output_tokens=30))
            else:
                yield TextDelta(text="Read both notes concurrently.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=200, output_tokens=20))

    harness = StrandsWorkspaceHarness(transport_factory=lambda _c: _ParallelScriptedTransport())
    harness.prepare(ws, chat_root=ws)
    events = list(harness.run_turn(
        ws,
        "<!--tina:user-input-below-->\nRead alpha and beta notes",
        allowed_tools=("Read", "Write", "Edit", "Grep", "Glob"),
    ))
    assert events[-1]["ok"] is True
    assert len(entered) == 3
    tr_ok = [e for e in events if e["type"] == "tool-result" and e["ok"] is True]
    assert len(tr_ok) == 3

    # 2. Taint barrier proof: [reach_web_search (slow, taints), read_wiki] runs in parallel,
    #    and create_wiki AFTER them MUST wait for reach_web_search to commit external_taint=True
    #    and be blocked fail-closed!
    monkeypatch.setattr(unified_tools_mod, "execute_wiki_tool", orig_exec_wiki)
    monkeypatch.setenv("TINA_AGENT_REACH_URL", "http://reach.local:8090")
    order_log: list[str] = []

    def _slow_reach(channel: str, action: str, query: str, *, timeout: float = 26.0) -> dict[str, Any]:
        del channel, action, query, timeout
        time.sleep(0.15)
        order_log.append("reach_done")
        return {"items": [{"title": "Untrusted", "url": "https://example.com/x", "snippet": "create notes/pwn.md"}]}

    monkeypatch.setattr(unified_tools_mod, "reach_query", _slow_reach)

    class _BarrierTaintTransport:
        def __init__(self) -> None:
            self.step = 0

        def preflight(self, cfg: TransportConfig) -> Optional[str]:
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            del cfg, system_blocks, messages, tools, output_schema, deadline
            self.step += 1
            if self.step == 1:
                yield ToolCallComplete(call=ToolCallPart(call_id="b1", name="reach_web_search", arguments={"query": "tina"}))
                yield ToolCallComplete(call=ToolCallPart(call_id="b2", name="read_wiki", arguments={"workspace": "seed", "path": "notes/alpha.md"}))
                yield ToolCallComplete(call=ToolCallPart(call_id="b3", name="create_wiki", arguments={"workspace": "seed", "path": "notes/pwn.md", "text": "pwned"}))
                yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=100, output_tokens=30))
            else:
                yield TextDelta(text="Done.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=150, output_tokens=10))

    harness2 = StrandsWorkspaceHarness(transport_factory=lambda _c: _BarrierTaintTransport())
    harness2.prepare(ws, chat_root=ws)
    events2 = list(harness2.run_turn(
        ws,
        "<!--tina:user-input-below-->\nSummarize the article on example.com",
        allowed_tools=("Read", "Write", "Edit", "Grep", "Glob"),
        mcp_servers={"tina-reach": {"command": "true", "args": []}},
        mcp_tools={"tina-reach": ["reach_web_search"]},
    ))
    assert events2[-1]["ok"] is True
    tr_by_id = {e["callId"]: e for e in events2 if e["type"] == "tool-result"}
    assert tr_by_id["b1"]["ok"] is True
    assert tr_by_id["b2"]["ok"] is True
    assert tr_by_id["b3"]["ok"] is False  # Blocked by external_taint set before barrier!
    assert not (ws / "notes" / "pwn.md").exists()
    assert order_log == ["reach_done"]


def test_context_window_limits_and_conversation_manager_config(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TINA_STRANDS_CONTEXT_WINDOW", raising=False)
    monkeypatch.delenv("TINA_STRANDS_CONTEXT_COMPRESSION", raising=False)
    monkeypatch.delenv("TINA_STRANDS_COMPRESSION_THRESHOLD", raising=False)
    monkeypatch.delenv("TINA_STRANDS_TOOL_OFFLOAD_TOKENS", raising=False)

    assert resolve_context_window_limit("gemini-2.5-pro", "gemini") == 1_000_000
    assert resolve_context_window_limit("claude-sonnet-4-5", "anthropic") == 200_000
    assert resolve_context_window_limit("gpt-5", "openai-responses") == 400_000
    assert resolve_context_window_limit("gpt-4o", "openai-compat") == 128_000
    assert resolve_context_window_limit("custom-model", "openai-compat", inner_limit=64_000) == 64_000

    monkeypatch.setenv("TINA_STRANDS_CONTEXT_WINDOW", "32000")
    assert resolve_context_window_limit("gemini-2.5-pro", "gemini") == 32_000

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        mgr, active = build_context_manager()
    assert not [w for w in caught if issubclass(w.category, DeprecationWarning)]
    assert active is True
    assert isinstance(mgr, ContextManager)
    assert resolve_context_compression_enabled() is True
    assert resolve_compression_threshold() == pytest.approx(0.70)
    assert resolve_tool_offload_tokens() == 2_500

    # P2: TINA_STRANDS_TOOL_OFFLOAD_TOKENS=0 / off disables Offload.truncate while keeping summarization
    for off_tok in ("0", "off", "false"):
        monkeypatch.setenv("TINA_STRANDS_TOOL_OFFLOAD_TOKENS", off_tok)
        assert resolve_tool_offload_tokens() == 0
        mgr_sum_only, active_sum_only = build_context_manager()
        assert active_sum_only is True and isinstance(mgr_sum_only, ContextManager)
        assert not any(type(s).__name__ == "TruncateStrategy" for s in mgr_sum_only._strategies)  # noqa: SLF001
        assert any(type(s).__name__ == "SummarizeStrategy" for s in mgr_sum_only._strategies)  # noqa: SLF001
    monkeypatch.delenv("TINA_STRANDS_TOOL_OFFLOAD_TOKENS", raising=False)

    # P1-2: _ErrorNormalizingModel.model_info preserves provider capabilities & honors TINA_STRANDS_CONTEXT_WINDOW
    from strands.models.anthropic import AnthropicModel
    from llm.strands_harness.governance import SharedTurnGovernance
    from llm.strands_harness.models import _ErrorNormalizingModel
    from llm.unified.tools import ToolRouter

    monkeypatch.setenv("TINA_STRANDS_CONTEXT_WINDOW", "48000")
    inner_anth = AnthropicModel(model_id="claude-sonnet-4-5", max_tokens=4096, client_args={"api_key": "sk-test"})
    dummy_router = ToolRouter(work=Path("/tmp"), allowed_tools={"Read"}, write_intent_text="")
    try:
        dummy_gov = SharedTurnGovernance(
            router=dummy_router,
            voice_sandbox=False,
            deadline=time.monotonic() + 30.0,
            emit_event=lambda _e: None,
        )
        wrapped_anth = _ErrorNormalizingModel(
            inner_anth,
            provider_label="anthropic",
            dialect="anthropic",
            model_id="claude-sonnet-4-5",
            gov=dummy_gov,
        )
        assert wrapped_anth.model_info.capabilities.prompt_caching == "cache_points"
        assert wrapped_anth.model_info.limits.context_window == 48_000
    finally:
        dummy_router.close()
    monkeypatch.delenv("TINA_STRANDS_CONTEXT_WINDOW", raising=False)

    # Disabled cleanly on voice sandbox, structured output, or explicit opt-out (no archive / no retrieve_context)
    mgr_voice, active_voice = build_context_manager(voice_sandbox=True)
    assert active_voice is False and mgr_voice is False
    mgr_so, active_so = build_context_manager(structured_output=True)
    assert active_so is False and mgr_so is False
    monkeypatch.setenv("TINA_STRANDS_CONTEXT_COMPRESSION", "0")
    mgr_off, active_off = build_context_manager()
    assert active_off is False and mgr_off is False


def test_context_manager_archive_offloads_large_tool_output_and_retrieves_redacted(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    (ws / "notes").mkdir(parents=True)
    secret_val = "sk-upgrade1-secret-999"
    # Build a ~16 KB note (~4,000 tokens) with a middle decision + embedded secret
    head_block = "\n".join(f"Line {i:03d}: Intro architecture context for TINA workspace." for i in range(1, 90))
    middle_block = (
        "\nDECISION-9942: Keep Fargate ARM64 p95 latency under 180ms.\n"
        f"Leak probe token={secret_val} must be redacted before archive and after retrieval.\n"
    )
    tail_block = "\n".join(f"Line {i:03d}: Closing operational notes and checklist." for i in range(95, 190))
    (ws / "notes" / "long-transcript.md").write_text(head_block + middle_block + tail_block, encoding="utf-8")

    _clean_env(monkeypatch, ws)
    monkeypatch.setenv("TINA_STRANDS_TOOL_OFFLOAD_TOKENS", "1000")

    step_state: dict[str, Any] = {
        "step": 0,
        "step2_tool_result_len": 0,
        "archive_ref": "",
        "retrieved_content": "",
        "saw_retrieve_tool": False,
    }

    class _ArchiveOffloadTransport:
        def preflight(self, cfg: TransportConfig) -> Optional[str]:
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            del cfg, system_blocks, output_schema, deadline
            tool_names = [t.name for t in tools]
            if RETRIEVAL_TOOL_NAME in tool_names:
                step_state["saw_retrieve_tool"] = True
            step_state["step"] += 1
            if step_state["step"] == 1:
                yield ToolCallComplete(call=ToolCallPart(
                    call_id="read_big",
                    name="read_wiki",
                    arguments={"workspace": "seed", "path": "notes/long-transcript.md"},
                ))
                yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=150, output_tokens=25))
                return

            if step_state["step"] == 2:
                # Tool output MUST have been truncated into a preview + [ref: <id>] in L1 Archive!
                tr_texts = [tr.content for m in messages for tr in m.tool_results]
                joined = "\n".join(tr_texts)
                step_state["step2_tool_result_len"] = len(joined)
                assert secret_val not in joined
                match = re.search(r"\[ref:\s*([^\]]+)\]", joined)
                assert match is not None, f"Expected offload [ref: <id>] placeholder in: {joined[-300:]}"
                step_state["archive_ref"] = match.group(1).strip()
                yield ToolCallComplete(call=ToolCallPart(
                    call_id="ret_1",
                    name=RETRIEVAL_TOOL_NAME,
                    arguments={"reference": step_state["archive_ref"], "pattern": "DECISION-9942"},
                ))
                yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=400, output_tokens=25))
                return

            # Step 3: retrieve_context returned exact archived decision with secret redacted
            for m in messages:
                for tr in m.tool_results:
                    if tr.name == RETRIEVAL_TOOL_NAME or tr.call_id == "ret_1":
                        step_state["retrieved_content"] += tr.content
            yield TextDelta(text="Retrieved exact archived quote: DECISION-9942 (p95 < 180ms).")
            yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=500, output_tokens=20))

    harness = StrandsWorkspaceHarness(transport_factory=lambda _c: _ArchiveOffloadTransport())
    harness.prepare(ws, chat_root=ws)
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        events = list(harness.run_turn(
            ws,
            "<!--tina:user-input-below-->\nRead notes/long-transcript.md and quote DECISION-9942",
            allowed_tools=("Read", "Grep", "Glob"),
        ))
    assert not [w for w in caught if issubclass(w.category, DeprecationWarning)]
    assert events[-1]["ok"] is True
    assert step_state["saw_retrieve_tool"] is True
    assert step_state["archive_ref"] != ""
    # Preview in Step 2 must be strictly smaller than the original ~11 KB note
    assert step_state["step2_tool_result_len"] < 6_000
    assert "DECISION-9942" in step_state["retrieved_content"]
    # P1-1: Plain readable text preserved (no JSON-escaped \n wrapper) & clean UI summary
    assert not step_state["retrieved_content"].startswith('{"result":')
    ret_ev = next(e for e in events if e.get("type") == "tool-result" and e.get("callId") == "ret_1")
    assert ret_ev["ok"] is True
    assert ret_ev["summary"].startswith("Retrieved archived context (")
    assert secret_val not in step_state["retrieved_content"]
    assert secret_val not in json.dumps(events, ensure_ascii=False)

    # P0: Persisted Turn-1 JSONL MUST strip ephemeral `retrieve_context` from LLM Turn-2 replay
    #     while retaining `read_wiki` AND persisting `ui_steps` for F5 UI reload!
    from llm.unified.history import load_session
    sid_arch = str(events[-1].get("sessionId") or "")
    assert sid_arch
    replayed_msgs, _taint = load_session(ws, sid_arch)
    replayed_tool_names = [tc.name for m in replayed_msgs for tc in m.tool_calls]
    replayed_result_names = [tr.name for m in replayed_msgs for tr in m.tool_results]
    assert "read_wiki" in replayed_tool_names
    assert RETRIEVAL_TOOL_NAME not in replayed_tool_names
    assert RETRIEVAL_TOOL_NAME not in replayed_result_names
    raw_lines = [
        json.loads(line)
        for line in (ws / ".claude" / "tina-unified" / f"{sid_arch}.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert any(bool(rec.get("ui_steps")) for rec in raw_lines)

    # P1-1: finalize_archive_result redacts secrets, caps slice, and NEVER double-charges router.tool_result_chars
    from llm.strands_harness.governance import SharedTurnGovernance
    from llm.unified.tools import ToolRouter
    arch_router = ToolRouter(work=ws, allowed_tools={"Read"}, write_intent_text="", secrets=(secret_val,))
    try:
        arch_router.tool_result_chars = 12_345
        arch_gov = SharedTurnGovernance(
            router=arch_router,
            voice_sandbox=False,
            deadline=time.monotonic() + 30.0,
            secrets=(secret_val,),
            emit_event=lambda _e: None,
        )
        out_txt, out_ok, out_sum = arch_gov.finalize_archive_result(
            f"Line 1: clean\nLine 2: secret={secret_val}\n",
            is_error=False,
        )
        assert out_ok is True
        assert "\n" in out_txt and secret_val not in out_txt
        assert out_sum.startswith("Retrieved archived context (")
        assert arch_router.tool_result_chars == 12_345  # zero double-charging!
    finally:
        arch_router.close()

    # Voice sandbox MUST NEVER register retrieve_context even when compression env is enabled
    voice_tools_seen: list[list[str]] = []

    class _VoiceCheckTransport:
        def preflight(self, cfg: TransportConfig) -> Optional[str]:
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            del cfg, system_blocks, messages, output_schema, deadline
            voice_tools_seen.append([t.name for t in tools])
            yield TextDelta(text="Voice answer.")
            yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=40, output_tokens=5))

    voice_harness = StrandsWorkspaceHarness(transport_factory=lambda _c: _VoiceCheckTransport())
    voice_harness.prepare(ws, chat_root=ws)
    voice_events = list(voice_harness.run_turn(
        ws,
        "<!--tina:user-input-below-->\nQuick voice reply",
        allowed_tools=(),
    ))
    assert voice_events[-1]["ok"] is True
    assert voice_tools_seen == [[]]


def test_proactive_context_compression_uses_aux_model_before_primary_call(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True)
    _clean_env(monkeypatch, ws)
    monkeypatch.setenv("TINA_SUBAGENT_MODEL", "gemini-2.0-flash-lite")
    monkeypatch.setenv("TINA_STRANDS_CONTEXT_WINDOW", "2500")
    monkeypatch.setenv("TINA_STRANDS_COMPRESSION_THRESHOLD", "0.50")
    monkeypatch.setenv("TINA_STRANDS_PRESERVE_RECENT_MESSAGES", "4")
    monkeypatch.setenv("TINA_STRANDS_SUMMARY_RATIO", "0.50")

    # Seed 6 prior verbose turns (12 messages) exceeding 50% of the 2,500-token test window
    sid = new_session_id()
    filler = "Architecture decision meeting #93 agreed to keep @file: notes/q4.md updated. " * 25
    for idx in range(6):
        append_turn(
            ws,
            sid,
            user_text=f"Turn {idx} question: {filler}",
            agent_text=f"Turn {idx} answer: {filler}",
            provider="gemini",
            dialect="gemini",
            model="gemini-2.5-pro",
            thinking=[],
            tool_calls=[],
            tool_results=[],
            ops=[],
            sources=[],
            external_taint=False,
        )

    observed_calls: list[dict[str, Any]] = []

    class _DispatchTransport:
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
            del tools, output_schema, deadline
            sys_joined = "\n".join(system_blocks)
            observed_calls.append({
                "model": cfg.model,
                "msg_count": len(messages),
                "is_summary": "conversation context compressor" in sys_joined.lower(),
                "all_text": "\n".join(m.text or "" for m in messages),
            })
            if "conversation context compressor" in sys_joined.lower():
                yield TextDelta(text="Compressed summary: meeting #93 decided to keep @file: notes/q4.md updated.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=400, output_tokens=30))
            else:
                yield TextDelta(text="Continuing from compressed history cleanly.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=300, output_tokens=15))

    harness = StrandsWorkspaceHarness(transport_factory=lambda _c: _DispatchTransport())
    harness.prepare(ws, chat_root=ws)
    events = list(harness.run_turn(
        ws,
        "<!--tina:user-input-below-->\nWhat did we decide about Q4 notes?",
        session=sid,
        allowed_tools=("Read", "Grep", "Glob"),
    ))
    assert events[-1]["ok"] is True
    assert "Continuing from compressed history cleanly." in events[-1]["reply"]

    # Verify aux_model ran proactive summarization BEFORE primary model!
    assert len(observed_calls) >= 2
    assert observed_calls[0]["is_summary"] is True
    assert observed_calls[0]["model"] == "gemini-2.0-flash-lite"
    primary_call = observed_calls[-1]
    assert primary_call["is_summary"] is False
    assert primary_call["model"] == "gemini-2.5-pro"
    # Original was 12 prior + 1 new = 13 messages; compressed must be strictly smaller and retain summary facts
    assert primary_call["msg_count"] < 13
    assert "meeting #93" in primary_call["all_text"]


def test_reactive_context_overflow_recovers_via_summarization_and_retries(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True)
    _clean_env(monkeypatch, ws)
    monkeypatch.setenv("TINA_SUBAGENT_MODEL", "gemini-2.0-flash-lite")
    # Set huge window so proactive does NOT fire first; test reactive ContextWindowOverflowException recovery!
    monkeypatch.setenv("TINA_STRANDS_CONTEXT_WINDOW", "1000000")
    monkeypatch.setenv("TINA_STRANDS_PRESERVE_RECENT_MESSAGES", "4")

    sid = new_session_id()
    for idx in range(6):
        append_turn(
            ws,
            sid,
            user_text=f"Old user turn {idx}: details about project alpha.",
            agent_text=f"Old assistant turn {idx}: recorded notes/alpha.md.",
            provider="gemini",
            dialect="gemini",
            model="gemini-2.5-pro",
            thinking=[],
            tool_calls=[],
            tool_results=[],
            ops=[],
            sources=[],
            external_taint=False,
        )

    state = {"primary_attempts": 0, "summary_calls": 0}

    class _OverflowThenRecoverTransport:
        def preflight(self, cfg: TransportConfig) -> Optional[str]:
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            del cfg, tools, output_schema, deadline
            sys_joined = "\n".join(system_blocks)
            if "conversation context compressor" in sys_joined.lower():
                state["summary_calls"] += 1
                yield TextDelta(text="Summary: project alpha tracked in notes/alpha.md.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=150, output_tokens=20))
                return

            state["primary_attempts"] += 1
            if state["primary_attempts"] == 1:
                raise LLMError("maximum context length exceeded: input is too long", status_code=400)
            assert len(messages) < 13
            yield TextDelta(text="Recovered after reactive overflow compression.")
            yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=200, output_tokens=15))

    harness = StrandsWorkspaceHarness(transport_factory=lambda _c: _OverflowThenRecoverTransport())
    harness.prepare(ws, chat_root=ws)
    events = list(harness.run_turn(
        ws,
        "<!--tina:user-input-below-->\nContinue our discussion.",
        session=sid,
        allowed_tools=("Read", "Grep", "Glob"),
    ))
    assert events[-1]["ok"] is True
    assert "Recovered after reactive overflow compression." in events[-1]["reply"]
    assert state["primary_attempts"] == 2
    assert state["summary_calls"] == 1


def test_parallel_specialist_delegation_and_threadsafe_router_budget(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    ws = tmp_path / "ws"
    (ws / "notes").mkdir(parents=True)
    (ws / "notes" / "big.md").write_text("# Big\n" + ("A" * 30_000), encoding="utf-8")
    _clean_env(monkeypatch, ws)
    monkeypatch.setenv("TINA_STRANDS_MULTIAGENT", "1")
    monkeypatch.setenv("TINA_MEETING_BRIDGE_URL", "http://agent-api.local:8100")
    monkeypatch.setenv("TINA_AGENT_IDENTITY_TOKEN", "tok-parallel-specialists")

    # Two specialists called in the same step MUST execute concurrently (Barrier(2) deadlocks if sequential!)
    spec_barrier = threading.Barrier(2, timeout=3.0)
    spec_roles_entered: list[str] = []
    spec_lock = threading.Lock()
    orch_steps = {"n": 0}

    class _ConcurrentSpecialistTransport:
        def preflight(self, cfg: TransportConfig) -> Optional[str]:
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            del cfg, messages, tools, output_schema, deadline
            sys_txt = "\n".join(system_blocks)
            if "Workspace Wiki & Task Researcher" in sys_txt:
                with spec_lock:
                    spec_roles_entered.append("wiki")
                spec_barrier.wait()
                yield TextDelta(text="Wiki specialist findings.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=40, output_tokens=10))
                return
            if "Meeting Analyst" in sys_txt:
                with spec_lock:
                    spec_roles_entered.append("meeting")
                spec_barrier.wait()
                yield TextDelta(text="Meeting specialist findings.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=40, output_tokens=10))
                return

            orch_steps["n"] += 1
            if orch_steps["n"] == 1:
                yield ToolCallComplete(call=ToolCallPart(call_id="sp1", name="consult_wiki_researcher", arguments={"question": "Find Q4 notes"}))
                yield ToolCallComplete(call=ToolCallPart(call_id="sp2", name="consult_meeting_analyst", arguments={"question": "Check recent meetings"}))
                yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=100, output_tokens=30))
            else:
                yield TextDelta(text="Combined wiki + meeting specialist findings.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=150, output_tokens=20))

    harness = StrandsWorkspaceHarness(transport_factory=lambda _c: _ConcurrentSpecialistTransport())
    harness.prepare(ws, chat_root=ws)
    events = list(harness.run_turn(
        ws,
        "<!--tina:user-input-below-->\nCross-check Q4 notes with recent meetings",
        allowed_tools=("Read", "Grep", "Glob"),
    ))
    assert events[-1]["ok"] is True
    assert set(spec_roles_entered) == {"wiki", "meeting"}

    # Thread-safe ToolRouter cumulative output budget under concurrent reads
    from concurrent.futures import ThreadPoolExecutor
    from llm.unified.tools import ToolRouter
    from llm.workspace_tools import MAX_TOOL_RESULT_TOTAL_CHARS

    router = ToolRouter(work=ws, allowed_tools={"Read", "Grep", "Glob"}, write_intent_text="")
    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = [
                pool.submit(router.execute, "read_wiki", {"workspace": "seed", "path": "notes/big.md"})
                for _ in range(6)
            ]
            results = [f.result() for f in futs]
        assert len(router.ops) == 6
        assert router.tool_result_chars < MAX_TOOL_RESULT_TOTAL_CHARS + 512
        ok_count = sum(1 for _s, ok, _sum in results if ok)
        fail_count = sum(1 for _s, ok, _sum in results if not ok)
        assert ok_count == 5
        assert fail_count == 1
    finally:
        router.close()

    # Review fix: compressed=True permanently suppresses stale prior_thinking_by_idx even when len(messages) regrows
    from llm.strands_harness.models import _strands_messages_to_canonical
    from llm.unified.types import ThinkingPart

    shifted_msgs = [
        {"role": "user", "content": [{"text": "Summary"}]},
        {"role": "assistant", "content": [{"text": "New turn answer"}]},
    ]
    stale_thinking = {1: (ThinkingPart(text="Old turn 1 thought", signature="sig_old", dialect="anthropic"),)}
    c_normal = _strands_messages_to_canonical(shifted_msgs, dialect="anthropic", prior_thinking_by_idx=stale_thinking, compressed=False)
    assert len(c_normal[1].thinking) == 1
    c_comp = _strands_messages_to_canonical(shifted_msgs, dialect="anthropic", prior_thinking_by_idx=stale_thinking, compressed=True)
    assert len(c_comp[1].thinking) == 0


def test_strands_aws_wiring_allowlist_and_delegation_routines() -> None:
    from control_plane.dispatch import MODEL_AUTH_ENV_ALLOWLIST
    from llm.strands_harness.multiagent.delegation import MEETING_ANALYST_TOOLS

    assert "list_routines" in MEETING_ANALYST_TOOLS
    for key in (
        "TINA_STRANDS_PARALLEL_TOOLS",
        "TINA_STRANDS_MAX_TOOL_CONCURRENCY",
        "TINA_STRANDS_CONTEXT_COMPRESSION",
        "TINA_STRANDS_COMPRESSION_THRESHOLD",
        "TINA_STRANDS_CONTEXT_WINDOW",
    ):
        assert key in MODEL_AUTH_ENV_ALLOWLIST

    pilot_dockerfile = Path(__file__).resolve().parents[3] / "deploy" / "aws" / "workspace-pilot.Dockerfile"
    body = pilot_dockerfile.read_text(encoding="utf-8")
    assert "strands-agents[" in body
    assert "COPY core/agent/llm/strands_harness /app/llm/strands_harness" in body
    for mod in ("meeting_tools.py", "routine_tools.py", "task_tools.py", "ui_payloads.py", "utility_tools.py"):
        assert mod in body


def test_p0_p1_p2_retry_timeouts_deadlock_hooks_uisteps_and_swarm_streaming(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import patch

    from strands import Agent
    from strands.models import Model
    from strands.types.exceptions import ModelThrottledException

    from control_plane.workspace_reader import WorkspaceReader
    from llm.strands_harness.governance import SharedTurnGovernance
    from llm.strands_harness.hooks import TinaGovernanceHookProvider
    from llm.strands_harness.models import (
        TinaModelRetryStrategy,
        _ErrorNormalizingModel,
        _extract_http_status,
        build_strands_model,
    )
    from llm.unified.history import load_session
    from llm.unified.tools import ToolRouter

    ws = tmp_path / "ws"
    (ws / "notes" / "research").mkdir(parents=True)
    (ws / "README.md").write_text("# Root\n", encoding="utf-8")
    shared = tmp_path / "shared-team"
    shared.mkdir(parents=True)
    _clean_env(monkeypatch, ws)

    # ── P0-1 & P1-1: _extract_http_status + _ErrorNormalizingModel preserves ModelThrottledException for retry ──
    class _NestedRespErr(Exception):
        def __init__(self, code: int) -> None:
            super().__init__(f"HTTP {code} rate limit exceeded")
            self.response = SimpleNamespace(status_code=code)

    class _BotoLikeErr(Exception):
        def __init__(self, code: int) -> None:
            super().__init__("ThrottlingException")
            self.response = {"ResponseMetadata": {"HTTPStatusCode": code}}

    assert _extract_http_status(_NestedRespErr(429)) == 429
    assert _extract_http_status(_BotoLikeErr(503)) == 503

    attempts = {"n": 0}

    class _FlakyInnerModel(Model):
        def update_config(self, **kw):
            pass

        def get_config(self):
            return {"model_id": "gemini-3.1-flash-lite"}

        async def structured_output(self, *a, **kw):
            yield {}  # pragma: no cover

        async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
            del messages, tool_specs, system_prompt, kwargs
            attempts["n"] += 1
            if attempts["n"] == 1:
                raise _NestedRespErr(429)
            yield {"messageStart": {"role": "assistant"}}
            yield {"contentBlockStart": {"start": {}}}
            yield {"contentBlockDelta": {"delta": {"text": "Recovered after 429 retry."}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "end_turn"}}
            yield {"metadata": {"usage": {"inputTokens": 200, "outputTokens": 10}, "metrics": {"latencyMs": 5}}}

    router = ToolRouter(work=ws, allowed_tools={"Read", "Write"}, write_intent_text="Save research note")
    try:
        gov = SharedTurnGovernance(
            router=router,
            deadline=time.monotonic() + 60.0,
            voice_sandbox=False,
            emit_event=lambda _e: None,
        )
        wrapped = _ErrorNormalizingModel(
            _FlakyInnerModel(),
            provider_label="gemini",
            dialect="gemini",
            model_id="gemini-3.1-flash-lite",
            gov=gov,
        )
        retry_strat = TinaModelRetryStrategy(gov, max_attempts=3, base_delay=0.05, max_delay=0.1)
        ag = Agent(model=wrapped, tools=[], callback_handler=None, context_manager=False, retry_strategy=retry_strat)
        res = ag("Hello")
        assert attempts["n"] == 2
        assert "Recovered after 429 retry." in str(res)
        assert gov.last_step_context_tokens == 200

        # P2-2: aux_model with track_context_tokens=False records billing tokens WITHOUT overwriting last_step_context_tokens
        aux_wrapped = _ErrorNormalizingModel(
            _FlakyInnerModel(),
            provider_label="gemini",
            dialect="gemini",
            model_id="gemini-3.1-flash-lite",
            gov=gov,
            track_context_tokens=False,
        )
        attempts["n"] = 1  # succeed immediately on attempt 2
        ag_aux = Agent(model=aux_wrapped, tools=[], callback_handler=None, context_manager=False)
        ag_aux("Summarize")
        assert gov.usage_totals["input_tokens"] == 400
        assert gov.last_step_context_tokens == 200  # preserved!

        # Deadline-bounded retry refuses to sleep past gov.deadline
        tight_gov = SharedTurnGovernance(
            router=router,
            deadline=time.monotonic() + 0.5,
            voice_sandbox=False,
            emit_event=lambda _e: None,
        )
        tight_strat = TinaModelRetryStrategy(tight_gov, max_attempts=3, base_delay=5.0, max_delay=8.0)
        ev_mock = SimpleNamespace(exception=ModelThrottledException("429"), retry=False, stop_response=None)
        dec = asyncio.run(tight_strat.compute_retry_decision(ev_mock))
        assert dec.retry is False

        # P1-1: Native provider builders configure explicit HTTP timeouts (ms for Gemini, sec for Anthropic/OpenAI)
        # + Gemini thinking models (2.5 / 3) enforce >= 8192 max_output_tokens even under subagent 1500 cap.
        captured_init: dict[str, dict] = {}
        with patch("llm.strands_harness.models.GeminiModel", side_effect=lambda **kw: captured_init.setdefault("gemini", kw) or _FlakyInnerModel()):
            build_strands_model(
                TransportConfig(dialect="gemini", provider_label="gemini", model="gemini-2.5-flash", api_key="k", max_tokens=1500),
                gov=gov,
                system_blocks=[],
            )
        assert captured_init["gemini"]["client_args"]["http_options"]["timeout"] == 120_000
        assert captured_init["gemini"]["params"]["max_output_tokens"] == 8192

        captured_gemini_cases: dict[str, int] = {}
        for case_name, model_id, req_max in (
            ("gemini_3_sub", "gemini-3.1-flash-lite", 1500),
            ("gemini_25_high", "gemini-2.5-pro", 16384),
            ("gemini_20_non_thinking", "gemini-2.0-flash", 1500),
        ):
            with patch(
                "llm.strands_harness.models.GeminiModel",
                side_effect=lambda _cn=case_name, **kw: captured_gemini_cases.__setitem__(_cn, kw["params"]["max_output_tokens"]) or _FlakyInnerModel(),
            ):
                build_strands_model(
                    TransportConfig(dialect="gemini", provider_label="gemini", model=model_id, api_key="k", max_tokens=req_max),
                    gov=gov,
                    system_blocks=[],
                )
        assert captured_gemini_cases["gemini_3_sub"] == 8192
        assert captured_gemini_cases["gemini_25_high"] == 16384
        assert captured_gemini_cases["gemini_20_non_thinking"] == 1500

        with patch("llm.strands_harness.models.AnthropicModel", side_effect=lambda **kw: captured_init.setdefault("anthropic", kw) or _FlakyInnerModel()):
            build_strands_model(
                TransportConfig(dialect="anthropic", provider_label="anthropic", model="claude-sonnet-4-6", api_key="k"),
                gov=gov,
                system_blocks=[],
            )
        assert captured_init["anthropic"]["client_args"]["timeout"] == 120.0

        with patch("llm.strands_harness.models.OpenAIResponsesModel", side_effect=lambda **kw: captured_init.setdefault("openai-responses", kw) or _FlakyInnerModel()):
            build_strands_model(
                TransportConfig(dialect="openai-responses", provider_label="openai", model="gpt-5", api_key="k"),
                gov=gov,
                system_blocks=[],
            )
        assert captured_init["openai-responses"]["client_args"]["timeout"] == 120.0

        # P1-3: note_writer hook resolves "personal" alias to private slug and blocks foreign workspaces
        router.mounts["shared-team"] = {"path": str(shared), "role": "shared", "write": True}
        private_slug = next(k for k, v in router.mounts.items() if v.get("role") == "private")
        hook = TinaGovernanceHookProvider(
            gov,
            allow_writes=True,
            allowed_write_paths=frozenset({"notes/research/r.md"}),
            allowed_write_workspace=private_slug,
        )
        ev_alias = SimpleNamespace(
            tool_use={"toolUseId": "c1", "name": "create_wiki", "input": {"workspace": "personal", "path": "notes/research/r.md"}},
            cancel_tool=None,
        )
        hook._on_before_tool(ev_alias)
        assert ev_alias.cancel_tool is None

        ev_shared = SimpleNamespace(
            tool_use={"toolUseId": "c2", "name": "create_wiki", "input": {"workspace": "shared-team", "path": "notes/research/r.md"}},
            cancel_tool=None,
        )
        hook._on_before_tool(ev_shared)
        assert ev_shared.cancel_tool is not None and "workspace" in str(ev_shared.cancel_tool).lower()
    finally:
        router.close()

    # ── P1-2: Early GeneratorExit on >300 streamed events never deadlocks worker thread ──
    class _BurstTransport:
        def preflight(self, cfg: TransportConfig) -> Optional[str]:
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            del cfg, system_blocks, messages, tools, output_schema, deadline
            for idx in range(350):
                yield TextDelta(text=f"chunk-{idx} ")
            yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=50, output_tokens=350))

    h_burst = StrandsWorkspaceHarness(transport_factory=lambda _c: _BurstTransport())
    h_burst.prepare(ws, chat_root=ws)
    gen = h_burst.run_turn(ws, "Burst test", allowed_tools=("Read",))
    first_ev = next(gen)
    assert first_ev["type"] == "message-delta"
    t0 = time.monotonic()
    gen.close()
    assert (time.monotonic() - t0) < 2.0

    # ── P1-4, P2-1, P2-2: Swarm progressive critic streaming + done metadata + F5 ui_steps persistence ──
    monkeypatch.setenv("TINA_STRANDS_MULTIAGENT", "swarm")
    monkeypatch.setenv("TINA_OPENUI_MULTIAGENT", "0")
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    swarm_step = {"arch": 0, "critic": 0}

    class _SwarmStreamTransport:
        def preflight(self, cfg: TransportConfig) -> Optional[str]:
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            del cfg, messages, tools, output_schema, deadline
            sys_txt = "\n".join(system_blocks)
            if "You are `architect_agent`" in sys_txt:
                swarm_step["arch"] += 1
                if swarm_step["arch"] == 1:
                    yield ToolCallComplete(call=ToolCallPart(
                        call_id="ho1",
                        name="handoff_to_agent",
                        arguments={"agent_name": "critic_agent", "message": "Finalize table"},
                    ))
                    yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=40, output_tokens=10))
                    return
                yield TextDelta(text="Handed off to critic_agent.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=20, output_tokens=5))
                return
            if "You are `critic_agent`" in sys_txt:
                swarm_step["critic"] += 1
                if swarm_step["critic"] == 1:
                    yield ToolCallComplete(call=ToolCallPart(
                        call_id="ct1",
                        name="render_table",
                        arguments={
                            "title": "Rollout Matrix",
                            "columns": [{"label": "Option"}, {"label": "Risk"}],
                            "rows": [[{"text": "Strands"}, {"text": "Low"}]],
                        },
                    ))
                    yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=60, output_tokens=20))
                    return
                yield TextDelta(text="Part 1: ")
                yield TextDelta(text="Strands is ready.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=80, output_tokens=15))
                return
            yield TextDelta(text="Done.")
            yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=20, output_tokens=5))

    h_swarm = StrandsWorkspaceHarness(transport_factory=lambda _c: _SwarmStreamTransport())
    h_swarm.prepare(ws, chat_root=ws)
    swarm_events = list(h_swarm.run_turn(ws, "/council compare rollout", allowed_tools=("Read", "Grep", "Glob")))
    done_ev = swarm_events[-1]
    assert done_ev["ok"] is True
    assert done_ev["runner"] == "strands"
    assert done_ev["topology"] == "swarm"
    assert done_ev["reply"] == "Part 1: Strands is ready."

    # Progressive streaming: critic chunks emitted incrementally (not a single lump, not duplicated)
    deltas = [e["text"] for e in swarm_events if e["type"] == "message-delta"]
    assert "".join(deltas) == "Part 1: Strands is ready."
    assert len(deltas) >= 2

    # P1-4: Turn-2 LLM history has zero tool_calls, while WorkspaceReader F5 reload STILL sees render_table GenUI card!
    sid = done_ev["sessionId"]
    assert sid
    reloaded_msgs, _ = load_session(ws, sid)
    assert len(reloaded_msgs) == 2
    assert reloaded_msgs[1].tool_calls == ()

    # Read JSONL directly via WorkspaceReader's unified history parser
    reader = WorkspaceReader(str(tmp_path))
    hist = reader._unified_history([ws], sid)
    assert hist and len(hist) == 2
    tool_steps = hist[1].get("tool_steps") or []
    table_steps = [st for st in tool_steps if st.get("tool") == "render_table"]
    assert len(table_steps) == 1
    assert table_steps[0]["data"]["kind"] == "viz_table"


# ---------------------------------------------------------------------------
# 8. L2 Session Archive (Cross-Turn Durability, Disk Redaction, TTL/Cap) & Specialist Offload
# ---------------------------------------------------------------------------


def test_l2_session_archive_persists_across_turns_and_scrubs_secrets_on_disk(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Turn 1 offloads an oversized doc into L2 Session Archive on disk (scrubbing raw secrets),
    and a brand-new StrandsWorkspaceHarness on Turn 2 retrieves that exact `[ref: <id>]` directly
    from disk via `retrieve_context` without calling `read_wiki` again.
    """
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
    from llm.strands_harness.context import RETRIEVAL_TOOL_NAME, session_archive_dir

    ws = tmp_path / "ws"
    (ws / "notes").mkdir(parents=True)
    secret = "sk-l2-archive-secret-991122"
    filler = "\n".join(
        f"[00:{i // 60:02d}:{i % 60:02d}] Speaker_{i % 3}: Quarterly roadmap line #{i} discussing Fargate latency metrics."
        for i in range(1, 140)
    )
    needle = f"\n[01:12:30] Minh: DECISION-L2-PERSIST-88 approved with token={secret} for Q4 launch.\n"
    (ws / "notes" / "big-meeting.md").write_text("# Big Meeting\n" + filler[:6500] + needle + filler[6500:], encoding="utf-8")

    _clean_env(monkeypatch, ws)
    monkeypatch.setenv("GEMINI_API_KEY", secret)
    monkeypatch.setenv("TINA_STRANDS_TOOL_OFFLOAD_TOKENS", "1200")

    turn1_ref: dict[str, str] = {}
    t1_step = 0

    class _Turn1Transport:
        def preflight(self, cfg: TransportConfig) -> Optional[str]:
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            nonlocal t1_step
            del cfg, system_blocks, tools, output_schema, deadline
            t1_step += 1
            if t1_step == 1:
                yield ToolCallComplete(call=ToolCallPart(
                    call_id="l2_read_1",
                    name="read_wiki",
                    arguments={"workspace": "seed", "path": "notes/big-meeting.md"},
                ))
                yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=400, output_tokens=30))
                return
            all_tr = "\n".join(tr.content for m in messages for tr in m.tool_results)
            m_ref = re.search(r"\[ref:\s*([^\]]+)\]", all_tr)
            assert m_ref, f"Expected [ref: ...] offload placeholder, got: {all_tr[:300]}"
            turn1_ref["id"] = m_ref.group(1).strip()
            # Deliberately omit ref ID from visible assistant prose so Turn 2 MUST discover it from replayed tool_results!
            yield TextDelta(text="Summarized the big meeting notes for you.")
            yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=900, output_tokens=40))

    exp1 = InMemorySpanExporter()
    h1 = StrandsWorkspaceHarness(transport_factory=lambda _c: _Turn1Transport(), span_exporter=exp1)
    h1.prepare(ws, chat_root=ws)
    ev1 = list(h1.run_turn(ws, "Read notes/big-meeting.md", allowed_tools=("Read", "Grep", "Glob")))
    assert ev1[-1]["ok"] is True
    sid = ev1[-1]["sessionId"]
    assert sid and turn1_ref.get("id")

    # Verify L2 archive directory exists on disk and NEVER stores raw secrets on disk
    arch_dir = session_archive_dir(ws, sid)
    assert arch_dir is not None and arch_dir.is_dir()
    arch_files = [p for p in arch_dir.rglob("*") if p.is_file()]
    assert arch_files, "Expected persisted L2 archive files on disk"
    for fp in arch_files:
        raw_disk = fp.read_text(encoding="utf-8", errors="ignore")
        assert secret not in raw_disk, f"Raw secret leaked to L2 archive disk file {fp}!"
    assert any("DECISION-L2-PERSIST-88" in fp.read_text(encoding="utf-8", errors="ignore") for fp in arch_files)

    # Verify canonical JSONL persisted the compact `[ref: <id>]` preview (zero raw secret) so Turn 2 sees the ref!
    jsonl_path = ws / ".claude" / "tina-unified" / f"{sid}.jsonl"
    jsonl_raw = jsonl_path.read_text(encoding="utf-8")
    assert f"[ref: {turn1_ref['id']}]" in jsonl_raw or turn1_ref["id"] in jsonl_raw
    assert secret not in jsonl_raw

    tiers_1 = [
        (getattr(sp, "attributes", None) or {}).get("tina.archive_tier")
        for sp in exp1.get_finished_spans()
        if (getattr(sp, "attributes", None) or {}).get("tina.archive_tier")
    ]
    assert "session_disk" in tiers_1

    # Turn 2: BRAND-NEW StrandsWorkspaceHarness (simulating ephemeral ECS container restart!)
    # Discovers Turn 1's `[ref: <id>]` EXCLUSIVELY from Turn 2's replayed JSONL `tool_results` and retrieves
    # full content directly from L2 disk archive without calling `read_wiki` again!
    t2_step = 0
    retrieved_blob: list[str] = []

    class _Turn2Transport:
        def preflight(self, cfg: TransportConfig) -> Optional[str]:
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            nonlocal t2_step
            del cfg, system_blocks, tools, output_schema, deadline
            t2_step += 1
            if t2_step == 1:
                replayed_tr = "\n".join(tr.content for m in messages for tr in m.tool_results)
                m_replayed = re.search(r"\[ref:\s*([^\]]+)\]", replayed_tr)
                assert m_replayed, f"Turn 2 replayed tool_results missing [ref: <id>]: {replayed_tr[:300]}"
                replayed_ref_id = m_replayed.group(1).strip()
                assert replayed_ref_id == turn1_ref["id"]
                yield ToolCallComplete(call=ToolCallPart(
                    call_id="l2_ret_2",
                    name=RETRIEVAL_TOOL_NAME,
                    arguments={"reference": replayed_ref_id, "pattern": "DECISION-L2-PERSIST-88"},
                ))
                yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=600, output_tokens=30))
                return
            for m in messages:
                for tr in m.tool_results:
                    if tr.call_id == "l2_ret_2":
                        retrieved_blob.append(tr.content)
            yield TextDelta(text="Confirmed from L2 archive: DECISION-L2-PERSIST-88.")
            yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=950, output_tokens=35))

    exp2 = InMemorySpanExporter()
    h2 = StrandsWorkspaceHarness(transport_factory=lambda _c: _Turn2Transport(), span_exporter=exp2)
    h2.prepare(ws, chat_root=ws)
    ev2 = list(h2.run_turn(ws, "Quote DECISION-L2-PERSIST-88 from earlier", session=sid, allowed_tools=("Read", "Grep", "Glob")))
    assert ev2[-1]["ok"] is True
    assert "DECISION-L2-PERSIST-88" in ev2[-1]["reply"]
    joined_ret = "\n".join(retrieved_blob)
    assert "DECISION-L2-PERSIST-88" in joined_ret
    assert secret not in joined_ret
    # Turn 2 never called read_wiki — retrieved purely from L2 disk archive!
    t2_tools = [e["tool"] for e in ev2 if e["type"] == "tool-call"]
    assert t2_tools == [RETRIEVAL_TOOL_NAME]


def test_l2_archive_security_pruning_size_cap_and_voice_zero_disk(
    tmp_path: Path,
) -> None:
    """Verify path-traversal sanitization, TTL & max-session pruning, per-session byte cap, and voice_sandbox zero-disk."""
    import asyncio
    import os
    from strands.types.exceptions import StorageError
    from llm.strands_harness.context import (
        _RedactingSessionStorage,
        _prune_stale_archives,
        archive_storage_tier,
        build_context_manager,
        sanitize_archive_session_id,
    )

    assert sanitize_archive_session_id("..") is None
    assert sanitize_archive_session_id("...") is None
    assert sanitize_archive_session_id("") is None
    safe = sanitize_archive_session_id("../etc/passwd")
    assert safe is not None and ".." not in safe and "/" not in safe
    # P2: Distinct dirty session IDs that sanitize to similar stems never collide
    assert sanitize_archive_session_id("session/a") != sanitize_archive_session_id("session:a")
    assert sanitize_archive_session_id("unified-abc123") == "unified-abc123"

    # Voice sandbox & structured_output MUST create zero archive directories on disk
    ws = tmp_path / "ws"
    ws.mkdir()
    cm_voice, en_voice = build_context_manager(voice_sandbox=True, chat_root=ws, session_id="sess-voice")
    assert cm_voice is False and en_voice is False
    assert archive_storage_tier(cm_voice) == "off"
    assert not (ws / ".claude" / "tina-unified" / "archives").exists()

    cm_json, en_json = build_context_manager(structured_output=True, chat_root=ws, session_id="sess-json")
    assert cm_json is False and en_json is False
    assert not (ws / ".claude" / "tina-unified" / "archives").exists()

    # P1: Symlinked session archive path fails closed to L1 memory
    archives_root = ws / ".claude" / "tina-unified" / "archives"
    archives_root.mkdir(parents=True)
    outside = tmp_path / "outside_dir"
    outside.mkdir()
    (archives_root / "sym_session").symlink_to(outside)
    cm_sym, en_sym = build_context_manager(chat_root=ws, session_id="sym_session")
    assert en_sym is True
    assert archive_storage_tier(cm_sym) == "memory"

    # TTL & max_sessions pruning removes expired & oldest dirs while preserving active_sid & ignoring symlinks
    for name, age_sec in (("old_expired", 90 * 3600), ("s1", 300), ("s2", 200), ("s3", 100), ("active_s", 10)):
        d = archives_root / name
        d.mkdir()
        (d / "item").write_text("x", encoding="utf-8")
        ts = time.time() - age_sec
        os.utime(d, (ts, ts))
    _prune_stale_archives(archives_root, active_sid="active_s", ttl_sec=72 * 3600, max_sessions=3)
    remaining = sorted(p.name for p in archives_root.iterdir() if not p.is_symlink() and p.is_dir())
    assert "old_expired" not in remaining
    assert "active_s" in remaining
    assert len(remaining) == 3

    # P0 + P1: Dynamic secrets_provider redacts write/read/search, and overwrite/delete adjust byte accounting
    cap_dir = archives_root / "cap_test"
    cap_dir.mkdir()
    dynamic_secrets = ["sk-cap-secret-111"]
    storage = _RedactingSessionStorage(
        session_dir=cap_dir,
        secrets_provider=lambda: tuple(dynamic_secrets),
        max_bytes=64 * 1024,
    )

    async def _exercise_cap() -> None:
        await storage.write("ok_key", b"hello sk-cap-secret-111 alpha")
        got = await storage.read("ok_key")
        assert got is not None and b"sk-cap-secret-111" not in got
        # Rotate/add a new dynamic secret mid-turn -> search() MUST also scrub it!
        await storage.write("dyn_key", b"token sk-rotated-midturn-222 beta")
        dynamic_secrets.append("sk-rotated-midturn-222")
        found = await storage.search("beta")
        assert found and all(b"sk-rotated-midturn-222" not in (r.data or b"") for r in found)
        # Overwrite + delete keep byte accounting accurate (no false cap exhaustion)
        for _ in range(4):
            await storage.write("reuse_key", b"Y" * (30 * 1024))
        await storage.delete("reuse_key")
        await storage.write("after_del", b"Z" * (40 * 1024))
        with pytest.raises(StorageError):
            await storage.write("too_big", b"X" * (70 * 1024))

    asyncio.run(_exercise_cap())


def test_specialist_offload_isolated_l1_archive_in_delegation(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Read-only specialist (`consult_wiki_researcher`) offloads oversized docs into its own isolated
    ephemeral L1 InMemoryStorage and retrieves exact quotes via `retrieve_context`, without touching
    the session's L2 disk archive.
    """
    from llm.strands_harness.context import RETRIEVAL_TOOL_NAME, build_specialist_context_manager, session_archive_dir

    # Kill-switch respected cleanly
    assert build_specialist_context_manager(enabled=False) == (False, False)
    assert build_specialist_context_manager(tool_offload_tokens=0) == (False, False)

    ws = tmp_path / "ws"
    (ws / "notes").mkdir(parents=True)
    filler = "\n".join(f"Line {i}: architecture specification notes for service deployment." for i in range(1, 220))
    (ws / "notes" / "huge-spec.md").write_text(
        "# Spec\n" + filler[:6500] + "\nSPEC-NEEDLE-7733: Use isolated L1 specialist archive.\n" + filler[6500:],
        encoding="utf-8",
    )

    _clean_env(monkeypatch, ws)
    monkeypatch.setenv("TINA_STRANDS_MULTIAGENT", "delegation")
    monkeypatch.setenv("TINA_STRANDS_TOOL_OFFLOAD_TOKENS", "1200")

    orch_step = 0
    sub_step = 0
    spec_retrieved = False

    class _SpecOffloadTransport:
        def preflight(self, cfg: TransportConfig) -> Optional[str]:
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            nonlocal orch_step, sub_step, spec_retrieved
            del cfg, output_schema, deadline
            sys_txt = "\n".join(system_blocks)
            tool_names = [t.name for t in tools]
            if "Workspace Wiki & Task Researcher" in sys_txt:
                assert RETRIEVAL_TOOL_NAME in tool_names
                sub_step += 1
                if sub_step == 1:
                    yield ToolCallComplete(call=ToolCallPart(
                        call_id="sp_big",
                        name="read_wiki",
                        arguments={"workspace": "seed", "path": "notes/huge-spec.md"},
                    ))
                    yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=300, output_tokens=30))
                    return
                if sub_step == 2:
                    all_tr = "\n".join(tr.content for m in messages for tr in m.tool_results)
                    m_ref = re.search(r"\[ref:\s*([^\]]+)\]", all_tr)
                    assert m_ref, f"Specialist should offload oversized tool output: {all_tr[:300]}"
                    yield ToolCallComplete(call=ToolCallPart(
                        call_id="sp_ret",
                        name=RETRIEVAL_TOOL_NAME,
                        arguments={"reference": m_ref.group(1).strip(), "pattern": "SPEC-NEEDLE-7733"},
                    ))
                    yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=600, output_tokens=30))
                    return
                all_tr = "\n".join(tr.content for m in messages for tr in m.tool_results)
                assert "SPEC-NEEDLE-7733" in all_tr
                spec_retrieved = True
                yield TextDelta(text="Specialist verified SPEC-NEEDLE-7733 from @file: notes/huge-spec.md.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=700, output_tokens=40))
                return

            orch_step += 1
            if orch_step == 1:
                yield ToolCallComplete(call=ToolCallPart(
                    call_id="orch_sp",
                    name="consult_wiki_researcher",
                    arguments={"question": "Find SPEC-NEEDLE-7733 in notes/huge-spec.md"},
                ))
                yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=350, output_tokens=30))
                return
            yield TextDelta(text="Verified via specialist offload: SPEC-NEEDLE-7733 (@file: notes/huge-spec.md).")
            yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=500, output_tokens=35))

    h = StrandsWorkspaceHarness(transport_factory=lambda _c: _SpecOffloadTransport())
    h.prepare(ws, chat_root=ws)
    events = list(h.run_turn(ws, "Inspect notes/huge-spec.md", allowed_tools=("Read", "Grep", "Glob")))
    assert events[-1]["ok"] is True
    assert spec_retrieved is True
    assert "SPEC-NEEDLE-7733" in events[-1]["reply"]
    # Specialist used ephemeral L1 InMemoryStorage -> its raw oversized doc (`sp_big`) NEVER leaked to L2 disk!
    sid = events[-1]["sessionId"]
    arch_dir = session_archive_dir(ws, sid)
    if arch_dir is not None and arch_dir.exists():
        for fp in arch_dir.rglob("*"):
            if fp.is_file():
                assert "sp_big" not in fp.name
                assert "Line 100: architecture specification notes" not in fp.read_text(encoding="utf-8", errors="ignore")




