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
_SAFE_TASK_PATH_RE = re.compile(r"\Akg/entities/task/(?!(?i:index|log)\.md\Z)(?!\.)[^\x00-\x1f\x7f/\\]+\.md\Z")
_DONE_TASK_STATUSES = frozenset({"done", "completed", "accepted"})


def _is_safe_task_path(raw: str) -> bool:
    if not raw or not _SAFE_TASK_PATH_RE.fullmatch(raw):
        return False
    try:
        _validate_nav_entity_path(raw)
    except ValueError:
        return False
    return True

_TOOL_TO_KIND: dict[str, str] = {
    "list_tasks": "task_list",
    "create_task": "task_mutation",
    "update_task": "task_mutation",
    "list_meetings": "meeting_list",
    "list_upcoming_schedule": "meeting_list",
    "list_routines": "routine_list",
    "create_routine": "routine_mutation",
    "update_routine": "routine_mutation",
    "delete_routine": "routine_mutation",
    "get_transcript_window": "transcript_window",
    "search_transcript": "transcript_hits",
    "get_meeting_summary": "meeting_action_items",
    "sync_meeting_tasks": "meeting_sync_result",
    "list_entities": "entity_list",
    "get_backlinks": "backlink_list",
    "open_ui": "ui_navigation",
    "render_kpi": "viz_kpi",
    "render_table": "viz_table",
    "render_chart": "viz_chart",
    "ask_user": "hitl_question",
}

_ALLOWED_TOOLS = frozenset(_TOOL_TO_KIND)

_MAX_TASKS = 25
_MAX_MEETINGS = 12
_MAX_ROUTINES = 20
_MAX_ENTITIES = 20
_MAX_BACKLINKS = 15
_MAX_SEGMENTS = 20
_MAX_HITS = 15
_MAX_ACTION_ITEMS = 12
_MAX_CREATED = 12
_TASK_MUTATION_FIELDS = frozenset({"title", "status", "assignee", "due", "priority", "notes"})
_VIZ_MAX_ABS = 1e12
_VIZ_KPI_TRENDS = frozenset({"up", "down", "flat"})
_VIZ_KPI_TONES = frozenset({"positive", "negative", "neutral", "warn"})
_VIZ_TABLE_ALIGNS = frozenset({"left", "right", "center"})
_VIZ_TABLE_KINDS = frozenset({"text", "number", "badge"})
_VIZ_CELL_TONES = frozenset({"default", "accent", "info", "warn", "danger", "muted"})
_VIZ_CHART_TYPES = frozenset({"bar", "horizontal_bar", "stacked_bar", "line", "donut", "progress_ring"})
_VIZ_CHART_TONES = frozenset({"mint", "sky", "indigo", "amber", "rose", "violet"})
_VIZ_UNIT_POSITIONS = frozenset({"prefix", "suffix"})
_VIZ_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$")
_HITL_MODES = frozenset({"single", "multi"})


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
    except (ValueError, TypeError, RecursionError, OverflowError):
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
    raw_tasks = parsed.get("tasks") if isinstance(parsed.get("tasks"), list) else parsed.get("items")
    if not isinstance(raw_tasks, list):
        return None
    items: list[dict[str, Any]] = []
    for row in raw_tasks[:_MAX_TASKS]:
        if not isinstance(row, dict):
            continue
        raw_path = row.get("path")
        if not isinstance(raw_path, str):
            continue
        path = redact_secrets(raw_path, secrets) if secrets else raw_path
        if not _is_safe_task_path(path):
            continue
        title = _clean_str(row.get("title"), secrets, max_len=200)
        if not title:
            continue
        task_id = _clean_str(row.get("id"), secrets, max_len=160) or path
        workspace = _clean_workspace_slug(row.get("workspace") or "personal", secrets)
        if not workspace:
            continue
        status = _clean_str(row.get("status"), secrets, max_len=32).lower() or "open"
        done = row.get("done") is True or status in _DONE_TASK_STATUSES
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
        total = _clean_nonneg_int(parsed.get("total"))
    if total is None:
        total = len(raw_tasks)
    workspace = _clean_workspace_slug(parsed.get("workspace") or "*", secrets, allow_wildcard=True) or "*"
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


def _clean_workspace_slug(raw: Any, secrets: tuple[str, ...], *, allow_wildcard: bool = False) -> Optional[str]:
    if not isinstance(raw, str):
        return None
    val = redact_secrets(raw, secrets).strip() if secrets else raw.strip()
    if not val:
        return "personal"
    if allow_wildcard and val == "*":
        return "*"
    if val.lower() == "personal":
        return "personal"
    try:
        return _validate_nav_slug(val) or "personal"
    except ValueError:
        return None


_SCHEDULE_BUCKETS = frozenset({"live", "today", "upcoming", "ended_today"})


def _project_meeting_list(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    raw_items = (
        parsed.get("meetings")
        if isinstance(parsed.get("meetings"), list)
        else parsed.get("events")
        if isinstance(parsed.get("events"), list)
        else parsed.get("items")
    )
    if not isinstance(raw_items, list):
        return None
    items: list[dict[str, Any]] = []
    for row in raw_items[:_MAX_MEETINGS]:
        if not isinstance(row, dict):
            continue
        mid = _clean_pos_int(row.get("meeting_id"))
        if mid is None:
            continue
        title = _clean_str(row.get("title"), secrets, max_len=140) or f"Meeting #{mid}"
        status = _clean_str(row.get("status"), secrets, max_len=32).lower() or "unknown"
        platform = _clean_str(row.get("platform"), secrets, max_len=32).lower() or "unknown"
        rec: dict[str, Any] = {
            "meeting_id": mid,
            "title": title,
            "status": status,
            "platform": platform,
            "shared": bool(row.get("shared")),
            "has_summary": bool(row.get("has_summary")),
            "action_item_count": _clean_nonneg_int(row.get("action_item_count")) or 0,
            "decision_count": _clean_nonneg_int(row.get("decision_count")) or 0,
        }
        sched = _clean_str(row.get("scheduled_at"), secrets, max_len=40)
        start = _clean_str(row.get("start_time"), secrets, max_len=40)
        if sched:
            rec["scheduled_at"] = sched
        if start:
            rec["start_time"] = start
        bucket = _clean_str(row.get("bucket"), secrets, max_len=24).lower()
        if bucket in _SCHEDULE_BUCKETS:
            rec["bucket"] = bucket
        local_date = _clean_str(row.get("local_date"), secrets, max_len=16)
        if local_date:
            rec["local_date"] = local_date
        local_time = _clean_str(row.get("local_time"), secrets, max_len=12)
        if local_time:
            rec["local_time"] = local_time
        if isinstance(row.get("auto_join"), bool):
            rec["auto_join"] = row["auto_join"]
        raw_ws = row.get("workspace_id")
        if isinstance(raw_ws, str) and raw_ws.strip():
            ws_slug = _clean_workspace_slug(raw_ws, secrets)
            if ws_slug and ws_slug != "personal":
                rec["workspace_id"] = ws_slug
        preview = _clean_str(row.get("summary_preview"), secrets, max_len=180)
        if preview:
            rec["summary_preview"] = preview
        items.append(rec)
    total = _clean_nonneg_int(parsed.get("total_matched"))
    if total is None:
        total = _clean_nonneg_int(parsed.get("total"))
    if total is None:
        total = len(raw_items)
    payload: dict[str, Any] = {
        "kind": "meeting_list",
        "version": UI_PAYLOAD_VERSION,
        "total": max(total, len(items)),
        "truncated": bool(parsed.get("truncated")) or len(raw_items) > len(items),
        "items": items,
    }
    days_ahead = _clean_pos_int(parsed.get("days_ahead"))
    if days_ahead is not None and days_ahead <= 30:
        payload["days_ahead"] = days_ahead
        tz_label = _clean_str(parsed.get("timezone"), secrets, max_len=64)
        if tz_label:
            payload["timezone"] = tz_label
        for ck in ("live_count", "today_count", "upcoming_count", "ended_today_count"):
            cv = _clean_nonneg_int(parsed.get(ck))
            if cv is not None:
                payload[ck] = cv
    return _fit_list_payload(payload, "items")


def _project_routine_list(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    raw_items = parsed.get("routines") if isinstance(parsed.get("routines"), list) else parsed.get("items")
    if not isinstance(raw_items, list):
        return None
    items: list[dict[str, Any]] = []
    for row in raw_items[:_MAX_ROUTINES]:
        if not isinstance(row, dict):
            continue
        rid = _clean_str(row.get("id"), secrets, max_len=80)
        name = _clean_str(row.get("name") or row.get("routine_name"), secrets, max_len=140)
        if not rid or not name:
            continue
        cron = _clean_str(row.get("cron"), secrets, max_len=80)
        tz = _clean_str(row.get("timezone") or "UTC", secrets, max_len=64) or "UTC"
        enabled = bool(row.get("enabled", True))
        editable = bool(row.get("editable", True))
        rec: dict[str, Any] = {
            "id": rid,
            "name": name,
            "cron": cron,
            "timezone": tz,
            "enabled": enabled,
            "editable": editable,
        }
        rname = _clean_str(row.get("routine_name"), secrets, max_len=120)
        if rname:
            rec["routine_name"] = rname
        prompt = _clean_str(row.get("prompt") or row.get("plan_summary"), secrets, max_len=240)
        if prompt:
            rec["prompt"] = prompt
        status = _clean_str(row.get("status"), secrets, max_len=32).lower()
        if status:
            rec["status"] = status
        ws = _clean_str(row.get("workspace") or row.get("workspace_label"), secrets, max_len=80)
        if ws:
            rec["workspace"] = ws
        next_run = _clean_nonneg_int(row.get("next_run"))
        if next_run is not None:
            rec["next_run"] = next_run
        items.append(rec)
    total = _clean_nonneg_int(parsed.get("total"))
    if total is None:
        total = len(raw_items)
    payload: dict[str, Any] = {
        "kind": "routine_list",
        "version": UI_PAYLOAD_VERSION,
        "total": max(total, len(items)),
        "truncated": bool(parsed.get("truncated")) or len(raw_items) > len(items),
        "items": items,
    }
    return _fit_list_payload(payload, "items")


def _project_routine_mutation(
    parsed: dict[str, Any],
    secrets: tuple[str, ...],
    *,
    default_action: str,
) -> Optional[dict[str, Any]]:
    rid = _clean_str(parsed.get("id") or parsed.get("routine_id"), secrets, max_len=80)
    if not rid:
        return None
    raw_action = _clean_str(parsed.get("action"), secrets, max_len=16).lower()
    action = raw_action if raw_action in ("created", "updated", "deleted") else default_action
    name = _clean_str(parsed.get("name"), secrets, max_len=140) or rid
    payload: dict[str, Any] = {
        "kind": "routine_mutation",
        "version": UI_PAYLOAD_VERSION,
        "action": action,
        "id": rid,
        "name": name,
        "enabled": bool(parsed.get("enabled", action != "deleted")),
    }
    cron = _clean_str(parsed.get("cron"), secrets, max_len=80)
    if cron:
        payload["cron"] = cron
    tz = _clean_str(parsed.get("timezone"), secrets, max_len=64)
    if tz:
        payload["timezone"] = tz
    prompt = _clean_str(parsed.get("prompt"), secrets, max_len=240)
    if prompt:
        payload["prompt"] = prompt
    raw_changed = parsed.get("changed_fields")
    if isinstance(raw_changed, list):
        allowed = {"name", "cron", "timezone", "prompt", "enabled"}
        changed = [
            f
            for f in (_clean_str(x, secrets, max_len=24).lower() for x in raw_changed[:6])
            if f in allowed
        ]
        if changed:
            payload["changed_fields"] = list(dict.fromkeys(changed))
    try:
        return payload if _serialized_size(payload) <= MAX_UI_PAYLOAD_BYTES else None
    except (ValueError, TypeError):
        return None


def _project_task_mutation(
    parsed: dict[str, Any],
    secrets: tuple[str, ...],
    *,
    default_action: str = "",
) -> Optional[dict[str, Any]]:
    raw_action = _clean_str(parsed.get("action"), secrets, max_len=16).lower()
    if default_action == "created":
        if isinstance(parsed.get("created"), str) and parsed["created"]:
            action = "created"
            raw_path = parsed["created"]
        elif raw_action == "created" and isinstance(parsed.get("path"), str):
            action = "created"
            raw_path = parsed["path"]
        else:
            return None
    elif default_action == "updated":
        if isinstance(parsed.get("updated"), str) and parsed["updated"]:
            action = "updated"
            raw_path = parsed["updated"]
        elif raw_action == "updated" and isinstance(parsed.get("path"), str):
            action = "updated"
            raw_path = parsed["path"]
        else:
            return None
    elif isinstance(parsed.get("created"), str) and parsed["created"]:
        action = "created"
        raw_path = parsed["created"]
    elif isinstance(parsed.get("updated"), str) and parsed["updated"]:
        action = "updated"
        raw_path = parsed["updated"]
    elif raw_action in ("created", "updated") and isinstance(parsed.get("path"), str):
        action = raw_action
        raw_path = parsed["path"]
    else:
        return None
    redacted_path = redact_secrets(raw_path, secrets) if secrets else raw_path
    if not _is_safe_task_path(redacted_path):
        return None
    workspace = _clean_workspace_slug(parsed.get("workspace") or "personal", secrets)
    if not workspace:
        return None
    title = _clean_str(parsed.get("title"), secrets, max_len=160)
    if not title:
        return None
    status = _clean_str(parsed.get("status"), secrets, max_len=32).lower() or "open"
    done = parsed.get("done") is True or status in _DONE_TASK_STATUSES
    task_id = _clean_str(parsed.get("id"), secrets, max_len=120) or redacted_path.rsplit("/", 1)[-1][:-3]
    payload: dict[str, Any] = {
        "kind": "task_mutation",
        "version": UI_PAYLOAD_VERSION,
        "action": action,
        "workspace": workspace,
        "path": redacted_path,
        "id": task_id,
        "title": title,
        "status": "done" if done else status,
        "done": done,
    }
    priority = _clean_str(parsed.get("priority"), secrets, max_len=24).lower()
    assignee = _clean_str(parsed.get("assignee"), secrets, max_len=80)
    due = _clean_str(parsed.get("due"), secrets, max_len=40)
    if priority:
        payload["priority"] = priority
    if assignee:
        payload["assignee"] = assignee
    if due:
        payload["due"] = due
    raw_changed = parsed.get("changed_fields")
    if isinstance(raw_changed, list):
        changed: list[str] = []
        for field in raw_changed[:8]:
            fname = _clean_str(field, secrets, max_len=24).lower()
            if fname in _TASK_MUTATION_FIELDS and fname not in changed:
                changed.append(fname)
        if changed:
            payload["changed_fields"] = changed
    try:
        return payload if _serialized_size(payload) <= MAX_UI_PAYLOAD_BYTES else None
    except (ValueError, TypeError):
        return None


def _project_entity_list(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    raw_items = parsed.get("entities") if isinstance(parsed.get("entities"), list) else parsed.get("items")
    if not isinstance(raw_items, list):
        return None
    workspace = _clean_workspace_slug(parsed.get("workspace") or "*", secrets, allow_wildcard=True)
    if not workspace:
        return None
    items: list[dict[str, Any]] = []
    for row in raw_items[:_MAX_ENTITIES]:
        if not isinstance(row, dict):
            continue
        raw_path = row.get("path")
        if not isinstance(raw_path, str):
            continue
        redacted_path = redact_secrets(raw_path, secrets) if secrets else raw_path
        try:
            safe_path = _validate_nav_entity_path(redacted_path)
        except ValueError:
            continue
        row_ws = _clean_workspace_slug(row.get("workspace") or (workspace if workspace != "*" else "personal"), secrets)
        if not row_ws:
            continue
        title = _clean_str(row.get("title"), secrets, max_len=120)
        if not title:
            continue
        etype = _clean_str(row.get("type"), secrets, max_len=32).lower() or "entity"
        eid = _clean_str(row.get("id"), secrets, max_len=120) or safe_path
        rec: dict[str, Any] = {
            "workspace": row_ws,
            "path": safe_path,
            "type": etype,
            "id": eid,
            "title": title,
        }
        raw_tags = row.get("tags")
        if isinstance(raw_tags, list):
            tags = [t for t in (_clean_str(x, secrets, max_len=40) for x in raw_tags[:6]) if t]
            if tags:
                rec["tags"] = tags
        items.append(rec)
    counts_by_type: dict[str, int] = {}
    raw_counts = parsed.get("counts_by_type")
    if isinstance(raw_counts, dict):
        for k, v in list(raw_counts.items())[:12]:
            ck = _clean_str(k, secrets, max_len=32).lower()
            cv = _clean_nonneg_int(v)
            if ck and cv is not None:
                counts_by_type[ck] = cv
    total = _clean_nonneg_int(parsed.get("total_matched"))
    if total is None:
        total = _clean_nonneg_int(parsed.get("total"))
    if total is None:
        total = len(raw_items)
    payload: dict[str, Any] = {
        "kind": "entity_list",
        "version": UI_PAYLOAD_VERSION,
        "workspace": workspace,
        "total": max(total, len(items)),
        "truncated": bool(parsed.get("truncated")) or len(raw_items) > len(items),
        "counts_by_type": counts_by_type,
        "items": items,
    }
    etype_filter = _clean_str(parsed.get("entity_type"), secrets, max_len=32).lower()
    if etype_filter:
        payload["entity_type"] = etype_filter
    return _fit_list_payload(payload, "items")


def _project_backlink_list(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    raw_items = parsed.get("backlinks") if isinstance(parsed.get("backlinks"), list) else parsed.get("items")
    if not isinstance(raw_items, list):
        return None
    target = _clean_str(parsed.get("target"), secrets, max_len=160)
    if not target:
        return None
    workspace = _clean_workspace_slug(parsed.get("workspace") or "*", secrets, allow_wildcard=True)
    if not workspace:
        return None
    items: list[dict[str, Any]] = []
    for row in raw_items[:_MAX_BACKLINKS]:
        if not isinstance(row, dict):
            continue
        raw_path = row.get("path")
        if not isinstance(raw_path, str):
            continue
        redacted_path = redact_secrets(raw_path, secrets) if secrets else raw_path
        try:
            safe_path = _validate_nav_entity_path(redacted_path)
        except ValueError:
            continue
        row_ws = _clean_workspace_slug(row.get("workspace") or (workspace if workspace != "*" else "personal"), secrets)
        if not row_ws:
            continue
        title = _clean_str(row.get("title"), secrets, max_len=120) or safe_path
        raw_links = row.get("links")
        links = (
            [lk for lk in (_clean_str(x, secrets, max_len=100) for x in raw_links[:5]) if lk]
            if isinstance(raw_links, list)
            else []
        )
        snippet = _clean_str(row.get("snippet"), secrets, max_len=220)
        rec: dict[str, Any] = {
            "workspace": row_ws,
            "path": safe_path,
            "title": title,
            "links": links,
        }
        if snippet:
            rec["snippet"] = snippet
        items.append(rec)
    total = _clean_nonneg_int(parsed.get("total"))
    if total is None:
        total = len(raw_items)
    payload: dict[str, Any] = {
        "kind": "backlink_list",
        "version": UI_PAYLOAD_VERSION,
        "target": target,
        "workspace": workspace,
        "total": max(total, len(items)),
        "truncated": bool(parsed.get("truncated")) or len(raw_items) > len(items),
        "items": items,
    }
    return _fit_list_payload(payload, "items")


def _safe_finite_float(raw: Any) -> Optional[float]:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    try:
        val = float(raw)
    except OverflowError:
        return None
    return val if math.isfinite(val) else None


def _clean_viz_num(raw: Any) -> Optional[float]:
    if isinstance(raw, bool):
        return None
    val: Optional[float] = None
    if isinstance(raw, (int, float)):
        val = _safe_finite_float(raw)
    elif isinstance(raw, str):
        s = raw.strip()
        if 0 < len(s) <= 32:
            try:
                val = float(s)
            except (ValueError, OverflowError):
                return None
    if val is None or not math.isfinite(val) or abs(val) > _VIZ_MAX_ABS:
        return None
    if val == 0:
        return 0.0
    if val.is_integer():
        return float(int(val))
    rounded = round(val, 6)
    return 0.0 if rounded == 0 else rounded


def _unique_viz_col_key(
    raw_key: Any,
    idx: int,
    seen_keys: set[str],
    secrets: tuple[str, ...],
    *,
    prefix: str = "col",
) -> str:
    candidate = f"{prefix}_{idx}"
    if isinstance(raw_key, str):
        redacted = redact_secrets(raw_key, secrets) if secrets else raw_key
        stripped = redacted.strip()
        if redacted == raw_key and _VIZ_KEY_RE.fullmatch(stripped):
            candidate = stripped
    if candidate not in seen_keys:
        seen_keys.add(candidate)
        return candidate
    fallback = f"{prefix}_{idx}"
    suffix = 1
    while fallback in seen_keys:
        suffix += 1
        fallback = f"{prefix}_{idx}_{suffix}"
    seen_keys.add(fallback)
    return fallback


def _project_viz_kpi(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    title = _clean_str(parsed.get("title"), secrets, max_len=120)
    raw_items = parsed.get("items")
    if not title or not isinstance(raw_items, list) or not (1 <= len(raw_items) <= 6):
        return None
    items: list[dict[str, Any]] = []
    for row in raw_items:
        if not isinstance(row, dict):
            return None
        label = _clean_str(row.get("label"), secrets, max_len=48)
        raw_val = row.get("value")
        val = (
            _clean_str(str(raw_val), secrets, max_len=32)
            if _safe_finite_float(raw_val) is not None
            else _clean_str(raw_val, secrets, max_len=32)
        )
        if not label or not val:
            return None
        tile: dict[str, Any] = {"label": label, "value": val}
        delta = _clean_str(row.get("delta"), secrets, max_len=24)
        if delta:
            tile["delta"] = delta
        trend = _clean_str(row.get("trend"), secrets, max_len=12).lower()
        if trend in _VIZ_KPI_TRENDS:
            tile["trend"] = trend
        tone = _clean_str(row.get("tone"), secrets, max_len=16).lower()
        if tone in _VIZ_KPI_TONES:
            tile["tone"] = tone
        note = _clean_str(row.get("note"), secrets, max_len=80)
        if note:
            tile["note"] = note
        raw_spark = row.get("sparkline")
        if raw_spark is not None:
            if not isinstance(raw_spark, list) or not (2 <= len(raw_spark) <= 12):
                return None
            spark: list[float] = []
            for n in raw_spark:
                cn = _clean_viz_num(n)
                if cn is None:
                    return None
                spark.append(cn)
            tile["sparkline"] = spark
        items.append(tile)

    payload: dict[str, Any] = {
        "kind": "viz_kpi",
        "version": UI_PAYLOAD_VERSION,
        "title": title,
        "items": items,
    }
    subtitle = _clean_str(parsed.get("subtitle"), secrets, max_len=160)
    if subtitle:
        payload["subtitle"] = subtitle
    try:
        return payload if _serialized_size(payload) <= MAX_UI_PAYLOAD_BYTES else None
    except (ValueError, TypeError):
        return None


def _project_viz_table(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    title = _clean_str(parsed.get("title"), secrets, max_len=120)
    raw_cols = parsed.get("columns")
    raw_rows = parsed.get("rows")
    if (
        not title
        or not isinstance(raw_cols, list)
        or not (2 <= len(raw_cols) <= 6)
        or not isinstance(raw_rows, list)
        or len(raw_rows) == 0
    ):
        return None
    columns: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    for idx, col in enumerate(raw_cols):
        if not isinstance(col, dict):
            return None
        label = _clean_str(col.get("label"), secrets, max_len=40)
        if not label:
            return None
        key = _unique_viz_col_key(col.get("key"), idx, seen_keys, secrets)
        col_out: dict[str, Any] = {"key": key, "label": label}
        al = _clean_str(col.get("align"), secrets, max_len=12).lower()
        if al in _VIZ_TABLE_ALIGNS:
            col_out["align"] = al
        kd = _clean_str(col.get("kind"), secrets, max_len=12).lower()
        if kd in _VIZ_TABLE_KINDS:
            col_out["kind"] = kd
        columns.append(col_out)

    col_count = len(columns)
    rows: list[list[dict[str, Any]]] = []
    for raw_row in raw_rows[:20]:
        if not isinstance(raw_row, list) or len(raw_row) != col_count:
            return None
        cells: list[dict[str, Any]] = []
        for cell in raw_row:
            if isinstance(cell, dict):
                raw_text = cell.get("text")
                text = (
                    _clean_str(str(raw_text), secrets, max_len=160)
                    if _safe_finite_float(raw_text) is not None
                    else _clean_str(raw_text, secrets, max_len=160)
                )
                c_out: dict[str, Any] = {"text": text}
                tn = _clean_str(cell.get("tone"), secrets, max_len=16).lower()
                if tn in _VIZ_CELL_TONES and tn != "default":
                    c_out["tone"] = tn
                cells.append(c_out)
            elif _safe_finite_float(cell) is not None:
                cells.append({"text": _clean_str(str(cell), secrets, max_len=160)})
            elif isinstance(cell, str):
                cells.append({"text": _clean_str(cell, secrets, max_len=160)})
            elif cell is None:
                cells.append({"text": ""})
            else:
                return None
        rows.append(cells)

    payload: dict[str, Any] = {
        "kind": "viz_table",
        "version": UI_PAYLOAD_VERSION,
        "title": title,
        "columns": columns,
        "rows": rows,
        "truncated": bool(parsed.get("truncated")) or len(raw_rows) > 20,
    }
    subtitle = _clean_str(parsed.get("subtitle"), secrets, max_len=160)
    if subtitle:
        payload["subtitle"] = subtitle
    footnote = _clean_str(parsed.get("footnote"), secrets, max_len=180)
    if footnote:
        payload["footnote"] = footnote
    raw_hr = parsed.get("highlight_row")
    if isinstance(raw_hr, int) and not isinstance(raw_hr, bool) and 0 <= raw_hr < len(rows):
        payload["highlight_row"] = raw_hr

    fitted = _fit_list_payload(payload, "rows")
    if fitted is None:
        return None
    if "highlight_row" in fitted and fitted["highlight_row"] >= len(fitted["rows"]):
        fitted.pop("highlight_row", None)
    return fitted


def _project_viz_chart(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    title = _clean_str(parsed.get("title"), secrets, max_len=120)
    chart_type = _clean_str(parsed.get("chart_type"), secrets, max_len=24).lower()
    raw_cats = parsed.get("categories")
    raw_series = parsed.get("series")
    min_cats = 1 if chart_type == "progress_ring" else 2
    max_cats = 5 if chart_type == "progress_ring" else 12
    if (
        not title
        or chart_type not in _VIZ_CHART_TYPES
        or not isinstance(raw_cats, list)
        or not (min_cats <= len(raw_cats) <= max_cats)
        or not isinstance(raw_series, list)
        or not (1 <= len(raw_series) <= 3)
    ):
        return None
    if chart_type in ("donut", "progress_ring") and len(raw_series) != 1:
        return None

    categories: list[str] = []
    for c in raw_cats:
        label = (
            _clean_str(str(c), secrets, max_len=32)
            if _safe_finite_float(c) is not None
            else _clean_str(c, secrets, max_len=32)
        )
        if not label:
            return None
        categories.append(label)

    series: list[dict[str, Any]] = []
    for s in raw_series:
        if not isinstance(s, dict):
            return None
        s_name = _clean_str(s.get("name"), secrets, max_len=32)
        raw_vals = s.get("values")
        if not s_name or not isinstance(raw_vals, list) or len(raw_vals) != len(categories):
            return None
        vals: list[float] = []
        for v in raw_vals:
            cv = _clean_viz_num(v)
            if cv is None:
                return None
            vals.append(cv)
        if chart_type == "donut" and (any(v < 0 for v in vals) or sum(vals) <= 0):
            return None
        if chart_type in ("stacked_bar", "progress_ring") and any(v < 0 for v in vals):
            return None
        s_out: dict[str, Any] = {"name": s_name, "values": vals}
        tn = _clean_str(s.get("tone"), secrets, max_len=16).lower()
        if tn in _VIZ_CHART_TONES:
            s_out["tone"] = tn
        series.append(s_out)

    payload: dict[str, Any] = {
        "kind": "viz_chart",
        "version": UI_PAYLOAD_VERSION,
        "title": title,
        "chart_type": chart_type,
        "categories": categories,
        "series": series,
    }
    subtitle = _clean_str(parsed.get("subtitle"), secrets, max_len=160)
    if subtitle:
        payload["subtitle"] = subtitle
    unit = _clean_str(parsed.get("unit"), secrets, max_len=16)
    if unit:
        payload["unit"] = unit
    upos = _clean_str(parsed.get("unit_position"), secrets, max_len=12).lower()
    if upos in _VIZ_UNIT_POSITIONS:
        payload["unit_position"] = upos
    try:
        return payload if _serialized_size(payload) <= MAX_UI_PAYLOAD_BYTES else None
    except (ValueError, TypeError):
        return None


def _project_hitl_question(parsed: dict[str, Any], secrets: tuple[str, ...]) -> Optional[dict[str, Any]]:
    question = _clean_str(parsed.get("question"), secrets, max_len=240)
    raw_options = parsed.get("options")
    if not question or not isinstance(raw_options, list) or not (2 <= len(raw_options) <= 5):
        return None
    mode = _clean_str(parsed.get("mode"), secrets, max_len=12).lower() or "single"
    if mode not in _HITL_MODES:
        return None

    options: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    seen_labels: set[str] = set()
    has_recommended = False
    for idx, entry in enumerate(raw_options):
        if not isinstance(entry, dict):
            return None
        label = _clean_str(entry.get("label"), secrets, max_len=64)
        if not label:
            return None
        norm_label = label.casefold()
        if norm_label in seen_labels:
            continue
        seen_labels.add(norm_label)
        opt_id = _unique_viz_col_key(entry.get("id"), idx, seen_ids, secrets, prefix="opt")
        opt_out: dict[str, Any] = {"id": opt_id, "label": label}
        desc = _clean_str(entry.get("description"), secrets, max_len=120)
        if desc:
            opt_out["description"] = desc
        if entry.get("recommended") is True and not has_recommended:
            opt_out["recommended"] = True
            has_recommended = True
        options.append(opt_out)

    if len(options) < 2:
        return None

    raw_ac = parsed.get("allow_custom")
    if raw_ac is None:
        allow_custom_bool = True
    elif isinstance(raw_ac, bool):
        allow_custom_bool = raw_ac
    elif isinstance(raw_ac, str) and raw_ac.strip().lower() in ("true", "false"):
        allow_custom_bool = raw_ac.strip().lower() == "true"
    else:
        return None
    payload: dict[str, Any] = {
        "kind": "hitl_question",
        "version": UI_PAYLOAD_VERSION,
        "question": question,
        "mode": mode,
        "options": options,
        "allow_custom": allow_custom_bool,
    }
    context = _clean_str(parsed.get("context"), secrets, max_len=240)
    if context:
        payload["context"] = context
    submit_label = _clean_str(parsed.get("submit_label"), secrets, max_len=32)
    if submit_label:
        payload["submit_label"] = submit_label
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
    if norm == "create_task":
        return _project_task_mutation(parsed, secret_tuple, default_action="created")
    if norm == "update_task":
        return _project_task_mutation(parsed, secret_tuple, default_action="updated")
    if norm in ("list_meetings", "list_upcoming_schedule"):
        return _project_meeting_list(parsed, secret_tuple)
    if norm == "list_routines":
        return _project_routine_list(parsed, secret_tuple)
    if norm == "create_routine":
        return _project_routine_mutation(parsed, secret_tuple, default_action="created")
    if norm == "update_routine":
        return _project_routine_mutation(parsed, secret_tuple, default_action="updated")
    if norm == "delete_routine":
        return _project_routine_mutation(parsed, secret_tuple, default_action="deleted")
    if norm == "get_transcript_window":
        return _project_transcript_window(parsed, secret_tuple)
    if norm == "search_transcript":
        return _project_transcript_hits(parsed, secret_tuple)
    if norm == "get_meeting_summary":
        return _project_meeting_action_items(parsed, secret_tuple)
    if norm == "sync_meeting_tasks":
        return _project_meeting_sync_result(parsed, secret_tuple)
    if norm == "list_entities":
        return _project_entity_list(parsed, secret_tuple)
    if norm == "get_backlinks":
        return _project_backlink_list(parsed, secret_tuple)
    if norm == "open_ui":
        return _project_ui_navigation(parsed, secret_tuple)
    if norm == "render_kpi":
        return _project_viz_kpi(parsed, secret_tuple)
    if norm == "render_table":
        return _project_viz_table(parsed, secret_tuple)
    if norm == "render_chart":
        return _project_viz_chart(parsed, secret_tuple)
    if norm == "ask_user":
        return _project_hitl_question(parsed, secret_tuple)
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
        if norm == "list_tasks":
            return _project_task_list(stored, secret_tuple)
        if norm == "open_ui":
            return _project_ui_navigation(stored, secret_tuple)
        if norm in ("list_meetings", "list_upcoming_schedule"):
            return _project_meeting_list(stored, secret_tuple)
        if norm == "list_routines":
            return _project_routine_list(stored, secret_tuple)
        if norm == "create_routine":
            return _project_routine_mutation(stored, secret_tuple, default_action="created")
        if norm == "update_routine":
            return _project_routine_mutation(stored, secret_tuple, default_action="updated")
        if norm == "delete_routine":
            return _project_routine_mutation(stored, secret_tuple, default_action="deleted")
        if norm == "create_task":
            return _project_task_mutation(stored, secret_tuple, default_action="created")
        if norm == "update_task":
            return _project_task_mutation(stored, secret_tuple, default_action="updated")
        if norm == "list_entities":
            return _project_entity_list(stored, secret_tuple)
        if norm == "get_backlinks":
            return _project_backlink_list(stored, secret_tuple)
        if norm == "render_kpi":
            return _project_viz_kpi(stored, secret_tuple)
        if norm == "render_table":
            return _project_viz_table(stored, secret_tuple)
        if norm == "render_chart":
            return _project_viz_chart(stored, secret_tuple)
        if norm == "ask_user":
            return _project_hitl_question(stored, secret_tuple)
        cleaned = _redact_stored_value(stored, secret_tuple, 0)
        if not isinstance(cleaned, dict) or _serialized_size(cleaned) > MAX_UI_PAYLOAD_BYTES:
            return None
        return cleaned
    except (ValueError, TypeError, RecursionError, OverflowError):
        return None
