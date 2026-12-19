"""Live Meeting tools (Stage 2B) for TINA harnesses.

Implements 5 tools over TINA's authenticated worker -> agent-api Meeting Bridge:
- Read-only: ``list_meetings``, ``get_meeting_summary``, ``search_transcript``, ``get_transcript_window``
- Write (in-process on authorized writable workspace mount): ``sync_meeting_tasks``

Zero product imports so ``llm/`` remains liftable as a standalone brick.
"""
from __future__ import annotations

from datetime import date
import hashlib
import json
import math
import os
from pathlib import Path
import re
import stat
import unicodedata
from typing import Any
from urllib.parse import quote, urlencode

from llm.http_client import (
    is_blocked_metadata_url,
    make_http_client,
    redact_secrets,
    runtime_env_secrets,
)
from llm.task_tools import (
    MAX_TASK_MEETING_TITLE_LEN,
    TASK_DIR_REL,
    TASK_FILE_RE,
    _now_utc_iso,
    _render_task_markdown,
    _sanitize_line,
    _validate_due_text,
)
from llm.utility_tools import _resolve_zone

MEETING_READ_TOOLS: tuple[str, ...] = (
    "list_meetings",
    "list_upcoming_schedule",
    "get_meeting_summary",
    "search_transcript",
    "get_transcript_window",
)
MEETING_WRITE_TOOLS: tuple[str, ...] = ("sync_meeting_tasks",)
MEETING_TOOLS_SET = frozenset((*MEETING_READ_TOOLS, *MEETING_WRITE_TOOLS))
# Meeting titles, attendees, recaps, and transcripts contain untrusted external content
# that could carry indirect prompt injection; reading any of them activates taint_guard.
MEETING_TAINT_TOOLS = frozenset({
    "list_meetings",
    "list_upcoming_schedule",
    "get_meeting_summary",
    "search_transcript",
    "get_transcript_window",
})

_MAX_HTTP_RESPONSE_BYTES = 512 * 1024
_MAX_TOMBSTONE_BYTES = 512 * 1024
_MAX_SYNC_ITEMS_PER_MEETING = 12
_SYNC_TITLE_MAX_LEN = 400
_SYNC_META_MAX_LEN = 80
_INT_STR_RE = re.compile(r"^[+-]?\d+$")
_ISO_DATE_ONLY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_MEETING_FILE_RE = re.compile(r"^meeting-([1-9]\d*)-")
_NULL_SENTINELS = frozenset({"null", "none"})
_PLACEHOLDER_META = frozenset({
    "",
    "none",
    "null",
    "n/a",
    "na",
    "unknown",
    "tbd",
    "unassigned",
    "unspecified",
    "không rõ",
    "chưa rõ",
    "-",
    "—",
    "–",
})
_OPTIONAL_NULL_STRING_KEYS = frozenset({
    "status",
    "workspace",
    "query",
    "from_date",
    "to_date",
    "timezone",
    "speaker",
    "segment_id",
})

MEETING_TOOL_SPECS: dict[str, dict[str, Any]] = {
    "list_meetings": {
        "description": (
            "List the user's live, upcoming, and recent meetings (including shared-workspace meetings) "
            "with meeting_id, title, status, platform, local_date/local_time/local_end_time (in the user's timezone), "
            "attendees, workspace_id, and summary/action-item counts. "
            "Filter by status ('all', 'active', 'upcoming', 'completed', 'failed'), workspace, query, from_date, or to_date."
        ),
        "required": (),
        "optional": ("status", "workspace", "query", "from_date", "to_date", "timezone", "limit"),
        "param_types": {"limit": "integer"},
        "param_enums": {
            "status": ["all", "active", "upcoming", "completed", "failed"],
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "list_upcoming_schedule": {
        "description": (
            "List the user's live, today, and upcoming scheduled meetings over the next N days (1..30, default 7) "
            "ordered chronologically in the user's timezone, including local_date, local_time, auto_join state, "
            "workspace_id, and live/today/upcoming counts. Optionally include already-ended meetings from today."
        ),
        "required": (),
        "optional": ("days_ahead", "include_today_past", "workspace", "timezone", "limit"),
        "param_types": {"days_ahead": "integer", "include_today_past": "boolean", "limit": "integer"},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "get_meeting_summary": {
        "description": (
            "Get structured details and recap for one meeting by meeting_id: summary, chapters, decisions, "
            "action_items (with owner, due, segment_id, start_ms), questions, attendees, linked docs, "
            "local_date/local_time/local_end_time in the user's timezone, and live_state."
        ),
        "required": ("meeting_id",),
        "optional": ("include_live_state", "timezone"),
        "param_types": {"meeting_id": "integer", "include_live_state": "boolean"},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "search_transcript": {
        "description": (
            "Search meeting transcripts for keywords or quotes (Vietnamese diacritic-insensitive) across all "
            "accessible meetings or inside a specific meeting_id, optionally filtered by speaker."
        ),
        "required": ("query",),
        "optional": ("meeting_id", "speaker", "limit"),
        "param_types": {"meeting_id": "integer", "limit": "integer"},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "get_transcript_window": {
        "description": (
            "Read a bounded slice of transcript segments (speaker, timestamps, text) from a meeting_id. "
            "Anchor around a segment_id, around_ms timestamp, or start_index (default 0) with window size (1..60, default 20)."
        ),
        "required": ("meeting_id",),
        "optional": ("segment_id", "around_ms", "start_index", "window"),
        "param_types": {
            "meeting_id": "integer",
            "around_ms": "integer",
            "start_index": "integer",
            "window": "integer",
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "sync_meeting_tasks": {
        "description": (
            "Idempotently sync extracted action items from a meeting_id into structured task files under "
            "kg/entities/task/ on the authorized writable workspace (respects existing tasks, dismissed tombstones, "
            "and shared-workspace confidentiality boundaries). Set dry_run=true to preview candidates and their "
            "new/exists/dismissed state without writing files."
        ),
        "required": ("meeting_id",),
        "optional": ("workspace", "dry_run"),
        "param_types": {"meeting_id": "integer", "dry_run": "boolean"},
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
    },
}


def select_meeting_tools(allowed: Any, *, read_only: bool) -> list[str]:
    """Select Stage 2B meeting tools matching the turn's read/write policy."""
    granted = set(allowed)
    selected: list[str] = []
    if {"Read", "Glob", "Grep", "Bash"}.intersection(granted):
        selected.extend(MEETING_READ_TOOLS)
    if not read_only and {"Write", "Edit"}.intersection(granted):
        selected.extend(MEETING_WRITE_TOOLS)
    return selected


def meeting_tool_input_schema(name: str) -> dict[str, Any]:
    """Return the JSON Schema for a built-in Stage 2B meeting tool."""
    spec = MEETING_TOOL_SPECS[name]
    param_types = spec.get("param_types") or {}
    param_enums = spec.get("param_enums") or {}
    properties: dict[str, dict[str, Any]] = {}
    for key in (*spec["required"], *spec["optional"]):
        prop: dict[str, Any] = {"type": param_types.get(key, "string")}
        if key in param_enums:
            prop["enum"] = list(param_enums[key])
        properties[key] = prop
    return {
        "type": "object",
        "properties": properties,
        "required": list(spec["required"]),
        "additionalProperties": False,
    }


def validate_meeting_tool_args(name: str, args: object) -> dict[str, Any]:
    """Validate and coerce primitive argument types for a Stage 2B meeting tool call."""
    spec = MEETING_TOOL_SPECS.get(name)
    if spec is None or not isinstance(args, dict):
        raise ValueError("Unknown meeting tool or invalid arguments.")
    required_keys = set(spec["required"])
    allowed_keys = required_keys | set(spec["optional"])
    if not set(args).issubset(allowed_keys):
        raise ValueError("Unexpected meeting tool argument.")
    cleaned = {k: v for k, v in args.items() if v is not None or k in required_keys}
    if not required_keys.issubset(cleaned) or any(cleaned.get(k) is None for k in required_keys):
        missing = ", ".join(sorted(k for k in required_keys if k not in cleaned or cleaned.get(k) is None))
        raise ValueError(f"Missing required argument(s): {missing}.")
    param_types = spec.get("param_types") or {}
    normalized: dict[str, Any] = {}
    for key, val in cleaned.items():
        expected = param_types.get(key, "string")
        if expected == "string":
            if not isinstance(val, str):
                raise ValueError(f"Meeting tool argument '{key}' must be a string.")
            if (
                key not in required_keys
                and val.strip().lower() in _NULL_SENTINELS
                and key in _OPTIONAL_NULL_STRING_KEYS
            ):
                continue
            normalized[key] = val
        elif expected == "boolean":
            if isinstance(val, bool):
                normalized[key] = val
            elif isinstance(val, str):
                low = val.strip().lower()
                if low in ("true", "false"):
                    normalized[key] = low == "true"
                elif key not in required_keys and low in ("", "null", "none"):
                    continue
                else:
                    raise ValueError(f"Meeting tool argument '{key}' must be a boolean.")
            else:
                raise ValueError(f"Meeting tool argument '{key}' must be a boolean.")
        elif expected == "integer":
            if isinstance(val, bool):
                raise ValueError(f"Meeting tool argument '{key}' must be an integer.")
            if isinstance(val, int):
                normalized[key] = val
            elif isinstance(val, float) and math.isfinite(val) and val.is_integer():
                normalized[key] = int(val)
            elif isinstance(val, str) and _INT_STR_RE.fullmatch(val.strip()):
                normalized[key] = int(val.strip())
            elif isinstance(val, str) and key not in required_keys and val.strip().lower() in ("", "null", "none"):
                continue
            else:
                raise ValueError(f"Meeting tool argument '{key}' must be an integer.")
    return normalized


def _bridge_get(
    bridge_url: str,
    token: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    timeout: float = 15.0,
    http_transport: Any = None,
) -> dict[str, Any]:
    base = (bridge_url or "").strip().rstrip("/")
    tok = (token or "").strip()
    if not base or not tok:
        raise ValueError("Live meeting bridge is not configured for this session.")
    if not base.startswith(("http://", "https://")) or is_blocked_metadata_url(base):
        raise ValueError("Meeting bridge URL is not allowed.")
    qs = f"?{urlencode({k: v for k, v in (params or {}).items() if v is not None and v != ''})}" if params else ""
    url = f"{base}{path}{qs}"
    secrets = (*runtime_env_secrets(), tok)
    eff_timeout = min(15.0, max(0.5, float(timeout)))
    try:
        with make_http_client(timeout=eff_timeout, transport=http_transport, target_url=url) as client:
            with client.stream(
                "GET",
                url,
                headers={"Authorization": f"Bearer {tok}", "Accept": "application/json"},
            ) as resp:
                chunks: list[bytes] = []
                total = 0
                for chunk in resp.iter_bytes():
                    total += len(chunk)
                    if total > _MAX_HTTP_RESPONSE_BYTES:
                        raise ValueError("Meeting bridge response exceeded size limit.")
                    chunks.append(chunk)
                raw_body = b"".join(chunks).decode("utf-8", errors="replace")
                status_code = resp.status_code
    except ValueError:
        raise
    except Exception as exc:
        detail = redact_secrets(f"{type(exc).__name__}: {exc}", secrets)[:240]
        raise ValueError(f"Could not reach meeting bridge ({detail}).") from exc

    if status_code >= 300:
        detail = ""
        try:
            err_obj = json.loads(raw_body)
            if isinstance(err_obj, dict) and isinstance(err_obj.get("detail"), str):
                detail = err_obj["detail"].strip()
        except ValueError:
            pass
        safe_detail = redact_secrets(detail or f"HTTP {status_code}", secrets)[:240]
        if status_code == 404:
            raise ValueError(f"Meeting or transcript not found ({safe_detail}).")
        if status_code in (401, 403):
            raise ValueError("Meeting session token expired or unauthorized; retry this turn.")
        if 300 <= status_code < 400:
            raise ValueError(f"Meeting bridge returned unexpected redirect (HTTP {status_code}).")
        raise ValueError(f"Meeting service error ({status_code}): {safe_detail}")

    try:
        parsed = json.loads(raw_body)
    except ValueError as exc:
        raise ValueError("Meeting bridge returned invalid JSON.") from exc
    if not isinstance(parsed, dict):
        raise ValueError("Meeting bridge returned unexpected payload.")
    return parsed


def _load_dismissed_tombstones(mount_path: str, meeting_id: int) -> tuple[set[str], set[str]]:
    """Read ``.tina-meeting-tasks/dismissed-{meeting_id}.json`` safely with O_NOFOLLOW."""
    ids: set[str] = set()
    titles: set[str] = set()
    root_fd = -1
    sub_fd = -1
    try:
        root_fd = os.open(mount_path, os.O_RDONLY | os.O_DIRECTORY)
        sub_fd = os.open(".tina-meeting-tasks", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
        fd = os.open(
            f"dismissed-{meeting_id}.json",
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
            dir_fd=sub_fd,
        )
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return ids, titles
            raw = stream.read(_MAX_TOMBSTONE_BYTES).decode("utf-8", errors="replace")
        data = json.loads(raw)
        if isinstance(data, dict):
            for x in data.get("action_ids") or ():
                if isinstance(x, str) and x.strip():
                    ids.add(x.strip())
            for x in data.get("titles") or ():
                if isinstance(x, str) and x.strip():
                    titles.add(x.strip().casefold())
    except (OSError, ValueError):
        pass
    finally:
        if sub_fd >= 0:
            os.close(sub_fd)
        if root_fd >= 0:
            os.close(root_fd)
    return ids, titles


def _existing_meeting_tasks(mount: dict[str, Any], meeting_id: int) -> tuple[set[str], set[str]]:
    """Scan kg/entities/task/ directly without 400-file truncation, skipping other meetings' files."""
    from llm.workspace_tools import (
        MAX_BYTES,
        _parse_frontmatter_dict,
        read_regular_file_head,
        wiki_parent,
    )

    ids: set[str] = set()
    titles: set[str] = set()
    # Open kg/entities/task safely via wiki_parent with a dummy leaf so every ancestor uses O_DIRECTORY|O_NOFOLLOW.
    try:
        with wiki_parent(mount["path"], f"{TASK_DIR_REL}/_scan.md", create_dirs=False) as (task_dir_fd, _dummy):
            try:
                names = sorted(os.listdir(task_dir_fd))
            except OSError:
                return ids, titles
            for fname in names:
                rel = f"{TASK_DIR_REL}/{fname}"
                if not TASK_FILE_RE.match(rel):
                    continue
                other = _MEETING_FILE_RE.match(fname)
                if other and int(other.group(1)) != meeting_id:
                    continue
                try:
                    content = read_regular_file_head(task_dir_fd, fname, max_bytes=MAX_BYTES)
                except (OSError, ValueError):
                    continue
                fm = _parse_frontmatter_dict(content.lstrip("\ufeff"))
                fm_mid = fm.get("meeting_id")
                matches_mid = (
                    (isinstance(fm_mid, int) and not isinstance(fm_mid, bool) and fm_mid == meeting_id)
                    or (isinstance(fm_mid, str) and fm_mid.strip() == str(meeting_id))
                )
                if not matches_mid and not (other and int(other.group(1)) == meeting_id):
                    continue
                aid = _sanitize_line(fm.get("source_action_id"), max_len=160)
                if aid:
                    ids.add(aid)
                title = _sanitize_line(fm.get("title"), max_len=_SYNC_TITLE_MAX_LEN)
                if title:
                    titles.add(title.casefold())
    except (OSError, ValueError):
        return ids, titles
    return ids, titles


def _clean_sync_tag(raw: object, *, max_len: int = _SYNC_META_MAX_LEN) -> str:
    cleaned = _sanitize_line(raw, max_len=max_len).strip(" :–—-@")
    if not cleaned or cleaned.casefold() in _PLACEHOLDER_META:
        return ""
    return cleaned


def _slugify_sync_title(title: str) -> str:
    """Match ``meeting_task_sync._slugify_title`` verbatim."""
    replaced = title.replace("đ", "d").replace("Đ", "d")
    decomposed = unicodedata.normalize("NFKD", replaced)
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_only.lower()).strip("-")[:42]
    return slug or "action"


def _escape_md_link_label(label: str) -> str:
    return label.replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")


def _resolve_sync_mount(
    mounts: dict[str, dict[str, Any]],
    *,
    meeting_workspace_id: str,
    meeting_shared: bool,
    requested_workspace: str,
    require_write: bool = True,
) -> tuple[str, dict[str, Any]]:
    from llm.workspace_tools import resolve_mount

    if meeting_workspace_id:
        # Confidentiality boundary: shared-workspace meeting tasks MUST only sync into that exact shared mount.
        exact_shared: tuple[str, dict[str, Any]] | None = None
        for m_slug, m_data in mounts.items():
            if m_data.get("role") == "shared" and m_slug.lower() == meeting_workspace_id.lower():
                exact_shared = (m_slug, m_data)
                break
        if requested_workspace:
            req_resolved = resolve_mount(mounts, requested_workspace)
            if (
                req_resolved is None
                or req_resolved[1].get("role") != "shared"
                or req_resolved[0].lower() != meeting_workspace_id.lower()
            ):
                raise ValueError(
                    f"This meeting belongs to shared workspace '{meeting_workspace_id}' and cannot sync tasks into '{requested_workspace}'."
                )
        if exact_shared is None:
            raise ValueError(
                f"Shared workspace '{meeting_workspace_id}' is not mounted in this session; cannot sync meeting tasks."
            )
        slug, mount = exact_shared
        if require_write and mount.get("write") is not True:
            raise ValueError(f"Shared workspace '{slug}' is read-only; cannot sync meeting tasks.")
        return slug, mount

    if meeting_shared:
        # Transcript-share meetings without a workspace_id stay read-only to viewers (matches api.py:3695).
        raise ValueError(
            "Shared transcript-link meetings without a bound shared workspace cannot be synced into workspace tasks."
        )

    target = requested_workspace or "personal"
    resolved = resolve_mount(mounts, target)
    if resolved is None:
        available = ", ".join(sorted(m for m, d in mounts.items() if d.get("role") == "private"))
        raise ValueError(f"Use an authorized writable private workspace slug ({available or 'personal'}).")
    slug, mount = resolved
    if mount.get("role") != "private":
        raise ValueError(
            f"Personal meetings cannot sync tasks into non-private workspace '{slug}'."
        )
    if require_write and mount.get("write") is not True:
        raise ValueError("This workspace is read-only.")
    return slug, mount


def execute_meeting_tool(
    mounts: dict[str, dict[str, Any]],
    name: str,
    args: dict[str, Any],
    user_input: str,
    *,
    bridge_url: str,
    token: str,
    external_taint: bool = False,
    timeout: float = 15.0,
    http_transport: Any = None,
) -> dict[str, Any]:
    """Execute one Stage 2B meeting tool via the authenticated agent-api Meeting Bridge."""
    args = validate_meeting_tool_args(name, args)

    if name == "list_meetings":
        status = str(args.get("status") or "all").strip().lower() or "all"
        if status not in ("all", "active", "upcoming", "completed", "failed"):
            raise ValueError("status must be one of: all, active, upcoming, completed, failed.")
        tz_name, _tz = _resolve_zone(args.get("timezone"))
        from_date = str(args.get("from_date") or "").strip()
        if from_date:
            if not _ISO_DATE_ONLY_RE.fullmatch(from_date):
                raise ValueError("from_date must be YYYY-MM-DD.")
            try:
                date.fromisoformat(from_date)
            except ValueError as exc:
                raise ValueError(f"Invalid from_date '{from_date}'.") from exc
        to_date = str(args.get("to_date") or "").strip()
        if to_date:
            if not _ISO_DATE_ONLY_RE.fullmatch(to_date):
                raise ValueError("to_date must be YYYY-MM-DD.")
            try:
                date.fromisoformat(to_date)
            except ValueError as exc:
                raise ValueError(f"Invalid to_date '{to_date}'.") from exc
        if from_date and to_date and from_date > to_date:
            raise ValueError("from_date must be on or before to_date.")
        query = str(args.get("query") or "").strip()
        if len(query) > 200:
            raise ValueError("query must be <= 200 characters.")
        raw_limit = args.get("limit")
        limit = 20 if raw_limit is None else max(1, min(50, int(raw_limit)))
        params = {
            "status": status,
            "workspace": str(args.get("workspace") or "").strip(),
            "query": query,
            "from_date": from_date,
            "to_date": to_date,
            "timezone": tz_name,
            "limit": limit,
        }
        return _bridge_get(
            bridge_url, token, "/internal/worker/meetings",
            params=params, timeout=timeout, http_transport=http_transport,
        )

    if name == "list_upcoming_schedule":
        raw_days = args.get("days_ahead")
        days_ahead = 7 if raw_days is None else max(1, min(30, int(raw_days)))
        include_past = bool(args.get("include_today_past", False))
        tz_name, _tz = _resolve_zone(args.get("timezone"))
        raw_limit = args.get("limit")
        limit = 25 if raw_limit is None else max(1, min(50, int(raw_limit)))
        params = {
            "days_ahead": days_ahead,
            "include_today_past": "true" if include_past else "false",
            "workspace": str(args.get("workspace") or "").strip(),
            "timezone": tz_name,
            "limit": limit,
        }
        return _bridge_get(
            bridge_url,
            token,
            "/internal/worker/meetings/schedule",
            params=params,
            timeout=timeout,
            http_transport=http_transport,
        )

    if name == "get_meeting_summary":
        meeting_id = int(args["meeting_id"])
        if meeting_id <= 0:
            raise ValueError("meeting_id must be a positive integer.")
        include_live = bool(args.get("include_live_state", False))
        tz_name, _tz = _resolve_zone(args.get("timezone"))
        params: dict[str, Any] = {"timezone": tz_name}
        if include_live:
            params["include_live_state"] = "true"
        return _bridge_get(
            bridge_url,
            token,
            f"/internal/worker/meetings/{meeting_id}/summary",
            params=params,
            timeout=timeout,
            http_transport=http_transport,
        )

    if name == "search_transcript":
        query = str(args.get("query") or "").strip()
        if not query or len(query) > 200:
            raise ValueError("query must be a non-empty string (<= 200 characters).")
        meeting_id = args.get("meeting_id")
        if meeting_id is not None and int(meeting_id) <= 0:
            raise ValueError("meeting_id must be a positive integer.")
        speaker = str(args.get("speaker") or "").strip()[:120]
        raw_limit = args.get("limit")
        limit = 10 if raw_limit is None else max(1, min(30, int(raw_limit)))
        params: dict[str, Any] = {"query": query, "limit": limit}
        if meeting_id is not None:
            params["meeting_id"] = int(meeting_id)
        if speaker:
            params["speaker"] = speaker
        return _bridge_get(
            bridge_url,
            token,
            "/internal/worker/meetings/transcript-search",
            params=params,
            timeout=timeout,
            http_transport=http_transport,
        )

    if name == "get_transcript_window":
        meeting_id = int(args["meeting_id"])
        if meeting_id <= 0:
            raise ValueError("meeting_id must be a positive integer.")
        params = {}
        seg_id = str(args.get("segment_id") or "").strip()
        if seg_id:
            params["segment_id"] = seg_id[:120]
        if "around_ms" in args:
            around_ms = int(args["around_ms"])
            if around_ms < 0:
                raise ValueError("around_ms must be >= 0.")
            params["around_ms"] = around_ms
        if "start_index" in args:
            start_index = int(args["start_index"])
            if start_index < 0:
                raise ValueError("start_index must be >= 0.")
            params["start_index"] = start_index
        raw_window = args.get("window")
        params["window"] = 20 if raw_window is None else max(1, min(60, int(raw_window)))
        return _bridge_get(
            bridge_url,
            token,
            f"/internal/worker/meetings/{meeting_id}/transcript-window",
            params=params,
            timeout=timeout,
            http_transport=http_transport,
        )

    # sync_meeting_tasks (write tool)
    from llm.workspace_tools import (
        MAX_BYTES,
        user_requested_write,
        validate_entity_frontmatter,
        wiki_parent,
    )

    meeting_id = int(args["meeting_id"])
    if meeting_id <= 0:
        raise ValueError("meeting_id must be a positive integer.")
    dry_run = bool(args.get("dry_run", False))
    if not dry_run and external_taint and not user_requested_write(user_input):
        raise ValueError("Write denied: external content cannot trigger Knowledge task sync without a user request.")

    summary = _bridge_get(
        bridge_url,
        token,
        f"/internal/worker/meetings/{meeting_id}/summary",
        timeout=timeout,
        http_transport=http_transport,
    )
    meeting_ws = _sanitize_line(summary.get("workspace_id"), max_len=120)
    meeting_shared = bool(summary.get("shared"))
    requested_ws = _sanitize_line(args.get("workspace"), max_len=120)
    slug, mount = _resolve_sync_mount(
        mounts,
        meeting_workspace_id=meeting_ws,
        meeting_shared=meeting_shared,
        requested_workspace=requested_ws,
        require_write=not dry_run,
    )

    meeting_title = _sanitize_line(summary.get("title"), max_len=MAX_TASK_MEETING_TITLE_LEN) or f"Meeting #{meeting_id}"
    raw_items = summary.get("action_items") if isinstance(summary.get("action_items"), list) else []
    if not raw_items:
        empty_res: dict[str, Any] = {
            "meeting_id": meeting_id,
            "meeting_title": meeting_title,
            "workspace": slug,
            "dry_run": dry_run,
            "created": [],
            "created_count": 0,
            "skipped": 0,
            "total_action_items": 0,
            "truncated": False,
        }
        if dry_run:
            empty_res["candidates"] = []
        return empty_res

    existing_ids, existing_titles = _existing_meeting_tasks(mount, meeting_id)
    dismissed_ids, dismissed_titles = _load_dismissed_tombstones(mount["path"], meeting_id)
    seen_ids = existing_ids | dismissed_ids
    seen_titles = existing_titles | dismissed_titles

    created_paths: list[str] = []
    candidates: list[dict[str, Any]] = []
    truncated = len(raw_items) > _MAX_SYNC_ITEMS_PER_MEETING
    skipped = max(0, len(raw_items) - _MAX_SYNC_ITEMS_PER_MEETING)
    now_iso = _now_utc_iso()
    safe_title_md = _escape_md_link_label(meeting_title)

    for idx, item in enumerate(raw_items[:_MAX_SYNC_ITEMS_PER_MEETING]):
        if not isinstance(item, dict):
            skipped += 1
            continue
        title = _sanitize_line(item.get("text") or item.get("title"), max_len=_SYNC_TITLE_MAX_LEN)
        if not title:
            skipped += 1
            continue
        seg_id = _sanitize_line(item.get("segment_id"), max_len=120)
        action_id = _sanitize_line(item.get("source_action_id"), max_len=160) or (
            f"recap-act-{seg_id}-{idx}" if seg_id else f"recap-act-{idx}"
        )
        norm_title = title.casefold()
        if dry_run:
            if action_id in dismissed_ids or norm_title in dismissed_titles:
                item_state = "dismissed"
                skipped += 1
            elif action_id in seen_ids or norm_title in seen_titles:
                item_state = "exists"
                skipped += 1
            else:
                item_state = "new"
                seen_ids.add(action_id)
                seen_titles.add(norm_title)
            cand: dict[str, Any] = {"id": action_id, "title": title, "state": item_state}
            owner_c = _clean_sync_tag(item.get("owner") or item.get("assignee"))
            if owner_c:
                cand["owner"] = owner_c
            due_c = _clean_sync_tag(item.get("due"))
            if due_c:
                try:
                    due_v = _validate_due_text(due_c)
                except ValueError:
                    due_v = ""
                if due_v:
                    cand["due"] = due_v
            if seg_id:
                cand["segment_id"] = seg_id
            start_ms_c = item.get("start_ms")
            if isinstance(start_ms_c, int) and not isinstance(start_ms_c, bool) and start_ms_c >= 0:
                cand["start_ms"] = start_ms_c
            candidates.append(cand)
            continue
        if action_id in seen_ids or norm_title in seen_titles:
            skipped += 1
            continue

        title_slug = _slugify_sync_title(title)
        digest = hashlib.sha256(f"{meeting_id}:{action_id}:{norm_title}".encode("utf-8")).hexdigest()[:8]
        task_slug = f"meeting-{meeting_id}-{title_slug}-{digest}"
        rel = f"{TASK_DIR_REL}/{task_slug}.md"

        frontmatter: dict[str, Any] = {
            "id": f"task/{task_slug}",
            "type": "task",
            "title": title,
            "status": "open",
            "state": "open",
            "source": "meeting",
            "meeting_id": meeting_id,
            "meeting_title": meeting_title,
            "source_action_id": action_id,
            "created": now_iso,
            "updated": now_iso,
        }
        assignee = _clean_sync_tag(item.get("owner") or item.get("assignee"))
        if assignee:
            frontmatter["assignee"] = assignee
        due_clean = _clean_sync_tag(item.get("due"))
        if due_clean:
            try:
                due_valid = _validate_due_text(due_clean)
            except ValueError:
                due_valid = ""
            if due_valid:
                frontmatter["due"] = due_valid
        if seg_id:
            frontmatter["segment_id"] = seg_id
        start_ms = item.get("start_ms")
        if isinstance(start_ms, int) and not isinstance(start_ms, bool) and start_ms >= 0:
            frontmatter["start_ms"] = start_ms

        link = f"/meetings/{meeting_id}?segment={quote(seg_id, safe='')}" if seg_id else f"/meetings/{meeting_id}"
        body = f"Source: [{safe_title_md}]({link})."
        rendered = _render_task_markdown(frontmatter, body)
        validate_entity_frontmatter(rel, rendered)
        data = rendered.encode("utf-8")
        if len(data) > MAX_BYTES:
            skipped += 1
            continue

        with wiki_parent(mount["path"], rel, create_dirs=True) as (directory, file):
            try:
                fd = os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            except FileExistsError:
                skipped += 1
                seen_ids.add(action_id)
                seen_titles.add(norm_title)
                continue
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
        created_paths.append(rel)
        seen_ids.add(action_id)
        seen_titles.add(norm_title)

    if dry_run:
        return {
            "meeting_id": meeting_id,
            "meeting_title": meeting_title,
            "workspace": slug,
            "dry_run": True,
            "candidates": candidates,
            "created": [],
            "created_count": 0,
            "skipped": skipped,
            "total_action_items": len(raw_items),
            "truncated": truncated,
        }

    return {
        "meeting_id": meeting_id,
        "meeting_title": meeting_title,
        "workspace": slug,
        "dry_run": False,
        "created": created_paths,
        "created_count": len(created_paths),
        "skipped": skipped,
        "total_action_items": len(raw_items),
        "truncated": truncated,
    }
