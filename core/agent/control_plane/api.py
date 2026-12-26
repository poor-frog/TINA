"""api.py — the agent-api HTTP front door (the unit control plane's entrypoint).

A thin FastAPI surface mirroring ``runtime_kernel/api.py``. Routes (the gateway api.v1 proxies these):
  POST /invocations          — the dispatcher sink: a unit.v1 dispatch → a runtime.v1 agent spawn
  POST /api/dictation/polish — a tool-less CompletionPort call for a final voice transcript
  POST /api/dictation/translate — a tool-less CompletionPort call for one confirmed caption
  GET/POST /api/meeting-translations/{id} — cached, owner-authorized English transcript overlay
  POST /api/chat             — a chat *now*-dispatch, streamed back as an SSE VIEW of its Stream
  POST /api/chat/reset       — drop a session
  GET  /api/sessions         — list a subject's sessions
  GET  /api/routines …       — routines (compile to schedule.v1 cron jobs)
  POST /events · /api/events — generic event ingress (the gateway targets /api/events)
  GET  /api/workspace/…      — read the workspace tree/file
  GET  /health               — liveness

Chat is **not** run in-process (agents never run in the control plane). ``/api/chat`` builds a now
dispatch, asks the Dispatcher to spawn the isolated container, then RELAYS the dispatch's output Stream
(``unit:<id>:out``) as SSE via the injected ``StreamReader``. When no reader is wired it answers ``501``
honestly. Built lazily (PEP 562) so ``uvicorn control_plane.api:app`` wires the real adapters at startup.
"""
from __future__ import annotations

import asyncio
import os

import hashlib
import hmac
import json
import logging
import re
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Iterator, Literal, Optional

from fastapi import Body, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, StreamingResponse
from jsonschema.exceptions import ValidationError
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

import contracts
from control_plane import meeting_steering
from control_plane import schedule_digest as schedule_digest_mod
from control_plane import routines as routines_mod
from control_plane.config_preflight import NOT_CONFIGURED, capability_state, missing_capability_keys
from shared import units
from shared.adapters import WorkspaceBusyError
from control_plane import workspace_routines as workspace_routines_mod
from shared.agent_config import default_meeting_model, load_meeting_config
from shared.seeding import resolve_seed_dir, seed_workspace, validate_seed
from control_plane.workspace_attach import (
    CloneError,
    activate_workspace,
    active_workspaces,
    attached_workspaces,
    create_shared_workspace_dir,
    create_workspace,
    deactivate_workspace,
    delete_workspace,
    ensure_workspace_private,
    ensure_workspace_shareable,
    rename_workspace,
    set_archived,
    set_shared_active,
    shared_active_mounts,
    swap_workspace,
    workspace_dir_for,
)
from control_plane.repo_ref import RepoRefError, assert_fetchable
from control_plane.workspace_publish import PublishError, RepoExistsError, publish_workspace, published_remote_url
from control_plane.workspace_git_sync import RemoteSyncError, pull_origin, push_origin, remote_status
from control_plane.workspace_purpose import read_purpose, write_purpose
from control_plane import workspace_membership as membership_mod
from control_plane import git_credentials as git_creds
from control_plane import system_mounts
from control_plane.workspace_membership import MembershipError, MembershipIndex, InMemoryMembershipIndex
from control_plane.dispatch import (
    WORKSPACE_NOVA_MODEL,
    Dispatcher,
    MODEL_AUTH_ENV_ALLOWLIST,
    ModelConfigRefreshError,
    build_mount_set,
    overlay_model_config,
    worker_cwd,
    workspace_uses_nova,
)
from control_plane.events import event_to_invocation
from shared.ports import SchedulerPort, StreamReader
from control_plane.workspace_reader import (
    WorkspaceBinaryFileError,
    WorkspaceFileTooLargeError,
    WorkspaceReader,
)

logger = logging.getLogger("agent_api.api")
MAX_UPLOAD_BYTES = 25 * 1024 * 1024
MAX_UPLOAD_FILES = 20
MAX_UPLOAD_TOTAL_BYTES = 50 * 1024 * 1024
_UPLOAD_CHUNK_BYTES = 256 * 1024
MEETING_STREAM_TRANSCRIPT_REPLAY = 80
MEETING_STREAM_OUTPUT_REPLAY = 160
# How long the SSE keeps draining after session_end when the copilot HAS written notes but its
# view_end marker hasn't arrived (the final beat is ~10s of LLM; a dead worker never marks) —
# the bounded cap that replaces the old one-empty-poll guess (ADR 0027).
MEETING_STREAM_ENDING_CAP_SEC = 45.0


def _upload_filename(name: str | None) -> str:
    base = (name or "upload").replace("\\", "/").rsplit("/", 1)[-1].strip()
    base = re.sub(r"\s+", "_", base)
    base = re.sub(r"[^A-Za-z0-9._-]", "_", base).strip("._-")
    return base[:160] or "upload"


def _truncate_title(text: str, *, limit: int = 60) -> str:
    """A session's default title — the first prompt, single-lined + truncated."""
    question = re.sub(r'^\s*\[Context: Space "[^\r\n]*\]\r?\n\r?\n', "", text or "", count=1)
    question = re.sub(r'^\s*\[UI state \(read-only metadata\): [^\r\n]*\]\r?\n\r?\n', "", question, count=1)
    title = " ".join(question.split())
    return title[: limit - 1] + "…" if len(title) > limit else title


def _close_redis(client) -> None:
    """Release a throwaway Redis client and its connection pool without breaking fake test clients."""
    if client is None:
        return
    try:
        close = getattr(client, "close", None)
        if callable(close):
            close()
    except Exception:  # noqa: BLE001
        pass
    if type(client).__module__.startswith("redis."):
        pool = getattr(client, "connection_pool", None)
        disconnect = getattr(pool, "disconnect", None)
        if callable(disconnect):
            try:
                disconnect()
            except Exception:  # noqa: BLE001
                pass


def _stream_tail_id(redis_url: str | None, stream: str) -> str | None:
    if not redis_url:
        return None
    r = None
    try:
        import redis

        r = redis.from_url(redis_url, decode_responses=True)
        rows = r.xrevrange(stream, count=1)
        return str(rows[0][0]) if rows else "0-0"
    except Exception as exc:
        logger.warning("could not resolve transcript stream tail for %s: %s", stream, exc)
        return None
    finally:
        _close_redis(r)


# How long a turn's start-cursor record lives — covers the client's whole resume window (its hard
# timeout is minutes); after this a stale nonce simply falls back to the fresh-dispatch path.
CHAT_TURN_HEAD_TTL_SEC = 900


def _chat_turn_head_key(unit_id: str) -> str:
    return f"unit:{unit_id}:turnhead"


def _record_chat_turn_head(redis_url: str | None, unit_id: str, turn_id: str, start: str) -> None:
    """Remember, per warm chat unit, the CURRENT turn's nonce + the out-Stream id it started after.
    Best-effort (redis-less unit tests skip it): losing the record only degrades a no-cursor retry
    back to today's behavior, it never breaks the turn."""
    if not redis_url:
        return
    r = None
    try:
        import redis

        r = redis.from_url(redis_url, decode_responses=True)
        r.set(_chat_turn_head_key(unit_id), json.dumps({"turn_id": turn_id, "start": start}),
              ex=CHAT_TURN_HEAD_TTL_SEC)
    except Exception as exc:  # noqa: BLE001
        logger.warning("could not record chat turn head for %s: %s", unit_id, exc)
    finally:
        _close_redis(r)


def _chat_turn_head(redis_url: str | None, unit_id: str, turn_id: str) -> str | None:
    """The recorded start cursor of the turn ``turn_id`` — or None when it isn't the current turn."""
    if not redis_url or not turn_id:
        return None
    r = None
    try:
        import redis

        r = redis.from_url(redis_url, decode_responses=True)
        raw = r.get(_chat_turn_head_key(unit_id))
        head = json.loads(raw) if raw else None
        return head["start"] if head and head.get("turn_id") == turn_id else None
    except Exception as exc:  # noqa: BLE001
        logger.warning("could not read chat turn head for %s: %s", unit_id, exc)
        return None
    finally:
        _close_redis(r)


class _Sessions:
    """Durable, per-subject chat-session index. Each session carries a created + last-active stamp and an
    optional title (default the first prompt, truncated). ``list`` returns them most-recent first.

    Backed by redis when a client is wired (one hash per session under ``agent:sessions:<subject>`` +
    the per-subject id set), with an in-memory fallback so the unit tests need no redis. Multiple
    conversation threads live in the ONE user workspace — this indexes the threads, not workspaces."""

    def __init__(self, redis_client=None) -> None:
        self._redis = redis_client
        self._mem: dict[str, dict[str, dict]] = {}  # subject → {session → {created,last_active,title}}

    # ── redis key helpers ──
    @staticmethod
    def _ids_key(subject: str) -> str:
        return f"agent:sessions:{subject}"

    @staticmethod
    def _meta_key(subject: str, session: str) -> str:
        return f"agent:session:{subject}:{session}"

    def _now(self) -> float:
        import time

        return time.time()

    def upsert(self, subject: str, session: str, *, title: str | None = None) -> None:
        """Record the session on use: create it (stamping ``created`` + a default ``title``) or touch its
        ``last_active``. An explicit ``title`` overrides; otherwise the first prompt seeds it once."""
        now = self._now()
        if self._redis is not None:
            mkey = self._meta_key(subject, session)
            existing = self._redis.hgetall(mkey) or {}
            fields = {"last_active": str(now)}
            if not existing:
                fields["created"] = str(now)
                fields["title"] = title or session
            elif title is not None:
                fields["title"] = title
            self._redis.hset(mkey, mapping=fields)
            self._redis.sadd(self._ids_key(subject), session)
            return
        rec = self._mem.setdefault(subject, {}).get(session)
        if rec is None:
            self._mem[subject][session] = {"created": now, "last_active": now, "title": title or session}
        else:
            rec["last_active"] = now
            if title is not None:
                rec["title"] = title

    def list(self, subject: str) -> list[dict]:
        """The subject's sessions, most-recently-active first."""
        rows: list[dict] = []
        if self._redis is not None:
            for session in self._redis.smembers(self._ids_key(subject)) or set():
                meta = self._redis.hgetall(self._meta_key(subject, session)) or {}
                rows.append({
                    "session": session,
                    "title": meta.get("title") or session,
                    "created": float(meta.get("created", 0) or 0),
                    "last_active": float(meta.get("last_active", 0) or 0),
                })
        else:
            for session, meta in self._mem.get(subject, {}).items():
                rows.append({
                    "session": session, "title": meta.get("title") or session,
                    "created": meta.get("created", 0.0), "last_active": meta.get("last_active", 0.0),
                })
        rows.sort(key=lambda r: r["last_active"], reverse=True)
        return rows

    def drop(self, subject: str, session: str) -> None:
        if self._redis is not None:
            self._redis.srem(self._ids_key(subject), session)
            self._redis.delete(self._meta_key(subject, session))
            return
        self._mem.get(subject, {}).pop(session, None)


# P21 (ADR 0027 family — the panel's stale-live finding): a registry entry is "live" only while
# segments actually FLOW. The watcher re-adds on every batch (~2s apart), so this much silence
# means the meeting is over even when the session_end frame was lost (e.g. a hot-reload racing the
# wire leaves it pending-unacked) — the server-side stale-"live" the terminal's durableTerminal
# guard was papering over.
LIVE_SILENCE_TTL_SEC = 60.0

# The processing desired-state flag's set-time backstop TTL (the watcher refreshes a rolling TTL per
# armed batch while segments flow — transcription_watcher.PROC_FLAG_ROLLING_TTL_SEC). Bounds a flag
# whose meeting never produces a segment; generous because the toggle is only offered on live rows.
PROC_FLAG_BACKSTOP_TTL_SEC = 4 * 3600


class _LiveMeetings:
    """In-memory registry of meeting copilots — the terminal's 'meetings' feed. Keyed by session_uid (the
    native Meet code). A stopped/ended meeting is KEPT (``status='stopped'``) so the terminal can offer to
    send the bot back; ``add`` (re)marks it live. Liveness is EVIDENCE, not a latch: ``add`` stamps
    ``last_seen`` and ``list`` demotes an entry silent past LIVE_SILENCE_TTL_SEC to stopped (P21 —
    absence of the expected signal is itself a reportable state). The dev-tier foundation."""

    def __init__(self) -> None:
        self._by_uid: dict[str, dict] = {}

    def add(self, meeting: dict) -> None:
        m = dict(meeting)
        m["status"] = "live"
        m["last_seen"] = time.monotonic()
        self._by_uid[meeting["session_uid"]] = m

    def stop(self, session_uid: str) -> None:
        m = self._by_uid.get(session_uid)
        if m:
            m["status"] = "stopped"

    def drop(self, session_uid: str) -> None:
        # the meeting ended — keep the row (stopped) so 'send the bot back' stays available
        self.stop(session_uid)

    def list(self) -> list[dict]:
        now = time.monotonic()
        for m in self._by_uid.values():
            if m.get("status") == "live" and now - m.get("last_seen", now) > LIVE_SILENCE_TTL_SEC:
                m["status"] = "stopped"  # earned liveness expired — the segment flow went silent
        return list(self._by_uid.values())


class ChatContextBody(BaseModel):
    """The terminal-state CONTEXT BUNDLE (slice 1). ``extra="ignore"`` on purpose — forward-
    tolerant: a newer terminal adding bundle fields must never 422 against this server."""
    model_config = {"extra": "ignore"}
    tz: Optional[str] = None            # IANA tz for digest rendering (invalid → UTC)
    surface: Optional[dict] = None      # {list?: str, tab?: {kind: str}} — the ambient gate signal
    focus: Optional[dict] = None        # the focused thing (meeting/file/workspace/today); None = cleared
    include: Optional[dict] = None      # {schedule?: bool} — explicit user toggle beats the gate
    ui_state: Optional[dict] = None     # CopilotKit Phase 3 read-only UI view snapshot (server-validated)


class ChatBody(BaseModel):
    model_config = {"extra": "forbid"}
    prompt: str = Field(max_length=50000)
    research: bool = False
    # Optional server-enforced ephemeral read-only lookup mode for Live Assist:
    # - "internal": workspace/task/meeting read-only tools only (no writes, no web egress, no MCP)
    # - "web": public web search/read only (no private workspace/meetings, no file writes, no research note)
    lookup_mode: Optional[Literal["internal", "web"]] = None
    # subject is DERIVED server-side from X-User-Id (P20) — kept here only so a client that still sends it
    # doesn't 422 (extra=forbid); the value is IGNORED. Dropped from the client in Stage 4.
    subject: Optional[str] = None
    session: Optional[str] = None
    # LEGACY single-focus grounding ({kind, ref}) — still honored when ``context`` is absent, so
    # old clients keep byte-identical behavior. The terminal now sends ``context`` (below) too.
    active: Optional[dict] = None
    # the terminal-state context bundle; when present it is AUTHORITATIVE (including
    # ``focus: null`` = the user cleared the focus chip — legacy ``active`` is then ignored).
    context: Optional[ChatContextBody] = None
    # Client-minted TURN NONCE (one per user turn, constant across that turn's reconnect attempts).
    # Lets the server tell a no-cursor RETRY (the stream dropped before the client ever saw an ``id:``,
    # so it can't send Last-Event-ID) from a genuinely new turn with identical text ("yes" twice):
    # a matching nonce re-attaches from the turn's recorded start — no second dispatch, no lost events.
    turn_id: Optional[str] = None


class ChatApprovalBody(BaseModel):
    """One-shot decision for an active, owner-scoped gated MCP call (tool-approval.v1 / v2)."""
    model_config = {"extra": "forbid"}
    session: str = Field(min_length=1, max_length=128)
    approval_id: str = Field(
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
    )
    turn_id: str = Field(min_length=1, max_length=128)
    version: Optional[Literal[1, 2]] = None
    decision: Literal["approve", "deny", "transform", "resume"]
    arguments: Optional[dict[str, Any]] = None
    argument_patch: Optional[dict[str, Any]] = None
    reason: Optional[str] = Field(default=None, max_length=240)
    interrupt_id: Optional[str] = Field(default=None, min_length=1, max_length=256)


class DictationPolishBody(BaseModel):
    """A stopped transcript for one tool-less, per-user completion call."""
    model_config = {"extra": "forbid"}
    text: str = Field(min_length=1, max_length=50000)


class DictationTranslateBody(BaseModel):
    """One confirmed live-caption segment and its explicitly selected target language."""
    model_config = {"extra": "forbid"}
    text: str = Field(min_length=1, max_length=10000)
    target_language: Literal["en", "vi", "ja", "ko", "zh-CN", "es", "fr", "de"]


class ResetBody(BaseModel):
    """Body for POST /api/chat/reset — the docs (api/agent.mdx) say it's just ``{session?}``. reset only
    needs the session; ``prompt``/``subject``/``active`` are accepted-and-ignored so a client reusing the
    chat-body shape doesn't 422 (reset must NOT require a prompt the way the chat turn does)."""
    model_config = {"extra": "forbid"}
    session: Optional[str] = None
    subject: Optional[str] = None
    prompt: Optional[str] = None
    active: Optional[dict] = None
    context: Optional[ChatContextBody] = None  # accepted-and-ignored, same rationale


class RoutineCreate(BaseModel):
    """The Routines surface / ``/routine`` create form — compiles to a routine.v1 + a schedule.v1 job."""
    model_config = {"extra": "forbid"}
    subject: Optional[str] = None  # DERIVED from X-User-Id (P20); ignored if sent. Dropped client-side in Stage 4.
    name: str
    cron: str
    prompt: str
    timezone: str = 'UTC'
    run_now: bool = True  # fire one immediate run so the author sees a result without waiting for cron
    workspace_file: bool = False


class RoutineEnabledPatch(BaseModel):
    model_config = {"extra": "forbid"}
    enabled: bool
    expected_sha256: Optional[str] = Field(default=None, pattern=r'^[0-9a-f]{64}$')


class RoutineEdit(BaseModel):
    model_config = {'extra': 'forbid'}
    name: str = Field(min_length=1, max_length=120)
    cron: str = Field(min_length=1, max_length=120)
    timezone: str = Field(min_length=1, max_length=100)
    prompt: str = Field(min_length=1, max_length=50000)
    expected_sha256: str = Field(pattern=r'^[0-9a-f]{64}$')


class WorkspaceSwapBody(BaseModel):
    """Attach a custom external git repo as the subject's workspace. Omit ``repo`` to swap back to seed."""
    model_config = {"extra": "forbid"}
    repo: Optional[str] = None   # git URL to clone (None → swap back to the seeded default)
    ref: Optional[str] = None    # branch/tag/sha to check out (defaults to main)
    slug: Optional[str] = None   # target a parked slot DIRECTLY (e.g. a no-repo backup) — restores, no re-clone
    fresh: bool = False          # swap-to-seed only: rebuild the default from template (start fresh) vs restore the park
    token: Optional[str] = None  # access token for a PRIVATE repo — used for the clone only, never stored (P15)


class WorkspacePublishBody(BaseModel):
    """Publish the subject's tina-born workspace to GitHub — create the repo (unless ``remote_url``
    targets a pre-created one) and push the current branch's full history. ``token`` is the caller's
    PAT, used server-side for this call only, NEVER stored (P15)."""
    model_config = {"extra": "forbid"}
    repo_name: Optional[str] = None    # name of the repo to create (required unless remote_url is given)
    private: bool = True               # create the repo private (default) or public
    token: Optional[str] = None        # GitHub PAT (repo-creation + push); OPTIONAL — falls back to the caller's SAVED token
    org: Optional[str] = None          # create under this org instead of the user's account
    remote_url: Optional[str] = None   # skip creation and push to this (pre-created/empty) repo
    slug: Optional[str] = None         # target workspace (own slot or shared membership); omitted = the seed-slot workspace


class WorkspaceRenameBody(BaseModel):
    """Set a workspace slot's DISPLAY name (label only — the slug/parked dir are unchanged). Empty clears it."""
    model_config = {"extra": "forbid"}
    slug: str
    name: Optional[str] = None


class WorkspacePushBody(BaseModel):
    """Push a workspace's current branch to its GitHub home (origin / tina-publish), fast-forward only.
    ``slug`` targets one of the caller's workspaces (default = the primary); ``token`` is the caller's PAT.
    OPTIONAL — when omitted, the caller's SAVED reusable GitHub token (git_credentials) is used. Whichever
    token applies is used for this push only and NEVER stored on the workspace remote (P15)."""
    model_config = {"extra": "forbid"}
    slug: Optional[str] = None
    token: Optional[str] = None


class GitTokenBody(BaseModel):
    """Save (or, with an empty/omitted ``token``, CLEAR) the caller's reusable GitHub token — stored ONCE,
    server-side, and reused as the fallback credential for every git op across all their repos."""
    model_config = {"extra": "forbid"}
    token: Optional[str] = None


class WorkspacePullBody(BaseModel):
    """Fetch + fast-forward a workspace from its GitHub home. ``slug`` targets one of the caller's
    workspaces (default = primary); ``token`` (optional — public repos need none) is used for the fetch
    only and NEVER stored (P15). A divergence is refused, not merged/rebased/forced."""
    model_config = {"extra": "forbid"}
    slug: Optional[str] = None
    token: Optional[str] = None


class WorkspacePurposeBody(BaseModel):
    """Set a workspace's PURPOSE — a one-line statement of what it's for, stored IN the workspace so it
    travels when shared and is read into the agent's mount preamble. ``slug`` targets one of the caller's
    workspaces (default = primary); an empty ``purpose`` clears it."""
    model_config = {"extra": "forbid"}
    slug: Optional[str] = None
    purpose: str = ""


class InviteCreateBody(BaseModel):
    """Mint a scoped invite for a shared workspace (owner/contributor only). Returns the token ONCE."""
    model_config = {"extra": "forbid"}
    workspace_id: str
    role: str = "viewer"                 # viewer | contributor (never owner)
    expires_in_sec: int = 604800         # 7 days
    max_uses: int = 1
    mode: str = "open"                   # open (anyone-with-link) | restricted (allowed_emails only)
    allowed_emails: Optional[list[str]] = None  # restricted mode: the verified emails permitted to redeem


class InviteAcceptBody(BaseModel):
    """Redeem an invite token (any logged-in user). Idempotent per user."""
    model_config = {"extra": "forbid"}
    token: str


class RoleSetBody(BaseModel):
    """Flip a member's role (owner only) — the "change read/write permissions" DoD item."""
    model_config = {"extra": "forbid"}
    role: str                            # viewer | contributor | owner


class SharedNewBody(BaseModel):
    """CREATE a new shared workspace (top-level, caller becomes owner) — the bootstrap that makes a
    workspace shareable so invites can be minted against it. ``name`` → display + workspace-id base."""
    model_config = {"extra": "forbid"}
    name: str = "Shared workspace"


class SharedActiveBody(BaseModel):
    """Switch a shared workspace ON (mount) or OFF (hide) in the caller's active set — per-user, membership
    is unchanged."""
    model_config = {"extra": "forbid"}
    active: bool


class ArchiveBody(BaseModel):
    """Archive (collapse, keep) or un-archive one of the caller's own workspaces."""
    model_config = {"extra": "forbid"}
    archived: bool = True


class WorkspaceActivateBody(BaseModel):
    """ADD a workspace to the subject's active set (the additive mount set — WP-A2.1). Pass ``repo`` to
    clone/restore a git repo, or ``slug`` to activate an already-parked slot. Unlike swap it does NOT park
    the others — the private baseline and any other active workspaces stay mounted."""
    model_config = {"extra": "forbid"}
    repo: Optional[str] = None   # git URL to clone (first time) / restore (thereafter)
    ref: Optional[str] = None    # branch/tag/sha (defaults to main)
    slug: Optional[str] = None   # activate an already-parked slot directly (no repo needed)
    token: Optional[str] = None  # access token for a PRIVATE repo — clone only, never stored (P15)


class WorkspaceNewBody(BaseModel):
    """CREATE a brand-new BLANK workspace (seeded from the template) at a fresh slug and ADD it to the
    active set — the additive-model "new workspace" action. NOT a swap: nothing is parked/rebuilt/backed
    up. ``name`` (optional) → the new workspace's display label (default a unique "New workspace")."""
    model_config = {"extra": "forbid"}
    name: Optional[str] = None


class WorkspaceDeactivateBody(BaseModel):
    """REMOVE a workspace from the active set (park it — never destroyed). The private baseline cannot be
    deactivated (it is the subject's durable memory root)."""
    model_config = {"extra": "forbid"}
    slug: str


class MeetingStart(BaseModel):
    """Launch a live-meeting copilot for a REAL meeting. The tina-cloud bridge POSTs this once it has a
    bot in the meeting; the dispatch then tails the owner-authorized row's ``tc:meeting:{meeting_id}`` stream."""
    model_config = {"extra": "forbid"}
    platform: str               # google_meet | teams | zoom
    native_id: str              # the platform meeting id (e.g. a Google Meet code abc-defg-hij)
    meeting_id: str             # numeric meetings-domain row id; ownership is checked before dispatch
    subject: Optional[str] = None  # DERIVED from X-User-Id (P20); ignored if sent.
    title: Optional[str] = None


class MeetingProcess(BaseModel):
    """Toggle copilot PROCESSING for a meeting. on=false → no processing (raw transcript only);
    on=true → process the meeting (full-history backfill the first time, else resume live)."""
    model_config = {"extra": "forbid"}
    native_id: str
    platform: str = "google_meet"
    on: bool
    # P0 (cross-tenant leak fix): the meetings-domain ROW id (unique per meeting run). When the terminal
    # knows it (POST /bots returns it), the copilot's opt-in flag + cursor + processed stream key on it —
    # so a re-sent bot on the same native link, or a DIFFERENT tenant on the same link, can never
    # arm/clobber/read another meeting's processing. Falls back to native only when absent (legacy).
    meeting_id: Optional[str] = None
    subject: Optional[str] = None  # DERIVED from X-User-Id (P20); ignored if sent.


class PostMeetingRecapRequest(BaseModel):
    """Optional request payload for user-initiated post-meeting recap regeneration."""
    model_config = {"extra": "forbid"}
    meeting_type: Optional[str] = Field(default=None, max_length=40)


class SyncMeetingTasksRequest(BaseModel):
    """Optional request payload for idempotent backfill of completed meeting action items."""
    model_config = {"extra": "forbid"}
    slug: Optional[str] = Field(default=None, max_length=120)


class SyncSelectedMeetingTasksRequest(BaseModel):
    """Request payload for selectively syncing checked action items from one meeting."""
    model_config = {"extra": "forbid"}
    action_item_ids: list[str] = Field(..., min_length=1, max_length=12)
    slug: Optional[str] = Field(default=None, max_length=120)


# The meeting copilot's start brief. The in-container worker drives per-beat extraction with its own
# CARD_PROMPT; this is the envelope's entrypoint (continuity = the session file in the workspace).
_MEETING_BRIEF = (
    "You are the live meeting copilot. Watch the meeting transcript as it streams in and surface the "
    "people, companies, products, and projects worth tagging."
)


def _encode_sse_cursor(last: dict, tkey: str, okey: str, pkey: str | None = None) -> str:
    """Pack the per-stream redis cursors into ONE SSE event id (the browser echoes it as
    Last-Event-ID on reconnect → we resume EXACTLY from here, gapless). '-' = not-yet-read.
    Three parts since ADR 0027 (transcript|output|processed); the third is the proc-stream cursor."""
    parts = [last.get(tkey, "-"), last.get(okey, "-")]
    if pkey is not None:
        parts.append(last.get(pkey, "-"))
    return "|".join(str(p) for p in parts)


def _decode_sse_cursor(raw: str | None) -> "tuple[str | None, str | None, str | None]":
    """Last-Event-ID → (transcript_id, output_id, processed_id). None when absent/malformed (fresh
    connect). PAD-tolerant: a pre-ADR-0027 two-part id decodes with processed_id None — the caller
    replays the proc stream from the start (notes upsert by id client-side, so replay is idempotent
    and never drops the reconnect gap)."""
    if not raw or "|" not in raw:
        return (None, None, None)
    parts = (raw.split("|") + [None, None, None])[:3]
    return tuple(p if p and p != "-" else None for p in parts)  # type: ignore[return-value]


def _sse(events) -> Iterator[str]:
    for item in events:
        # ``None`` is the reader's idle tick → an SSE comment keepalive. Proxies (and the client's own
        # idle-stall detector) cut a byte-silent stream in ~18-30s; a long agent think is byte-silent for
        # minutes. The comment is invisible to EventSource parsing but keeps bytes flowing.
        if item is None:
            yield ": keepalive\n\n"
            continue
        # Each item is either a bare event dict, or (event, sse_id) — the id makes reconnects resumable.
        ev, sid = item if isinstance(item, tuple) else (item, None)
        prefix = f"id: {sid}\n" if sid else ""
        yield f"{prefix}data: {json.dumps(ev, ensure_ascii=False, allow_nan=False)}\n\n"


def _has_custom_model_endpoint(cfg: dict) -> bool:
    """True iff a per-user Settings → Models config selects a usable request-path provider.

    Custom endpoints require a URL; Bedrock and OpenAI modes use provider-specific auth/test paths,
    so their missing credentials should be reported by that provider rather than Claude's login check.
    """
    mode = (cfg.get("mode") or "").strip()
    if mode == "custom":
        return bool((cfg.get("base_url") or "").strip())
    if mode == "anthropic":
        return bool((cfg.get("api_key") or "").strip())
    return mode in {"antigravity", "bedrock", "groq", "deepseek", "gemini", "openai-api", "openai-subscription"}


def _model_creds_error_message() -> str:
    keys = ", ".join(missing_capability_keys("model_inference"))
    return (
        "No model credentials are configured, so the agent cannot run. "
        f"Set one of {keys} in the deployment environment "
        "(deploy/compose/.env for the compose stack, then `make all`), "
        "or add a custom endpoint under Settings → Models."
    )


MEETING_CHAT_TRANSCRIPT_SEGMENTS = 400  # bound the live transcript folded into a meeting-chat prompt
MEETING_CHAT_TRANSCRIPT_MAX_CHARS = 48_000
MEETING_CHAT_SEGMENT_MAX_CHARS = 2_000
_MEETING_STREAM_MAX_ENTRIES = 2000
_TRANSCRIPT_OMITTED_BANNER = "[Earlier transcript omitted for length — showing the most recent segments]\n"


def _bound_transcript_lines(lines: list[str], *, max_chars: int = MEETING_CHAT_TRANSCRIPT_MAX_CHARS) -> str:
    """Keep the most recent transcript lines within ``max_chars`` so grounding never overflows context."""
    if not lines:
        return ""
    total = sum(len(line) for line in lines) + max(0, len(lines) - 1)
    if total <= max_chars:
        return "\n".join(lines)
    budget = max(256, max_chars - len(_TRANSCRIPT_OMITTED_BANNER))
    kept_rev: list[str] = []
    used = 0
    for line in reversed(lines):
        sep = 1 if kept_rev else 0
        if used + sep + len(line) <= budget:
            kept_rev.append(line)
            used += sep + len(line)
        else:
            if not kept_rev:
                kept_rev.append(line[: max(64, budget - 16)] + "...[truncated]")
            break
    kept_rev.reverse()
    return _TRANSCRIPT_OMITTED_BANNER + "\n".join(kept_rev)


def _read_bounded_stream_tail(client, key: str, *, max_entries: int = _MEETING_STREAM_MAX_ENTRIES) -> list:
    """Read at most ``max_entries`` latest entries from a Redis stream in chronological order."""
    xrevrange = getattr(client, "xrevrange", None)
    if callable(xrevrange):
        rows = xrevrange(key, count=max_entries)
        return list(reversed(rows))
    try:
        return list(client.xrange(key, count=max_entries))
    except TypeError:
        return list(client.xrange(key))[-max_entries:]


def _fold_meeting_transcript(redis_url: "str | None", stream_key: str, *, limit: int) -> str:
    """Fold the live transcript Stream ``tc:meeting:{stream_key}`` — the SAME stream the meeting copilot
    tails (worker/meeting.py) and the terminal renders — into ordered ``speaker: text`` lines for chat
    grounding. ``stream_key`` is the meetings-domain ROW id (P0 cross-tenant leak fix: the carrier keys
    on the row id, never the native id which collides across tenants/re-sends). Refining live drafts are
    upserted by ``segment_id`` (latest text wins, no duplicate), arrival order preserved, bounded to the
    last ``limit`` segments. Best-effort: returns "" when redis is unwired or the stream is empty."""
    if not redis_url:
        return ""
    r = None
    try:
        import redis

        r = redis.from_url(redis_url, decode_responses=True)
        rows = _read_bounded_stream_tail(r, f"tc:meeting:{stream_key}")
    except Exception as exc:  # noqa: BLE001 — grounding is best-effort; never fail the chat turn
        logger.warning("could not read transcript for %s: %s", stream_key, exc)
        return ""
    finally:
        _close_redis(r)
    order: list[str] = []
    seg_by_id: dict[str, dict] = {}
    for entry_id, fields in rows:
        payload = json.loads(fields.get("payload", "{}"))
        if payload.get("type") == "session_end":
            continue
        for i, seg in enumerate(payload.get("segments", [])):
            sid = str(seg.get("segment_id") or f"{entry_id}:{i}")
            if sid not in seg_by_id:
                order.append(sid)
            seg_by_id[sid] = seg
    lines: list[str] = []
    for sid in order[-limit:]:
        seg = seg_by_id[sid]
        text = (seg.get("text") or "").strip()
        if not text:
            continue
        if len(text) > MEETING_CHAT_SEGMENT_MAX_CHARS:
            text = text[:MEETING_CHAT_SEGMENT_MAX_CHARS] + "…"
        speaker = (seg.get("speaker") or "Speaker").strip()[:120]
        lines.append(f"{speaker}: {text}")
    return _bound_transcript_lines(lines)


def _fold_meeting_processed(redis_url: "str | None", stream_key: str, *, limit: int) -> str:
    """Fold the PROCESSED-notes Stream ``proc:meeting:{stream_key}`` (processed-notes.v1 — the copilot's
    cleaned transcript; single writer worker/meeting.py) into ordered ``speaker: text`` lines for
    post-meeting chat grounding. Notes upsert by id (a refining pass upgrades in place), the ``view_end``
    terminal marker is skipped, order preserved, bounded to the last ``limit`` notes. Best-effort:
    returns "" when redis is unwired, the stream is empty, or entries are malformed."""
    if not redis_url:
        return ""
    r = None
    try:
        import redis

        r = redis.from_url(redis_url, decode_responses=True)
        rows = _read_bounded_stream_tail(r, f"proc:meeting:{stream_key}")
    except Exception as exc:  # noqa: BLE001 — grounding is best-effort; never fail the chat turn
        logger.warning("could not read processed notes for %s: %s", stream_key, exc)
        return ""
    finally:
        _close_redis(r)
    order: list[str] = []
    note_by_id: dict[str, dict] = {}
    for entry_id, fields in rows:
        if fields.get("type") == "view_end":
            continue
        raw = fields.get("note")
        if not raw:
            continue
        try:
            note = json.loads(raw)
        except (TypeError, ValueError):
            continue
        nid = str(note.get("id") or entry_id)
        if nid not in note_by_id:
            order.append(nid)
        note_by_id[nid] = note
    lines: list[str] = []
    for nid in order[-limit:]:
        note = note_by_id[nid]
        text = (note.get("text") or "").strip()
        if not text or note.get('stale'):
            continue
        if len(text) > MEETING_CHAT_SEGMENT_MAX_CHARS:
            text = text[:MEETING_CHAT_SEGMENT_MAX_CHARS] + "…"
        speaker = (note.get("speaker") or "Speaker").strip()[:120]
        lines.append(f"{speaker}: {text}")
    return _bound_transcript_lines(lines)


def _meeting_grounding(
    active: "dict | None", session: str, prompt: str, redis_url: "str | None", *,
    saved_segments: "list[dict] | None" = None,
    on_source: "Callable[[dict], None] | None" = None,
) -> "tuple[dict, list[str], str]":
    """Cookbook #1 — chat grounding in the terminal's ACTIVE meeting, branched by the meeting's
    LIFECYCLE PHASE (design-spec meeting-lifecycle-v2, W4; steering templates + the _global override
    live in control_plane/meeting_steering.py):

      prep (idle/scheduled)          — no transcript fold (none exists); steer toward preparation,
                                       naming the bound prep workspace when the client sent one.
      live (default; absent status)  — fold ``tc:meeting:{row}`` fresh on every turn — a legacy
                                       client that sends no status keeps exactly this behavior.
      post (completed/failed/stopped)— fold the PROCESSED notes ``proc:meeting:{row}``; fall back to
                                       the raw transcript; if neither exists say so plainly (fail loud,
                                       never fabricate).

    The caller resolves access and the exact row before invoking this helper. Returns
    plain chat context when the active tab isn't a meeting."""
    a = active or {}
    if a.get("kind") != "meeting":
        return ({"kind": "none", "session": session}, [], prompt)
    m = a.get("meeting") or a  # tolerate {kind, meeting:{…}} or a flat {kind, platform, native_id}
    native = m.get("native_id") or m.get("ref")
    if not native:
        return ({"kind": "none", "session": session}, [], prompt)
    platform = m.get("platform") or "google_meet"
    # A chat turn (trigger "message"), not a live-meeting serve — the transcript travels in the prompt,
    # so the dispatch context stays plain (no meeting env / serve path is engaged for a chat).
    ctx = {"kind": "none", "session": session}
    # P0 (cross-tenant leak fix): read the streams by the meetings-domain ROW id (``meeting_id``),
    # which the terminal passes on the active meeting — the carriers key on it, never the native id
    # (which would fold a DIFFERENT tenant's / an older row's transcript into this user's chat).
    # Fall back to native only when the client didn't send a row id (legacy), documented as best-effort.
    stream_key = str(m.get("meeting_id") or native)
    status = str(m.get("status") or "").strip().lower()
    phase = meeting_steering.phase_for(status)
    fields = {
        "title": str(m.get("title") or "").strip() or str(native),
        "platform": platform,
        "native": str(native),
    }

    def report(source: str):
        if on_source is not None:
            on_source({"type": "meeting-grounding", "meeting_id": stream_key,
                       "title": fields["title"], "source": source})

    def saved_text() -> str:
        lines = []
        for segment in (saved_segments or [])[-MEETING_CHAT_TRANSCRIPT_SEGMENTS:]:
            if isinstance(segment, dict) and isinstance(segment.get("text"), str) and segment["text"].strip():
                text = segment["text"].strip()
                if len(text) > MEETING_CHAT_SEGMENT_MAX_CHARS:
                    text = text[:MEETING_CHAT_SEGMENT_MAX_CHARS] + "…"
                speaker = str(segment.get("speaker") or "Speaker").strip()[:120]
                lines.append(f"{speaker}: {text}")
        return _bound_transcript_lines(lines)

    if phase == "prep":
        report("prep")
        when = str(m.get("scheduled_at") or "").strip()
        fields["when"] = f", scheduled for {when}" if when else " (no time set yet)"
        workspace = str(m.get("workspace_id") or "").strip()
        fields["workspace"] = (
            f"The prep workspace bound to this meeting is \"{workspace}\" — ground your research and "
            f"write the brief there (its kg/ entities cover the attendees and companies). "
            if workspace
            else (
                "No shared prep workspace is bound to this meeting — the brief lives (or will live) "
                "as this meeting's note under kg/entities/meeting/ in the user's OWN workspace, "
                "reused across the meeting's series. "
            )
        )
        return (ctx, [], meeting_steering.render("prep", fields) + prompt)

    if phase == "post":
        fields["failed"] = " — the bot FAILED during this meeting" if status == "failed" else ""
        folded = _fold_meeting_processed(redis_url, stream_key, limit=MEETING_CHAT_TRANSCRIPT_SEGMENTS)
        if folded:
            fields["source"] = "processed notes (cleaned transcript)"
        else:
            folded = _fold_meeting_transcript(redis_url, stream_key, limit=MEETING_CHAT_TRANSCRIPT_SEGMENTS)
            fields["source"] = "raw transcript"
        source = "processed" if fields["source"].startswith("processed") else "transcript"
        if not folded:
            folded = saved_text()
            fields["source"] = "saved transcript"
            source = "saved"
        if not folded:
            report("empty")
            return (ctx, [], meeting_steering.NO_RECORD_POST.format(**fields) + prompt)
        report(source)
        fields["transcript"] = folded
        return (ctx, [], meeting_steering.render("post", fields) + prompt)

    transcript = _fold_meeting_transcript(redis_url, stream_key, limit=MEETING_CHAT_TRANSCRIPT_SEGMENTS)
    source = "transcript"
    if not transcript:
        transcript = saved_text()
        source = "saved"
    if transcript:
        report(source)
        fields["transcript"] = transcript
        preamble = meeting_steering.render("live", fields)
    else:
        report("empty")
        preamble = meeting_steering.NO_TRANSCRIPT_LIVE.format(platform=platform, native=native)
    return (ctx, [], preamble + prompt)


# The grounding/user-message boundary marker. Every server-folded context block (kg-links + mounts,
# added by the WORKER, land BEFORE the user prompt too; schedule digest; meeting/workspace grounding)
# sits BEFORE this sentinel; the user's actual words are AFTER it. The terminal strips everything up to
# and including it in ONE cut — robust to preamble wording drift, unlike per-block regexes. An HTML
# comment so the model treats it as inert. Old chats (no sentinel) fall back to the client's regexes.
CONTEXT_SENTINEL = "<!--tina:user-input-below-->"


# ── terminal-state context bundle (slice 1) — the grounding orchestrator ────────────────────────────
# A chat turn's prompt is assembled [ambient <schedule> digest] + [focus fold] + user prompt.
#   ambient — the schedule digest, SURFACE-GATED (Meetings list / Today tab / meeting-ish tab focused)
#             with the user's explicit include.schedule toggle beating the gate either way.
#   focus   — meeting/prep (delegates to _meeting_grounding, ENRICHED with the server row so a cold
#             client store can't ground a planned meeting as live), workspace (purpose + README head),
#             today (the full-day digest REPLACES ambient), file/none (unchanged).
# Everything stays inside the trusted control plane and rides the prompt (P15); ctx stays "none".

_AMBIENT_TAB_KINDS = {"today", "meeting", "meetingPrep"}


def _ambient_gated(context: "ChatContextBody | None") -> bool:
    """Digest on/off: explicit ``include.schedule`` wins; absent → on iff the user is on a
    meetings-relevant surface. No context (legacy client) → off (old behavior)."""
    if context is None:
        return False
    include = context.include or {}
    if isinstance(include.get("schedule"), bool):
        return include["schedule"]
    surface = context.surface or {}
    if surface.get("list") == "meetings":
        return True
    tab = surface.get("tab") or {}
    if tab.get("kind") in _AMBIENT_TAB_KINDS:
        return True
    focus = context.focus or {}
    return focus.get("kind") == "today"


_WORKSPACE_README_LINES = 60
_WORKSPACE_README_CHARS = 3000


def _fold_workspace_grounding(mounts: "list", slug: str) -> str:
    """The workspace-focus preamble: purpose + README head for the mount matching ``slug``.
    FAIL-CLOSED: a slug outside the caller's active/shared mounts folds nothing — the mount set
    IS the authorization; we never read a workspace the turn couldn't see."""
    mount = next((m for m in mounts if getattr(m, "slug", None) == slug
                  or getattr(m, "workspace_id", None) == slug), None)
    if mount is None:
        return ""
    name = str(getattr(mount, "name", "") or slug)
    try:
        purpose = read_purpose(mount.path) or ""
    except Exception:  # noqa: BLE001
        purpose = ""
    purpose_part = f" Its purpose: {purpose.strip()}." if purpose.strip() else ""
    readme = ""
    try:
        text = (Path(mount.path) / "README.md").read_text(encoding="utf-8")
        readme = "\n".join(text.splitlines()[:_WORKSPACE_README_LINES])[:_WORKSPACE_README_CHARS]
    except OSError:
        readme = ""
    fields = {"name": name, "slug": slug, "purpose": purpose_part, "readme": readme}
    if not readme.strip():
        return meeting_steering.NO_README_WORKSPACE_FOCUS.format(**fields)
    return meeting_steering.render("workspace_focus", fields)


def _authorized_meeting_focus(focus, rows, meeting_document):
    client = focus.get("meeting") or focus
    if not isinstance(client, dict):
        raise HTTPException(422, "Invalid meeting selection")
    row_id = client.get("meeting_id")
    if row_id is None:
        native = client.get("native_id") or client.get("ref")
        if native and re.fullmatch(r"[1-9]\d*", str(native), re.ASCII):
            row_id = native
        elif native:
            # Older clients sent only the room code. Reused links need an exact selection.
            matches = [row for row in rows if row.get("native_meeting_id") == native
                       and (not client.get("platform") or row.get("platform") == client["platform"])]
            if len(matches) == 1:
                row_id = matches[0].get("id")
    if not re.fullmatch(r"[1-9]\d{0,18}", str(row_id), re.ASCII):
        raise HTTPException(404, "Select an accessible meeting before sending")
    if meeting_document is None:
        raise HTTPException(503, "Meeting access is temporarily unavailable")
    row = meeting_document(int(row_id))
    if not isinstance(row, dict) or str(row.get("id")) != str(row_id):
        raise HTTPException(404, "Selected meeting is unavailable")
    data = row.get("data") or {}
    platform = row.get("platform") or "unknown"
    native_id = row.get("native_meeting_id") or str(row_id)
    label = _platform_display_label(str(platform))
    return {
        "kind": "meeting", "meeting_id": row["id"], "status": row.get("status"),
        "platform": platform, "native_id": native_id,
        "title": data.get("title") or f"{label} · {native_id}",
        "scheduled_at": data.get("scheduled_at"), "workspace_id": data.get("workspace_id"),
    }, row.get("segments") or []


_PLATFORM_LABELS = {
    "google_meet": "Google Meet",
    "teams": "Microsoft Teams",
    "zoom": "Zoom",
    "jitsi": "Jitsi Meet",
    "discord": "Discord",
}


def _platform_display_label(raw: str) -> str:
    cleaned = raw.strip()
    return _PLATFORM_LABELS.get(cleaned.lower(), cleaned)


_UI_STATE_VIEWS = frozenset({"home", "meetings", "meeting", "tasks", "knowledge", "ask", "routines", "settings"})
_UI_STATE_TASK_STATUSES = frozenset({"all", "open", "doing", "blocked", "done", "overdue"})
_UI_STATE_ROOT_FILES = frozenset({"README.md", "onboarding.md", "CLAUDE.md"})
_UI_STATE_ROOT_DIRS = frozenset({"kg", "wiki", "notes", "sources", "concepts", "docs", "mail"})
_UI_STATE_CTRL_RE = re.compile(r"[\x00-\x1f\x7f\u0085\u2028\u2029\[\]\"`·\r\n\t]+")


def _safe_ui_doc_path(raw: object) -> Optional[str]:
    if not isinstance(raw, str) or not raw or len(raw) > 240:
        return None
    if raw.startswith("/") or raw.endswith("/") or "\\" in raw or _UI_STATE_CTRL_RE.search(raw):
        return None
    parts = raw.split("/")
    if len(parts) > 10:
        return None
    if any(not p or p != p.strip() or p in (".", "..") or p.startswith(".") for p in parts):
        return None
    if parts[0].lower() in ("_system", "_attached"):
        return None
    if not parts[-1].lower().endswith(".md") or parts[-1].lower() == ".md":
        return None
    if raw not in _UI_STATE_ROOT_FILES and not (len(parts) >= 2 and parts[0] in _UI_STATE_ROOT_DIRS):
        return None
    return raw


def _format_ui_state_preamble(
    ui_state: object,
    *,
    mounts_loader: "Callable[[], list]",
    focus_kind: Optional[str],
) -> str:
    """Validate and format a single read-only metadata line from CopilotKit ``ui_state``.
    Fail-closed: workspace slugs are checked against authorized mounts so clients cannot probe
    unauthorized workspaces, and no free-text instructions are ever forwarded."""
    if not isinstance(ui_state, dict):
        return ""
    raw_view = ui_state.get("view")
    view = raw_view.strip().lower() if isinstance(raw_view, str) else ""
    if view not in _UI_STATE_VIEWS:
        return ""

    authorized_slugs: Optional[set[str]] = None

    def _is_authorized_slug(candidate: str) -> bool:
        nonlocal authorized_slugs
        if candidate == "personal":
            return True
        if authorized_slugs is None:
            authorized_slugs = set()
            try:
                for m in mounts_loader() or []:
                    s = getattr(m, "slug", None)
                    wid = getattr(m, "workspace_id", None)
                    if isinstance(s, str) and s.strip() and not s.startswith("_"):
                        authorized_slugs.add(s.strip())
                    if isinstance(wid, str) and wid.strip() and not wid.startswith("_"):
                        authorized_slugs.add(wid.strip())
            except Exception:  # noqa: BLE001 — fail closed on mount lookup failure
                authorized_slugs = set()
        return candidate in authorized_slugs

    parts: list[str] = [f"view={view}"]
    extra_signal = False

    raw_mid = ui_state.get("active_meeting_id")
    if (
        focus_kind != "meeting"
        and isinstance(raw_mid, int)
        and not isinstance(raw_mid, bool)
        and 1 <= raw_mid <= (1 << 53) - 1
    ):
        parts.append(f"meeting_id={raw_mid}")
        extra_signal = True

    raw_ws = ui_state.get("active_workspace_slug")
    ws_rejected = False
    if isinstance(raw_ws, str):
        ws_cand = raw_ws.strip()
        if ws_cand:
            if len(ws_cand) <= 120 and _is_authorized_slug(ws_cand):
                parts.append(f"workspace={ws_cand}")
                extra_signal = True
            else:
                ws_rejected = True

    safe_doc = None if ws_rejected else _safe_ui_doc_path(ui_state.get("active_doc_path"))
    if safe_doc and focus_kind != "file":
        parts.append(f"doc={safe_doc}")
        extra_signal = True

    raw_tf = ui_state.get("tasks_filter")
    if isinstance(raw_tf, dict):
        tf_status = raw_tf.get("status")
        if isinstance(tf_status, str) and tf_status.strip().lower() in _UI_STATE_TASK_STATUSES:
            st_norm = tf_status.strip().lower()
            if st_norm != "all":
                parts.append(f"tasks_status={st_norm}")
                extra_signal = True
        tf_ws = raw_tf.get("workspace")
        if isinstance(tf_ws, str):
            tw = tf_ws.strip()
            if tw == "personal" or (tw and tw != "all" and len(tw) <= 120 and _is_authorized_slug(tw)):
                parts.append(f"tasks_workspace={tw}")
                extra_signal = True
        tf_search = raw_tf.get("search")
        if isinstance(tf_search, str):
            clean_q = " ".join(_UI_STATE_CTRL_RE.sub(" ", tf_search).split()).strip()[:80]
            if clean_q:
                parts.append(f'tasks_search="{clean_q}"')
                extra_signal = True

    # Avoid noisy metadata on plain Ask/Home turns when no sub-context is active.
    if view in ("ask", "home") and not extra_signal:
        return ""
    return f"[UI state (read-only metadata): {' · '.join(parts)}]\n\n"


def _context_grounding(
    body: "ChatBody", session: str, redis_url: "str | None", *,
    schedule_rows: "Callable[[], list[dict]]",
    workspace_mounts: "Callable[[], list]",
    meeting_document: "Callable[[int], dict] | None" = None,
    on_meeting_source: "Callable[[dict], None] | None" = None,
) -> "tuple[dict, list[str], str]":
    """Assemble the turn's grounding from the context bundle (or the legacy ``active``).
    ``schedule_rows`` / ``workspace_mounts`` are LAZY — fetched only for the branches that
    need them, and both degrade to empty on failure (a bundle must never fail the turn)."""
    prompt = body.prompt
    context = body.context
    focus = context.focus if context is not None else body.active
    ctx = {"kind": "none", "session": session}

    ambient = _ambient_gated(context)
    kind = (focus or {}).get("kind")
    client_meeting = (focus.get("meeting") or focus) if kind == "meeting" else {}
    need_rows = ambient or kind == "today" or (isinstance(client_meeting, dict)
                                               and kind == "meeting" and client_meeting.get("meeting_id") is None)
    rows: "list[dict]" = []
    if need_rows:
        try:
            rows = schedule_rows() or []
        except Exception:  # noqa: BLE001 — best-effort by contract
            rows = []

    tz = context.tz if context is not None else None
    preamble = ""
    ui_meta = _format_ui_state_preamble(
        context.ui_state if context is not None else None,
        mounts_loader=workspace_mounts,
        focus_kind=kind if isinstance(kind, str) else None,
    )
    if kind == "today":
        digest = schedule_digest_mod.build_schedule_digest(rows, tz=tz, full_day=True)
        if digest:
            preamble = digest + meeting_steering.render("schedule", {})
        return (ctx, [], ui_meta + preamble + prompt)

    if ambient:
        digest = schedule_digest_mod.build_schedule_digest(rows, tz=tz)
        if digest:
            preamble = digest + meeting_steering.render("schedule", {})

    if kind == "meeting":
        verified, segments = _authorized_meeting_focus(focus, rows, meeting_document)
        _c, _t, folded_prompt = _meeting_grounding(
            verified, session, prompt, redis_url, saved_segments=segments, on_source=on_meeting_source,
        )
        return (_c, _t, ui_meta + preamble + folded_prompt if (ui_meta or preamble) else folded_prompt)

    if kind == "workspace" and (focus or {}).get("slug"):
        try:
            mounts = workspace_mounts() or []
        except Exception:  # noqa: BLE001
            mounts = []
        preamble += _fold_workspace_grounding(mounts, str(focus["slug"]))
        return (ctx, [], ui_meta + preamble + prompt)

    # file focus stays client-side-preambled; none/unknown kinds fold nothing extra
    return (ctx, [], ui_meta + preamble + prompt)


def _configured_chat_toolbelt() -> list[str]:
    """The deployment-owned MCP allowlist for chat; clients cannot add capabilities."""
    try:
        names = json.loads(os.environ.get("TINA_CHAT_TOOLBELT", "[]"))
    except json.JSONDecodeError:
        return []
    if not isinstance(names, list):
        return []
    return list(dict.fromkeys(
        name.strip() for name in names if isinstance(name, str) and name.strip()
    ))


# ── SSE ownership gate (P0 cross-tenant leak fix — the SSE sibling of the by-id REST check) ──────────
# The live SSE feed `GET /api/meeting/stream` is keyed on a CALLER-SUPPLIED row id (`meeting_id`) and a
# `session_uid`. Row ids are sequential ints, so without an ownership check any authenticated user B could
# `EventSource(...?meeting_id=<A_row>&session_uid=<A_native>)` and stream tenant A's live transcript +
# copilot cards — an ACTIVE, enumerable cross-tenant read. We mirror the WS `/ws` pattern (gateway
# `authorize_subscribe` → `Meeting.user_id == user_id`) and the by-id REST path (`get_transcript_by_id`
# owner-scopes in SQL): verify the caller OWNS the row BEFORE opening the redis stream. Fail CLOSED.
#
# agent-api has no meetings DB; it asks meeting-api `GET /meetings/{meeting_id}` forwarding the
# gateway-injected `X-User-Id` (meeting-api's `_resolve_user_id` trusts it exactly as its by-id path does)
# — a row owned by another user (or absent) returns 404 there → we treat it as NOT-OWNED. The returned
# record's `native_meeting_id` also lets us confirm the requested `session_uid` belongs to the SAME owned
# meeting, so B can't pair its own row with A's native to sniff A's copilot out-stream. Returns the owned
# meeting record (dict) on success, else None. Injectable so the L2 suite drives it over a fake.
def _http_meeting_owner_lookup(meeting_api_url: str):
    """Build the default owner-lookup: GET {meeting_api_url}/meetings/{id} with the caller's X-User-Id.
    Returns a callable ``(user_id: str, meeting_id: str) -> dict | None`` (the owned meeting record, or
    None when the row is absent / owned by someone else / meeting-api is unreachable — fail-closed)."""
    import urllib.error
    import urllib.request

    base = (meeting_api_url or "").rstrip("/")

    def _lookup(user_id: str, meeting_id: str) -> "dict | None":
        if not base or not user_id or not str(meeting_id).isdigit():
            return None  # non-numeric row id can't be an owned meeting row → fail closed
        try:
            req = urllib.request.Request(
                f"{base}/meetings/{int(meeting_id)}", headers={"X-User-Id": str(user_id)})
            with urllib.request.urlopen(req, timeout=5) as resp:
                if resp.status != 200:
                    return None
                return json.loads(resp.read().decode() or "null")
        except urllib.error.HTTPError:
            return None   # 404 (not owned / absent) or any other status → refuse
        except Exception:  # noqa: BLE001 — meeting-api unreachable → fail CLOSED, never open the stream
            return None

    return _lookup


def _require_owned_meeting(
    lookup: Callable[[str, str], dict | None],
    subject: str,
    meeting_id: str,
    native_id: str,
    platform: str,
) -> dict:
    """Resolve a caller-supplied row id and bind its native id/platform to the authenticated owner."""
    raw_id = str(meeting_id or "")
    if not raw_id.isdigit():
        raise HTTPException(status_code=403, detail="not authorized for this meeting")
    row_id = str(int(raw_id))
    row = lookup(subject, row_id)
    if not isinstance(row, dict):
        raise HTTPException(status_code=403, detail="not authorized for this meeting")
    row_native = row.get("native_meeting_id") or row.get("platform_specific_id")
    if (str(row.get("id") or row_id) != row_id
            or str(row_native or "") != native_id
            or str(row.get("platform") or "") != platform):
        raise HTTPException(status_code=403, detail="not authorized for this meeting")
    return row


_DIRECT_TRANSLATE_HTTP_CLIENT = None


def _pooled_translate_http_client():
    """Shared keep-alive httpx.Client for live translation (avoids per-phrase TCP/TLS handshakes)."""
    global _DIRECT_TRANSLATE_HTTP_CLIENT
    if _DIRECT_TRANSLATE_HTTP_CLIENT is None:
        import httpx
        _DIRECT_TRANSLATE_HTTP_CLIENT = httpx.Client(
            timeout=30.0,
            limits=httpx.Limits(max_connections=16, max_keepalive_connections=8),
        )
    return _DIRECT_TRANSLATE_HTTP_CLIENT


_BEDROCK_MODEL_PREFIXES = (
    "amazon.",
    "anthropic.",
    "us.",
    "global.",
    "eu.",
    "apac.",
    "meta.",
    "mistral.",
    "cohere.",
    "ai21.",
    "deepseek.",
)


def _is_bedrock_model_id(model_id: str) -> bool:
    """Return True when ``model_id`` looks like an AWS Bedrock dotted model or inference-profile ID."""
    lower = model_id.strip().lower()
    return "/" not in lower and lower.startswith(_BEDROCK_MODEL_PREFIXES)


def _compatible_translation_model(provider: str, base_model: str | None, *, draft: bool) -> str | None:
    """Pick a Live Translate model override only when it matches the active provider's ID format.

    Prevents platform defaults like ``TINA_TRANSLATION_DRAFT_MODEL=amazon.nova-micro-v1:0`` from
    overriding BYOK subjects using OpenAI, Groq, Anthropic, or ChatGPT Subscription models.
    """
    from shared.translation_draft import (
        translation_draft_model_override,
        translation_model_override,
    )

    candidates = (
        [translation_draft_model_override(), translation_model_override()]
        if draft
        else [translation_model_override()]
    )
    for candidate in candidates:
        if not candidate:
            continue
        is_bedrock = _is_bedrock_model_id(candidate)
        if provider == "bedrock-converse":
            if is_bedrock:
                return candidate
        elif provider == "anthropic":
            if not is_bedrock and candidate.lower().startswith("claude"):
                return candidate
        else:
            if not is_bedrock and not candidate.lower().startswith("claude"):
                return candidate
    return base_model


def _direct_translate_completion(
    dispatcher: Dispatcher,
    subject: str,
    *,
    text: str,
    target_language: str | None,
    context: list[dict] | None = None,
    speaker: str | None = None,
    speakers: list[str] | None = None,
    meeting_context: dict | None = None,
    following: list[str] | None = None,
    draft: bool = False,
    mode: Literal["translate", "clean"] = "translate",
) -> str | None:
    """Fast-path live translation directly over HTTP/Bedrock CompletionPort (no worker cold-start).

    Applies Cicada-inspired latency optimizations:
    - Provider-aware thinking/reasoning suppression (``disable_thinking=True``) + tight ``max_tokens``.
    - Priority concurrency & 429 cooldown gating (``PRIORITY_TRANSLATE`` ahead of background notes).
    - Optional ephemeral ``draft=True`` mode for unfinished live tails (short timeout, silent None on failure).

    Returns ``None`` when the subject's effective provider is CLI-backed (e.g. ``claude-cli``) or
    lacks direct HTTP endpoint/credentials in ``agent-api``, allowing the caller to fall back
    cleanly to the isolated worker path.
    """
    from llm.anthropic_api import AnthropicCompletion
    from llm.errors import completion_failure_code, http_status_code
    from llm.openai_compat import OpenAICompatCompletion
    from llm.openai_responses import OpenAIResponsesCompletion
    from shared.llm_priority_gate import PRIORITY_TRANSLATE, default_provider_gate, scope_for_url
    from shared.translation_prompt import (
        TRANSLATION_BATCH_SEPARATOR,
        TRANSLATION_LANGUAGES,
        clean_draft_fragment,
        clean_phrase_batch,
        clean_single_phrase,
        translate_draft_fragment,
        translate_phrase_batch,
        translate_single_phrase,
    )
    from shared.translation_draft import (
        default_google_draft_translator,
        draft_provider_mode,
        translation_provider_mode,
    )
    from shared.translation_text import TRANSLATION_FAILURE_STATUS

    language_name = TRANSLATION_LANGUAGES.get(target_language) if isinstance(target_language, str) else None
    if not language_name or not isinstance(text, str) or not text.strip() or len(text) > 10000:
        if draft:
            return None
        raise HTTPException(status_code=400, detail="Invalid translation input")

    # Cicada ultra-fast Google-only mode for finalized live translation (~400ms vs ~8-10s heavy LLM).
    # Falls through gracefully to the configured LLM if gtx is transiently rate-limited/unavailable.
    # Never route same-language clean ASR through Google Translate.
    if mode != "clean" and not draft and translation_provider_mode() == "google":
        parts = text.split(TRANSLATION_BATCH_SEPARATOR) if TRANSLATION_BATCH_SEPARATOR in text else [text]
        if parts and len(parts) <= 8 and all(p.strip() for p in parts):
            translated_parts = default_google_draft_translator().translate_batch(
                parts, source="auto", target=target_language or "en",
            )
            if translated_parts is not None and len(translated_parts) == len(parts):
                return TRANSLATION_BATCH_SEPARATOR.join(translated_parts)

    settings = dispatcher.settings
    env: dict[str, str] = {}
    if settings is not None:
        if settings.agent_model:
            env["TINA_AGENT_MODEL"] = settings.agent_model
        if settings.meeting_model:
            env["TINA_MEETING_MODEL"] = settings.meeting_model
        if settings.llm_provider:
            env["TINA_LLM_PROVIDER"] = settings.llm_provider
        if settings.llm_model:
            env["TINA_LLM_MODEL"] = settings.llm_model
    model_config = dispatcher.resolve_model_config(subject)
    if isinstance(model_config, dict) and str(model_config.get("meeting_use_default") or "").strip().lower() == "true":
        return None
    if model_config:
        overlay_model_config(
            env,
            model_config,
            allowlist=settings.model_allowlist if settings is not None else "",
            subject=subject,
        )
    for key in MODEL_AUTH_ENV_ALLOWLIST:
        val = (os.environ.get(key) or "").strip()
        if val and key not in env:
            env[key] = val

    provider = (env.get("TINA_LLM_PROVIDER") or "").strip() or "openai-compat"
    base_model = (env.get("TINA_MEETING_MODEL") or env.get("TINA_LLM_MODEL") or "").strip() or None
    model = _compatible_translation_model(provider, base_model, draft=draft)
    req_timeout = 8.0 if draft else 30.0
    max_toks = 160 if draft else 768
    gate_scope = f"provider:{provider}"
    comp = None
    if provider == "openai-compat":
        base_url = (env.get("TINA_LLM_BASE_URL") or env.get("ANTHROPIC_BASE_URL") or "").strip()
        api_key = (
            env.get("TINA_LLM_API_KEY")
            or env.get("ANTHROPIC_AUTH_TOKEN")
            or env.get("ANTHROPIC_API_KEY")
            or ""
        ).strip()
        if not base_url:
            return None
        gate_scope = scope_for_url(base_url, fallback=gate_scope)
        extra_kwargs: dict = {"disable_thinking": True}
        if "api.groq.com" in base_url.lower() and model and "gpt-oss" in model.lower():
            extra_kwargs["reasoning_effort"] = "low"
        try:
            comp = OpenAICompatCompletion(
                base_url=base_url,
                api_key=api_key,
                model=model,
                timeout=req_timeout,
                client=_pooled_translate_http_client(),
                temperature=0.0 if draft else 0.2,
                max_tokens=max_toks,
                **extra_kwargs,
            )
        except TypeError:
            comp = OpenAICompatCompletion(base_url=base_url, api_key=api_key, model=model, timeout=req_timeout)
    elif provider == "openai-responses":
        base_url = (env.get("TINA_LLM_BASE_URL") or "https://api.openai.com/v1").strip()
        api_key = (
            env.get("TINA_LLM_API_KEY")
            or env.get("OPENAI_API_KEY")
            or env.get("ACCESS_TOKEN")
            or ""
        ).strip()
        if not api_key:
            return None
        gate_scope = scope_for_url(base_url, fallback=gate_scope)
        try:
            comp = OpenAIResponsesCompletion(
                base_url=base_url, api_key=api_key, model=model, timeout=req_timeout,
                client=_pooled_translate_http_client(),
                max_output_tokens=max_toks, disable_thinking=True,
            )
        except TypeError:
            comp = OpenAIResponsesCompletion(base_url=base_url, api_key=api_key, model=model, timeout=req_timeout)
    elif provider == "anthropic":
        base_url = (env.get("TINA_LLM_BASE_URL") or "https://api.anthropic.com").strip()
        api_key = (
            env.get("TINA_LLM_API_KEY")
            or env.get("ANTHROPIC_AUTH_TOKEN")
            or env.get("ANTHROPIC_API_KEY")
            or ""
        ).strip()
        if not api_key:
            return None
        gate_scope = scope_for_url(base_url, fallback=gate_scope)
        comp = AnthropicCompletion(base_url=base_url, api_key=api_key, model=model, timeout=req_timeout)
    elif provider == "bedrock-converse":
        if not model:
            return None
        from llm.bedrock_converse import BedrockConverseCompletion
        gate_scope = "bedrock-converse"
        try:
            comp = BedrockConverseCompletion(
                model=model, timeout=req_timeout, max_tokens=max_toks, temperature=0.0,
            )
        except TypeError:
            comp = BedrockConverseCompletion(model=model, timeout=req_timeout)
    else:
        return None

    clean_context = [
        {
            "speaker": str(item.get("speaker") or "")[:120],
            "source": str(item.get("source") or "")[:1000],
            "translated": str(item.get("translated") or "")[:1000],
        }
        for item in (context if isinstance(context, list) else [])[:2]
        if isinstance(item, dict) and item.get("source") and item.get("translated")
    ] or None
    clean_speaker = str(speaker).strip()[:120] if isinstance(speaker, str) and speaker.strip() else None
    clean_meta = meeting_context if isinstance(meeting_context, dict) else None
    clean_following = following if isinstance(following, list) and following else None

    def _run_translation_with(adapter, target_model):
        is_clean = mode == "clean"
        if draft:
            glossary = clean_meta.get("glossary") if isinstance(clean_meta, dict) else None
            draft_fn = clean_draft_fragment if is_clean else translate_draft_fragment
            return draft_fn(
                adapter, text, language_name, target_model, glossary=glossary, speaker=clean_speaker,
            )
        if TRANSLATION_BATCH_SEPARATOR in text:
            parts = text.split(TRANSLATION_BATCH_SEPARATOR)
            if not parts or any(not p.strip() for p in parts) or len(parts) > 8:
                raise ValueError("invalid batch translation payload")
            batch_fn = clean_phrase_batch if is_clean else translate_phrase_batch
            translated_parts = batch_fn(
                adapter, parts, language_name, target_model,
                context=clean_context, speaker=clean_speaker, speakers=speakers,
                meeting_context=clean_meta, following=clean_following,
            )
            return TRANSLATION_BATCH_SEPARATOR.join(translated_parts)
        single_fn = clean_single_phrase if is_clean else translate_single_phrase
        return single_fn(
            adapter, text, language_name, target_model,
            context=clean_context, speaker=clean_speaker,
            meeting_context=clean_meta, following=clean_following,
        )

    def _google_final_fallback() -> str | None:
        if mode == "clean" or draft or draft_provider_mode() != "google":
            return None
        parts = text.split(TRANSLATION_BATCH_SEPARATOR) if TRANSLATION_BATCH_SEPARATOR in text else [text]
        if not parts or len(parts) > 8 or not all(p.strip() for p in parts):
            return None
        translated_parts = default_google_draft_translator().translate_batch(
            parts, source="auto", target=target_language or "en",
        )
        if translated_parts is not None and len(translated_parts) == len(parts):
            return TRANSLATION_BATCH_SEPARATOR.join(translated_parts)
        return None

    gate = default_provider_gate()
    gate_timeout = 0.0 if draft else 15.0
    try:
        with gate.slot(gate_scope, PRIORITY_TRANSLATE, timeout=gate_timeout, idle_only=draft) as acquired:
            if not acquired:
                if draft:
                    return None
                google_res = _google_final_fallback()
                if google_res is not None:
                    logger.warning(
                        "direct live translation gate busy provider=%s; falling back to Google gtx",
                        provider,
                    )
                    return google_res
                raise HTTPException(status_code=429, detail="Live translation provider is busy")
            return _run_translation_with(comp, model)
    except HTTPException:
        if draft:
            return None
        raise
    except Exception as exc:  # noqa: BLE001 — do not expose transcript or provider response text
        code = completion_failure_code(exc)
        status_code = http_status_code(exc, include_cause=True)
        cause_name = type(exc.__cause__).__name__ if exc.__cause__ is not None else "none"
        logger.warning(
            "direct live translation failed provider=%s draft=%s reason=%s status_code=%s error=%s cause=%s",
            provider,
            draft,
            code,
            status_code if status_code is not None else "none",
            type(exc).__name__,
            cause_name,
        )
        if code == "rate_limit":
            gate.note_rate_limit(gate_scope, 3.0)
            if draft:
                gate.note_draft_cooldown(gate_scope, 15.0)
        elif draft and code == "timeout":
            gate.note_draft_cooldown(gate_scope, 15.0)
        if draft:
            return None
        if (
            code in ("auth", "rate_limit")
            and provider != "bedrock-converse"
            and (os.environ.get("TINA_LLM_PROVIDER") or "").strip() == "bedrock-converse"
        ):
            logger.warning(
                "direct live translation external provider failed provider=%s reason=%s; falling back to Amazon Bedrock",
                provider, code,
            )
            try:
                from llm.bedrock_converse import BedrockConverseCompletion
                fallback_model = (os.environ.get("TINA_LLM_MODEL") or "").strip() or None
                try:
                    bedrock_comp = BedrockConverseCompletion(
                        model=fallback_model, timeout=30.0, max_tokens=max_toks, temperature=0.0,
                    )
                except TypeError:
                    bedrock_comp = BedrockConverseCompletion(model=fallback_model, timeout=30.0)
                return _run_translation_with(bedrock_comp, fallback_model)
            except Exception as fallback_exc:  # noqa: BLE001
                fb_code = completion_failure_code(fallback_exc)
                fb_status = http_status_code(fallback_exc, include_cause=True)
                fb_cause = type(fallback_exc.__cause__).__name__ if fallback_exc.__cause__ is not None else "none"
                logger.warning(
                    "direct live translation Bedrock fallback failed reason=%s status_code=%s error=%s cause=%s",
                    fb_code,
                    fb_status if fb_status is not None else "none",
                    type(fallback_exc).__name__,
                    fb_cause,
                )
                code = fb_code
        google_res = _google_final_fallback()
        if google_res is not None:
            logger.warning(
                "direct live translation LLM fallback exhausted provider=%s reason=%s; using Google gtx",
                provider, code,
            )
            return google_res
        status = TRANSLATION_FAILURE_STATUS.get(code, 503) if isinstance(code, str) else 503
        raise HTTPException(status_code=status, detail="Live translation could not complete") from exc
    finally:
        if getattr(comp, "_owns_client", True):
            client = getattr(comp, "_client", None)
            if client is not None:
                try:
                    client.close()
                except Exception:  # noqa: BLE001
                    pass


def _direct_draft_translation(
    dispatcher: Dispatcher,
    subject: str,
    *,
    text: str,
    target_language: str = "en",
    speaker: str | None = None,
    meeting_context: dict | None = None,
    mode: Literal["translate", "clean"] = "translate",
) -> str | None:
    """Ephemeral fast live-tail draft translation/cleanup per TINA_TRANSLATION_DRAFT_PROVIDER (llm|google|off)."""
    from shared.translation_draft import default_google_draft_translator, draft_provider_mode

    draft_mode = draft_provider_mode()
    if draft_mode == "off":
        return None
    if mode != "clean" and draft_mode == "google":
        # Prefer Google gtx for drafts and reserve the configured LLM for durable finalized lines.
        # Returning None during a gtx cooldown avoids hammering Gemini with parallel draft bursts.
        return default_google_draft_translator().translate(text, source="auto", target=target_language)
    return _direct_translate_completion(
        dispatcher,
        subject,
        text=text,
        target_language=target_language,
        speaker=speaker,
        meeting_context=meeting_context,
        draft=True,
        mode=mode,
    )


def _asr_custom_words_url(raw_url: str, *, allow_public_host: bool) -> str | None:
    """Build `<base>/custom-words` stripping STT suffixes and rejecting unsafe/public env hosts."""
    import ipaddress
    from urllib.parse import urlsplit, urlunsplit

    parsed = urlsplit((raw_url or "").strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return None
    if not allow_public_host:
        is_local = host in ("localhost", "host.docker.internal") or host.endswith(".local") or "." not in host
        if not is_local:
            try:
                ip = ipaddress.ip_address(host)
                is_local = ip.is_loopback or ip.is_private
            except ValueError:
                is_local = False
        if not is_local:
            return None
    path = parsed.path.rstrip("/")
    for suffix in ("/v1/audio/transcriptions", "/v1/audio", "/v1"):
        if path.endswith(suffix):
            path = path[: -len(suffix)]
            break
    return urlunsplit((parsed.scheme, parsed.netloc, f"{path}/custom-words", "", ""))


def create_app(
    dispatcher: Dispatcher,
    *,
    stream_reader: Optional[StreamReader] = None,
    sessions: Optional[_Sessions] = None,
    reader: Optional[WorkspaceReader] = None,
    scheduler: Optional[SchedulerPort] = None,
    invocations_url: Optional[str] = None,
    redis_url: Optional[str] = None,
    membership_index: Optional[MembershipIndex] = None,
    meeting_owner_lookup: "Optional[object]" = None,
    schedule_source: "Optional[Callable[[str], list]]" = None,
    direct_translate: bool = False,
) -> FastAPI:
    if sessions is not None:
        sess = sessions
    elif redis_url:
        import redis as _redis

        sess = _Sessions(_redis.from_url(redis_url, decode_responses=True))
    else:
        sess = _Sessions()
    live = _LiveMeetings()
    wsr = reader or WorkspaceReader("/workspaces")
    mindex: MembershipIndex = membership_index if membership_index is not None else InMemoryMembershipIndex()
    app = FastAPI(title="tina-agent-api", version="0.12.0")
    app.state.dispatcher = dispatcher
    app.state.sessions = sess
    app.state.live_meetings = live
    app.state.scheduler = scheduler
    settings = dispatcher.settings if dispatcher is not None else None
    from control_plane.workspace_store import S3WorkspaceStore

    s3_store = S3WorkspaceStore.from_env(wsr.root, redis_url=redis_url)
    app.state.s3_workspace_store = s3_store
    if s3_store is not None:
        migrate_src = (os.getenv("TINA_S3_MIGRATE_FROM_EFS_DIR") or "").strip()
        if migrate_src and Path(migrate_src).is_dir():
            try:
                with s3_store.distributed_lock("efs-migration", timeout=120.0):
                    s3_store.migrate_from_efs(Path(migrate_src))
            except Exception:  # noqa: BLE001
                logger.exception("startup EFS->S3 workspace migration failed")
        try:
            with s3_store.distributed_lock("s3-system-compact", timeout=120.0):
                s3_store.compact_bloated_system_snapshots()
        except Exception:  # noqa: BLE001
            logger.warning("startup S3 system compaction skipped", exc_info=True)
        global_src = (getattr(settings, "global_system_workspace_path", "") or "").strip() if settings else ""
        if global_src:
            gpath = Path(global_src)
            if gpath.resolve() == (wsr.root / system_mounts.GLOBAL_SLUG).resolve():
                try:
                    with s3_store.distributed_lock("s3-global-seed", timeout=60.0):
                        s3_store.ensure_synced(gpath, force=True)
                        if not (gpath / ".git").exists():
                            system_mounts.ensure_global_workspace(gpath)
                            s3_store.push_if_changed(gpath, actor="system", force=True)
                except Exception:  # noqa: BLE001
                    logger.warning("startup S3 _global workspace hydration skipped", exc_info=True)

        @app.middleware("http")
        async def _s3_workspace_sync_middleware(request: Request, call_next):
            path = request.url.path
            sync_prefixes = (
                "/api/workspace", "/api/sessions", "/api/routines",
                "/api/chat", "/api/models", "/invocations",
                "/api/internal/meeting-voice",
                "/api/discussion-reviews",
            )
            if (
                not path.startswith(sync_prefixes)
                or path.startswith("/api/workspace/git-token")
                or re.fullmatch(r"/api/workspace/meeting-knowledge/[1-9]\d*/recap", path)
            ):
                return await call_next(request)
            if path.startswith("/api/internal/meeting-voice"):
                expected_secret = os.environ.get("TINA_INTERNAL_API_SECRET", "")
                supplied_secret = request.headers.get("x-internal-secret", "")
                if not expected_secret or not hmac.compare_digest(expected_secret.encode(), supplied_secret.encode()):
                    return await call_next(request)

            method = request.method.upper()
            is_voice_write = (
                path.startswith("/api/internal/meeting-voice/")
                and (path.endswith("/task-flow") or path.endswith("/decision-flow"))
            )
            is_write = method in ("POST", "PUT", "PATCH", "DELETE") and (
                path.startswith("/api/workspace")
                or path.startswith("/api/routines")
                or path.startswith("/api/discussion-reviews")
                or path == "/api/chat/reset"
                or is_voice_write
            )
            subject = (request.headers.get("x-user-id") or "").strip()
            if not subject and settings is not None:
                subject = (settings.agent_default_subject or "").strip()

            # O(1) invite target resolution before preview/accept (never scan all shared/* on unauth preview)
            if path == "/api/workspace/invites/preview":
                tok = (request.query_params.get("token") or "").strip()
                if tok:
                    await run_in_threadpool(s3_store.sync_invite_target, membership_mod.hash_token(tok))
                return await call_next(request)

            invite_target_ws: Optional[str] = None
            if path == "/api/workspace/invites/accept" and method == "POST" and subject and subject.isdecimal():
                try:
                    raw = await request.body()
                    parsed = json.loads(raw) if raw else {}
                    tok = str(parsed.get("token") or "").strip()
                    if tok:
                        def _sync_accept_invite(tok_hash: str):
                            try:
                                return s3_store.sync_invite_target(tok_hash, allow_legacy_scan=True)
                            except TypeError:
                                return s3_store.sync_invite_target(tok_hash)
                        invite_target_ws = await run_in_threadpool(
                            _sync_accept_invite, membership_mod.hash_token(tok),
                        )
                except Exception:  # noqa: BLE001
                    pass

            if not subject or not subject.isdecimal():
                return await call_next(request)

            try:
                memberships = await run_in_threadpool(mindex.list, subject)
            except Exception:  # noqa: BLE001
                memberships = []

            extra_shared: set[str] = set()
            for qk in ("workspace_id", "slug"):
                qv = (request.query_params.get(qk) or "").strip()
                if qv and not qv.startswith(".") and not qv.startswith("_") and not qv.isdecimal():
                    extra_shared.add(qv)
            if invite_target_ws:
                extra_shared.add(invite_target_ws)
            if method in ("POST", "PUT") and (
                path in (
                    "/api/workspace/push", "/api/workspace/pull", "/api/workspace/publish",
                    "/api/workspace/document", "/api/workspace/document/move",
                    "/api/workspace/document/move/preview", "/api/workspace/document/delete",
                    "/api/workspace/tasks/sync-meetings",
                )
                or re.fullmatch(r"/api/workspace/meetings/[1-9]\d*/sync-tasks", path) is not None
            ):
                try:
                    raw = await request.body()
                    parsed = json.loads(raw) if raw else {}
                    bslug = str(parsed.get("slug") or "").strip() if isinstance(parsed, dict) else ""
                    if (bslug and bslug not in ("seed", "seed-prev", "personal")
                            and not bslug.startswith(".") and not bslug.startswith("_")
                            and not bslug.isdecimal()):
                        extra_shared.add(bslug)
                except Exception:  # noqa: BLE001
                    pass
            parts = path.strip("/").split("/")
            # e.g. /api/workspace/<wid>/leave|unshare|share-enable|archive or /api/workspace/shared/<wid>/active
            if len(parts) >= 4 and parts[0] == "api" and parts[1] == "workspace":
                cand = parts[3] if parts[2] == "shared" and len(parts) >= 5 else parts[2]
                if (cand and cand not in ("tree", "file", "search", "document", "git", "git-token",
                                          "git-remote-status", "init", "active", "attached",
                                          "shared", "purpose", "new", "upload", "activate", "deactivate",
                                          "rename", "swap", "publish", "push", "pull", "members", "invites",
                                          "meeting-knowledge", "meetings", "tasks")
                        and not cand.startswith(".") and not cand.startswith("_") and not cand.isdecimal()):
                    extra_shared.add(cand)

            include_sys = (
                path.startswith("/api/sessions")
                or path == "/api/chat"
                or path == "/api/chat/reset"
                or path == "/api/workspace/init"
                or (request.query_params.get("slug") == "_system")
            )
            include_global = request.query_params.get("slug") == system_mounts.GLOBAL_SLUG

            def _pre_sync(force: bool) -> set[str]:
                s3_store.sync_subject_workspaces(
                    subject, memberships=memberships, include_system=include_sys, force=force,
                )
                if include_global:
                    try:
                        s3_store.ensure_synced(wsr.root / system_mounts.GLOBAL_SLUG, force=force)
                    except Exception:  # noqa: BLE001
                        pass
                for wid in extra_shared:
                    try:
                        s3_store.ensure_synced(wsr.root / wid, force=force)
                    except Exception:  # noqa: BLE001
                        pass
                # Snapshot existing top-level shared dir names to catch newly created shared wikis
                if not wsr.root.exists():
                    return set()
                return {
                    p.name for p in wsr.root.iterdir()
                    if p.is_dir() and not p.is_symlink()
                    and not p.name.startswith(".") and not p.name.startswith("_")
                    and not p.name.isdecimal()
                }

            def _post_push(before_shared: set[str]) -> None:
                s3_store.push_attach_state(subject)
                targets: list[Path] = [wsr.root / subject]
                # Workspace writes must not publish a cached copy of the worker's chat history.
                if path in ("/api/workspace/init", "/api/chat/reset"):
                    targets.append(wsr.root / "_system" / subject)
                att_dir = wsr.root / "_attached" / subject
                if att_dir.is_dir():
                    for slot in sorted(att_dir.iterdir()):
                        if slot.is_dir() and not slot.is_symlink() and not slot.name.startswith("."):
                            targets.append(slot)
                for entry in memberships:
                    wid = (entry.get("workspace_id") or "").strip() if isinstance(entry, dict) else ""
                    if wid and not wid.startswith(".") and not wid.startswith("_") and not wid.isdecimal():
                        extra_shared.add(wid)
                if wsr.root.exists():
                    after_shared = {
                        p.name for p in wsr.root.iterdir()
                        if p.is_dir() and not p.is_symlink()
                        and not p.name.startswith(".") and not p.name.startswith("_")
                        and not p.name.isdecimal()
                    }
                    extra_shared.update(after_shared - before_shared)
                for wid in sorted(extra_shared):
                    p = wsr.root / wid
                    if p.is_dir():
                        targets.append(p)
                for p in dict.fromkeys(targets):
                    try:
                        s3_store.push_if_changed(p, actor=subject, protect_policy=False)
                    except Exception:  # noqa: BLE001
                        logger.exception("S3 write-through push failed for %s", p)

            if is_write:
                async_lock = getattr(s3_store, "async_distributed_lock", None)
                try:
                    if async_lock is not None:
                        async with async_lock(f"subject:{subject}"):
                            before = await run_in_threadpool(_pre_sync, True)
                            response = await call_next(request)
                            if response.status_code < 400:
                                await run_in_threadpool(_post_push, before)
                            return response
                    with s3_store.distributed_lock(f"subject:{subject}"):
                        before = await run_in_threadpool(_pre_sync, True)
                        response = await call_next(request)
                        if response.status_code < 400:
                            await run_in_threadpool(_post_push, before)
                        return response
                except WorkspaceBusyError:
                    return JSONResponse(
                        {"detail": "Workspace is busy with another write; retry shortly."},
                        status_code=503,
                        headers={"Retry-After": "1"},
                    )

            await run_in_threadpool(_pre_sync, False)
            return await call_next(request)
    # The SSE ownership gate's owner-lookup (P0): default = HTTP to meeting-api; injectable for L2 tests.
    _meeting_owner_lookup = meeting_owner_lookup or _http_meeting_owner_lookup(
        settings.meeting_api_url if settings is not None else "")
    # The ambient schedule digest's rows source (context bundle): TTL-cached meeting-api fetch;
    # injectable for L2 tests, same seam style as meeting_owner_lookup.
    _schedule_source = schedule_source or schedule_digest_mod.digest_source(
        settings.meeting_api_url if settings is not None else "", mindex.list)

    # TOPOLOGY BOUNDARY (Lane M vector 3): agent-api trusts X-User-Id / X-User-Email as ground truth.
    # That trust is only SOUND when the gateway is the SOLE ingress — the gateway strips any client-sent
    # x-user-id/x-user-email and re-injects the values it resolved from the verified api-key. In the
    # current dev/direct topology the terminal and host-local clients reach agent-api WITHOUT the gateway
    # hop (compose loopback + TINA_AGENT_DEFAULT_SUBJECT fallback), so those headers are spoofable and
    # restricted-mode invites MUST NOT be relied on as a security boundary here. A hardened deploy sets
    # TINA_REQUIRE_GATEWAY_IDENTITY=1: agent-api then rejects any request lacking the gateway's signed
    # identity marker (X-Gateway-Verified), so identity headers are only honored when the gateway put
    # them there. OFF by default so the dev/direct topology keeps working. Full fix = route the terminal
    # through the gateway (Stage 4) and make the gateway the only thing that can reach agent-api.
    _require_gateway_identity = os.environ.get("TINA_REQUIRE_GATEWAY_IDENTITY", "").strip().lower() in ("1", "true", "yes")

    def subject_of(request: Request) -> str:
        """The authenticated subject (P20). The gateway resolves the api-key → user_id and injects
        ``X-User-Id``; agent-api derives the workspace/chat/quota partition from THAT, never from the
        client body/query. Fail-closed (401) when the header is absent, unless a single-user fallback
        (``TINA_AGENT_DEFAULT_SUBJECT``) is configured for a direct/self-host deploy with no gateway in front.

        When ``TINA_REQUIRE_GATEWAY_IDENTITY`` is set, the request must additionally carry the gateway's
        signed identity marker (``X-Gateway-Verified``) — a hardened deploy enforces that identity headers
        were injected by the gateway, not forged by a direct/host-local caller (see the TOPOLOGY BOUNDARY
        note above). This does NOT change the default dev/direct topology."""
        if _require_gateway_identity and not request.headers.get("x-gateway-verified"):
            raise HTTPException(status_code=401,
                                detail="gateway-signed identity required (TINA_REQUIRE_GATEWAY_IDENTITY)")
        uid = request.headers.get("x-user-id")
        if uid:
            return uid
        fallback = settings.agent_default_subject if settings is not None else ""
        if fallback:
            return fallback
        raise HTTPException(status_code=401, detail="missing X-User-Id (agent-api is fronted by the gateway)")

    from control_plane.live_assist_documents import register as register_state_research
    register_state_research(app, subject_of, settings, mindex)

    @app.get("/health")
    def health():
        ok = dispatcher is not None
        # ADDITIVE config.v1 rows (ADR-0026): the agent plane's capability tri-states (bot_gateway ·
        # model_inference). They never affect `status`/`checks` or the status code — an unconfigured
        # capability degrades a FEATURE (e.g. 'add bot from URL', worker model credentials), not the
        # process; the runtime's /health carries the credentials-file probe for the mount mechanics.
        from control_plane.config_preflight import capability_health

        return JSONResponse(
            {"status": "ok" if ok else "degraded", "service": "agent-api", "checks": {"dispatcher": ok},
             "capabilities": capability_health()},
            status_code=200 if ok else 503,
        )

    @app.get("/api/models")
    def models(request: Request):
        subject = subject_of(request)
        # Match the dispatch-time precedence: the caller's effective Settings → Models config
        # overrides deployment defaults, and an explicit workspace meeting pin wins last.
        model_config = dispatcher.resolve_model_config(subject) or {}
        provider_default = {
            "groq": "openai/gpt-oss-20b",
            "deepseek": "deepseek-flash",
            "gemini": "gemini-3.8-flash",
            "antigravity": "gemini-3.8-flash",
            "anthropic": "claude-sonnet-4-6",
            "openai-api": "gpt-5",
            "openai-subscription": "gpt-6-luna",
        }.get(model_config.get("mode"))
        if provider_default:
            chat_model = model_config.get("model") or provider_default
            if (
                model_config.get("mode") == "antigravity"
                or str(model_config.get("meeting_use_default") or "").strip().lower() == "true"
            ):
                streaming_model = settings.meeting_model or settings.llm_model or "default"
            elif model_config.get("mode") == "openai-api" and not model_config.get("meeting_model") and chat_model == "gpt-5":
                streaming_model = "gpt-5-mini"
            else:
                streaming_model = model_config.get("meeting_model") or chat_model
        else:
            from control_plane.aws_voice_chatgpt import workspace_connected
            from control_plane.dispatch import builtin_bedrock_model
            from control_plane.system_mounts import pilot_allows

            chosen_builtin = builtin_bedrock_model(model_config)
            if chosen_builtin:
                chat_model = chosen_builtin
                streaming_model = chosen_builtin
            else:
                pilot_fallback = None
                if pilot_allows(subject) and not model_config.get("mode"):
                    if workspace_connected(subject):
                        pilot_fallback = "gpt-6-luna"
                    elif (os.getenv("TINA_WORKSPACE_BEDROCK_MODEL") or "").strip():
                        pilot_fallback = os.getenv("TINA_WORKSPACE_BEDROCK_MODEL", "").strip()
                chat_model = model_config.get("model") or pilot_fallback or settings.agent_model or settings.llm_model or "default"
                streaming_model = (
                    model_config.get("meeting_model")
                    or model_config.get("model")
                    or settings.meeting_model
                    or settings.llm_model
                    or default_meeting_model()
                    or "default"
                )
        try:
            # A workspace-pinned model (free string) wins; an unpinned workspace ("" — deployment
            # default) must NOT blank the label out.
            workspace_model = load_meeting_config(wsr.workspace_dir(subject), default_model=streaming_model).model
            if workspace_model:
                streaming_model = workspace_model
        except ValueError:
            pass
        chatgpt_connected = None
        if model_config.get("mode") == "openai-subscription":
            from control_plane.openai_auth import profile_status
            chatgpt_connected = profile_status(subject)["connected"]
        if workspace_uses_nova(subject, model_config):
            chat_model = WORKSPACE_NOVA_MODEL
        return {
            "chat_model": chat_model,
            "agent_model": chat_model,
            "streaming_model": streaming_model,
            "meeting_model": streaming_model,
            "chatgpt_connected": chatgpt_connected,
        }

    @app.api_route('/internal/openai-auth/{subject}', methods=['GET', 'PUT', 'DELETE'], include_in_schema=False)
    async def chatgpt_connection(subject: str, request: Request):
        from control_plane import openai_auth
        secret = settings.internal_api_secret.get_secret_value() if settings is not None else ''
        provided = request.headers.get('x-internal-secret', '')
        if not secret or not hmac.compare_digest(provided.encode(), secret.encode()):
            raise HTTPException(403, 'internal secret required')
        try:
            if request.method == 'GET':
                result = {'generation': await run_in_threadpool(openai_auth.connection_generation, subject)}
            elif request.method == 'DELETE':
                await run_in_threadpool(openai_auth.disconnect, subject)
                result = {'connected': False}
            else:
                raw = await request.body()
                if len(raw) > 128 * 1024:
                    raise HTTPException(413, 'Connection profile too large')
                try:
                    body = json.loads(raw)
                except ValueError:
                    raise HTTPException(422, 'Invalid connection profile')
                if not isinstance(body, dict) or set(body) != {'generation', 'profile'} or not isinstance(body['generation'], str):
                    raise HTTPException(422, 'Invalid connection profile')
                await run_in_threadpool(openai_auth.save_connection, subject, body['generation'], body['profile'])
                result = {'saved': True}
            return JSONResponse(result, headers={'Cache-Control': 'no-store'})
        except openai_auth.ChatGPTAuthError as exc:
            raise HTTPException(409, str(exc)) from exc

    @app.get('/internal/system-workspace/file', include_in_schema=False)
    def global_system_workspace_file(request: Request, path: str):
        """Read the company profile or a mail template for trusted internal services only.

        The platform-owned ``_global`` workspace is deliberately not a user workspace mount. Keep
        this edge narrow: flows may read its README and ``mail/*.md`` templates, but the public
        workspace tree/file/git routes must not expose the rest of the system instructions.
        """
        secret = settings.internal_api_secret.get_secret_value() if settings is not None else ''
        provided = request.headers.get('x-internal-secret', '')
        if not secret or not hmac.compare_digest(provided.encode(), secret.encode()):
            raise HTTPException(403, 'internal secret required')

        relative = path.strip()
        if len(relative) > 160 or not (
            relative == 'README.md'
            or re.fullmatch(r'mail/[A-Za-z0-9][A-Za-z0-9._-]*\.md', relative)
        ):
            raise HTTPException(404, 'not found')
        source = (getattr(settings, 'global_system_workspace_path', '') or '').strip() if settings else ''
        if not source:
            raise HTTPException(404, 'not found')
        try:
            root = Path(source).resolve(strict=True)
            target = (root / relative).resolve(strict=True)
        except FileNotFoundError:
            raise HTTPException(404, 'not found')
        except (OSError, RuntimeError):
            raise HTTPException(404, 'not found')
        if not root.is_dir() or root not in target.parents or not target.is_file():
            raise HTTPException(404, 'not found')
        try:
            if target.stat().st_size > 500_000:
                raise HTTPException(413, 'file too large')
            content = target.read_text(encoding='utf-8')
        except UnicodeDecodeError as exc:
            raise HTTPException(422, 'file is not UTF-8') from exc
        except OSError as exc:
            raise HTTPException(404, 'not found') from exc
        return JSONResponse({'path': relative, 'content': content}, headers={'Cache-Control': 'no-store'})

    def _transcript_completion(
        request: Request,
        *,
        text: str,
        task: Literal["polish", "translate", "knowledge", "discussion"],
        target_language: str | None = None,
        context: list[dict] | None = None,
        speaker: str | None = None,
        speakers: list[str] | None = None,
        meeting_context: dict | None = None,
        following: list[str] | None = None,
        mode: Literal["translate", "clean"] = "translate",
    ) -> str:
        label = {'polish': 'Text polish', 'translate': 'Live translation', 'knowledge': 'Meeting answer', 'discussion': 'Discussion review'}[task]
        if dispatcher is None or stream_reader is None:
            raise HTTPException(status_code=503, detail=f"{label} is not configured")
        subject = subject_of(request)
        if task == "translate" and direct_translate:
            direct = _direct_translate_completion(
                dispatcher,
                subject,
                text=text,
                target_language=target_language,
                context=context,
                speaker=speaker,
                speakers=speakers,
                meeting_context=meeting_context,
                following=following,
                mode=mode,
            )
            if direct is not None:
                return direct
        request_id = uuid.uuid4().hex
        if task == "polish":
            prefix, session = units.DICTATION_POLISH_PREFIX, "dictation-polish"
        elif task == 'knowledge':
            prefix, session = units.MEETING_KNOWLEDGE_PREFIX, 'meeting-knowledge'
        elif task == 'discussion':
            prefix, session = units.DISCUSSION_REVIEW_PREFIX, 'discussion-review'
        else:
            prefix, session = units.DICTATION_TRANSLATE_PREFIX, "dictation-translate"
        payload = {"request_id": request_id, "text": text}
        ecs_draft = (task == 'knowledge'
                     and getattr(request.state, 'post_meeting_draft', False)
                     and os.environ.get('TINA_POST_MEETING_ECS_DRAFT') == '1')
        if task == 'knowledge' and not ecs_draft:
            from shared.voice_trace import voice_trace_id
            trace_id = voice_trace_id.get()
            if trace_id is None:
                # Recap jobs run on a pool; their scoped Request preserves the internal UUID header.
                try: trace_id = str(uuid.UUID(request.headers.get('x-tina-voice-request-id', '')))
                except ValueError: pass
            if trace_id: payload['voice_trace_id'] = trace_id
            source = json.loads(text)
            sandbox_voice = source.get('use_sandbox_agent') is True
            live_voice_id = request.headers.get('x-tina-voice-request-id')
            if str(source.get('mode','')).startswith('voice') and live_voice_id and request.path_params.get('meeting_id') is not None:
                try: live_voice_id = str(uuid.UUID(live_voice_id))
                except ValueError: raise HTTPException(409,'Invalid voice request id') from None
                raw_mid = str(request.path_params.get('meeting_id', ''))
                if not redis_url or not raw_mid.isdecimal():
                    raise HTTPException(409,'Current voice turn required')
                else:
                    mid = int(raw_mid)
                    import redis as _redis
                    connection = _redis.from_url(redis_url, decode_responses=True, socket_timeout=2, socket_connect_timeout=2)
                    try: held = connection.get(f'meeting:voice:{mid}:lock')
                    finally: connection.close()
                    if not isinstance(held,str) or not held.endswith(':'+live_voice_id):
                        raise HTTPException(409, 'Voice turn was cancelled')
                    payload['voice_turn'] = {'meeting_id': mid, 'holder': held}
            elif sandbox_voice:
                raise HTTPException(409, 'Current voice turn required for sandbox')
            if os.environ.get('TINA_MEETING_VOICE_LOCAL_COMPLETION') == '1' and str(source.get('mode', '')).startswith('voice'):
                from control_plane.meeting_voice_completion import complete, resolve_voice_model_env
                chatgpt_plan = getattr(request.state, 'chatgpt_voice_pilot', False)
                model_env = None if chatgpt_plan else resolve_voice_model_env(
                    dispatcher.resolve_model_config(subject),
                    allowlist=settings.model_allowlist if settings else "",
                    subject=subject,
                )
                return complete(payload, source, redis_url,
                                chatgpt_plan=chatgpt_plan, model_env=model_env)
        if target_language is not None:
            payload["target_language"] = target_language
        if mode == "clean":
            payload["mode"] = "clean"
        if context:
            payload["context"] = context[:2]
        if speaker:
            payload["speaker"] = speaker[:120]
        if speakers:
            payload["speakers"] = [str(s or "").strip()[:120] for s in speakers[:8]]
        if meeting_context:
            payload["meeting_context"] = meeting_context
        if following:
            payload["following"] = following[:2]
        inline = prefix + json.dumps(payload, ensure_ascii=False)
        knowledge_mode = str(source.get("mode", "")) if task == "knowledge" and not ecs_draft else ""
        if (os.environ.get("TINA_LOCAL_COMPLETION_POOL") == "1"
                and not ecs_draft
                and not knowledge_mode.startswith("voice")
                and not (task == "knowledge" and not ecs_draft and sandbox_voice)):
            from control_plane.local_completion import complete as run_local_completion
            from control_plane.meeting_voice_completion import resolve_voice_model_env
            timeout_s = 60.0
            if task == "discussion":
                try:
                    window_count = max(1, len(json.loads(text).get("windows", [])))
                except (ValueError, TypeError):
                    window_count = 1
                timeout_s = min(300.0, 60.0 + window_count * 30.0)
            model_env = resolve_voice_model_env(
                dispatcher.resolve_model_config(subject),
                allowlist=settings.model_allowlist if settings else "",
                subject=subject,
            )
            return run_local_completion(
                task=task,
                inline=inline,
                session_id=f"{session}-{request_id}",
                label=label,
                timeout_seconds=timeout_s,
                model_env=model_env,
            )
        invocation = units.make_dispatch(
            subject=subject,
            trigger="message",
            start=units.entrypoint(inline=inline),
            workspaces=[{"id": subject, "mode": "ro"}],
            context={"kind": "none", "session": f"{session}-{request_id}"},
        )
        try:
            if ecs_draft:
                unit_id = dispatcher.dispatch(invocation, trusted_post_meeting_draft=True)
            else:
                unit_id = dispatcher.dispatch(invocation)
        except Exception as exc:  # noqa: BLE001 — do not expose the transcript or dispatch details
            logger.warning("transcript completion dispatch failed task=%s error=%s", task, type(exc).__name__)
            raise HTTPException(status_code=503, detail=f"{label} is unavailable") from exc

        output_parts: list[str] = []
        translation_complete = False
        deadline_seconds = 180.0 if ecs_draft else 60.0
        if task == 'discussion':
            try:
                window_count = max(1, len(json.loads(text).get('windows', [])))
            except (ValueError, TypeError):
                window_count = 1
            deadline_seconds = min(900.0, 90.0 + window_count * 40.0)
        deadline = time.monotonic() + deadline_seconds
        voice_cancelled = False
        voice_redis = None
        should_continue = None
        if payload.get('voice_turn'):
            import redis as _redis
            voice_redis = _redis.from_url(redis_url,decode_responses=True,socket_timeout=1,socket_connect_timeout=1)
            def voice_still_current():
                nonlocal voice_cancelled
                if voice_cancelled: return False
                turn=payload['voice_turn']
                try:
                    held=voice_redis.get(f"meeting:voice:{turn['meeting_id']}:lock")
                    current=held==turn['holder']
                except Exception as exc:
                    current=False
                    logger.warning('voice worker lease probe failed error=%s',type(exc).__name__)
                if current:return True
                voice_cancelled=True
                try: dispatcher.stop_workload(unit_id)
                except Exception as exc: logger.warning('cancelled voice worker stop failed error=%s',type(exc).__name__)
                return False
            should_continue=voice_still_current
        try:
            reader=(stream_reader.read_cancelable(unit_id,resume='0-0',should_continue=should_continue)
                    if should_continue and callable(getattr(stream_reader,'read_cancelable',None))
                    else stream_reader.read(unit_id,resume='0-0'))
            for item in reader:
                if should_continue and not should_continue():
                    raise HTTPException(409,detail='Voice turn was cancelled')
                if item is None:
                    if time.monotonic() >= deadline:
                        raise HTTPException(status_code=504, detail=f"{label} timed out")
                    continue
                event = item[0] if isinstance(item, tuple) else item
                if not isinstance(event, dict):
                    continue
                if event.get("type") == "message-delta":
                    candidate = event.get("text")
                    if isinstance(candidate, str):
                        output_parts.append(candidate)
                        if sum(map(len, output_parts)) > 50000:
                            raise HTTPException(status_code=502, detail=f"{label} returned too much text")
                elif event.get("type") == "turn-complete":
                    if task == 'translate':
                        from shared.translation_text import TRANSLATION_FAILURE_STATUS
                        translation_complete = True
                        if 'translation_error' in event:
                            code = event['translation_error']
                            status = TRANSLATION_FAILURE_STATUS.get(code, 503) if isinstance(code, str) else 503
                            raise HTTPException(status_code=status, detail='Live translation could not complete')
                    break
            if should_continue and not should_continue():
                raise HTTPException(409,detail='Voice turn was cancelled')
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001 — stream/provider details stay server-side
            logger.warning("transcript completion stream failed task=%s error=%s", task, type(exc).__name__)
            raise HTTPException(status_code=502, detail=f"{label} is unavailable") from exc
        finally:
            if voice_redis is not None: voice_redis.close()
            if ecs_draft and time.monotonic() >= deadline:
                try:
                    dispatcher.stop_workload(unit_id)
                except Exception:
                    logger.warning("post-meeting draft stop failed")
            if redis_url:
                try:
                    import redis as _redis
                    client = _redis.from_url(redis_url, decode_responses=True)
                    try:
                        client.delete(units.output_topic(unit_id))
                    finally:
                        client.close()
                except Exception:  # noqa: BLE001 — TTL is the fallback if cleanup fails
                    logger.warning("transcript completion output cleanup failed task=%s", task)
            dispatcher.destroy_workload(unit_id)
        output = "".join(output_parts).strip()
        if task == 'translate' and not translation_complete:
            raise HTTPException(status_code=503, detail='Live translation stream was interrupted')
        if not output:
            raise HTTPException(status_code=503, detail=f"{label} is unavailable")
        return output

    def _build_recap_annotate_body(
        report: str,
        insights: dict,
        *,
        meeting_type_override: Optional[str] = None,
    ) -> dict:
        """Sanitize and pack post-meeting recap insights into meeting-api's 16KB metadata ceiling."""
        import math as _math

        annotate_body: dict = {"summary": report}
        metadata: dict = {}
        placeholder_meta = {
            "", "none", "null", "n/a", "na", "unknown", "tbd",
            "unassigned", "unspecified", "không rõ", "chưa rõ",
        }

        def _clean_tag(val) -> str:
            if not isinstance(val, str):
                return ""
            cleaned = " ".join(val.split()).strip(" :–—-@")[:80]
            return "" if cleaned.casefold() in placeholder_meta else cleaned

        def _clean_ms(val) -> Optional[int]:
            if (not isinstance(val, bool) and isinstance(val, (int, float))
                    and _math.isfinite(val) and val >= 0):
                return int(round(val))
            return None

        if meeting_type_override is not None:
            metadata["tina_meeting_type"] = None if meeting_type_override == "general" else meeting_type_override

        if isinstance(insights.get("chapters"), list):
            clean_chapters = []
            for ch in insights["chapters"][:8]:
                if not isinstance(ch, dict):
                    continue
                ch_title = " ".join(str(ch.get("title") or "").split())[:80]
                ch_summary = " ".join(str(ch.get("summary") or "").split())[:400]
                if not ch_title or not ch_summary:
                    continue
                item: dict = {"title": ch_title, "summary": ch_summary}
                start_ms = _clean_ms(ch.get("start_ms"))
                if start_ms is not None:
                    item["start_ms"] = start_ms
                seg = ch.get("segment_id")
                if isinstance(seg, str) and seg.strip():
                    item["segment_id"] = seg.strip()[:120]
                clean_chapters.append(item)
            metadata["tina_chapters"] = clean_chapters if clean_chapters else None

        if isinstance(insights.get("decisions"), list):
            clean_decisions = []
            for dec in insights["decisions"][:8]:
                if not isinstance(dec, dict):
                    continue
                dec_text = " ".join(str(dec.get("text") or "").split())[:400]
                if not dec_text:
                    continue
                item = {"text": dec_text}
                owner = _clean_tag(dec.get("owner"))
                if owner:
                    item["owner"] = owner
                start_ms = _clean_ms(dec.get("start_ms"))
                if start_ms is not None:
                    item["start_ms"] = start_ms
                seg = dec.get("segment_id")
                if isinstance(seg, str) and seg.strip():
                    item["segment_id"] = seg.strip()[:120]
                clean_decisions.append(item)
            metadata["tina_decisions"] = clean_decisions if clean_decisions else None

        if isinstance(insights.get("action_item_records"), list):
            clean_actions = []
            for act in insights["action_item_records"][:8]:
                if not isinstance(act, dict):
                    continue
                act_text = " ".join(str(act.get("text") or "").split())[:400]
                if not act_text:
                    continue
                item = {"text": act_text}
                owner = _clean_tag(act.get("owner"))
                if owner:
                    item["owner"] = owner
                due = _clean_tag(act.get("due"))
                if due:
                    item["due"] = due
                start_ms = _clean_ms(act.get("start_ms"))
                if start_ms is not None:
                    item["start_ms"] = start_ms
                seg = act.get("segment_id")
                if isinstance(seg, str) and seg.strip():
                    item["segment_id"] = seg.strip()[:120]
                clean_actions.append(item)
            metadata["tina_action_items"] = clean_actions if clean_actions else None

        if isinstance(insights.get("summary_claims"), list):
            clean_claims = []
            for cl in insights["summary_claims"][:8]:
                if not isinstance(cl, dict):
                    continue
                cl_text = " ".join(str(cl.get("text") or "").split())[:180]
                if not cl_text:
                    continue
                item = {"text": cl_text}
                cl_title = " ".join(str(cl.get("title") or "").split()).strip(" :–—-")[:80]
                if cl_title:
                    item["title"] = cl_title
                start_ms = _clean_ms(cl.get("start_ms"))
                if start_ms is not None:
                    item["start_ms"] = start_ms
                seg = cl.get("segment_id")
                if isinstance(seg, str) and seg.strip():
                    item["segment_id"] = seg.strip()[:120]
                clean_claims.append(item)
            metadata["tina_summary_claims"] = clean_claims if clean_claims else None

        if isinstance(insights.get("question_records"), list):
            clean_questions = []
            for q in insights["question_records"][:8]:
                if not isinstance(q, dict):
                    continue
                q_text = " ".join(str(q.get("text") or "").split())[:400]
                if not q_text:
                    continue
                q_status = "answered" if str(q.get("status") or "").strip().lower() == "answered" else "open"
                item = {"text": q_text, "status": q_status}
                if q_status == "answered":
                    ans = " ".join(str(q.get("answer_summary") or "").split())[:400]
                    if ans and ans.casefold() not in placeholder_meta:
                        item["answer_summary"] = ans
                start_ms = _clean_ms(q.get("start_ms"))
                if start_ms is not None:
                    item["start_ms"] = start_ms
                seg = q.get("segment_id")
                if isinstance(seg, str) and seg.strip():
                    item["segment_id"] = seg.strip()[:120]
                clean_questions.append(item)
            metadata["tina_questions"] = clean_questions if clean_questions else None

        if "sentiment" in insights:
            raw_sent = insights.get("sentiment")
            if isinstance(raw_sent, dict):
                try:
                    p_raw = raw_sent.get("positive_pct")
                    n_raw = raw_sent.get("neutral_pct")
                    g_raw = raw_sent.get("negative_pct")
                    if any(
                        isinstance(v, bool) or not isinstance(v, (int, float)) or not _math.isfinite(v)
                        for v in (p_raw, n_raw, g_raw)
                    ):
                        raise ValueError("bad pct")
                    pos_i = max(0, min(100, int(round(p_raw))))
                    neu_i = max(0, min(100, int(round(n_raw))))
                    neg_i = max(0, min(100, int(round(g_raw))))
                    tot = pos_i + neu_i + neg_i
                    if tot <= 0:
                        pos_i, neu_i, neg_i = 0, 100, 0
                    elif tot != 100:
                        neu_i = max(0, 100 - pos_i - neg_i)
                        if pos_i + neu_i + neg_i != 100:
                            pos_i = max(0, 100 - neg_i)
                            neu_i = 0
                    clean_moments = []
                    for mom in (raw_sent.get("moments") or [])[:8]:
                        if not isinstance(mom, dict):
                            continue
                        pol = str(mom.get("polarity") or "").strip().lower()
                        if pol not in ("positive", "negative"):
                            continue
                        reason = " ".join(str(mom.get("reason") or "").split())[:180]
                        if not reason:
                            continue
                        item = {"polarity": pol, "reason": reason}
                        start_ms = _clean_ms(mom.get("start_ms"))
                        if start_ms is not None:
                            item["start_ms"] = start_ms
                        seg = mom.get("segment_id")
                        if isinstance(seg, str) and seg.strip():
                            item["segment_id"] = seg.strip()[:120]
                        clean_moments.append(item)
                    metadata["tina_sentiment"] = {
                        "positive_pct": pos_i,
                        "neutral_pct": neu_i,
                        "negative_pct": neg_i,
                        "moments": clean_moments,
                    }
                except ValueError:
                    metadata["tina_sentiment"] = None
            else:
                metadata["tina_sentiment"] = None

        if metadata:
            def _meta_bytes(obj: dict) -> int:
                return len(json.dumps(obj).encode("utf-8"))

            if _meta_bytes(metadata) > 14_000:
                for cap in (200, 120):
                    if _meta_bytes(metadata) <= 14_000:
                        break
                    for mkey, fields in (
                        ("tina_chapters", ("summary",)),
                        ("tina_questions", ("answer_summary", "text")),
                        ("tina_action_items", ("text",)),
                        ("tina_decisions", ("text",)),
                        ("tina_summary_claims", ("text",)),
                    ):
                        rows = metadata.get(mkey)
                        if not isinstance(rows, list):
                            continue
                        for row in rows:
                            for fname in fields:
                                if isinstance(row.get(fname), str) and len(row[fname]) > cap:
                                    row[fname] = row[fname][:cap].rstrip()
                    sent_meta = metadata.get("tina_sentiment")
                    if isinstance(sent_meta, dict) and isinstance(sent_meta.get("moments"), list):
                        for mom in sent_meta["moments"]:
                            if isinstance(mom, dict) and isinstance(mom.get("reason"), str) and len(mom["reason"]) > cap:
                                mom["reason"] = mom["reason"][:cap].rstrip()
                for drop_key in ("tina_sentiment", "tina_summary_claims", "tina_questions", "tina_chapters"):
                    if _meta_bytes(metadata) <= 14_000:
                        break
                    if metadata.get(drop_key) is not None:
                        metadata[drop_key] = None
            if metadata:
                annotate_body["metadata"] = metadata
        return annotate_body

    def _run_post_meeting_recap(
        meeting_id: int,
        request: Request,
        subject: str,
        *,
        allowed_statuses: tuple[str, ...],
        meeting_type_override: Optional[str] = None,
        reject_empty_claims: bool = False,
        capture_memory_inputs: Optional[dict[str, Any]] = None,
    ) -> tuple[str, dict, str, str, Optional[str]]:
        """Generate grounded executive summary + chapters/decisions/actions/questions from canonical transcript."""
        from control_plane.meeting_knowledge import meeting_get
        from shared.meeting_knowledge import (
            count_transcript_questions,
            digest,
            ground_recap_action_items,
            ground_recap_chapters,
            ground_recap_claims,
            ground_recap_decisions,
            ground_recap_questions,
            ground_recap_sentiment,
            normalize_meeting_type,
            pack_recap_excerpts,
            sources_for,
            validate_recap_answer,
        )

        base = settings.meeting_api_url
        meeting_type_box = ["general"]
        meeting_meta_box: dict[str, Optional[str]] = {"title": None, "workspace_id": None}

        def read_sources():
            row = meeting_get(base, subject, meeting_id, f"/meetings/{meeting_id}")
            if (str(row.get("user_id")) != subject or row.get("shared") is True
                    or (row.get("data") or {}).get("artifact_deletion")):
                raise HTTPException(404, "Meeting unavailable")
            if row.get("status") not in allowed_statuses:
                raise HTTPException(409, "Meeting is not completed")
            data_obj = row.get("data") or {}
            raw_title = str(data_obj.get("title") or "").strip()
            native_id = str(row.get("native_meeting_id") or "").strip()
            platform_raw = str(row.get("platform") or "").strip()
            platform_label = _platform_display_label(platform_raw)
            meeting_meta_box["title"] = (
                raw_title
                or (f"{platform_label} · {native_id}" if native_id and platform_label else native_id)
                or f"Meeting {meeting_id}"
            )
            ws_id = str(data_obj.get("workspace_id") or "").strip()
            meeting_meta_box["workspace_id"] = ws_id or None
            if capture_memory_inputs is not None:
                capture_memory_inputs["platform"] = platform_raw or "google_meet"
                raw_ts = str(row.get("end_time") or row.get("start_time") or row.get("created_at") or "").strip()
                capture_memory_inputs["meeting_date"] = raw_ts[:10] if len(raw_ts) >= 10 else ""
            if meeting_type_override is not None:
                meeting_type_box[0] = normalize_meeting_type(meeting_type_override)
            else:
                meta = data_obj.get("metadata")
                if isinstance(meta, dict):
                    meeting_type_box[0] = normalize_meeting_type(meta.get("tina_meeting_type"))
            canonical = meeting_get(base, subject, meeting_id, f"/transcripts/by-id/{meeting_id}/canonical")
            return sources_for(canonical, {})

        original = read_sources()
        if not original:
            raise HTTPException(422, "Meeting has no transcript")
        if capture_memory_inputs is not None:
            capture_memory_inputs["transcript_notes"] = [
                {
                    "id": str(s.get("segment_id") or f"s{idx}"),
                    "speaker": str(s.get("speaker_name") or "Speaker").strip() or "Speaker",
                    "text": str(s.get("quote") or "").strip(),
                }
                for idx, s in enumerate(original)
                if isinstance(s, dict) and str(s.get("quote") or "").strip()
            ]
        # Pack consecutive transcript segments into bounded chronological excerpts with
        # server-side start_ms/segment_id metadata for deterministic chapter grounding.
        excerpts, excerpt_meta = pack_recap_excerpts(original)
        if sum(len(x["quote"]) for x in excerpts) > 48000 or len(excerpts) > 40:
            raise HTTPException(413, "Meeting transcript exceeds the report budget")
        meeting_type = meeting_type_box[0]
        payload = {
            "mode": "post_meeting_recap",
            "question": ("Write a crisp, active-voice executive summary and chronological topic chapters "
                         "in the dominant spoken language of the transcript. Cover key outcomes, confirmed "
                         "decisions, explicit next actions with owners/deadlines, open questions, and 2-6 "
                         "chronological topic chapters. Avoid passive meta-reporting such as 'was asked about' "
                         "or 'was discussed'. Omit anything the transcript does not establish."),
            "sources": excerpts,
        }
        if meeting_type != "general":
            payload["meeting_type"] = meeting_type
        raw = _transcript_completion(
            request, text=json.dumps(payload, ensure_ascii=False), task="knowledge",
        )
        try:
            recap = validate_recap_answer(raw, excerpts)
        except (ValueError, TypeError, KeyError) as exc:
            raise HTTPException(502, "Meeting report could not be validated") from exc
        if digest(read_sources()) != digest(original):
            raise HTTPException(409, "Transcript changed while generating its report")
        claims = recap["claims"][:8]
        grounded_claims = ground_recap_claims(claims, excerpt_meta, max_items=8)
        grounded_chapters = ground_recap_chapters(recap.get("chapters") or [], excerpt_meta)
        grounded_decisions = ground_recap_decisions(recap.get("decisions") or [], excerpt_meta)
        grounded_action_items = ground_recap_action_items(recap.get("action_items") or [], excerpt_meta)
        grounded_questions = ground_recap_questions(recap.get("questions") or [], excerpt_meta)
        grounded_sentiment = ground_recap_sentiment(recap.get("sentiment"), excerpt_meta)
        action_item_texts = [item["text"] for item in grounded_action_items[:6]]
        question_texts = [item["text"] for item in grounded_questions[:6]]
        transcript_questions = count_transcript_questions(original)
        question_count = max(len(grounded_questions), transcript_questions)
        if not claims:
            if reject_empty_claims:
                raise HTTPException(
                    422,
                    "Not enough grounded transcript content to generate a recap.",
                )
            fallback_report = (
                "Tina ch\u01b0a t\u1ea1o \u0111\u01b0\u1ee3c t\xf3m t\u1eaft c\xf3 c\u0103n c\u1ee9 t\u1eeb b\u1ea3n ch\xe9p l\u1eddi. "
                "M\u1edf trang cu\u1ed9c h\u1ecdp \u0111\u1ec3 xem b\u1ea3n ch\xe9p l\u1eddi v\xe0 b\u1ea3n ghi n\u1ebfu c\xf3."
            )
            return fallback_report, {
                "question_count": question_count,
                "action_item_count": len(grounded_action_items),
                "topics": recap["topics"][:8],
                "overview": [],
                "summary_claims": [],
                "decisions": grounded_decisions,
                "action_items": action_item_texts,
                "action_item_records": grounded_action_items,
                "questions": question_texts,
                "question_records": grounded_questions,
                "chapters": grounded_chapters,
                "sentiment": grounded_sentiment,
            }, meeting_type, meeting_meta_box["title"] or f"Meeting {meeting_id}", meeting_meta_box["workspace_id"]
        lines: list[str] = []
        overview: list[dict[str, str]] = []
        for claim in claims:
            topic = claim.get("topic", "").strip()
            text = claim["text"].strip()
            if topic and not text.casefold().startswith(topic.casefold()):
                lines.append(f"- **{topic}:** {text}")
            else:
                lines.append(f"- {text}")
            overview.append({"title": topic, "text": text})
        report = "\n".join(lines)[:6000]
        insights = {
            "question_count": question_count,
            "action_item_count": len(grounded_action_items),
            "topics": recap["topics"][:8],
            "overview": overview[:8],
            "summary_claims": grounded_claims,
            "decisions": grounded_decisions,
            "action_items": action_item_texts,
            "action_item_records": grounded_action_items,
            "questions": question_texts,
            "question_records": grounded_questions,
            "chapters": grounded_chapters,
            "sentiment": grounded_sentiment,
        }
        return report, insights, meeting_type, meeting_meta_box["title"] or f"Meeting {meeting_id}", meeting_meta_box["workspace_id"]

    def _sync_recap_tasks_best_effort(
        *,
        subject: str,
        meeting_id: int,
        meeting_title: str,
        workspace_id: Optional[str],
        insights: dict,
    ) -> int:
        action_records = insights.get("action_item_records") if isinstance(insights, dict) else None
        if not isinstance(action_records, list) or not action_records:
            return 0
        try:
            from control_plane.meeting_task_sync import sync_meeting_action_items_to_workspace

            res = sync_meeting_action_items_to_workspace(
                wsr,
                subject,
                meeting_id=meeting_id,
                meeting_title=meeting_title,
                workspace_id=workspace_id,
                action_items=action_records,
                s3_store=s3_store,
            )
            return len(res.get("created") or [])
        except Exception:  # noqa: BLE001
            logger.warning("Best-effort auto-sync of meeting %s action items failed", meeting_id, exc_info=True)
            return 0

    def _ingest_recap_memory_best_effort(
        *,
        subject: str,
        meeting_id: int,
        meeting_title: str,
        workspace_id: Optional[str],
        insights: dict,
        memory_inputs: Optional[dict[str, Any]] = None,
    ) -> Optional[str]:
        """Fire-and-forget hardened Post-Meeting Strands Graph ingestion into ``_system/<subject>`` memory."""
        if not subject or meeting_id <= 0 or wsr is None:
            return None
        try:
            from llm.strands_harness.memory import resolve_memory_mode

            if resolve_memory_mode() != "full":
                return None

            from control_plane.local_completion import dispatch_background_post_meeting_memory_job
            from control_plane.meeting_task_sync import resolve_meeting_task_workspace
            from control_plane.meeting_voice_completion import resolve_voice_model_env

            cards: list[dict[str, Any]] = []
            for dec in (insights.get("decisions") or [])[:15]:
                if isinstance(dec, dict) and str(dec.get("text") or "").strip():
                    owner_str = str(dec.get("owner") or "").strip()
                    cards.append({
                        "kind": "decision",
                        "title": str(dec.get("text") or "").strip()[:200],
                        "body": f"owner: {owner_str}" if owner_str else "",
                    })
            for act in (insights.get("action_item_records") or [])[:15]:
                if isinstance(act, dict) and str(act.get("text") or "").strip():
                    parts = []
                    assignee_str = str(act.get("assignee") or act.get("owner") or "").strip()
                    if assignee_str:
                        parts.append(f"assignee: {assignee_str}")
                    if str(act.get("due") or "").strip():
                        parts.append(f"due: {act['due']}")
                    cards.append({
                        "kind": "action",
                        "title": str(act.get("text") or "").strip()[:200],
                        "body": "; ".join(parts),
                    })
            for ov in (insights.get("overview") or [])[:8]:
                if isinstance(ov, dict) and str(ov.get("text") or "").strip():
                    cards.append({
                        "kind": "topic",
                        "title": str(ov.get("title") or "Overview").strip()[:200],
                        "body": str(ov.get("text") or "").strip()[:400],
                    })

            transcript_notes = list((memory_inputs or {}).get("transcript_notes") or [])
            if not cards and not transcript_notes:
                return None

            work_base, shared_slug = resolve_meeting_task_workspace(
                wsr, subject, workspace_id, s3_store=None,
            )
            if work_base is None:
                return None
            sys_dir = Path(system_mounts.ensure_system_workspace(str(wsr.root), subject))
            mounts: list[dict[str, Any]] = [
                {
                    "slug": shared_slug or subject,
                    "name": shared_slug or "personal",
                    "path": str(work_base),
                    "role": ("shared" if shared_slug else "private"),
                    "write": False,
                    "primary": True,
                },
                {
                    "slug": "_system",
                    "name": "_system",
                    "path": str(sys_dir),
                    "role": "system",
                    "write": True,
                    "primary": False,
                },
            ]
            model_env = None
            if dispatcher is not None:
                try:
                    model_env = resolve_voice_model_env(
                        dispatcher.resolve_model_config(subject),
                        allowlist=dispatcher._settings.model_allowlist,
                        subject=subject,
                    ) or None
                except Exception:  # noqa: BLE001
                    model_env = None

            s3_pre_sync = None
            s3_post_push = None
            if s3_store is not None:
                def _pre(store=s3_store, wb=work_base, sd=sys_dir) -> None:
                    try:
                        store.ensure_synced(wb, force=False)
                    except Exception:  # noqa: BLE001
                        pass
                    store.ensure_synced(sd, force=True)

                def _post(store=s3_store, sd=sys_dir, subj=subject) -> None:
                    with store.distributed_lock(f"subject:{subj}"):
                        store.push_if_changed(sd, actor=subj, protect_policy=False)

                s3_pre_sync = _pre
                s3_post_push = _post

            meeting_date = str((memory_inputs or {}).get("meeting_date") or "").strip()
            if not meeting_date:
                from datetime import datetime, timezone
                meeting_date = datetime.now(timezone.utc).date().isoformat()
            platform = str((memory_inputs or {}).get("platform") or "google_meet").strip() or "google_meet"

            return dispatch_background_post_meeting_memory_job(
                owner=subject,
                meeting_id=meeting_id,
                meeting_title=meeting_title,
                meeting_date=meeting_date,
                platform=platform,
                cards=cards,
                transcript_notes=transcript_notes,
                workspace_path=work_base,
                mounts=mounts,
                model_env=model_env,
                s3_pre_sync=s3_pre_sync,
                s3_post_push=s3_post_push,
            )
        except Exception:  # noqa: BLE001
            logger.warning("Best-effort post-meeting memory ingestion dispatch failed for meeting %s", meeting_id, exc_info=True)
            return None

    @app.post("/internal/post-meeting/report/{meeting_id}", include_in_schema=False)
    def post_meeting_report(meeting_id: int, request: Request):
        """Generate a report only from the completed meeting's canonical transcript."""
        secret = settings.internal_api_secret.get_secret_value() if settings is not None else ""
        supplied = request.headers.get("x-internal-secret", "")
        if not secret or not hmac.compare_digest(secret.encode(), supplied.encode()):
            raise HTTPException(403, "internal secret required")
        if not (request.headers.get("x-user-id") or "").strip():
            raise HTTPException(401, "missing X-User-Id")
        # Flows calls this internal route directly with X-Internal-Secret + X-User-Id (not via
        # the gateway). Once the shared secret is verified, stamp the internal identity marker so
        # subject_of(request) succeeds both here and inside _transcript_completion when
        # TINA_REQUIRE_GATEWAY_IDENTITY=1 is enabled.
        headers = [(k, v) for k, v in request.scope["headers"] if k != b"x-gateway-verified"]
        request.scope["headers"] = headers + [(b"x-gateway-verified", b"post-meeting-internal")]
        request = Request(request.scope)
        subject = subject_of(request)
        memory_inputs: dict[str, Any] = {}
        report, insights, _, meeting_title, workspace_id = _run_post_meeting_recap(
            meeting_id,
            request,
            subject,
            allowed_statuses=("completed",),
            reject_empty_claims=False,
            capture_memory_inputs=memory_inputs,
        )
        _sync_recap_tasks_best_effort(
            subject=subject,
            meeting_id=meeting_id,
            meeting_title=meeting_title,
            workspace_id=workspace_id,
            insights=insights,
        )
        _ingest_recap_memory_best_effort(
            subject=subject,
            meeting_id=meeting_id,
            meeting_title=meeting_title,
            workspace_id=workspace_id,
            insights=insights,
            memory_inputs=memory_inputs,
        )
        return {"report": report, "insights": insights}

    @app.post("/api/workspace/meeting-knowledge/{meeting_id}/recap")
    def regenerate_post_meeting_recap(
        meeting_id: int,
        request: Request,
        body: Optional[PostMeetingRecapRequest] = Body(default=None),
    ):
        """Owner-facing endpoint to (re)generate and persist a grounded post-meeting recap."""
        from control_plane.meeting_knowledge import meeting_get
        from shared.meeting_knowledge import MEETING_TYPE_PRESETS

        if meeting_id <= 0:
            raise HTTPException(400, "Invalid meeting")
        subject = subject_of(request)
        explicit_type: Optional[str] = None
        if body is not None and body.meeting_type is not None:
            raw_type = re.sub(r"[-\s]+", "_", body.meeting_type.strip().lower())
            if raw_type not in MEETING_TYPE_PRESETS:
                raise HTTPException(422, f"Unsupported meeting type: {body.meeting_type}")
            explicit_type = raw_type

        memory_inputs: dict[str, Any] = {}
        report, insights, meeting_type, meeting_title, workspace_id = _run_post_meeting_recap(
            meeting_id,
            request,
            subject,
            allowed_statuses=("completed", "stopped"),
            meeting_type_override=explicit_type,
            reject_empty_claims=True,
            capture_memory_inputs=memory_inputs,
        )
        annotate_body = _build_recap_annotate_body(
            report,
            insights,
            meeting_type_override=explicit_type,
        )
        base = settings.meeting_api_url
        try:
            meeting_get(base, subject, meeting_id, f"/meetings/{meeting_id}/annotate", json_body=annotate_body)
        except HTTPException as exc:
            if exc.status_code != 413 or "metadata" not in annotate_body:
                raise
            # meeting-api merges metadata key-wise (None deletes a key; omitting keeps stale blobs).
            core_meta = {
                "tina_sentiment": None,
                "tina_chapters": None,
                "tina_summary_claims": None,
                "tina_questions": None,
            }
            for k in ("tina_decisions", "tina_action_items", "tina_meeting_type"):
                if k in annotate_body["metadata"]:
                    core_meta[k] = annotate_body["metadata"][k]
            saved_fallback = False
            if core_meta != annotate_body["metadata"]:
                try:
                    meeting_get(
                        base,
                        subject,
                        meeting_id,
                        f"/meetings/{meeting_id}/annotate",
                        json_body={"summary": report, "metadata": core_meta},
                    )
                    saved_fallback = True
                except HTTPException as retry_exc:
                    if retry_exc.status_code != 413:
                        raise
            if not saved_fallback:
                clear_meta: dict[str, object] = {
                    "tina_sentiment": None,
                    "tina_chapters": None,
                    "tina_summary_claims": None,
                    "tina_questions": None,
                    "tina_decisions": None,
                    "tina_action_items": None,
                }
                if "tina_meeting_type" in annotate_body["metadata"]:
                    clear_meta["tina_meeting_type"] = annotate_body["metadata"]["tina_meeting_type"]
                try:
                    meeting_get(
                        base,
                        subject,
                        meeting_id,
                        f"/meetings/{meeting_id}/annotate",
                        json_body={"summary": report, "metadata": clear_meta},
                    )
                    saved_fallback = True
                except HTTPException as clear_exc:
                    if clear_exc.status_code != 413:
                        raise
            if not saved_fallback:
                meeting_get(
                    base,
                    subject,
                    meeting_id,
                    f"/meetings/{meeting_id}/annotate",
                    json_body={"summary": report},
                )
        synced_tasks = _sync_recap_tasks_best_effort(
            subject=subject,
            meeting_id=meeting_id,
            meeting_title=meeting_title,
            workspace_id=workspace_id,
            insights=insights,
        )
        _ingest_recap_memory_best_effort(
            subject=subject,
            meeting_id=meeting_id,
            meeting_title=meeting_title,
            workspace_id=workspace_id,
            insights=insights,
            memory_inputs=memory_inputs,
        )
        return {
            "meeting_id": meeting_id,
            "meeting_type": meeting_type,
            "summary": report,
            "report": report,
            "insights": insights,
            "saved": True,
            "synced_tasks": synced_tasks,
        }

    @app.post("/api/dictation/polish")
    def polish_dictation(body: DictationPolishBody, request: Request):
        """Dispatch one transcript-only CompletionPort job; no chat history or harness tools are involved."""
        polished = _transcript_completion(request, text=body.text, task="polish")
        return {"polished_text": polished}

    @app.post("/api/dictation/translate")
    def translate_dictation(body: DictationTranslateBody, request: Request):
        """Translate confirmed transcript text through the user's tool-less CompletionPort."""
        user_terms, _ = translation_store.get_glossary(subject_of(request))
        meeting_ctx = {"glossary": user_terms} if user_terms else None
        translated = _transcript_completion(
            request, text=body.text, task="translate", target_language=body.target_language,
            meeting_context=meeting_ctx,
        )
        return {"translated_text": translated}

    from control_plane.meeting_translation import register as register_meeting_translation
    def _translate_meeting_phrase(
        request: Request,
        text: str,
        *,
        context: list[dict] | None = None,
        speaker: str = '',
        speakers: list[str] | None = None,
        meeting_context: dict | None = None,
        following: list[str] | None = None,
    ) -> str:
        return _transcript_completion(
            request, text=text, task='translate', target_language='en',
            context=context, speaker=speaker, speakers=speakers,
            meeting_context=meeting_context, following=following,
        )
    _translate_meeting_phrase.supports_batch = True  # type: ignore[attr-defined]
    _translate_meeting_phrase.supports_batch_speakers = True  # type: ignore[attr-defined]
    _translate_meeting_phrase.supports_context = True  # type: ignore[attr-defined]
    _translate_meeting_phrase.supports_meeting_context = True  # type: ignore[attr-defined]

    def _draft_meeting_phrase(
        request: Request,
        text: str,
        *,
        speaker: str = '',
        meeting_context: dict | None = None,
    ) -> str | None:
        if dispatcher is None:
            return None
        return _direct_draft_translation(
            dispatcher,
            subject_of(request),
            text=text,
            target_language='en',
            speaker=speaker,
            meeting_context=meeting_context,
        )

    from shared.translation_draft import default_google_draft_translator, draft_provider_mode

    def _draft_meeting_batch(request: Request, texts: list[str]) -> list[str] | None:
        if draft_provider_mode() != "google":
            return None
        return default_google_draft_translator().translate_batch(texts, source="auto", target="en")

    def _clean_meeting_phrase(
        request: Request,
        text: str,
        *,
        context: list[dict] | None = None,
        speaker: str = '',
        speakers: list[str] | None = None,
        meeting_context: dict | None = None,
        following: list[str] | None = None,
    ) -> str:
        return _transcript_completion(
            request, text=text, task='translate', target_language='vi',
            context=context, speaker=speaker, speakers=speakers,
            meeting_context=meeting_context, following=following, mode='clean',
        )
    _clean_meeting_phrase.supports_batch = True  # type: ignore[attr-defined]
    _clean_meeting_phrase.supports_batch_speakers = True  # type: ignore[attr-defined]
    _clean_meeting_phrase.supports_context = True  # type: ignore[attr-defined]
    _clean_meeting_phrase.supports_meeting_context = True  # type: ignore[attr-defined]

    def _draft_clean_meeting_phrase(
        request: Request,
        text: str,
        *,
        speaker: str = '',
        meeting_context: dict | None = None,
    ) -> str | None:
        if dispatcher is None:
            return None
        return _direct_draft_translation(
            dispatcher,
            subject_of(request),
            text=text,
            target_language='vi',
            speaker=speaker,
            meeting_context=meeting_context,
            mode='clean',
        )

    def _resolve_user_transcription(subject: str) -> tuple[str, str, str, str, str | None, bool]:
        url, token, source = "", "", "env"
        model, configured_backend, disabled = "whisper-1", None, False
        if dispatcher is None:
            return url, token, source, model, configured_backend, disabled
        cfg_settings = dispatcher.settings
        admin = (cfg_settings.admin_api_url or "").rstrip("/") if cfg_settings is not None else ""
        if admin:
            import urllib.request as _ur
            try:
                req = _ur.Request(
                    f"{admin}/internal/users/{subject}/transcription",
                    headers={"X-Internal-Secret": cfg_settings.internal_api_secret.get_secret_value()},
                )
                with _ur.urlopen(req, timeout=5) as r:
                    t = json.loads(r.read())
                if t.get("disabled"):
                    return "", "", "settings", model, t.get("backend"), True
                if t.get("backend") in ("apple", "nvidia", "custom", "funasr", "sherpa", "viegem"):
                    url, token, source = t.get("url") or "", t.get("token") or "", "settings"
                    model, configured_backend = t.get("model") or model, t.get("backend")
                elif t.get("url") or t.get("token"):
                    url, token, source = t.get("url") or "", t.get("token") or "", "settings"
            except Exception:
                pass
        if not url and configured_backend is None:
            url = os.environ.get("TRANSCRIPTION_SERVICE_URL", "")
            token = token or os.environ.get("TRANSCRIPTION_SERVICE_TOKEN", "")
            model = os.environ.get("TRANSCRIPTION_MODEL", "") or model
        elif url and not token and configured_backend is None:
            token = os.environ.get("TRANSCRIPTION_SERVICE_TOKEN", "")
        return url, token, source, model, configured_backend, disabled

    import urllib.error as _ue
    import urllib.request as _ur

    class _NoRedirectHandler(_ur.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            raise _ue.HTTPError(req.full_url, code, "Redirects are disabled for ASR sync", headers, fp)

    _asr_sync_lock = threading.Lock()
    _asr_sync_pending: dict[str, list[str]] = {}
    _asr_sync_active: set[str] = set()
    _asr_sync_last_ok: dict[str, float] = {}
    _ASR_SYNC_REFRESH_TTL_S = 300.0

    def _enqueue_asr_glossary_sync(subject: str, terms: list[str], *, lazy: bool = False) -> None:
        """Serialized, fail-open, no-redirect async sync of user Word List terms to VieGem POST /custom-words."""
        now_mono = time.monotonic()
        with _asr_sync_lock:
            if lazy and (now_mono - _asr_sync_last_ok.get(subject, -1e9)) < _ASR_SYNC_REFRESH_TTL_S:
                return
            _asr_sync_pending[subject] = list(terms[:256])
            if subject in _asr_sync_active:
                return
            _asr_sync_active.add(subject)

        scope = f"u-{hashlib.sha256(subject.encode('utf-8')).hexdigest()[:16]}"
        opener = _ur.build_opener(_NoRedirectHandler())

        def _drain() -> None:
            try:
                while True:
                    with _asr_sync_lock:
                        batch = _asr_sync_pending.pop(subject, None)
                        if batch is None:
                            _asr_sync_active.discard(subject)
                            return
                    try:
                        url, token, _source, _model, configured_backend, disabled = _resolve_user_transcription(subject)
                        # Never leak user glossary terms to third-party `custom` or non-VieGem STT backends.
                        if disabled or not url or configured_backend not in (None, "viegem"):
                            continue
                        target = _asr_custom_words_url(url, allow_public_host=(configured_backend == "viegem"))
                        if not target:
                            continue
                        payload_bytes = json.dumps({"scope": scope, "words": batch}, ensure_ascii=False).encode("utf-8")
                        headers = {"Content-Type": "application/json"}
                        if token:
                            headers["Authorization"] = f"Bearer {token}"
                        req = _ur.Request(target, data=payload_bytes, headers=headers, method="POST")
                        with opener.open(req, timeout=3.0) as resp:
                            if 200 <= getattr(resp, "status", 200) < 300:
                                with _asr_sync_lock:
                                    _asr_sync_last_ok[subject] = time.monotonic()
                    except Exception:  # noqa: BLE001 — fail-open; backends without /custom-words return 404/405
                        pass
            finally:
                with _asr_sync_lock:
                    _asr_sync_active.discard(subject)

        threading.Thread(target=_drain, name="tina-asr-glossary-sync", daemon=True).start()

    translation_store = register_meeting_translation(
        app, subject_of, wsr.root, settings.meeting_api_url if settings else '',
        _translate_meeting_phrase,
        draft_complete=_draft_meeting_phrase if direct_translate else None,
        draft_batch_complete=_draft_meeting_batch if direct_translate else None,
        draft_enabled_check=lambda: draft_provider_mode() != "off",
        draft_independent_check=lambda: draft_provider_mode() == "google" and not default_google_draft_translator().in_backoff,
        clean_complete=_clean_meeting_phrase,
        clean_draft_complete=_draft_clean_meeting_phrase if direct_translate else None,
        clean_draft_enabled_check=lambda: draft_provider_mode() != "off",
        on_glossary_change=lambda subj, terms: _enqueue_asr_glossary_sync(subj, terms, lazy=False),
        on_glossary_loaded=lambda subj, terms: _enqueue_asr_glossary_sync(subj, terms, lazy=True),
        redis_url=redis_url,
    )
    if dispatcher is not None:
        try:
            for saved_owner, saved_terms in translation_store.list_glossaries():
                _enqueue_asr_glossary_sync(saved_owner, saved_terms, lazy=False)
        except Exception:  # noqa: BLE001 — never block API startup on best-effort ASR warmup sync
            pass

    @app.get("/api/models/openai/workspace-status", include_in_schema=False)
    def openai_workspace_status(request: Request):
        from control_plane.aws_voice_chatgpt import workspace_status
        from control_plane.openai_auth import ChatGPTAuthError

        subject = subject_of(request)
        try:
            return JSONResponse(workspace_status(subject), headers={"Cache-Control": "no-store"})
        except ChatGPTAuthError as exc:
            raise HTTPException(503, str(exc)) from exc

    @app.get("/api/models/openai/catalog")
    def openai_model_catalog(request: Request):
        """Return only the displayable model IDs for the caller's connected ChatGPT account."""
        import urllib.error
        import urllib.request

        from control_plane.aws_voice_chatgpt import workspace_access_token, workspace_connected
        from control_plane.openai_auth import ChatGPTAuthError, access_token

        subject = subject_of(request)
        try:
            if workspace_connected(subject):
                if settings is None:
                    raise HTTPException(503, "Workspace ChatGPT is temporarily unavailable.")
                token = workspace_access_token(subject, settings.redis_url)
            else:
                token = access_token(subject)
            req = urllib.request.Request(
                "https://api.openai.com/v1/models",
                headers={"Authorization": f"Bearer {token}"},
            )
            with urllib.request.urlopen(req, timeout=15) as response:
                catalog = json.loads(response.read().decode("utf-8"))
        except ChatGPTAuthError as exc:
            raise HTTPException(status_code=401, detail=str(exc)) from exc
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                raise HTTPException(
                    status_code=401,
                    detail="ChatGPT could not list models for this connection. Reconnect ChatGPT and try again.",
                ) from exc
            raise HTTPException(
                status_code=502,
                detail=f"OpenAI model catalog request failed (HTTP {exc.code}).",
            ) from exc
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
            raise HTTPException(status_code=502, detail="OpenAI model catalog is temporarily unavailable.") from exc

        listed = catalog.get("models") if isinstance(catalog, dict) else None
        models: list[dict[str, str]] = []
        seen: set[str] = set()
        if isinstance(listed, list):
            for item in listed:
                if not isinstance(item, dict) or item.get("visibility") != "list":
                    continue
                model_id = item.get("slug")
                if not isinstance(model_id, str) or not model_id or model_id in seen:
                    continue
                display_name = item.get("display_name")
                models.append({
                    "id": model_id,
                    "name": display_name if isinstance(display_name, str) and display_name else model_id,
                })
                seen.add(model_id)
        return {"models": models}

    @app.post("/invocations", status_code=202)
    def invocations(request: Request, invocation: dict = Body(...)):
        """The dispatcher sink — any trigger source POSTs a unit.v1 dispatch here."""
        pilot = os.getenv("TINA_WORKSPACE_PILOT_USER_IDS", "")
        if pilot and invocation.get("trigger") in ("message", "scheduled"):
            from control_plane.system_mounts import pilot_allows

            # Interactive pilot turns enter via the authenticated chat route.
            identity = invocation.get("identity")
            if (invocation["trigger"] != "scheduled" or not isinstance(identity, dict)
                    or not pilot_allows(str(identity.get("subject") or ""), pilot)):
                raise HTTPException(403, "Workspace callback unavailable")
            supplied = request.headers.get("X-Tina-Routine-Signature", "").encode()
            if not supplied or not os.getenv("TINA_INTERNAL_API_SECRET") or not hmac.compare_digest(
                supplied, routines_mod.callback_signature(invocation).encode()
            ):
                raise HTTPException(403, "Invalid workspace routine signature")
        try:
            workload_id = dispatcher.dispatch(invocation)
        except ValidationError as e:  # non-conformant unit.v1 envelope — fail loud (P18)
            raise HTTPException(status_code=400, detail=f"invalid unit.v1 dispatch: {e.message}")
        return {"workload_id": workload_id}

    @app.post("/api/meeting/start", status_code=202)
    def meeting_start(body: MeetingStart, request: Request):
        """Launch (or touch) a live-meeting copilot for a real meeting — built through the ONE
        ``make_dispatch`` like every other trigger. Resolve the row against the authenticated owner before
        granting the live transcript writer path; the native meeting id is display metadata only."""
        subject = subject_of(request)
        owner_row = _require_owned_meeting(
            _meeting_owner_lookup, subject, body.meeting_id, body.native_id, body.platform,
        )
        row_id = str(owner_row.get("id") or int(body.meeting_id))
        native_id = str(owner_row.get("native_meeting_id") or owner_row.get("platform_specific_id"))
        platform = str(owner_row["platform"])
        meeting_ctx = {
            "meeting_id": row_id, "numeric_meeting_id": row_id, "native_id": native_id,
            "session_uid": native_id, "platform": platform,
        }
        transcript_start_id = _stream_tail_id(redis_url, f"tc:meeting:{row_id}")
        if transcript_start_id:
            meeting_ctx["transcript_start_id"] = transcript_start_id
        inv = units.make_dispatch(
            subject=subject, trigger="transcription",
            start=units.entrypoint(inline=_MEETING_BRIEF),
            context={"kind": "meeting", "meeting": meeting_ctx},
        )
        unit_id = dispatcher.dispatch(inv, trusted_live_meeting=True)
        meeting = {
            "meeting_id": row_id, "session_uid": native_id, "native_id": native_id,
            "platform": platform, "title": body.title or f"{platform} · {native_id}",
            "unit_id": unit_id,
        }
        live.add(meeting)
        return meeting

    @app.get("/api/meeting/relay-health")
    def meeting_relay_health(request: Request):
        """P18 (ADR 0010) — the transcript relay's observable health: is the numeric→native resolve OK,
        and are segments arriving? A stale `TINA_BOT_API_KEY` (401 on `/meetings`) shows here as a typed
        `native_resolve: {ok:false, kind:'unauthorized', detail:…}` instead of silent dead air."""
        from control_plane import transcription_watcher as _txw
        return _txw.relay_health()

    @app.post('/api/internal/meeting-state-sources')
    def meeting_state_sources(request: Request, body: dict):
        secret = settings.internal_api_secret.get_secret_value()
        if not secret or not hmac.compare_digest(request.headers.get('x-internal-secret', ''), secret):
            raise HTTPException(403, 'Internal secret required')
        from control_plane.live_assist_documents import validate_sources
        try:
            started = time.perf_counter()
            result = validate_sources(settings, body)
            if body.get('meeting_id') is not None:
                from control_plane.live_assist import record
                record({'meeting_id': body['meeting_id'], 'stage': 'document_source_validation', 'duration_ms': (time.perf_counter()-started)*1000})
            return result
        except (ValueError, OSError, membership_mod.MembershipError):
            raise HTTPException(503, 'Shared document authority unavailable') from None

    @app.get('/api/internal/meeting-state-roster')
    def meeting_state_roster(workspace_id: str, request: Request):
        secret = settings.internal_api_secret.get_secret_value()
        if not secret or not hmac.compare_digest(request.headers.get('x-internal-secret', ''), secret):
            raise HTTPException(403, 'Internal secret required')
        try:
            from control_plane.live_assist import workspace_roster
            subjects = workspace_roster(settings, workspace_id)
        except (ValueError, OSError, membership_mod.MembershipError):
            raise HTTPException(503, 'Workspace membership unavailable') from None
        return {'subjects': subjects}

    @app.get('/api/admin/meeting-state/{meeting_id}')
    def meeting_state_profile(meeting_id: int, request: Request):
        secret = settings.internal_api_secret.get_secret_value()
        if not secret or not hmac.compare_digest(request.headers.get('x-internal-secret', ''), secret):
            raise HTTPException(403, 'Internal secret required')
        from control_plane.live_assist import traces
        return traces(meeting_id)

    @app.post('/api/admin/meeting-state/{meeting_id}')
    def meeting_state_retry(meeting_id: int, request: Request):
        secret = settings.internal_api_secret.get_secret_value()
        if not secret or not hmac.compare_digest(request.headers.get('x-internal-secret', ''), secret):
            raise HTTPException(403, 'Internal secret required')
        from control_plane.live_assist import meeting_post
        return meeting_post(settings, {'user_id': 0, 'meeting_id': meeting_id}, 'retry', {})

    @app.post('/api/admin/meeting-state/{meeting_id}/policy')
    async def meeting_state_policy(meeting_id: int, request: Request):
        secret = settings.internal_api_secret.get_secret_value()
        if not secret or not hmac.compare_digest(request.headers.get('x-internal-secret', ''), secret):
            raise HTTPException(403, 'Internal secret required')
        raw = await request.body()
        if len(raw) > 16000:
            raise HTTPException(413, 'Policy too large')
        try:
            payload = json.loads(raw)
        except ValueError:
            raise HTTPException(422, 'Invalid policy') from None
        from control_plane.live_assist import meeting_post
        return await run_in_threadpool(meeting_post, settings, {'user_id': 0, 'meeting_id': meeting_id}, 'policy', payload)

    @app.get("/api/admin/overview")
    def admin_overview(request: Request):
        """Read-only infra + pipeline introspection for the terminal's hidden admin panel: every
        runtime.v1 workload (agent workers + meeting bots, classified) plus the per-meeting redis
        pipeline carriers (proc/tc streams, opt-in flag, cursor, active_meetings membership).

        INTERNAL-TIER ONLY (fail-closed): the caller must present ``X-Internal-Secret`` matching
        ``TINA_INTERNAL_API_SECRET`` — the terminal's Next server holds it and fronts this with its
        own email-allowlist gate; an unconfigured secret means NOBODY gets in (403), and the check
        holds regardless of ingress (direct or via the gateway's /agent/* proxy)."""
        from control_plane import admin_panel

        secret = settings.internal_api_secret.get_secret_value() if settings is not None else ""
        provided = request.headers.get("x-internal-secret", "")
        if not secret or not hmac.compare_digest(provided, secret):
            raise HTTPException(status_code=403, detail="internal secret required")

        overview: dict = {"workloads": [], "meetings": []}
        try:
            overview["workloads"] = admin_panel.fetch_workloads(settings.runtime_api_url)
        except Exception as e:  # noqa: BLE001 — typed partial failure (P18): the panel shows the section error
            overview["workloads_error"] = f"{type(e).__name__}: {e}"
        if redis_url:
            import redis as _redis

            try:
                r = _redis.from_url(redis_url, decode_responses=True)
                overview["meetings"] = admin_panel.pipeline_snapshot(r, live.list())
            except Exception as e:  # noqa: BLE001
                overview["meetings_error"] = f"{type(e).__name__}: {e}"
        else:
            overview["meetings_error"] = "no redis_url configured"
        return overview

    @app.post("/api/admin/probe")
    def admin_probe(request: Request):
        """Run the transcription-pipeline golden smoke probe (gateway → meeting-api → runtime →
        redis carriers → transcript relay). Same internal-tier gate as the overview; POST because
        it actively exercises the path (a redis write/read round-trip on scratch keys)."""
        from control_plane import admin_panel
        from control_plane import transcription_watcher as _txw

        secret = settings.internal_api_secret.get_secret_value() if settings is not None else ""
        provided = request.headers.get("x-internal-secret", "")
        if not secret or not hmac.compare_digest(provided, secret):
            raise HTTPException(status_code=403, detail="internal secret required")

        r = None
        if redis_url:
            import redis as _redis

            try:
                r = _redis.from_url(redis_url, decode_responses=True)
            except Exception:  # noqa: BLE001 — the probe's redis stage reports the fault
                r = None
        # Workloads cross-check the in-memory live registry (a stale "live" entry must not turn
        # relay quiet into a false FAIL). Unknown (kernel unreachable) → None = trust the registry.
        try:
            workloads = admin_panel.fetch_workloads(settings.runtime_api_url)
        except Exception:  # noqa: BLE001
            workloads = None
        return admin_panel.run_probe(settings, r, live.list(), relay_health=_txw.relay_health(),
                                     workloads=workloads)

    @app.post("/api/meeting/process", status_code=202)
    def meeting_process(body: MeetingProcess, request: Request):
        """User-controlled copilot PROCESSING for a meeting — DESIRED STATE ONLY (ADR 0027). This
        endpoint writes the opt-in flag; it never dispatches. The transcription watcher is the ONE
        dispatch arbiter: it arms (and keeps alive) the copilot while ``proc:meeting:{row}:on`` is
        set, always resuming from the per-meeting CURSOR (``proc:meeting:{row}:cursor`` = the last
        raw transcript stream-id already cleaned; absent ⇒ ``'0-0'`` = full history). Two writers
        used to dispatch here (this handler from the cursor, the watcher from the stream tail) and
        race — whichever landed second was a touch, so a tail-armed win silently skipped the
        backfill. OFF just clears the flag — the cursor is FROZEN at the last processed entry so a
        later re-enable gap-fills from exactly where we left off."""
        subject = subject_of(request)
        owner_row = _require_owned_meeting(
            _meeting_owner_lookup, subject, body.meeting_id or "", body.native_id, body.platform,
        )
        row_id = str(owner_row.get("id") or int(str(body.meeting_id)))
        key = row_id
        import redis as _redis

        r = _redis.from_url(redis_url, decode_responses=True)
        # Meeting API repeats the owner check while updating durable canonical processing state.
        import urllib.request
        target = settings.meeting_api_url.rstrip('/') + f'/transcripts/by-id/{int(row_id)}/processed-notes'
        try:
            req = urllib.request.Request(target, method='POST',
                data=json.dumps({'enabled': body.on}).encode(),
                headers={'X-User-Id': subject, 'Content-Type': 'application/json'})
            with urllib.request.urlopen(req, timeout=10) as response:
                response.read()
        except Exception:
            raise HTTPException(503, 'Could not update canonical notes processing; retry shortly')
        if body.on:
            r.set(f'canonical:meeting:{key}:on', '1', ex=86400)
        else:
            r.delete(f'canonical:meeting:{key}:on')
        # The opt-in flag has its OWN key suffix — it must NOT collide with the processed-notes STREAM
        # ``proc:meeting:{key}`` the worker XADDs (worker.py), else a GET on the flag hits a stream →
        # WRONGTYPE (crashes the watcher's arm loop). ``:cursor`` is likewise a distinct sibling key.
        flag = f"proc:meeting:{key}:on"
        cursor_key = f"proc:meeting:{key}:cursor"
        if not body.on:
            try:
                r.delete(flag)  # cursor is intentionally LEFT in place (frozen) for the next re-enable
            except Exception:  # noqa: BLE001 — best-effort; the watcher reaps the copilot on TTL anyway
                pass
            return {"native_id": body.native_id, "meeting_id": row_id, "processing": False}
        cursor: str | None = None
        try:
            # TTL'd desired state (P21/P22 — verified on the eyeball: NO session_end frame ever
            # crosses the wire on the stop path, so the watcher's reap there is belt-only and the
            # flag used to persist forever). This backstop bounds a flag that never sees a segment;
            # the watcher REFRESHES a rolling TTL while segments actually flow, so the flag outlives
            # any real meeting and self-cleans within ~an hour of the flow stopping.
            # The owner id is the dispatch capability the watcher reads; a generic truthy flag is not
            # enough to authorize a live transcript worker.
            r.set(flag, f"owner:{subject}", ex=PROC_FLAG_BACKSTOP_TTL_SEC)
            cursor = r.get(cursor_key)
        except Exception:  # noqa: BLE001
            cursor = None
        # `resumed_from` reports where the watcher's arm WILL resume (the frozen cursor, else the
        # start of the transcript) — informational for the client; the dispatch itself happens on
        # the watcher's next segment (≤ one batch), keyed and started from the same cursor.
        start_id = cursor or "0-0"
        return {"native_id": body.native_id, "meeting_id": row_id, "processing": True, "resumed_from": start_id}

    @app.post("/api/chat")
    def chat(body: ChatBody, request: Request):
        """A chat *now*-dispatch: spawn the isolated container, stream its Stream back as SSE.

        RESUMABLE (mirrors /api/meeting/stream): every SSE event carries an ``id:`` = the unit output
        Stream cursor. A dropped view (per-dispatch worker cold-start races the SSE, a transient proxy
        drop) reconnects with ``Last-Event-ID`` — we then RE-ATTACH to the SAME warm unit and resume the
        read from that cursor (gapless) WITHOUT dispatching a second turn. The turn was never lost (the
        worker completes + commits regardless); resume just re-shows the output the client missed."""
        if stream_reader is None:
            raise HTTPException(status_code=501, detail="stream relay not wired")
        subject = subject_of(request)  # server-derived (P20); body.subject is ignored
        # Strip any client-supplied sentinel or server-owned lookup prefix before grounding so user text
        # can never spoof a server-inserted boundary or hijack lookup isolation modes.
        sanitized_prompt = body.prompt
        for marker in (CONTEXT_SENTINEL, units.LIVE_LOOKUP_INTERNAL_PREFIX, units.LIVE_LOOKUP_WEB_PREFIX):
            if marker in sanitized_prompt:
                sanitized_prompt = sanitized_prompt.replace(marker, "")
        if sanitized_prompt != body.prompt:
            body = body.model_copy(update={"prompt": sanitized_prompt})
        lookup_mode = body.lookup_mode
        research_command = (
            None
            if lookup_mode is not None
            else re.match(r'^/research(?:\s|$)', body.prompt.strip(), re.IGNORECASE)
        )
        if research_command and not body.prompt.strip()[research_command.end():].strip():
            raise HTTPException(422, 'Nhập chủ đề sau /research.')
        session = body.session or units.DEFAULT_CHAT_SESSION
        if lookup_mode is not None and not session.startswith("live-lookup-"):
            session = f"live-lookup-{uuid.uuid4().hex[:16]}"
        # A reconnect carries Last-Event-ID (the last Stream cursor the client rendered). On resume we
        # DON'T re-dispatch — we re-attach to the existing warm unit and read from the cursor onward.
        resume = request.headers.get("last-event-id") or None
        from control_plane.meeting_knowledge import meeting_get
        from control_plane.voice_handoff import grounding as handoff_grounding
        base = settings.meeting_api_url if settings else ""
        meeting_source = []

        def read_meeting(meeting_id: int):
            # Like the schedule, the workspace grants come from Identity, never from the focus payload.
            try:
                membership = mindex.list(subject)
            except Exception:  # noqa: BLE001 — an unavailable index grants no workspace access
                membership = []
            workspace_ids = [m["workspace_id"] for m in membership or []
                             if isinstance(m, dict) and isinstance(m.get("workspace_id"), str)]
            return meeting_get(base, subject, meeting_id, f"/transcripts/by-id/{meeting_id}",
                               workspace_ids=workspace_ids)

        def list_workspace_mounts():
            private_mounts = active_workspaces(wsr.root, subject)
            try:
                memberships = mindex.list(subject)
            except Exception:  # noqa: BLE001 — unavailable membership index must not drop private workspaces
                return private_mounts
            return private_mounts + shared_active_mounts(wsr.root, subject, memberships)

        if lookup_mode == "web":
            # Strictly isolate web lookups from private meetings, workspace docs, and file-saving /research.
            web_tools = [t for t in _configured_chat_toolbelt() if t in ("reach.web.search", "reach.web.read")]
            if not web_tools:
                return StreamingResponse(
                    _sse([{"type": "error", "message": "Web lookup is not enabled on this server."},
                          {"type": "turn-complete"}]),
                    media_type="text/event-stream",
                    headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "X-Chat-Session": session},
                )
            ctx = {"kind": "none", "session": session}
            tools = web_tools
            prompt = f"{units.LIVE_LOOKUP_WEB_PREFIX}{CONTEXT_SENTINEL}{body.prompt}"
        else:
            handoff = (
                None
                if lookup_mode == "internal"
                else handoff_grounding(settings.meeting_api_url if settings else '',subject,session,body.prompt)
            )
            ctx, tools, prompt = handoff if handoff is not None else _context_grounding(
                body, session, redis_url,
                schedule_rows=lambda: _schedule_source(subject),
                workspace_mounts=list_workspace_mounts,
                meeting_document=read_meeting,
                on_meeting_source=meeting_source.append,
            )
            if lookup_mode == "internal":
                # Internal read-only lookup: no web egress (tina-reach) and no external MCP servers.
                tools = []
                if body.prompt and prompt.endswith(body.prompt):
                    prompt = prompt[: len(prompt) - len(body.prompt)] + CONTEXT_SENTINEL + body.prompt
                prompt = f"{units.LIVE_LOOKUP_INTERNAL_PREFIX}{prompt}"
            else:
                tools = list(dict.fromkeys([*tools, *_configured_chat_toolbelt()]))
                if body.research or research_command:
                    from control_plane.knowledge_research import research_instructions
                    prompt = research_instructions(active_workspaces(wsr.root, subject)) + prompt
                # Mark the grounding→user boundary so the terminal strips ALL folded context in one cut. Every
                # branch returns `<grounding> + body.prompt`, so the user's words are the exact suffix; insert the
                # sentinel right before them (no-op when nothing was folded). The kg/mounts preambles the worker
                # prepends land before `prompt`, hence before the sentinel too — so they're stripped as well.
                if body.prompt and prompt.endswith(body.prompt):
                    prompt = prompt[: len(prompt) - len(body.prompt)] + CONTEXT_SENTINEL + body.prompt
        from control_plane.system_mounts import pilot_allows
        bedrock_workspace = pilot_allows(subject) and (
            pilot_allows(subject, os.getenv("TINA_WORKSPACE_BEDROCK_OWNER", ""))
            or bool((os.getenv("TINA_WORKSPACE_BEDROCK_MODEL") or "").strip())
        )
        # Attribute this turn's commits to the human editor by EMAIL (gateway-injected, trusted) rather
        # than the bare subject id — the git author NAME becomes the email; the synthetic author email
        # (<subject>@tina.local) stays for the you/member classification (workspace_reader.git_state_at).
        _email = (request.headers.get("x-user-email") or "").strip()
        inv = units.make_dispatch(
            subject=subject, trigger="message",
            start=units.entrypoint(inline=prompt), context=ctx, tools=tools,
            principal={"name": _email} if _email else None,
        )
        fresh_dispatch = False
        stream_nonce: Optional[str] = None
        if resume:
            # Re-attach only — the warm unit id is deterministic from (subject, session); resume reads
            # its durable output Stream from the cursor. No new turn, no session re-title.
            unit_id = units.dispatch_id(inv)
        else:
            unit_id = units.dispatch_id(inv)
            retry_from = _chat_turn_head(redis_url, unit_id, body.turn_id) if body.turn_id else None
            if retry_from is not None:
                # No-cursor RETRY of the current turn (the stream dropped before the client saw any
                # ``id:``): re-attach from the turn's recorded start — the whole turn replays, including
                # a terminal event the worker wrote while the client was gone. NO second dispatch.
                resume = retry_from
            else:
                # Fresh turn — credential preflight FIRST (config.v1 ``model_inference``, the
                # request-path oracle): with no deployment credential AND no per-user custom
                # endpoint, the worker's claude CLI can only fail with its own "Not logged in ·
                # Please run /login" — an adapter internal that means nothing to an API consumer.
                # Refuse HERE with an actionable frame instead: no worker spawn, no ghost session
                # entry. A FAILED config lookup (None) fails OPEN — a down identity service must
                # never block a turn; the worker-side auth taxonomy still catches it cleanly.
                if capability_state("model_inference") == NOT_CONFIGURED:
                    cfg = dispatcher.resolve_model_config(subject)
                    from control_plane.aws_voice_chatgpt import workspace_connected
                    if cfg is not None and not _has_custom_model_endpoint(cfg) and not workspace_connected(subject) and not bedrock_workspace:
                        return StreamingResponse(
                            _sse([{"type": "error", "message": _model_creds_error_message()},
                                  {"type": "turn-complete"}]),
                            media_type="text/event-stream",
                            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no",
                                     "X-Unit-Id": unit_id, "X-Chat-Session": session},
                        )
                # Snapshot the out-Stream tail BEFORE dispatching and attach the reader from
                # it — attaching at ``$`` raced the worker (events written between dispatch and attach,
                # or a whole turn that finished in the gap, were invisible: the 'Reconnecting' hang).
                # The thread's Stream holds PRIOR turns too, so the snapshot (not stream start) is the
                # earliest safe attach point — the client appends and stops on any ``turn-complete``.
                start = _stream_tail_id(redis_url, units.output_topic(unit_id)) or None
                # Upsert the durable index on first use of a thread: a new thread is titled by its first
                # prompt; an existing one just bumps last_active (title preserved). Ephemeral Live Assist
                # lookups never enter the user's durable Recent Chat Sessions list.
                if lookup_mode is None:
                    is_new = not any(r["session"] == session for r in sess.list(subject))
                    sess.upsert(subject, session,
                                title=_truncate_title(body.prompt) if is_new else None)
                stream_nonce = f"{unit_id}:{time.time_ns()}"
                try:
                    try:
                        unit_id = dispatcher.dispatch(inv, turn_nonce=stream_nonce)  # refresh immutable settings before warm delivery
                    except TypeError:
                        unit_id = dispatcher.dispatch(inv)
                except ModelConfigRefreshError as exc:
                    raise HTTPException(status_code=exc.status, detail=str(exc)) from None
                if body.turn_id and start is not None:
                    _record_chat_turn_head(redis_url, unit_id, body.turn_id, start)
                resume = start
                fresh_dispatch = True

        _rt = getattr(dispatcher, "_runtime", None)
        _has_liveness = (
            callable(getattr(_rt, "await_done", None))
            and callable(getattr(dispatcher, "_workload_gone", None))
        )
        _is_alive = (lambda: not dispatcher._workload_gone(unit_id)) if _has_liveness else None
        _stream_end = object()

        def _next_chunk(gen):
            return next(gen, _stream_end)

        async def stream():
            disconnected = threading.Event()
            if fresh_dispatch:
                for frame in _sse(meeting_source):
                    yield frame
            try:
                reader_events = stream_reader.read(
                    unit_id,
                    resume=resume,
                    nonce=stream_nonce,
                    should_continue=lambda: not disconnected.is_set(),
                    is_alive=_is_alive,
                )
            except TypeError:
                if stream_nonce:
                    try:
                        reader_events = stream_reader.read(unit_id, resume=resume, nonce=stream_nonce)
                    except TypeError:
                        reader_events = stream_reader.read(unit_id, resume=resume)
                else:
                    reader_events = stream_reader.read(unit_id, resume=resume)
            sse_gen = _sse(reader_events)
            next_fut = None
            try:
                while True:
                    if await request.is_disconnected():
                        disconnected.set()
                        break
                    next_fut = asyncio.ensure_future(run_in_threadpool(_next_chunk, sse_gen))
                    chunk = await asyncio.shield(next_fut)
                    next_fut = None
                    if chunk is _stream_end:
                        break
                    yield chunk
            finally:
                disconnected.set()
                if next_fut is not None and not next_fut.done():
                    try:
                        await asyncio.wait_for(asyncio.shield(next_fut), timeout=2.5)
                    except Exception:  # noqa: BLE001
                        pass
                try:
                    await run_in_threadpool(sse_gen.close)
                except Exception:  # noqa: BLE001
                    pass

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no",
                     "X-Unit-Id": unit_id, "X-Chat-Session": session},
        )

    @app.post("/api/chat/approval", status_code=202)
    def chat_approval(body: ChatApprovalBody, request: Request):
        """Submit a one-shot decision to the caller's own live chat unit."""
        subject = subject_of(request)
        session = body.session
        if not any(row.get("session") == session for row in sess.list(subject)):
            raise HTTPException(status_code=404, detail="chat session not found")
        has_v2_fields = (
            body.decision in ("transform", "resume")
            or any(
                val is not None
                for val in (body.arguments, body.argument_patch, body.reason, body.interrupt_id)
            )
        )
        if body.version == 1 and has_v2_fields:
            raise HTTPException(status_code=422, detail="v2 fields require version=2")
        use_v2 = body.version == 2 or has_v2_fields
        if use_v2:
            for field_name, field_val in (("arguments", body.arguments), ("argument_patch", body.argument_patch)):
                if field_val is None:
                    continue
                try:
                    encoded_bytes = json.dumps(
                        field_val, ensure_ascii=False, allow_nan=False, separators=(",", ":")
                    ).encode("utf-8")
                except (TypeError, ValueError) as exc:
                    raise HTTPException(status_code=422, detail=f"invalid {field_name} payload") from exc
                if len(encoded_bytes) > 64 * 1024:
                    raise HTTPException(status_code=422, detail=f"{field_name} exceeds 64 KiB limit")
            response = {
                "type": "tool-approval-response",
                "version": 2,
                "approval_id": body.approval_id,
                "turn_id": body.turn_id,
                "decision": body.decision,
            }
            if body.arguments is not None:
                response["arguments"] = body.arguments
            if body.argument_patch is not None:
                response["argument_patch"] = body.argument_patch
            if body.reason is not None:
                response["reason"] = body.reason
            if body.interrupt_id is not None:
                response["interrupt_id"] = body.interrupt_id
            try:
                contracts.validate_tool_approval_v2_event(response)
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail="invalid tool approval response") from exc
        else:
            response = {
                "type": "tool-approval-response",
                "approval_id": body.approval_id,
                "turn_id": body.turn_id,
                "decision": body.decision,
            }
            try:
                contracts.validate_tool_approval_event(response)
            except ValidationError as exc:
                raise HTTPException(status_code=422, detail="invalid tool approval response") from exc
        unit_id = units.chat_unit_id(subject, session)
        if body.decision == "resume":
            _rt = getattr(dispatcher, "_runtime", None)
            if callable(getattr(dispatcher, "_workload_gone", None)) and dispatcher._workload_gone(unit_id):
                raise HTTPException(
                    status_code=409,
                    detail="worker restarted; start a resume turn to reopen this approval card",
                )
            if callable(getattr(_rt, "await_done", None)):
                try:
                    state = _rt.await_done(unit_id, timeout_sec=0.0)
                except Exception:  # noqa: BLE001 — fall through to channel check on transient errors
                    state = None
                if state not in (None, "starting", "running"):
                    raise HTTPException(
                        status_code=409,
                        detail="worker restarted; start a resume turn to reopen this approval card",
                    )
        if not dispatcher.respond_mcp_approval(unit_id, response):
            raise HTTPException(status_code=503, detail="approval channel unavailable")
        return {"accepted": True}

    @app.post("/api/chat/reset")
    def chat_reset(body: ResetBody, request: Request):
        """Drop a conversation thread: stop any warm worker, remove it from the index, AND delete its
        continuity file so a future turn on the same name starts a fresh conversation (not a resume)."""
        subject = subject_of(request)
        session = body.session or units.DEFAULT_CHAT_SESSION
        if callable(getattr(dispatcher, "stop_chat_unit", None)):
            dispatcher.stop_chat_unit(units.chat_unit_id(subject, session))
        sess.drop(subject, session)
        try:
            wsr.drop_session(subject, session)
        except Exception:  # noqa: BLE001 — index drop is the contract; the file delete is best-effort
            logger.exception("dropping continuity file failed subject=%s session=%s", subject, session)
        return {"ok": True}

    @app.get("/api/sessions")
    def list_sessions(request: Request):
        return {"sessions": sess.list(subject_of(request))}

    @app.get("/api/sessions/{session}/history")
    def session_history(session: str, request: Request):
        """The session's prior conversation, as simplified turns the terminal can render (so clicking a
        saved chat re-opens its history). Tolerant: a missing/empty transcript returns ``{turns: []}``;
        an invalid subject/session never 500s."""
        subject = subject_of(request)
        # Chat continuity is private to this subject. Search only their private mounts; shared workspace
        # membership grants document access, not access to another member's conversation history.
        extra: list = []
        try:
            extra = [m.path for m in active_workspaces(wsr.root, subject)]
        except Exception:  # noqa: BLE001
            logger.warning("private mount resolution for history failed subject=%s — searching anchored roots only", subject)
        try:
            provider_sessions = []
            try:
                if sess._redis is not None:
                    created = sess._redis.hget(sess._meta_key(subject, session), 'created')
                    if created:
                        start = f'{int(float(created) * 1000)}-0'
                        topic = units.output_topic(units.chat_unit_id(subject, session))
                        rows = list(reversed(sess._redis.xrevrange(topic, max='+', min=start, count=2000)))
                        for _, fields in rows:
                            try:
                                event = json.loads(fields.get('event', '{}'))
                            except (ValueError, TypeError):
                                continue
                            if isinstance(event, dict) and event.get('type') == 'done' and isinstance(event.get('sessionId'), str):
                                provider_sessions.append(event['sessionId'])
            except Exception:
                logger.warning('Could not recover provider thread metadata subject=%s session=%s', subject, session)
            turns = wsr.history(subject, session, extra_roots=extra, provider_sessions=provider_sessions)
        except Exception:  # noqa: BLE001 — history is best-effort; a bad path → empty, never an error
            logger.exception("loading session history failed subject=%s session=%s", subject, session)
            turns = []
        return {"turns": turns}

    # ── routines (MVP2) — a scheduled routine compiles to a schedule.v1 cron job whose body is a
    #    unit.v1 dispatch POSTed back to /invocations when due (the runtime owns the durable cron) ──
    @app.post("/api/routines", status_code=201)
    def create_routine(body: RoutineCreate, request: Request):
        if scheduler is None or not invocations_url:
            raise HTTPException(status_code=501, detail="scheduler not wired")
        try:
            routine = routines_mod.make_routine(
                subject=subject_of(request), name=body.name, cron=body.cron, prompt=body.prompt, timezone=body.timezone,
            )
            if body.workspace_file:
                saved = workspace_routines_mod.create_workspace_routine(
                    routine, scheduler=scheduler, invocations_url=invocations_url, workspaces_dir=wsr.root,
                )
                return {**saved, "ran_now": False}
            job_spec = routines_mod.compile_to_job(routine, invocations_url=invocations_url)
        except FileExistsError as e:
            raise HTTPException(status_code=409, detail=str(e))
        except (ValueError, ValidationError) as e:  # bad cron form / non-conformant routine — fail loud
            raise HTTPException(status_code=400, detail=str(getattr(e, "message", e)))
        job = scheduler.schedule(job_spec)
        ran_now = False
        if body.run_now:
            # Fire one immediate run via the dispatcher (no HTTP hop) so the author sees a result now.
            try:
                dispatcher.dispatch(job_spec["request"]["body"])
                ran_now = True
            except Exception:  # noqa: BLE001 — the routine is still scheduled even if the demo run fails
                ran_now = False
        return {"routine": routine, "job_id": job.get("job_id"), "ran_now": ran_now}

    @app.get("/api/routines")
    def list_routines(request: Request):
        if scheduler is None:
            return {"routines": []}
        cards = workspace_routines_mod.routine_cards_for_subject(
            subject_of(request),
            jobs=scheduler.list_jobs(limit=1000),
            workspaces_dir=wsr.root,
        )
        return {"routines": cards}

    @app.patch("/api/routines/{name}/enabled")
    def set_routine_enabled(name: str, body: RoutineEnabledPatch, request: Request):
        if scheduler is None or not invocations_url:
            raise HTTPException(status_code=501, detail="scheduler not wired")
        subject = subject_of(request)
        try:
            result = workspace_routines_mod.mutate_routine_file(subject, name,
                scheduler=scheduler, invocations_url=invocations_url, workspaces_dir=wsr.root,
                changes={'enabled': body.enabled}, expected_sha256=body.expected_sha256)
        except FileExistsError as e:
            raise HTTPException(409, str(e))
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="unknown routine")
        except (ValueError, OSError) as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {
            "ok": True,
            "name": name,
            "enabled": body.enabled,
            "reconcile": result.__dict__,
        }

    @app.patch('/api/routines/{routine_id}')
    def edit_routine(routine_id: str, body: RoutineEdit, request: Request):
        if scheduler is None or not invocations_url:
            raise HTTPException(501, 'scheduler not wired')
        try:
            result = workspace_routines_mod.mutate_routine_file(subject_of(request), routine_id,
                scheduler=scheduler, invocations_url=invocations_url, workspaces_dir=wsr.root,
                expected_sha256=body.expected_sha256,
                changes=body.model_dump(exclude={'expected_sha256'}))
        except FileExistsError as exc:
            raise HTTPException(409, str(exc))
        except FileNotFoundError:
            raise HTTPException(404, 'unknown routine')
        except (ValueError, OSError) as exc:
            raise HTTPException(400, str(exc))
        return {'ok': True, 'reconcile': result.__dict__}

    @app.delete("/api/routines/{routine_id}")
    def delete_routine(routine_id: str, request: Request, expected_sha256: Optional[str] = None):
        if scheduler is None:
            raise HTTPException(status_code=501, detail="scheduler not wired")
        subject = subject_of(request)
        try:
            workspace_routines_mod.mutate_routine_file(subject, routine_id, delete=True,
                expected_sha256=expected_sha256, scheduler=scheduler,
                invocations_url=invocations_url, workspaces_dir=wsr.root)
            return {'ok': True, 'routine_id': routine_id}
        except FileExistsError as exc:
            raise HTTPException(409, str(exc))
        except FileNotFoundError:
            pass  # Legacy API-authored jobs have no source file.
        except (ValueError, OSError) as exc:
            raise HTTPException(400, str(exc))
        found = False
        for job in scheduler.list_jobs(limit=1000):
            meta = job.get("metadata") or {}
            if meta.get("routine_id") == routine_id and meta.get("owner") == subject:
                scheduler.cancel_job(job["job_id"])
                found = True
        if found:
            return {"ok": True, "routine_id": routine_id}
        raise HTTPException(status_code=404, detail="unknown routine")

    # ── events (MVP3) — the GENERIC event-source ingress: any event.v1 Event → a unit.v1 dispatch →
    #    the one Dispatcher. agent-api knows no tool/domain; the unit reaches email/calendar via its
    #    toolbelt. Email-triage, post-meeting, news all POST here (one front door, P6) ──
    @app.post("/api/events", status_code=202, include_in_schema=False)
    @app.post("/events", status_code=202)
    def events(request: Request, event: dict = Body(...)):
        authenticated_subject = subject_of(request)
        if event.get("subject") != authenticated_subject:
            raise HTTPException(status_code=403, detail="event subject does not match authenticated subject")
        try:
            invocation = event_to_invocation(event)
        except ValidationError as e:
            raise HTTPException(status_code=400, detail=f"invalid event.v1: {e.message}")
        except ValueError as e:  # no plan carried — fail loud (P18)
            raise HTTPException(status_code=422, detail=str(e))
        workload_id = dispatcher.dispatch(invocation)
        return {"workload_id": workload_id, "trigger": invocation["trigger"]}

    def _read_target(request: Request, slug: Optional[str]) -> Path:
        """Resolve which workspace dir a READ (tree/file) targets, returning its ABSOLUTE PATH. Default (no
        slug) = the caller's primary baseline. A `slug` addresses ANOTHER mount in the caller's active set —
        their own non-primary private workspaces (which live under .attached, NOT <root>/<slug>) OR a SHARED
        workspace they're a member of. Authorization is by construction: the set is built for THIS subject
        (own actives + shared_active_mounts over their memberships), so a slug not in it → 403. This is what
        lets the KNOWLEDGE panel render one section per active mount without leaking arbitrary workspaces."""
        subject = subject_of(request)
        target = (slug or "").strip()
        # _system — the caller's OWN private-system workspace (RW, surfaced hidden-by-default in the files
        # panel). It's a per-subject dispatch mount, not in the active set, so authorize it directly here:
        # it can only ever resolve to THIS subject's own .system store — never another user's.
        if target == system_mounts.SYSTEM_SLUG:
            return system_mounts.system_store_path(wsr.root, subject)
        if target == system_mounts.GLOBAL_SLUG:
            gmount = system_mounts.global_mount(settings, str(wsr.root)) if settings is not None else None
            if gmount is None:
                raise HTTPException(status_code=404, detail="global workspace not configured")
            return Path(gmount.get("source") or gmount["path"])
        mounts = active_workspaces(wsr.root, subject)  # own actives (real .attached paths); may raise ValueError
        try:
            mounts = mounts + shared_active_mounts(wsr.root, subject, mindex.list(subject))
        except Exception:  # noqa: BLE001 — a shared-mount hiccup must not break a plain own-workspace read
            pass
        if not target or target == subject:
            primary = next((m for m in mounts if m.primary), None)
            return Path(primary.path) if primary else (wsr.root / subject)
        for m in mounts:
            if m.slug == target:
                return Path(m.path)
        raise HTTPException(status_code=403, detail="not authorized for this workspace")

    def _manage_dir(subject: str, slug: Optional[str]) -> Path:
        """Resolve a workspace dir for a MANAGEMENT op (git sync, purpose) — unlike ``_read_target`` this
        also reaches the caller's PARKED slots (a workspace need not be mounted to manage it). Own slots
        first (active or parked); a slug that isn't one of them but IS a shared workspace the caller belongs
        to resolves to the shared dir. Neither path can ever reach another user's private workspace."""
        try:
            return workspace_dir_for(wsr.root, subject, slug)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid subject")
        except KeyError:
            pass
        target = (slug or "").strip()
        if target and membership_mod.is_member(wsr.root, target, subject) is not None:
            return membership_mod._ws_dir(wsr.root, target)
        raise HTTPException(status_code=404, detail="workspace not found")

    @app.get("/api/workspace/tree")
    def ws_tree(request: Request, hidden: bool = False, slug: Optional[str] = None):
        try:
            return {"files": wsr.tree_at(_read_target(request, slug), hidden=hidden)}
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid subject")

    from control_plane.meeting_knowledge import register as register_meeting_knowledge
    from control_plane import meeting_voice_completion as _voice_completion
    register_meeting_knowledge(app, subject_of, _read_target, wsr, settings.meeting_api_url if settings else '',
                               lambda request, text: _transcript_completion(request, text=text, task='knowledge'),
                               list_workspaces=lambda request: ws_active(request)['active'],
                               prewarm_voice=(lambda: _voice_completion.prewarm_async(redis_url)) if redis_url else None)

    def _private_write_target(request, slug):
        subject = subject_of(request)
        base = _read_target(request, slug)
        own = active_workspaces(wsr.root, subject)
        if base == wsr.workspace_dir(subject) or any(Path(m.path) == base and m.write for m in own):
            return base
        raise HTTPException(403, 'Only private writable workspaces can be edited here')

    def _document_write_target(request, slug):
        subject = subject_of(request)
        target = (slug or "").strip()
        if target in (system_mounts.GLOBAL_SLUG, system_mounts.SYSTEM_SLUG):
            raise HTTPException(403, 'Platform and system workspaces cannot be edited here')
        base = _read_target(request, slug)
        own = active_workspaces(wsr.root, subject)
        if base == wsr.workspace_dir(subject) or any(Path(m.path) == base and m.write for m in own):
            return base
        if target and membership_mod.is_member(wsr.root, target, subject) in ("owner", "contributor"):
            return base
        raise HTTPException(403, 'Only writable personal or owner/contributor shared workspaces can be edited here')

    from control_plane.workspace_documents import register as register_workspace_documents
    register_workspace_documents(app, subject_of, _read_target, _document_write_target, wsr)

    @app.post("/api/workspace/tasks/sync-meetings")
    def sync_workspace_meeting_tasks(
        request: Request,
        body: Optional[SyncMeetingTasksRequest] = Body(default=None),
    ):
        """Idempotently backfill meeting AI action items into kg/entities/task/*.md for the target workspace."""
        from control_plane.meeting_knowledge import meeting_get
        from control_plane.meeting_task_sync import MAX_SYNC_ITEMS_PER_MEETING, sync_meeting_action_items_at
        from shared.adapters import WorkspaceBusyError, workspace_write_lock

        subject = subject_of(request)
        raw_slug = body.slug if body is not None else None
        slug = raw_slug.strip() if isinstance(raw_slug, str) and raw_slug.strip() else None
        target_base = _document_write_target(request, slug)

        meeting_api_base = settings.meeting_api_url if settings else ""
        if not meeting_api_base:
            return {"synced": 0, "meetings_checked": 0, "created_paths": []}
        try:
            listing = meeting_get(
                meeting_api_base,
                subject,
                0,
                "/meetings?status=completed&limit=30",
                workspace_ids=(slug,) if slug else (),
            )
        except HTTPException:
            return {"synced": 0, "meetings_checked": 0, "created_paths": []}
        rows = listing.get("meetings") if isinstance(listing, dict) else listing
        if not isinstance(rows, list):
            return {"synced": 0, "meetings_checked": 0, "created_paths": []}

        created_paths: list[str] = []
        meetings_checked = 0
        try:
            target_base.mkdir(parents=True, exist_ok=True)
            with workspace_write_lock(target_base):
                for row in rows:
                    if meetings_checked >= 25 or not isinstance(row, dict):
                        continue
                    raw_id = row.get("id")
                    if not str(raw_id or "").isdecimal() or int(raw_id) <= 0:
                        continue
                    mid = int(raw_id)
                    status = str(row.get("status") or "").strip().lower()
                    if status not in ("completed", "stopped"):
                        continue
                    data_obj = row.get("data") or {}
                    if not isinstance(data_obj, dict) or data_obj.get("artifact_deletion"):
                        continue
                    row_ws = str(data_obj.get("workspace_id") or "").strip() or None
                    if slug:
                        if row_ws != slug:
                            continue
                    else:
                        if row_ws is not None or row.get("shared") is True:
                            continue
                        row_uid = row.get("user_id")
                        if row_uid is not None and str(row_uid) != subject:
                            continue
                    meta = data_obj.get("metadata")
                    raw_actions = meta.get("tina_action_items") if isinstance(meta, dict) else None
                    if not isinstance(raw_actions, list) or not raw_actions:
                        continue
                    meetings_checked += 1
                    raw_title = str(data_obj.get("title") or "").strip()
                    native_id = str(row.get("native_meeting_id") or "").strip()
                    platform_raw = str(row.get("platform") or "").strip()
                    platform_label = _platform_display_label(platform_raw)
                    meeting_title = (
                        raw_title
                        or (f"{platform_label} · {native_id}" if native_id and platform_label else native_id)
                        or f"Meeting {mid}"
                    )
                    res = sync_meeting_action_items_at(
                        target_base,
                        meeting_id=mid,
                        meeting_title=meeting_title,
                        action_items=raw_actions[:MAX_SYNC_ITEMS_PER_MEETING],
                        acquire_lock=False,
                    )
                    created_paths.extend(res.get("created") or [])
        except WorkspaceBusyError as exc:
            raise HTTPException(409, "Workspace is busy. Retry shortly.") from exc

        return {
            "synced": len(created_paths),
            "meetings_checked": meetings_checked,
            "created_paths": created_paths,
        }

    @app.post("/api/workspace/meetings/{meeting_id}/sync-tasks")
    def sync_selected_meeting_tasks(
        request: Request,
        meeting_id: int,
        body: SyncSelectedMeetingTasksRequest = Body(...),
    ):
        """Selectively materialize checked action items from one meeting into kg/entities/task/*.md."""
        from control_plane.meeting_knowledge import meeting_get
        from control_plane.meeting_task_sync import (
            MAX_SYNC_ITEMS_PER_MEETING,
            resolve_meeting_task_workspace,
            sync_meeting_action_items_at,
        )
        from shared.adapters import WorkspaceBusyError, workspace_write_lock

        if meeting_id <= 0:
            raise HTTPException(400, "meeting_id must be a positive integer.")
        selected_ids: set[str] = set()
        for raw_id in body.action_item_ids:
            if not isinstance(raw_id, str):
                raise HTTPException(400, "action_item_ids must be strings.")
            clean_id = raw_id.strip()
            if not clean_id or len(clean_id) > 160:
                raise HTTPException(400, "Each action_item_id must be 1..160 characters.")
            selected_ids.add(clean_id)
        if not selected_ids or len(selected_ids) > MAX_SYNC_ITEMS_PER_MEETING:
            raise HTTPException(400, f"Provide 1..{MAX_SYNC_ITEMS_PER_MEETING} action_item_ids.")

        subject = subject_of(request)
        raw_slug = (body.slug or "").strip()
        explicit_personal = raw_slug.lower() == "personal"
        req_slug = None if (not raw_slug or explicit_personal) else raw_slug

        meeting_api_base = settings.meeting_api_url if settings else ""
        if not meeting_api_base:
            raise HTTPException(503, "Meeting service is not configured.")
        try:
            raw_memberships = mindex.list(subject)
        except Exception:  # noqa: BLE001 — degrade gracefully to personal-only meetings
            logger.warning("membership-index lookup failed for sync-tasks subject=%s", subject)
            raw_memberships = ()
        member_ws = tuple(
            dict.fromkeys(
                wid.strip()
                for m in raw_memberships
                for wid in (m.get("workspace_id") if isinstance(m, dict) else getattr(m, "workspace_id", None),)
                if isinstance(wid, str)
                and wid.strip()
                and "," not in wid
                and "\r" not in wid
                and "\n" not in wid
            )
        )
        row = meeting_get(
            meeting_api_base,
            subject,
            meeting_id,
            f"/meetings/{meeting_id}",
            workspace_ids=member_ws,
        )
        if not isinstance(row, dict):
            raise HTTPException(404, "Meeting not found.")
        data_obj = row.get("data") if isinstance(row.get("data"), dict) else {}
        if data_obj.get("artifact_deletion"):
            raise HTTPException(404, "Meeting not found.")

        row_ws = str(data_obj.get("workspace_id") or "").strip() or None
        is_shared = bool(row.get("shared"))
        if row_ws:
            # Resolve authoritatively against shared workspace dir + membership to prevent
            # a private attached workspace with a matching slug from shadowing a shared workspace,
            # and never disclose row_ws before verifying write permission.
            target_base, effective_slug = resolve_meeting_task_workspace(
                wsr, subject, row_ws, s3_store=s3_store,
            )
            if target_base is None or not effective_slug:
                raise HTTPException(403, "Not authorized to sync tasks from this meeting.")
            if explicit_personal or (req_slug is not None and req_slug != effective_slug):
                raise HTTPException(403, "Meeting belongs to a different workspace.")
        elif is_shared:
            raise HTTPException(403, "Shared transcript-link meetings without a workspace cannot be synced.")
        else:
            row_uid = row.get("user_id")
            if row.get("shared") is not False or row_uid is None or str(row_uid).strip() != subject.strip():
                raise HTTPException(403, "Not authorized to sync tasks from this meeting.")
            if req_slug is not None:
                target_base = _private_write_target(request, req_slug)
                effective_slug = req_slug
            else:
                target_base = _private_write_target(request, None)
                effective_slug = None

        meta = data_obj.get("metadata") if isinstance(data_obj.get("metadata"), dict) else {}
        raw_actions = meta.get("tina_action_items") if isinstance(meta.get("tina_action_items"), list) else []
        if not raw_actions:
            return {
                "meeting_id": meeting_id,
                "workspace": effective_slug or "personal",
                "synced": 0,
                "created_paths": [],
                "created_ids": [],
                "skipped": len(selected_ids),
            }

        raw_title = str(data_obj.get("title") or "").strip()
        native_id = str(row.get("native_meeting_id") or "").strip()
        platform_raw = str(row.get("platform") or "").strip()
        platform_label = _platform_display_label(platform_raw)
        meeting_title = (
            raw_title
            or (f"{platform_label} · {native_id}" if native_id and platform_label else native_id)
            or f"Meeting {meeting_id}"
        )
        try:
            target_base.mkdir(parents=True, exist_ok=True)
            if s3_store is not None and not row_ws and effective_slug is None and not (target_base / ".git").exists():
                try:
                    seed_dir = resolve_seed_dir(
                        settings.default_template if settings is not None else None,
                        seeds_root=settings.workspace_seeds_dir if settings is not None else None,
                    )
                    if not validate_seed(seed_dir):
                        seed_workspace(target_base, seed_dir)
                except Exception:  # noqa: BLE001
                    logger.warning("Could not seed workspace before sync-tasks subject=%s", subject)
            with workspace_write_lock(target_base):
                res = sync_meeting_action_items_at(
                    target_base,
                    meeting_id=meeting_id,
                    meeting_title=meeting_title,
                    action_items=raw_actions[:30],
                    acquire_lock=False,
                    only_action_ids=selected_ids,
                )
                created = list(res.get("created") or [])
                if created and (target_base / ".git").exists():
                    from llm.ports import commit_workspace_paths
                    try:
                        commit_workspace_paths(
                            target_base,
                            created,
                            message=f"Sync {len(created)} task(s) from meeting {meeting_id}",
                            author=(request.headers.get("x-user-email") or subject, f"{subject}@tina.local"),
                        )
                    except Exception:  # noqa: BLE001
                        logger.warning("Local git commit failed after sync-tasks meeting=%s", meeting_id)
        except WorkspaceBusyError as exc:
            raise HTTPException(409, "Workspace is busy. Retry shortly.") from exc

        return {
            "meeting_id": meeting_id,
            "workspace": effective_slug or "personal",
            "synced": len(created),
            "created_paths": created,
            "created_ids": list(res.get("created_ids") or []),
            "skipped": int(res.get("skipped") or 0),
        }

    from control_plane.discussion_review import register as register_discussion_review
    register_discussion_review(app, subject_of, _private_write_target, wsr, settings.meeting_api_url if settings else '',
                               lambda request, text: _transcript_completion(request, text=text, task='discussion'))

    @app.post("/api/workspace/upload")
    async def ws_upload(request: Request, files: list[UploadFile] = File(...), slug: Optional[str] = None):
        if not files:
            raise HTTPException(status_code=400, detail="no files uploaded")
        subject = subject_of(request)
        workspace_root = Path(wsr.root).resolve()
        if slug and slug.strip():
            worker_path = _document_write_target(request, slug).resolve()
            if worker_path == workspace_root or workspace_root not in worker_path.parents:
                raise HTTPException(status_code=400, detail="invalid target workspace")
        else:
            try:
                memberships = mindex.list(subject)
            except Exception:  # noqa: BLE001 — match dispatch's private-only fallback
                logger.warning("membership-index lookup failed for upload subject=%s — selecting private mounts only",
                               subject)
                memberships = None
            mounts = build_mount_set(dispatcher.settings, subject, memberships)
            try:
                worker_path = Path(worker_cwd(wsr.root, subject, mounts)).resolve()
            except (OSError, RuntimeError, ValueError):
                raise HTTPException(status_code=409, detail="no mounted workspace available")
            if worker_path == workspace_root or workspace_root not in worker_path.parents:
                raise HTTPException(status_code=400, detail="invalid mounted workspace")
            selected = next(
                (mount for mount in mounts if Path(mount["path"]).resolve() == worker_path),
                None,
            )
            if selected is None:
                raise HTTPException(status_code=409, detail="worker workspace is not mounted")
            if selected.get("write") is not True:
                raise HTTPException(status_code=403, detail="selected workspace is read-only")
        uploads = worker_path / "uploads"
        try:
            uploads.mkdir(parents=True, exist_ok=True)
            uploads = uploads.resolve()
        except PermissionError:
            raise HTTPException(status_code=403, detail="selected workspace is not writable")
        if uploads.parent != worker_path:
            raise HTTPException(status_code=400, detail="invalid upload directory")
        staged: list[tuple[Path, Path, str, str]] = []
        total_bytes = 0
        try:
            if len(files) > MAX_UPLOAD_FILES:
                raise HTTPException(status_code=413, detail=f"at most {MAX_UPLOAD_FILES} files per upload")
            for file in files:
                hasher = hashlib.sha256()
                file_bytes = 0
                tmp_path: Optional[Path] = None
                try:
                    with tempfile.NamedTemporaryFile(dir=uploads, prefix=".upload-", suffix=".tmp", delete=False) as out:
                        tmp_path = Path(out.name)
                        while True:
                            chunk = await file.read(_UPLOAD_CHUNK_BYTES)
                            if not chunk:
                                break
                            file_bytes += len(chunk)
                            total_bytes += len(chunk)
                            if file_bytes > MAX_UPLOAD_BYTES:
                                raise HTTPException(
                                    status_code=413, detail=f"{file.filename or 'upload'} exceeds 25MB",
                                )
                            if total_bytes > MAX_UPLOAD_TOTAL_BYTES:
                                raise HTTPException(
                                    status_code=413, detail="total upload size exceeds 50MB",
                                )
                            hasher.update(chunk)
                            out.write(chunk)
                except Exception:
                    if tmp_path is not None:
                        tmp_path.unlink(missing_ok=True)
                    raise
                safe_name = _upload_filename(file.filename)
                stored_name = f"{hasher.hexdigest()[:16]}-{safe_name}"
                target = uploads / stored_name
                if target.is_symlink():
                    tmp_path.unlink(missing_ok=True)
                    raise HTTPException(status_code=400, detail="invalid upload filename")
                target = target.resolve()
                if target.parent != uploads:
                    tmp_path.unlink(missing_ok=True)
                    raise HTTPException(status_code=400, detail="invalid filename")
                staged.append((tmp_path, target, stored_name, f"uploads/{stored_name}"))
            uploaded: list[dict[str, str]] = []
            for tmp_path, target, stored_name, path in staged:
                os.replace(tmp_path, target)
                uploaded.append({"name": stored_name, "path": path})
            return {"files": uploaded}
        except Exception:
            for tmp_path, _target, _name, _path in staged:
                tmp_path.unlink(missing_ok=True)
            raise
        finally:
            for file in files:
                try:
                    await file.close()
                except Exception:  # noqa: BLE001
                    pass

    @app.get("/api/workspace/file")
    def ws_file(request: Request, path: str, slug: Optional[str] = None):
        try:
            content = wsr.read_at(_read_target(request, slug), path)
        except WorkspaceFileTooLargeError:
            raise HTTPException(status_code=413, detail="file exceeds 500KB text preview limit")
        except WorkspaceBinaryFileError:
            raise HTTPException(status_code=415, detail="file is not valid UTF-8 text")
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid path")
        if content is None:
            raise HTTPException(status_code=404, detail="not found")
        return {"path": path, "content": content}

    @app.get("/api/workspace/git")
    def ws_git(request: Request, slug: Optional[str] = None):
        """Author-attributed source-control state (branch · working changes · recent commits) of a
        workspace. No ``slug`` → the caller's own primary. A ``slug`` addresses a SHARED workspace the
        caller is a member of (same authorized resolution as tree/file reads) — its commits carry
        ``author`` + ``kind`` so the terminal can show OTHER members' agent pushes as they land."""
        try:
            target = _read_target(request, slug)  # authorizes: a slug outside the caller's mount set → 403
            return wsr.git_state_at(target, viewer=subject_of(request))
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid subject")

    @app.get("/api/workspace/git/show")
    def ws_git_show(request: Request, sha: str, slug: Optional[str] = None, path: Optional[str] = None):
        """Unified diff of ONE commit (optionally one file) — same authorized resolution as ws_git — so
        the terminal can highlight exactly what a commit changed."""
        try:
            target = _read_target(request, slug)  # authorizes: a slug outside the caller's mount set → 403
            return wsr.git_diff_at(target, sha, path)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid subject")

    # ── workspace lifecycle (SCAFFOLD / TODO(phase-6)) — init from a validated template, swap which
    # validated workspace/template the next dispatch mounts. The seams exist downstream (seeding.seed_workspace
    # for init; TINA_WORKSPACE_REPO/REF in dispatch/spawn for swap, bridge resolves per-meeting) — Phase 6
    # surfaces them here and wires the slim-client init_workspace()/use_workspace().
    @app.post("/api/workspace/init", status_code=201)
    def ws_init(request: Request):
        """EAGERLY provision this subject's workspace tiers — the "on account creation" seam (so the
        Personal baseline + the private `_system` tier exist BEFORE the first dispatch, instead of being
        lazily seeded on first turn). Materializes the baseline from the VALIDATED workspace-seed template
        (shared.seeding.seed_workspace) and ensures `_system` (system_mounts.ensure_system_workspace).
        Idempotent — existing tiers (`.git` present) are returned untouched, so it's safe to call on every
        login. The same seams the worker uses lazily on first dispatch, surfaced as a control."""
        subject = subject_of(request)
        ws = wsr.workspace_dir(subject)
        # Select the seed out of the registry root (default template for now; per-request template
        # selection lands with the second seed). TINA_WORKSPACE_SEED_DIR still overrides.
        seed_dir = resolve_seed_dir(
            settings.default_template if settings is not None else None,
            seeds_root=settings.workspace_seeds_dir if settings is not None else None,
        )
        problems = validate_seed(seed_dir)
        if problems:
            raise HTTPException(status_code=500, detail="invalid workspace seed: " + "; ".join(problems))
        existed = (ws / ".git").exists()
        seed_workspace(ws, seed_dir)
        # The PRIVATE SYSTEM tier (`_system`) — always-mounted, holds the light identity reference. Ensure
        # it up front too so identity + chats/settings have a home from the very first turn. Idempotent.
        system_existed = (system_mounts.system_store_path(wsr.root, subject) / ".git").exists()
        system_mounts.ensure_system_workspace(str(wsr.root), subject)
        return {"workspace": str(ws), "seeded": not existed, "already_initialized": existed,
                "system_seeded": not system_existed}

    @app.get("/api/workspace/attached")
    def ws_attached(request: Request):
        """The subject's attachment view: the active slug + the parked workspaces available to swap back
        to, plus ``published_url`` — where the ACTIVE workspace was published (the ``tina-publish``
        remote's token-free URL), or null when it never was. The client renders a published workspace
        with a link to its GitHub home instead of the publish action."""
        subject = subject_of(request)
        try:
            state = attached_workspaces(wsr.root, subject)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid subject")
        state["published_url"] = published_remote_url(wsr.workspace_dir(subject))
        return state

    @app.post("/api/workspace/swap")
    def ws_swap(request: Request, body: WorkspaceSwapBody = Body(default=WorkspaceSwapBody())):
        """Attach a CUSTOM external git repo as this subject's active workspace (swap). The currently
        active workspace is PARKED (kept, never destroyed) so it can be swapped back to; the requested
        repo is restored from a prior park or cloned fresh. Omit ``repo`` to swap back to the seed.

        Mounting is by-folder (``<root>/<subject>`` is what the next dispatch mounts), so the swapped
        tree takes effect on the subject's next turn — no dispatch change needed."""
        subject = subject_of(request)
        # The repository is a caller-supplied instruction to THIS SERVER to go and fetch something, so
        # the transport and the host are settled before anything reaches git (see control_plane/repo_ref).
        try:
            assert_fetchable(body.repo)
        except RepoRefError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        _tok = (body.token or "").strip() or git_creds.read_github_token(wsr.root, subject)
        try:
            result = swap_workspace(wsr.root, subject, body.repo, body.ref or "main",
                                    slug=body.slug or None, fresh=body.fresh, token=_tok or None)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid subject")
        except KeyError:
            raise HTTPException(status_code=404, detail="unknown workspace")
        except CloneError as exc:
            # message is already token-redacted (P15); private repo without/with a bad token lands here.
            raise HTTPException(status_code=502, detail=f"git clone failed: {exc}")
        return {
            "subject": result.subject,
            "active": result.active_slug,
            "repo": result.repo,
            "ref": result.ref,
            "swapped": result.swapped,
            "cloned": result.cloned,
            "parked": result.parked_slug,
            "nested": result.nested,
        }

    # ── the additive mount set (WP-A2.1): ACTIVE-SET membership over swap's park/restore machinery ──────
    @app.get("/api/workspace/active")
    def ws_active(request: Request):
        """The subject's ordered ACTIVE SET — the workspaces the next dispatch mounts (the private baseline
        first, then any activated extras). Each: ``slug, repo, ref, role, path, write, primary``."""
        subject = subject_of(request)
        try:
            mounts = active_workspaces(wsr.root, subject)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid subject")
        # Lane A: append the SHARED workspaces the subject is a member of. The index (users.data.memberships[])
        # only ENUMERATES candidates; shared_active_mounts re-checks the role authoritatively per workspace.
        # A failing index costs the "shared" section of the set, never the subject's own private mounts.
        try:
            mounts = mounts + shared_active_mounts(wsr.root, subject, mindex.list(subject))
        except Exception:  # noqa: BLE001 — a shared-mount resolution hiccup must not break the active-set read
            logger.warning("shared-mount resolution failed for subject=%s — returning private mounts only", subject)
        return {
            "subject": subject,
            "active": [
                {"slug": m.slug, "repo": m.repo, "ref": m.ref, "role": m.role,
                 "path": m.path, "write": m.write, "primary": m.primary, "name": m.name}
                for m in mounts
            ],
        }

    @app.post("/api/workspace/activate")
    def ws_activate(request: Request, body: WorkspaceActivateBody = Body(default=WorkspaceActivateBody())):
        """ADD a workspace to the active set WITHOUT parking the others (the additive counterpart of swap).
        Clones/restores the target if needed. Idempotent — an already-active workspace is a no-op."""
        subject = subject_of(request)
        try:
            assert_fetchable(body.repo)     # same gate as swap — see control_plane/repo_ref
        except RepoRefError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        _tok = (body.token or "").strip() or git_creds.read_github_token(wsr.root, subject)
        try:
            result = activate_workspace(wsr.root, subject, body.repo, body.ref or "main",
                                        slug=body.slug or None, token=_tok or None)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid subject")
        except KeyError:
            raise HTTPException(status_code=404, detail="unknown workspace")
        except CloneError as exc:
            raise HTTPException(status_code=502, detail=f"git clone failed: {exc}")
        return {"subject": result.subject, "slug": result.slug, "changed": result.changed,
                "cloned": result.cloned, "nested": result.nested}

    @app.post("/api/workspace/new", status_code=201)
    def ws_new(request: Request, body: WorkspaceNewBody = Body(default=WorkspaceNewBody())):
        """CREATE a brand-new BLANK workspace (seeded from the template) at a fresh unique slug and ADD it
        to the active set (additive — the "new workspace" action). Nothing is parked/rebuilt/backed up: the
        private baseline and every other active workspace stay exactly as they were."""
        subject = subject_of(request)
        try:
            result = create_workspace(wsr.root, subject, name=body.name or None)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid subject")
        return {"subject": result.subject, "slug": result.slug, "changed": result.changed,
                "added": True}

    @app.post("/api/workspace/deactivate")
    def ws_deactivate(request: Request, body: WorkspaceDeactivateBody = Body(...)):
        """REMOVE a workspace from the active set (park it — never destroyed). The private baseline can be
        switched off too (sets ``baseline_hidden``; its home tree is untouched, re-activate to switch it back
        on). Idempotent — an already-off / not-active slug is a no-op."""
        subject = subject_of(request)
        try:
            result = deactivate_workspace(wsr.root, subject, body.slug)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid subject")
        return {"subject": result.subject, "slug": result.slug, "changed": result.changed}

    @app.post("/api/workspace/publish")
    def ws_publish(request: Request, body: WorkspacePublishBody = Body(...)):
        """Publish this subject's tina-born workspace to GitHub — the counterpart of swap/attach.
        Creates the repo under the caller's account (or ``org``) with their per-call PAT, then pushes
        the active workspace's current branch (FULL history) over the token-scrubbed dedicated remote.
        ``remote_url`` skips creation (pre-created/empty repo). Re-publish = plain push (fast-forward
        or a clear error on divergence — never a force push). The token is used server-side for this
        call only and never stored; every error is token-redacted (P15)."""
        subject = subject_of(request)
        token = (body.token or "").strip() or git_creds.read_github_token(wsr.root, subject)
        if not token:
            raise HTTPException(status_code=400, detail="a GitHub token is required — pass one or save a reusable token")
        try:
            result = publish_workspace(
                wsr.root, subject,
                token=token, repo_name=body.repo_name, private=body.private,
                org=body.org or None, remote_url=body.remote_url or None,
                # slug → any workspace the caller can manage (own parked slot or shared membership,
                # resolved + permission-checked by _manage_dir); omitted keeps the legacy seed target.
                ws_dir=_manage_dir(subject, body.slug) if body.slug else None,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc) or "invalid subject")
        except RepoExistsError as exc:
            raise HTTPException(status_code=409, detail=str(exc))   # already token-redacted (P15)
        except PublishError as exc:
            raise HTTPException(status_code=502, detail=str(exc))   # already token-redacted (P15)
        return {
            "repo_url": result.repo_url,
            "pushed_ref": result.pushed_ref,
            "head_sha": result.head_sha,
            "created": result.created,
        }

    @app.post("/api/workspace/rename")
    def ws_rename(request: Request, body: WorkspaceRenameBody = Body(...)):
        """Rename a workspace slot — a DISPLAY label only. The slug and the parked tree are unchanged, so
        swap-back and repo re-attach keep matching. Pass an empty ``name`` to clear the label."""
        subject = subject_of(request)
        try:
            return rename_workspace(wsr.root, subject, body.slug, body.name)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid subject")
        except KeyError:
            raise HTTPException(status_code=404, detail="unknown workspace")

    @app.get("/api/workspace/git-token")
    def ws_git_token_get(request: Request):
        """Whether the caller has a SAVED reusable GitHub token, and a masked (last-4) preview of it. The
        clear value is NEVER returned — server-side only (git_credentials)."""
        subject = subject_of(request)
        return {"set": git_creds.read_github_token(wsr.root, subject) is not None,
                "masked": git_creds.masked_github_token(wsr.root, subject)}

    @app.post("/api/workspace/git-token")
    def ws_git_token_set(request: Request, body: GitTokenBody = Body(default=GitTokenBody())):
        """Save (or CLEAR, with an empty token) the caller's reusable GitHub token — stored once, server-
        side, and applied as the fallback credential for every git op across all their repos. Returns the
        masked state, never the clear value."""
        subject = subject_of(request)
        try:
            stored = git_creds.set_github_token(wsr.root, subject, body.token)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        return {"set": stored, "masked": git_creds.masked_github_token(wsr.root, subject)}

    @app.get("/api/workspace/git-remote-status")
    def ws_git_remote_status(request: Request, slug: Optional[str] = None):
        """The GitHub-sync state of a workspace (default = the caller's primary; ``slug`` = one of their
        own or shared workspaces). Read-only + no network: reports the home remote (origin / tina-publish),
        its URL, the branch, and ahead/behind counts vs the last-fetched tracking ref. No token needed."""
        subject = subject_of(request)
        ws = _manage_dir(subject, slug)
        s = remote_status(ws)
        return {
            "has_home": s.has_home, "remote": s.remote, "url": s.url, "branch": s.branch,
            "tracked": s.tracked, "ahead": s.ahead, "behind": s.behind,
        }

    @app.post("/api/workspace/push")
    def ws_push(request: Request, body: WorkspacePushBody = Body(...)):
        """Push a workspace's current branch to its GitHub home (origin for attached clones, tina-publish
        for published tina-born), fast-forward only — NEVER a force push. The token authenticates the push
        and is never stored; a diverged remote fails loud (pull first). Every error is token-redacted (P15)."""
        subject = subject_of(request)
        ws = _manage_dir(subject, body.slug)
        token = (body.token or "").strip() or git_creds.read_github_token(wsr.root, subject)
        if not token:
            raise HTTPException(status_code=400, detail="a GitHub token is required — pass one or save a reusable token")
        try:
            r = push_origin(ws, token=token)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except RemoteSyncError as exc:
            raise HTTPException(status_code=502, detail=str(exc))  # already token-redacted (P15)
        return {"remote": r.remote, "url": r.url, "branch": r.branch, "head_sha": r.head_sha}

    @app.post("/api/workspace/pull")
    def ws_pull(request: Request, body: WorkspacePullBody = Body(default=WorkspacePullBody())):
        """Fetch + FAST-FORWARD a workspace from its GitHub home. A divergence (local commits the remote
        lacks) is refused — no merge/rebase/force — so it is resolved deliberately. The token (optional for
        public repos) is used for the fetch only and never stored (P15)."""
        subject = subject_of(request)
        ws = _manage_dir(subject, body.slug)
        token = (body.token or "").strip() or git_creds.read_github_token(wsr.root, subject)  # None ⇒ public-repo fetch
        try:
            r = pull_origin(ws, token=token)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except RemoteSyncError as exc:
            raise HTTPException(status_code=502, detail=str(exc))  # already token-redacted (P15)
        return {"remote": r.remote, "url": r.url, "branch": r.branch, "head_sha": r.head_sha,
                "updated": r.updated, "behind_before": r.behind_before}

    @app.get("/api/workspace/purpose")
    def ws_purpose_get(request: Request, slug: Optional[str] = None):
        """Read a workspace's PURPOSE one-liner (default = the caller's primary; ``slug`` = one of their
        own or shared workspaces). ``""`` when unset."""
        subject = subject_of(request)
        ws = _manage_dir(subject, slug)
        return {"purpose": read_purpose(ws)}

    @app.post("/api/workspace/purpose")
    def ws_purpose_set(request: Request, body: WorkspacePurposeBody = Body(default=WorkspacePurposeBody())):
        """Set (or clear) a workspace's PURPOSE — stored in the workspace + committed so it travels when
        shared and feeds the mount preamble. Returns the normalized purpose actually stored."""
        subject = subject_of(request)
        ws = _manage_dir(subject, body.slug)
        return {"purpose": write_purpose(ws, body.purpose)}

    @app.get("/api/meeting/stream")
    def meeting_stream(meeting_id: str, session_uid: str, request: Request):
        """SSE feed for a LIVE meeting — merges the transcript Stream (`tc:meeting:{id}`) and the
        copilot's output Stream (`unit:agent-meet-{sid}:out`) into one feed the terminal renders:
        transcript lines + proactive `card`s + the agent working (`message-delta`/`tool-call`).

        RESUMABLE: every event carries an SSE ``id:`` = the per-stream redis cursors. On reconnect the
        browser echoes the last one as ``Last-Event-ID``; we resume EXACTLY from there (redis streams are
        durable + id-addressable) instead of re-seeding only the last N entries. Without this, a transient
        disconnect (the 'Live stream disconnected — reconnecting' path) dropped every segment published in
        the gap beyond the bounded replay window from the LIVE view — the real-time transcript-loss bug
        (the durable store kept them, so they only reappeared post-time)."""
        if not redis_url:
            raise HTTPException(status_code=501, detail="redis not wired")

        # P0 (cross-tenant leak fix — SSE sibling of the by-id REST ownership check): OWNER-SCOPE the live
        # feed BEFORE opening any redis stream. `meeting_id` (row id) + `session_uid` arrive from the
        # caller's query params; row ids are sequential ints, so without this an authenticated user B could
        # `EventSource(...?meeting_id=<A_row>&session_uid=<A_native>)` and stream tenant A's live transcript
        # + copilot cards (an ACTIVE, enumerable cross-tenant read). Mirror the WS `/ws` path: derive the
        # caller identity (`subject_of` → 401 on no gateway-injected X-User-Id) and verify the caller OWNS
        # the requested row (meeting-api `GET /meetings/{id}` owner-scopes in SQL: `Meeting.user_id ==
        # user_id` → 404 for a foreign/absent row). Fail CLOSED (403) BEFORE the stream opens.
        # OWNER-ONLY for now (matches the WS path today); a shared-workspace membership grant would extend
        # `_meeting_owner_lookup` — the clean seam — but is intentionally NOT honored here yet.
        subject = subject_of(request)  # 401 if no (gateway-injected) identity — fail closed
        owned = _meeting_owner_lookup(subject, meeting_id)
        if owned is None:
            # Absent row, or a row owned by a DIFFERENT tenant → refuse (404-equivalent, no stream opened).
            raise HTTPException(status_code=403, detail="not authorized for this meeting")
        # Defense-in-depth on the copilot out-stream: `session_uid` is ALSO caller-supplied and keys
        # `unit:agent-meet-{session_uid}:out`. The terminal passes the ROW id as `session_uid` for live
        # rows (liveMeetings.ts `session_uid = live ? id : undefined`); the meeting's own native id is
        # accepted for the legacy /api/meeting/start shape (native==row==session). Bind it to the OWNED
        # row so B can't pair its own row with A's key to sniff A's copilot cards.
        owned_native = str(owned.get("native_meeting_id") or "")
        if session_uid not in (owned_native, str(meeting_id)):
            raise HTTPException(status_code=403, detail="session_uid does not match this meeting")

        resume_t, resume_o, resume_p = _decode_sse_cursor(request.headers.get("last-event-id"))

        def gen():
            import time as _time

            import redis

            r = redis.from_url(redis_url, decode_responses=True)
            tkey = f"tc:meeting:{meeting_id}"
            okey = f"unit:agent-meet-{session_uid}:out"
            # ADR 0027: the SSE tails the processed-notes stream DIRECTLY (processed-notes.v1) —
            # baseline cleaned notes reach the view seconds after a segment instead of waiting for
            # an LLM beat on the out-stream, and the worker's `view_end` marker (not a quiet-poll
            # guess) tells us processing is complete.
            pkey = f"proc:meeting:{meeting_id}"
            # Resume EXACTLY from the client's last-seen cursors when present (gapless reconnect);
            # otherwise seed then live-tail (fresh connect). A missing proc cursor (old 2-part id)
            # resumes from 0-0 — a full replay the client's upsert-by-id absorbs, never a gap.
            last = {tkey: resume_t or "$", okey: resume_o or "$", pkey: resume_p or "0-0"}
            idle = 0
            ending = False        # transcript hit session_end — drain notes/cards before meeting-end
            ending_at = 0.0       # when the drain started (monotonic) — bounds a markerless worker
            view_end_seen = False  # the worker's completion marker arrived on the proc stream

            def cursor():
                return _encode_sse_cursor(last, tkey, okey, pkey)

            def seg_events(payload):
                for seg in payload.get("segments", []):
                    yield ({"type": "transcript", "speaker": seg.get("speaker"),
                            "text": seg.get("text"), "t": seg.get("start"),
                            "tsMs": seg.get("abs_start_ms"),
                            "completed": seg.get("completed", True),
                            "id": seg.get("segment_id"), **({"speakerKey": seg["speaker_key"]} if seg.get("speaker_key") else {}),
                            **({"speakerStatus": seg["speaker_status"]} if seg.get("speaker_status") else {}),
                            **({"speakerAvatarUrl": seg["speaker_avatar_url"]} if seg.get("speaker_avatar_url") else {}),
                            **({"speakerId": seg["speaker_id"], "speakerRevision": seg.get("speaker_revision")} if seg.get("speaker_id") else {})}, cursor())

            def retract_event(payload):
                """A `retract` marker (the collector withdrew superseded/over-extended pending drafts) →
                a `retract` SSE event so the terminal drops those segment ids from the live view."""
                ids = payload.get("segment_ids") or []
                if ids:
                    yield ({"type": "retract", "segment_ids": ids}, cursor())

            def note_events(entry_fields):
                """One proc-stream entry → the SAME `note` SSE event the out-stream used to carry
                (meetingLive.ts upserts by note.id). The `view_end` marker flips completion instead."""
                nonlocal view_end_seen
                if entry_fields.get('card') or entry_fields.get('error'):
                    try:
                        field = 'card' if entry_fields.get('card') else 'error'
                        value = json.loads(entry_fields[field])
                        yield ({'type': 'card' if field == 'card' else 'model-error', field: value}, cursor())
                    except (ValueError, TypeError):
                        pass
                    return
                if entry_fields.get("type") == "view_end":
                    view_end_seen = True
                    return
                try:
                    note = json.loads(entry_fields.get("note") or "null")
                except (json.JSONDecodeError, ValueError):
                    return
                if isinstance(note, dict) and note.get("id") and (note.get("text") or note.get('withdrawn')):
                    if r.get(f'canonical:meeting:{meeting_id}:on') and not note.get('source') and not note.get('stale'):
                        return
                    yield ({"type": "note", "note": note}, cursor())

            if resume_t is None:   # fresh connect → seed the bounded recent transcript tail
                seed_rows = list(reversed(r.xrevrange(tkey, count=MEETING_STREAM_TRANSCRIPT_REPLAY) or []))
                for entry_id, fields in seed_rows:
                    last[tkey] = entry_id
                    payload = json.loads(fields.get("payload", "{}"))
                    if payload.get("type") == "session_end":
                        ending = True
                        ending_at = _time.monotonic()
                        last.pop(tkey, None)
                        continue
                    if payload.get("type") == "retract":
                        yield from retract_event(payload)
                        continue
                    yield from seg_events(payload)
            if resume_o is None:   # fresh connect → seed the output (cards/agent-activity) replay
                output_seed_rows = list(reversed(r.xrevrange(okey, count=MEETING_STREAM_OUTPUT_REPLAY) or []))
                for entry_id, fields in output_seed_rows:
                    last[okey] = entry_id
                    yield (json.loads(fields.get("event", "{}")), cursor())
            # The proc stream needs no separate seed pass: the 0-0 resume cursor makes the first
            # xread below deliver its ENTIRE history (bounded by the notes' 1:1 segment cardinality),
            # so a mid-meeting connect renders the complete processed view.

            while True:
                # once the transcript ends, keep polling briefly — the copilot's FINAL beat is still
                # running (~10s of LLM); its notes + the view_end marker arrive on the proc stream.
                resp = r.xread(last, count=500, block=1500 if ending else 15000)
                if not resp:
                    if ending:
                        # End when processing is COMPLETE (view_end drained — evidence, P21), when no
                        # copilot ever wrote (empty proc stream — nothing to wait for), or at the
                        # bounded cap (a worker that died markerless must not hold the view open).
                        try:
                            has_proc = bool(r.exists(pkey))
                        except Exception:  # noqa: BLE001 — an unreadable stream must not wedge the close
                            has_proc = False
                        if (view_end_seen or not has_proc
                                or _time.monotonic() - ending_at > MEETING_STREAM_ENDING_CAP_SEC):
                            live.drop(session_uid)  # leaves the terminal's live-meetings feed
                            yield ({"type": "meeting-end"}, cursor())
                            return
                        continue  # the final beat is still writing — keep draining
                    idle += 15000
                    if idle >= 600000:
                        return
                    yield ({"type": "ping"}, cursor())
                    continue
                idle = 0
                for stream, entries in resp:
                    for entry_id, fields in entries:
                        last[stream] = entry_id
                        if stream == tkey:
                            payload = json.loads(fields.get("payload", "{}"))
                            if payload.get("type") == "session_end":
                                ending = True            # don't end yet — drain the final beat first
                                ending_at = _time.monotonic()
                                last.pop(tkey, None)     # session_end is the last transcript entry
                                break
                            if payload.get("type") == "retract":
                                yield from retract_event(payload)
                                continue
                            yield from seg_events(payload)
                        elif stream == pkey:
                            yield from note_events(fields)
                        else:
                            yield (json.loads(fields.get("event", "{}")), cursor())

        return StreamingResponse(
            _sse(gen()), media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )


    # ── workspace membership + invites + roles (Lane M) ───────────────────────────────────────────
    # The access layer for SHARED workspaces. Authoritative store = policy/members.json + policy/
    # invites.json in the workspace's OWN git repo (PLATFORM-WRITE-ONLY, committed via
    # membership_mod.policy_commit); mirror = users.data.memberships[] over the injected index.
    # is_member(workspace_id, subject) -> role|None is the seam Lane A calls for mount/subscribe authz.
    def _pc(ws, message):
        return membership_mod.policy_commit(ws, message)

    def _member_error(exc: MembershipError):
        return HTTPException(status_code=exc.status, detail=str(exc))

    @app.post("/api/workspace/shared/{workspace_id}/active")
    def ws_shared_active(workspace_id: str, request: Request, body: SharedActiveBody = Body(...)):
        """Switch a SHARED workspace ON/OFF in the caller's active set (mount vs hide). Membership is
        unchanged — this is a per-user mount preference so a member can 'switch it off' without leaving."""
        subject = subject_of(request)
        try:
            set_shared_active(wsr.root, subject, workspace_id, body.active)
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid workspace")
        return {"workspace_id": workspace_id, "active": body.active}

    @app.post("/api/workspace/{slug}/archive")
    def ws_archive(slug: str, request: Request, body: ArchiveBody = Body(default=ArchiveBody())):
        """Archive (collapse, keep the data) or un-archive one of the caller's own workspaces."""
        subject = subject_of(request)
        try:
            set_archived(wsr.root, subject, slug, body.archived)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except KeyError:
            raise HTTPException(status_code=404, detail="workspace not found")
        return {"slug": slug, "archived": body.archived}

    @app.delete("/api/workspace/{slug}")
    def ws_delete(slug: str, request: Request):
        """DELETE one of the caller's own workspaces — removes the data irreversibly. Baseline is refused."""
        subject = subject_of(request)
        try:
            delete_workspace(wsr.root, subject, slug)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except KeyError:
            raise HTTPException(status_code=404, detail="workspace not found")
        return {"slug": slug, "deleted": True}

    @app.post("/api/workspace/{workspace_id}/unshare")
    def ws_unshare(workspace_id: str, request: Request):
        """UN-SHARE a workspace (owner only) — move it back into the caller's PRIVATE store and drop every
        member's index entry, so it stops being shared (mirror of share-enable). Returns the new private slug."""
        subject = subject_of(request)
        try:
            membership_mod.require_role(wsr.root, workspace_id, subject, "owner")
            members = membership_mod.read_members(wsr.root, workspace_id)
            new_slug = ensure_workspace_private(wsr.root, subject, workspace_id)
        except MembershipError as exc:
            raise _member_error(exc)
        except KeyError:
            raise HTTPException(status_code=404, detail="workspace not found")
        for m in members:  # best-effort: the shared workspace is gone, so drop the derived index entries
            try:
                mindex.remove(m.get("subject"), workspace_id)
            except Exception:  # noqa: BLE001
                pass
        return {"slug": new_slug}

    @app.post("/api/workspace/{slug}/share-enable")
    def ws_share_enable(slug: str, request: Request):
        """Make one of the caller's OWN workspaces shareable (promote a private workspace to a top-level
        shared one if needed) and ensure the caller is its owner. Returns the shareable workspace_id — the
        caller then mints invites against it. This is what lets ANY workspace be shared AFTER creation, with
        no share-vs-not decision at create time."""
        subject = subject_of(request)
        try:
            workspace_id, promoted = ensure_workspace_shareable(wsr.root, subject, slug)
            if promoted:
                membership_mod.ensure_owner(wsr.root, workspace_id, subject, index=mindex,
                                            email=request.headers.get("x-user-email"), commit_fn=_pc)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except KeyError:
            raise HTTPException(status_code=404, detail="workspace not found")
        except MembershipError as exc:
            raise _member_error(exc)
        return {"workspace_id": workspace_id, "promoted": promoted}

    @app.post("/api/workspace/shared/new", status_code=201)
    def ws_shared_new(request: Request, body: SharedNewBody = Body(default=SharedNewBody())):
        """CREATE a new shared workspace and make the caller its OWNER — the bootstrap for the share flow.
        A fresh top-level workspace (git-inited + seeded) is created at <root>/<workspace_id>; the caller is
        granted owner in BOTH stores (policy/members.json + the index). The caller can then mint invites."""
        subject = subject_of(request)
        try:
            wid = create_shared_workspace_dir(wsr.root, body.name)
            membership_mod.ensure_owner(wsr.root, wid, subject, index=mindex,
                                        email=request.headers.get("x-user-email"), commit_fn=_pc)
        except MembershipError as exc:
            raise _member_error(exc)
        except Exception as exc:  # noqa: BLE001 — surface a clean 500 (dir/seed failure) rather than a stack
            logger.exception("shared-workspace create failed for subject=%s", subject)
            raise HTTPException(status_code=500, detail="could not create shared workspace")
        return {"workspace_id": wid, "role": "owner", "name": body.name}

    @app.post("/api/workspace/invites", status_code=201)
    def ws_invite_create(request: Request, body: InviteCreateBody = Body(...)):
        """Mint a scoped invite token for a shared workspace. Auth: owner OR contributor of the target.
        The workspace must be shareable (reserved/own-private refused). The token is returned ONCE; only
        its hash is persisted in policy/invites.json."""
        subject = subject_of(request)
        try:
            membership_mod.require_role(wsr.root, body.workspace_id, subject, "contributor")
            minted = membership_mod.mint_invite(
                wsr.root, body.workspace_id, role=body.role, created_by=subject,
                expires_in_sec=body.expires_in_sec, max_uses=body.max_uses,
                mode=body.mode, allowed_emails=body.allowed_emails, commit_fn=_pc,
            )
        except MembershipError as exc:
            raise _member_error(exc)
        # The client composes the accept URL; we hand back the token + id + terms once.
        if s3_store is not None:
            try:
                s3_store.record_invite_index(membership_mod.hash_token(minted.token), body.workspace_id)
            except Exception:  # noqa: BLE001
                logger.warning("could not index minted invite on S3", exc_info=True)
        return {
            "id": minted.id, "token": minted.token, "role": minted.role,
            "workspace_id": body.workspace_id, "expires_at": minted.expires_at,
            "max_uses": minted.max_uses, "mode": body.mode,
            "accept_path": "/api/workspace/invites/accept",
        }

    @app.get("/api/workspace/invites/preview")
    def ws_invite_preview(request: Request, token: str):
        """READ-ONLY preview of an invite — the target workspace + terms — WITHOUT granting anything.
        Powers the pre-join CONSENT screen: the invitee sees what the workspace is (its purpose), the role
        they'd get, and who shared it BEFORE they log in / join. Capability-gated by the token (whoever
        holds the link may preview it); no membership is checked or created, no use is consumed. 404 for a
        token that matches nothing (never enumerates workspaces)."""
        info = membership_mod.preview_invite(wsr.root, token)
        if info is None:
            raise HTTPException(status_code=404, detail="invalid invite")
        wsid = info["workspace_id"]
        # Human context for the card: the workspace's purpose + who shared it (their email when we've
        # stored it — see the members roster; else the opaque subject as a last resort).
        purpose = read_purpose(membership_mod._ws_dir(wsr.root, wsid))
        shared_by = info.get("created_by")
        for m in membership_mod.read_members(wsr.root, wsid):
            if m.get("subject") == info.get("created_by") and m.get("email"):
                shared_by = m["email"]
                break
        return {
            "workspace_id": wsid, "name": wsid, "purpose": purpose,
            "role": info["role"], "mode": info["mode"], "expires_at": info["expires_at"],
            "shared_by": shared_by, "valid": info["valid"], "reason": info["reason"],
        }

    @app.post("/api/workspace/invites/accept")
    def ws_invite_accept(request: Request, body: InviteAcceptBody = Body(...)):
        """Redeem an invite token (any logged-in user) → membership in BOTH stores, use-count bumped.
        Idempotent per user (accepting twice = one membership, no extra use consumed). The token carries
        NO workspace id — we resolve it by scanning the shareable workspaces' invites for its hash.
        Post-auth redeem (AMENDMENT 5): the caller is an already-authenticated user (X-User-Id); a
        RESTRICTED invite additionally requires their VERIFIED email (X-User-Email, gateway-injected)
        to be in the invite's allowed_emails."""
        subject = subject_of(request)
        # SECURITY BOUNDARY: X-User-Email is trusted as the caller's VERIFIED email ONLY because the
        # gateway strips any client-sent x-user-email and re-injects the value it resolved from the
        # api-key. That invariant holds solely when the gateway is agent-api's SOLE ingress. Today the
        # terminal / host-local clients reach agent-api directly (no gateway hop), so on the direct edge
        # this header is spoofable — restricted-mode invites are NOT a security boundary until agent-api
        # is gateway-fronted (Stage 4). TINA_REQUIRE_GATEWAY_IDENTITY (checked in subject_of) lets a
        # hardened deploy reject non-gateway callers. See the TOPOLOGY BOUNDARY note in create_app.
        subject_email = request.headers.get("x-user-email")
        h = membership_mod.hash_token(body.token)
        # Resolve which shared workspace this token belongs to by hash (never trust a client-declared id).
        target_ws = None
        root = wsr.root
        for child in sorted(p for p in root.iterdir() if p.is_dir()) if root.exists() else []:
            slug = child.name
            if slug.startswith(".") or slug in membership_mod.RESERVED_SLUGS:
                continue
            for inv in membership_mod._read_json_list(child, membership_mod.INVITES_FILE):
                if inv.get("hash") == h:
                    target_ws = slug
                    break
            if target_ws:
                break
        if target_ws is None:
            raise HTTPException(status_code=404, detail="invalid invite")
        try:
            result = membership_mod.accept_invite(
                wsr.root, target_ws, token=body.token, subject=subject, subject_email=subject_email,
                index=mindex, commit_fn=_pc,
            )
        except MembershipError as exc:
            raise _member_error(exc)
        return result

    @app.delete("/api/workspace/invites/{invite_id}")
    def ws_invite_revoke(invite_id: str, request: Request, workspace_id: str):
        """Revoke an invite (owner/contributor of the workspace)."""
        subject = subject_of(request)
        try:
            membership_mod.require_role(wsr.root, workspace_id, subject, "contributor")
            membership_mod.revoke_invite(wsr.root, workspace_id, invite_id, commit_fn=_pc)
        except MembershipError as exc:
            raise _member_error(exc)
        return {"ok": True, "invite_id": invite_id}

    @app.get("/api/workspace/invites")
    def ws_invites_list(request: Request, workspace_id: str):
        """List a workspace's invites (owner/contributor). Hashes are never surfaced."""
        subject = subject_of(request)
        try:
            membership_mod.require_role(wsr.root, workspace_id, subject, "contributor")
            return {"invites": membership_mod.list_invites(wsr.root, workspace_id)}
        except MembershipError as exc:
            raise _member_error(exc)

    @app.get("/api/workspace/members")
    def ws_members_list(request: Request, workspace_id: str):
        """List a workspace's members (owner/contributor). Opportunistically records the CALLER's own
        verified email onto their member row (self-healing for members granted before emails were stored)
        so the roster shows human labels, not opaque subject ids."""
        subject = subject_of(request)
        try:
            membership_mod.require_role(wsr.root, workspace_id, subject, "contributor")
            try:  # best-effort label refresh — never fail the list on a backfill hiccup
                membership_mod.backfill_member_email(
                    wsr.root, workspace_id, subject,
                    request.headers.get("x-user-email"), commit_fn=_pc)
            except Exception:  # noqa: BLE001
                logger.debug("member email backfill skipped for %s in %s", subject, workspace_id, exc_info=True)
            return {"members": membership_mod.read_members(wsr.root, workspace_id)}
        except MembershipError as exc:
            raise _member_error(exc)

    @app.delete("/api/workspace/members/{member_subject}")
    def ws_member_remove(member_subject: str, request: Request, workspace_id: str):
        """Remove a member (owner only)."""
        subject = subject_of(request)
        try:
            membership_mod.require_role(wsr.root, workspace_id, subject, "owner")
            membership_mod.remove_member(wsr.root, workspace_id, member_subject, index=mindex, commit_fn=_pc)
        except MembershipError as exc:
            raise _member_error(exc)
        return {"ok": True, "subject": member_subject}

    @app.post("/api/workspace/members/{member_subject}/role")
    def ws_member_role(member_subject: str, request: Request, workspace_id: str,
                       body: RoleSetBody = Body(...)):
        """Flip a member's role (owner only) — read <-> read/write permissions."""
        subject = subject_of(request)
        try:
            membership_mod.require_role(wsr.root, workspace_id, subject, "owner")
            rec = membership_mod.set_role(
                wsr.root, workspace_id, member_subject, body.role,
                changed_by=subject, index=mindex, commit_fn=_pc,
            )
        except MembershipError as exc:
            raise _member_error(exc)
        return rec

    @app.post("/api/workspace/{workspace_id}/leave")
    def ws_member_leave(workspace_id: str, request: Request):
        """LEAVE a shared workspace — the caller removes THEMSELVES (any role; no owner gate). The
        last-owner guard still applies: a sole creator must unshare or hand off ownership rather than
        orphan the workspace, so their leave is refused (409) with that message."""
        subject = subject_of(request)
        if membership_mod.is_member(wsr.root, workspace_id, subject) is None:
            raise HTTPException(status_code=404, detail="not a member of this workspace")
        try:
            membership_mod.remove_member(wsr.root, workspace_id, subject, index=mindex, commit_fn=_pc)
        except MembershipError as exc:
            raise _member_error(exc)
        return {"ok": True, "left": workspace_id}

    @app.get("/api/workspace/shared")
    def ws_shared_list(request: Request):
        """The "workspaces shared with me" listing from the index (users.data.memberships[])."""
        subject = subject_of(request)
        try:
            return {"memberships": mindex.list(subject)}
        except Exception:
            return {"memberships": []}

    # ── Settings → Models "Test" buttons (on-demand credential tests, fail-loud surface) ────────
    # Both test the caller's EFFECTIVE config — the same user > global > env resolution the
    # dispatch overlay / bot_spawn apply — so what's tested is what a turn/bot actually gets.

    @app.post("/api/models/catalog")
    def models_catalog(request: Request, body: dict = Body(...)):
        """List the models the caller's provider credential can actually use.

        ``api_key`` may carry a just-typed draft key so the picker fills BEFORE Save; when absent
        (or masked) the subject's effective config supplies the credential — but only when that
        config's mode matches the requested provider, so a stale Groq key can never be sent to
        OpenAI. Fixed first-party endpoints only (control_plane.model_catalog); no base_url here.
        """
        from control_plane import model_catalog as _mc

        subject = subject_of(request)
        mode = str(body.get("mode") or "").strip()
        raw_key = body.get("api_key")
        region = str(body.get("region") or "").strip()
        api_key = _mc.masked_or_blank(raw_key if isinstance(raw_key, str) else "")
        if not api_key:
            # The same user > platform > env resolution a turn applies. None = the lookup failed;
            # fall through to the env/draft paths rather than probing with a foreign provider's key.
            cfg = dispatcher.resolve_model_config(subject) or {}
            if (cfg.get("mode") or "").strip() == mode:
                api_key = _mc.masked_or_blank(str(cfg.get("api_key") or ""))
                region = region or str(cfg.get("region") or "").strip()
        if not api_key and mode == "openai-api":
            api_key = (os.environ.get("OPENAI_API_KEY") or "").strip()
        if not api_key and mode in ("gemini", "antigravity"):
            api_key = (os.environ.get("GEMINI_API_KEY") or "").strip()
        try:
            return _mc.list_models(mode, api_key, region=region) if mode == "bedrock" else _mc.list_models(mode, api_key)
        except _mc.CatalogError as exc:
            status = exc.status or (401 if exc.auth else 502)
            raise HTTPException(status_code=status, detail=str(exc)) from exc

    @app.get("/api/models/test")
    def models_test(request: Request):
        """Test the effective model credentials NOW: custom mode = a real 1-token completion
        against the endpoint; subscription = mounted-credentials expiry check (the recurring
        stale-Keychain 401 surfaces here with its remedy instead of at the next chat turn)."""
        from control_plane import config_test as _ct
        subject = subject_of(request)
        cfg: dict = {}
        mc = getattr(dispatcher, "_model_config", None)
        if mc is not None:
            try:
                cfg = mc.resolve(subject) or {}
            except Exception as exc:  # resolver down → still test the env floor, but SAY so
                out = _ct.run_models_test({}, subject=subject)
                out["summary"] += f" (settings resolver unavailable: {exc} — tested env defaults)"
                return out
        return _ct.run_models_test(cfg, subject=subject)

    @app.get("/api/transcription/test")
    def transcription_test(request: Request):
        """Probe the effective STT backend with a real audio request and its configured auth."""
        from control_plane import config_test as _ct
        subject = subject_of(request)
        url, token, source, model, configured_backend, disabled = _resolve_user_transcription(subject)
        if disabled:
            return {"ok": False, "source": "settings", "summary": "Transcription is stopped for this account; start it in Settings"}
        return _ct.run_transcription_test(url, token, source, model=model,
                                          require_token=configured_backend not in ("funasr", "sherpa"))

    from control_plane.worker_meeting_bridge import build_worker_meeting_router, build_worker_routine_router

    app.include_router(
        build_worker_meeting_router(
            get_signing_key=lambda: settings.dispatch_signing_key.get_secret_value() if settings is not None else "",
            get_meeting_api_url=lambda: settings.meeting_api_url if settings is not None else "",
            list_subject_workspaces=lambda subj: [
                m["workspace_id"] if isinstance(m, dict) else m.workspace_id
                for m in mindex.list(subj)
            ],
        )
    )
    app.include_router(
        build_worker_routine_router(
            get_signing_key=lambda: settings.dispatch_signing_key.get_secret_value() if settings is not None else "",
            get_scheduler=lambda: scheduler,
            get_invocations_url=lambda: invocations_url or "",
            get_workspaces_dir=lambda: wsr.root,
            get_s3_store=lambda: s3_store,
        )
    )
    return app


# ── ASGI entrypoint (PEP 562) — `uvicorn control_plane.api:app` resolves this lazily ──────────────────
def _build_production_app() -> FastAPI:
    from shared.adapters import AdminApiMembershipIndex, AdminApiModelConfig, LocalIdentityMinter, RedisStreamReader, RuntimeHttpClient, SchedulerHttpClient
    from shared.config import load_settings
    from control_plane.config_preflight import preflight
    from control_plane.workspace_routines import start_workspace_routine_reconciler

    # config.v1 boot preflight (ADR-0026): agent-api has no required-explicit keys today, so this
    # logs the capability tri-states (bot_gateway · model_inference) — a deploy that cannot add bots
    # from URL or whose workers will have NO model credentials says so in the boot log and on
    # /health, instead of failing at first chat with 'Model inference failed: Not logged in'.
    preflight()

    settings = load_settings()
    runtime = RuntimeHttpClient(settings.runtime_api_url)
    scheduler = SchedulerHttpClient(settings.runtime_api_url)
    identity = LocalIdentityMinter(settings.dispatch_signing_key.get_secret_value())
    invocations_url = settings.agent_api_self_url.rstrip("/") + "/invocations"
    # Lane M: the membership index mirror (users.data.memberships[]) over the admin-api internal edge.
    # Empty admin_api_url → the in-memory index (git files stay authoritative; only "shared with me"
    # listing is degraded, per Q6). create_app defaults to InMemoryMembershipIndex when None is passed.
    membership_index = None
    model_config = None
    if settings.admin_api_url:
        membership_index = AdminApiMembershipIndex(
            settings.admin_api_url, settings.internal_api_secret.get_secret_value(),
        )
        # Settings → Models: per-subject effective model config (user pref > platform setting)
        # over the same internal edge; None (no admin-api) → deployment env defaults only.
        model_config = AdminApiModelConfig(
            settings.admin_api_url, settings.internal_api_secret.get_secret_value(),
        )
    # Lane A: the Dispatcher takes the SAME index so shared workspaces the subject is a member of enter
    # the dispatch mount set (read-only for Slice 1), not just the /active listing.
    dispatcher = Dispatcher(settings, runtime, identity, membership_index=membership_index,
                            model_config=model_config)
    app = create_app(
        dispatcher,
        stream_reader=RedisStreamReader(settings.redis_url),
        reader=WorkspaceReader(settings.workspaces_dir),
        scheduler=scheduler,
        invocations_url=invocations_url,
        redis_url=settings.redis_url,
        membership_index=membership_index,
        direct_translate=os.environ.get("TINA_DIRECT_TRANSLATE", "1").strip().lower() not in ("0", "false", "no"),
    )
    app.state.workspace_routine_reconciler = start_workspace_routine_reconciler(
        scheduler=scheduler,
        invocations_url=invocations_url,
        workspaces_dir=settings.workspaces_dir,
        interval_sec=settings.routine_reconcile_interval_sec,
    )

    @app.on_event("shutdown")
    def _stop_workspace_routine_reconciler() -> None:
        handle = getattr(app.state, "workspace_routine_reconciler", None)
        if handle is not None:
            handle.stop()

    # The in-process meetings Integration (replaces the standalone bridge container): a daemon thread
    # tails transcription_segments → fans tc:meeting:{uid} + arms the copilot dispatch on activity.
    # NOTE: no `subject=` → the watcher uses its PRE-M2 `u_live` placeholder; live-meeting dispatch (M2)
    # must pass the real meeting owner here (see transcription_watcher.start).
    from control_plane import meeting_voice_completion, transcription_watcher, voice_retrieval
    transcription_watcher.start(settings.redis_url, dispatcher, app.state.live_meetings)
    voice_retrieval.prewarm_async()
    meeting_voice_completion.prewarm_async(settings.redis_url)
    return app


def __getattr__(name: str):
    if name == "app":
        return _build_production_app()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
