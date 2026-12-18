"""Idempotent sync of grounded post-meeting action items into workspace `kg/entities/task/*.md`.

Ensures meeting action items appear automatically in `/?nav=tasks` without duplicating existing
tasks, overwriting manual edits/completions, or resurrecting tasks the user deleted/dismissed.
"""
from __future__ import annotations

import datetime
import hashlib
import json
import logging
import math
import os
import re
import tempfile
import unicodedata
from pathlib import Path
from typing import Any
from urllib.parse import quote

import contracts
from control_plane import workspace_membership as membership_mod
from shared.adapters import WorkspaceBusyError, WorkspaceWrite, parse_entity, render_entity, workspace_write_lock

logger = logging.getLogger(__name__)

TASK_DIR_REL = "kg/entities/task"
DISMISSED_DIR_REL = ".tina-meeting-tasks"
MAX_SYNC_ITEMS_PER_MEETING = 12
MAX_TOMBSTONE_ENTRIES = 200
_OTHER_MEETING_FILE_RE = re.compile(r"^meeting-(\d+)-")
_PLACEHOLDER_META = frozenset({
    "", "none", "null", "n/a", "na", "unknown", "tbd", "unassigned", "unspecified", "không rõ", "chưa rõ",
})


def _sanitize_text(raw: Any, *, max_len: int = 400) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = re.sub(r"[\x00-\x1f\x7f\u0085\u2028\u2029]+", " ", raw)
    return " ".join(cleaned.split()).strip()[:max_len]


def _clean_tag(raw: Any, *, max_len: int = 80) -> str | None:
    cleaned = _sanitize_text(raw, max_len=max_len).strip(" :–—-@")
    if not cleaned or cleaned.casefold() in _PLACEHOLDER_META:
        return None
    return cleaned


def _clean_ms(raw: Any) -> int | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    if not math.isfinite(raw) or raw < 0:
        return None
    return int(round(raw))


def recap_action_item_id(item: dict[str, Any], index: int) -> str:
    """Match frontend `recapActionItemId` in `meetingCarryover.ts` verbatim."""
    seg = _sanitize_text(item.get("segment_id"), max_len=120)
    return f"recap-act-{seg}-{index}" if seg else f"recap-act-{index}"


def _slugify_title(title: str) -> str:
    replaced = title.replace("đ", "d").replace("Đ", "d")
    decomposed = unicodedata.normalize("NFKD", replaced)
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_only.lower()).strip("-")[:42]
    return slug or "action"


def _deterministic_suffix(meeting_id: int, source_action_id: str, norm_title: str) -> str:
    digest = hashlib.sha256(f"{meeting_id}:{source_action_id}:{norm_title}".encode("utf-8")).hexdigest()
    return digest[:8]


def _tombstone_path(base: Path, meeting_id: int | str) -> Path:
    return base / DISMISSED_DIR_REL / f"dismissed-{meeting_id}.json"


def _atomic_write_bytes(target: Path, payload: bytes, *, create_exclusive: bool = False) -> bool:
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as out:
        tmp = Path(out.name)
        out.write(payload)
    try:
        if create_exclusive:
            try:
                os.link(tmp, target)
            except FileExistsError:
                return False
        else:
            os.replace(tmp, target)
        return True
    finally:
        tmp.unlink(missing_ok=True)


def _load_dismissed(base: Path, meeting_id: int) -> tuple[set[str], set[str]]:
    path = _tombstone_path(base, meeting_id)
    if not path.is_file() or path.is_symlink():
        return set(), set()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return set(), set()
    if not isinstance(raw, dict):
        return set(), set()
    action_ids = {
        str(x).strip()
        for x in (raw.get("action_ids") or [])
        if isinstance(x, str) and x.strip()
    }
    titles = {
        str(x).strip().casefold()
        for x in (raw.get("titles") or [])
        if isinstance(x, str) and x.strip()
    }
    return action_ids, titles


def record_dismissed_meeting_task(base: Path, frontmatter: dict[str, Any]) -> None:
    """Record a deleted meeting task's source_action_id & title so future syncs never resurrect it.

    Caller must hold ``workspace_write_lock(base)``.
    """
    if not isinstance(frontmatter, dict):
        return
    raw_mid = frontmatter.get("meeting_id")
    mid_str = str(raw_mid).strip() if raw_mid is not None else ""
    if not mid_str.isdecimal() or int(mid_str) <= 0:
        return
    meeting_id = int(mid_str)
    action_ids, titles = _load_dismissed(base, meeting_id)
    changed = False
    src_id = _sanitize_text(frontmatter.get("source_action_id"), max_len=160)
    if src_id and src_id not in action_ids:
        action_ids.add(src_id)
        changed = True
    title = _sanitize_text(frontmatter.get("title"), max_len=400)
    if title:
        norm = title.casefold()
        if norm not in titles:
            titles.add(norm)
            changed = True
    if not changed:
        return
    payload = json.dumps(
        {
            "meeting_id": meeting_id,
            "action_ids": sorted(action_ids)[-MAX_TOMBSTONE_ENTRIES:],
            "titles": sorted(titles)[-MAX_TOMBSTONE_ENTRIES:],
        },
        ensure_ascii=False,
        indent=2,
    ).encode("utf-8")
    _atomic_write_bytes(_tombstone_path(base, meeting_id), payload, create_exclusive=False)


def _existing_meeting_tasks(base: Path, meeting_id: int) -> tuple[set[str], set[str]]:
    task_dir = base / TASK_DIR_REL
    if not task_dir.is_dir() or task_dir.is_symlink():
        return set(), set()
    action_ids: set[str] = set()
    titles: set[str] = set()
    mid_str = str(meeting_id)
    meeting_prefix = f"meeting-{meeting_id}-"
    try:
        entries = sorted(task_dir.iterdir(), key=lambda p: p.name)
    except OSError:
        return action_ids, titles
    for entry in entries:
        name = entry.name
        if not name.endswith(".md") or name in ("index.md", "log.md") or entry.is_symlink() or not entry.is_file():
            continue
        other = _OTHER_MEETING_FILE_RE.match(name)
        if other and other.group(1) != mid_str:
            continue
        try:
            text = entry.read_text(encoding="utf-8")
            fm, _ = parse_entity(text)
        except Exception:  # noqa: BLE001
            continue
        if not isinstance(fm, dict):
            continue
        fm_mid = str(fm.get("meeting_id") or "").strip()
        if fm_mid != mid_str and not name.startswith(meeting_prefix):
            continue
        src_id = _sanitize_text(fm.get("source_action_id"), max_len=160)
        if src_id:
            action_ids.add(src_id)
        title = _sanitize_text(fm.get("title"), max_len=400)
        if title:
            titles.add(title.casefold())
    return action_ids, titles


def sync_meeting_action_items_at(
    base: Path,
    *,
    meeting_id: int,
    meeting_title: str,
    action_items: list[dict[str, Any]],
    acquire_lock: bool = True,
    only_action_ids: set[str] | frozenset[str] | None = None,
) -> dict[str, Any]:
    """Idempotently materialize meeting action items into ``base/kg/entities/task/*.md``."""
    if meeting_id <= 0 or not action_items:
        skipped_empty = len(only_action_ids) if only_action_ids is not None else 0
        return {"created": [], "created_ids": [], "skipped": skipped_empty}

    def _run() -> dict[str, Any]:
        task_dir = base / TASK_DIR_REL
        if task_dir.is_symlink():
            sym_skipped = len(only_action_ids) if only_action_ids is not None else len(action_items)
            return {"created": [], "created_ids": [], "skipped": sym_skipped}
        existing_ids, existing_titles = _existing_meeting_tasks(base, meeting_id)
        dismissed_ids, dismissed_titles = _load_dismissed(base, meeting_id)

        clean_meeting_title = _sanitize_text(meeting_title, max_len=200) or f"Meeting {meeting_id}"
        now_iso = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        created_paths: list[str] = []
        created_ids: list[str] = []
        matched_selected: set[str] = set()
        valid_seen = 0
        skipped = 0

        # Scan up to 30 raw items (matching worker_meeting_bridge.py) while preserving original `idx`
        # for `recap_action_item_id`, stopping once MAX_SYNC_ITEMS_PER_MEETING valid items are examined.
        for idx, raw_item in enumerate(action_items[:30]):
            if valid_seen >= MAX_SYNC_ITEMS_PER_MEETING:
                break
            if not isinstance(raw_item, dict):
                if only_action_ids is None:
                    skipped += 1
                continue
            title = _sanitize_text(raw_item.get("text"), max_len=400)
            if not title:
                if only_action_ids is None:
                    skipped += 1
                continue
            valid_seen += 1
            norm_title = title.casefold()
            source_id = recap_action_item_id(raw_item, idx)
            if only_action_ids is not None:
                if source_id not in only_action_ids:
                    continue
                matched_selected.add(source_id)
            if (
                source_id in existing_ids
                or norm_title in existing_titles
                or source_id in dismissed_ids
                or norm_title in dismissed_titles
            ):
                skipped += 1
                continue

            slug = f"meeting-{meeting_id}-{_slugify_title(title)}-{_deterministic_suffix(meeting_id, source_id, norm_title)}"
            rel_path = f"{TASK_DIR_REL}/{slug}.md"
            target = base / rel_path
            if target.exists() or target.is_symlink():
                existing_ids.add(source_id)
                existing_titles.add(norm_title)
                skipped += 1
                continue

            assignee = _clean_tag(raw_item.get("owner") or raw_item.get("assignee"))
            due = _clean_tag(raw_item.get("due"))
            segment_id = _sanitize_text(raw_item.get("segment_id"), max_len=120)
            start_ms = _clean_ms(raw_item.get("start_ms"))

            frontmatter: dict[str, Any] = {
                "id": f"task/{slug}",
                "type": "task",
                "title": title,
                "status": "open",
                "state": "open",
                "source": "meeting",
                "meeting_id": int(meeting_id),
                "meeting_title": clean_meeting_title,
                "source_action_id": source_id,
                "created": now_iso,
                "updated": now_iso,
            }
            if assignee:
                frontmatter["assignee"] = assignee
            if due:
                frontmatter["due"] = due
            if segment_id:
                frontmatter["segment_id"] = segment_id
            if start_ms is not None:
                frontmatter["start_ms"] = start_ms

            contracts.validate_entity_frontmatter(frontmatter)
            link_url = f"/meetings/{meeting_id}?segment={quote(segment_id, safe='')}" if segment_id else f"/meetings/{meeting_id}"
            safe_title_md = clean_meeting_title.replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")
            body = f"Source: [{safe_title_md}]({link_url}).\n"
            rendered = render_entity(WorkspaceWrite(path=rel_path, frontmatter=frontmatter, body=body))
            if _atomic_write_bytes(target, rendered.encode("utf-8"), create_exclusive=True):
                created_paths.append(rel_path)
                created_ids.append(source_id)
            else:
                skipped += 1
            existing_ids.add(source_id)
            existing_titles.add(norm_title)

        if only_action_ids is not None:
            skipped += len(only_action_ids - matched_selected)
        return {"created": created_paths, "created_ids": created_ids, "skipped": skipped}

    if acquire_lock:
        with workspace_write_lock(base):
            return _run()
    return _run()


def _valid_shared_slug(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    slug = raw.strip()
    if (
        not slug
        or slug.startswith((".", "_"))
        or slug.isdecimal()
        or "/" in slug
        or "\\" in slug
        or slug in membership_mod.RESERVED_SLUGS
        or slug.lower() in membership_mod.RESERVED_SLUGS
    ):
        return None
    return slug


def resolve_meeting_task_workspace(
    wsr: Any,
    subject: str,
    workspace_id: str | None,
    *,
    s3_store: Any = None,
) -> tuple[Path | None, str | None]:
    """Return ``(workspace_base_path, shared_slug_or_None)`` if writable by ``subject``."""
    raw_ws = workspace_id.strip() if isinstance(workspace_id, str) else ""
    if raw_ws:
        slug = _valid_shared_slug(raw_ws)
        if not slug:
            return None, None
        try:
            shared_dir = membership_mod._ws_dir(wsr.root, slug)
        except (ValueError, membership_mod.MembershipError):
            return None, None
        if s3_store is not None:
            try:
                s3_store.ensure_synced(shared_dir, force=True)
            except Exception:  # noqa: BLE001
                logger.warning("Could not sync shared workspace %s before task sync", slug)
        role = membership_mod.is_member(wsr.root, slug, subject)
        if role not in ("owner", "contributor"):
            # Confidentiality boundary: never redirect a shared-workspace meeting's tasks into personal workspace.
            return None, None
        return shared_dir, slug

    base = wsr.workspace_dir(subject)
    if s3_store is not None:
        try:
            s3_store.ensure_synced(base, force=True)
        except Exception:  # noqa: BLE001
            logger.warning("Could not sync personal workspace for subject %s before task sync", subject)
    return base, None


def sync_meeting_action_items_to_workspace(
    wsr: Any,
    subject: str,
    *,
    meeting_id: int,
    meeting_title: str,
    workspace_id: str | None,
    action_items: list[dict[str, Any]],
    s3_store: Any = None,
) -> dict[str, Any]:
    """Sync grounded action items into the meeting's target workspace with S3 lock/push if configured."""
    if not action_items or meeting_id <= 0 or not subject:
        return {"created": [], "skipped": 0}

    def _exec() -> dict[str, Any]:
        base, _ = resolve_meeting_task_workspace(wsr, subject, workspace_id, s3_store=s3_store)
        if base is None:
            return {"created": [], "skipped": len(action_items)}
        base.mkdir(parents=True, exist_ok=True)
        result = sync_meeting_action_items_at(
            base,
            meeting_id=meeting_id,
            meeting_title=meeting_title,
            action_items=action_items,
            acquire_lock=True,
        )
        if result["created"] and s3_store is not None:
            try:
                s3_store.push_if_changed(base, actor=subject, protect_policy=False)
            except Exception:  # noqa: BLE001
                logger.exception("S3 push failed after auto-syncing meeting %s tasks", meeting_id)
        return result

    try:
        if s3_store is not None:
            with s3_store.distributed_lock(f"subject:{subject}"):
                return _exec()
        return _exec()
    except WorkspaceBusyError:
        logger.warning("Workspace busy while auto-syncing tasks for meeting %s", meeting_id)
        return {"created": [], "skipped": len(action_items)}
