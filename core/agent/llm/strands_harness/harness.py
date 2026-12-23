"""StrandsWorkspaceHarness — AWS Strands Agents implementation of TINA's ``HarnessPort``.

Runs in-process inside TINA's isolated ECS Fargate / Docker worker container (zero Bedrock
AgentCore dependency), bridging Strands ``Agent.stream_async`` onto TINA's frozen ``UnitEvent``
sync stream while reusing:
- TINA's 24+ built-in Knowledge Wiki, Task, Live Meeting, Utility, and Reach tools (no Bash)
- Official MCP Python SDK (``strands.tools.mcp.MCPClient``) for external & gated MCP servers
- Standard OpenTelemetry (``StrandsTelemetry`` + ``TinaSanitizingSpanExporter``)
- Canonical cross-provider JSONL session history (``.claude/tina-unified/unified-<32hex>.jsonl``)
"""
from __future__ import annotations

import asyncio
import base64
from dataclasses import replace
import json
import logging
import os
from pathlib import Path
import queue
import re
import threading
import time
from typing import Any, Callable, Iterable, Iterator, Optional

import httpx
from opentelemetry.sdk.trace.export import SpanExporter
from strands import Agent
from strands.models import Model
from strands.tools.executors import SequentialToolExecutor
from strands.types.agent import Limits
from strands.types.content import ContentBlock, Message
from strands.types.exceptions import (
    ContextWindowOverflowException,
    EventLoopException,
    ModelNetworkException,
    ModelThrottledException,
)

from llm.citations import render_citations, safe_web_source
from llm.errors import LLMAuthError, LLMConfigError, LLMError, emit_provider_fallback_marker
from llm.http_client import StreamingSecretRedactor, redact_secrets, redact_value, runtime_env_secrets
from llm.openui_prompt import (
    StreamingOpenUiFollowUpSanitizer,
    has_untrusted_context_markers,
    sanitize_openui_followup_actions,
    should_enable_openui,
)
from llm.ports import harness_turn_timeout_sec
from llm.strands_harness.background_tasks import (
    BACKGROUND_MANAGE_TOOL_NAME,
    BACKGROUND_TASKS_CROSS_TURN_SYSTEM_HINT,
    BACKGROUND_TASKS_SYSTEM_HINT,
    DrainedBackgroundState,
    SessionBackgroundRegistry,
    active_task_summaries,
    build_background_tasks_config,
    get_background_registry,
    has_pending_or_undelivered_tasks,
)
from llm.strands_harness.context import (
    RETRIEVAL_TOOL_NAME,
    TINA_SUMMARIZATION_SYSTEM_PROMPT,
    archive_storage_tier,
    build_context_manager,
    flatten_messages_for_toolless_pass,
    resolve_context_compression_enabled,
)
from llm.strands_harness.executor import TinaHybridToolExecutor
from llm.strands_harness.governance import (
    MAX_CALLS_PER_STEP,
    MAX_TOOL_STEPS,
    SharedTurnGovernance,
    TurnBudgetExceeded,
    TurnCancelledError,
)
from llm.strands_harness.hooks import TinaGovernanceHookProvider
from llm.strands_harness.interventions import (
    TinaMcpApprovalIntervention,
    clear_interrupt_checkpoint,
    contains_redacted_placeholder,
    load_interrupt_checkpoint,
    normalize_approval_decision,
    parse_interrupt_resume_prompt,
    restore_agent_interrupt_state,
    save_interrupt_checkpoint,
)
from llm.strands_harness.mcp_bridge import StrandsMcpBridge
from llm.strands_harness.memory import (
    MEMORY_SEARCH_TOOL_NAME,
    build_memory_manager,
    resolve_memory_mode,
)
from llm.strands_harness.models import build_retry_strategy, build_strands_model
from llm.strands_harness.multiagent import (
    SPECIALIST_TOOL_NAMES,
    build_delegation_tools,
    openui_multiagent_enabled,
    parse_research_request,
    resolve_multiagent_max_tokens,
    resolve_subagent_config,
    run_council_swarm,
    run_research_graph,
    select_topology,
    select_topology_with_decision,
)
from llm.strands_harness.skills import SKILLS_TOOL_NAME, build_skills_plugin
from llm.strands_harness.telemetry import (
    attach_span_exporter,
    configure_strands_telemetry,
    force_flush_strands_telemetry,
)
from llm.strands_harness.todos import TODO_WRITE_TOOL_NAME, build_todos_plugin
from llm.strands_harness.tools import build_builtin_strands_tools
from llm.unified.harness import _redact_steps, _validate_structured_reply
from llm.unified.history import (
    append_turn,
    load_session,
    new_session_id,
    transcript_bytes as history_transcript_bytes,
)
from llm.unified.prompt import build_turn_prompts, sanitize_assistant_markdown
from llm.unified.tools import ToolRouter
from llm.unified.transports import StreamingToolTransport, resolve_transport_config, transport_for_dialect
from llm.unified.transports.bedrock import _ThinkingTagStripper
from llm.unified.types import (
    CanonicalMessage,
    ThinkingPart,
    ToolCallPart,
    ToolResultPart,
    TransportConfig,
    TurnStep,
)
from llm.workspace_tools import split_prompt, strip_thinking

_MAX_STREAMED_THINKING_CHARS = 32_000
_THINKING_COALESCE_CHARS = 120
_THINKING_COALESCE_SEC = 0.10
_OFFLOAD_REF_RE = re.compile(r"\[ref:\s*[^\]]+\]")


def _extract_offloaded_tool_results(messages: Iterable[Any]) -> dict[str, str]:
    """Collect Strands ``Offload.truncate`` previews carrying ``[ref: <id>]`` keyed by ``toolUseId``.

    When backed by persistent L2 Session Archive (``archive_tier == "session_disk"``), persisting
    these compact previews into canonical JSONL lets Turn 2+ see the exact ``[ref: <id>]`` pointers
    in replayed history and call ``retrieve_context`` directly without re-running upstream tools.
    """
    out: dict[str, str] = {}
    for msg in messages:
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        content = msg.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict):
                continue
            tr = block.get("toolResult")
            if not isinstance(tr, dict):
                continue
            call_id = str(tr.get("toolUseId") or "").strip()
            if not call_id:
                continue
            parts: list[str] = []
            for item in (tr.get("content") or ()):
                if isinstance(item, dict) and isinstance(item.get("text"), str):
                    parts.append(item["text"])
            if not parts:
                continue
            joined = "\n".join(parts)
            if _OFFLOAD_REF_RE.search(joined):
                out[call_id] = joined
    return out


def _unwrap_strands_exc(exc: BaseException) -> BaseException:
    """Unwrap Strands ``EventLoopException`` so TINA handles typed domain exceptions cleanly."""
    seen: set[int] = set()
    cur: BaseException = exc
    while isinstance(cur, EventLoopException) and isinstance(cur.original_exception, BaseException):
        if id(cur) in seen:
            break
        seen.add(id(cur))
        cur = cur.original_exception
    return cur


def _canonical_to_strands_messages(
    prior: list[CanonicalMessage],
    *,
    target_dialect: str = "",
) -> tuple[list[Message], dict[int, tuple[ThinkingPart, ...]], dict[str, dict[str, Any]]]:
    """Convert canonical history messages into provider-safe Strands ``Message`` list + replay metadata."""
    out: list[Message] = []
    thinking_by_idx: dict[int, tuple[ThinkingPart, ...]] = {}
    provider_meta_by_call: dict[str, dict[str, Any]] = {}

    for msg in prior:
        if msg.role == "user":
            if msg.text:
                out.append({"role": "user", "content": [{"text": msg.text}]})
        elif msg.role == "assistant":
            blocks: list[ContentBlock] = []
            if msg.thinking:
                matching = tuple(
                    th for th in msg.thinking
                    if not th.truncated and (not target_dialect or not th.dialect or th.dialect == target_dialect)
                )
                if matching:
                    thinking_by_idx[len(out)] = matching
                    for th in matching:
                        if th.redacted_data and target_dialect in ("anthropic", "bedrock"):
                            try:
                                raw_bytes = base64.b64decode(th.redacted_data)
                                blocks.append({"reasoningContent": {"redactedContent": raw_bytes}})
                                continue
                            except (ValueError, TypeError):
                                pass
                        if th.text or th.signature:
                            # Always populate "text" so GeminiModel._format_request_content_part never KeyErrors.
                            rt: dict[str, Any] = {"text": th.text or ""}
                            if th.signature:
                                rt["signature"] = th.signature
                            blocks.append({"reasoningContent": {"reasoningText": rt}})
            if msg.text:
                blocks.append({"text": msg.text})
            for tc in msg.tool_calls:
                if tc.provider_meta:
                    provider_meta_by_call[tc.call_id] = dict(tc.provider_meta)
                tu_block: dict[str, Any] = {
                    "toolUseId": tc.call_id,
                    "name": tc.name,
                    "input": tc.arguments if isinstance(tc.arguments, dict) else {},
                }
                if target_dialect == "gemini" and isinstance(tc.provider_meta.get("gemini_thought_signature"), str):
                    sig_val = tc.provider_meta["gemini_thought_signature"].strip()
                    if sig_val:
                        tu_block["reasoningSignature"] = sig_val
                blocks.append({"toolUse": tu_block})
            if blocks:
                out.append({"role": "assistant", "content": blocks})
        elif msg.role == "tool" and msg.tool_results:
            tr_blocks: list[ContentBlock] = [
                {
                    "toolResult": {
                        "toolUseId": tr.call_id,
                        "status": "error" if tr.is_error else "success",
                        "content": [{"text": tr.content}],
                    }
                }
                for tr in msg.tool_results
            ]
            out.append({"role": "user", "content": tr_blocks})
    return out, thinking_by_idx, provider_meta_by_call


_flatten_messages_for_toolless_pass = flatten_messages_for_toolless_pass


class StrandsWorkspaceHarness:
    """AWS Strands Agents ``HarnessPort`` implementation (``TINA_RUNNER=strands``)."""

    name = "strands"

    def __init__(
        self,
        *,
        transport_factory: Optional[Callable[[TransportConfig], StreamingToolTransport]] = None,
        http_transport: Optional[httpx.BaseTransport] = None,
        bedrock_client_factory: Optional[Callable[[float], Any]] = None,
        model_factory: Optional[Callable[[TransportConfig], Model]] = None,
        span_exporter: Optional[SpanExporter] = None,
        background_registry: Optional[SessionBackgroundRegistry] = None,
    ) -> None:
        self._chat_root: Optional[Path] = None
        self._transport_factory = transport_factory
        self._http_transport = http_transport
        self._bedrock_client_factory = bedrock_client_factory
        self._model_factory = model_factory
        self._span_exporter = span_exporter
        self._bg_registry = background_registry or get_background_registry()

    def has_active_background_tasks(self, session: Optional[str] = None) -> bool:
        if session is None:
            return self._bg_registry.has_active_tasks()
        key = SessionBackgroundRegistry.make_session_key(self._chat_root, session)
        return self._bg_registry.has_active_tasks(key)

    def cancel_background_tasks(self, session: Optional[str] = None) -> int:
        if session is None:
            return self._bg_registry.cancel_all()
        key = SessionBackgroundRegistry.make_session_key(self._chat_root, session)
        return self._bg_registry.cancel_all(key)

    def prepare(self, work: Path, chat_root: Optional[Path] = None) -> None:
        self._chat_root = (chat_root or work).resolve()

    def transcript_bytes(self, work: Path, session_id: str) -> int:
        root = self._chat_root or Path(work)
        return history_transcript_bytes(root, session_id)

    def preflight(self) -> Optional[str]:
        try:
            cfg = resolve_transport_config()
            transport = (
                self._transport_factory(cfg)
                if self._transport_factory is not None
                else transport_for_dialect(
                    cfg.dialect,
                    http_transport=self._http_transport,
                    bedrock_client_factory=self._bedrock_client_factory,
                )
            )
            return transport.preflight(cfg)
        except LLMConfigError as exc:
            return str(exc)

    def run_turn(
        self,
        work: Path,
        prompt: str,
        *,
        allowed_tools: Iterable[str] = (),
        session: Optional[str] = None,
        model: Optional[str] = None,
        mcp_config: Optional[str] = None,
        gated_mcp_servers: Iterable[str] = (),
        mcp_servers: Optional[dict] = None,
        mcp_env: Optional[dict[str, str]] = None,
        mcp_tools: Optional[dict[str, list[str]]] = None,
        output_schema: Optional[dict] = None,
        approval_handler: Optional[Callable[[dict], Optional[bool]]] = None,
    ) -> Iterator[dict]:
        del mcp_config  # Structured mcp_servers/mcp_env/mcp_tools route through StrandsMcpBridge.
        work = Path(work)
        allowed_set = set(allowed_tools)
        gated_set = set(gated_mcp_servers)
        voice_sandbox = not bool(allowed_set)
        raw_lookup_mode = (os.environ.get("TINA_LIVE_LOOKUP_MODE") or "").strip().lower()
        is_live_lookup = raw_lookup_mode in ("internal", "web")

        try:
            cfg = resolve_transport_config(model=model)
            preflight_transport = (
                self._transport_factory(cfg)
                if self._transport_factory is not None
                else transport_for_dialect(
                    cfg.dialect,
                    http_transport=self._http_transport,
                    bedrock_client_factory=self._bedrock_client_factory,
                )
            )
            preflight_err = preflight_transport.preflight(cfg)
        except LLMConfigError as exc:
            yield {"type": "done", "reply": str(exc), "sessionId": None, "ok": False, "staleSession": False}
            return
        if preflight_err:
            yield {"type": "done", "reply": preflight_err, "sessionId": None, "ok": False, "staleSession": False}
            return

        chat_root = self._chat_root
        prior_messages: list[CanonicalMessage] = []
        initial_taint = False
        resumed_root: Optional[Path] = None
        if session and not voice_sandbox and not is_live_lookup:
            history_root = chat_root or work
            try:
                prior_messages, initial_taint = load_session(history_root, session)
            except (OSError, ValueError):
                yield {
                    "type": "done",
                    "reply": "Workspace session expired or unavailable.",
                    "sessionId": None,
                    "ok": False,
                    "staleSession": True,
                }
                return
            resumed_root = history_root
            sid: Optional[str] = session
        elif not voice_sandbox and not is_live_lookup and chat_root is not None:
            sid = new_session_id()
        else:
            sid = None

        persist_root = chat_root or resumed_root
        session_persisted = bool(session and not voice_sandbox and not is_live_lookup)
        turn_context_raw, raw_user_text, raw_write_intent = split_prompt(prompt)
        has_prompt_sentinel = bool(raw_write_intent)
        write_intent_text = "" if (voice_sandbox or is_live_lookup) else raw_write_intent
        initial_research_spec = None if (voice_sandbox or is_live_lookup) else parse_research_request(prompt)
        if not voice_sandbox and not is_live_lookup and initial_research_spec is not None:
            # Server-injected `/research` block (strictly before CONTEXT_SENTINEL) explicitly authorizes
            # saving one research note; in research_graph mode, note_writer is further locked to that 1 path.
            write_intent_text = f"{write_intent_text}\nSave research note to wiki".strip()
        persisted_user_text = raw_user_text or prompt.strip()
        folded_untrusted_context = has_untrusted_context_markers(turn_context_raw)

        def _error_session_id() -> Optional[str]:
            return sid if session_persisted else None

        router: Optional[ToolRouter] = None
        router_transferred = False
        active_bg_plugin: list[Any] = [None]
        active_bg_tasks_out: list[dict[str, str]] = []
        mcp_bridge: Optional[StrandsMcpBridge] = None
        gov: Optional[SharedTurnGovernance] = None
        worker_thread_ref: list[Optional[threading.Thread]] = [None]
        all_secrets = cfg.secrets
        effective_user = prompt.strip()
        bg_session_key = SessionBackgroundRegistry.make_session_key(persist_root or work, sid)

        try:
            out_queue: queue.Queue[Any] = queue.Queue(maxsize=256)
            sentinel = object()
            cancel_signal = threading.Event()
            stream_closed = threading.Event()

            def _put_out(item: Any) -> bool:
                """Enqueue ``item`` onto ``out_queue`` without deadlocking if consumer cancels/exits."""
                while not cancel_signal.is_set() and not stream_closed.is_set():
                    try:
                        out_queue.put(item, timeout=0.1)
                        return True
                    except queue.Full:
                        continue
                return False

            def _drain_out_queue() -> None:
                while True:
                    try:
                        out_queue.get_nowait()
                    except queue.Empty:
                        break

            def _flushed_approval_handler(req: dict[str, Any]) -> Optional[bool]:
                assert approval_handler is not None
                if not cancel_signal.is_set():
                    fence = threading.Event()
                    try:
                        out_queue.put(("fence", fence), timeout=0.5)
                        fence.wait(timeout=1.0)
                    except queue.Full:
                        pass
                return approval_handler(req)

            effective_approval_handler = _flushed_approval_handler if approval_handler is not None else None

            # Built-in tools (Wiki, Task, Meeting, Utility, open_ui, tina-reach) stay in ToolRouter;
            # external MCP servers connect via the official Strands MCPClient bridge below.
            reach_only_servers = (
                {"tina-reach": mcp_servers["tina-reach"]}
                if isinstance(mcp_servers, dict) and "tina-reach" in mcp_servers
                else (None if mcp_servers is None else {})
            )
            router = ToolRouter(
                work=work,
                allowed_tools=allowed_set,
                write_intent_text=write_intent_text,
                initial_taint=initial_taint,
                gated_mcp_servers=gated_set,
                mcp_servers=reach_only_servers,
                mcp_env=mcp_env,
                mcp_tools=mcp_tools,
                approval_handler=effective_approval_handler,
                structured_output=(output_schema is not None),
                secrets=cfg.secrets,
                http_transport=self._http_transport,
            )

            # Move deadline computation BEFORE StrandsMcpBridge so MCP startup respects the turn budget.
            timeout_sec = harness_turn_timeout_sec(300.0)
            deadline = (time.monotonic() + timeout_sec) if timeout_sec > 0 else (time.monotonic() + 3600.0)

            if not voice_sandbox and not is_live_lookup and router.trusted_trigger and mcp_servers:
                mcp_bridge = StrandsMcpBridge(
                    work=work,
                    allowed_tools=allowed_set,
                    gated_servers=gated_set,
                    mcp_servers=mcp_servers,
                    mcp_env=mcp_env,
                    mcp_tools=mcp_tools,
                    http_transport=self._http_transport,
                    deadline=deadline,
                )

            all_secrets = tuple(dict.fromkeys((
                *cfg.secrets,
                *router.all_secrets,
                *(mcp_bridge.secrets if mcp_bridge is not None else ()),
                *runtime_env_secrets(),
            )))
            configure_strands_telemetry(custom_exporter=self._span_exporter, secrets=all_secrets)

            sub_cfg = resolve_subagent_config(cfg)
            decider_gov_holder: list[SharedTurnGovernance] = []

            def _make_decider_model() -> Any:
                dec_gov = SharedTurnGovernance(
                    router=router,
                    deadline=min(deadline, time.monotonic() + 3.5),
                    voice_sandbox=True,
                    secrets=all_secrets,
                    emit_event=lambda _ev: None,
                    allow_text_stream=False,
                )
                decider_gov_holder.append(dec_gov)
                return build_strands_model(
                    cfg=sub_cfg,
                    gov=dec_gov,
                    system_blocks=[],
                    output_schema=None,
                    http_timeout_sec=3.0,
                    transport_factory=self._transport_factory,
                    http_transport=self._http_transport,
                    bedrock_client_factory=self._bedrock_client_factory,
                    track_context_tokens=False,
                )

            # Resolve topology BEFORE single-turn OpenUI routing so stripping `/ui` can never
            # hijack `/council` or `/research` topologies (multi-agent OpenUI is wired per-node below).
            if is_live_lookup:
                topology = "single"
                research_spec = None
            else:
                with attach_span_exporter(self._span_exporter):
                    routing_decision = select_topology_with_decision(
                        raw_prompt=prompt,
                        effective_user=persisted_user_text,
                        router=router,
                        voice_sandbox=voice_sandbox,
                        output_schema=output_schema,
                        decision_model_factory=_make_decider_model,
                        secrets=all_secrets,
                    )
                topology = routing_decision.topology
                research_spec = (
                    parse_research_request(prompt, router.mounts)
                    if topology == "research_graph"
                    else None
                )
                if topology == "research_graph" and research_spec is None:
                    topology = "single"

            # Peek settled cross-turn background results ONLY for real persistent sessions and NEVER
            # feed untrusted web output into `research_graph`'s query planner. Delivery is committed
            # via `ack_for_session` strictly AFTER this turn succeeds (two-phase delivery).
            bg_drained = (
                self._bg_registry.peek_for_session(bg_session_key, secrets=all_secrets)
                if (
                    not voice_sandbox
                    and output_schema is None
                    and sid is not None
                    and topology != "research_graph"
                )
                else DrainedBackgroundState()
            )
            bg_tainted = bool(bg_drained.tainted)
            if bg_tainted or folded_untrusted_context or is_live_lookup:
                router.external_taint = True
            for src in bg_drained.sources:
                url = src.get("url", "")
                if url and url not in router._source_urls:  # noqa: SLF001
                    router._source_urls.add(url)  # noqa: SLF001
                    router.sources.append({"url": url, "title": src.get("title") or url})

            openui_input_text = raw_write_intent if has_prompt_sentinel else raw_user_text
            openui_mode = (
                "off"
                if (is_live_lookup or topology in ("research_graph", "swarm"))
                else should_enable_openui(
                    openui_input_text,
                    interactive=router.is_interactive,
                    voice_sandbox=voice_sandbox,
                    output_schema=output_schema,
                    allow_auto=has_prompt_sentinel,
                )
            )
            effective_initial_taint = initial_taint or folded_untrusted_context or bg_tainted
            all_tool_names = [
                *router.tool_names,
                *(t.tool_name for t in (mcp_bridge.tools if mcp_bridge is not None else ())),
            ]
            system_blocks, effective_user, _wi, prefers_vi = build_turn_prompts(
                work,
                prompt,
                mounts=router.mounts,
                tool_names=all_tool_names,
                has_reach=router.has_reach,
                read_only=router.read_only,
                voice_sandbox=voice_sandbox,
                interactive=router.is_interactive,
                structured_output=(output_schema is not None),
                openui_mode=openui_mode,
                openui_allow_followup=not effective_initial_taint,
            )
            if bg_drained.prompt_block and not voice_sandbox and output_schema is None:
                effective_user = f"{bg_drained.prompt_block}\n\n{effective_user}"

            multiagent_steps = max(MAX_TOOL_STEPS, 28) if topology != "single" else MAX_TOOL_STEPS
            multiagent_token_cap = resolve_multiagent_max_tokens() if topology != "single" else 0

            gov = SharedTurnGovernance(
                router=router,
                deadline=deadline,
                voice_sandbox=voice_sandbox,
                gated_servers=gated_set,
                approval_handler=effective_approval_handler,
                secrets=all_secrets,
                emit_event=lambda ev: _put_out(("ev", ev)),
                external_tools=mcp_bridge.metadata if mcp_bridge is not None else None,
                max_steps=multiagent_steps,
                max_calls_per_step=MAX_CALLS_PER_STEP,
                max_total_tokens=multiagent_token_cap,
                allow_text_stream=(output_schema is None),
            )
            for dec_gov in decider_gov_holder:
                gov.record_usage(
                    input_tokens=dec_gov.usage_totals["input_tokens"],
                    output_tokens=dec_gov.usage_totals["output_tokens"],
                    cached_tokens=dec_gov.usage_totals["cached_tokens"],
                    cache_write_tokens=dec_gov.usage_totals["cache_write_tokens"],
                    thinking_tokens=dec_gov.usage_totals["thinking_tokens"],
                    track_context=False,
                    dialect=sub_cfg.dialect,
                )

            prior_strands, prior_thinking_by_idx, prior_call_meta = _canonical_to_strands_messages(
                prior_messages,
                target_dialect=cfg.dialect,
            )
            gov.call_provider_meta.update(prior_call_meta)

            agent_ref: list[Optional[Agent]] = [None]
            compressed_flag = {"shifted": False}

            def _is_compressed() -> bool:
                if compressed_flag["shifted"]:
                    return True
                if not prior_strands or agent_ref[0] is None:
                    return False
                cur = agent_ref[0].messages
                if len(cur) < len(prior_strands) or any(
                    cur[idx] is not prior_strands[idx] for idx in range(len(prior_strands))
                ):
                    compressed_flag["shifted"] = True
                    return True
                return False

            def _make_primary_model(
                blocks: list[str],
                *,
                prior_thinking: Optional[dict] = None,
                min_max_tokens: Optional[int] = None,
                http_timeout_sec: Optional[float] = None,
            ) -> Model:
                eff_cfg = (
                    replace(cfg, max_tokens=max(cfg.max_tokens, min_max_tokens))
                    if min_max_tokens is not None and cfg.max_tokens < min_max_tokens
                    else cfg
                )
                return build_strands_model(
                    eff_cfg,
                    gov=gov,
                    system_blocks=blocks,
                    output_schema=output_schema,
                    prior_thinking_by_idx=prior_thinking,
                    is_compressed=_is_compressed,
                    http_timeout_sec=http_timeout_sec,
                    transport_factory=self._transport_factory,
                    http_transport=self._http_transport,
                    bedrock_client_factory=self._bedrock_client_factory,
                    model_factory=self._model_factory,
                )

            def _make_subagent_model(
                blocks: list[str],
                *,
                disable_caching: bool = False,
                track_context_tokens: bool = True,
                min_max_tokens: Optional[int] = None,
                http_timeout_sec: Optional[float] = None,
            ) -> Model:
                eff_sub_cfg = (
                    replace(sub_cfg, max_tokens=max(sub_cfg.max_tokens, min_max_tokens))
                    if min_max_tokens is not None and sub_cfg.max_tokens < min_max_tokens
                    else sub_cfg
                )
                return build_strands_model(
                    eff_sub_cfg,
                    gov=gov,
                    system_blocks=blocks,
                    output_schema=None,
                    prior_thinking_by_idx=None,
                    disable_caching=disable_caching,
                    track_context_tokens=track_context_tokens,
                    http_timeout_sec=http_timeout_sec,
                    transport_factory=self._transport_factory,
                    http_transport=self._http_transport,
                    bedrock_client_factory=self._bedrock_client_factory,
                    model_factory=self._model_factory,
                )

            delegation_tools = (
                build_delegation_tools(
                    gov=gov,
                    model_builder=_make_subagent_model,
                    cancel_signal=cancel_signal,
                    session_id=sid,
                )
                if topology == "delegation"
                else []
            )
            if delegation_tools:
                delegation_names = ", ".join(t.tool_name for t in delegation_tools)
                system_blocks = [
                    *system_blocks,
                    (
                        "## Read-only specialist delegation tools\n"
                        f"You also have read-only specialist sub-agents ({delegation_names}) for complex multi-source "
                        "investigations across workspace docs, meetings, and public web. Use them when combining "
                        "multiple sources; answer straightforward single-source questions directly without extra hops. "
                        "Only you hold write/task/navigation tools."
                    ),
                ]

            agent_tools = [] if voice_sandbox else [
                *build_builtin_strands_tools(gov),
                *(mcp_bridge.tools if mcp_bridge is not None else ()),
                *delegation_tools,
            ]
            # Compute background_tasks policy + append system hint BEFORE building `strands_model`
            # so `TransportBridgeModel` (which snapshots `system_blocks` at init) matches `agent.system_prompt`.
            bg_config, bg_mode = build_background_tasks_config(
                tools=agent_tools,
                gated_servers=gated_set,
                voice_sandbox=(voice_sandbox or is_live_lookup),
                structured_output=(output_schema is not None),
                timeout_sec=min(120.0, max(15.0, gov.remaining_sec() - 5.0)),
                has_session_continuity=(sid is not None),
            )
            if bg_config is not None:
                system_blocks = [
                    *system_blocks,
                    (
                        BACKGROUND_TASKS_CROSS_TURN_SYSTEM_HINT
                        if bg_mode == "cross_turn"
                        else BACKGROUND_TASKS_SYSTEM_HINT
                    ),
                ]

            strands_model = _make_primary_model(system_blocks, prior_thinking=prior_thinking_by_idx)
            compression_wanted = (
                not voice_sandbox
                and not is_live_lookup
                and output_schema is None
                and resolve_context_compression_enabled()
            )
            aux_summary_model = (
                _make_subagent_model(
                    [TINA_SUMMARIZATION_SYSTEM_PROMPT],
                    disable_caching=True,
                    track_context_tokens=False,
                )
                if compression_wanted
                else None
            )
            ctx_manager, compression_enabled = build_context_manager(
                aux_model=aux_summary_model,
                voice_sandbox=(voice_sandbox or is_live_lookup),
                structured_output=(output_schema is not None),
                chat_root=persist_root,
                session_id=sid,
                secrets=all_secrets,
                secrets_provider=lambda: gov.all_secrets,
            )
            archive_tier = archive_storage_tier(ctx_manager)
            offloaded_tool_results: dict[str, str] = {}
            aux_memory_model = (
                build_strands_model(
                    replace(sub_cfg, max_tokens=min(sub_cfg.max_tokens, 512)),
                    gov=gov,
                    system_blocks=[],
                    output_schema=None,
                    prior_thinking_by_idx=None,
                    disable_caching=True,
                    track_context_tokens=False,
                    transport_factory=self._transport_factory,
                    http_transport=self._http_transport,
                    bedrock_client_factory=self._bedrock_client_factory,
                    model_factory=self._model_factory,
                )
                if (not voice_sandbox and not is_live_lookup and output_schema is None and resolve_memory_mode() == "full")
                else None
            )
            memory_manager, memory_mode = build_memory_manager(
                chat_root=persist_root,
                aux_model=aux_memory_model,
                voice_sandbox=(voice_sandbox or is_live_lookup),
                structured_output=(output_schema is not None),
                secrets=all_secrets,
                secrets_provider=lambda: gov.all_secrets,
                is_tainted=lambda: bool(effective_initial_taint or gov.external_taint),
                is_cancelled=lambda: bool(gov.cancelled or cancel_signal.is_set()),
            )
            mcp_intervention = (
                TinaMcpApprovalIntervention(gov, cancel_signal=cancel_signal)
                if (not voice_sandbox and not is_live_lookup)
                else None
            )
            todos_plugin, todos_mode = build_todos_plugin(
                voice_sandbox=(voice_sandbox or is_live_lookup),
                structured_output=(output_schema is not None),
                has_tools=bool(agent_tools),
                secrets_provider=lambda: gov.all_secrets,
                is_tainted=lambda: bool(effective_initial_taint or gov.external_taint),
            )
            skills_plugin, skills_mode = build_skills_plugin(
                voice_sandbox=(
                    voice_sandbox
                    or is_live_lookup
                    or topology in ("research_graph", "swarm")
                ),
                structured_output=(output_schema is not None),
                available_tools=all_tool_names,
                openui_enabled=(openui_mode in ("explicit", "auto")),
            )
            hybrid_executor = TinaHybridToolExecutor(
                gated_servers=gated_set,
                external_tools=gov.external_tools,
            )

            hooks = [
                TinaGovernanceHookProvider(
                    gov,
                    cancel_signal=cancel_signal,
                    forbid_openui_in_writes=not voice_sandbox,
                    approval_via_intervention=(mcp_intervention is not None),
                    prefers_vi=prefers_vi,
                    structured_output=(output_schema is not None),
                )
            ]
            system_prompt_text = "\n\n".join(b for b in system_blocks if b)

            agent_kwargs: dict[str, Any] = {
                "model": strands_model,
                "messages": prior_strands,
                "tools": agent_tools,
                "system_prompt": system_prompt_text,
                "callback_handler": None,
                "context_manager": ctx_manager,
                "hooks": hooks,
                "tool_executor": hybrid_executor,
                "retry_strategy": build_retry_strategy(gov),
                "trace_attributes": {
                    "tina.runner": "strands",
                    "tina.dialect": cfg.dialect,
                    "tina.provider": cfg.provider_label,
                    "tina.voice_sandbox": voice_sandbox,
                    "tina.multiagent.mode": topology,
                    "tina.routing.source": routing_decision.source,
                    "tina.parallel_tools": hybrid_executor._parallel_enabled,  # noqa: SLF001
                    "tina.context_compression": compression_enabled,
                    "tina.archive_enabled": compression_enabled,
                    "tina.archive_tier": archive_tier,
                    "tina.memory_mode": memory_mode,
                    "tina.background_tasks": bg_mode,
                    "tina.todos_mode": todos_mode,
                    "tina.skills_mode": skills_mode,
                    "tina.hitl_mode": "strands_interventions" if mcp_intervention is not None else "off",
                    "session.id": sid or "ephemeral",
                },
            }
            if mcp_intervention is not None:
                agent_kwargs["interventions"] = [mcp_intervention]
            if memory_manager is not None:
                agent_kwargs["memory_manager"] = memory_manager
            if bg_config is not None:
                agent_kwargs["background_tasks"] = bg_config
            active_plugins = [p for p in (todos_plugin, skills_plugin) if p is not None]
            if active_plugins:
                agent_kwargs["plugins"] = active_plugins
            agent = Agent(**agent_kwargs)
            active_bg_plugin[0] = getattr(agent, "_background_tasks", None)

            # Check for a durable interrupt checkpoint left by a restarted worker on this session.
            resume_prompt_spec = (
                parse_interrupt_resume_prompt(prompt)
                if (not voice_sandbox and not is_live_lookup and session is not None)
                else None
            )
            restored_checkpoint: Optional[dict[str, Any]] = None
            if not voice_sandbox and not is_live_lookup and session is not None and persist_root is not None and sid is not None:
                saved_chk = load_interrupt_checkpoint(persist_root, sid)
                if saved_chk is not None:
                    if (
                        resume_prompt_spec is not None
                        and mcp_intervention is not None
                        and restore_agent_interrupt_state(agent, saved_chk)
                    ):
                        restored_checkpoint = saved_chk
                    else:
                        # User sent a new unrelated prompt abandoning the interrupted turn -> clean up stale file.
                        clear_interrupt_checkpoint(persist_root, sid)
            agent_ref[0] = agent

            emitted_text_parts: list[str] = []
            step_text_parts: list[str] = []
            needs_paragraph_sep = False
            emitted_thinking_any = False
            needs_thinking_sep = False
            emitted_thinking_chars = 0
            thinking_buf: list[str] = []
            thinking_buf_len = 0
            thinking_last_flush = time.monotonic()

            text_redactor = StreamingSecretRedactor(all_secrets)
            think_redactor = StreamingSecretRedactor(all_secrets)
            openui_stream_sanitizer = StreamingOpenUiFollowUpSanitizer(
                is_tainted=lambda: bool(
                    effective_initial_taint or router.external_taint or topology == "research_graph"
                )
            )

            def _emit_text_delta(chunk: str) -> None:
                nonlocal needs_paragraph_sep
                if not chunk:
                    return
                if needs_paragraph_sep:
                    prev_text = "".join(emitted_text_parts)
                    if prev_text.strip() and not prev_text.endswith("\n\n") and not chunk.startswith("\n"):
                        sep = "\n" if prev_text.endswith("\n") else "\n\n"
                        _put_out(("ev", {"type": "message-delta", "text": sep}))
                        emitted_text_parts.append(sep)
                    needs_paragraph_sep = False
                _put_out(("ev", {"type": "message-delta", "text": chunk}))
                emitted_text_parts.append(chunk)

            def _push_text_delta(chunk: str) -> None:
                if not chunk:
                    return
                sanitized = openui_stream_sanitizer.feed(chunk)
                if sanitized:
                    _emit_text_delta(sanitized)

            def _flush_text_stream() -> None:
                tail_c = text_redactor.flush()
                if tail_c:
                    _push_text_delta(tail_c)
                tail_oui = openui_stream_sanitizer.flush()
                if tail_oui:
                    _emit_text_delta(tail_oui)

            def _flush_thinking() -> None:
                nonlocal thinking_buf_len, thinking_last_flush
                if not thinking_buf:
                    return
                payload = "".join(thinking_buf)
                thinking_buf.clear()
                thinking_buf_len = 0
                thinking_last_flush = time.monotonic()
                if payload:
                    _put_out(("ev", {"type": "thinking-delta", "text": payload}))

            def _push_thinking_delta(chunk: str, *, force_flush: bool = False) -> None:
                nonlocal emitted_thinking_any, needs_thinking_sep, emitted_thinking_chars, thinking_buf_len
                if not chunk or emitted_thinking_chars >= _MAX_STREAMED_THINKING_CHARS:
                    return
                piece = chunk
                if needs_thinking_sep and emitted_thinking_any and not piece.startswith("\n"):
                    piece = "\n\n" + piece
                needs_thinking_sep = False
                emitted_thinking_any = True
                room = _MAX_STREAMED_THINKING_CHARS - emitted_thinking_chars
                if len(piece) > room:
                    piece = piece[:room]
                emitted_thinking_chars += len(piece)
                thinking_buf.append(piece)
                thinking_buf_len += len(piece)
                now_mono = time.monotonic()
                if (
                    force_flush
                    or thinking_buf_len >= _THINKING_COALESCE_CHARS
                    or "\n\n" in piece
                    or (now_mono - thinking_last_flush) >= _THINKING_COALESCE_SEC
                    or emitted_thinking_chars >= _MAX_STREAMED_THINKING_CHARS
                ):
                    _flush_thinking()

            is_nova_model = cfg.dialect == "bedrock" and "amazon.nova" in (cfg.model or "").lower()

            async def _run_agent_stream(run_prompt: Any, *, use_tools: bool = True) -> str:
                nonlocal needs_paragraph_sep, needs_thinking_sep
                local_step_text: list[str] = []
                pending_tool_step_text = ""
                active_agent = agent
                effective_run_prompt = run_prompt
                nova_stripper = _ThinkingTagStripper() if is_nova_model else None

                def _flush_nova() -> None:
                    if nova_stripper is None:
                        return
                    rem = nova_stripper.flush()
                    if rem:
                        local_step_text.append(rem)
                        step_text_parts.append(rem)
                        if output_schema is None:
                            safe_rem = text_redactor.feed(rem)
                            if safe_rem:
                                _push_text_delta(safe_rem)

                if not use_tools:
                    # Flatten toolUse/toolResult blocks & merge adjacent user turns for strict provider compliance.
                    flat_msgs, effective_run_prompt = _flatten_messages_for_toolless_pass(
                        list(agent.messages),
                        run_prompt,
                    )
                    active_agent = Agent(
                        model=strands_model,
                        messages=flat_msgs,
                        tools=[],
                        system_prompt=system_prompt_text,
                        callback_handler=None,
                        context_manager=False,
                        hooks=[
                            TinaGovernanceHookProvider(
                                gov,
                                cancel_signal=cancel_signal,
                                allow_writes=False,
                                prefers_vi=prefers_vi,
                                structured_output=(output_schema is not None),
                            )
                        ],
                        tool_executor=SequentialToolExecutor(),
                        retry_strategy=build_retry_strategy(gov),
                        trace_attributes={
                            "tina.runner": "strands",
                            "tina.dialect": cfg.dialect,
                            "tina.provider": cfg.provider_label,
                            "tina.voice_sandbox": voice_sandbox,
                            "tina.archive_enabled": False,
                            "session.id": sid or "ephemeral",
                        },
                    )
                limits = Limits(turns=max(gov.max_steps, MAX_TOOL_STEPS) + 2)
                current_input: Any = effective_run_prompt
                try:
                    while True:
                        stream_result: Any = None
                        async for ev in active_agent.stream_async(current_input, limits=limits, cancel_signal=cancel_signal):
                            if cancel_signal.is_set():
                                break
                            if not isinstance(ev, dict):
                                continue
                            if "result" in ev:
                                stream_result = ev["result"]
                            elif "reasoningText" in ev and isinstance(ev["reasoningText"], str):
                                safe_t = think_redactor.feed(ev["reasoningText"])
                                if safe_t:
                                    _push_thinking_delta(safe_t)
                            elif "data" in ev and isinstance(ev["data"], str):
                                visible = nova_stripper.feed(ev["data"]) if nova_stripper is not None else ev["data"]
                                if not visible:
                                    continue
                                local_step_text.append(visible)
                                step_text_parts.append(visible)
                                if output_schema is None:
                                    safe_c = text_redactor.feed(visible)
                                    if safe_c:
                                        _push_text_delta(safe_c)
                            elif "message" in ev and isinstance(ev["message"], dict):
                                # End of one assistant/tool message cycle inside the Strands loop.
                                role = ev["message"].get("role")
                                if role == "assistant":
                                    _flush_nova()
                                    tail_t = think_redactor.flush()
                                    if tail_t:
                                        _push_thinking_delta(tail_t, force_flush=True)
                                    else:
                                        _flush_thinking()
                                    if output_schema is None:
                                        _flush_text_stream()
                                    has_tool_use = any(
                                        isinstance(b, dict) and "toolUse" in b
                                        for b in (ev["message"].get("content") or [])
                                    )
                                    if has_tool_use:
                                        pending_tool_step_text = "".join(local_step_text)
                                        local_step_text.clear()
                                        needs_thinking_sep = True
                                        if "".join(emitted_text_parts).strip():
                                            needs_paragraph_sep = True
                                elif role == "user":
                                    has_tool_result = any(
                                        isinstance(b, dict) and "toolResult" in b
                                        for b in (ev["message"].get("content") or [])
                                    )
                                    if has_tool_result:
                                        gov.flush_step(pending_tool_step_text)
                                        pending_tool_step_text = ""

                        if (
                            use_tools
                            and mcp_intervention is not None
                            and stream_result is not None
                            and getattr(stream_result, "stop_reason", None) == "interrupt"
                            and getattr(stream_result, "interrupts", None)
                            and not cancel_signal.is_set()
                            and not gov.cancelled
                        ):
                            interrupts_list = list(stream_result.interrupts or [])
                            pending_metas = [
                                mcp_intervention.pending_interrupt_meta[intr.id]
                                for intr in interrupts_list
                                if intr.id in mcp_intervention.pending_interrupt_meta
                            ]
                            save_interrupt_checkpoint(
                                persist_root,
                                sid,
                                agent=active_agent,
                                pending_meta=pending_metas,
                                secrets=gov.all_secrets,
                            )
                            resume_responses: list[dict[str, Any]] = []
                            all_explicitly_decided = True
                            cancel_reason = ""
                            for intr in interrupts_list:
                                meta = mcp_intervention.pending_interrupt_meta.get(intr.id)
                                if meta is None:
                                    decision = normalize_approval_decision(False)
                                else:
                                    raw_decision = await asyncio.to_thread(
                                        gov.request_external_approval,
                                        meta.ext_meta,
                                        meta.arguments,
                                        interrupt_id=intr.id,
                                        resumable=True,
                                    )
                                    decision = normalize_approval_decision(raw_decision)
                                if decision.action == "cancel":
                                    all_explicitly_decided = False
                                    cancel_reason = decision.reason or "Approval timed out or was cancelled."
                                    resume_responses.append({
                                        "interruptResponse": {
                                            "interruptId": intr.id,
                                            "response": decision.to_interrupt_response(),
                                        }
                                    })
                                    break
                                resume_responses.append({
                                    "interruptResponse": {
                                        "interruptId": intr.id,
                                        "response": decision.to_interrupt_response(),
                                    }
                                })
                            # Only clear durable checkpoint AFTER explicit human decisions (approve/deny/transform);
                            # timeouts/cancellations/crashes preserve the checkpoint so Resume can reopen it.
                            if all_explicitly_decided:
                                clear_interrupt_checkpoint(persist_root, sid)
                            else:
                                with gov.lock:
                                    gov.cancelled = True
                                cancel_signal.set()
                                gov.flush_orphaned_pending_calls(cancel_reason or "Workspace turn cancelled or timed out during approval.")
                                raise TurnCancelledError(cancel_reason or "Approval timed out or was cancelled.")
                            if cancel_signal.is_set():
                                gov.flush_orphaned_pending_calls("Workspace turn cancelled or timed out during approval.")
                                break
                            current_input = resume_responses
                            continue
                        break
                except EventLoopException as exc:
                    raise _unwrap_strands_exc(exc) from None
                finally:
                    if use_tools and archive_tier == "session_disk":
                        offloaded_tool_results.update(_extract_offloaded_tool_results(agent.messages))
                _flush_nova()
                tail_t = think_redactor.flush()
                if tail_t:
                    _push_thinking_delta(tail_t, force_flush=True)
                else:
                    _flush_thinking()
                if output_schema is None:
                    _flush_text_stream()
                if gov.cancelled:
                    gov.flush_orphaned_pending_calls("Workspace turn cancelled.")
                    raise TurnCancelledError("Workspace turn cancelled.")
                if cancel_signal.is_set() and gov.remaining_sec() <= 0.0:
                    gov.flush_orphaned_pending_calls("Workspace turn exceeded wall-clock deadline.")
                    raise TimeoutError("Workspace turn exceeded wall-clock deadline.")
                if cancel_signal.is_set():
                    gov.flush_orphaned_pending_calls("Workspace turn cancelled.")
                    raise TurnCancelledError("Workspace turn cancelled.")
                if not use_tools:
                    agent.messages = active_agent.messages
                return "".join(local_step_text)

            async def _drive_turn() -> str:
                ma_nova_stripper = _ThinkingTagStripper() if is_nova_model else None

                def _on_multiagent_text(chunk: str) -> None:
                    visible = ma_nova_stripper.feed(chunk) if ma_nova_stripper is not None else chunk
                    if not visible:
                        return
                    safe_c = text_redactor.feed(visible)
                    if safe_c:
                        _push_text_delta(safe_c)

                def _flush_multiagent_nova() -> None:
                    if ma_nova_stripper is None:
                        return
                    rem = ma_nova_stripper.flush()
                    if rem:
                        safe_c = text_redactor.feed(rem)
                        if safe_c:
                            _push_text_delta(safe_c)

                def _on_multiagent_thinking(chunk: str) -> None:
                    safe_t = think_redactor.feed(chunk)
                    if safe_t:
                        _push_thinking_delta(safe_t)

                multiagent_openui_enabled = bool(
                    openui_multiagent_enabled()
                    and router.is_interactive
                    and not voice_sandbox
                    and output_schema is None
                )
                if topology == "research_graph" and research_spec is not None:
                    research_reply = await run_research_graph(
                        research_spec=research_spec,
                        effective_user=effective_user,
                        prefers_vi=prefers_vi,
                        gov=gov,
                        primary_model_builder=lambda blocks: _make_primary_model(
                            blocks,
                            min_max_tokens=8192,
                            http_timeout_sec=50.0,
                        ),
                        subagent_model_builder=lambda blocks: _make_subagent_model(
                            blocks,
                            min_max_tokens=4096,
                            http_timeout_sec=50.0,
                        ),
                        cancel_signal=cancel_signal,
                        on_final_text_delta=_on_multiagent_text,
                        on_thinking_delta=_on_multiagent_thinking,
                        session_id=sid,
                        routing_source=routing_decision.source,
                        enable_openui=multiagent_openui_enabled,
                    )
                    _flush_multiagent_nova()
                    tail_t = think_redactor.flush()
                    if tail_t:
                        _push_thinking_delta(tail_t, force_flush=True)
                    else:
                        _flush_thinking()
                    _flush_text_stream()
                    raw_final = "".join(emitted_text_parts).strip() or (research_reply or "").strip()
                    final_reply = strip_thinking(raw_final) if "<thinking>" in raw_final else raw_final
                    gov.flush_step(final_reply)
                    return final_reply

                if topology == "swarm":
                    swarm_reply = await run_council_swarm(
                        effective_user=effective_user,
                        prefers_vi=prefers_vi,
                        gov=gov,
                        primary_model_builder=lambda blocks: _make_primary_model(blocks, http_timeout_sec=45.0),
                        subagent_model_builder=lambda blocks: _make_subagent_model(blocks, http_timeout_sec=45.0),
                        cancel_signal=cancel_signal,
                        on_final_text_delta=_on_multiagent_text,
                        on_thinking_delta=_on_multiagent_thinking,
                        session_id=sid,
                        routing_source=routing_decision.source,
                        enable_openui=multiagent_openui_enabled,
                        allow_followup_actions=not effective_initial_taint,
                    )
                    _flush_multiagent_nova()
                    tail_t = think_redactor.flush()
                    if tail_t:
                        _push_thinking_delta(tail_t, force_flush=True)
                    else:
                        _flush_thinking()
                    _flush_text_stream()
                    raw_final = "".join(emitted_text_parts).strip() or (swarm_reply or "").strip()
                    final_reply = strip_thinking(raw_final) if "<thinking>" in raw_final else raw_final
                    gov.flush_step(final_reply)
                    return final_reply

                initial_stream_input: Any = effective_user
                if restored_checkpoint is not None and resume_prompt_spec is not None:
                    pending_by_id = {
                        str(item.get("interrupt_id") or ""): item
                        for item in (restored_checkpoint.get("pending_approvals") or ())
                        if isinstance(item, dict)
                    }
                    per_id_map = (
                        resume_prompt_spec.get("responses")
                        if isinstance(resume_prompt_spec.get("responses"), dict)
                        else {}
                    )
                    restored_responses: list[dict[str, Any]] = []
                    spec_verb = str(
                        resume_prompt_spec.get("action") or resume_prompt_spec.get("decision") or ""
                    ).strip().lower()
                    spec_target_id = str(resume_prompt_spec.get("interrupt_id") or "").strip()
                    spec_has_args = any(
                        k in resume_prompt_spec
                        for k in ("arguments", "transformed_arguments", "input", "argument_patch", "patch")
                    )
                    all_restored_decided = True
                    for intr_id in list(agent._interrupt_state.interrupts.keys()):  # noqa: SLF001
                        meta_dict = pending_by_id.get(intr_id) or {}
                        saved_args = meta_dict.get("arguments") if isinstance(meta_dict.get("arguments"), dict) else {}
                        if intr_id in per_id_map:
                            decision = normalize_approval_decision(per_id_map[intr_id])
                        elif (
                            spec_verb
                            and spec_verb != "resume"
                            and (not spec_target_id or spec_target_id == intr_id)
                        ) or (spec_verb == "resume" and spec_has_args and (not spec_target_id or spec_target_id == intr_id)):
                            decision = normalize_approval_decision(resume_prompt_spec)
                        else:
                            tname = str(meta_dict.get("tool_name") or "")
                            ext_meta = gov.external_tools.get(tname)
                            if ext_meta is None:
                                decision = normalize_approval_decision(False)
                            else:
                                raw_dec = await asyncio.to_thread(
                                    gov.request_external_approval,
                                    ext_meta,
                                    saved_args,
                                    interrupt_id=intr_id,
                                    resumable=True,
                                )
                                decision = normalize_approval_decision(raw_dec)
                        # Fail closed if checkpoint redaction left literal [redacted] placeholders in MCP args.
                        if decision.action == "approve" and contains_redacted_placeholder(saved_args):
                            decision = normalize_approval_decision({
                                "action": "deny",
                                "reason": "Resumed arguments contain redacted placeholder values; re-submit full arguments.",
                            })
                        elif decision.action == "transform":
                            eff_args = decision.arguments if decision.arguments is not None else saved_args
                            if decision.arguments is not None and contains_redacted_placeholder(eff_args):
                                decision = normalize_approval_decision({
                                    "action": "deny",
                                    "reason": "Transformed arguments contain redacted placeholder values; re-submit full arguments.",
                                })
                            elif decision.argument_patch is not None:
                                merged_check = {**saved_args, **decision.argument_patch}
                                if contains_redacted_placeholder(merged_check):
                                    decision = normalize_approval_decision({
                                        "action": "deny",
                                        "reason": "Patched arguments still contain redacted placeholder values; re-submit full arguments.",
                                    })
                        if decision.action == "cancel":
                            all_restored_decided = False
                            restored_responses.append({
                                "interruptResponse": {
                                    "interruptId": intr_id,
                                    "response": decision.to_interrupt_response(),
                                }
                            })
                            break
                        restored_responses.append({
                            "interruptResponse": {
                                "interruptId": intr_id,
                                "response": decision.to_interrupt_response(),
                            }
                        })
                    if all_restored_decided:
                        clear_interrupt_checkpoint(persist_root, sid)
                    else:
                        gov.flush_orphaned_pending_calls("Workspace turn cancelled or timed out during approval resume.")
                        return (
                            "Đã tạm dừng tiếp tục phê duyệt công cụ."
                            if prefers_vi
                            else "Paused tool approval resume."
                        )
                    initial_stream_input = restored_responses
                elif resume_prompt_spec is not None:
                    missing_msg = (
                        "Không còn yêu cầu phê duyệt công cụ nào đang chờ tiếp tục trên phiên này."
                        if prefers_vi
                        else "There is no pending tool approval checkpoint left to resume on this session."
                    )
                    _put_out(("ev", {"type": "message-delta", "text": missing_msg}))
                    emitted_text_parts.append(missing_msg)
                    gov.flush_step(missing_msg)
                    return missing_msg

                try:
                    last_text = await _run_agent_stream(initial_stream_input, use_tools=not voice_sandbox)
                except TurnBudgetExceeded:
                    if not voice_sandbox and gov.remaining_sec() > 2.0:
                        with gov.lock:
                            gov.max_steps += 1
                            if gov.max_total_tokens > 0 and gov.budget_tokens >= gov.max_total_tokens:
                                # Allow one bounded tool-less synthesis call to summarize evidence already gathered.
                                gov.max_total_tokens = gov.budget_tokens + 8192
                        synth_prompt = (
                            "Đã hết lượt gọi công cụ trong lượt này. Không gọi thêm công cụ; "
                            "hãy tổng hợp câu trả lời cuối cùng bằng tiếng Việt dựa trên dữ liệu đã thu thập."
                            if prefers_vi
                            else "Tool step budget reached for this turn. Do not call more tools; "
                            "provide your best final answer now using the evidence already gathered."
                        )
                        last_text = await _run_agent_stream(synth_prompt, use_tools=False)
                    else:
                        raise

                if output_schema is not None:
                    validated, err = _validate_structured_reply(last_text, output_schema)
                    if err is not None and gov.remaining_sec() > 2.0:
                        with gov.lock:
                            gov.max_steps += 1
                            if gov.max_total_tokens > 0 and gov.budget_tokens >= gov.max_total_tokens:
                                gov.max_total_tokens = gov.budget_tokens + 4096
                        repair_prompt = (
                            f"Your previous response did not match the required JSON schema ({err}). "
                            "Return ONLY a single valid JSON document matching the schema, with no extra text."
                        )
                        last_text = await _run_agent_stream(repair_prompt, use_tools=False)
                        validated, err = _validate_structured_reply(last_text, output_schema)
                    if err is not None:
                        raise ValueError(err)
                    assert validated is not None
                    clean_json = redact_secrets(validated, all_secrets)
                    _put_out(("ev", {"type": "message-delta", "text": clean_json}))
                    emitted_text_parts.append(clean_json)
                    gov.flush_step(clean_json)
                    return clean_json

                raw_final = "".join(emitted_text_parts).strip()
                final_reply = strip_thinking(raw_final) if "<thinking>" in raw_final else raw_final
                if not final_reply and router.mutation_summaries:
                    prefix = "Đã cập nhật workspace: " if prefers_vi else "Updated workspace: "
                    fallback_text = redact_secrets(
                        prefix + "; ".join(router.mutation_summaries) + ".",
                        all_secrets,
                    )
                    _put_out(("ev", {"type": "message-delta", "text": fallback_text}))
                    final_reply = fallback_text
                if (
                    not final_reply
                    and not voice_sandbox
                    and (gov.turn_thinking or "<thinking>" in raw_final or gov.step_count > 0)
                    and gov.remaining_sec() > 2.0
                ):
                    with gov.lock:
                        gov.max_steps += 1
                        if gov.max_total_tokens > 0 and gov.budget_tokens >= gov.max_total_tokens:
                            gov.max_total_tokens = gov.budget_tokens + 8192
                    rec_prompt = (
                        "Hãy viết câu trả lời trực tiếp bằng tiếng Việt cho người dùng ngay bây giờ (không dùng thẻ <thinking>)."
                        if prefers_vi
                        else "Please provide your direct visible answer to the user now (without <thinking> tags)."
                    )
                    await _run_agent_stream(rec_prompt, use_tools=False)
                    raw_final = "".join(emitted_text_parts).strip()
                    final_reply = strip_thinking(raw_final) if "<thinking>" in raw_final else raw_final
                if not final_reply and bg_mode == "cross_turn":
                    live_bg = active_task_summaries(active_bg_plugin[0])
                    if live_bg:
                        names_str = ", ".join(t["tool_name"] for t in live_bg if t.get("tool_name"))
                        fallback_bg = redact_secrets(
                            (
                                f"Đã đẩy tác vụ nền ({names_str}). Bạn có thể tiếp tục trò chuyện; "
                                "kết quả sẽ được tự động tổng hợp khi hoàn tất."
                                if prefers_vi
                                else f"Dispatched background task(s) ({names_str}). "
                                "You can keep chatting; results will be delivered automatically when ready."
                            ),
                            all_secrets,
                        )
                        _put_out(("ev", {"type": "message-delta", "text": fallback_bg}))
                        final_reply = fallback_bg
                if not final_reply:
                    raise RuntimeError(
                        "Model không trả về nội dung phản hồi."
                        if prefers_vi
                        else "Model returned an empty response."
                    )
                gov.flush_step(final_reply)
                if (
                    memory_manager is not None
                    and memory_mode == "full"
                    and not gov.cancelled
                    and not cancel_signal.is_set()
                    and not (effective_initial_taint or gov.external_taint)
                    and gov.remaining_sec() > 1.0
                ):
                    try:
                        await asyncio.wait_for(
                            memory_manager.flush(),
                            timeout=min(8.0, max(1.0, gov.remaining_sec() - 0.5)),
                        )
                    except Exception as exc:  # noqa: BLE001 — automatic memory extraction is strictly best-effort
                        logging.getLogger("tina.strands.harness").warning(
                            "Best-effort memory extraction skipped: %s",
                            type(exc).__name__,
                        )
                return final_reply

            result_holder: dict[str, Any] = {}

            def _worker_thread() -> None:
                async def _run_drive() -> str:
                    if bg_config is None or bg_mode != "cross_turn":
                        return await _drive_turn()
                    # Run cross-turn background tools on Strands' persistent background loop
                    # (origin_loop=None) so closing this turn's temporary asyncio.run() loop
                    # never blocks on or cancels in-flight background tasks.
                    from strands._async import _RUN_ASYNC_BRIDGE, wait_for_tasks  # noqa: PLC2701

                    bridge_tasks: set[asyncio.Task[Any]] = set()
                    token = _RUN_ASYNC_BRIDGE.set(bridge_tasks)
                    try:
                        return await _drive_turn()
                    finally:
                        try:
                            if bridge_tasks:
                                await asyncio.wait_for(
                                    wait_for_tasks(bridge_tasks),
                                    timeout=min(3.0, max(0.5, gov.remaining_sec())),
                                )
                        except Exception:  # noqa: BLE001 — bounded cleanup for tracked bridge tasks
                            pass
                        finally:
                            _RUN_ASYNC_BRIDGE.reset(token)

                try:
                    with attach_span_exporter(self._span_exporter):
                        result_holder["reply"] = asyncio.run(_run_drive())
                except BaseException as exc:  # noqa: BLE001
                    result_holder["error"] = exc
                finally:
                    try:
                        out_queue.put(("end", sentinel), timeout=0.25)
                    except queue.Full:
                        try:
                            out_queue.get_nowait()
                        except queue.Empty:
                            pass
                        try:
                            out_queue.put_nowait(("end", sentinel))
                        except queue.Full:
                            pass

            thread = threading.Thread(target=_worker_thread, daemon=True)
            worker_thread_ref[0] = thread
            thread.start()

            try:
                while True:
                    try:
                        kind, payload = out_queue.get(timeout=0.25)
                    except queue.Empty:
                        if gov.remaining_sec() <= 0.0 and not cancel_signal.is_set():
                            cancel_signal.set()
                        if not thread.is_alive():
                            break
                        continue
                    if kind == "end":
                        break
                    if kind == "fence":
                        payload.set()
                        continue
                    yield payload
            except GeneratorExit:
                stream_closed.set()
                cancel_signal.set()
                gov.cancelled = True
                _drain_out_queue()
                raise
            finally:
                stream_closed.set()
                if cancel_signal.is_set():
                    _drain_out_queue()
                thread.join(timeout=5.0)

            if "error" in result_holder:
                raise result_holder["error"]

            final_reply = str(result_holder.get("reply") or "")

            bg_plugin_done = active_bg_plugin[0]
            bg_should_handoff = bool(
                bg_plugin_done is not None
                and bg_mode == "cross_turn"
                and sid is not None
                and has_pending_or_undelivered_tasks(bg_plugin_done)
                and not cancel_signal.is_set()
                and not gov.cancelled
            )
            if bg_should_handoff:
                # Silence Turn 1 live stream emission BEFORE snapshotting history/citations so a
                # finishing background task can never leak a late `tool-result` after `message-delta`.
                active_bg_tasks_out = active_task_summaries(bg_plugin_done)
                gov.detach_output()

            (
                snap_turn_calls,
                snap_turn_results,
                snap_turn_steps,
                snap_ui_steps,
                snap_provider_sources,
                snap_usage_totals,
                snap_context_tokens,
            ) = gov.snapshot_turn_records()

            # Merge ToolRouter reach citations + provider native citations
            combined_sources: list[dict[str, str]] = []
            seen_urls: set[str] = set()
            with router._state_lock:  # noqa: SLF001 — safe if cross-turn background task runs concurrently
                router_sources_snapshot = list(router.sources)
            for src in (*router_sources_snapshot, *snap_provider_sources):
                url = src.get("url")
                if isinstance(url, str) and url not in seen_urls:
                    seen_urls.add(url)
                    combined_sources.append(src)

            redacted_sources: list[dict[str, str]] = []
            if combined_sources:
                for raw_redacted in redact_value(combined_sources, all_secrets):
                    if not isinstance(raw_redacted, dict):
                        continue
                    url_val = raw_redacted.get("url")
                    if isinstance(url_val, str) and "[redacted]" in url_val:
                        raw_redacted = {**raw_redacted, "url": url_val.replace("[redacted]", "redacted")}
                    cleaned = safe_web_source(raw_redacted)
                    if cleaned:
                        redacted_sources.append(cleaned)

            final_reply = redact_secrets(final_reply, all_secrets)
            if output_schema is None:
                final_reply = sanitize_assistant_markdown(final_reply)
                if effective_initial_taint or router.external_taint or topology == "research_graph":
                    final_reply = sanitize_openui_followup_actions(final_reply)
            if redacted_sources and output_schema is None:
                rendered = render_citations(final_reply, redacted_sources)
                if rendered != final_reply:
                    if rendered.startswith(final_reply):
                        suffix = rendered[len(final_reply):]
                        if suffix:
                            yield {"type": "message-delta", "text": suffix}
                    else:
                        bib_marker = "\n\nNguồn web đã mở/tra cứu:\n"
                        if bib_marker in rendered and bib_marker not in final_reply:
                            idx = rendered.rfind(bib_marker)
                            yield {"type": "message-delta", "text": rendered[idx:]}
                    final_reply = rendered

            usage_out = {k: v for k, v in snap_usage_totals.items() if v}
            if snap_context_tokens > 0:
                usage_out["context_tokens"] = snap_context_tokens

            if not voice_sandbox and chat_root is not None and sid is not None:
                _ephemeral_replay_tools = frozenset({
                    RETRIEVAL_TOOL_NAME,
                    MEMORY_SEARCH_TOOL_NAME,
                    BACKGROUND_MANAGE_TOOL_NAME,
                    TODO_WRITE_TOOL_NAME,
                    SKILLS_TOOL_NAME,
                })
                used_delegation = any(tc.name in SPECIALIST_TOOL_NAMES for tc in snap_turn_calls)
                used_archive_retrieval = any(tc.name in _ephemeral_replay_tools for tc in snap_turn_calls)
                clean_multiagent_history = topology in ("research_graph", "swarm") or used_delegation
                if clean_multiagent_history:
                    # Multi-agent turns persist as a clean user -> assistant(final_reply) exchange for LLM
                    # Turn-2 replay (no foreign consult_* toolUse names), while storing bounded ui_steps
                    # separately so F5 reloads still render GenUI cards and Chain-of-Thought steps.
                    persisted_thinking: list[ThinkingPart] = []
                    persisted_calls: list[ToolCallPart] = []
                    persisted_results: list[ToolResultPart] = []
                    redacted_steps: list[TurnStep] = []
                    persisted_ui_steps: Optional[list[dict[str, Any]]] = list(snap_ui_steps) if snap_ui_steps else None
                else:
                    # Ephemeral/Strands-only tools (`retrieve_context`, `search_memory`) are absent on
                    # `unified` rollback. Strip them from LLM replay while keeping `ui_steps` for UI reloads.
                    persisted_ui_steps = list(snap_ui_steps) if (used_archive_retrieval and snap_ui_steps) else None
                    persisted_thinking = [
                        ThinkingPart(
                            text=redact_secrets(th.text, all_secrets),
                            signature=th.signature,
                            redacted_data=th.redacted_data,
                            dialect=th.dialect,
                            truncated=th.truncated,
                        )
                        for th in gov.turn_thinking
                    ]
                    persisted_calls = [
                        ToolCallPart(
                            call_id=tc.call_id,
                            name=tc.name,
                            arguments=redact_value(tc.arguments, all_secrets),
                            provider_meta=tc.provider_meta,
                        )
                        for tc in snap_turn_calls
                        if tc.name not in _ephemeral_replay_tools
                    ]
                    persisted_offloaded = offloaded_tool_results if archive_tier == "session_disk" else {}
                    persisted_results = [
                        ToolResultPart(
                            call_id=tr.call_id,
                            name=tr.name,
                            content=redact_secrets(
                                persisted_offloaded.get(tr.call_id, tr.content) if not tr.is_error else tr.content,
                                all_secrets,
                            ),
                            is_error=tr.is_error,
                        )
                        for tr in snap_turn_results
                        if tr.name not in _ephemeral_replay_tools
                    ]
                    filtered_steps: list[TurnStep] = []
                    for st in snap_turn_steps:
                        excluded_call_ids = {tc.call_id for tc in st.tool_calls if tc.name in _ephemeral_replay_tools}
                        kept_calls = tuple(tc for tc in st.tool_calls if tc.name not in _ephemeral_replay_tools)
                        kept_results = tuple(
                            ToolResultPart(
                                call_id=tr.call_id,
                                name=tr.name,
                                content=(
                                    persisted_offloaded.get(tr.call_id, tr.content)
                                    if not tr.is_error
                                    else tr.content
                                ),
                                is_error=tr.is_error,
                            )
                            for tr in st.tool_results
                            if tr.name not in _ephemeral_replay_tools and tr.call_id not in excluded_call_ids
                        )
                        st_text = (
                            sanitize_openui_followup_actions(st.text)
                            if (output_schema is None and (effective_initial_taint or router.external_taint))
                            else st.text
                        )
                        if st_text or st.thinking or kept_calls or kept_results:
                            filtered_steps.append(TurnStep(
                                text=st_text,
                                thinking=st.thinking,
                                tool_calls=kept_calls,
                                tool_results=kept_results,
                            ))
                    redacted_steps = _redact_steps(
                        filtered_steps,
                        all_secrets,
                        sanitize_markdown=(output_schema is None),
                    )
                append_turn(
                    chat_root,
                    sid,
                    user_text=redact_secrets(persisted_user_text, all_secrets),
                    agent_text=final_reply,
                    provider=cfg.provider_label,
                    dialect=cfg.dialect,
                    model=cfg.model,
                    thinking=persisted_thinking,
                    tool_calls=persisted_calls,
                    tool_results=persisted_results,
                    ops=router.ops,
                    sources=redacted_sources,
                    external_taint=router.external_taint,
                    usage=usage_out or None,
                    steps=redacted_steps,
                    ui_steps=persisted_ui_steps,
                    secrets=all_secrets,
                )
                session_persisted = True
            elif (
                not voice_sandbox
                and chat_root is None
                and resumed_root is not None
                and sid is not None
                and router.external_taint
                and not initial_taint
            ):
                self._persist_taint_on_failure(
                    voice_sandbox=voice_sandbox,
                    persist_root=resumed_root,
                    sid=sid,
                    initial_taint=initial_taint,
                    router=router,
                    gov=gov,
                    effective_user=effective_user,
                    cfg=cfg,
                    secrets=all_secrets,
                    usage=usage_out or None,
                    agent_text="(completed turn tainted after external tool call)",
                )

            # Two-phase background delivery ack: commit only after turn succeeded (and history saved).
            if bg_drained.ack_refs:
                self._bg_registry.ack_for_session(bg_session_key, bg_drained.ack_refs)

            if bg_plugin_done is not None:
                if bg_should_handoff:
                    emitted_urls_now = {
                        str(s.get("url") or "").strip()
                        for s in redacted_sources
                        if isinstance(s, dict) and s.get("url")
                    }
                    # Include raw URLs only when identical to their redacted form (never mix secret-bearing raw URLs into dedupe).
                    for raw_u in seen_urls:
                        if redact_secrets(raw_u, all_secrets) == raw_u:
                            emitted_urls_now.add(raw_u)
                    self._bg_registry.register_active_batch(
                        bg_session_key,
                        plugin=bg_plugin_done,
                        router=router,
                        secrets=all_secrets,
                        emitted_urls=emitted_urls_now,
                        max_ttl_sec=float(bg_config.get("timeout", 120.0)) if bg_config else 120.0,
                    )
                    router_transferred = True
                else:
                    try:
                        bg_plugin_done.cancel_all()
                    except Exception:  # noqa: BLE001
                        pass

            done_ev: dict[str, Any] = {
                "type": "done",
                "reply": final_reply,
                "sessionId": sid if (chat_root is not None and not voice_sandbox) else None,
                "ok": True,
                "runner": "strands",
                "topology": topology,
            }
            if active_bg_tasks_out:
                done_ev["background_tasks"] = active_bg_tasks_out
            if usage_out:
                done_ev["usage"] = usage_out
            if cfg.model:
                done_ev["model"] = cfg.model
            if cfg.provider_label:
                done_ev["provider"] = cfg.provider_label
            if redacted_sources and output_schema is None:
                done_ev["sources"] = redacted_sources
            yield done_ev

        except TurnCancelledError:
            if router is not None and gov is not None and self._persist_taint_on_failure(
                voice_sandbox=voice_sandbox,
                persist_root=persist_root,
                sid=sid,
                initial_taint=initial_taint,
                router=router,
                gov=gov,
                effective_user=effective_user,
                cfg=cfg,
                secrets=all_secrets,
            ):
                session_persisted = True
            yield {
                "type": "done",
                "reply": "Tool approval timed out or was cancelled.",
                "sessionId": _error_session_id(),
                "ok": False,
                "staleSession": False,
            }
        except TimeoutError as exc:
            if router is not None and gov is not None and self._persist_taint_on_failure(
                voice_sandbox=voice_sandbox,
                persist_root=persist_root,
                sid=sid,
                initial_taint=initial_taint,
                router=router,
                gov=gov,
                effective_user=effective_user,
                cfg=cfg,
                secrets=all_secrets,
            ):
                session_persisted = True
            safe_detail = redact_secrets(str(exc), all_secrets)[:240]
            yield {
                "type": "done",
                "reply": "Workspace turn timed out before completion.",
                "sessionId": _error_session_id(),
                "ok": False,
                "detail": safe_detail,
                "staleSession": False,
            }
        except ContextWindowOverflowException as exc:
            if router is not None and gov is not None and self._persist_taint_on_failure(
                voice_sandbox=voice_sandbox,
                persist_root=persist_root,
                sid=sid,
                initial_taint=initial_taint,
                router=router,
                gov=gov,
                effective_user=effective_user,
                cfg=cfg,
                secrets=all_secrets,
            ):
                session_persisted = True
            safe_detail = redact_secrets(str(exc), all_secrets)[:240]
            yield {
                "type": "done",
                "reply": (
                    "Conversation context exceeded the model's window limit even after automatic compression. "
                    "Please start a new thread or shorten the message."
                ),
                "sessionId": _error_session_id(),
                "ok": False,
                "detail": safe_detail,
                "staleSession": False,
            }
        except (ModelThrottledException, ModelNetworkException) as exc:
            status_code = getattr(exc, "status_code", None)
            if not isinstance(status_code, int):
                status_code = 429 if isinstance(exc, ModelThrottledException) else 503
            wrapped = LLMError(str(exc), status_code=status_code)
            emit_provider_fallback_marker(wrapped)
            if router is not None and gov is not None and self._persist_taint_on_failure(
                voice_sandbox=voice_sandbox,
                persist_root=persist_root,
                sid=sid,
                initial_taint=initial_taint,
                router=router,
                gov=gov,
                effective_user=effective_user,
                cfg=cfg,
                secrets=all_secrets,
            ):
                session_persisted = True
            safe_msg = redact_secrets(str(exc), all_secrets) or "Model provider temporarily unavailable."
            yield {
                "type": "done",
                "reply": safe_msg[:600],
                "sessionId": _error_session_id(),
                "ok": False,
                "detail": safe_msg[:240],
                "staleSession": False,
            }
        except (LLMAuthError, LLMError) as exc:
            emit_provider_fallback_marker(exc)
            if router is not None and gov is not None and self._persist_taint_on_failure(
                voice_sandbox=voice_sandbox,
                persist_root=persist_root,
                sid=sid,
                initial_taint=initial_taint,
                router=router,
                gov=gov,
                effective_user=effective_user,
                cfg=cfg,
                secrets=all_secrets,
            ):
                session_persisted = True
            safe_msg = redact_secrets(str(exc), all_secrets) or "Model provider request failed."
            yield {
                "type": "done",
                "reply": safe_msg[:600],
                "sessionId": _error_session_id(),
                "ok": False,
                "detail": safe_msg[:240],
                "staleSession": False,
            }
        except Exception as exc:  # noqa: BLE001 — never terminate UnitEvent stream without done
            if router is not None and gov is not None and self._persist_taint_on_failure(
                voice_sandbox=voice_sandbox,
                persist_root=persist_root,
                sid=sid,
                initial_taint=initial_taint,
                router=router,
                gov=gov,
                effective_user=effective_user,
                cfg=cfg,
                secrets=all_secrets,
            ):
                session_persisted = True
            safe_detail = redact_secrets(str(exc), all_secrets)[:240]
            yield {
                "type": "done",
                "reply": safe_detail if output_schema is not None else f"Strands harness error: {safe_detail or type(exc).__name__}",
                "sessionId": _error_session_id(),
                "ok": False,
                "detail": safe_detail,
                "staleSession": False,
            }
        finally:
            if not router_transferred and active_bg_plugin[0] is not None:
                try:
                    active_bg_plugin[0].cancel_all()
                except Exception:  # noqa: BLE001
                    pass
            worker_alive = worker_thread_ref[0] is not None and worker_thread_ref[0].is_alive()
            if worker_alive:
                logging.getLogger("tina.strands.harness").warning(
                    "Strands worker thread still alive after join timeout; deferring MCP/router close."
                )
            else:
                if mcp_bridge is not None:
                    mcp_bridge.close()
                if router is not None and not router_transferred:
                    router.close()
            force_flush_strands_telemetry(timeout_millis=1500)

    @staticmethod
    def _persist_taint_on_failure(
        *,
        voice_sandbox: bool,
        persist_root: Optional[Path],
        sid: Optional[str],
        initial_taint: bool,
        router: ToolRouter,
        gov: SharedTurnGovernance,
        effective_user: str,
        cfg: TransportConfig,
        secrets: tuple[str, ...],
        usage: Optional[dict[str, int]] = None,
        agent_text: str = "(turn interrupted after external tool call)",
    ) -> bool:
        del gov
        if voice_sandbox or persist_root is None or sid is None:
            return False
        if not router.external_taint or initial_taint:
            return False
        try:
            append_turn(
                persist_root,
                sid,
                user_text=redact_secrets(effective_user, secrets),
                agent_text=agent_text,
                provider=cfg.provider_label,
                dialect=cfg.dialect,
                model=cfg.model,
                thinking=[],
                tool_calls=[],
                tool_results=[],
                ops=router.ops,
                sources=redact_value(router.sources, secrets),
                external_taint=True,
                usage=usage or None,
                steps=[],
                secrets=secrets,
            )
            return True
        except (OSError, ValueError):
            return False
