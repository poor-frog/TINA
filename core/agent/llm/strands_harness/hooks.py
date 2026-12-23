"""Strands ``HookProvider`` enforcing TINA security, quotas, approval gates, and UnitEvent emission."""
from __future__ import annotations

import json
from pathlib import PurePosixPath
import threading
from typing import Any, Optional

from strands.hooks import (
    AfterToolCallEvent,
    BeforeModelCallEvent,
    BeforeToolCallEvent,
    HookProvider,
    HookRegistry,
)

from llm.http_client import redact_secrets
from llm.openui_prompt import contains_openui_fence
from llm.strands_harness.background_tasks import BACKGROUND_MANAGE_TOOL_NAME
from llm.strands_harness.context import RETRIEVAL_TOOL_NAME
from llm.strands_harness.skills import SKILLS_TOOL_NAME, is_skill_error_message, is_valid_skill_name
from llm.strands_harness.todos import TODO_WRITE_TOOL_NAME, sanitize_todo_items
from llm.strands_harness.governance import (
    PendingCallInfo,
    SharedTurnGovernance,
    TurnBudgetExceeded,
    TurnCancelledError,
)

_COORDINATION_TOOLS = frozenset({"handoff_to_agent"})
_MEMORY_SEARCH_TOOL_NAME = "search_memory"
_VI_REACH_REMINDER = (
    "Lưu ý ngôn ngữ: Nếu đã đủ thông tin từ kết quả web ở trên, hãy trả lời hoàn toàn bằng "
    "tiếng Việt kèm nguồn trích dẫn URL; nếu cần, hãy gọi thêm công cụ trước khi trả lời."
)


def _norm_rel_path(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = raw.strip().lstrip("/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if not cleaned:
        return ""
    parts = PurePosixPath(cleaned).parts
    if ".." in parts:
        return ""
    return "/".join(parts)


def _extract_tool_result_text(result: Any) -> str:
    if not isinstance(result, dict):
        return str(result or "")
    content = result.get("content")
    if not isinstance(content, list):
        return ""
    parts: list[str] = []
    for block in content:
        if not isinstance(block, dict):
            continue
        if isinstance(block.get("text"), str):
            parts.append(block["text"])
        elif "json" in block:
            try:
                parts.append(json.dumps(block["json"], ensure_ascii=False))
            except (TypeError, ValueError):
                parts.append(str(block["json"]))
    return "\n".join(parts)


class TinaGovernanceHookProvider(HookProvider):
    """Attaches TINA's uniform fail-closed governance to any Strands ``Agent`` (single or multi-agent)."""

    def __init__(
        self,
        gov: SharedTurnGovernance,
        *,
        cancel_signal: Optional[threading.Event] = None,
        allow_writes: bool = True,
        allowed_write_paths: Optional[frozenset[str]] = None,
        allowed_write_workspace: Optional[str] = None,
        forbid_openui_in_writes: bool = False,
        approval_via_intervention: bool = False,
        call_id_prefix: str = "",
        record_in_history: bool = True,
        prefers_vi: bool = False,
        structured_output: bool = False,
    ) -> None:
        self._gov = gov
        self._cancel_signal = cancel_signal
        self._allow_writes = allow_writes
        self._forbid_openui_in_writes = bool(forbid_openui_in_writes)
        self._approval_via_intervention = bool(approval_via_intervention)
        self._call_id_prefix = call_id_prefix
        self._record_in_history = record_in_history
        self._prefers_vi = bool(prefers_vi)
        self._structured_output = bool(structured_output)
        self._step_calls = 0
        self._allowed_write_paths = (
            frozenset(_norm_rel_path(p) for p in allowed_write_paths if _norm_rel_path(p))
            if allowed_write_paths is not None
            else None
        )
        self._allowed_write_workspace = (allowed_write_workspace or "").strip() or None

    def register_hooks(self, registry: HookRegistry, **kwargs: Any) -> None:
        del kwargs
        registry.add_callback(BeforeModelCallEvent, self._on_before_model)
        registry.add_callback(BeforeToolCallEvent, self._on_before_tool)
        registry.add_callback(AfterToolCallEvent, self._on_after_tool)

    def _on_before_model(self, event: BeforeModelCallEvent) -> None:
        del event
        with self._gov.lock:
            if self._gov.cancelled or (self._cancel_signal is not None and self._cancel_signal.is_set()):
                raise TurnCancelledError("Workspace turn cancelled.")
            if self._gov.remaining_sec() <= 0.0:
                raise TimeoutError("Workspace turn exceeded wall-clock deadline.")
            if self._gov.max_total_tokens > 0 and self._gov.budget_tokens >= self._gov.max_total_tokens:
                self._gov.budget_exhausted = True
                raise TurnBudgetExceeded(
                    f"Workspace turn token budget reached "
                    f"({self._gov.budget_tokens}/{self._gov.max_total_tokens} budget tokens, "
                    f"{self._gov.total_tokens} raw tokens)."
                )
            if self._gov.step_count >= self._gov.max_steps:
                self._gov.budget_exhausted = True
                raise TurnBudgetExceeded(
                    f"Tool step budget reached for this turn ({self._gov.step_count}/{self._gov.max_steps} steps)."
                )
            self._gov.step_count += 1
            self._step_calls = 0

    def _on_before_tool(self, event: BeforeToolCallEvent) -> None:
        tool_use = event.tool_use or {}
        call_id = str(tool_use.get("toolUseId") or f"call_{self._gov.step_count}_{self._step_calls}")
        name = str(tool_use.get("name") or "")
        raw_input = tool_use.get("input")
        args = (
            {k: v for k, v in raw_input.items() if k != "_background_execution"}
            if isinstance(raw_input, dict)
            else {}
        )

        # Internal Strands Swarm coordination tool: enforce cancellation/deadline only, no duplicate UnitEvent.
        if name in _COORDINATION_TOOLS:
            with self._gov.lock:
                if self._gov.cancelled or (self._cancel_signal is not None and self._cancel_signal.is_set()):
                    event.cancel_tool = "Workspace turn cancelled."
                elif self._gov.remaining_sec() <= 0.0:
                    event.cancel_tool = "Workspace turn exceeded wall-clock deadline."
            return

        with self._gov.lock:
            existing_scoped_id = self._gov.active_call_keys.get((self._call_id_prefix, call_id))
            existing_pending = (
                self._gov.pending_calls.get(existing_scoped_id)
                if existing_scoped_id
                else None
            )
            if existing_pending is not None and existing_pending.emitted_call:
                # Resuming a paused Strands Interrupt for this exact tool call: keep the original
                # scoped_id and step budget count without emitting a duplicate `tool-call` event.
                if self._gov.voice_sandbox:
                    event.cancel_tool = "Tools are disabled in voice sandbox."
                    return
                if self._gov.cancelled or (self._cancel_signal is not None and self._cancel_signal.is_set()):
                    event.cancel_tool = "Workspace turn cancelled."
                    return
                if self._gov.remaining_sec() <= 0.0:
                    event.cancel_tool = "Workspace turn exceeded wall-clock deadline."
                    return
                return

            base_scoped_id = f"{self._call_id_prefix}{call_id}"
            scoped_id = base_scoped_id
            if scoped_id in self._gov.seen_call_ids:
                self._gov._call_collision_seq += 1  # noqa: SLF001
                scoped_id = f"{base_scoped_id}__{self._gov._call_collision_seq}"  # noqa: SLF001
            self._gov.seen_call_ids.add(scoped_id)
            self._gov.active_call_keys[(self._call_id_prefix, call_id)] = scoped_id

            # Preserve Gemini 3 toolUse reasoningSignature for cross-runner / multi-turn history replay.
            reasoning_sig = tool_use.get("reasoningSignature")
            if isinstance(reasoning_sig, str) and reasoning_sig:
                for meta_key in (scoped_id, call_id):
                    meta = dict(self._gov.call_provider_meta.get(meta_key) or {})
                    meta["gemini_thought_signature"] = reasoning_sig
                    self._gov.call_provider_meta[meta_key] = meta

            ext_meta = self._gov.external_tools.get(name)
            is_external = ext_meta is not None
            info = PendingCallInfo(
                call_id=scoped_id,
                name=name,
                arguments=args,
                is_external_mcp=is_external,
            )
            self._gov.pending_calls[scoped_id] = info

            if self._gov.voice_sandbox:
                event.cancel_tool = "Tools are disabled in voice sandbox."
                return
            if self._gov.cancelled or (self._cancel_signal is not None and self._cancel_signal.is_set()):
                event.cancel_tool = "Workspace turn cancelled."
                return
            if self._gov.remaining_sec() <= 0.0:
                event.cancel_tool = "Workspace turn exceeded wall-clock deadline."
                return
            self._step_calls += 1
            if self._step_calls > self._gov.max_calls_per_step:
                event.cancel_tool = "Maximum tool calls per step reached."
                return

            if name == SKILLS_TOOL_NAME:
                if not is_valid_skill_name(args.get("skill_name")):
                    event.cancel_tool = "Invalid skill_name: expected lowercase slug matching [a-z0-9-]."
                    return

            if name == TODO_WRITE_TOOL_NAME:
                try:
                    cleaned_todos, _truncated = sanitize_todo_items(
                        args.get("todos"),
                        secrets=self._gov.all_secrets,
                    )
                except ValueError as exc:
                    event.cancel_tool = f"Invalid todo_write input: {exc}"
                    return
                sanitized_args = {"todos": cleaned_todos}
                tool_use["input"] = sanitized_args
                args = sanitized_args
                info.arguments = sanitized_args

            info.emitted_call = True

        self._gov.emit_tool_call(scoped_id, name, args)

        # External MCP server governance (approval gate + fail-closed taint BEFORE network/stdio call).
        if ext_meta is not None:
            if self._approval_via_intervention:
                # Delegated to TinaMcpApprovalIntervention (HookOrder.INTERVENTION_INPUT) which handles
                # Confirm / Deny / Transform via Strands interrupt/resume and fail-closed tainting.
                return
            self._gov.record_external_op(name)
            if ext_meta.server in self._gov.gated_servers:
                decision = self._gov.request_external_approval(ext_meta, args)
                if decision is None:
                    with self._gov.lock:
                        self._gov.cancelled = True
                    if self._cancel_signal is not None:
                        self._cancel_signal.set()
                    event.cancel_tool = (
                        f"Tool '{ext_meta.raw_name}' on '{ext_meta.server}' was cancelled or timed out."
                    )
                    return
                if decision is not True:
                    event.cancel_tool = f"User denied tool '{ext_meta.raw_name}' on '{ext_meta.server}'."
                    return
            # Fail-closed: taint session BEFORE external MCP call executes.
            self._gov.mark_tainted()
            return

        # Built-in write protection for read-only sub-agents & 1-path whitelisted note writers.
        if not self._allow_writes or self._allowed_write_paths is not None:
            from llm.meeting_tools import MEETING_WRITE_TOOLS
            from llm.routine_tools import ROUTINE_WRITE_TOOLS
            from llm.workspace_tools import WRITE_TOOLS_SET, resolve_mount

            if name in WRITE_TOOLS_SET or name in MEETING_WRITE_TOOLS or name in ROUTINE_WRITE_TOOLS:
                if not self._allow_writes:
                    event.cancel_tool = "Sub-agent is read-only and cannot modify workspace or tasks."
                    return
                if name != "create_wiki":
                    event.cancel_tool = "Note writer is only permitted to create the designated research note."
                    return
                target_path = _norm_rel_path(args.get("path"))
                target_ws = str(args.get("workspace") or "").strip()
                if not target_path or target_path not in self._allowed_write_paths:
                    event.cancel_tool = "Write blocked: path is outside the designated research note destination."
                    return
                if self._allowed_write_workspace:
                    mounts = self._gov.router.mounts
                    resolved_target = resolve_mount(mounts, target_ws or "personal")
                    resolved_allowed = resolve_mount(mounts, self._allowed_write_workspace)
                    target_slug = resolved_target[0] if resolved_target is not None else target_ws
                    allowed_slug = resolved_allowed[0] if resolved_allowed is not None else self._allowed_write_workspace
                    if not target_slug or target_slug != allowed_slug:
                        event.cancel_tool = "Write blocked: workspace does not match the designated private workspace."
                        return

        if self._forbid_openui_in_writes and name in (
            "create_wiki",
            "update_wiki",
            "patch_wiki",
            "create_task",
            "update_task",
        ):
            written_body = "\n".join(
                str(args.get(field) or "")
                for field in ("text", "new_text", "notes", "content", "new_str")
                if args.get(field)
            )
            if contains_openui_fence(written_body):
                event.cancel_tool = (
                    f"Write blocked ({name}): saved workspace Markdown notes and tasks must be pure Markdown "
                    f"and MUST NOT contain ```openui or ```openui-widget blocks. Save clean Markdown via {name}, then emit "
                    "```openui / ```openui-widget only in your final chat reply."
                )
                return

    def _on_after_tool(self, event: AfterToolCallEvent) -> None:
        tool_use = event.tool_use or {}
        call_id = str(tool_use.get("toolUseId") or "")
        name = str(tool_use.get("name") or "")
        if name in _COORDINATION_TOOLS:
            if self._gov.cancelled:
                if self._cancel_signal is not None:
                    self._cancel_signal.set()
                raise TurnCancelledError("Workspace turn cancelled.")
            return
        raw_input = tool_use.get("input")
        args = raw_input if isinstance(raw_input, dict) else {}

        with self._gov.lock:
            scoped_id = self._gov.active_call_keys.pop(
                (self._call_id_prefix, call_id),
                f"{self._call_id_prefix}{call_id}",
            )
            pending = self._gov.pending_calls.pop(scoped_id, None)

        if pending is not None and not pending.emitted_call:
            self._gov.emit_tool_call(scoped_id, name, args)

        is_external = pending.is_external_mcp if pending is not None else (name in self._gov.external_tools)
        secrets = self._gov.all_secrets

        if event.cancel_message is not None:
            err_msg = redact_secrets(str(event.cancel_message), secrets)[:240]
            serialized = json.dumps({"error": err_msg}, ensure_ascii=False)
            ok = False
            summary = err_msg
            if isinstance(event.result, dict):
                event.result["status"] = "error"
                event.result["content"] = [{"text": serialized}]
        elif pending is not None and pending.raw_output_override is not None:
            # Built-in tool already went through ToolRouter.execute (budgeted, redacted, summarized).
            serialized = pending.raw_output_override
            ok = bool(pending.ok_override)
            summary = pending.summary_override or ("OK" if ok else f"{name} failed")
        elif name == _MEMORY_SEARCH_TOOL_NAME:
            raw_text = _extract_tool_result_text(event.result)
            is_err = (
                event.exception is not None
                or (isinstance(event.result, dict) and event.result.get("status") == "error")
            )
            if is_err and not raw_text and event.exception is not None:
                raw_text = str(event.exception)
            serialized, ok, summary = self._gov.finalize_memory_result(raw_text, is_error=is_err)
            if isinstance(event.result, dict):
                event.result["status"] = "success" if ok else "error"
                event.result["content"] = [{"text": serialized}]
        elif name == SKILLS_TOOL_NAME:
            raw_text = _extract_tool_result_text(event.result)
            is_err = (
                event.exception is not None
                or (isinstance(event.result, dict) and event.result.get("status") == "error")
                or is_skill_error_message(raw_text)
            )
            if is_err and not raw_text and event.exception is not None:
                raw_text = str(event.exception)
            skill_label = str(args.get("skill_name") or "").strip()[:64]
            serialized, ok, summary = self._gov.finalize_skill_result(
                raw_text,
                is_error=is_err,
                skill_name=skill_label,
            )
            if isinstance(event.result, dict):
                event.result["status"] = "success" if ok else "error"
                event.result["content"] = [{"text": serialized}]
        elif name == TODO_WRITE_TOOL_NAME:
            raw_text = _extract_tool_result_text(event.result)
            is_err = (
                event.exception is not None
                or (isinstance(event.result, dict) and event.result.get("status") == "error")
            )
            if is_err and not raw_text and event.exception is not None:
                raw_text = str(event.exception)
            serialized, ok, summary = self._gov.finalize_todo_result(raw_text, is_error=is_err)
            if isinstance(event.result, dict):
                event.result["status"] = "success" if ok else "error"
                event.result["content"] = [{"text": serialized}]
        elif name == BACKGROUND_MANAGE_TOOL_NAME:
            raw_text = _extract_tool_result_text(event.result)
            is_err = (
                event.exception is not None
                or (isinstance(event.result, dict) and event.result.get("status") == "error")
            )
            if is_err and not raw_text and event.exception is not None:
                raw_text = str(event.exception)
            serialized, ok, summary = self._gov.finalize_background_manage_result(raw_text, is_error=is_err)
            if isinstance(event.result, dict):
                event.result["status"] = "success" if ok else "error"
                event.result["content"] = [{"text": serialized}]
        elif name == RETRIEVAL_TOOL_NAME:
            raw_text = _extract_tool_result_text(event.result)
            is_err = (
                event.exception is not None
                or (isinstance(event.result, dict) and event.result.get("status") == "error")
            )
            if is_err and not raw_text and event.exception is not None:
                raw_text = str(event.exception)
            serialized, ok, summary = self._gov.finalize_archive_result(raw_text, is_error=is_err)
            if isinstance(event.result, dict):
                event.result["status"] = "success" if ok else "error"
                event.result["content"] = [{"text": serialized}]
        else:
            raw_text = _extract_tool_result_text(event.result)
            is_err = (
                event.exception is not None
                or (isinstance(event.result, dict) and event.result.get("status") == "error")
            )
            if is_err and not raw_text and event.exception is not None:
                raw_text = str(event.exception)
            serialized, ok, summary = self._gov.finalize_external_result(name, raw_text, is_error=is_err)
            if pending is not None and pending.transformed_by_reviewer:
                summary = f"{summary} [parameters edited by reviewer]"
            if isinstance(event.result, dict):
                event.result["status"] = "success" if ok else "error"
                event.result["content"] = [{"text": serialized}]

        self._gov.emit_tool_result(
            call_id=scoped_id,
            tool_name=name,
            arguments=args,
            serialized_output=serialized,
            ok=ok,
            summary=summary,
            is_external_mcp=is_external,
            record_in_history=self._record_in_history,
        )

        # Keep Vietnamese replies anchored in Vietnamese after reading English web pages via tina-reach,
        # without mutating system_prompt (preserves provider prompt caching across all 5 dialects).
        if (
            self._prefers_vi
            and not self._structured_output
            and ok
            and name.startswith("reach_")
            and isinstance(event.result, dict)
            and isinstance(event.result.get("content"), list)
        ):
            event.result["content"].append({"text": _VI_REACH_REMINDER})

        if self._gov.cancelled:
            if self._cancel_signal is not None:
                self._cancel_signal.set()
            raise TurnCancelledError("Workspace turn cancelled during tool approval.")
