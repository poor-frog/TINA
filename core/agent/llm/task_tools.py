"""Structured Workspace Task tools (list_tasks, create_task, update_task) for TINA harnesses.

Operates in-process over authorized workspace mounts at ``kg/entities/task/*.md``, matching
``/?nav=tasks`` (``tasksViewHelpers.ts`` / ``useMeetingWorkspaceTasks.ts``),
``meeting_task_sync.py``, and ``workspace.v1`` task entities (with ``task.v1`` state/owner mapping).
Zero product imports so ``llm/`` remains liftable as a standalone brick.
"""
from __future__ import annotations

from datetime import date, datetime, timezone as dt_timezone
import json
import math
import os
from pathlib import Path
import re
from typing import Any
from uuid import uuid4

from llm.utility_tools import _resolve_zone

TASK_READ_TOOLS: tuple[str, ...] = ("list_tasks",)
TASK_WRITE_TOOLS: tuple[str, ...] = ("create_task", "update_task")
TASK_TOOLS_SET = frozenset((*TASK_READ_TOOLS, *TASK_WRITE_TOOLS))

TASK_DIR_REL = "kg/entities/task"
TASK_FILE_RE = re.compile(r"^kg/entities/task/(?!(?i:index|log)\.md$)[^/]+\.md$")
_MEETING_FILE_RE = re.compile(r"^kg/entities/task/meeting-([1-9]\d*)-")
_MEETING_LINK_RE = re.compile(r"/meetings/([1-9]\d*)(?:[/?#)\s]|$)")
_ISO_DATE_ONLY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ISO_DATE_PREFIX_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})(?:$|[T\s])")
_YAML_AMBIGUOUS_RE = re.compile(
    r"^(?:true|false|yes|no|y|n|on|off|null|~|=|<<|\.\.\.|---|"
    r"[+-]?(?:\.inf|\.nan|"
    r"0x[0-9a-f_]+|0b[01_]+|0o[0-7_]+|0[0-7_]+|"
    r"\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?|"
    r"\.\d[\d_]*(?:[eE][+-]?\d+)?)|"
    r"\d{4}-\d{1,2}-\d{1,2}(?:[T\s].*)?)$",
    re.IGNORECASE,
)
_YAML_SPECIAL_RE = re.compile(r'[:#\[\]{},&*!|>\'"%@`?\x00-\x1f\x7f\x85\u2028\u2029]')
_NULL_SENTINELS = frozenset({"null", "none"})

MAX_TASK_RESULTS = 100
MAX_TASK_TITLE_LEN = 240
MAX_TASK_NOTES_LEN = 8_000
MAX_TASK_DUE_LEN = 60
MAX_TASK_ASSIGNEE_LEN = 120
MAX_TASK_MEETING_TITLE_LEN = 200
MAX_TASK_TAGS = 12
MAX_TASK_TAG_LEN = 60

CANONICAL_STATUSES = ("open", "doing", "blocked", "done", "draft")
_STATUS_ALIASES: dict[str, str] = {
    "open": "open",
    "todo": "open",
    "to-do": "open",
    "to_do": "open",
    "pending": "open",
    "new": "open",
    "reopen": "open",
    "doing": "doing",
    "in_progress": "doing",
    "in-progress": "doing",
    "in progress": "doing",
    "wip": "doing",
    "blocked": "blocked",
    "on_hold": "blocked",
    "on-hold": "blocked",
    "waiting": "blocked",
    "done": "done",
    "completed": "done",
    "complete": "done",
    "accepted": "done",
    "closed": "done",
    "finished": "done",
    "draft": "draft",
}
_DONE_STATUSES = frozenset({"done", "completed", "accepted"})
_PRIORITY_ALIASES: dict[str, str] = {
    "low": "low",
    "medium": "medium",
    "med": "medium",
    "normal": "medium",
    "high": "high",
    "urgent": "urgent",
}
_PRIORITY_RANK = {"urgent": 0, "high": 1, "medium": 2, "low": 3, "": 4}

_CANONICAL_KEY_ORDER = (
    "id",
    "type",
    "title",
    "status",
    "state",
    "priority",
    "assignee",
    "due",
    "source",
    "meeting_id",
    "meeting_title",
    "source_action_id",
    "segment_id",
    "start_ms",
    "owner",
    "tags",
    "aliases",
    "created",
    "updated",
)

TASK_TOOL_SPECS: dict[str, dict[str, Any]] = {
    "list_tasks": {
        "description": (
            "List structured tasks under kg/entities/task/ across one workspace slug or '*' for all "
            "authorized workspaces, with status, assignee, priority, due date, overdue flag, and meeting link. "
            "Filter by status ('all', 'active' for non-done, 'open', 'doing', 'blocked', 'done', 'draft'), "
            "assignee, priority, meeting_id, overdue_only, due_before, or query."
        ),
        "required": (),
        "optional": (
            "workspace",
            "status",
            "assignee",
            "priority",
            "meeting_id",
            "overdue_only",
            "due_before",
            "query",
            "timezone",
            "limit",
        ),
        "param_types": {
            "meeting_id": "integer",
            "overdue_only": "boolean",
            "limit": "integer",
        },
        "param_enums": {
            "status": ["all", "active", "open", "doing", "blocked", "done", "draft"],
            "priority": ["low", "medium", "high", "urgent"],
        },
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "create_task": {
        "description": (
            "Create a new task in a writable workspace under kg/entities/task/<slug>.md with valid "
            "TINA Tasks frontmatter (id, type, title, status/state, created/updated, optional assignee, "
            "due, priority, meeting_id, tags as a list of short strings, and notes)."
        ),
        "required": ("workspace", "title"),
        "optional": ("assignee", "due", "priority", "status", "meeting_id", "meeting_title", "tags", "notes"),
        "param_types": {"meeting_id": "integer", "tags": "string_array"},
        "param_enums": {
            "priority": ["low", "medium", "high", "urgent"],
            "status": ["open", "doing", "blocked", "done", "draft"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
    },
    "update_task": {
        "description": (
            "Update an existing task under kg/entities/task/ in a writable workspace (pass path such as "
            "'kg/entities/task/<slug>.md' or '<slug>.md'). Updates status/state, title, assignee, due, "
            "priority, or notes while preserving existing metadata (pass empty string '' for assignee, "
            "due, or priority to clear that field)."
        ),
        "required": ("workspace", "path"),
        "optional": ("title", "status", "assignee", "due", "priority", "notes", "notes_mode"),
        "param_enums": {
            "status": ["open", "doing", "blocked", "done", "draft"],
            "notes_mode": ["append", "replace"],
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
    },
}


def _sanitize_line(raw: object, *, max_len: int) -> str:
    if raw is None:
        return ""
    if isinstance(raw, (date, datetime)):
        text = raw.isoformat()
    elif isinstance(raw, str):
        text = raw
    else:
        text = str(raw)
    cleaned = re.sub(r"[\x00-\x1f\x7f\u0085\u2028\u2029]+", " ", text)
    return " ".join(cleaned.split()).strip()[:max_len]


def _normalize_status(raw: object, *, allow_filter_modes: bool = False) -> str:
    cleaned = _sanitize_line(raw, max_len=40).lower()
    if allow_filter_modes and cleaned in ("all", "active", "incomplete", "unresolved"):
        return "all" if cleaned == "all" else "active"
    if cleaned in _STATUS_ALIASES:
        return _STATUS_ALIASES[cleaned]
    allowed = "all, active, " + ", ".join(CANONICAL_STATUSES) if allow_filter_modes else ", ".join(CANONICAL_STATUSES)
    raise ValueError(f"Invalid task status '{cleaned[:40]}'. Use one of: {allowed}.")


def _normalize_priority(raw: object, *, allow_clear: bool = False) -> str:
    cleaned = _sanitize_line(raw, max_len=32).lower()
    if not cleaned:
        if allow_clear:
            return ""
        raise ValueError("Priority must be one of: low, medium, high, urgent.")
    if cleaned in _PRIORITY_ALIASES:
        return _PRIORITY_ALIASES[cleaned]
    raise ValueError(f"Invalid priority '{cleaned[:32]}'. Use one of: low, medium, high, urgent.")


def _strip_null_sentinel(raw: object) -> str:
    if raw is None:
        return ""
    text = str(raw).strip()
    return "" if text.lower() in _NULL_SENTINELS else text


def _coerce_bool(raw: object, field: str) -> bool:
    if raw is None:
        return False
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, str):
        low = raw.strip().lower()
        if low in ("true", "false"):
            return low == "true"
        if low in ("", "null", "none"):
            return False
    raise ValueError(f"{field} must be a boolean.")


def _coerce_positive_int(raw: object, field: str) -> int | None:
    if raw is None:
        return None
    if isinstance(raw, bool):
        raise ValueError(f"{field} must be a positive integer.")
    if isinstance(raw, int):
        val = raw
    elif isinstance(raw, float) and math.isfinite(raw) and raw.is_integer():
        val = int(raw)
    elif isinstance(raw, str):
        stripped = raw.strip()
        if not stripped or stripped.lower() in _NULL_SENTINELS:
            return None
        if not re.fullmatch(r"[+-]?\d+", stripped):
            raise ValueError(f"{field} must be a positive integer.")
        val = int(stripped)
    else:
        raise ValueError(f"{field} must be a positive integer.")
    if val <= 0:
        raise ValueError(f"{field} must be a positive integer.")
    return val


def _coerce_limit(raw: object) -> int:
    if raw is None:
        return 50
    if isinstance(raw, bool):
        raise ValueError("limit must be an integer.")
    if isinstance(raw, int):
        val = raw
    elif isinstance(raw, float) and math.isfinite(raw) and raw.is_integer():
        val = int(raw)
    elif isinstance(raw, str):
        stripped = raw.strip()
        if not stripped or stripped.lower() in _NULL_SENTINELS:
            return 50
        if not re.fullmatch(r"[+-]?\d+", stripped):
            raise ValueError("limit must be an integer.")
        val = int(stripped)
    else:
        raise ValueError("limit must be an integer.")
    return max(1, min(MAX_TASK_RESULTS, val))


def _extract_iso_date(raw: object, *, tz: Any = None) -> str | None:
    if isinstance(raw, datetime):
        if raw.tzinfo is not None and tz is not None:
            return raw.astimezone(tz).date().isoformat()
        return raw.date().isoformat()
    if isinstance(raw, date):
        return raw.isoformat()
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if _ISO_DATE_ONLY_RE.fullmatch(s):
        try:
            date.fromisoformat(s)
        except ValueError:
            return None
        return s
    m = _ISO_DATE_PREFIX_RE.match(s)
    if not m:
        return None
    iso_candidate = s[:-1] + "+00:00" if s.endswith(("Z", "z")) else s
    try:
        dt = datetime.fromisoformat(iso_candidate)
        if dt.tzinfo is not None and tz is not None:
            return dt.astimezone(tz).date().isoformat()
        return dt.date().isoformat()
    except ValueError:
        pass
    try:
        date.fromisoformat(m.group(1))
    except ValueError:
        return None
    return m.group(1)


def _format_yaml_scalar(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float) and math.isfinite(value):
        return str(value)
    if isinstance(value, (date, datetime)):
        text = value.isoformat()
    else:
        text = str(value)
    if (
        not text
        or text != text.strip()
        or text.startswith(("-", "?"))
        or _YAML_AMBIGUOUS_RE.match(text)
        or _YAML_SPECIAL_RE.search(text)
    ):
        quoted = json.dumps(text, ensure_ascii=False)
        return quoted.replace("\x85", "\\u0085").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    return text


def _normalize_yaml_value(value: Any) -> Any:
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(value, list):
        return [_normalize_yaml_value(item) for item in value]
    if isinstance(value, dict):
        return {str(k): _normalize_yaml_value(v) for k, v in value.items()}
    return value


def _is_simple_scalar_list(values: list[Any]) -> bool:
    return all(isinstance(item, (str, int, float, bool, date, datetime)) for item in values)


def _render_task_markdown(frontmatter: dict[str, Any], body: str) -> str:
    import yaml

    lines: list[str] = ["---"]
    ordered_keys = [k for k in _CANONICAL_KEY_ORDER if k in frontmatter]
    for k in frontmatter:
        if k not in ordered_keys:
            ordered_keys.append(k)
    for key in ordered_keys:
        val = frontmatter[key]
        if val is None:
            continue
        if isinstance(val, list):
            if not val:
                continue
            if _is_simple_scalar_list(val):
                lines.append(f"{key}:")
                for item in val:
                    lines.append(f"  - {_format_yaml_scalar(item)}")
            else:
                dumped = yaml.safe_dump(
                    {key: _normalize_yaml_value(val)},
                    sort_keys=False,
                    allow_unicode=True,
                ).rstrip("\n")
                lines.append(dumped)
        elif isinstance(val, dict):
            dumped = yaml.safe_dump(
                {key: _normalize_yaml_value(val)},
                sort_keys=False,
                allow_unicode=True,
            ).rstrip("\n")
            lines.append(dumped)
        else:
            lines.append(f"{key}: {_format_yaml_scalar(val)}")
    lines.append("---")
    clean_body = body.strip("\n")
    if clean_body:
        lines.append(clean_body)
    lines.append("")
    return "\n".join(lines)


def _parse_task_frontmatter_strict(raw_text: str) -> tuple[dict[str, Any], str]:
    """Parse task frontmatter strictly on write paths so malformed YAML fails closed instead of wiping fields."""
    from llm.workspace_tools import _FRONTMATTER_RE
    import yaml

    normalized = raw_text.lstrip("\ufeff").replace("\r\n", "\n")
    if normalized.startswith("---"):
        match = _FRONTMATTER_RE.match(normalized)
        if match is None:
            raise ValueError(
                "Task file has unclosed YAML frontmatter; inspect and repair it with read_wiki/patch_wiki before update_task."
            )
        try:
            parsed = yaml.safe_load(match.group(1) or "")
        except yaml.YAMLError as exc:
            raise ValueError(
                "Task file has invalid YAML frontmatter; inspect and repair it with read_wiki/patch_wiki before update_task."
            ) from exc
        if parsed is None:
            parsed = {}
        if not isinstance(parsed, dict):
            raise ValueError(
                "Task file YAML frontmatter must be a mapping; inspect and repair it with read_wiki/patch_wiki."
            )
        return dict(parsed), normalized[match.end() :].strip("\n")
    return {}, normalized.strip("\n")


def _sync_leading_h1(body: str, old_title: str, new_title: str) -> str:
    if not body or not old_title or old_title == new_title:
        return body
    lines = body.split("\n")
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if not stripped:
            continue
        m = re.match(r"^#\s+(.+?)\s*$", stripped)
        if m and m.group(1).strip().casefold() == old_title.strip().casefold():
            lines[idx] = f"# {new_title}"
            return "\n".join(lines)
        break
    return body


def _normalize_task_path(raw_path: str, mount: dict[str, Any]) -> str | None:
    from llm.workspace_tools import is_allowed_wiki_path, normalize_relative_path

    cleaned = normalize_relative_path(mount, raw_path)
    if not cleaned:
        return None
    if cleaned.startswith("task/") and "/" not in cleaned[5:]:
        slug = cleaned[5:]
        cleaned = f"{TASK_DIR_REL}/{slug}" if slug.endswith(".md") else f"{TASK_DIR_REL}/{slug}.md"
    elif "/" not in cleaned:
        cleaned = f"{TASK_DIR_REL}/{cleaned}" if cleaned.endswith(".md") else f"{TASK_DIR_REL}/{cleaned}.md"
    elif not cleaned.endswith(".md") and cleaned.startswith(f"{TASK_DIR_REL}/"):
        cleaned = f"{cleaned}.md"
    if not TASK_FILE_RE.match(cleaned):
        return None
    if not is_allowed_wiki_path(cleaned, is_global=False, writing=True):
        return None
    return cleaned


def _parse_task_record_with_body(
    slug: str,
    rel: str,
    content: str,
    *,
    today_iso: str,
    tz: Any = None,
) -> tuple[dict[str, Any], str]:
    from llm.workspace_tools import _parse_frontmatter_dict, _strip_frontmatter, extract_title

    cleaned_content = content.lstrip("\ufeff")
    fm = _parse_frontmatter_dict(cleaned_content)
    body = _strip_frontmatter(cleaned_content).strip()

    status_str = _sanitize_line(fm.get("status"), max_len=40).lower()
    if not status_str:
        status_str = _sanitize_line(fm.get("state"), max_len=40).lower()
    if not status_str:
        status_str = "open"
    canonical_status = _STATUS_ALIASES.get(status_str, status_str)
    done = status_str in _DONE_STATUSES or canonical_status == "done"

    title = _sanitize_line(fm.get("title"), max_len=MAX_TASK_TITLE_LEN) or extract_title(cleaned_content, rel)
    task_id = _sanitize_line(fm.get("id"), max_len=160) or f"task/{Path(rel).stem}"
    raw_priority = _sanitize_line(fm.get("priority"), max_len=32).lower()
    priority = _PRIORITY_ALIASES.get(raw_priority, raw_priority)

    raw_owner = fm.get("owner")
    owner_str = _sanitize_line(raw_owner, max_len=MAX_TASK_ASSIGNEE_LEN) if isinstance(raw_owner, str) else ""
    non_numeric_owner = owner_str if (owner_str and not owner_str.isdecimal()) else ""
    assignee = (
        _sanitize_line(fm.get("assignee"), max_len=MAX_TASK_ASSIGNEE_LEN)
        or _sanitize_line(fm.get("assignee_label"), max_len=MAX_TASK_ASSIGNEE_LEN)
        or non_numeric_owner
    )
    due_raw = fm.get("due")
    due = _sanitize_line(due_raw, max_len=MAX_TASK_DUE_LEN) if due_raw is not None else ""
    due_iso = _extract_iso_date(due_raw, tz=tz) or _extract_iso_date(due, tz=tz)
    overdue = bool(not done and due_iso is not None and due_iso < today_iso)

    meeting_id: int | None = None
    raw_mid = fm.get("meeting_id")
    if isinstance(raw_mid, int) and not isinstance(raw_mid, bool) and raw_mid > 0:
        meeting_id = raw_mid
    elif isinstance(raw_mid, str) and raw_mid.strip().isdecimal() and int(raw_mid.strip()) > 0:
        meeting_id = int(raw_mid.strip())
    if meeting_id is None:
        m_file = _MEETING_FILE_RE.match(rel)
        if m_file:
            meeting_id = int(m_file.group(1))
    if meeting_id is None and body:
        m_link = _MEETING_LINK_RE.search(body)
        if m_link:
            meeting_id = int(m_link.group(1))

    meeting_title = _sanitize_line(fm.get("meeting_title"), max_len=MAX_TASK_MEETING_TITLE_LEN)
    source = _sanitize_line(fm.get("source"), max_len=40) or ("meeting" if meeting_id is not None else "")
    updated = _sanitize_line(fm.get("updated") or fm.get("created"), max_len=40)
    raw_tags = fm.get("tags")
    tags = (
        [_sanitize_line(t, max_len=MAX_TASK_TAG_LEN) for t in raw_tags if isinstance(t, str) and t.strip()][:MAX_TASK_TAGS]
        if isinstance(raw_tags, list)
        else []
    )
    note_preview = re.sub(r"\s+", " ", body).strip()[:200] if body else ""

    record: dict[str, Any] = {
        "workspace": slug,
        "path": rel,
        "id": task_id,
        "title": title,
        "status": canonical_status,
        "done": done,
    }
    if priority:
        record["priority"] = priority
    if assignee:
        record["assignee"] = assignee
    if due:
        record["due"] = due
    if overdue:
        record["overdue"] = True
    if source:
        record["source"] = source
    if meeting_id is not None:
        record["meeting_id"] = meeting_id
    if meeting_title:
        record["meeting_title"] = meeting_title
    if tags:
        record["tags"] = tags
    if updated:
        record["updated"] = updated
    if note_preview:
        record["note_preview"] = note_preview
    return record, body


def _parse_task_record(slug: str, rel: str, content: str, *, today_iso: str, tz: Any = None) -> dict[str, Any]:
    record, _ = _parse_task_record_with_body(slug, rel, content, today_iso=today_iso, tz=tz)
    return record


def _parse_tags(raw_tags: object) -> list[str]:
    if raw_tags is None:
        return []
    raw_items: list[str]
    if isinstance(raw_tags, list):
        if not all(isinstance(item, str) for item in raw_tags):
            raise ValueError("tags must be a list of strings.")
        raw_items = list(raw_tags)
    elif isinstance(raw_tags, str):
        stripped = _strip_null_sentinel(raw_tags)
        if not stripped:
            return []
        if stripped.startswith("[") and stripped.endswith("]"):
            try:
                parsed = json.loads(stripped)
                if isinstance(parsed, list) and all(isinstance(item, str) for item in parsed):
                    raw_items = parsed
                else:
                    raw_items = stripped.split(",")
            except json.JSONDecodeError:
                raw_items = stripped.split(",")
        else:
            raw_items = stripped.split(",")
    else:
        raise ValueError("tags must be a list of strings.")

    seen: set[str] = set()
    tags: list[str] = []
    for part in raw_items:
        cleaned = _sanitize_line(part, max_len=MAX_TASK_TAG_LEN).strip("# ")
        key = cleaned.casefold()
        if cleaned and key not in seen:
            seen.add(key)
            tags.append(cleaned)
            if len(tags) >= MAX_TASK_TAGS:
                break
    return tags


def _validate_due_text(due: str) -> str:
    if not due:
        return ""
    m = _ISO_DATE_PREFIX_RE.match(due)
    if m:
        try:
            date.fromisoformat(m.group(1))
        except ValueError as exc:
            raise ValueError(f"Invalid ISO due date '{due}'.") from exc
        tail = due[len(m.group(1)) :]
        if tail and tail[0] in ("T", "t"):
            iso_candidate = due[:-1] + "+00:00" if due.endswith(("Z", "z")) else due
            try:
                datetime.fromisoformat(iso_candidate)
            except ValueError as exc:
                raise ValueError(f"Invalid ISO due datetime '{due}'.") from exc
    return due


def _now_utc_iso() -> str:
    return datetime.now(dt_timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def execute_task_tool(
    mounts: dict[str, dict],
    name: str,
    args: dict[str, Any],
    user_input: str,
    *,
    external_taint: bool = False,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Execute ``list_tasks``, ``create_task``, or ``update_task`` over authorized mounts."""
    from llm.workspace_tools import (
        MAX_BYTES,
        MAX_ENTITY_SCAN_FILES,
        MAX_TOTAL_SCAN_FILES,
        _atomic_replace_wiki_file,
        _fold_key,
        _fold_text,
        extract_title,
        iter_workspace_files,
        read_regular_file,
        read_regular_file_head,
        resolve_mount,
        user_requested_write,
        validate_entity_frontmatter,
        wiki_parent,
    )

    if name == "list_tasks":
        target_slug = _strip_null_sentinel(args.get("workspace")) or "*"
        if target_slug == "*":
            search_mounts = list(mounts.items())
        else:
            resolved = resolve_mount(mounts, target_slug)
            if resolved is None:
                available = ", ".join(sorted(mounts))
                raise ValueError(f"Use an authorized workspace slug ({available}) or '*'.")
            search_mounts = [resolved]
            target_slug = resolved[0]

        raw_status = _strip_null_sentinel(args.get("status")) or "all"
        status_filter = _normalize_status(raw_status, allow_filter_modes=True)
        raw_priority = _strip_null_sentinel(args.get("priority"))
        priority_filter = _normalize_priority(raw_priority) if raw_priority else ""
        assignee_filter = _fold_text(_strip_null_sentinel(args.get("assignee")))
        query = _strip_null_sentinel(args.get("query"))
        if len(query) > 200:
            raise ValueError("Provide a short task filter query (<= 200 chars).")
        query_terms = [t for t in re.split(r"\s+", _fold_text(query)) if t]

        meeting_id_filter = _coerce_positive_int(args.get("meeting_id"), "meeting_id")
        overdue_only = _coerce_bool(args.get("overdue_only", False), "overdue_only")
        tz_arg = _strip_null_sentinel(args.get("timezone")) or None
        tz_name, tz = _resolve_zone(tz_arg)
        today_iso = (now or datetime.now(dt_timezone.utc)).astimezone(tz).date().isoformat()

        due_before_iso: str | None = None
        raw_due_before = _strip_null_sentinel(args.get("due_before"))
        if raw_due_before:
            if raw_due_before.lower() == "today":
                due_before_iso = today_iso
            elif _ISO_DATE_ONLY_RE.fullmatch(raw_due_before):
                try:
                    date.fromisoformat(raw_due_before)
                except ValueError as exc:
                    raise ValueError("due_before must be 'YYYY-MM-DD' or 'today'.") from exc
                due_before_iso = raw_due_before
            else:
                raise ValueError("due_before must be 'YYYY-MM-DD' or 'today'.")

        limit = _coerce_limit(args.get("limit"))

        matched: list[dict[str, Any]] = []
        counts_by_status: dict[str, int] = {}
        overdue_count = 0
        scan_truncated = False
        remaining_scan = MAX_TOTAL_SCAN_FILES

        for slug, mount in search_mounts:
            if remaining_scan <= 0:
                scan_truncated = True
                break
            mount_cap = min(MAX_ENTITY_SCAN_FILES, remaining_scan)
            scanned = iter_workspace_files(mount, limit=mount_cap + 1, prefix=f"{TASK_DIR_REL}/")
            if len(scanned) > mount_cap:
                scan_truncated = True
                scanned = scanned[:mount_cap]
            remaining_scan -= len(scanned)
            for rel, _full_path in scanned:
                if not TASK_FILE_RE.match(rel):
                    continue
                try:
                    with wiki_parent(mount["path"], rel) as (directory, file):
                        content = read_regular_file_head(directory, file, max_bytes=MAX_BYTES)
                except (OSError, ValueError):
                    continue
                rec, full_body = _parse_task_record_with_body(slug, rel, content, today_iso=today_iso, tz=tz)

                if status_filter == "active":
                    if rec["done"]:
                        continue
                elif status_filter != "all":
                    if rec["status"] != status_filter:
                        continue
                if priority_filter and rec.get("priority", "") != priority_filter:
                    continue
                if assignee_filter:
                    rec_assignee = _fold_text(rec.get("assignee", ""))
                    if not rec_assignee or assignee_filter not in rec_assignee:
                        continue
                if meeting_id_filter is not None and rec.get("meeting_id") != meeting_id_filter:
                    continue
                if overdue_only and not rec.get("overdue"):
                    continue
                if due_before_iso is not None:
                    rec_due_iso = _extract_iso_date(rec.get("due"), tz=tz)
                    if rec_due_iso is None or rec_due_iso > due_before_iso:
                        continue
                if query_terms:
                    haystack = _fold_text(
                        " ".join([
                            rec["title"],
                            rec["id"],
                            rec.get("assignee", ""),
                            rec.get("meeting_title", ""),
                            full_body,
                            *rec.get("tags", []),
                        ])
                    )
                    if not all(term in haystack for term in query_terms):
                        continue

                counts_by_status[rec["status"]] = counts_by_status.get(rec["status"], 0) + 1
                if rec.get("overdue"):
                    overdue_count += 1
                matched.append(rec)

        def _sort_key(item: dict[str, Any]) -> tuple[int, int, str, int, str]:
            due_iso = _extract_iso_date(item.get("due"), tz=tz)
            return (
                1 if item["done"] else 0,
                0 if due_iso else 1,
                due_iso or "9999-99-99",
                _PRIORITY_RANK.get(item.get("priority", ""), 3),
                item["title"].casefold(),
            )

        matched.sort(key=_sort_key)
        return {
            "workspace": target_slug,
            "timezone": tz_name,
            "reference_today": today_iso,
            "total_matched": len(matched),
            "counts_by_status": dict(sorted(counts_by_status.items())),
            "overdue_count": overdue_count,
            "tasks": matched[:limit],
            "truncated": scan_truncated or len(matched) > limit,
        }

    # Write tools: create_task / update_task
    resolved = resolve_mount(mounts, args.get("workspace"))
    if resolved is None:
        available = ", ".join(sorted(mounts))
        raise ValueError(f"Use an authorized writable workspace slug ({available}).")
    slug, mount = resolved
    if mount.get("write") is not True or mount.get("role") == "global":
        raise ValueError("This workspace is read-only.")
    if external_taint and not user_requested_write(user_input):
        raise ValueError("Write denied: external web content cannot trigger Knowledge edits without a user request.")

    if name == "create_task":
        title = _sanitize_line(args.get("title"), max_len=MAX_TASK_TITLE_LEN)
        if not title:
            raise ValueError("Task title must be a non-empty string.")
        raw_status = _strip_null_sentinel(args.get("status")) or "open"
        status = _normalize_status(raw_status)
        raw_priority = _strip_null_sentinel(args.get("priority"))
        priority = _normalize_priority(raw_priority) if raw_priority else ""
        assignee = _sanitize_line(_strip_null_sentinel(args.get("assignee")), max_len=MAX_TASK_ASSIGNEE_LEN)
        due = _validate_due_text(_sanitize_line(_strip_null_sentinel(args.get("due")), max_len=MAX_TASK_DUE_LEN))
        meeting_id = _coerce_positive_int(args.get("meeting_id"), "meeting_id")
        meeting_title = _sanitize_line(
            _strip_null_sentinel(args.get("meeting_title")),
            max_len=MAX_TASK_MEETING_TITLE_LEN,
        )
        tags = _parse_tags(args.get("tags"))
        notes = str(args.get("notes") or "").replace("\r\n", "\n").strip()
        if len(notes) > MAX_TASK_NOTES_LEN:
            raise ValueError(f"Task notes exceed {MAX_TASK_NOTES_LEN} characters.")

        title_slug = (_fold_key(title)[:42].strip("-") or "task")
        slug_prefix = f"meeting-{meeting_id}" if meeting_id is not None else "task"
        now_iso = _now_utc_iso()
        for _attempt in range(5):
            task_slug = f"{slug_prefix}-{title_slug}-{uuid4().hex[:8]}"
            rel = f"{TASK_DIR_REL}/{task_slug}.md"
            frontmatter: dict[str, Any] = {
                "id": f"task/{task_slug}",
                "type": "task",
                "title": title,
                "status": status,
                "state": status,
                "source": "meeting" if meeting_id is not None else "chat",
                "created": now_iso,
                "updated": now_iso,
            }
            if priority:
                frontmatter["priority"] = priority
            if assignee:
                frontmatter["assignee"] = assignee
            if due:
                frontmatter["due"] = due
            if meeting_id is not None:
                frontmatter["meeting_id"] = meeting_id
            if meeting_title:
                frontmatter["meeting_title"] = meeting_title
            if tags:
                frontmatter["tags"] = tags

            body = notes
            if not body and meeting_id is not None:
                label = meeting_title or f"Meeting #{meeting_id}"
                body = f"Source: [{label}](/meetings/{meeting_id})."
            rendered = _render_task_markdown(frontmatter, body)
            validate_entity_frontmatter(rel, rendered)
            data = rendered.encode("utf-8")
            if len(data) > MAX_BYTES:
                raise ValueError("Task document exceeds size limit.")
            with wiki_parent(mount["path"], rel, create_dirs=True) as (directory, file):
                try:
                    fd = os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
                except FileExistsError:
                    continue
                with os.fdopen(fd, "wb") as stream:
                    stream.write(data)
                out: dict[str, Any] = {
                    "created": rel,
                    "workspace": slug,
                    "id": frontmatter["id"],
                    "title": title,
                    "status": status,
                    "bytes": len(data),
                }
                if priority:
                    out["priority"] = priority
                if assignee:
                    out["assignee"] = assignee
                if due:
                    out["due"] = due
                return out
        raise ValueError("Unable to allocate unique task filename; please retry.")

    # update_task
    rel = _normalize_task_path(str(args.get("path") or ""), mount)
    if rel is None:
        raise ValueError("Use a valid task path under kg/entities/task/<slug>.md (never index.md or log.md).")

    mutable_keys = ("title", "status", "assignee", "due", "priority", "notes")
    if not any(k in args for k in mutable_keys):
        raise ValueError("Provide at least one field to update (title, status, assignee, due, priority, or notes).")

    notes_mode = (_strip_null_sentinel(args.get("notes_mode")) or "append").lower()
    if notes_mode not in ("append", "replace"):
        raise ValueError("notes_mode must be 'append' or 'replace'.")

    try:
        with wiki_parent(mount["path"], rel, create_dirs=False) as (directory, file):
            raw_existing = read_regular_file(directory, file, max_bytes=MAX_BYTES, strict_utf8=True)
            had_crlf = "\r\n" in raw_existing and "\n" not in raw_existing.replace("\r\n", "")
            fm, body = _parse_task_frontmatter_strict(raw_existing)
            if not fm:
                fm = {
                    "id": f"task/{Path(rel).stem}",
                    "type": "task",
                    "title": extract_title(raw_existing.lstrip("\ufeff"), rel),
                }
            fm.setdefault("id", f"task/{Path(rel).stem}")
            fm["type"] = "task"

            old_title = _sanitize_line(fm.get("title"), max_len=MAX_TASK_TITLE_LEN)
            changed_fields: list[str] = []

            if "title" in args:
                new_title = _sanitize_line(args["title"], max_len=MAX_TASK_TITLE_LEN)
                if not new_title:
                    raise ValueError("Task title cannot be empty.")
                fm["title"] = new_title
                changed_fields.append("title")
                if not ("notes" in args and notes_mode == "replace"):
                    body = _sync_leading_h1(body, old_title, new_title)

            if "status" in args:
                raw_st = args["status"]
                if not (isinstance(raw_st, str) and raw_st.strip().lower() in _NULL_SENTINELS):
                    new_status = _normalize_status(raw_st)
                    fm["status"] = new_status
                    fm["state"] = new_status
                    changed_fields.append("status")

            if "assignee" in args:
                raw_asg = args["assignee"]
                if not (isinstance(raw_asg, str) and raw_asg.strip().lower() in _NULL_SENTINELS):
                    new_assignee = _sanitize_line(raw_asg, max_len=MAX_TASK_ASSIGNEE_LEN)
                    if new_assignee:
                        fm["assignee"] = new_assignee
                    else:
                        fm.pop("assignee", None)
                    # Clear legacy voice-task assignee_label so TasksView stays single-source-of-truth.
                    fm.pop("assignee_label", None)
                    changed_fields.append("assignee")

            if "due" in args:
                raw_due = args["due"]
                if not (isinstance(raw_due, str) and raw_due.strip().lower() in _NULL_SENTINELS):
                    new_due = _validate_due_text(_sanitize_line(raw_due, max_len=MAX_TASK_DUE_LEN))
                    if new_due:
                        fm["due"] = new_due
                    else:
                        fm.pop("due", None)
                    changed_fields.append("due")

            if "priority" in args:
                raw_pri = args["priority"]
                if not (isinstance(raw_pri, str) and raw_pri.strip().lower() in _NULL_SENTINELS):
                    new_priority = _normalize_priority(raw_pri, allow_clear=True)
                    if new_priority:
                        fm["priority"] = new_priority
                    else:
                        fm.pop("priority", None)
                    changed_fields.append("priority")

            if "notes" in args:
                new_notes = str(args["notes"]).replace("\r\n", "\n").strip()
                if len(new_notes) > MAX_TASK_NOTES_LEN:
                    raise ValueError(f"Task notes exceed {MAX_TASK_NOTES_LEN} characters.")
                if notes_mode == "replace":
                    body = new_notes
                    changed_fields.append("notes")
                elif new_notes:
                    body = f"{body}\n\n{new_notes}" if body.strip() else new_notes
                    changed_fields.append("notes")

            if not changed_fields:
                raise ValueError(
                    "No effective task changes provided (pass non-empty notes when notes_mode='append')."
                )

            fm["updated"] = _now_utc_iso()
            rendered = _render_task_markdown(fm, body)
            validate_entity_frontmatter(rel, rendered)
            final_text = rendered.replace("\n", "\r\n") if had_crlf else rendered
            data = final_text.encode("utf-8")
            if len(data) > MAX_BYTES:
                raise ValueError("Updated task document exceeds size limit.")
            _atomic_replace_wiki_file(directory, file, data)
            raw_cur = (
                _sanitize_line(fm.get("status"), max_len=40).lower()
                or _sanitize_line(fm.get("state"), max_len=40).lower()
                or "open"
            )
            current_status = _STATUS_ALIASES.get(raw_cur, raw_cur)
            out_upd: dict[str, Any] = {
                "updated": rel,
                "workspace": slug,
                "id": str(fm["id"]),
                "title": str(fm["title"]),
                "status": current_status,
                "changed_fields": changed_fields,
                "bytes": len(data),
            }
            cur_prio = _sanitize_line(fm.get("priority"), max_len=24).lower()
            cur_assignee = _sanitize_line(fm.get("assignee") or fm.get("owner"), max_len=MAX_TASK_ASSIGNEE_LEN)
            cur_due = _sanitize_line(fm.get("due") or fm.get("due_date"), max_len=MAX_TASK_DUE_LEN)
            if cur_prio:
                out_upd["priority"] = cur_prio
            if cur_assignee:
                out_upd["assignee"] = cur_assignee
            if cur_due:
                out_upd["due"] = cur_due
            return out_upd
    except FileNotFoundError as exc:
        raise ValueError(f"Task file not found: {rel}") from exc
