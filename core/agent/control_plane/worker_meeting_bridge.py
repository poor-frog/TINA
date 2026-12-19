"""Authenticated worker -> agent-api read-only Meeting Bridge (Stage 2B).

Exposes internal read-only endpoints under ``/internal/worker/meetings/*`` authenticated
strictly via ``Authorization: Bearer <TINA_AGENT_IDENTITY_TOKEN>`` (HS256 signed with
``TINA_DISPATCH_SIGNING_KEY``). Never trusts raw ``X-User-Id`` or ``X-User-Workspaces``
headers from workers, rejects gateway-proxied requests (``X-Gateway-Verified``), verifies
launcher and ``meetings.bridge`` scope, derives ``subject`` solely from verified token
claims, and resolves shared workspace memberships server-side via ``MembershipIndex``.
"""
from __future__ import annotations

import base64
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone as dt_timezone
import hashlib
import hmac
import json
import logging
import math
import os
from pathlib import Path
import re
import time
import unicodedata
from typing import Any, Callable, Literal, Optional
from urllib.parse import quote, urlencode
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Body, HTTPException, Query, Request
from jsonschema import ValidationError

from control_plane import routines as routines_mod
from control_plane import workspace_routines as workspace_routines_mod
from control_plane.meeting_knowledge import meeting_get
from control_plane.meeting_task_sync import recap_action_item_id
from shared.adapters import WorkspaceBusyError

logger = logging.getLogger("tina.worker_meeting_bridge")

_CLOCK_SKEW_SEC = 30
_SCHEDULE_START_GRACE_MINUTES = 15
_MAX_LIST_LIMIT = 50
_MAX_SEARCH_LIMIT = 30
_MAX_WINDOW = 60
_MAX_FALLBACK_SCAN_MEETINGS = 12
_SEARCH_WALL_BUDGET_SEC = 10.0
_DEFAULT_DEV_SIGNING_KEY = "dev-dispatch-signing-key"
_B64U_SEGMENT_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

_ACTIVE_STATUSES = frozenset({"requested", "joining", "awaiting_admission", "active", "needs_help", "stopping"})
_UPCOMING_STATUSES = frozenset({"scheduled", "idle"})
_COMPLETED_STATUSES = frozenset({"completed", "stopped"})
_FAILED_STATUSES = frozenset({"failed", "error"})


def _b64u_decode(segment: str) -> bytes:
    pad = "=" * ((4 - len(segment) % 4) % 4)
    return base64.urlsafe_b64decode(segment + pad)


def _safe_nonneg_int(raw: Any) -> Optional[int]:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw if raw >= 0 else 0
    if isinstance(raw, float):
        if not math.isfinite(raw):
            return None
        val = int(round(raw))
        return val if val >= 0 else 0
    return None


def _safe_seconds_to_ms(raw: Any) -> Optional[int]:
    if isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        if not math.isfinite(float(raw)):
            return None
        val = int(round(float(raw) * 1000.0))
        return val if val >= 0 else 0
    return None


def verify_dispatch_token(
    token: str,
    signing_key: str,
    *,
    now: Optional[float] = None,
    require_bridge_scope: bool = True,
    reject_default_key: Optional[bool] = None,
) -> dict[str, Any]:
    """Verify an HS256 ``typ=vxd`` dispatch token minted by ``LocalIdentityMinter``."""
    if not signing_key or not signing_key.strip():
        raise HTTPException(503, "Dispatch token verification key is not configured.")
    strict_key = (
        os.environ.get("TINA_REQUIRE_GATEWAY_IDENTITY", "").strip().lower() in ("1", "true", "yes")
        if reject_default_key is None
        else bool(reject_default_key)
    )
    if strict_key and signing_key.strip() == _DEFAULT_DEV_SIGNING_KEY:
        raise HTTPException(503, "Dispatch signing key must not use the default dev value in gateway-enforced mode.")
    raw = (token or "").strip()
    parts = raw.split(".")
    if len(parts) != 3 or any(not p or not _B64U_SEGMENT_RE.fullmatch(p) for p in parts):
        raise HTTPException(401, "Invalid worker identity token.")
    header_b64, payload_b64, sig_b64 = parts
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    expected_sig = hmac.new(signing_key.encode("utf-8"), signing_input, hashlib.sha256).digest()
    try:
        actual_sig = _b64u_decode(sig_b64)
    except Exception as exc:
        raise HTTPException(401, "Invalid worker identity token signature encoding.") from exc
    if not hmac.compare_digest(expected_sig, actual_sig):
        raise HTTPException(401, "Worker identity token signature mismatch.")
    try:
        header = json.loads(_b64u_decode(header_b64).decode("utf-8"))
        payload = json.loads(_b64u_decode(payload_b64).decode("utf-8"))
    except Exception as exc:
        raise HTTPException(401, "Malformed worker identity token payload.") from exc
    if not isinstance(header, dict) or header.get("alg") != "HS256" or header.get("typ") != "vxd":
        raise HTTPException(401, "Unsupported worker identity token header.")
    if not isinstance(payload, dict):
        raise HTTPException(401, "Malformed worker identity token claims.")
    sub = payload.get("sub")
    if not isinstance(sub, str) or not sub.strip():
        raise HTTPException(401, "Worker identity token missing subject.")
    exp = payload.get("exp")
    iat = payload.get("iat")
    if isinstance(exp, bool) or not isinstance(exp, (int, float)) or not math.isfinite(float(exp)):
        raise HTTPException(401, "Worker identity token missing valid exp.")
    if isinstance(iat, bool) or not isinstance(iat, (int, float)) or not math.isfinite(float(iat)):
        raise HTTPException(401, "Worker identity token missing valid iat.")
    if float(exp) < float(iat):
        raise HTTPException(401, "Worker identity token has invalid exp/iat range.")
    ts = time.time() if now is None else float(now)
    if ts > float(exp) + _CLOCK_SKEW_SEC:
        raise HTTPException(401, "Worker identity token expired.")
    if float(iat) > ts + _CLOCK_SKEW_SEC * 2:
        raise HTTPException(401, "Worker identity token issued in the future.")
    if require_bridge_scope:
        lch = payload.get("lch")
        if not isinstance(lch, str) or not lch.startswith(("user:", "schedule:")):
            raise HTTPException(403, "Worker identity token launcher is not authorized for Meeting Bridge.")
        tools = payload.get("tools")
        if not isinstance(tools, list) or "meetings.bridge" not in tools:
            raise HTTPException(403, "Worker identity token lacks meetings.bridge scope.")
    return payload


def _fold_text(raw: str) -> str:
    replaced = raw.replace("đ", "d").replace("Đ", "d")
    decomposed = unicodedata.normalize("NFD", replaced)
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    return stripped.lower()


def _clean_text(raw: Any, *, max_len: int = 300) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = re.sub(r"[\x00-\x1f\x7f\u0085\u2028\u2029]+", " ", raw)
    return " ".join(cleaned.split()).strip()[:max_len]


def _is_erased(row: dict[str, Any]) -> bool:
    data = row.get("data") if isinstance(row.get("data"), dict) else {}
    ad = data.get("artifact_deletion")
    return isinstance(ad, dict) and str(ad.get("state") or "").lower() in ("pending", "completed")


def _meeting_title(row: dict[str, Any]) -> str:
    data = row.get("data") if isinstance(row.get("data"), dict) else {}
    title = _clean_text(data.get("title"), max_len=200)
    if title:
        return title
    platform = _clean_text(row.get("platform"), max_len=40).replace("_", " ").title()
    native = _clean_text(row.get("native_meeting_id"), max_len=80)
    if platform and native:
        return f"{platform} · {native}"
    if native:
        return native
    return f"Meeting #{row.get('id', '')}".strip()


def _parse_iso_dt(raw: Any) -> Optional[datetime]:
    if not isinstance(raw, str) or not raw.strip():
        return None
    s = raw.strip()
    if s.endswith(("Z", "z")):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=dt_timezone.utc)
    return dt


def _meeting_event_dt(row: dict[str, Any]) -> Optional[datetime]:
    data = row.get("data") if isinstance(row.get("data"), dict) else {}
    for candidate in (data.get("scheduled_at"), row.get("start_time"), row.get("created_at")):
        dt = _parse_iso_dt(candidate)
        if dt is not None:
            return dt
    return None


def _resolve_tz(raw_tz: Optional[str]) -> ZoneInfo:
    name = (raw_tz or "").strip()
    if not name or name.upper() == "UTC":
        return ZoneInfo("UTC")
    try:
        return ZoneInfo(name)
    except Exception as exc:
        raise HTTPException(400, f"Invalid timezone '{name[:64]}'.") from exc


def _extract_attendees(data: dict[str, Any], *, limit: int = 20) -> list[str]:
    raw = data.get("attendees")
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        label = ""
        if isinstance(item, str):
            label = _clean_text(item, max_len=120)
        elif isinstance(item, dict):
            label = _clean_text(item.get("name") or item.get("display_name") or item.get("email"), max_len=120)
        if label and label.casefold() not in seen:
            seen.add(label.casefold())
            out.append(label)
            if len(out) >= limit:
                break
    return out


def _status_matches(row_status: str, status_filter: str) -> bool:
    st = row_status.strip().lower()
    flt = status_filter.strip().lower()
    if not flt or flt == "all":
        return True
    if flt == "active":
        return st in _ACTIVE_STATUSES
    if flt == "upcoming":
        return st in _UPCOMING_STATUSES
    if flt == "completed":
        return st in _COMPLETED_STATUSES
    if flt == "failed":
        return st in _FAILED_STATUSES
    return st == flt


def _segment_url(meeting_id: int, seg_id: str) -> str:
    if seg_id:
        return f"/meetings/{meeting_id}?segment={quote(seg_id, safe='')}"
    return f"/meetings/{meeting_id}"


def _extract_fallback_summary(data: dict[str, Any]) -> str:
    """Derive summary fallback from processed views or notes when data.summary is empty."""
    processed = data.get("processed")
    if isinstance(processed, dict):
        views = processed.get("views")
        if isinstance(views, list):
            parts: list[str] = []
            for view in views[:4]:
                if not isinstance(view, dict):
                    continue
                doc = view.get("doc")
                if not isinstance(doc, dict):
                    continue
                notes = doc.get("notes")
                if isinstance(notes, list):
                    for n in notes[:20]:
                        if isinstance(n, str) and n.strip():
                            parts.append(n.strip())
                        elif isinstance(n, dict):
                            txt = _clean_text(n.get("text") or n.get("summary") or n.get("title"), max_len=300)
                            if txt:
                                parts.append(f"- {txt}")
                if parts:
                    break
            if parts:
                return "\n".join(parts)[:6000]
    raw_notes = data.get("notes")
    if isinstance(raw_notes, str) and raw_notes.strip():
        return raw_notes.strip()[:6000]
    return ""


def _attach_local_times(target: dict[str, Any], row: dict[str, Any], tz: ZoneInfo) -> None:
    """Attach timezone-converted ``local_date``, ``local_time``, and ``local_end_time`` fields
    so models quote the user's local clock instead of raw UTC ISO timestamps."""
    data = row.get("data") if isinstance(row.get("data"), dict) else {}
    start_dt = (
        _parse_iso_dt(row.get("start_time"))
        or _parse_iso_dt(data.get("scheduled_at"))
        or _parse_iso_dt(row.get("created_at"))
    )
    if start_dt is not None:
        local_start = start_dt.astimezone(tz)
        target["local_date"] = local_start.date().isoformat()
        target["local_time"] = local_start.strftime("%H:%M")
    end_dt = _parse_iso_dt(row.get("end_time"))
    if end_dt is not None:
        local_end = end_dt.astimezone(tz)
        target["local_end_time"] = local_end.strftime("%H:%M")


def _project_meeting_list_item(row: dict[str, Any]) -> dict[str, Any]:
    data = row.get("data") if isinstance(row.get("data"), dict) else {}
    meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
    mid = int(row["id"])
    summary_text = _clean_text(data.get("summary"), max_len=300)
    action_items = meta.get("tina_action_items") if isinstance(meta.get("tina_action_items"), list) else []
    decisions = meta.get("tina_decisions") if isinstance(meta.get("tina_decisions"), list) else []
    item: dict[str, Any] = {
        "meeting_id": mid,
        "title": _meeting_title(row),
        "status": _clean_text(row.get("status"), max_len=40).lower() or "unknown",
        "platform": _clean_text(row.get("platform"), max_len=40) or "unknown",
        "url": f"/meetings/{mid}",
        "shared": bool(row.get("shared")),
        "has_summary": bool(summary_text),
        "action_item_count": len(action_items),
        "decision_count": len(decisions),
    }
    if data.get("scheduled_at"):
        item["scheduled_at"] = _clean_text(str(data["scheduled_at"]), max_len=40)
    if row.get("start_time"):
        item["start_time"] = _clean_text(str(row["start_time"]), max_len=40)
    if row.get("end_time"):
        item["end_time"] = _clean_text(str(row["end_time"]), max_len=40)
    ws_id = _clean_text(data.get("workspace_id"), max_len=120)
    if ws_id:
        item["workspace_id"] = ws_id
    attendees = _extract_attendees(data, limit=12)
    if attendees:
        item["attendees"] = attendees
    if summary_text:
        item["summary_preview"] = summary_text[:180]
    return item


def _normalize_segments(payload: dict[str, Any]) -> list[dict[str, Any]]:
    raw_segments = payload.get("segments")
    if not isinstance(raw_segments, list):
        return []
    out: list[dict[str, Any]] = []
    for seg in raw_segments:
        if not isinstance(seg, dict):
            continue
        text = _clean_text(seg.get("text"), max_len=1200)
        if not text:
            continue
        start_ms = _safe_nonneg_int(seg.get("start_ms"))
        if start_ms is None:
            start_ms = _safe_seconds_to_ms(seg.get("start"))
        if start_ms is None:
            start_ms = 0
        end_ms = _safe_nonneg_int(seg.get("end_ms"))
        if end_ms is None:
            end_ms = _safe_seconds_to_ms(seg.get("end"))
        if end_ms is None:
            end_ms = start_ms
        speaker = _clean_text(seg.get("speaker") or seg.get("speaker_name"), max_len=120)
        seg_id = _clean_text(seg.get("segment_id"), max_len=120)
        rec: dict[str, Any] = {
            "index": len(out),
            "start_ms": start_ms,
            "end_ms": end_ms,
            "text": text,
        }
        if seg_id:
            rec["segment_id"] = seg_id
        if speaker:
            rec["speaker"] = speaker
        out.append(rec)
    return out


def _project_summary(row: dict[str, Any], live_state: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    data = row.get("data") if isinstance(row.get("data"), dict) else {}
    meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
    mid = int(row["id"])
    title = _meeting_title(row)

    raw_actions = meta.get("tina_action_items") if isinstance(meta.get("tina_action_items"), list) else []
    action_items: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_actions[:30]):
        if not isinstance(item, dict):
            continue
        text = _clean_text(item.get("text"), max_len=400)
        if not text:
            continue
        entry: dict[str, Any] = {
            "source_action_id": recap_action_item_id(item, idx),
            "text": text,
        }
        owner = _clean_text(item.get("owner") or item.get("assignee"), max_len=120)
        if owner:
            entry["owner"] = owner
        due = _clean_text(item.get("due"), max_len=60)
        if due:
            entry["due"] = due
        seg_id = _clean_text(item.get("segment_id"), max_len=120)
        if seg_id:
            entry["segment_id"] = seg_id
        start_ms = _safe_nonneg_int(item.get("start_ms"))
        if start_ms is not None:
            entry["start_ms"] = start_ms
        action_items.append(entry)

    raw_decisions = meta.get("tina_decisions") if isinstance(meta.get("tina_decisions"), list) else []
    decisions: list[dict[str, Any]] = []
    for item in raw_decisions[:30]:
        if not isinstance(item, dict):
            continue
        text = _clean_text(item.get("text"), max_len=300)
        if not text:
            continue
        entry = {"text": text}
        owner = _clean_text(item.get("owner"), max_len=120)
        if owner:
            entry["owner"] = owner
        seg_id = _clean_text(item.get("segment_id"), max_len=120)
        if seg_id:
            entry["segment_id"] = seg_id
        start_ms = _safe_nonneg_int(item.get("start_ms"))
        if start_ms is not None:
            entry["start_ms"] = start_ms
        decisions.append(entry)

    raw_chapters = meta.get("tina_chapters") if isinstance(meta.get("tina_chapters"), list) else []
    chapters: list[dict[str, Any]] = []
    for ch in raw_chapters[:20]:
        if not isinstance(ch, dict):
            continue
        ch_title = _clean_text(ch.get("title"), max_len=160)
        ch_sum = _clean_text(ch.get("summary"), max_len=400)
        if not ch_title and not ch_sum:
            continue
        entry = {"title": ch_title, "summary": ch_sum}
        if ch.get("segment_id"):
            entry["segment_id"] = _clean_text(ch.get("segment_id"), max_len=120)
        ch_start = _safe_nonneg_int(ch.get("start_ms"))
        if ch_start is not None:
            entry["start_ms"] = ch_start
        chapters.append(entry)

    raw_questions = meta.get("tina_questions") if isinstance(meta.get("tina_questions"), list) else []
    questions: list[dict[str, Any]] = []
    for q in raw_questions[:20]:
        if not isinstance(q, dict):
            continue
        q_text = _clean_text(q.get("text"), max_len=240)
        if not q_text:
            continue
        entry = {"text": q_text, "status": _clean_text(q.get("status"), max_len=32) or "open"}
        ans = _clean_text(q.get("answer_summary"), max_len=300)
        if ans:
            entry["answer_summary"] = ans
        if q.get("segment_id"):
            entry["segment_id"] = _clean_text(q.get("segment_id"), max_len=120)
        questions.append(entry)

    raw_docs = data.get("docs") if isinstance(data.get("docs"), list) else []
    docs = [
        {
            "workspace": _clean_text(d.get("workspace"), max_len=120),
            "path": _clean_text(d.get("path"), max_len=240),
            **({"title": _clean_text(d.get("title"), max_len=160)} if d.get("title") else {}),
        }
        for d in raw_docs[:10]
        if isinstance(d, dict) and d.get("path")
    ]

    summary_raw = data.get("summary")
    summary_text = summary_raw.strip()[:6000] if isinstance(summary_raw, str) and summary_raw.strip() else ""
    if not summary_text:
        summary_text = _extract_fallback_summary(data)

    result: dict[str, Any] = {
        "meeting_id": mid,
        "title": title,
        "status": _clean_text(row.get("status"), max_len=40).lower() or "unknown",
        "platform": _clean_text(row.get("platform"), max_len=40) or "unknown",
        "url": f"/meetings/{mid}",
        "shared": bool(row.get("shared")),
        "summary": summary_text,
        "action_items": action_items,
        "decisions": decisions,
        "chapters": chapters,
        "questions": questions,
    }
    if data.get("scheduled_at"):
        result["scheduled_at"] = _clean_text(str(data["scheduled_at"]), max_len=40)
    if row.get("start_time"):
        result["start_time"] = _clean_text(str(row["start_time"]), max_len=40)
    if row.get("end_time"):
        result["end_time"] = _clean_text(str(row["end_time"]), max_len=40)
    ws_id = _clean_text(data.get("workspace_id"), max_len=120)
    if ws_id:
        result["workspace_id"] = ws_id
    meeting_type = _clean_text(meta.get("tina_meeting_type"), max_len=80)
    if meeting_type:
        result["meeting_type"] = meeting_type
    attendees = _extract_attendees(data, limit=25)
    if attendees:
        result["attendees"] = attendees
    if docs:
        result["docs"] = docs
    if isinstance(live_state, dict) and live_state.get("configured"):
        summaries = live_state.get("summaries") if isinstance(live_state.get("summaries"), dict) else {}
        live_cur = _clean_text(summaries.get("current") or summaries.get("meeting"), max_len=2000)
        live_items = live_state.get("items") if isinstance(live_state.get("items"), list) else []
        live_brief = [
            {
                "kind": _clean_text(it.get("kind") or it.get("type"), max_len=40),
                "text": _clean_text(it.get("text") or it.get("title"), max_len=240),
            }
            for it in live_items[-20:]
            if isinstance(it, dict) and (it.get("text") or it.get("title"))
        ]
        if live_cur or live_brief:
            result["live_state"] = {
                **({"summary": live_cur} if live_cur else {}),
                **({"recent_items": live_brief} if live_brief else {}),
            }
            if not result["summary"] and live_cur:
                result["summary"] = live_cur
    return result


def build_worker_meeting_router(
    *,
    get_signing_key: Callable[[], str],
    get_meeting_api_url: Callable[[], str],
    list_subject_workspaces: Callable[[str], list[str]],
    fetch_meeting_json: Callable[..., Any] = meeting_get,
) -> APIRouter:
    """Create the internal read-only ``/internal/worker/meetings`` FastAPI router."""
    router = APIRouter(prefix="/internal/worker/meetings", include_in_schema=False)

    def _authenticate(request: Request) -> tuple[str, tuple[str, ...]]:
        if request.headers.get("x-gateway-verified"):
            raise HTTPException(403, "Worker Meeting Bridge is not accessible through the public gateway.")
        auth = (request.headers.get("authorization") or "").strip()
        if not auth.lower().startswith("bearer "):
            raise HTTPException(401, "Missing Bearer worker identity token.")
        token = auth[7:].strip()
        claims = verify_dispatch_token(token, get_signing_key())
        subject = str(claims["sub"]).strip()
        try:
            ws_ids = tuple(
                dict.fromkeys(
                    ws.strip()
                    for ws in list_subject_workspaces(subject)
                    if isinstance(ws, str) and ws.strip()
                )
            )
        except Exception as exc:  # noqa: BLE001 — fail soft on membership lookup, keep owner access
            logger.warning("worker meeting bridge workspace lookup failed for subject=%s: %s", subject, type(exc).__name__)
            ws_ids = ()
        return subject, ws_ids

    def _fetch_accessible_meetings(subject: str, workspace_ids: tuple[str, ...]) -> list[dict[str, Any]]:
        base = (get_meeting_api_url() or "").strip()
        if not base:
            raise HTTPException(503, "Meeting service is not configured.")
        by_id: dict[int, dict[str, Any]] = {}
        queries = (
            "/meetings?limit=100",
            "/meetings?status=scheduled&limit=50",
            "/meetings?status=idle&limit=50",
            "/meetings?status=active&limit=20",
            "/meetings?status=needs_help&limit=20",
        )
        first_error: Optional[HTTPException] = None
        for suffix in queries:
            try:
                payload = fetch_meeting_json(base, subject, 0, suffix, workspace_ids=workspace_ids)
            except HTTPException as exc:
                if first_error is None:
                    first_error = exc
                continue
            rows = payload.get("meetings") if isinstance(payload, dict) else None
            if not isinstance(rows, list):
                continue
            for row in rows:
                if not isinstance(row, dict) or not isinstance(row.get("id"), int):
                    continue
                if _is_erased(row):
                    continue
                by_id[row["id"]] = row
        if not by_id and first_error is not None:
            raise first_error
        return list(by_id.values())

    @router.get("")
    def worker_list_meetings(
        request: Request,
        status: str = Query("all"),
        workspace: str = Query(""),
        query: str = Query(""),
        from_date: str = Query(""),
        to_date: str = Query(""),
        timezone: str = Query("UTC"),
        limit: int = Query(20, ge=1, le=_MAX_LIST_LIMIT),
    ) -> dict[str, Any]:
        subject, workspace_ids = _authenticate(request)
        tz = _resolve_tz(timezone)

        from_iso = from_date.strip()
        if from_iso:
            if not _ISO_DATE_RE.fullmatch(from_iso):
                raise HTTPException(400, "from_date must be YYYY-MM-DD.")
            try:
                date.fromisoformat(from_iso)
            except ValueError as exc:
                raise HTTPException(400, "Invalid from_date.") from exc
        to_iso = to_date.strip()
        if to_iso:
            if not _ISO_DATE_RE.fullmatch(to_iso):
                raise HTTPException(400, "to_date must be YYYY-MM-DD.")
            try:
                date.fromisoformat(to_iso)
            except ValueError as exc:
                raise HTTPException(400, "Invalid to_date.") from exc
        if from_iso and to_iso and from_iso > to_iso:
            raise HTTPException(400, "from_date must be on or before to_date.")

        ws_filter = workspace.strip().lower()
        personal_aliases = {"personal", "private", subject.lower()}
        q_terms = [t for t in re.split(r"\s+", _fold_text(query.strip()[:200])) if t]

        rows = _fetch_accessible_meetings(subject, workspace_ids)
        filtered: list[tuple[int, float, int, dict[str, Any]]] = []
        for row in rows:
            st = _clean_text(row.get("status"), max_len=40).lower()
            if not _status_matches(st, status):
                continue
            data = row.get("data") if isinstance(row.get("data"), dict) else {}
            row_ws = _clean_text(data.get("workspace_id"), max_len=120).lower()
            if ws_filter:
                if ws_filter in personal_aliases:
                    if row_ws or row.get("shared"):
                        continue
                elif row_ws != ws_filter:
                    continue
            ev_dt = _meeting_event_dt(row)
            if from_iso or to_iso:
                if ev_dt is None:
                    continue
                ev_day = ev_dt.astimezone(tz).date().isoformat()
                if from_iso and ev_day < from_iso:
                    continue
                if to_iso and ev_day > to_iso:
                    continue
            projected = _project_meeting_list_item(row)
            _attach_local_times(projected, row, tz)
            if q_terms:
                hay = _fold_text(
                    " ".join([
                        projected["title"],
                        projected.get("platform", ""),
                        _clean_text(row.get("native_meeting_id"), max_len=80),
                        projected.get("workspace_id", ""),
                        projected.get("summary_preview", ""),
                        *projected.get("attendees", []),
                    ])
                )
                if not all(term in hay for term in q_terms):
                    continue
            pin = 1 if st in _ACTIVE_STATUSES else 0
            sort_ts = ev_dt.timestamp() if ev_dt is not None else 0.0
            filtered.append((pin, sort_ts, projected["meeting_id"], projected))

        filtered.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)
        items = [item[3] for item in filtered[:limit]]
        return {
            "timezone": tz.key,
            "total_matched": len(filtered),
            "meetings": items,
            "truncated": len(filtered) > limit,
        }

    @router.get("/schedule")
    def worker_upcoming_schedule(
        request: Request,
        days_ahead: int = Query(7, ge=1, le=30),
        include_today_past: bool = Query(False),
        workspace: str = Query(""),
        timezone: str = Query("Asia/Ho_Chi_Minh"),
        limit: int = Query(25, ge=1, le=_MAX_LIST_LIMIT),
    ) -> dict[str, Any]:
        subject, workspace_ids = _authenticate(request)
        tz = _resolve_tz(timezone)
        now_utc = datetime.now(dt_timezone.utc)
        now_local = now_utc.astimezone(tz)
        day_start_local = now_local.replace(hour=0, minute=0, second=0, microsecond=0)
        day_start_utc = day_start_local.astimezone(dt_timezone.utc)
        grace_cutoff_utc = now_utc - timedelta(minutes=_SCHEDULE_START_GRACE_MINUTES)
        window_end_local = day_start_local + timedelta(days=int(days_ahead))
        window_start_utc = day_start_utc if include_today_past else grace_cutoff_utc
        window_end_utc = window_end_local.astimezone(dt_timezone.utc)

        ws_filter = workspace.strip().lower()
        personal_aliases = {"personal", "private", subject.lower()}

        rows = _fetch_accessible_meetings(subject, workspace_ids)
        scheduled_items: list[tuple[int, float, int, dict[str, Any]]] = []
        live_count = 0
        today_count = 0
        upcoming_count = 0
        ended_today_count = 0
        today_iso = now_local.date().isoformat()

        for row in rows:
            st = _clean_text(row.get("status"), max_len=40).lower()
            data = row.get("data") if isinstance(row.get("data"), dict) else {}
            row_ws = _clean_text(data.get("workspace_id"), max_len=120).lower()
            if ws_filter:
                if ws_filter in personal_aliases:
                    if row_ws or row.get("shared"):
                        continue
                elif row_ws != ws_filter:
                    continue

            is_live = st in _ACTIVE_STATUSES
            ev_dt = _parse_iso_dt(data.get("scheduled_at")) or _parse_iso_dt(row.get("start_time"))
            bucket = ""
            if is_live:
                bucket = "live"
            elif st in _UPCOMING_STATUSES:
                if ev_dt is None:
                    bucket = "upcoming"
                elif ev_dt < window_start_utc or ev_dt >= window_end_utc:
                    continue
                elif include_today_past and ev_dt < grace_cutoff_utc:
                    bucket = "ended_today"
                else:
                    bucket = "today" if ev_dt.astimezone(tz).date().isoformat() == today_iso else "upcoming"
            elif include_today_past and st in _COMPLETED_STATUSES:
                if ev_dt is None or ev_dt < day_start_utc or ev_dt >= now_utc:
                    continue
                bucket = "ended_today"
            else:
                continue

            projected = _project_meeting_list_item(row)
            projected["bucket"] = bucket
            if "auto_join" in data and isinstance(data.get("auto_join"), bool):
                projected["auto_join"] = data["auto_join"]
            if ev_dt is not None:
                local_dt = ev_dt.astimezone(tz)
                projected["local_date"] = local_dt.date().isoformat()
                projected["local_time"] = local_dt.strftime("%H:%M")

            if bucket == "live":
                live_count += 1
                rank = 0
                ts = ev_dt.timestamp() if ev_dt is not None else 0.0
            elif bucket == "today":
                today_count += 1
                rank = 1
                ts = ev_dt.timestamp() if ev_dt is not None else float("inf")
            elif bucket == "upcoming":
                upcoming_count += 1
                rank = 2
                ts = ev_dt.timestamp() if ev_dt is not None else float("inf")
            else:
                ended_today_count += 1
                rank = 3
                ts = ev_dt.timestamp() if ev_dt is not None else 0.0

            scheduled_items.append((rank, ts, projected["meeting_id"], projected))

        scheduled_items.sort(key=lambda item: (item[0], item[1], item[2]))
        items = [item[3] for item in scheduled_items[:limit]]
        return {
            "timezone": tz.key,
            "now": now_local.isoformat(),
            "days_ahead": int(days_ahead),
            "live_count": live_count,
            "today_count": today_count,
            "upcoming_count": upcoming_count,
            "ended_today_count": ended_today_count,
            "total_matched": len(scheduled_items),
            "events": items,
            "truncated": len(scheduled_items) > limit,
        }

    @router.get("/transcript-search")
    def worker_search_transcript(
        request: Request,
        query: str = Query(..., min_length=1, max_length=200),
        meeting_id: Optional[int] = Query(None, ge=1),
        speaker: str = Query(""),
        limit: int = Query(10, ge=1, le=_MAX_SEARCH_LIMIT),
    ) -> dict[str, Any]:
        subject, workspace_ids = _authenticate(request)
        base = (get_meeting_api_url() or "").strip()
        if not base:
            raise HTTPException(503, "Meeting service is not configured.")

        q_clean = query.strip()
        q_terms = [t for t in re.split(r"\s+", _fold_text(q_clean)) if t]
        if not q_terms:
            raise HTTPException(400, "query must contain at least one search term.")
        speaker_fold = _fold_text(speaker.strip()[:120])
        probe_cap = limit + 1

        def _scan_segments(mid: int, payload: dict[str, Any], title_hint: str, cap: int) -> list[dict[str, Any]]:
            title = title_hint or _meeting_title(payload)
            segs = _normalize_segments(payload)
            out: list[dict[str, Any]] = []
            for seg in segs:
                if speaker_fold and speaker_fold not in _fold_text(seg.get("speaker", "")):
                    continue
                hay = _fold_text(f"{seg.get('speaker', '')} {seg['text']}")
                if not all(term in hay for term in q_terms):
                    continue
                seg_id = seg.get("segment_id") or ""
                hit: dict[str, Any] = {
                    "meeting_id": mid,
                    "meeting_title": title,
                    "segment_index": seg["index"],
                    "start_ms": seg["start_ms"],
                    "end_ms": seg["end_ms"],
                    "text": seg["text"][:400],
                    "url": _segment_url(mid, seg_id),
                }
                if seg_id:
                    hit["segment_id"] = seg_id
                if seg.get("speaker"):
                    hit["speaker"] = seg["speaker"]
                out.append(hit)
                if len(out) >= cap:
                    break
            return out

        if meeting_id is not None:
            payload = fetch_meeting_json(
                base, subject, meeting_id, f"/transcripts/by-id/{meeting_id}", workspace_ids=workspace_ids,
            )
            if not isinstance(payload, dict) or _is_erased(payload):
                raise HTTPException(404, "Meeting transcript unavailable.")
            found = _scan_segments(meeting_id, payload, "", probe_cap)
            truncated = len(found) > limit
            hits = found[:limit]
            return {
                "query": q_clean,
                "meeting_id": meeting_id,
                "total_hits": len(hits),
                "hits": hits,
                "truncated": truncated,
            }

        deadline = time.monotonic() + _SEARCH_WALL_BUDGET_SEC
        # Fetch non-erased accessible meetings so we can (a) drop erased FTS hits,
        # (b) enrich FTS hits with meeting_title, and (c) scan live + shared meetings too!
        try:
            accessible = _fetch_accessible_meetings(subject, workspace_ids)
        except HTTPException:
            accessible = []
        accessible_by_id = {int(r["id"]): r for r in accessible if isinstance(r.get("id"), int)}
        accessible.sort(
            key=lambda r: (
                1 if _clean_text(r.get("status"), max_len=40).lower() in _ACTIVE_STATUSES else 0,
                (_meeting_event_dt(r).timestamp() if _meeting_event_dt(r) is not None else 0.0),
                int(r.get("id") or 0),
            ),
            reverse=True,
        )

        merged: list[dict[str, Any]] = []
        seen_keys: set[tuple[int, int, str]] = set()
        scan_cut_short = False

        def _append_hit(hit: dict[str, Any]) -> bool:
            key = (int(hit["meeting_id"]), int(hit["start_ms"]), _fold_text(hit["text"][:80]))
            if key in seen_keys:
                return False
            seen_keys.add(key)
            merged.append(hit)
            return True

        # 1. Fast Postgres FTS over durable owned transcripts (cross-checked against non-erased map).
        fts_limit = min(100, max(probe_cap * 2, probe_cap * 4 if speaker_fold else probe_cap * 2))
        fts_matched_any = False
        try:
            qs = urlencode({"q": q_clean, "limit": fts_limit})
            fts_payload = fetch_meeting_json(base, subject, 0, f"/transcripts/search?{qs}")
            raw_hits = fts_payload.get("hits") if isinstance(fts_payload, dict) else []
            if isinstance(raw_hits, list):
                for h in raw_hits:
                    if not isinstance(h, dict):
                        continue
                    mid = h.get("meeting_db_id")
                    if isinstance(mid, bool) or not isinstance(mid, int) or mid <= 0:
                        continue
                    row_meta = accessible_by_id.get(mid)
                    if accessible_by_id and row_meta is None:
                        # Meeting absent from accessible non-erased list (e.g. pending erasure or revoked).
                        try:
                            chk = fetch_meeting_json(base, subject, mid, f"/meetings/{mid}", workspace_ids=workspace_ids)
                            if not isinstance(chk, dict) or _is_erased(chk):
                                continue
                            row_meta = chk
                        except HTTPException:
                            continue
                    sp = _clean_text(h.get("speaker"), max_len=120)
                    if speaker_fold and speaker_fold not in _fold_text(sp):
                        continue
                    start_ms = _safe_seconds_to_ms(h.get("start"))
                    if start_ms is None:
                        start_ms = 0
                    end_ms = _safe_seconds_to_ms(h.get("end"))
                    if end_ms is None:
                        end_ms = start_ms
                    text = _clean_text(h.get("text"), max_len=400)
                    if not text:
                        continue
                    hit: dict[str, Any] = {
                        "meeting_id": mid,
                        "start_ms": start_ms,
                        "end_ms": end_ms,
                        "text": text,
                        "url": f"/meetings/{mid}",
                    }
                    if row_meta is not None:
                        hit["meeting_title"] = _meeting_title(row_meta)
                    if sp:
                        hit["speaker"] = sp
                    if _append_hit(hit):
                        fts_matched_any = True
                        if len(merged) >= probe_cap:
                            break
        except HTTPException:
            pass

        # 2. Always scan live + shared-workspace meetings (which Postgres owner-only FTS cannot see),
        #    and also scan recent owned meetings if FTS returned nothing or couldn't fill the limit (e.g. Vietnamese / speaker filter).
        scan_candidates: list[dict[str, Any]] = []
        for row in accessible:
            st = _clean_text(row.get("status"), max_len=40).lower()
            is_live_or_shared = bool(row.get("shared")) or st in _ACTIVE_STATUSES
            if is_live_or_shared or not fts_matched_any or (speaker_fold and len(merged) < probe_cap):
                scan_candidates.append(row)

        if len(scan_candidates) > _MAX_FALLBACK_SCAN_MEETINGS:
            scan_cut_short = True
        for row in scan_candidates[:_MAX_FALLBACK_SCAN_MEETINGS]:
            if len(merged) >= probe_cap:
                break
            if time.monotonic() >= deadline:
                scan_cut_short = True
                break
            mid = int(row["id"])
            try:
                payload = fetch_meeting_json(base, subject, mid, f"/transcripts/by-id/{mid}", workspace_ids=workspace_ids)
            except HTTPException:
                continue
            if not isinstance(payload, dict) or _is_erased(payload):
                continue
            remaining = probe_cap - len(merged)
            for m in _scan_segments(mid, payload, _meeting_title(row), remaining):
                _append_hit(m)
                if len(merged) >= probe_cap:
                    break

        truncated = len(merged) > limit or scan_cut_short
        hits = merged[:limit]
        return {
            "query": q_clean,
            "total_hits": len(hits),
            "hits": hits,
            "truncated": truncated,
        }

    @router.get("/{meeting_id}/summary")
    def worker_meeting_summary(
        request: Request,
        meeting_id: int,
        include_live_state: bool = Query(False),
        timezone: str = Query("UTC"),
    ) -> dict[str, Any]:
        if meeting_id <= 0:
            raise HTTPException(400, "meeting_id must be a positive integer.")
        subject, workspace_ids = _authenticate(request)
        tz = _resolve_tz(timezone)
        base = (get_meeting_api_url() or "").strip()
        if not base:
            raise HTTPException(503, "Meeting service is not configured.")
        row = fetch_meeting_json(base, subject, meeting_id, f"/meetings/{meeting_id}", workspace_ids=workspace_ids)
        if not isinstance(row, dict) or _is_erased(row):
            raise HTTPException(404, "Meeting not found.")
        data = row.get("data") if isinstance(row.get("data"), dict) else {}
        has_summary = bool(
            (isinstance(data.get("summary"), str) and data["summary"].strip())
            or _extract_fallback_summary(data)
        )
        need_live = include_live_state or not has_summary
        live_state: Optional[dict[str, Any]] = None
        if need_live:
            try:
                st = fetch_meeting_json(
                    base, subject, meeting_id, f"/transcripts/by-id/{meeting_id}/state", workspace_ids=workspace_ids,
                )
                if isinstance(st, dict):
                    live_state = st
            except HTTPException:
                live_state = None
        summary = _project_summary(row, live_state=live_state)
        summary["timezone"] = tz.key
        _attach_local_times(summary, row, tz)
        return summary

    @router.get("/{meeting_id}/transcript-window")
    def worker_transcript_window(
        request: Request,
        meeting_id: int,
        segment_id: str = Query(""),
        around_ms: Optional[int] = Query(None, ge=0),
        start_index: Optional[int] = Query(None, ge=0),
        window: int = Query(20, ge=1, le=_MAX_WINDOW),
    ) -> dict[str, Any]:
        if meeting_id <= 0:
            raise HTTPException(400, "meeting_id must be a positive integer.")
        subject, workspace_ids = _authenticate(request)
        base = (get_meeting_api_url() or "").strip()
        if not base:
            raise HTTPException(503, "Meeting service is not configured.")
        payload = fetch_meeting_json(
            base, subject, meeting_id, f"/transcripts/by-id/{meeting_id}", workspace_ids=workspace_ids,
        )
        if not isinstance(payload, dict) or _is_erased(payload):
            raise HTTPException(404, "Meeting transcript unavailable.")

        title = _meeting_title(payload)
        segs = _normalize_segments(payload)
        total = len(segs)
        if total == 0:
            return {
                "meeting_id": meeting_id,
                "title": title,
                "url": f"/meetings/{meeting_id}",
                "total_segments": 0,
                "window_start": 0,
                "window_end": 0,
                "has_more": False,
                "segments": [],
            }

        anchor_idx: Optional[int] = None
        seg_id_clean = segment_id.strip()
        if seg_id_clean:
            for idx, seg in enumerate(segs):
                if seg.get("segment_id") == seg_id_clean:
                    anchor_idx = idx
                    break
            if anchor_idx is None:
                raise HTTPException(404, f"Segment '{seg_id_clean[:80]}' not found in meeting {meeting_id}.")
        elif around_ms is not None:
            target_ms = int(around_ms)
            epoch_samples = [s["start_ms"] for s in segs if s["start_ms"] > 1_000_000_000_000]
            transcript_is_epoch = bool(epoch_samples)
            start_dt = _parse_iso_dt(payload.get("start_time"))
            if transcript_is_epoch and target_ms < 86_400_000:
                # Relative offset against an epoch-ms transcript -> anchor to start_time or earliest epoch segment.
                base_ms = int(start_dt.timestamp() * 1000) if start_dt is not None else min(epoch_samples)
                target_ms = base_ms + target_ms
            elif not transcript_is_epoch and target_ms > 1_000_000_000_000 and start_dt is not None:
                # Epoch ms against a relative-offset transcript -> subtract meeting start_time.
                target_ms = max(0, target_ms - int(start_dt.timestamp() * 1000))
            if transcript_is_epoch:
                # Ignore zero-placeholder segments when matching against epoch timestamps.
                candidates = [i for i, s in enumerate(segs) if s["start_ms"] > 1_000_000_000_000] or list(range(total))
            else:
                candidates = list(range(total))
            anchor_idx = min(candidates, key=lambda i: abs(segs[i]["start_ms"] - target_ms))

        if anchor_idx is not None:
            half = window // 2
            win_start = max(0, anchor_idx - half)
            win_end = min(total, win_start + window)
            win_start = max(0, win_end - window)
        else:
            win_start = min(total, start_index or 0)
            win_end = min(total, win_start + window)

        return {
            "meeting_id": meeting_id,
            "title": title,
            "url": f"/meetings/{meeting_id}",
            "total_segments": total,
            "window_start": win_start,
            "window_end": win_end,
            "has_more": win_end < total,
            "segments": segs[win_start:win_end],
        }

    return router


def _project_worker_routine(card: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {
        "id": _clean_text(card.get("id"), max_len=80),
        "name": _clean_text(card.get("name"), max_len=160),
        "routine_name": _clean_text(card.get("routine_name") or card.get("name"), max_len=120),
        "cron": _clean_text(card.get("cron"), max_len=80),
        "timezone": _clean_text(card.get("timezone") or "UTC", max_len=64) or "UTC",
        "enabled": bool(card.get("enabled", True)),
        "editable": bool(card.get("editable", False)),
    }
    prompt_text = _clean_text(card.get("prompt") or card.get("plan_summary"), max_len=600)
    if prompt_text:
        out["prompt"] = prompt_text
    status = _clean_text(card.get("status"), max_len=40)
    if status:
        out["status"] = status
    elif not out["enabled"]:
        out["status"] = "disabled"
    ws_label = _clean_text(card.get("workspace_label") or card.get("workspace"), max_len=80)
    if ws_label:
        out["workspace"] = ws_label
    next_run = card.get("next_run")
    if isinstance(next_run, (int, float)) and not isinstance(next_run, bool) and math.isfinite(float(next_run)):
        out["next_run"] = int(round(float(next_run)))
    return out


def build_worker_routine_router(
    *,
    get_signing_key: Callable[[], str],
    get_scheduler: Callable[[], Any],
    get_invocations_url: Callable[[], str],
    get_workspaces_dir: Callable[[], Path],
    get_s3_store: Optional[Callable[[], Any]] = None,
) -> APIRouter:
    """Create the internal authenticated ``/internal/worker/routines`` FastAPI router.

    Enforces verified HS256 dispatch token authentication, rejects gateway-proxied calls,
    forbids recursive routine mutations from ``schedule:*`` triggers, and coordinates S3
    workspace sync + durable runtime scheduler reconciliation.
    """
    router = APIRouter(prefix="/internal/worker/routines", include_in_schema=False)

    def _authenticate(request: Request, *, require_user_launcher: bool = False) -> str:
        if request.headers.get("x-gateway-verified"):
            raise HTTPException(403, "Worker Routine Bridge is not accessible through the public gateway.")
        auth = (request.headers.get("authorization") or "").strip()
        if not auth.lower().startswith("bearer "):
            raise HTTPException(401, "Missing Bearer worker identity token.")
        token = auth[7:].strip()
        claims = verify_dispatch_token(token, get_signing_key())
        if require_user_launcher:
            lch = str(claims.get("lch") or "")
            if not lch.startswith("user:"):
                raise HTTPException(403, "Routine mutations are allowed only from interactive user turns.")
        return str(claims["sub"]).strip()

    def _require_scheduler() -> tuple[Any, str]:
        sched = get_scheduler()
        inv_url = (get_invocations_url() or "").strip()
        if sched is None or not inv_url:
            raise HTTPException(503, "Routine scheduler is not configured for this deployment.")
        return sched, inv_url

    def _sync_s3_read(subject: str) -> None:
        if get_s3_store is None:
            return
        store = get_s3_store()
        if store is None or not subject.isdecimal():
            return
        try:
            store.sync_subject_workspaces(subject, force=False)
        except Exception as exc:  # noqa: BLE001
            logger.warning("worker routine bridge S3 read sync failed for subject=%s: %s", subject, type(exc).__name__)

    def _push_s3_strict(subject: str) -> None:
        if get_s3_store is None:
            return
        store = get_s3_store()
        if store is None or not subject.isdecimal():
            return
        root = get_workspaces_dir()
        try:
            store.push_if_changed(root / subject, actor=subject, protect_policy=False)
            att_dir = root / "_attached" / subject
            if att_dir.is_dir():
                for slot in sorted(att_dir.iterdir()):
                    if slot.is_dir() and not slot.is_symlink() and not slot.name.startswith("."):
                        store.push_if_changed(slot, actor=subject, protect_policy=False)
        except Exception as exc:  # noqa: BLE001
            logger.exception("worker routine bridge S3 push failed for subject=%s", subject)
            raise HTTPException(503, "Failed to persist routine changes to workspace storage; retry shortly.") from exc

    @contextmanager
    def _locked_s3_write(subject: str):
        store = get_s3_store() if get_s3_store is not None else None
        if store is None or not subject.isdecimal():
            yield
            return
        try:
            with store.distributed_lock(f"subject:{subject}"):
                try:
                    store.sync_subject_workspaces(subject, force=True)
                except Exception as exc:  # noqa: BLE001
                    logger.exception("worker routine bridge S3 pre-sync failed for subject=%s", subject)
                    raise HTTPException(503, "Workspace storage is temporarily unavailable; retry shortly.") from exc
                yield
        except WorkspaceBusyError as exc:
            raise HTTPException(503, "Workspace is busy with another write; retry shortly.") from exc

    @router.get("")
    def worker_list_routines(
        request: Request,
        status: Literal["all", "enabled", "disabled"] = Query("all"),
    ) -> dict[str, Any]:
        subject = _authenticate(request, require_user_launcher=False)
        sched = get_scheduler()
        if sched is None:
            return {"total": 0, "routines": [], "scheduler_configured": False}
        _sync_s3_read(subject)
        cards = workspace_routines_mod.routine_cards_for_subject(
            subject,
            jobs=sched.list_jobs(limit=1000),
            workspaces_dir=get_workspaces_dir(),
        )
        flt = status.strip().lower()
        out: list[dict[str, Any]] = []
        for card in cards:
            proj = _project_worker_routine(card)
            if flt == "enabled" and not proj["enabled"]:
                continue
            if flt == "disabled" and proj["enabled"]:
                continue
            out.append(proj)
        return {
            "total": len(out),
            "routines": out[:50],
            "truncated": len(out) > 50,
            "scheduler_configured": True,
        }

    @router.post("", status_code=201)
    def worker_create_routine(
        request: Request,
        body: dict[str, Any] = Body(...),
    ) -> dict[str, Any]:
        subject = _authenticate(request, require_user_launcher=True)
        sched, inv_url = _require_scheduler()
        if not isinstance(body, dict):
            raise HTTPException(400, "Invalid routine payload.")
        name = _clean_text(body.get("name"), max_len=120)
        cron = _clean_text(body.get("cron"), max_len=80)
        prompt = str(body.get("prompt") or "").strip()
        tz_name = _clean_text(body.get("timezone") or "Asia/Ho_Chi_Minh", max_len=64) or "Asia/Ho_Chi_Minh"
        if not name or not cron or not prompt:
            raise HTTPException(400, "name, cron, and prompt are required.")
        if len(prompt) > 8000:
            raise HTTPException(400, "prompt is too long (max 8000 chars).")
        try:
            ZoneInfo(tz_name)
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise HTTPException(400, f"Invalid IANA timezone: {tz_name}") from exc

        with _locked_s3_write(subject):
            try:
                routine = routines_mod.make_routine(
                    subject=subject,
                    name=name,
                    cron=cron,
                    prompt=prompt,
                    timezone=tz_name,
                )
                saved = workspace_routines_mod.create_workspace_routine(
                    routine,
                    scheduler=sched,
                    invocations_url=inv_url,
                    workspaces_dir=get_workspaces_dir(),
                )
            except HTTPException:
                raise
            except FileExistsError as exc:
                raise HTTPException(409, str(exc)) from exc
            except (ValueError, ValidationError) as exc:
                raise HTTPException(400, str(getattr(exc, "message", exc))) from exc
            except WorkspaceBusyError as exc:
                raise HTTPException(503, "Workspace is busy with another write; retry shortly.") from exc
            except Exception as exc:  # noqa: BLE001
                logger.exception("worker routine create failed for subject=%s", subject)
                raise HTTPException(503, "Routine scheduler or storage failed; retry shortly.") from exc
            _push_s3_strict(subject)
        return {
            "action": "created",
            "id": saved["id"],
            "name": name,
            "cron": cron,
            "timezone": tz_name,
            "prompt": prompt[:600],
            "enabled": True,
            "scheduled": bool(saved.get("scheduled", True)),
            "path": saved.get("path", ""),
        }

    @router.patch("/{routine_id}")
    def worker_update_routine(
        request: Request,
        routine_id: str,
        body: dict[str, Any] = Body(...),
    ) -> dict[str, Any]:
        subject = _authenticate(request, require_user_launcher=True)
        sched, inv_url = _require_scheduler()
        rid = routine_id.strip()
        if not rid or "/" in rid or "\\" in rid or rid in {".", ".."}:
            raise HTTPException(400, "Invalid routine_id.")
        if not isinstance(body, dict):
            raise HTTPException(400, "Invalid update payload.")
        changes: dict[str, Any] = {}
        if "name" in body and body["name"] is not None:
            clean_name = _clean_text(body["name"], max_len=120)
            if not clean_name:
                raise HTTPException(400, "name cannot be empty.")
            changes["name"] = clean_name
        if "cron" in body and body["cron"] is not None:
            clean_cron = _clean_text(body["cron"], max_len=80)
            if not clean_cron or not workspace_routines_mod._valid_cron(clean_cron):
                raise HTTPException(400, "cron must be a valid 5-field cron expression.")
            changes["cron"] = clean_cron
        if "timezone" in body and body["timezone"] is not None:
            clean_tz = _clean_text(body["timezone"], max_len=64)
            if not clean_tz:
                raise HTTPException(400, "timezone cannot be empty.")
            try:
                ZoneInfo(clean_tz)
            except (ZoneInfoNotFoundError, ValueError) as exc:
                raise HTTPException(400, f"Invalid IANA timezone: {clean_tz}") from exc
            changes["timezone"] = clean_tz
        if "prompt" in body and body["prompt"] is not None:
            clean_prompt = str(body["prompt"]).strip()
            if not clean_prompt or len(clean_prompt) > 8000:
                raise HTTPException(400, "prompt must be 1..8000 chars.")
            changes["prompt"] = clean_prompt
        if "enabled" in body and body["enabled"] is not None:
            if not isinstance(body["enabled"], bool):
                raise HTTPException(400, "enabled must be a boolean.")
            changes["enabled"] = body["enabled"]
        if not changes:
            raise HTTPException(400, "Provide at least one field to update (name, cron, timezone, prompt, enabled).")

        with _locked_s3_write(subject):
            try:
                workspace_routines_mod.mutate_routine_file(
                    subject,
                    rid,
                    scheduler=sched,
                    invocations_url=inv_url,
                    workspaces_dir=get_workspaces_dir(),
                    changes=changes,
                )
            except FileNotFoundError as exc:
                raise HTTPException(404, "Unknown routine.") from exc
            except FileExistsError as exc:
                raise HTTPException(409, str(exc)) from exc
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
            except WorkspaceBusyError as exc:
                raise HTTPException(503, "Workspace is busy with another write; retry shortly.") from exc
            except OSError as exc:
                logger.exception("worker routine update I/O error for subject=%s rid=%s", subject, rid)
                raise HTTPException(503, "Routine storage temporarily unavailable.") from exc
            _push_s3_strict(subject)

            # Read back canonical updated routine state
            cards = workspace_routines_mod.routine_cards_for_subject(
                subject,
                jobs=sched.list_jobs(limit=1000),
                workspaces_dir=get_workspaces_dir(),
            )
        updated_card = next(
            (c for c in cards if c.get("id") == rid or c.get("routine_name") == rid),
            None,
        )
        proj = _project_worker_routine(updated_card) if updated_card else {"id": rid, **changes}
        proj["action"] = "updated"
        proj["changed_fields"] = sorted(changes.keys())
        return proj

    @router.delete("/{routine_id}")
    def worker_delete_routine(
        request: Request,
        routine_id: str,
    ) -> dict[str, Any]:
        subject = _authenticate(request, require_user_launcher=True)
        sched, inv_url = _require_scheduler()
        rid = routine_id.strip()
        if not rid or "/" in rid or "\\" in rid or rid in {".", ".."}:
            raise HTTPException(400, "Invalid routine_id.")

        with _locked_s3_write(subject):
            existing_cards = workspace_routines_mod.routine_cards_for_subject(
                subject,
                jobs=sched.list_jobs(limit=1000),
                workspaces_dir=get_workspaces_dir(),
            )
            matched_card = next(
                (c for c in existing_cards if c.get("id") == rid or c.get("routine_name") == rid),
                None,
            )
            canonical_id = _clean_text((matched_card or {}).get("id"), max_len=80) or rid
            display_name = _clean_text((matched_card or {}).get("name"), max_len=160) or canonical_id

            deleted_file = False
            try:
                workspace_routines_mod.mutate_routine_file(
                    subject,
                    rid,
                    delete=True,
                    scheduler=sched,
                    invocations_url=inv_url,
                    workspaces_dir=get_workspaces_dir(),
                )
                deleted_file = True
            except FileNotFoundError:
                deleted_file = False
            except FileExistsError as exc:
                raise HTTPException(409, str(exc)) from exc
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
            except WorkspaceBusyError as exc:
                raise HTTPException(503, "Workspace is busy with another write; retry shortly.") from exc
            except OSError as exc:
                logger.exception("worker routine delete I/O error for subject=%s rid=%s", subject, rid)
                raise HTTPException(503, "Routine storage temporarily unavailable.") from exc

            if deleted_file:
                _push_s3_strict(subject)
                return {"action": "deleted", "ok": True, "id": canonical_id, "name": display_name}

            found = False
            for job in sched.list_jobs(limit=1000):
                meta = job.get("metadata") or {}
                if meta.get("routine_id") == rid and meta.get("owner") == subject:
                    if not matched_card:
                        display_name = _clean_text(meta.get("routine_name") or job.get("name"), max_len=160) or canonical_id
                    sched.cancel_job(job["job_id"])
                    found = True
            if found:
                return {"action": "deleted", "ok": True, "id": canonical_id, "name": display_name}
            raise HTTPException(404, "Unknown routine.")

    return router
