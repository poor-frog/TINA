"""Bounded, redacted UI payload projections for GenUI tool cards (CopilotKit Phase 1).

Converts raw JSON results from an explicit allowlist of built-in TINA tools into compact,
schema-validated dictionaries (``<= 12 KB`` serialized UTF-8, ``allow_nan=False``, secret-redacted)
attached as the optional ``data`` field on ``tool-result`` ``UnitEvent``s and re-projected from
session JSONL by ``workspace_reader.py`` on page reload.

Zero product imports so ``llm/`` remains liftable as a standalone brick.
"""
from __future__ import annotations

import json
import math
import re
from typing import Any, Iterable, Optional

from llm.http_client import redact_secrets
from llm.utility_tools import (
    _UI_MAX_SEEK_MS as _UI_NAV_MAX_SEEK_MS,
    _UI_NAV_VIEW_LABELS,
    _UI_NAV_VIEWS,
    _validate_nav_entity_path,
    _validate_nav_slug,
)

UI_PAYLOAD_VERSION = 1
MAX_UI_PAYLOAD_BYTES = 12 * 1024
_MAX_RAW_JSON_BYTES = 256 * 1024
_MAX_SAFE_INT = (1 << 53) - 1
_MAX_ACTION_ID_LEN = 160

# Strictly strip ONLY the built-in tina-workspace MCP server prefix so untrusted external MCP
# servers (e.g. mcp__evil__list_tasks or mcp__tina-reach__*) cannot spoof trusted GenUI cards.
_MCP_WS_PREFIX_RE = re.compile(r"\Amcp__tina[_-]workspace__")
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0085\u2028\u2029]+")
_SAFE_TASK_PATH_RE = re.compile(r"\Akg/entities/task/(?!(?i:index|log)\.md\Z)(?!\.)[^/\\]+\.md\Z")

_TOOL_TO_KIND: dict[str, str] = {
    "list_tasks": "task_list",
    "get_transcript_window": "transcript_window",
    "search_transcript": "transcript_hits",
    "get_meeting_summary": "meeting_action_items",
    "sync_meeting_tasks": "meeting_sync_result",
    "open_ui": "ui_navigation",
}

_ALLOWED_TOOLS = frozenset(_TOOL_TO_KIND)

_MAX_TASKS = 25
_MAX_SEGMENTS = 20
_MAX_HITS = 15
_MAX_ACTION_ITEMS = 12
_MAX_CREATED = 12


def normalize_ui_tool_name(raw: Any) -> str:
    """Strip ONLY the built-in ``mcp__tina[-_]workspace__`` prefix and return canonical tool name."""
    name = str(raw or "").strip()
    if not name:
        return ""
    return _MCP_WS_PREFIX_RE.sub("", name).strip()


def _clean_str(raw: Any, secrets: tuple[str, ...], *, max_len: int) -> str:
    if not isinstance(raw, str):
        return ""
    working = redact_secrets(raw, secrets) if secrets else raw
    text = _CONTROL_RE.sub(" ", working).replace("\r", " ").replace("\n", " ")
    text = " ".join(text.split()).strip()
    if not text:
        return ""
    if secrets:
        text = redact_secrets(text, secrets)
    return text[:max_len]


def _clean_bounded_int(raw: Any, *, min_value: int) -> Optional[int]:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw if min_value <= raw <= _MAX_SAFE_INT else None
    if isinstance(raw, float):
        if not math.isfinite(raw):
            return None
        if raw < min_value - 0.5 or raw > _MAX_SAFE_INT:
            return None
        val = int(round(raw))
        return val if min_value <= val <= _MAX_SAFE_INT else None
    if isinstance(raw, str):
        s = raw.strip()
        if not s or len(s) > 20 or not s.isascii() or not s.isdigit():
            return None
        val = int(s)
        return val if min_value <= val <= _MAX_SAFE_INT else None
    return None


def _clean_pos_int(raw: Any) -> Optional[int]:
    return _clean_bounded_int(raw, min_value=1)


def _clean_nonneg_int(raw: Any) -> Optional[int]:
    return _clean_bounded_int(raw, min_value=0)


def _extract_json_dict(raw_content: object) -> Optional[dict[str, Any]]:
    """Parse a bounded JSON string, dict, or MCP content block list into a plain dict."""
    if isinstance(raw_content, dict):
        return raw_content
    text: Optional[str] = None
    if isinstance(raw_content, str):
        if len(raw_content) > _MAX_RAW_JSON_BYTES:
            return None
        text = raw_content.strip()
    elif isinstance(raw_content, list):
        parts: list[str] = []
        total_len = 0
        for block in raw_content:
            piece: Optional[str] = None
            if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                piece = block["text"]
            elif isinstance(block, str):
                piece = block
            if piece is None:
                continue
            total_len += len(piece) + 1
            if total_len > _MAX_RAW_JSON_BYTES:
                return None
            parts.append(piece)
        text = "\n".join(parts).strip() if parts else None
    if not text or not text.startswith("{"):
        return None
    if len(text.encode("utf-8")) > _MAX_RAW_JSON_BYTES:
        return None
    try:
        parsed = json.loads(text)
    except (ValueError, TypeError, RecursionError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _serialized_size(payload: dict[str, Any]) -> int:
    # Measure using default separators to match worker/engine.py & api.py _sse() framing.
    return len(json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8"))


def _fit_list_payload(payload: dict[str, Any], *list_keys: str) -> Optional[dict[str, Any]]:
    """Shrink ``payload[key]`` across ``list_keys`` until serialized JSON fits in ``MAX_UI_PAYLOAD_BYTES``.

    Returns ``None`` if an originally non-empty primary list shrinks all the way to empty.
    """
    try:
        if _serialized_size(payload) <= MAX_UI_PAYLOAD_BYTES:
            return payload
    except (ValueError, TypeError):
        return None
    primary = list_keys[-1] if list_keys else ""
    primary_had_items = isinstance(payload.get(primary), list) and len(payload[primary]) > 0
    candidate = {**payload}
    for key in list_keys:
        items = candidate.get(key)
        if not isinstance(items, list):
            continue
        trimmed = list(items)
        while trimmed:
            trimmed.pop()
            candidate = {**candidate, key: trimmed, "truncated": True}
            try:
                if _serialized_size(candidate) <= MAX_UI_PAYLOAD_BYTES:
                    if primary_had_items and key == primary and len(trimmed) == 0:
                        return None
                    return candidate
            except (ValueError, TypeError):
                return None
    return None


def _project_task_list(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    raw_tasks = parsed.get("tasks")
    if not isinstance(raw_tasks, list):
        return None
    items: list[dict[str, Any]] = []
    for row in raw_tasks[:_MAX_TASKS]:
        if not isinstance(row, dict):
            continue
        path = _clean_str(row.get("path"), secrets, max_len=240)
        if not _SAFE_TASK_PATH_RE.match(path):
            continue
        title = _clean_str(row.get("title"), secrets, max_len=200)
        if not title:
            continue
        task_id = _clean_str(row.get("id"), secrets, max_len=160) or path
        workspace = _clean_str(row.get("workspace"), secrets, max_len=120) or "personal"
        status = _clean_str(row.get("status"), secrets, max_len=32).lower() or "open"
        done = row.get("done") is True or status in ("done", "completed", "accepted")
        entry: dict[str, Any] = {
            "id": task_id,
            "path": path,
            "workspace": workspace,
            "title": title,
            "status": "done" if done else status,
            "done": done,
        }
        priority = _clean_str(row.get("priority"), secrets, max_len=24).lower()
        if priority:
            entry["priority"] = priority
        assignee = _clean_str(row.get("assignee"), secrets, max_len=80)
        if assignee:
            entry["assignee"] = assignee
        due = _clean_str(row.get("due"), secrets, max_len=40)
        if due:
            entry["due"] = due
        if row.get("overdue") is True and not done:
            entry["overdue"] = True
        mid = _clean_pos_int(row.get("meeting_id"))
        if mid is not None:
            entry["meeting_id"] = mid
        items.append(entry)

    total = _clean_nonneg_int(parsed.get("total_matched"))
    if total is None:
        total = len(raw_tasks)
    workspace = _clean_str(parsed.get("workspace"), secrets, max_len=120) or "*"
    truncated = bool(parsed.get("truncated")) or len(raw_tasks) > _MAX_TASKS
    payload: dict[str, Any] = {
        "kind": "task_list",
        "version": UI_PAYLOAD_VERSION,
        "workspace": workspace,
        "total": total,
        "truncated": truncated,
        "items": items,
    }
    return _fit_list_payload(payload, "items")


def _project_transcript_window(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    mid = _clean_pos_int(parsed.get("meeting_id"))
    raw_segs = parsed.get("segments")
    if mid is None or not isinstance(raw_segs, list):
        return None
    segments: list[dict[str, Any]] = []
    for seg in raw_segs[:_MAX_SEGMENTS]:
        if not isinstance(seg, dict):
            continue
        text = _clean_str(seg.get("text"), secrets, max_len=360)
        if not text:
            continue
        start_ms = _clean_nonneg_int(seg.get("start_ms"))
        if start_ms is None:
            start_ms = 0
        end_ms = _clean_nonneg_int(seg.get("end_ms"))
        if end_ms is None or end_ms < start_ms:
            end_ms = start_ms
        rec: dict[str, Any] = {
            "start_ms": start_ms,
            "end_ms": end_ms,
            "text": text,
        }
        seg_id = _clean_str(seg.get("segment_id"), secrets, max_len=120)
        if seg_id:
            rec["segment_id"] = seg_id
        speaker = _clean_str(seg.get("speaker"), secrets, max_len=100)
        if speaker:
            rec["speaker"] = speaker
        segments.append(rec)
    if not segments:
        return None
    title = _clean_str(parsed.get("title"), secrets, max_len=200) or f"Meeting #{mid}"
    total = _clean_nonneg_int(parsed.get("total_segments")) or len(segments)
    truncated = bool(parsed.get("has_more")) or bool(parsed.get("truncated")) or len(raw_segs) > _MAX_SEGMENTS
    payload: dict[str, Any] = {
        "kind": "transcript_window",
        "version": UI_PAYLOAD_VERSION,
        "meeting_id": mid,
        "title": title,
        "total": total,
        "truncated": truncated,
        "segments": segments,
    }
    return _fit_list_payload(payload, "segments")


def _project_transcript_hits(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    raw_hits = parsed.get("hits")
    if not isinstance(raw_hits, list):
        return None
    hits: list[dict[str, Any]] = []
    for h in raw_hits[:_MAX_HITS]:
        if not isinstance(h, dict):
            continue
        mid = _clean_pos_int(h.get("meeting_id"))
        text = _clean_str(h.get("text"), secrets, max_len=360)
        if mid is None or not text:
            continue
        start_ms = _clean_nonneg_int(h.get("start_ms"))
        if start_ms is None:
            start_ms = 0
        rec: dict[str, Any] = {
            "meeting_id": mid,
            "meeting_title": _clean_str(h.get("meeting_title"), secrets, max_len=200) or f"Meeting #{mid}",
            "start_ms": start_ms,
            "text": text,
        }
        seg_id = _clean_str(h.get("segment_id"), secrets, max_len=120)
        if seg_id:
            rec["segment_id"] = seg_id
        speaker = _clean_str(h.get("speaker"), secrets, max_len=100)
        if speaker:
            rec["speaker"] = speaker
        hits.append(rec)
    if not hits:
        return None
    query = _clean_str(parsed.get("query"), secrets, max_len=200)
    total = _clean_nonneg_int(parsed.get("total_hits")) or len(hits)
    truncated = bool(parsed.get("truncated")) or len(raw_hits) > _MAX_HITS
    payload: dict[str, Any] = {
        "kind": "transcript_hits",
        "version": UI_PAYLOAD_VERSION,
        "query": query,
        "total": total,
        "truncated": truncated,
        "hits": hits,
    }
    return _fit_list_payload(payload, "hits")


def _project_meeting_action_items(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    mid = _clean_pos_int(parsed.get("meeting_id"))
    raw_actions = parsed.get("action_items")
    if mid is None or not isinstance(raw_actions, list) or not raw_actions:
        return None
    items: list[dict[str, Any]] = []
    for idx, row in enumerate(raw_actions[:30]):
        if len(items) >= _MAX_ACTION_ITEMS:
            break
        if not isinstance(row, dict):
            continue
        title = _clean_str(row.get("text") or row.get("title"), secrets, max_len=200)
        if not title:
            continue
        seg_id = _clean_str(row.get("segment_id"), secrets, max_len=120)
        action_id = _clean_str(row.get("source_action_id") or row.get("id"), secrets, max_len=_MAX_ACTION_ID_LEN) or (
            f"recap-act-{seg_id}-{idx}" if seg_id else f"recap-act-{idx}"
        )
        rec: dict[str, Any] = {
            "id": action_id,
            "title": title,
            "state": "new",
        }
        owner = _clean_str(row.get("owner") or row.get("assignee"), secrets, max_len=80)
        if owner:
            rec["owner"] = owner
        due = _clean_str(row.get("due"), secrets, max_len=40)
        if due:
            rec["due"] = due
        if seg_id:
            rec["segment_id"] = seg_id
        start_ms = _clean_nonneg_int(row.get("start_ms"))
        if start_ms is not None:
            rec["start_ms"] = start_ms
        items.append(rec)
    if not items:
        return None
    title = _clean_str(parsed.get("title"), secrets, max_len=200) or f"Meeting #{mid}"
    ws_id = _clean_str(parsed.get("workspace_id"), secrets, max_len=120) or None
    shared = bool(parsed.get("shared"))
    truncated = bool(parsed.get("truncated")) or len(raw_actions) > len(items)
    payload: dict[str, Any] = {
        "kind": "meeting_action_items",
        "version": UI_PAYLOAD_VERSION,
        "meeting_id": mid,
        "title": title,
        "shared": shared,
        "truncated": truncated,
        "items": items,
    }
    if ws_id:
        payload["workspace_id"] = ws_id
    return _fit_list_payload(payload, "items")


def _project_meeting_sync_result(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    mid = _clean_pos_int(parsed.get("meeting_id"))
    if mid is None:
        return None
    created_count = _clean_nonneg_int(parsed.get("created_count"))
    if created_count is None:
        return None
    title = _clean_str(parsed.get("meeting_title") or parsed.get("title"), secrets, max_len=200) or f"Meeting #{mid}"
    workspace = _clean_str(parsed.get("workspace"), secrets, max_len=120) or "personal"
    dry_run = bool(parsed.get("dry_run"))
    skipped = _clean_nonneg_int(parsed.get("skipped")) or 0
    truncated = bool(parsed.get("truncated"))

    created: list[dict[str, Any]] = []
    raw_created = parsed.get("created")
    if not dry_run and isinstance(raw_created, list):
        if len(raw_created) > _MAX_CREATED:
            truncated = True
        for entry in raw_created[:_MAX_CREATED]:
            if isinstance(entry, str):
                path = _clean_str(entry, secrets, max_len=240)
                if _SAFE_TASK_PATH_RE.match(path):
                    created.append({"path": path})
            elif isinstance(entry, dict):
                path = _clean_str(entry.get("path"), secrets, max_len=240)
                if _SAFE_TASK_PATH_RE.match(path):
                    rec: dict[str, Any] = {"path": path}
                    t = _clean_str(entry.get("title"), secrets, max_len=200)
                    if t:
                        rec["title"] = t
                    cid = _clean_str(entry.get("id"), secrets, max_len=160)
                    if cid:
                        rec["id"] = cid
                    created.append(rec)

    payload: dict[str, Any] = {
        "kind": "meeting_sync_result",
        "version": UI_PAYLOAD_VERSION,
        "meeting_id": mid,
        "title": title,
        "workspace": workspace,
        "dry_run": dry_run,
        "created_count": created_count,
        "skipped": skipped,
        "truncated": truncated,
        "created": created,
    }
    raw_candidates = parsed.get("candidates")
    if isinstance(raw_candidates, list):
        if len(raw_candidates) > _MAX_ACTION_ITEMS:
            payload["truncated"] = True
        candidates: list[dict[str, Any]] = []
        for row in raw_candidates[:_MAX_ACTION_ITEMS]:
            if not isinstance(row, dict):
                continue
            cid = _clean_str(row.get("id"), secrets, max_len=_MAX_ACTION_ID_LEN)
            ctitle = _clean_str(row.get("title"), secrets, max_len=200)
            state = _clean_str(row.get("state"), secrets, max_len=16).lower()
            if not cid or not ctitle or state not in ("new", "exists", "dismissed"):
                continue
            rec = {"id": cid, "title": ctitle, "state": state}
            owner = _clean_str(row.get("owner"), secrets, max_len=80)
            if owner:
                rec["owner"] = owner
            due = _clean_str(row.get("due"), secrets, max_len=40)
            if due:
                rec["due"] = due
            seg_id = _clean_str(row.get("segment_id"), secrets, max_len=120)
            if seg_id:
                rec["segment_id"] = seg_id
            start_ms = _clean_nonneg_int(row.get("start_ms"))
            if start_ms is not None:
                rec["start_ms"] = start_ms
            candidates.append(rec)
        payload["candidates"] = candidates
        return _fit_list_payload(payload, "created", "candidates")
    return _fit_list_payload(payload, "created")


def _project_ui_navigation(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    target = _clean_str(parsed.get("target"), secrets, max_len=16).lower()
    if target not in ("meeting", "entity", "view"):
        return None
    label = _clean_str(parsed.get("label"), secrets, max_len=80)
    reason = _clean_str(parsed.get("reason"), secrets, max_len=160)
    payload: dict[str, Any] = {
        "kind": "ui_navigation",
        "version": UI_PAYLOAD_VERSION,
        "target": target,
    }
    if target == "meeting":
        mid = _clean_pos_int(parsed.get("meeting_id"))
        if mid is None:
            return None
        payload["meeting_id"] = mid
        seg_id = _clean_str(parsed.get("segment_id"), secrets, max_len=120)
        if seg_id:
            payload["segment_id"] = seg_id
        seek_ms = _clean_nonneg_int(parsed.get("seek_ms"))
        if seek_ms is not None and seek_ms <= _UI_NAV_MAX_SEEK_MS:
            payload["seek_ms"] = seek_ms
        payload["label"] = label or f"Open Meeting #{mid}"
    elif target == "entity":
        raw_path = parsed.get("path")
        if not isinstance(raw_path, str):
            return None
        redacted_path = redact_secrets(raw_path, secrets) if secrets else raw_path
        try:
            path = _validate_nav_entity_path(redacted_path)
        except ValueError:
            return None
        payload["path"] = path
        raw_slug = parsed.get("slug")
        if raw_slug is not None:
            if not isinstance(raw_slug, str):
                return None
            redacted_slug = redact_secrets(raw_slug, secrets) if secrets else raw_slug
            try:
                slug = _validate_nav_slug(redacted_slug)
            except ValueError:
                return None
            if slug:
                payload["slug"] = slug
        stem = path.rsplit("/", 1)[-1][:-3].replace("-", " ").strip()
        payload["label"] = label or f"Open {stem[:60] or path}"
    else:
        view = _clean_str(parsed.get("view"), secrets, max_len=24).lower()
        if view not in _UI_NAV_VIEWS:
            return None
        payload["view"] = view
        payload["label"] = label or f"Open {_UI_NAV_VIEW_LABELS.get(view, view.capitalize())}"
    if reason:
        payload["reason"] = reason
    try:
        return payload if _serialized_size(payload) <= MAX_UI_PAYLOAD_BYTES else None
    except (ValueError, TypeError):
        return None


def project_tool_ui_data(
    tool_name: Any,
    raw_content: object,
    secrets: Iterable[str] = (),
) -> Optional[dict[str, Any]]:
    """Project an allowlisted tool result into a bounded, redacted UI payload dict."""
    norm = normalize_ui_tool_name(tool_name)
    if norm not in _ALLOWED_TOOLS:
        return None
    parsed = _extract_json_dict(raw_content)
    if parsed is None:
        return None
    secret_tuple = tuple(dict.fromkeys(s for s in secrets if isinstance(s, str) and s))
    if norm == "list_tasks":
        return _project_task_list(parsed, secret_tuple)
    if norm == "get_transcript_window":
        return _project_transcript_window(parsed, secret_tuple)
    if norm == "search_transcript":
        return _project_transcript_hits(parsed, secret_tuple)
    if norm == "get_meeting_summary":
        return _project_meeting_action_items(parsed, secret_tuple)
    if norm == "sync_meeting_tasks":
        return _project_meeting_sync_result(parsed, secret_tuple)
    if norm == "open_ui":
        return _project_ui_navigation(parsed, secret_tuple)
    return None


def _redact_stored_value(value: Any, secrets: tuple[str, ...], depth: int) -> Any:
    if depth > 6:
        raise ValueError("nested too deeply")
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int):
        if -_MAX_SAFE_INT <= value <= _MAX_SAFE_INT:
            return value
        raise ValueError("int out of range")
    if isinstance(value, float):
        if math.isfinite(value) and -_MAX_SAFE_INT <= value <= _MAX_SAFE_INT:
            return value
        raise ValueError("float out of range")
    if isinstance(value, str):
        return _clean_str(value, secrets, max_len=400)
    if isinstance(value, list):
        return [_redact_stored_value(item, secrets, depth + 1) for item in value[:30]]
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in list(value.items())[:24]:
            if not isinstance(k, str) or len(k) > 48:
                continue
            out[k] = _redact_stored_value(v, secrets, depth + 1)
        return out
    raise ValueError("unsupported type")


def sanitize_stored_ui_data(
    tool_name: Any,
    stored: object,
    secrets: Iterable[str] = (),
) -> Optional[dict[str, Any]]:
    """Validate and re-redact a previously projected ``ui_data`` dict read back from session JSONL."""
    norm = normalize_ui_tool_name(tool_name)
    expected_kind = _TOOL_TO_KIND.get(norm)
    if not expected_kind or not isinstance(stored, dict):
        return None
    if stored.get("version") != UI_PAYLOAD_VERSION or stored.get("kind") != expected_kind:
        return None
    secret_tuple = tuple(dict.fromkeys(s for s in secrets if isinstance(s, str) and s))
    try:
        if norm == "open_ui":
            return _project_ui_navigation(stored, secret_tuple)
        cleaned = _redact_stored_value(stored, secret_tuple, 0)
        if not isinstance(cleaned, dict) or _serialized_size(cleaned) > MAX_UI_PAYLOAD_BYTES:
            return None
        return cleaned
    except (ValueError, TypeError, RecursionError):
        return None
