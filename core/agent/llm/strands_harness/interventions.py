"""Strands ``interventions`` & ``interrupt`` Human-in-the-Loop (HITL) governance for TINA.

Replaces blocking thread waits inside ``BeforeToolCallEvent`` hooks with Strands' first-class
``InterventionHandler`` (``Confirm`` / ``Deny`` / ``Transform`` / ``Proceed``) and ``Interrupt``
pause/resume lifecycle:

1. **Zero hook-thread blocking:** On Pass 1, ``TinaMcpApprovalIntervention.before_tool_call``
   returns ``Confirm(...)``, cleanly unwinding Strands' event loop via ``InterruptException`` with
   ``PendingToolExecution`` captured in ``agent._interrupt_state``.
2. **Confirm / Deny / Transform:**
   - ``approve`` / ``True`` -> ``Proceed`` (marks session tainted BEFORE MCP execution).
   - ``deny`` / ``False`` -> ``Deny(reason=...)`` (tool never executes; session NOT tainted).
   - ``transform`` (with edited ``arguments`` dict) -> ``Transform(apply=...)`` mutating
     ``event.tool_use["input"]`` in-place BEFORE MCP execution and updating audit records.
   - ``cancel`` / ``None`` (timeout or user stop) -> fail-closed ``Deny`` + ``TurnCancelledError``.
3. **Durable Interrupt Checkpoints:** While awaiting human approval, serialized
   ``_InterruptState`` + redacted pending metadata persist atomically under
   ``<chat_root>/.claude/tina-unified/interrupts/<safe_sid>.json`` (``0o600``, symlink-guarded,
   1-hour TTL) so an ECS worker restart never loses in-flight approval state.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
import logging
import os
from pathlib import Path
import tempfile
import threading
import time
from typing import Any, Callable, Literal, Optional, Sequence

from strands.hooks.events import BeforeToolCallEvent
from strands.interrupt import _InterruptState
from strands.interventions import Confirm, Deny, InterventionHandler, Proceed, Transform
from strands.interventions.actions import LifecycleEvent

from llm.http_client import redact_secrets, redact_value
from llm.strands_harness.context import sanitize_archive_session_id
from llm.strands_harness.governance import ExternalToolMeta, SharedTurnGovernance

logger = logging.getLogger("tina.strands.interventions")

ApprovalAction = Literal["approve", "deny", "transform", "cancel"]

DEFAULT_INTERRUPT_TTL_SEC = 3600  # 1 hour max retention for durable pending approvals
MAX_INTERRUPT_CHECKPOINTS = 50
MCP_APPROVAL_INTERVENTION_NAME = "tina_mcp_approval"


@dataclass(frozen=True)
class ApprovalDecision:
    """Normalized HITL approval decision supporting Confirm, Deny, Transform, and Cancel."""

    action: ApprovalAction
    arguments: Optional[dict[str, Any]] = None
    reason: str = ""

    def to_interrupt_response(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"action": self.action}
        if self.arguments is not None:
            payload["arguments"] = dict(self.arguments)
        if self.reason:
            payload["reason"] = self.reason
        return payload


@dataclass(frozen=True)
class PendingInterruptMeta:
    """Context captured when ``TinaMcpApprovalIntervention`` pauses a gated MCP tool call."""

    interrupt_id: str
    call_id: str
    tool_name: str
    ext_meta: ExternalToolMeta
    arguments: dict[str, Any]


def normalize_approval_decision(raw: Any) -> ApprovalDecision:
    """Normalize legacy ``bool | None`` and rich structured HITL decisions fail-closed.

    Backward-compatible with ``tool-approval.v1`` / ``McpApprovalBroker`` (``True``/``False``/``None``)
    while also accepting structured ``{"decision"|"action": "approve"|"deny"|"transform"|"cancel",
    "arguments": {...}, "reason": "..."}`` payloads.
    """
    if isinstance(raw, ApprovalDecision):
        if raw.action == "transform" and not isinstance(raw.arguments, dict):
            return ApprovalDecision(action="deny", reason="Invalid transformed arguments payload.")
        return raw
    if raw is None:
        return ApprovalDecision(action="cancel", reason="Approval timed out or was cancelled.")
    if isinstance(raw, bool):
        if raw:
            return ApprovalDecision(action="approve")
        return ApprovalDecision(action="deny", reason="User denied tool execution.")
    if isinstance(raw, dict):
        verb = str(raw.get("action") or raw.get("decision") or "").strip().lower()
        reason = str(raw.get("reason") or raw.get("message") or "").strip()[:240]
        edited_args = raw.get("arguments")
        if edited_args is None and "transformed_arguments" in raw:
            edited_args = raw.get("transformed_arguments")
        if edited_args is None and "input" in raw:
            edited_args = raw.get("input")

        if verb in ("transform", "modify", "edit"):
            if not isinstance(edited_args, dict):
                return ApprovalDecision(
                    action="deny",
                    reason="Transform decision rejected: edited arguments must be a JSON object.",
                )
            return ApprovalDecision(
                action="transform",
                arguments=dict(edited_args),
                reason=reason or "Approved with user-modified parameters.",
            )
        if verb in ("approve", "approved", "allow", "proceed", "yes", "y"):
            if edited_args is not None:
                if not isinstance(edited_args, dict):
                    return ApprovalDecision(
                        action="deny",
                        reason="Approval rejected: modified arguments must be a JSON object.",
                    )
                return ApprovalDecision(
                    action="transform",
                    arguments=dict(edited_args),
                    reason=reason or "Approved with user-modified parameters.",
                )
            return ApprovalDecision(action="approve", reason=reason)
        if verb in ("deny", "denied", "reject", "no", "n"):
            return ApprovalDecision(action="deny", reason=reason or "User denied tool execution.")
        if verb in ("cancel", "cancelled", "canceled", "expired", "timeout"):
            return ApprovalDecision(action="cancel", reason=reason or "Approval timed out or was cancelled.")
        return ApprovalDecision(action="deny", reason="Unrecognized approval decision (fail-closed).")

    if isinstance(raw, str):
        verb = raw.strip().lower()
        if verb in ("approve", "approved", "allow", "yes", "y"):
            return ApprovalDecision(action="approve")
        if verb in ("cancel", "cancelled", "expired", "timeout"):
            return ApprovalDecision(action="cancel", reason="Approval timed out or was cancelled.")
        return ApprovalDecision(action="deny", reason="User denied tool execution.")

    return ApprovalDecision(action="deny", reason="Unsupported approval decision type (fail-closed).")


class TinaMcpApprovalIntervention(InterventionHandler):
    """Strands ``InterventionHandler`` governing external & gated MCP tools via Confirm/Deny/Transform."""

    name = MCP_APPROVAL_INTERVENTION_NAME

    @property
    def on_error(self) -> Literal["throw", "proceed", "deny"]:
        # Fail-closed: any unexpected policy failure blocks external MCP execution.
        return "deny"

    def __init__(
        self,
        gov: SharedTurnGovernance,
        *,
        cancel_signal: Optional[threading.Event] = None,
        call_id_prefix: str = "",
    ) -> None:
        self._gov = gov
        self._cancel_signal = cancel_signal
        self._call_id_prefix = call_id_prefix
        self.pending_interrupt_meta: dict[str, PendingInterruptMeta] = {}

    def before_tool_call(
        self,
        event: BeforeToolCallEvent,
        **kwargs: Any,
    ) -> Proceed | Confirm | Deny | Transform:
        del kwargs
        tool_use = event.tool_use or {}
        name = str(tool_use.get("name") or "")
        ext_meta = self._gov.external_tools.get(name)
        if ext_meta is None:
            return Proceed()

        call_id = str(tool_use.get("toolUseId") or "")
        raw_input = tool_use.get("input")
        args = dict(raw_input) if isinstance(raw_input, dict) else {}

        self._gov.record_external_op(name)

        # Ungated external MCP server: fail-closed taint BEFORE network/stdio call, then proceed.
        if ext_meta.server not in self._gov.gated_servers:
            self._gov.mark_tainted()
            return Proceed(reason="External MCP server is ungated; session tainted.")

        # Gated external MCP server: inspect Strands interrupt state to distinguish Pass 1 vs Resume.
        interrupt_id = event._interrupt_id(self.name)  # noqa: SLF001 — Strands canonical per-tool interrupt ID
        intr_state = getattr(event.agent, "_interrupt_state", None)
        existing = intr_state.interrupts.get(interrupt_id) if intr_state is not None else None

        if existing is None or existing.response is None:
            self.pending_interrupt_meta[interrupt_id] = PendingInterruptMeta(
                interrupt_id=interrupt_id,
                call_id=call_id,
                tool_name=name,
                ext_meta=ext_meta,
                arguments=args,
            )
            prompt = redact_secrets(
                f"Allow {ext_meta.server} tool '{ext_meta.raw_name}'?",
                self._gov.all_secrets,
            )[:240]
            return Confirm(
                prompt=prompt,
                reason=f"mcp:{ext_meta.server}:{ext_meta.raw_name}",
            )

        # Resume path: evaluate human's normalized Confirm / Deny / Transform / Cancel answer.
        self.pending_interrupt_meta.pop(interrupt_id, None)
        decision = normalize_approval_decision(existing.response)
        secrets = self._gov.all_secrets

        if decision.action == "cancel":
            with self._gov.lock:
                self._gov.cancelled = True
            if self._cancel_signal is not None:
                self._cancel_signal.set()
            return Deny(
                reason=redact_secrets(
                    f"Tool '{ext_meta.raw_name}' on '{ext_meta.server}' was cancelled or timed out.",
                    secrets,
                )[:240],
            )

        if decision.action == "deny":
            return Deny(
                reason=redact_secrets(
                    decision.reason or f"User denied tool '{ext_meta.raw_name}' on '{ext_meta.server}'.",
                    secrets,
                )[:240],
            )

        if decision.action == "transform" and isinstance(decision.arguments, dict):
            transformed_args = dict(decision.arguments)
            # Fail-closed: taint session BEFORE external MCP call executes with transformed args.
            self._gov.mark_tainted()
            gov = self._gov
            prefix = self._call_id_prefix

            def _apply_transform(ev: LifecycleEvent) -> None:
                if isinstance(ev, BeforeToolCallEvent) and isinstance(ev.tool_use, dict):
                    ev.tool_use["input"] = dict(transformed_args)
                with gov.lock:
                    scoped_id = gov.active_call_keys.get((prefix, call_id))
                    if scoped_id and scoped_id in gov.pending_calls:
                        gov.pending_calls[scoped_id].arguments = dict(transformed_args)

            return Transform(
                apply=_apply_transform,
                reason=redact_secrets(
                    decision.reason or "Approved with user-transformed parameters.",
                    secrets,
                )[:200],
            )

        # Approved unchanged: taint session BEFORE external MCP call executes.
        self._gov.mark_tainted()
        return Proceed(reason="Approved by human.")


# ---------------------------------------------------------------------------
# Durable Interrupt Checkpoint Store (survives ECS worker restart mid-approval)
# ---------------------------------------------------------------------------


def _validated_interrupts_dir(chat_root: Path, *, create: bool = False) -> Optional[Path]:
    """Resolve ``<chat_root>/.claude/tina-unified/interrupts`` fail-closed against symlinks."""
    try:
        base = chat_root.resolve()
        claude_dir = base / ".claude"
        if claude_dir.is_symlink():
            return None
        if create:
            claude_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        elif not claude_dir.is_dir():
            return None

        unified_dir = claude_dir / "tina-unified"
        if unified_dir.is_symlink():
            return None
        if create:
            unified_dir.mkdir(mode=0o700, exist_ok=True)
        elif not unified_dir.is_dir():
            return None

        intr_dir = unified_dir / "interrupts"
        if intr_dir.is_symlink():
            return None
        if create:
            intr_dir.mkdir(mode=0o700, exist_ok=True)
        elif not intr_dir.is_dir():
            return None

        resolved = intr_dir.resolve()
        expected = base / ".claude" / "tina-unified" / "interrupts"
        if resolved != expected:
            return None
        return resolved
    except OSError:
        return None


def _prune_stale_interrupt_checkpoints(
    intr_dir: Path,
    *,
    active_name: str = "",
    ttl_sec: float = DEFAULT_INTERRUPT_TTL_SEC,
    max_files: int = MAX_INTERRUPT_CHECKPOINTS,
) -> None:
    try:
        now = time.time()
        kept: list[tuple[float, Path]] = []
        for entry in intr_dir.iterdir():
            if entry.is_symlink() or not entry.is_file() or not entry.name.endswith(".json"):
                continue
            if entry.name == active_name:
                continue
            try:
                mtime = entry.stat().st_mtime
            except OSError:
                continue
            if ttl_sec > 0 and (now - mtime) > ttl_sec:
                try:
                    entry.unlink(missing_ok=True)
                except OSError:
                    pass
                continue
            kept.append((mtime, entry))
        if max_files > 0 and len(kept) >= max_files:
            kept.sort(key=lambda item: item[0])
            excess = len(kept) - max(0, max_files - 1)
            for _, victim in kept[:excess]:
                try:
                    victim.unlink(missing_ok=True)
                except OSError:
                    pass
    except OSError:
        pass


def save_interrupt_checkpoint(
    chat_root: Optional[Path],
    session_id: Optional[str],
    *,
    agent: Any,
    pending_meta: Sequence[PendingInterruptMeta],
    secrets: Sequence[str] = (),
) -> Optional[Path]:
    """Atomically persist active Strands ``_InterruptState`` so worker restarts can resume approval."""
    if chat_root is None or not session_id:
        return None
    safe_sid = sanitize_archive_session_id(session_id)
    if not safe_sid:
        return None
    intr_dir = _validated_interrupts_dir(chat_root, create=True)
    if intr_dir is None:
        return None

    intr_state = getattr(agent, "_interrupt_state", None)
    if intr_state is None or not getattr(intr_state, "activated", False):
        return None

    target = intr_dir / f"{safe_sid}.json"
    if target.is_symlink():
        return None

    _prune_stale_interrupt_checkpoints(intr_dir, active_name=target.name)

    payload = {
        "v": 1,
        "session_id": session_id,
        "created_at": int(time.time()),
        "interrupt_state": redact_value(intr_state.to_dict(), secrets),
        "messages": redact_value(list(getattr(agent, "messages", None) or []), secrets),
        "pending_approvals": [
            {
                "interrupt_id": m.interrupt_id,
                "call_id": m.call_id,
                "tool_name": m.tool_name,
                "server": m.ext_meta.server,
                "raw_name": m.ext_meta.raw_name,
                "description": redact_secrets(m.ext_meta.description, secrets)[:500],
                "arguments": redact_value(m.arguments, secrets),
            }
            for m in pending_meta
        ],
    }
    encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    fd, tmp_name = tempfile.mkstemp(prefix=f".{safe_sid}.", suffix=".tmp", dir=str(intr_dir))
    tmp_path = Path(tmp_name)
    try:
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "wb") as fh:
            fh.write(encoded)
            fh.flush()
        os.replace(tmp_path, target)
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass
        return target
    except OSError:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        return None


def load_interrupt_checkpoint(
    chat_root: Optional[Path],
    session_id: Optional[str],
    *,
    ttl_sec: float = DEFAULT_INTERRUPT_TTL_SEC,
) -> Optional[dict[str, Any]]:
    """Load a valid, non-expired durable interrupt checkpoint for ``session_id`` if present."""
    if chat_root is None or not session_id:
        return None
    safe_sid = sanitize_archive_session_id(session_id)
    if not safe_sid:
        return None
    intr_dir = _validated_interrupts_dir(chat_root, create=False)
    if intr_dir is None:
        return None
    target = intr_dir / f"{safe_sid}.json"
    try:
        if target.is_symlink() or not target.is_file() or target.resolve().parent != intr_dir:
            return None
        if ttl_sec > 0 and (time.time() - target.stat().st_mtime) > ttl_sec:
            target.unlink(missing_ok=True)
            return None
        data = json.loads(target.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data.get("v") != 1:
            return None
        istate = data.get("interrupt_state")
        if not isinstance(istate, dict) or not istate.get("activated"):
            return None
        return data
    except (OSError, ValueError):
        return None


def clear_interrupt_checkpoint(chat_root: Optional[Path], session_id: Optional[str]) -> None:
    """Remove a session's interrupt checkpoint once resolved or cancelled."""
    if chat_root is None or not session_id:
        return
    safe_sid = sanitize_archive_session_id(session_id)
    if not safe_sid:
        return
    intr_dir = _validated_interrupts_dir(chat_root, create=False)
    if intr_dir is None:
        return
    target = intr_dir / f"{safe_sid}.json"
    try:
        if not target.is_symlink() and target.is_file() and target.resolve().parent == intr_dir:
            target.unlink(missing_ok=True)
    except OSError:
        pass


def restore_agent_interrupt_state(agent: Any, checkpoint: dict[str, Any]) -> bool:
    """Restore serialized Strands ``_InterruptState`` and messages onto a fresh ``Agent`` after restart."""
    if not isinstance(checkpoint, dict):
        return False
    istate = checkpoint.get("interrupt_state")
    if not isinstance(istate, dict) or not istate.get("activated"):
        return False
    try:
        restored = _InterruptState.from_dict(istate)
    except (KeyError, TypeError, ValueError):
        return False
    if not restored.activated:
        return False
    agent._interrupt_state = restored  # noqa: SLF001 — restores serialized Strands interrupt state
    saved_msgs = checkpoint.get("messages")
    if isinstance(saved_msgs, list) and saved_msgs:
        agent.messages = list(saved_msgs)
    return True
