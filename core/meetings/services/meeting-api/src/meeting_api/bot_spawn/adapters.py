"""Production adapters — the real ``MeetingRepo`` (SQLAlchemy) + ``RuntimeClient`` (runtime.v1 HTTP).

Thin translations of the ports to the concrete clients, exactly as the parent's
``meetings.request_bot`` did (SQLAlchemy INSERTs for the meeting + session; an httpx POST to the
runtime kernel's ``POST /workloads``). They carry NO test logic.

Heavy imports (SQLAlchemy, httpx) are LAZY (inside the methods / ``build_production_router``) so the
package can be imported and unit-tested with the in-memory fakes without those runtime deps in the
gate venv — which is why ``pyproject.toml`` needs no ``greenlet`` pin.
"""
from __future__ import annotations

import os
from datetime import datetime, timezone
from typing import Optional, Sequence

from ..lifecycle.machine import dominant_completion_reason
from ..sessions import new_session
from .ports import (
    AUTH_POOL_ADVISORY_LOCK_KEY,
    AUTH_POOL_ADVISORY_LOCK_NS,
    AUTH_SESSION_QUARANTINE_REASONS,
    AUTH_SESSION_QUARANTINE_SECONDS,
    AUTH_USERDATA_ACTIVE_STATUSES,
    DuplicateMeeting,
    MaxBotsExceeded,
    MeetingStopped,
    QuotaExceeded,
    SpawnFailed,
    WorkloadUnknown,
    _archive_completion,
    _parse_utc_dt,
    _stopped_reopen_detail,
    evaluate_bot_userdata_pool,
    normalize_bot_userdata_pool,
    parse_bot_userdata_pool,
    reconcile_grace_for_status,
    select_bot_userdata_from_pool,
)


def _reason(resp) -> str:
    """The kernel's error reason from a non-201 runtime.v1 response — its ``{detail}`` (the sealed
    contract defines no error shape, so the API uses FastAPI's default), falling back to the raw body
    text. Lets the meeting-api 502 name WHY the spawn failed (e.g. the absent image) instead of a bare
    status code (#718)."""
    try:
        body = resp.json()
        if isinstance(body, dict) and body.get("detail"):
            return str(body["detail"])
    except Exception:  # noqa: BLE001 — a non-JSON error body falls back to text
        pass
    return (getattr(resp, "text", "") or "").strip() or f"HTTP {resp.status_code}"


def _iso_utc(dt) -> Optional[str]:
    """Serialize a datetime as an unambiguous UTC ISO-8601 string (``…Z``).

    The meeting time columns are naive but hold UTC (the DB session is UTC). Emitting a bare
    ``isoformat()`` yields a zone-less string that a browser's ``new Date()`` parses as LOCAL —
    so the value renders offset by the viewer's UTC offset. Stamping UTC makes clients localize it.
    """
    if dt is None:
        return None
    aware = dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    return aware.isoformat().replace("+00:00", "Z")


def _row_to_dict(m) -> dict:
    return {
        "id": m.id,
        "user_id": m.user_id,
        "platform": m.platform,
        "native_meeting_id": m.platform_specific_id,
        "platform_specific_id": m.platform_specific_id,
        "status": m.status,
        "bot_container_id": m.bot_container_id,
        "start_time": _iso_utc(m.start_time),
        "end_time": _iso_utc(m.end_time),
        "data": m.data if isinstance(m.data, dict) else {},
        "created_at": _iso_utc(m.created_at),
        "updated_at": _iso_utc(m.updated_at),
    }


class SqlAlchemyMeetingRepo:
    """``MeetingRepo`` over a SQLAlchemy-async ``session_factory`` (``meetings`` /
    ``meeting_sessions`` tables). Carve of the parent ``meetings.request_bot`` DB ops."""

    def __init__(self, session_factory):
        self._session_factory = session_factory
        self._quarantine_cleared_at: dict[str, datetime] = {}
        self._sticky_quarantines: dict[str, datetime] = {}

    async def _query_pool_state(
        self,
        db,
        pool: list[str],
        *,
        exclude_meeting_id: Optional[int] = None,
    ) -> tuple[dict[str, dict], dict[str, dict]]:
        """Read active leases and most-recent terminal outcomes for ``pool`` inside ``db``'s txn."""
        from sqlalchemy import func, or_, select

        from ..sessions.models import Meeting

        path_expr = Meeting.data["auth_userdata_path"].astext
        # Use JSONB containment (@>) so Postgres can leverage the meetings GIN index
        # (ix_meeting_data_gin) instead of sequentially scanning historical rows while holding
        # the global pool advisory lock.
        pool_match = or_(*(Meeting.data.contains({"auth_userdata_path": p}) for p in pool))
        active_stmt = (
            select(
                Meeting.id,
                Meeting.status,
                path_expr.label("userdata_path"),
            )
            .where(
                Meeting.status.in_(AUTH_USERDATA_ACTIVE_STATUSES),
                pool_match,
            )
            .order_by(Meeting.created_at.desc(), Meeting.id.desc())
        )
        if exclude_meeting_id is not None:
            active_stmt = active_stmt.where(Meeting.id != exclude_meeting_id)
        active_by_path: dict[str, dict] = {}
        for mid, status, upath in (await db.execute(active_stmt)).all():
            if upath and upath not in active_by_path:
                active_by_path[upath] = {"id": mid, "status": status}

        ended_expr = func.coalesce(Meeting.end_time, Meeting.updated_at, Meeting.created_at)
        terminal_stmt = (
            select(
                Meeting.id,
                path_expr.label("userdata_path"),
                Meeting.data["completion_reason"].astext.label("completion_reason"),
                ended_expr.label("ended_at"),
            )
            .distinct(path_expr)
            .where(
                Meeting.status.in_(("completed", "failed")),
                pool_match,
            )
            .order_by(path_expr, ended_expr.desc(), Meeting.id.desc())
        )
        last_terminal_by_path: dict[str, dict] = {}
        for mid, upath, reason, ended_at in (await db.execute(terminal_stmt)).all():
            if upath and upath not in last_terminal_by_path:
                last_terminal_by_path[upath] = {
                    "meeting_id": mid,
                    "completion_reason": reason,
                    "ended_at": ended_at,
                }
        return active_by_path, last_terminal_by_path

    async def list_bot_account_pool_status(
        self,
        pool: Sequence[str],
        *,
        now: Optional[datetime] = None,
        quarantine_seconds: float = AUTH_SESSION_QUARANTINE_SECONDS,
    ) -> list[dict]:
        normalized = normalize_bot_userdata_pool(pool)
        if not normalized:
            return []
        async with self._session_factory() as db:
            active_by_path, last_terminal_by_path = await self._query_pool_state(db, normalized)
        return evaluate_bot_userdata_pool(
            normalized,
            active_by_path=active_by_path,
            last_terminal_by_path=last_terminal_by_path,
            quarantine_cleared_at=self._quarantine_cleared_at,
            sticky_quarantines=self._sticky_quarantines,
            now=now,
            quarantine_seconds=quarantine_seconds,
        )

    async def clear_bot_account_quarantine(
        self,
        pool: Sequence[str],
        prefix: Optional[str] = None,
        *,
        now: Optional[datetime] = None,
    ) -> list[str]:
        configured = normalize_bot_userdata_pool(pool)
        if prefix is not None:
            targets = parse_bot_userdata_pool(prefix)
            if not targets:
                raise ValueError("prefix must be a non-empty userdata prefix")
            unknown = [p for p in targets if p not in configured]
            if unknown:
                raise KeyError(f"unknown userdata prefix(es) not in configured pool: {', '.join(unknown)}")
        else:
            targets = configured
        if not targets:
            return []
        stamp = _parse_utc_dt(now) or datetime.now(timezone.utc)
        async with self._session_factory() as db:
            _, last_terminal_by_path = await self._query_pool_state(db, targets)
        for p in targets:
            watermark = stamp
            term_ended = _parse_utc_dt((last_terminal_by_path.get(p) or {}).get("ended_at"))
            if term_ended is not None and term_ended > watermark:
                watermark = term_ended
            sticky_ended = _parse_utc_dt(self._sticky_quarantines.pop(p, None))
            if sticky_ended is not None and sticky_ended > watermark:
                watermark = sticky_ended
            self._quarantine_cleared_at[p] = watermark
        return targets

    async def find_active(self, user_id, platform, native_meeting_id) -> Optional[dict]:
        from sqlalchemy import select

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            stmt = (
                select(Meeting)
                .where(
                    Meeting.user_id == user_id,
                    Meeting.platform == platform,
                    Meeting.platform_specific_id == native_meeting_id,
                    Meeting.status.in_(["requested", "joining", "awaiting_admission", "active"]),
                )
                .order_by(Meeting.created_at.desc())
            )
            m = (await db.execute(stmt)).scalars().first()
            return _row_to_dict(m) if m else None

    async def find_active_rows(self, user_id, platform, native_meeting_id) -> list:
        """Every non-terminal row for (user, platform, native), newest first — the user-stop's
        eviction set. ``stopping`` is included: it is still non-terminal, and the caller
        de-duplicates on ``data.stop_requested``, not on status."""
        from sqlalchemy import select

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            stmt = (
                select(Meeting)
                .where(
                    Meeting.user_id == user_id,
                    Meeting.platform == platform,
                    Meeting.platform_specific_id == native_meeting_id,
                    Meeting.status.notin_(("completed", "failed")),
                )
                .order_by(Meeting.created_at.desc(), Meeting.id.desc())
            )
            return [_row_to_dict(m) for m in (await db.execute(stmt)).scalars().all()]

    async def find_active_by_userdata(self, userdata_s3_path) -> Optional[dict]:
        from sqlalchemy import select

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            stmt = (
                select(Meeting)
                .where(
                    Meeting.status.in_(["requested", "joining", "awaiting_admission", "active", "stopping"]),
                    Meeting.data["auth_userdata_path"].astext == userdata_s3_path,
                )
                .order_by(Meeting.created_at.desc())
            )
            m = (await db.execute(stmt)).scalars().first()
            return _row_to_dict(m) if m else None

    async def find_latest(self, user_id, platform, native_meeting_id) -> Optional[dict]:
        from sqlalchemy import select

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            stmt = (
                select(Meeting)
                .where(
                    Meeting.user_id == user_id,
                    Meeting.platform == platform,
                    Meeting.platform_specific_id == native_meeting_id,
                )
                .order_by(Meeting.created_at.desc(), Meeting.id.desc())
            )
            m = (await db.execute(stmt)).scalars().first()
            return _row_to_dict(m) if m else None

    async def get_meeting(self, meeting_id) -> Optional[dict]:
        from sqlalchemy import select

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            m = (
                await db.execute(select(Meeting).where(Meeting.id == meeting_id))
            ).scalars().first()
            return _row_to_dict(m) if m else None

    async def reopen_meeting(
        self,
        *,
        meeting_id,
        data_patch=None,
        auth_userdata_pool: Optional[Sequence[str]] = None,
        quarantine_seconds: float = AUTH_SESSION_QUARANTINE_SECONDS,
    ) -> dict:
        from sqlalchemy import bindparam, select, text
        from sqlalchemy.orm.attributes import flag_modified

        from ..sessions.models import Meeting

        pool = normalize_bot_userdata_pool(auth_userdata_pool)
        async with self._session_factory() as db:
            # Strict lock ordering with create_meeting_guarded: take the global pool advisory lock
            # FIRST before locking any meeting row FOR UPDATE so concurrent spawns and reopens
            # never deadlock.
            if pool:
                await db.execute(
                    text("SELECT pg_advisory_xact_lock(:ns, :key)").bindparams(
                        bindparam("ns", AUTH_POOL_ADVISORY_LOCK_NS),
                        bindparam("key", AUTH_POOL_ADVISORY_LOCK_KEY),
                    )
                )
            m = (
                await db.execute(
                    select(Meeting).where(Meeting.id == meeting_id).with_for_update()
                )
            ).scalars().first()
            if m is None:
                raise DuplicateMeeting("Terminal meeting is no longer reusable")
            data = dict(m.data) if isinstance(m.data, dict) else {}
            # Last line of defense behind the service-level 409: a row the USER stopped is never
            # reopened in place, by any caller. Under the row lock, so a stop committing concurrently
            # is either visible here or lands on a row this txn has already moved.
            if data.get("stop_requested"):
                raise MeetingStopped(_stopped_reopen_detail(meeting_id))
            # The same last line of defense for deletion: a row whose artifacts are erased, or being
            # erased, is not reusable. Under the same lock, so a deletion committing concurrently is
            # either visible here or lands on a row this txn has already moved.
            deletion_pending = data.get("artifact_deletion") or any(
                r.get("deletion_pending") for r in (data.get("recordings") or [])
                if isinstance(r, dict)
            )
            if m.status not in ("completed", "failed") or deletion_pending:
                raise DuplicateMeeting("Terminal meeting is no longer reusable")
            next_retry = (data_patch or {}).get("auto_retry")
            if next_retry is not None:
                current_retry = data.get("auto_retry") or {}
                if (m.status != "failed" or current_retry.get("state") != "scheduled"
                        or current_retry.get("attempt") != next_retry.get("attempt", 0) - 1):
                    raise DuplicateMeeting("Automatic retry was cancelled or superseded")
            leased_userdata_path: Optional[str] = None
            if pool:
                # Evaluate BEFORE mutating m.status or archiving m's completion_reason so if this
                # row itself just failed with auth_session_missing, that prefix stays quarantined
                # and the reopened run fails over to another healthy prefix in the pool.
                active_by_path, last_terminal_by_path = await self._query_pool_state(
                    db, pool, exclude_meeting_id=meeting_id
                )
                leased_userdata_path = select_bot_userdata_from_pool(
                    pool,
                    active_by_path=active_by_path,
                    last_terminal_by_path=last_terminal_by_path,
                    quarantine_cleared_at=self._quarantine_cleared_at,
                    sticky_quarantines=self._sticky_quarantines,
                    quarantine_seconds=quarantine_seconds,
                )
            # Preserve the prior prefix's quarantine before overwriting auth_userdata_path so a
            # failover reopen does not erase the evidence that the old prefix died with
            # auth_session_missing.
            prior_path = data.get("auth_userdata_path")
            prior_reason = data.get("completion_reason")
            prior_ended = _parse_utc_dt(m.end_time or m.updated_at or m.created_at)
            m.status = "requested"
            m.end_time = None
            m.bot_container_id = None
            _archive_completion(data)
            for key, value in (data_patch or {}).items():
                if value is None:
                    data.pop(key, None)
                else:
                    data[key] = value
            if leased_userdata_path is not None:
                data["auth_userdata_path"] = leased_userdata_path
            m.data = data
            flag_modified(m, "data")
            # updated_at is set server-side by the column's onupdate=func.now() (main's pattern);
            # never write a tz-aware Python datetime into the naive column (asyncpg DataError).
            await db.commit()
            if (
                prior_path
                and prior_path != data.get("auth_userdata_path")
                and prior_reason in AUTH_SESSION_QUARANTINE_REASONS
                and prior_ended is not None
            ):
                existing_sticky = self._sticky_quarantines.get(prior_path)
                if existing_sticky is None or prior_ended > existing_sticky:
                    self._sticky_quarantines[prior_path] = prior_ended
            await db.refresh(m)
            return _row_to_dict(m)

    async def get_status_by_session(self, *, session_uid) -> Optional[str]:
        from sqlalchemy import select

        from ..sessions.models import Meeting, MeetingSession

        async with self._session_factory() as db:
            sess = (
                await db.execute(select(MeetingSession).where(MeetingSession.session_uid == session_uid))
            ).scalars().first()
            if sess is None:
                return None
            status = (
                await db.execute(select(Meeting.status).where(Meeting.id == sess.meeting_id))
            ).scalars().first()
            return status

    async def get_lifecycle_state_by_session(self, *, session_uid) -> Optional[dict]:
        from sqlalchemy import select

        from ..sessions.models import Meeting, MeetingSession

        async with self._session_factory() as db:
            row = (
                await db.execute(
                    select(Meeting.status, Meeting.data)
                    .join(MeetingSession, MeetingSession.meeting_id == Meeting.id)
                    .where(MeetingSession.session_uid == session_uid)
                )
            ).first()
            if row is None:
                return None
            return {
                "status": row.status,
                "data": dict(row.data) if isinstance(row.data, dict) else {},
            }

    async def find_by_container(self, *, bot_container_id) -> Optional[dict]:
        """The meeting + latest session for a workload id — used by the runtime callback (CC5) to drive a
        synthetic ``failed`` for a workload that died before the bot reported. ``{meeting_id, status,
        session_uid, stop_requested}`` or ``None``.

        ``stop_requested`` carries the user's intent so the synthetic terminal can tell a bot the USER
        abandoned from one that timed out on its own — the two earn different completion reasons, and
        only the latter may be retried."""
        from sqlalchemy import select

        from ..sessions.models import Meeting, MeetingSession

        async with self._session_factory() as db:
            row = (
                await db.execute(
                    select(Meeting.id, Meeting.status, Meeting.data).where(
                        Meeting.bot_container_id == bot_container_id
                    )
                )
            ).first()
            if row is None:
                return None
            mid, status, data = row
            sid = (
                await db.execute(
                    select(MeetingSession.session_uid)
                    .where(MeetingSession.meeting_id == mid)
                    .order_by(MeetingSession.id.desc())
                )
            ).scalars().first()
            return {
                "meeting_id": mid,
                "status": status,
                "session_uid": sid,
                "stop_requested": bool((data or {}).get("stop_requested")),
            }

    async def update_meeting_status(
        self, *, session_uid, status, completion_reason=None, failure_stage=None, data=None
    ) -> None:
        from sqlalchemy import select
        from sqlalchemy.orm.attributes import flag_modified

        from ..sessions.models import Meeting, MeetingSession

        async with self._session_factory() as db:
            sess = (
                await db.execute(select(MeetingSession).where(MeetingSession.session_uid == session_uid))
            ).scalars().first()
            if sess is None:
                return  # unknown session (e.g. a self-host bot) — nothing to persist
            m = (
                await db.execute(select(Meeting).where(Meeting.id == sess.meeting_id).with_for_update())
                # FOR UPDATE: db-writer/recordings/docs all lock before read-modify-write of data
                # JSONB; without it a concurrent db-writer merge commit is clobbered (#53 review).
            ).scalars().first()
            if m is None:
                return
            previous_status = m.status
            m.status = status
            merged = dict(m.data) if isinstance(m.data, dict) else {}
            if completion_reason is not None:
                merged["completion_reason"] = completion_reason
            if failure_stage is not None:
                merged["failure_stage"] = failure_stage
            for k, v in (data or {}).items():
                merged[k] = v
            from ..lifecycle.retry import persist_retry_transition
            persist_retry_transition(merged, previous_status, status)
            if status in ("completed", "failed"):
                # Delivery marker (#807): `completed` alone means "the bot exited cleanly" — it says
                # nothing about whether a transcript exists. Persisting the segment count at the
                # terminal transition makes completed-but-empty meetings (roughly half of hosted
                # completions) queryable and alertable instead of indistinguishable from successes.
                from sqlalchemy import func as _func

                from ..sessions.models import Transcription

                merged["segments_captured"] = (
                    await db.execute(
                        select(_func.count()).select_from(Transcription).where(Transcription.meeting_id == m.id)
                    )
                ).scalar() or 0
            m.data = merged
            flag_modified(m, "data")
            # Naive UTC into the naive time columns (tz-aware → asyncpg DataError, per set_bot_container).
            now = datetime.now(timezone.utc).replace(tzinfo=None)
            if status == "active" and m.start_time is None:
                m.start_time = now
            if status in ("completed", "failed") and m.end_time is None:
                m.end_time = now
            await db.commit()
            # Refresh BEFORE _row_to_dict: `updated_at` has a server-side onupdate, so it is expired
            # post-commit; reading it in _row_to_dict would trigger implicit async IO (MissingGreenlet).
            # The other write adapters (create_meeting/set_bot_container/reopen) follow the same pattern.
            await db.refresh(m)
            # Return the updated row so the lifecycle callback can deliver the per-user webhook from
            # meeting.data (and the stop route gets a clean dict) without a second query.
            return _row_to_dict(m)

    async def count_active_bots(self, *, user_id, exclude_meeting_id=None) -> int:
        from sqlalchemy import func, select

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            stmt = (
                select(func.count())
                .select_from(Meeting)
                .where(
                    Meeting.user_id == user_id,
                    Meeting.status.in_(["requested", "joining", "awaiting_admission", "active"]),
                    Meeting.platform != "browser_session",  # infra excluded (parent meetings.py:1091)
                )
            )
            if exclude_meeting_id is not None:
                stmt = stmt.where(Meeting.id != exclude_meeting_id)
            return int((await db.execute(stmt)).scalar() or 0)

    async def list_stale_stopping(
        self, *, older_than_seconds: float
    ) -> list[tuple[int, str, Optional[str]]]:
        """Meetings stuck in ``stopping`` longer than ``older_than_seconds`` — with their latest
        session_uid AND ``bot_container_id``. The stop-reconcile backstop completes these (the bot was
        told to leave but never sent its own terminal callback) AND kills the workload (CC6), since an
        ACTIVE bot that missed the fire-and-forget leave is an orphan until torn down. Returns
        ``[(meeting_id, session_uid, bot_container_id), …]`` (bot_container_id may be ``None``)."""
        from datetime import datetime, timezone

        from sqlalchemy import select

        from ..sessions.models import Meeting, MeetingSession

        async with self._session_factory() as db:
            rows = (
                await db.execute(
                    select(Meeting.id, Meeting.updated_at, MeetingSession.session_uid,
                           Meeting.bot_container_id)
                    .join(MeetingSession, MeetingSession.meeting_id == Meeting.id)
                    .where(Meeting.status == "stopping")
                    .order_by(MeetingSession.id.desc())
                )
            ).all()
        now = datetime.now(timezone.utc)
        out: dict[int, tuple[str, Optional[str]]] = {}
        for mid, upd, sid, bcid in rows:
            if mid in out or upd is None or not sid:
                continue
            u = upd if upd.tzinfo else upd.replace(tzinfo=timezone.utc)
            if (now - u).total_seconds() >= older_than_seconds:
                out[mid] = (sid, bcid)
        return [(mid, sid, bcid) for mid, (sid, bcid) in out.items()]

    async def list_stale_nonterminal(
        self, *, stop_grace: float, active_grace: float, preactive_grace: Optional[float] = None
    ) -> list[tuple[int, str, str, Optional[str], bool]]:
        """Meetings stuck in ANY non-terminal status whose row has gone quiet past its grace window —
        a bot that exited (or vanished) without ever sending its terminal lifecycle callback leaves the
        row hung here forever. ``updated_at`` is bumped on every status change AND on segment/heartbeat
        persistence. NOTE: for a LIVE status (`active`/`needs_help`) ``updated_at`` staleness is a
        CANDIDATE signal only — the sweep additionally gates the active-reap on runtime workload
        liveness (see ``reconcile.py``), because a silent-but-live bot stops bumping ``updated_at``.

        Per-row window: ``stopping`` uses ``stop_grace`` (a stop was requested — clear it fast), a
        PRE-ACTIVE row (`requested`/`joining`/`awaiting_admission` — the bot has not reached the
        meeting yet, and holds the lobby budget the control plane handed it) uses ``preactive_grace``,
        everything else ``active_grace`` (a longer idle so a momentarily-quiet live bot is not
        reaped). Returns ``[(meeting_id, status, session_uid, bot_container_id, stop_requested), …]`` with
        the LATEST session_uid per meeting (mirrors ``list_stale_stopping``)."""
        from datetime import datetime, timezone

        from sqlalchemy import select

        from ..sessions.models import Meeting, MeetingSession

        non_terminal = [
            "requested", "joining", "awaiting_admission", "needs_help", "active", "stopping",
        ]
        async with self._session_factory() as db:
            rows = (
                await db.execute(
                    select(Meeting.id, Meeting.status, Meeting.updated_at,
                           MeetingSession.session_uid, Meeting.bot_container_id, Meeting.data)
                    .join(MeetingSession, MeetingSession.meeting_id == Meeting.id)
                    .where(Meeting.status.in_(non_terminal))
                    .order_by(MeetingSession.id.desc())
                )
            ).all()
        now = datetime.now(timezone.utc)
        out: dict[int, tuple[str, str, Optional[str], bool]] = {}
        for mid, status, upd, sid, bcid, data in rows:
            if mid in out or upd is None or not sid:
                continue
            u = upd if upd.tzinfo else upd.replace(tzinfo=timezone.utc)
            grace = reconcile_grace_for_status(status, stop_grace, active_grace, preactive_grace)
            if (now - u).total_seconds() >= grace:
                stop_req = bool(isinstance(data, dict) and data.get("stop_requested"))
                out[mid] = (status, sid, bcid, stop_req)
        return [(mid, st, sid, bcid, sr) for mid, (st, sid, bcid, sr) in out.items()]

    async def create_meeting(self, *, user_id, platform, native_meeting_id, data) -> dict:
        from ..sessions.models import Meeting

        meeting_data = dict(data or {})
        meeting_data.setdefault("canonical_notes", {"enabled": True, "windows": {}})
        if meeting_data.get("transcribe_enabled", True) is not False:
            from ..collector.live_assist import fresh as fresh_live_assist
            meeting_data.setdefault("live_assist", fresh_live_assist(enabled=True))
        async with self._session_factory() as db:
            m = Meeting(
                user_id=user_id, platform=platform, platform_specific_id=native_meeting_id,
                status="requested", data=meeting_data,
            )
            db.add(m)
            await db.commit()
            await db.refresh(m)
            return _row_to_dict(m)

    async def create_meeting_guarded(
        self, *, user_id, platform, native_meeting_id, data, max_concurrent=None,
        exclude_meeting_id=None,
        auth_userdata_pool: Optional[Sequence[str]] = None,
        quarantine_seconds: float = AUTH_SESSION_QUARANTINE_SECONDS,
    ) -> dict:
        """ATOMIC dedup + cap + optional authenticated-pool lease + insert in ONE transaction (ROB1/ROB2).

        The TOCTOU-safe spawn primitive. Lock ordering is fixed to prevent deadlocks:
          1. optional global pool advisory lock ``pg_advisory_xact_lock(725001, 1)`` (separate 2-arg
             namespace from per-user locks) when ``auth_userdata_pool`` is provided;
          2. per-user ``pg_advisory_xact_lock(:user_id)`` so concurrent spawns for the same user
             serialize through dedup + cap + planned-claim / insert;
          3. unique partial index on active rows (``uq_meeting_active_user_platform_native``) as the
             DB-level backstop for duplicate active rows.
        """
        from sqlalchemy import bindparam, func, select, text
        from sqlalchemy.exc import IntegrityError

        from ..sessions.models import Meeting

        # 0. depleted — a cap <= 0 means NO bots allowed (0 is "depleted", never "unlimited");
        #    reject before touching the DB. Only ``None`` (no cap provided) skips the gate.
        if max_concurrent is not None and max_concurrent <= 0:
            raise MaxBotsExceeded(user_id, max_concurrent)

        pool = normalize_bot_userdata_pool(auth_userdata_pool)
        active = ["requested", "joining", "awaiting_admission", "active"]
        async with self._session_factory() as db:
            # Global pool serialization FIRST (fixed lock order with reopen_meeting), then per-user.
            if pool:
                await db.execute(
                    text("SELECT pg_advisory_xact_lock(:ns, :key)").bindparams(
                        bindparam("ns", AUTH_POOL_ADVISORY_LOCK_NS),
                        bindparam("key", AUTH_POOL_ADVISORY_LOCK_KEY),
                    )
                )
            # Per-user serialization: hold the advisory lock for the whole transaction. asyncpg needs a
            # bound int param (not a literal-format string), so bind it explicitly.
            await db.execute(
                text("SELECT pg_advisory_xact_lock(:uid)").bindparams(bindparam("uid", user_id))
            )
            # 1. dedup — under the lock, an active row for (user, platform, native) blocks the spawn.
            dup = (
                await db.execute(
                    select(Meeting.id).where(
                        Meeting.user_id == user_id,
                        Meeting.platform == platform,
                        Meeting.platform_specific_id == native_meeting_id,
                        Meeting.status.in_(active),
                    )
                )
            ).scalars().first()
            if dup is not None:
                raise DuplicateMeeting(
                    f"An active meeting already exists for {platform}/{native_meeting_id}"
                )
            # 2. cap — count the user's active bots (browser_session excluded); reject the N+1th.
            #    (cap <= 0 was already rejected as depleted above.)
            if max_concurrent is not None:
                count_stmt = (
                    select(func.count())
                    .select_from(Meeting)
                    .where(
                        Meeting.user_id == user_id,
                        Meeting.status.in_(active),
                        Meeting.platform != "browser_session",
                    )
                )
                if exclude_meeting_id is not None:
                    count_stmt = count_stmt.where(Meeting.id != exclude_meeting_id)
                n_active = int((await db.execute(count_stmt)).scalar() or 0)
                if n_active >= max_concurrent:
                    raise MaxBotsExceeded(user_id, max_concurrent)
            # 2a. authenticated pool lease — atomic under the global pool advisory lock so two
            #     concurrent spawns across ANY users can never double-lease the same prefix.
            leased_userdata_path: Optional[str] = None
            if pool:
                active_by_path, last_terminal_by_path = await self._query_pool_state(
                    db, pool, exclude_meeting_id=exclude_meeting_id
                )
                leased_userdata_path = select_bot_userdata_from_pool(
                    pool,
                    active_by_path=active_by_path,
                    last_terminal_by_path=last_terminal_by_path,
                    quarantine_cleared_at=self._quarantine_cleared_at,
                    sticky_quarantines=self._sticky_quarantines,
                    quarantine_seconds=quarantine_seconds,
                )
            # 2b. claim — a PLANNED row (intent status `idle`/`scheduled`, created by POST /meetings
            #     or calendar sync) for the SAME (user, platform, native) is UPGRADED in place instead
            #     of inserting a second row: without this, the unique partial index (which covers
            #     intent statuses too) would 409 the spawn. The planned analog of ``reopen_meeting``,
            #     atomic under the same advisory lock. Spawn keys merge OVER the planned data; the
            #     plan's `title` / `scheduled_at` / `workspace_id` / `auto_join` / `calendar_uid`
            #     survive — the plan, its workspace bind, and the transcript live on ONE row.
            from sqlalchemy.orm.attributes import flag_modified

            claimable = (await db.execute(
                select(Meeting).where(
                    Meeting.user_id == user_id,
                    Meeting.platform == platform,
                    Meeting.platform_specific_id == native_meeting_id,
                    Meeting.status.in_(("idle", "scheduled")),
                ).order_by(Meeting.created_at.desc()).limit(1).with_for_update()
            )).scalars().first()
            if claimable is not None:
                planned = dict(claimable.data) if isinstance(claimable.data, dict) else {}
                planned.setdefault("canonical_notes", {"enabled": True, "windows": {}})
                spawn_data = dict(data or {})
                if leased_userdata_path is not None:
                    spawn_data["auth_userdata_path"] = leased_userdata_path
                existing_live = planned.get("live_assist")
                if (spawn_data.get("transcribe_enabled", True) is not False
                        and (not isinstance(existing_live, dict) or not existing_live.get("ever_enabled"))):
                    from ..collector.live_assist import fresh as fresh_live_assist
                    planned["live_assist"] = fresh_live_assist(enabled=True)
                if isinstance(planned.get("live_assist"), dict) and planned["live_assist"].get("ever_enabled"):
                    spawn_data.pop("live_assist", None)
                # A THIS-REQUEST dispatch supersedes an earlier stop ON THE PLAN. Legacy zombie rows
                # exist (a scheduled row a rev-193 DELETE flagged but never terminalized), and
                # claiming one with the flag still on it would make the spawn fence abort the very
                # bot the user just asked for. Post-fix a stop terminalizes the planned row, so it is
                # no longer claimable at all — this only ever meets rows an older build wrote.
                planned.pop("stop_requested", None)
                claimable.status = "requested"
                claimable.end_time = None
                claimable.bot_container_id = None
                claimable.data = {**planned, **spawn_data}
                flag_modified(claimable, "data")
                await db.commit()
                await db.refresh(claimable)
                return _row_to_dict(claimable)
            # 3. insert — still inside the same txn/lock, so check+lease+insert is atomic.
            meeting_data = dict(data or {})
            if leased_userdata_path is not None:
                meeting_data["auth_userdata_path"] = leased_userdata_path
            meeting_data.setdefault("canonical_notes", {"enabled": True, "windows": {}})
            if meeting_data.get("transcribe_enabled", True) is not False:
                from ..collector.live_assist import fresh as fresh_live_assist
                meeting_data.setdefault("live_assist", fresh_live_assist(enabled=True))
            m = Meeting(
                user_id=user_id, platform=platform, platform_specific_id=native_meeting_id,
                status="requested", data=meeting_data,
            )
            db.add(m)
            try:
                await db.commit()
            except IntegrityError as e:
                # The unique partial index backstop fired — a concurrent duplicate active row won the
                # race (e.g. a spawn in another process the advisory lock didn't cover). Treat as dedup.
                await db.rollback()
                raise DuplicateMeeting(
                    f"An active meeting already exists for {platform}/{native_meeting_id}"
                ) from e
            await db.refresh(m)
            return _row_to_dict(m)

    async def cancel_join_retries(self, user_id, platform, native_meeting_id) -> list[dict]:
        from sqlalchemy import select
        from sqlalchemy.orm.attributes import flag_modified
        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            rows = (await db.execute(select(Meeting).where(
                Meeting.user_id == user_id, Meeting.platform == platform,
                Meeting.platform_specific_id == native_meeting_id,
                Meeting.status == "failed",
                Meeting.data.contains({"auto_retry": {"state": "scheduled"}}),
            ).with_for_update())).scalars().all()
            for row in rows:
                data = dict(row.data)
                retry = dict(data["auto_retry"], state="cancelled")
                retry.pop("next_at", None)
                data.update(stop_requested=True, auto_retry=retry)
                row.data = data
                flag_modified(row, "data")
            await db.commit()
            for row in rows:
                await db.refresh(row)
            return [_row_to_dict(row) for row in rows]

    async def list_due_join_retries(self, *, now, limit=50) -> list[dict]:
        """Due failed rows are the durable queue; JSONB containment uses the meetings GIN index."""
        from sqlalchemy import DateTime, cast, select

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            rows = (await db.execute(
                select(Meeting).where(
                    Meeting.status == "failed",
                    Meeting.data.contains({"auto_retry": {"state": "scheduled"}}),
                    cast(Meeting.data["auto_retry"]["next_at"].astext, DateTime(timezone=True)) <= now,
                ).order_by(Meeting.updated_at.asc(), Meeting.id.asc()).limit(limit)
            )).scalars().all()
            return [_row_to_dict(row) for row in rows]

    async def list_scheduled_meetings(self) -> list[dict]:
        """Every ``scheduled`` row with a joinable link (the auto-join sweep's candidate set —
        the time/toggle/backoff filtering is the sweep's pure ``due_rows``)."""
        from sqlalchemy import select

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            rows = (await db.execute(
                select(Meeting).where(
                    Meeting.status == "scheduled",
                    Meeting.platform_specific_id.isnot(None),
                    Meeting.platform != "unknown",
                )
            )).scalars().all()
            return [_row_to_dict(m) for m in rows]

    async def list_live_meetings(self) -> list[dict]:
        """Every row a bot currently OWNS (``auto_join.LIVE_STATUSES``) with a joinable link — the
        auto-join sweep's duplicate-dispatch guard reads it to answer "is someone already in this
        room?" for a due row that a sibling row (manual send, un-adopted calendar import) covers."""
        from sqlalchemy import select

        from ..sessions.models import Meeting
        from .auto_join import LIVE_STATUSES

        async with self._session_factory() as db:
            rows = (await db.execute(
                select(Meeting).where(
                    Meeting.status.in_(LIVE_STATUSES),
                    Meeting.platform_specific_id.isnot(None),
                    Meeting.platform != "unknown",
                )
            )).scalars().all()
            return [_row_to_dict(m) for m in rows]

    async def set_voice_policy(self, meeting_id, user_id, expected_revision, policy):
        from sqlalchemy import select
        from sqlalchemy.orm.attributes import flag_modified
        from ..sessions.models import Meeting
        async with self._session_factory() as db:
            row = (await db.execute(select(Meeting).where(Meeting.id == meeting_id,
                Meeting.user_id == user_id).with_for_update())).scalars().first()
            if row is None:
                raise ValueError('Meeting unavailable')
            data = dict(row.data or {})
            current = data.get('voice_assistant') or {}
            if current.get('revision', 0) != expected_revision:
                raise ValueError('Policy changed')
            policy = dict(policy, revision=expected_revision + 1)
            data['voice_assistant'] = policy
            row.data = data
            flag_modified(row, 'data')
            await db.commit()
            return policy

    async def save_voice_reply(self, meeting_id, session_uid, reply):
        from sqlalchemy import select
        from sqlalchemy.orm.attributes import flag_modified
        from ..sessions.models import Meeting
        from ..lifecycle.voice_replies import merge_reply
        async with self._session_factory() as db:
            row = (await db.execute(select(Meeting).where(Meeting.id == meeting_id).with_for_update())).scalars().first()
            if row is None: raise ValueError('Meeting unavailable')
            row.data = merge_reply(row.data, session_uid, reply)
            flag_modified(row, 'data')
            await db.commit()

    async def merge_meeting_data(self, meeting_id, patch: dict) -> None:
        """Merge ``patch`` into ``meeting.data`` (a ``None`` value REMOVES the key) — the sweep's
        error/backoff stamping primitive. Row-locked; a missing row is a no-op."""
        from sqlalchemy import select
        from sqlalchemy.orm.attributes import flag_modified

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            meeting = (await db.execute(
                select(Meeting).where(Meeting.id == meeting_id).with_for_update()
            )).scalars().first()
            if meeting is None:
                return
            data = dict(meeting.data) if isinstance(meeting.data, dict) else {}
            for k, v in patch.items():
                if v is None:
                    data.pop(k, None)
                else:
                    data[k] = v
            meeting.data = data
            flag_modified(meeting, "data")
            await db.commit()

    async def list_service_authority_sessions(self) -> list[dict]:
        """Active admitted sessions carrying the frozen generic authority identity."""
        from sqlalchemy import select

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            rows = (
                await db.execute(
                    select(Meeting).where(
                        Meeting.status.in_(("active", "needs_help")),
                    )
                )
            ).scalars().all()
            return [
                _row_to_dict(row)
                for row in rows
                if isinstance(row.data, dict)
                and isinstance(row.data.get("service_authority"), dict)
                and row.data["service_authority"].get("mode")
                in ("enforce", "observe")
            ]

    async def record_service_authority_decision(
        self,
        *,
        meeting_id,
        request,
        decision,
    ) -> bool:
        """Persist one request-bound boundary decision under a row lock."""
        from sqlalchemy import select
        from sqlalchemy.orm.attributes import flag_modified

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            row = (
                await db.execute(
                    select(Meeting)
                    .where(Meeting.id == meeting_id)
                    .with_for_update()
                )
            ).scalars().first()
            if row is None:
                return False
            data = dict(row.data) if isinstance(row.data, dict) else {}
            metadata = data.get("service_authority")
            if (
                not isinstance(metadata, dict)
                or metadata.get("service_identity")
                != request.service_identity
            ):
                return False
            metadata = dict(metadata)
            boundary = request.boundary_at.isoformat()
            prior_boundary = metadata.get("last_boundary_at")
            if prior_boundary == boundary:
                if metadata.get("last_decision_id") != decision.decision_id:
                    raise ValueError(
                        "service-authority boundary decision conflicts"
                    )
                return False
            if prior_boundary:
                prior = datetime.fromisoformat(
                    prior_boundary.replace("Z", "+00:00")
                )
                if prior >= request.boundary_at:
                    return False
            metadata.update(decision.to_record())
            metadata["last_boundary_at"] = boundary
            metadata["last_decision_id"] = decision.decision_id
            if (
                decision.enforced
                and not decision.allow
                and decision.stop_scope == "billable_service"
            ):
                metadata["teardown_confirmed"] = False
                data["stop_requested"] = True
                row.status = "stopping"
            data["service_authority"] = metadata
            row.data = data
            flag_modified(row, "data")
            await db.commit()
            return True

    async def list_service_authority_teardowns(self) -> list[dict]:
        """Durable stop intents that still lack a confirmed runtime teardown."""
        from sqlalchemy import select

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            rows = (
                await db.execute(
                    select(Meeting).where(
                        Meeting.status.in_((
                            "active",
                            "needs_help",
                            "stopping",
                        )),
                    )
                )
            ).scalars().all()
            out = []
            for row in rows:
                data = row.data if isinstance(row.data, dict) else {}
                metadata = data.get("service_authority")
                if (
                    isinstance(metadata, dict)
                    and metadata.get("enforced") is True
                    and metadata.get("allow") is False
                    and metadata.get("stop_scope")
                    == "billable_service"
                    and metadata.get("teardown_confirmed") is not True
                ):
                    out.append({
                        "id": row.id,
                        "bot_container_id": row.bot_container_id,
                        "decision_id": metadata.get("decision_id"),
                    })
            return out

    async def claim_service_authority_teardown(
        self,
        *,
        meeting_id,
        claim_id,
        claimed_at,
        lease_seconds,
    ) -> Optional[dict]:
        """Lease one stop intent under a row lock so replicas cannot race it."""
        from datetime import timezone

        from sqlalchemy import select
        from sqlalchemy.orm.attributes import flag_modified

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            row = (
                await db.execute(
                    select(Meeting)
                    .where(Meeting.id == meeting_id)
                    .with_for_update()
                )
            ).scalars().first()
            if row is None:
                return None
            data = dict(row.data) if isinstance(row.data, dict) else {}
            metadata = data.get("service_authority")
            if (
                not isinstance(metadata, dict)
                or metadata.get("enforced") is not True
                or metadata.get("allow") is not False
                or metadata.get("stop_scope") != "billable_service"
                or metadata.get("teardown_confirmed") is True
            ):
                return None
            metadata = dict(metadata)
            prior_claim = metadata.get("teardown_claim_id")
            prior_at = metadata.get("teardown_claimed_at")
            if prior_claim and prior_at:
                try:
                    prior_time = datetime.fromisoformat(
                        prior_at.replace("Z", "+00:00"),
                    ).astimezone(timezone.utc)
                except (TypeError, ValueError):
                    return None
                if (
                    claimed_at.astimezone(timezone.utc) - prior_time
                ).total_seconds() < lease_seconds:
                    return None
            metadata["teardown_claim_id"] = claim_id
            metadata["teardown_claimed_at"] = claimed_at.isoformat()
            data["service_authority"] = metadata
            row.data = data
            flag_modified(row, "data")
            await db.commit()
            return {
                "id": row.id,
                "bot_container_id": row.bot_container_id,
                "decision_id": metadata.get("decision_id"),
                "claim_id": claim_id,
            }

    async def confirm_service_authority_teardown(
        self,
        *,
        meeting_id,
        decision_id,
        claim_id,
    ) -> bool:
        from sqlalchemy import select
        from sqlalchemy.orm.attributes import flag_modified

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            row = (
                await db.execute(
                    select(Meeting)
                    .where(Meeting.id == meeting_id)
                    .with_for_update()
                )
            ).scalars().first()
            if row is None:
                return False
            data = dict(row.data) if isinstance(row.data, dict) else {}
            metadata = data.get("service_authority")
            if (
                not isinstance(metadata, dict)
                or metadata.get("decision_id") != decision_id
                or metadata.get("teardown_claim_id") != claim_id
                or metadata.get("teardown_confirmed") is True
            ):
                return False
            metadata = dict(metadata)
            metadata["teardown_confirmed"] = True
            metadata["teardown_claim_id"] = None
            metadata["teardown_claimed_at"] = None
            data["service_authority"] = metadata
            row.data = data
            flag_modified(row, "data")
            await db.commit()
            return True

    async def create_session(self, *, meeting_id, session_uid) -> None:
        async with self._session_factory() as db:
            db.add(new_session(meeting_id, session_uid))
            await db.commit()

    async def list_sessions(self, *, meeting_id) -> list:
        from sqlalchemy import select

        from ..sessions.models import MeetingSession

        async with self._session_factory() as db:
            stmt = (
                select(MeetingSession.session_uid)
                .where(MeetingSession.meeting_id == meeting_id)
                .order_by(MeetingSession.session_start_time.asc(), MeetingSession.id.asc())
            )
            return [r for (r,) in (await db.execute(stmt)).all()]

    async def set_bot_container(self, *, meeting_id, bot_container_id) -> dict:
        from sqlalchemy import select

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            m = (
                await db.execute(select(Meeting).where(Meeting.id == meeting_id))
            ).scalars().first()
            m.bot_container_id = bot_container_id
            # updated_at is set server-side by the column's onupdate=func.now() (main's pattern);
            # never write a tz-aware Python datetime into the naive column (asyncpg DataError).
            await db.commit()
            await db.refresh(m)
            return _row_to_dict(m)

    async def fail_meeting(
        self, *, meeting_id, reason, failure_stage="requested",
        completion_reason="start_failed", data=None,
    ) -> Optional[dict]:
        """Mark a meeting ``failed`` BY ID (no session needed) — the spawn-time failure path (#718).

        A workload dead on arrival (kernel ``start_failed``) is refused BEFORE the ``MeetingSession``
        exists, so the session-keyed ``update_meeting_status`` cannot reach the row; this fails it
        directly, stamping the reason into ``data`` so ``GET /meetings`` and the terminal show WHY
        instead of leaving a ``requested`` row for the 5-minute reaper to flip reason-less. Row-locked;
        a missing row is a no-op."""
        from sqlalchemy import select
        from sqlalchemy.orm.attributes import flag_modified

        from ..sessions.models import Meeting

        async with self._session_factory() as db:
            m = (
                await db.execute(select(Meeting).where(Meeting.id == meeting_id).with_for_update())
            ).scalars().first()
            if m is None:
                return None
            m.status = "failed"
            merged = dict(m.data) if isinstance(m.data, dict) else {}
            merged.update(dict(data or {}))
            # A PLANNED row cancelled before any bot existed has NO stage — inventing one would
            # claim a spawn that never happened.
            if failure_stage is not None:
                merged["failure_stage"] = failure_stage
            merged["failure_reason"] = reason
            merged["completion_reason"] = dominant_completion_reason(
                completion_reason, stop_requested=bool(merged.get("stop_requested"))
            )
            m.data = merged
            flag_modified(m, "data")
            now = datetime.now(timezone.utc).replace(tzinfo=None)
            if m.end_time is None:
                m.end_time = now
            await db.commit()
            await db.refresh(m)
            return _row_to_dict(m)


class HttpRuntimeClient:
    """``RuntimeClient`` over the runtime.v1 HTTP kernel (``POST /workloads``). 429 → QuotaExceeded;
    non-201 → SpawnFailed (parent ``_spawn_via_runtime_api``)."""

    def __init__(self, client, runtime_api_url: str):
        self._client = client
        self._url = runtime_api_url.rstrip("/")

    async def create_workload(self, spec: dict) -> dict:
        resp = await self._client.post(f"{self._url}/workloads", json=spec, timeout=30.0)
        if resp.status_code == 429:
            raise QuotaExceeded("runtime kernel: owner quota exceeded")
        if resp.status_code != 201:
            # Carry the kernel's own reason (its {detail}) so the 502 the user sees NAMES the cause
            # — e.g. "No such image: …" for an absent bot image (#718 C1 → C2).
            raise SpawnFailed(f"runtime kernel returned {resp.status_code}: {_reason(resp)}")
        body = resp.json()
        # Belt-and-suspenders (#718 C2): even a 201 must be a workload that actually STARTED. A kernel
        # that answers 201 with a dead body (state=stopped/destroyed, e.g. start_failed) is dead on
        # arrival — refuse it here too, so the adapter never trusts any kernel version's optimism.
        state = body.get("state")
        if state in ("stopped", "destroyed"):
            raise SpawnFailed(
                f"workload dead on spawn: {body.get('stopReason') or state}"
            )
        return body

    async def delete_workload(self, workload_id: str) -> None:
        """Tear down a workload (``DELETE /workloads/{id}``) — teardown must be CONFIRMED.

        A 2xx means the kernel destroyed the workload (with kernel re-adoption that reaches the
        real container even across a runtime restart). A 404 raises ``WorkloadUnknown``: the kernel
        does not know the workload, so termination is UNCONFIRMED — a container may still be live
        (the orphaned-live-bot incident treated exactly this 404 as success). Any other error
        raises ``SpawnFailed``. Callers log loud and retry/backstop; they must never report a stop
        as done on these."""
        resp = await self._client.delete(
            f"{self._url}/workloads/{workload_id}",
            timeout=60.0,  # the kernel's graceful teardown can hold the request for its stop grace
        )
        if resp.status_code == 404:
            raise WorkloadUnknown(workload_id)
        if resp.status_code >= 400:
            raise SpawnFailed(f"runtime kernel delete_workload returned {resp.status_code}")

    async def get_workload(self, workload_id: str) -> Optional[dict]:
        """Liveness probe (``GET /workloads/{id}``). 404 → the kernel does not TRACK the workload →
        ``None`` — which is NOT evidence the bot is gone (a recreated runtime forgets live bots);
        the reconcile sweep treats it as 'untracked: fail loud, do not reap'. Any other non-200
        raises (caller treats it as 'unknown, do not reap' — fail safe toward NOT killing a
        possibly-live meeting)."""
        resp = await self._client.get(f"{self._url}/workloads/{workload_id}", timeout=10.0)
        if resp.status_code == 404:
            return None
        if resp.status_code != 200:
            raise SpawnFailed(f"runtime kernel get_workload returned {resp.status_code}")
        return resp.json()


class CompositeRuntimeClient:
    """Route runtime.v1 calls to the kernel that serves the workload's PROFILE.

    Two runtimes sit behind ONE spawn port:

      * the container kernel (``HttpRuntimeClient(RUNTIME_API_URL)``) for ``meeting-bot`` — the
        per-meeting browser bot;
      * the long-lived Discord voice connector (``HttpRuntimeClient(DISCORD_CONNECTOR_URL)``) for
        ``discord-bot`` — the connector implements the same runtime.v1 workload surface, so the
        spawn/stop/reconcile flows do not need a platform-specific branch beyond this routing.

    Creation routes on ``spec.profile`` — the field that says which backend SERVES the workload.
    Delete/get only carry a workload id, so they route on the ``dc-`` prefix ``request_bot`` mints
    for every Discord session (and only for those). Any other profile keeps going to the kernel,
    exactly as before this composite existed.
    """

    def __init__(self, kernel, discord):
        self._kernel = kernel
        self._discord = discord

    def _for_create(self, spec: dict):
        return self._discord if spec.get("profile") == "discord-bot" else self._kernel

    def _for_id(self, workload_id: str):
        return self._discord if str(workload_id).startswith("dc-") else self._kernel

    async def create_workload(self, spec: dict) -> dict:
        return await self._for_create(spec).create_workload(spec)

    async def delete_workload(self, workload_id: str) -> None:
        await self._for_id(workload_id).delete_workload(workload_id)

    async def get_workload(self, workload_id: str) -> Optional[dict]:
        return await self._for_id(workload_id).get_workload(workload_id)


def build_production_router(
    *,
    database_url: Optional[str] = None,
    runtime_api_url: Optional[str] = None,
    discord_connector_url: Optional[str] = None,
):
    """Construct the bot-spawn router with real SQLAlchemy + httpx runtime adapters from env.

    ``DISCORD_CONNECTOR_URL`` points at the long-lived Discord connector (runtime.v1 workload
    surface). It defaults to the compose service name; an explicitly empty value disables the
    Discord branch by handing the spawn port the kernel alone (a deployment without Discord)."""
    import httpx
    from sqlalchemy.ext.asyncio import async_sessionmaker

    from ..db import build_engine
    from .router import build_router

    database_url = database_url or os.getenv(
        "DATABASE_URL", "postgresql+asyncpg://postgres:postgres@postgres:5432/tina"
    )
    runtime_api_url = runtime_api_url or os.getenv("RUNTIME_API_URL", "http://runtime:8090")
    if discord_connector_url is None:
        discord_connector_url = os.getenv("DISCORD_CONNECTOR_URL", "http://discord-connector:8091")

    engine = build_engine(database_url)  # #635: env-steered pool
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    http = httpx.AsyncClient(timeout=30.0)
    kernel = HttpRuntimeClient(http, runtime_api_url)
    runtime = (
        CompositeRuntimeClient(kernel, HttpRuntimeClient(http, discord_connector_url))
        if discord_connector_url
        else kernel
    )
    return build_router(SqlAlchemyMeetingRepo(session_factory), runtime)
