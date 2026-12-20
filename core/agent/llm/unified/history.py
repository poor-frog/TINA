"""Canonical JSONL session store for UnifiedWorkspaceHarness.

Stores private per-thread transcripts under ``<chat_root>/.claude/tina-unified/unified-<32hex>.jsonl``.
The ``.claude/`` prefix guarantees exclusion from workspace git commits while participating in
``_system`` S3 snapshots automatically. Preserves per-step tool boundaries for faithful same-provider
and cross-provider resume while staying bounded below ``engine.py``'s 1 MB resume ceiling.
"""
from __future__ import annotations

import fcntl
import json
import os
from pathlib import Path
import re
import tempfile
import time
from typing import Any, Optional
from uuid import uuid4

from llm.openui_prompt import compact_openui_for_history
from llm.unified.types import CanonicalMessage, ThinkingPart, ToolCallPart, ToolResultPart, TurnStep

SESSION_ID_RE = re.compile(r"unified-[a-f0-9]{32}")
HISTORY_DIRNAME = "tina-unified"
MAX_HISTORY_FILE_BYTES = 900_000  # Safely below worker/engine.py's 1_000_000 byte resume ceiling
MAX_REPLAY_TURNS = 16
_MAX_THINKING_TEXT_CHARS = 8_000
_MAX_SIGNATURE_CHARS = 32_000
_MAX_TOOL_ARG_CHARS = 16_000
_MAX_META_STR_CHARS = 8_000


def new_session_id() -> str:
    return f"unified-{uuid4().hex}"


def is_valid_session_id(session_id: object) -> bool:
    return isinstance(session_id, str) and bool(SESSION_ID_RE.fullmatch(session_id))


def _validated_dir(chat_root: Path, *, create: bool = False) -> Optional[Path]:
    base = chat_root.resolve()
    claude_dir = base / ".claude"
    if claude_dir.is_symlink():
        raise ValueError("Invalid unified history directory.")
    if create:
        claude_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    elif not claude_dir.is_dir():
        return None
    hist_dir = claude_dir / HISTORY_DIRNAME
    if hist_dir.is_symlink():
        raise ValueError("Invalid unified history directory.")
    if create:
        hist_dir.mkdir(mode=0o700, exist_ok=True)
    elif not hist_dir.is_dir():
        return None
    resolved = hist_dir.resolve()
    expected = base / ".claude" / HISTORY_DIRNAME
    if resolved != expected:
        raise ValueError("Invalid unified history directory.")
    return resolved


def transcript_bytes(chat_root: Path, session_id: str) -> int:
    """Return byte size of a unified session transcript, or 0 if absent/invalid."""
    if not is_valid_session_id(session_id):
        return 0
    try:
        hist_dir = _validated_dir(chat_root, create=False)
    except (OSError, ValueError):
        return 0
    if hist_dir is None:
        return 0
    path = hist_dir / f"{session_id}.jsonl"
    try:
        if path.is_symlink() or not path.is_file() or path.resolve().parent != hist_dir:
            return 0
        return path.stat().st_size
    except OSError:
        return 0


def _bound_dict_json(data: dict[str, Any], max_chars: int) -> dict[str, Any]:
    if not isinstance(data, dict):
        return {}
    raw = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    if len(raw) <= max_chars:
        return data
    out: dict[str, Any] = {}
    budget = max(128, max_chars - 64)
    for k, v in list(data.items())[:24]:
        ks = str(k)[:128]
        if isinstance(v, str) and len(v) > 512:
            out[ks] = v[:512] + "...[truncated]"
        else:
            out[ks] = v
        if len(json.dumps(out, ensure_ascii=False, separators=(",", ":"))) > budget:
            out.pop(ks, None)
            break
    return out


def _bound_meta(meta: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(meta, dict):
        return {}
    cleaned: dict[str, Any] = {}
    for k, v in list(meta.items())[:8]:
        if isinstance(k, str) and isinstance(v, str) and len(v) <= _MAX_META_STR_CHARS:
            cleaned[k] = v
    return cleaned


def _serialize_thinking(parts: tuple[ThinkingPart, ...] | list[ThinkingPart], dialect: str, *, text_cap: int = _MAX_THINKING_TEXT_CHARS) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for t in list(parts)[-8:]:
        if not (t.signature or t.redacted_data or t.text):
            continue
        truncated = bool(t.truncated)
        txt = t.text
        if len(txt) > text_cap:
            txt = txt[:text_cap]
            truncated = True
        sig = t.signature
        if len(sig) > _MAX_SIGNATURE_CHARS:
            sig = ""
            truncated = True
        redacted = t.redacted_data
        if len(redacted) > _MAX_SIGNATURE_CHARS:
            redacted = ""
            truncated = True
        out.append({
            "text": txt,
            "signature": sig,
            "redacted_data": redacted,
            "dialect": t.dialect or dialect,
            **({"truncated": True} if truncated else {}),
        })
    return out


def _parse_thinking_list(raw_list: object, dialect: str) -> tuple[ThinkingPart, ...]:
    if not isinstance(raw_list, list):
        return ()
    return tuple(
        ThinkingPart(
            text=str(t.get("text") or ""),
            signature=str(t.get("signature") or ""),
            redacted_data=str(t.get("redacted_data") or ""),
            dialect=str(t.get("dialect") or dialect),
            truncated=bool(t.get("truncated")),
        )
        for t in raw_list
        if isinstance(t, dict)
    )


def _parse_tool_calls_list(raw_list: object) -> tuple[ToolCallPart, ...]:
    if not isinstance(raw_list, list):
        return ()
    return tuple(
        ToolCallPart(
            call_id=str(tc.get("call_id") or "").strip(),
            name=str(tc.get("name") or "").strip(),
            arguments=tc.get("arguments") if isinstance(tc.get("arguments"), dict) else {},
            provider_meta=tc.get("provider_meta") if isinstance(tc.get("provider_meta"), dict) else {},
        )
        for tc in raw_list
        if isinstance(tc, dict) and str(tc.get("call_id") or "").strip() and str(tc.get("name") or "").strip()
    )


def _parse_tool_results_list(raw_list: object) -> tuple[ToolResultPart, ...]:
    if not isinstance(raw_list, list):
        return ()
    return tuple(
        ToolResultPart(
            call_id=str(tr.get("call_id") or "").strip(),
            name=str(tr.get("name") or "").strip(),
            content=str(tr.get("content") or ""),
            is_error=bool(tr.get("is_error")),
        )
        for tr in raw_list
        if isinstance(tr, dict) and str(tr.get("call_id") or "").strip()
    )


def _pair_step_tools(
    tool_calls: tuple[ToolCallPart, ...],
    tool_results: tuple[ToolResultPart, ...],
) -> tuple[tuple[ToolCallPart, ...], tuple[ToolResultPart, ...]]:
    """Keep call_ids strictly aligned so replayed history never sends dangling tool calls/results."""
    if not tool_calls:
        return (), ()
    res_by_id = {tr.call_id: tr for tr in tool_results}
    paired_results: list[ToolResultPart] = []
    for tc in tool_calls:
        if tc.call_id in res_by_id:
            paired_results.append(res_by_id[tc.call_id])
        else:
            paired_results.append(ToolResultPart(
                call_id=tc.call_id,
                name=tc.name,
                content='{"error":"Tool result unavailable in history."}',
                is_error=True,
            ))
    return tool_calls, tuple(paired_results)


def load_session(chat_root: Path, session_id: str) -> tuple[list[CanonicalMessage], bool]:
    """Load prior messages and persistent ``external_taint`` flag for ``session_id``.

    Raises ``ValueError`` when the session ID is invalid, missing, symlinked, oversized, or corrupt
    so ``UnifiedWorkspaceHarness`` yields ``done(ok=False, staleSession=True)`` as its first event.
    """
    if not is_valid_session_id(session_id):
        raise ValueError("Invalid unified session id.")
    hist_dir = _validated_dir(chat_root, create=False)
    if hist_dir is None:
        raise ValueError("Unified session store does not exist.")
    path = hist_dir / f"{session_id}.jsonl"
    if path.is_symlink() or not path.is_file() or path.resolve().parent != hist_dir:
        raise ValueError("Unified session file is missing.")
    if path.stat().st_size > MAX_HISTORY_FILE_BYTES + 600_000:
        raise ValueError("Unified session exceeds size limit.")
    try:
        raw = path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("Unified session file contains invalid UTF-8.") from exc
    turns: list[list[CanonicalMessage]] = []
    current_turn: list[CanonicalMessage] = []
    external_taint = False
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        record = json.loads(line)
        if not isinstance(record, dict):
            raise ValueError("Corrupt unified history record.")
        if record.get("external_taint") is True:
            external_taint = True
        role = record.get("role")
        if role == "user":
            if current_turn:
                turns.append(current_turn)
                current_turn = []
            text = record.get("text")
            if isinstance(text, str) and text.strip():
                current_turn.append(CanonicalMessage(role="user", text=text, from_history=True))
        elif role == "agent":
            dialect = str(record.get("dialect") or "")
            sources = tuple(
                s for s in (record.get("sources") or [])
                if isinstance(s, dict) and isinstance(s.get("url"), str)
            )
            raw_steps = record.get("steps")
            if isinstance(raw_steps, list) and raw_steps:
                for st in raw_steps:
                    if not isinstance(st, dict):
                        continue
                    st_thinking = _parse_thinking_list(st.get("thinking"), dialect)
                    st_calls, st_results = _pair_step_tools(
                        _parse_tool_calls_list(st.get("tool_calls")),
                        _parse_tool_results_list(st.get("tool_results")),
                    )
                    st_text = compact_openui_for_history(str(st.get("text") or ""))
                    if st_text or st_calls or st_thinking:
                        current_turn.append(CanonicalMessage(
                            role="assistant",
                            text=st_text,
                            thinking=st_thinking,
                            tool_calls=st_calls,
                            dialect=dialect,
                            external_taint=bool(record.get("external_taint")),
                            sources=sources if not st_calls else (),
                            from_history=True,
                        ))
                    if st_results:
                        current_turn.append(CanonicalMessage(
                            role="tool",
                            tool_results=st_results,
                            dialect=dialect,
                            from_history=True,
                        ))
            else:
                thinking = _parse_thinking_list(record.get("thinking"), dialect)
                t_calls, t_results = _pair_step_tools(
                    _parse_tool_calls_list(record.get("tool_calls")),
                    _parse_tool_results_list(record.get("tool_results")),
                )
                agent_text = compact_openui_for_history(str(record.get("text") or ""))
                if t_calls and t_results:
                    current_turn.append(CanonicalMessage(
                        role="assistant",
                        text="",
                        thinking=thinking,
                        tool_calls=t_calls,
                        dialect=dialect,
                        external_taint=bool(record.get("external_taint")),
                        from_history=True,
                    ))
                    current_turn.append(CanonicalMessage(
                        role="tool",
                        tool_results=t_results,
                        dialect=dialect,
                        from_history=True,
                    ))
                    current_turn.append(CanonicalMessage(
                        role="assistant",
                        text=agent_text or "(no response)",
                        dialect=dialect,
                        external_taint=bool(record.get("external_taint")),
                        sources=sources,
                        from_history=True,
                    ))
                else:
                    current_turn.append(CanonicalMessage(
                        role="assistant",
                        text=agent_text or "(no response)",
                        thinking=thinking,
                        dialect=dialect,
                        external_taint=bool(record.get("external_taint")),
                        sources=sources,
                        from_history=True,
                    ))
            if current_turn:
                turns.append(current_turn)
                current_turn = []
    if current_turn:
        turns.append(current_turn)

    selected_turns = turns[-MAX_REPLAY_TURNS:]
    messages = [msg for turn in selected_turns for msg in turn]
    # Guarantee the replayed conversation begins on a user message (required by Bedrock/Anthropic/Gemini).
    while messages and messages[0].role != "user":
        messages.pop(0)
    if not messages:
        raise ValueError("Unified session has no messages.")
    return messages, external_taint


def _scan_lines_for_taint(lines: list[str]) -> bool:
    for ln in lines:
        try:
            obj = json.loads(ln)
            if isinstance(obj, dict) and obj.get("external_taint") is True:
                return True
        except ValueError:
            pass
    return False


def append_turn(
    chat_root: Path,
    session_id: str,
    *,
    user_text: str,
    agent_text: str,
    provider: str,
    dialect: str,
    model: str,
    thinking: list[ThinkingPart],
    tool_calls: list[ToolCallPart],
    tool_results: list[ToolResultPart],
    ops: list[dict[str, Any]],
    sources: list[dict[str, str]],
    external_taint: bool,
    usage: Optional[dict[str, int]] = None,
    steps: Optional[list[TurnStep]] = None,
    ui_steps: Optional[list[dict[str, Any]]] = None,
    secrets: tuple[str, ...] | list[str] = (),
) -> None:
    """Atomically append one user+agent exchange to ``unified-<32hex>.jsonl``."""
    if not is_valid_session_id(session_id):
        raise ValueError("Invalid unified session id.")
    hist_dir = _validated_dir(chat_root, create=True)
    assert hist_dir is not None
    path = hist_dir / f"{session_id}.jsonl"
    if path.is_symlink():
        raise ValueError("Refusing to write symlinked session history.")

    lock_path = hist_dir / f".{session_id}.lock"
    with lock_path.open("a+b") as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        try:
            existing_lines: list[str] = []
            prior_taint = False
            if path.is_file():
                try:
                    raw_existing = path.read_bytes().decode("utf-8", errors="replace")
                    existing_lines = [ln for ln in raw_existing.splitlines() if ln.strip()]
                    prior_taint = _scan_lines_for_taint(existing_lines)
                except OSError:
                    existing_lines = []

            effective_taint = bool(external_taint or prior_taint)
            now = int(time.time())
            user_record = {
                "v": 1,
                "role": "user",
                "text": user_text[:32_000],
                "ts": now,
            }

            from llm.http_client import runtime_env_secrets
            from llm.ui_payloads import project_tool_ui_data

            ui_secrets = tuple(
                dict.fromkeys(
                    (
                        *(s for s in secrets if isinstance(s, str) and s),
                        *runtime_env_secrets(),
                    )
                )
            )
            # Precompute bounded (<=12 KB) UI projections from full tool_results BEFORE raw
            # string slicing (`tr.content[:result_cap]`) so reloads never lose GenUI cards on
            # >12 KB tool outputs (e.g. get_meeting_summary, get_transcript_window, list_tasks).
            ui_data_by_call: dict[str, dict[str, Any]] = {}
            for tr in (
                *(tr for st in (steps or ())[-20:] for tr in st.tool_results[-12:]),
                *tool_results[-24:],
            ):
                if tr.call_id and tr.name and not tr.is_error and tr.call_id not in ui_data_by_call:
                    proj = project_tool_ui_data(tr.name, tr.content, ui_secrets)
                    if proj is not None:
                        ui_data_by_call[tr.call_id] = proj

            def _serialize_tool_result(tr: ToolResultPart, *, result_cap: int, keep_ui: bool) -> dict[str, Any]:
                rec: dict[str, Any] = {
                    "call_id": tr.call_id,
                    "name": tr.name,
                    "content": tr.content[:result_cap],
                    "is_error": tr.is_error,
                }
                if keep_ui and not tr.is_error and tr.call_id in ui_data_by_call:
                    rec["ui_data"] = ui_data_by_call[tr.call_id]
                return rec

            def _build_agent_record(
                *,
                result_cap: int = 12_000,
                thinking_cap: int = _MAX_THINKING_TEXT_CHARS,
                keep_steps: bool = True,
                keep_ui: bool = True,
            ) -> dict[str, Any]:
                serialized_steps: list[dict[str, Any]] = []
                if keep_steps and steps:
                    for st in steps[-20:]:
                        serialized_steps.append({
                            "text": st.text[:32_000],
                            "thinking": _serialize_thinking(st.thinking, dialect, text_cap=thinking_cap),
                            "tool_calls": [
                                {
                                    "call_id": tc.call_id,
                                    "name": tc.name,
                                    "arguments": _bound_dict_json(tc.arguments, _MAX_TOOL_ARG_CHARS),
                                    "provider_meta": _bound_meta(tc.provider_meta),
                                }
                                for tc in st.tool_calls[-12:]
                                if tc.call_id and tc.name
                            ],
                            "tool_results": [
                                _serialize_tool_result(tr, result_cap=result_cap, keep_ui=keep_ui)
                                for tr in st.tool_results[-12:]
                                if tr.call_id
                            ],
                        })
                serialized_ui_steps: list[dict[str, Any]] = []
                if keep_ui and ui_steps:
                    for raw_step in ui_steps[:24]:
                        if not isinstance(raw_step, dict):
                            continue
                        tname = str(raw_step.get("tool") or "").strip()
                        if not tname:
                            continue
                        rec: dict[str, Any] = {
                            "tool": tname[:120],
                            "ok": bool(raw_step.get("ok", True)),
                        }
                        cid = str(raw_step.get("callId") or "").strip()
                        if cid:
                            rec["callId"] = cid[:120]
                        if isinstance(raw_step.get("args"), dict):
                            rec["args"] = _bound_dict_json(raw_step["args"], _MAX_TOOL_ARG_CHARS)
                        if isinstance(raw_step.get("summary"), str) and raw_step["summary"].strip():
                            rec["summary"] = raw_step["summary"].strip()[:160]
                        if isinstance(raw_step.get("data"), dict):
                            rec["data"] = raw_step["data"]
                        serialized_ui_steps.append(rec)
                return {
                    "v": 1,
                    "role": "agent",
                    "provider": provider,
                    "dialect": dialect,
                    "model": model,
                    "text": agent_text[:64_000],
                    **({"steps": serialized_steps} if serialized_steps else {}),
                    **({"ui_steps": serialized_ui_steps} if serialized_ui_steps else {}),
                    "thinking": _serialize_thinking(thinking, dialect, text_cap=thinking_cap),
                    "tool_calls": [
                        {
                            "call_id": tc.call_id,
                            "name": tc.name,
                            "arguments": _bound_dict_json(tc.arguments, _MAX_TOOL_ARG_CHARS),
                            "provider_meta": _bound_meta(tc.provider_meta),
                        }
                        for tc in tool_calls[-24:]
                        if tc.call_id and tc.name
                    ],
                    "tool_results": [
                        _serialize_tool_result(tr, result_cap=result_cap, keep_ui=keep_ui)
                        for tr in tool_results[-24:]
                        if tr.call_id
                    ],
                    "ops": ops[-40:],
                    "sources": sources[:50],
                    "external_taint": effective_taint,
                    **({"usage": usage} if usage else {}),
                    "ts": now,
                }

            agent_record = _build_agent_record()
            user_line = json.dumps(user_record, ensure_ascii=False, separators=(",", ":"))
            agent_line = json.dumps(agent_record, ensure_ascii=False, separators=(",", ":"))

            # Trim ONLY from existing_lines (never drop the current turn's user_record/agent_record).
            kept_existing = list(existing_lines)
            payload = ("\n".join([*kept_existing, user_line, agent_line]) + "\n").encode("utf-8")
            while len(payload) > MAX_HISTORY_FILE_BYTES and kept_existing:
                drop_n = 2 if len(kept_existing) >= 2 else 1
                dropped = kept_existing[:drop_n]
                kept_existing = kept_existing[drop_n:]
                if not agent_record["external_taint"] and _scan_lines_for_taint(dropped):
                    agent_record["external_taint"] = True
                    agent_line = json.dumps(agent_record, ensure_ascii=False, separators=(",", ":"))
                payload = ("\n".join([*kept_existing, user_line, agent_line]) + "\n").encode("utf-8")

            # If the single current turn still exceeds MAX_HISTORY_FILE_BYTES, progressively shrink tool/thinking payloads.
            for result_cap, thinking_cap, keep_steps, keep_ui in (
                (2_000, 1_000, True, True),
                (2_000, 1_000, True, False),
                (512, 0, True, False),
                (256, 0, False, False),
            ):
                if len(payload) <= MAX_HISTORY_FILE_BYTES:
                    break
                agent_record = _build_agent_record(
                    result_cap=result_cap,
                    thinking_cap=thinking_cap,
                    keep_steps=keep_steps,
                    keep_ui=keep_ui,
                )
                agent_line = json.dumps(agent_record, ensure_ascii=False, separators=(",", ":"))
                payload = ("\n".join([*kept_existing, user_line, agent_line]) + "\n").encode("utf-8")

            fd, tmp_name = tempfile.mkstemp(prefix=".unified-", dir=str(hist_dir))
            try:
                os.fchmod(fd, 0o600)
                with os.fdopen(fd, "wb") as fh:
                    fh.write(payload)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp_name, path)
            finally:
                try:
                    os.unlink(tmp_name)
                except FileNotFoundError:
                    pass
        finally:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
