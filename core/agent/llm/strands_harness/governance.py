"""Thread-safe per-turn governance state shared by Strands single-agent & multi-agent turns."""
from __future__ import annotations

from dataclasses import dataclass, field
import json
import threading
import time
from typing import Any, Callable, Iterable, Optional

from llm.http_client import compact_and_redact_tool_args, redact_secrets, redact_value
from llm.ui_payloads import project_tool_ui_data
from llm.unified.tools import ToolRouter, _approval_parameters, _classify_op_label
from llm.unified.types import ThinkingPart, ToolCallPart, ToolResultPart, TurnStep
from llm.workspace_tools import MAX_TOOL_RESULT_TOTAL_CHARS, fit_tool_result

MAX_TOOL_STEPS = 12
MAX_CALLS_PER_STEP = 8


@dataclass
class ExternalToolMeta:
    """Metadata registered for one external MCP tool exposed via ``StrandsMcpBridge``."""

    qualified_name: str
    server: str
    raw_name: str
    description: str


@dataclass
class PendingCallInfo:
    """In-flight tool call tracked between ``BeforeToolCallEvent`` and ``AfterToolCallEvent``."""

    call_id: str
    name: str
    arguments: dict[str, Any]
    is_external_mcp: bool
    ok_override: Optional[bool] = None
    summary_override: Optional[str] = None
    raw_output_override: Optional[str] = None
    emitted_call: bool = False
    transformed_by_reviewer: bool = False


class TurnBudgetExceeded(RuntimeError):
    """Raised when a Strands turn exhausts its configured step or token budget."""


class TurnCancelledError(RuntimeError):
    """Raised when a gated approval is cancelled/timed out or the caller stops the turn."""


class SharedTurnGovernance:
    """Single source of truth for security, quotas, timers, and UnitEvent emission in one turn.

    Both Phase 1 single-agent turns and Phase 2 multi-agent topologies (Agents-as-Tools, Graph,
    Swarm) share ONE ``SharedTurnGovernance`` instance so external taint, write quotas, output
    budgets, approval pause timers, and secret redaction can never be bypassed across sub-agents.
    """

    def __init__(
        self,
        *,
        router: ToolRouter,
        deadline: float,
        voice_sandbox: bool,
        gated_servers: Iterable[str] = (),
        approval_handler: Optional[Callable[[dict[str, Any]], Any]] = None,
        secrets: Iterable[str] = (),
        emit_event: Callable[[dict[str, Any]], None],
        external_tools: Optional[dict[str, ExternalToolMeta]] = None,
        max_steps: int = MAX_TOOL_STEPS,
        max_calls_per_step: int = MAX_CALLS_PER_STEP,
        max_total_tokens: int = 0,
        allow_text_stream: bool = True,
    ) -> None:
        self.lock = threading.RLock()
        self.router = router
        self.deadline = deadline
        self.voice_sandbox = voice_sandbox
        self.gated_servers = frozenset(gated_servers)
        self.approval_handler = approval_handler
        self._secrets: list[str] = list(dict.fromkeys(
            s for s in (*router.all_secrets, *secrets) if isinstance(s, str) and s
        ))
        self.emit_event = emit_event
        self.external_tools: dict[str, ExternalToolMeta] = dict(external_tools or {})
        self.max_steps = max(1, int(max_steps))
        self.max_calls_per_step = max(1, int(max_calls_per_step))
        self.max_total_tokens = max(0, int(max_total_tokens))
        self.allow_text_stream = allow_text_stream

        self.step_count = 0
        self.step_calls = 0
        self.total_tokens = 0
        self.budget_tokens = 0
        self.last_step_context_tokens = 0
        self.cancelled = False
        self.budget_exhausted = False
        self._pause_depth = 0
        self._pause_started = 0.0
        self.call_parse_errors: dict[str, str] = {}
        self.call_provider_meta: dict[str, dict[str, Any]] = {}

        self.pending_calls: dict[str, PendingCallInfo] = {}
        self.active_call_keys: dict[tuple[str, str], str] = {}
        self.seen_call_ids: set[str] = set()
        self._call_collision_seq = 0
        self._output_detached = False
        self.step_tool_calls: list[ToolCallPart] = []
        self.step_tool_results: list[ToolResultPart] = []
        self.step_thinking: list[ThinkingPart] = []
        self.turn_steps: list[TurnStep] = []
        self.turn_thinking: list[ThinkingPart] = []
        self.turn_tool_calls: list[ToolCallPart] = []
        self.turn_tool_results: list[ToolResultPart] = []
        self.ui_tool_steps: list[dict[str, Any]] = []
        self.provider_sources: list[dict[str, str]] = []
        self.usage_totals: dict[str, int] = {
            "input_tokens": 0,
            "output_tokens": 0,
            "cached_tokens": 0,
            "cache_write_tokens": 0,
            "thinking_tokens": 0,
        }

    def detach_output(self) -> None:
        """Silence UnitEvent emission after a turn returns while cross-turn background tasks settle."""
        with self.lock:
            self._output_detached = True
            self.emit_event = lambda _ev: None

    def snapshot_turn_records(
        self,
    ) -> tuple[
        list[ToolCallPart],
        list[ToolResultPart],
        list[TurnStep],
        list[dict[str, Any]],
        list[dict[str, str]],
        dict[str, int],
        int,
    ]:
        """Return lock-consistent copies of per-turn history, UI steps, citations, and usage."""
        with self.lock:
            return (
                list(self.turn_tool_calls),
                list(self.turn_tool_results),
                list(self.turn_steps),
                list(self.ui_tool_steps),
                list(self.provider_sources),
                dict(self.usage_totals),
                int(self.last_step_context_tokens),
            )

    @property
    def all_secrets(self) -> tuple[str, ...]:
        with self.lock:
            merged = list(dict.fromkeys(
                s for s in (*self._secrets, *self.router.all_secrets) if isinstance(s, str) and s
            ))
            return tuple(merged)

    def add_secrets(self, secrets: Iterable[str]) -> None:
        with self.lock:
            for secret in secrets:
                if isinstance(secret, str) and secret and secret not in self._secrets:
                    self._secrets.append(secret)

    @property
    def external_taint(self) -> bool:
        with self.router._state_lock:  # noqa: SLF001 — unify lock with concurrent ToolRouter reads
            return bool(self.router.external_taint)

    def mark_tainted(self) -> None:
        with self.router._state_lock:  # noqa: SLF001
            self.router.external_taint = True

    def remaining_sec(self) -> float:
        with self.lock:
            if self._pause_depth > 0:
                return max(0.0, self.deadline - self._pause_started)
            return max(0.0, self.deadline - time.monotonic())

    def pause_timer(self) -> None:
        with self.lock:
            if self._pause_depth == 0:
                self._pause_started = time.monotonic()
            self._pause_depth += 1

    def resume_timer(self) -> None:
        with self.lock:
            if self._pause_depth <= 0:
                return
            self._pause_depth -= 1
            if self._pause_depth == 0 and self._pause_started > 0.0:
                paused_for = max(0.0, time.monotonic() - self._pause_started)
                self.deadline += paused_for
                self._pause_started = 0.0

    def record_usage(
        self,
        *,
        input_tokens: int = 0,
        output_tokens: int = 0,
        cached_tokens: int = 0,
        cache_write_tokens: int = 0,
        thinking_tokens: int = 0,
        track_context: bool = True,
        dialect: str = "",
    ) -> None:
        with self.lock:
            in_toks = max(0, int(input_tokens))
            out_toks = max(0, int(output_tokens))
            cache_r = max(0, int(cached_tokens))
            cache_w = max(0, int(cache_write_tokens))
            think_toks = max(0, int(thinking_tokens))
            self.usage_totals["input_tokens"] += in_toks
            self.usage_totals["output_tokens"] += out_toks
            self.usage_totals["cached_tokens"] += cache_r
            self.usage_totals["cache_write_tokens"] += cache_w
            self.usage_totals["thinking_tokens"] += think_toks
            self.total_tokens = self.usage_totals["input_tokens"] + self.usage_totals["output_tokens"]
            # Anthropic & Bedrock report uncached input_tokens separately from cache read/write tokens;
            # Gemini & OpenAI already include cached tokens inside input_tokens. Count cache reads at 10%
            # weight symmetrically across all dialects so prompt-cache hits never falsely trip the turn cap.
            if dialect in ("gemini", "openai-responses", "openai-compat"):
                uncached_in = max(0, in_toks - cache_r)
                step_prompt = in_toks
            else:
                uncached_in = in_toks
                step_prompt = in_toks + cache_r + cache_w
            self.budget_tokens += uncached_in + out_toks + cache_w + (cache_r // 10)
            if track_context and (in_toks > 0 or cache_r > 0 or cache_w > 0):
                if step_prompt > 0:
                    self.last_step_context_tokens = step_prompt

    def request_external_approval(
        self,
        meta: ExternalToolMeta,
        arguments: dict[str, Any],
        *,
        interrupt_id: Optional[str] = None,
        resumable: bool = False,
    ) -> Any:
        if interrupt_id or resumable:
            handler = self.router._approval_handler  # noqa: SLF001 — shared handler seam
            if handler is None:
                return False
            secrets = self.all_secrets
            req: dict[str, Any] = {
                "server": meta.server[:64],
                "tool": meta.raw_name[:128],
                "title": redact_secrets(meta.raw_name or "MCP tool", secrets)[:160],
                "description": redact_secrets(
                    meta.description or f"Execute {meta.raw_name} on {meta.server}",
                    secrets,
                )[:500],
                "message": redact_secrets(
                    f"Allow {meta.server} tool '{meta.raw_name}'?",
                    secrets,
                )[:500],
                "parameters": _approval_parameters(arguments, secrets),
                "editable_arguments": redact_value(arguments, secrets),
                "resumable": bool(resumable),
                "allow_transform": True,
                "raw_arguments": dict(arguments),
                "secret_values": tuple(secrets),
            }
            if interrupt_id:
                req["interrupt_id"] = str(interrupt_id)[:256]
            self.pause_timer()
            try:
                return handler(req)
            finally:
                self.resume_timer()
        return self.router._request_approval(  # noqa: SLF001 — shared canonical tool-approval.v1 payload
            meta.server,
            meta.raw_name,
            meta.description,
            arguments,
            pause_timer=self.pause_timer,
            resume_timer=self.resume_timer,
        )

    def emit_tool_call(self, call_id: str, tool_name: str, arguments: dict[str, Any]) -> None:
        secrets = self.all_secrets
        self.emit_event({
            "type": "tool-call",
            "tool": tool_name,
            "args": compact_and_redact_tool_args(arguments, secrets),
            "callId": call_id,
        })

    def flush_orphaned_pending_calls(self, reason: str = "Workspace turn cancelled or timed out.") -> int:
        """Emit fail-closed matching ``tool-result`` events for any emitted ``tool-call`` left orphaned on abort."""
        with self.lock:
            orphans = [
                (cid, info)
                for cid, info in list(self.pending_calls.items())
                if info.emitted_call
            ]
            for cid, _ in orphans:
                self.pending_calls.pop(cid, None)
            self.active_call_keys = {
                k: v for k, v in self.active_call_keys.items() if v in self.pending_calls
            }
        if not orphans:
            return 0
        secrets = self.all_secrets
        safe_reason = redact_secrets(reason, secrets)[:200]
        err_json = json.dumps({"error": safe_reason}, ensure_ascii=False)
        for cid, info in orphans:
            self.emit_tool_result(
                call_id=cid,
                tool_name=info.name,
                arguments=info.arguments,
                serialized_output=err_json,
                ok=False,
                summary=safe_reason,
                is_external_mcp=info.is_external_mcp,
                record_in_history=False,
            )
        return len(orphans)

    def finalize_archive_result(
        self,
        raw_content: Any,
        *,
        is_error: bool,
        max_chars: int = 40_000,
    ) -> tuple[str, bool, str]:
        """Redact and bound in-memory L1 Archive ``retrieve_context`` results without double-charging
        ``router.tool_result_chars`` or escaping line breaks into JSON."""
        secrets = self.all_secrets
        text = raw_content if isinstance(raw_content, str) else str(raw_content or "")
        redacted = redact_secrets(text, secrets)
        if len(redacted) > max_chars:
            redacted = redacted[:max_chars] + "\n... [truncated archived slice]"
        if is_error:
            summary = redact_secrets(redacted.strip().splitlines()[0] if redacted.strip() else "Archive retrieval failed", secrets)[:160]
            return redacted, False, summary
        summary = f"Retrieved archived context ({len(redacted)} chars)"
        return redacted, True, summary

    def finalize_memory_result(
        self,
        raw_content: Any,
        *,
        is_error: bool,
        max_chars: int = 24_000,
    ) -> tuple[str, bool, str]:
        """Redact and bound Strands ``search_memory`` results without double-charging ``tool_result_chars``."""
        secrets = self.all_secrets
        text = raw_content if isinstance(raw_content, str) else str(raw_content or "")
        redacted = redact_secrets(text, secrets)
        if len(redacted) > max_chars:
            redacted = redacted[:max_chars] + "\n... [truncated memory slice]"
        if is_error:
            summary = redact_secrets(
                redacted.strip().splitlines()[0] if redacted.strip() else "Memory search failed",
                secrets,
            )[:160]
            return redacted, False, summary
        summary = f"Retrieved long-term memory ({len(redacted)} chars)"
        return redacted, True, summary

    def finalize_skill_result(
        self,
        raw_content: Any,
        *,
        is_error: bool,
        skill_name: str = "",
        max_chars: int = 16_000,
    ) -> tuple[str, bool, str]:
        """Redact and bound static Strands ``skills`` outputs without tainting or charging MCP budgets."""
        secrets = self.all_secrets
        text = raw_content if isinstance(raw_content, str) else str(raw_content or "")
        redacted = redact_secrets(text, secrets)
        if len(redacted) > max_chars:
            redacted = redacted[:max_chars] + "\n... [truncated skill instructions]"
        if is_error:
            first_line = redacted.strip().splitlines()[0] if redacted.strip() else "Skill activation failed"
            return redacted, False, redact_secrets(first_line, secrets)[:160]
        label = f"Loaded skill '{skill_name}'" if skill_name else "Loaded skill instructions"
        return redacted, True, redact_secrets(label, secrets)[:160]

    def finalize_todo_result(
        self,
        raw_content: Any,
        *,
        is_error: bool,
        max_chars: int = 8_000,
    ) -> tuple[str, bool, str]:
        """Redact and bound Strands ``todo_write`` outputs without tainting or charging MCP budgets."""
        secrets = self.all_secrets
        text = raw_content if isinstance(raw_content, str) else str(raw_content or "")
        redacted = redact_secrets(text, secrets)
        if len(redacted) > max_chars:
            redacted = redacted[:max_chars] + "\n... [truncated todo output]"
        first_line = redacted.strip().splitlines()[0] if redacted.strip() else ""
        if is_error:
            summary = redact_secrets(first_line or "Todo update failed", secrets)[:160]
            return redacted, False, summary
        summary = redact_secrets(first_line or "Updated todo list", secrets)[:160]
        return redacted, True, summary

    def finalize_background_manage_result(
        self,
        raw_content: Any,
        *,
        is_error: bool,
        max_chars: int = 24_000,
    ) -> tuple[str, bool, str]:
        """Redact and bound Strands ``strands_manage_background_task`` results without charging MCP budget."""
        secrets = self.all_secrets
        text = raw_content if isinstance(raw_content, str) else str(raw_content or "")
        redacted = redact_secrets(text, secrets)
        if len(redacted) > max_chars:
            redacted = redacted[:max_chars] + "\n... [truncated background task output]"
        if is_error:
            summary = redact_secrets(
                redacted.strip().splitlines()[0] if redacted.strip() else "Background task management failed",
                secrets,
            )[:160]
            return redacted, False, summary
        summary = f"Managed background task ({len(redacted)} chars)"
        return redacted, True, summary

    def finalize_external_result(
        self,
        name: str,
        raw_content: Any,
        *,
        is_error: bool,
    ) -> tuple[str, bool, str]:
        """Apply cumulative 140 KB budget, secret redaction, and short summary to external MCP outputs."""
        secrets = self.all_secrets
        if isinstance(raw_content, dict):
            value: dict[str, Any] = raw_content
        elif isinstance(raw_content, str):
            text = raw_content.strip()
            try:
                parsed = json.loads(text) if text else {}
            except ValueError:
                parsed = None
            if isinstance(parsed, dict):
                value = parsed
            else:
                value = {"error": text} if is_error else {"result": raw_content}
        else:
            value = {"error": str(raw_content)} if is_error else {"result": raw_content}

        ok = not is_error
        with self.router._state_lock:  # noqa: SLF001 — unify budget lock with concurrent ToolRouter reads
            remaining_budget = max(0, MAX_TOOL_RESULT_TOTAL_CHARS - self.router.tool_result_chars)
            bounded, used_chars, exceeded = fit_tool_result(value, remaining_budget)
            if exceeded:
                ok = False
            self.router.tool_result_chars += used_chars
        serialized = redact_secrets(json.dumps(bounded, ensure_ascii=False), secrets)
        summary = self.router._summarize(name, bounded, ok)  # noqa: SLF001
        return serialized, ok, redact_secrets(summary, secrets)[:160]

    def emit_tool_result(
        self,
        *,
        call_id: str,
        tool_name: str,
        arguments: dict[str, Any],
        serialized_output: str,
        ok: bool,
        summary: str,
        is_external_mcp: bool,
        record_in_history: bool = True,
    ) -> None:
        secrets = self.all_secrets
        redacted_args = redact_value(arguments, secrets)
        redacted_out = redact_secrets(serialized_output, secrets)
        redacted_summary = redact_secrets(summary, secrets)[:160]

        if record_in_history:
            with self.lock:
                provider_meta = dict(self.call_provider_meta.get(call_id) or {})
                tc = ToolCallPart(
                    call_id=call_id,
                    name=tool_name,
                    arguments=redacted_args if isinstance(redacted_args, dict) else {},
                    provider_meta=provider_meta,
                )
                tr = ToolResultPart(call_id=call_id, name=tool_name, content=redacted_out, is_error=not ok)
                self.step_tool_calls.append(tc)
                self.step_tool_results.append(tr)
                self.turn_tool_calls.append(tc)
                self.turn_tool_results.append(tr)

        event: dict[str, Any] = {
            "type": "tool-result",
            "callId": call_id,
            "ok": ok,
            "summary": redacted_summary,
        }
        # Strictly project CopilotKit v2 GenUI cards ONLY for built-in TINA tools (never untrusted external MCP).
        ui_data: Optional[dict[str, Any]] = None
        if not is_external_mcp and ok:
            ui_data = project_tool_ui_data(tool_name, redacted_out, secrets=secrets)
            if ui_data is not None:
                event["data"] = ui_data
        with self.lock:
            if len(self.ui_tool_steps) < 24:
                ui_rec: dict[str, Any] = {
                    "callId": call_id,
                    "tool": tool_name,
                    "ok": ok,
                    "summary": redacted_summary,
                }
                compact_args = compact_and_redact_tool_args(arguments, secrets)
                if compact_args:
                    ui_rec["args"] = compact_args
                if ui_data is not None:
                    ui_rec["data"] = ui_data
                self.ui_tool_steps.append(ui_rec)
        self.emit_event(event)

    def flush_step(self, text: str) -> None:
        with self.lock:
            if text or self.step_thinking or self.step_tool_calls or self.step_tool_results:
                self.turn_steps.append(TurnStep(
                    text=text,
                    thinking=tuple(self.step_thinking),
                    tool_calls=tuple(self.step_tool_calls),
                    tool_results=tuple(self.step_tool_results),
                ))
            self.step_thinking.clear()
            self.step_tool_calls.clear()
            self.step_tool_results.clear()

    def record_external_op(self, name: str) -> None:
        with self.router._state_lock:  # noqa: SLF001
            self.router.ops.append({"label": _classify_op_label(name), "tool": name})
