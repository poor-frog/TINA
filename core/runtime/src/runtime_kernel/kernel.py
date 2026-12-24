"""The runtime kernel — orchestrates a workload through the runtime.v1 lifecycle over a Backend,
emitting RuntimeEvents on every transition. `profile` is opaque (P11): the kernel maps it to a
runnable via a registry (policy/config), but the contract never sees the command.

Persistence is via the WorkloadStore port: the (spec, status) pair lives in the store (InMemory by
default, Redis for durability) so the runtime survives a restart. Live backend handles are NOT
serializable, so they live in a process-local map keyed by workloadId; on a fresh process they are
simply absent, and the reloaded statuses describe what was running before the restart.

Quotas (O-RT-2): create() rejects the N+1th active workload for an owner via the store's
count_for_owner."""
from __future__ import annotations

import threading
import time
from datetime import datetime, timezone
from typing import Callable, Optional

from .backend import Backend, WorkloadHandle
from .clock import Clock, SystemClock
from .models import RuntimeEvent, RuntimeState, StopReason, WorkloadSpec, WorkloadStatus
from .process_backend import ProcessBackend
from .profiles import Profile, ProfileRegistry, Runnable, default_registry
from .store import (
    InMemoryStore,
    OwnerResolver,
    WorkloadRecord,
    WorkloadStore,
    default_owner,
)


class QuotaExceeded(Exception):
    """Raised by create() when an owner is already at their active-workload cap."""

    def __init__(self, owner: str, cap: int) -> None:
        self.owner = owner
        self.cap = cap
        super().__init__(f"owner {owner!r} at quota cap ({cap})")


class StartFailed(Exception):
    """Raised by create() when the backend could not START the workload (e.g. the docker
    image is absent → a 404 on container create). The honest ``stopped``/``start_failed``
    record is persisted and its RuntimeEvent emitted BEFORE this raises, so ``GET /workloads``
    and the callback stream still tell the truth; the raise carries the backend's own reason
    text so the API answers a non-201 that NAMES the cause instead of a false ``spawned`` 201
    over a workload that never came up."""

    def __init__(self, workload_id: str, reason: str) -> None:
        self.workload_id = workload_id
        self.reason = reason
        super().__init__(reason)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class Runtime:
    def __init__(
        self,
        backend: Optional[Backend] = None,
        profiles: Optional[dict | ProfileRegistry] = None,
        on_event: Optional[Callable[[RuntimeEvent], None]] = None,
        grace_sec: float = 5.0,
        store: Optional[WorkloadStore] = None,
        clock: Optional[Clock] = None,
        owner_resolver: OwnerResolver = default_owner,
        owner_quota: Optional[int] = None,
        global_quota: Optional[int] = None,
        enforcer=None,
    ) -> None:
        self.backend: Backend = backend or ProcessBackend()
        # `profiles` accepts a ProfileRegistry, a plain {name: Runnable|command} dict (legacy/tests),
        # or None (the real default registry). We normalize to a ProfileRegistry.
        self.profiles: ProfileRegistry = _coerce_registry(profiles)
        self.on_event = on_event or (lambda e: None)
        self.grace_sec = grace_sec
        self.store: WorkloadStore = store if store is not None else InMemoryStore()
        self.clock: Clock = clock or SystemClock()
        self.owner_resolver = owner_resolver
        self.owner_quota = owner_quota
        self.global_quota = global_quota
        self.enforcer = enforcer
        # Live, non-serializable backend handles. Empty on a fresh process (post-restart).
        self._handles: dict[str, WorkloadHandle] = {}
        self._locks_guard = threading.Lock()
        self._workload_locks: dict[str, threading.RLock] = {}

    def _workload_lock(self, workload_id: str) -> threading.RLock:
        with self._locks_guard:
            lock = self._workload_locks.get(workload_id)
            if lock is None:
                lock = threading.RLock()
                self._workload_locks[workload_id] = lock
            return lock

    def _prune_stale_locks(self) -> None:
        """Evict unheld locks for destroyed or vanished workloads so ``_workload_locks`` stays bounded."""
        if len(self._workload_locks) <= 256:
            return
        with self._locks_guard:
            for wid, lock in list(self._workload_locks.items()):
                rec = self.store.get(wid)
                if rec is not None and rec.status.state is not RuntimeState.destroyed:
                    continue
                if lock.acquire(blocking=False):
                    try:
                        self._workload_locks.pop(wid, None)
                    finally:
                        lock.release()

    def _emit(self, workload_id: str, state: RuntimeState, **kw) -> RuntimeEvent:
        ev = RuntimeEvent(workloadId=workload_id, state=state, at=_now(), **kw)
        self.on_event(ev)
        return ev

    def _persist(self, spec: WorkloadSpec, status: WorkloadStatus) -> None:
        owner = self.owner_resolver(spec)
        if spec.env.get("TINA_POST_MEETING_DRAFT") == "1" or spec.profile == "workspace-agent":
            spec = spec.model_copy(update={"env": {}})
        self.store.set(WorkloadRecord(spec=spec, status=status, owner=owner))

    def _record(self, workload_id: str) -> WorkloadRecord:
        record = self.store.get(workload_id)
        if record is None:
            raise KeyError(workload_id)
        return record

    def _handle_for(self, workload_id: str, *, raise_on_error: bool = False) -> Optional[WorkloadHandle]:
        """The live handle for a workload — re-derived from the substrate via the backend's
        optional ``find`` when the in-process map lost it (a restarted runtime). Without this, a
        post-restart ``stop``/``destroy`` would report success while the real container kept
        running (the orphaned-live-bot defect)."""
        h = self._handles.get(workload_id)
        if h is None:
            finder = getattr(self.backend, "find", None)
            if finder is not None:
                try:
                    h = finder(workload_id)
                except Exception:  # noqa: BLE001 — callers that mutate destroyed state opt into raise_on_error
                    if raise_on_error:
                        raise
                    h = None
                if h is not None:
                    self._handles[workload_id] = h
        return h

    def adopt(self) -> int:
        """Boot-time re-adoption (the orphaned-live-bot fix): ask the backend for the workload
        containers it spawned that still exist on the substrate, re-attach live handles, and
        re-register any record the (in-memory) store lost across the restart — so
        ``GET /workloads/{id}`` answers truthfully after a runtime recreate instead of 404ing over
        a still-running bot, and stop/destroy reach the real container again.

        A still-running container re-registers as ``running``; an exited one as ``stopped`` with
        its real exit code (EVIDENCE the control plane's lifecycle decisions can act on). Records
        a durable store kept only get their handle re-attached. Returns the number of records
        re-registered. Never raises — adoption must not block the boot."""
        lister = getattr(self.backend, "list_workload_containers", None)
        if lister is None:
            return 0
        try:
            discovered = lister()
        except Exception:  # noqa: BLE001 — discovery failure must not block the boot
            return 0
        adopted = 0
        discovered_ids: set[str] = set()
        for info in discovered:
            wid = info.get("workload_id")
            name = info.get("name")
            if not wid or not name:
                continue
            discovered_ids.add(wid)
            self._handles.setdefault(wid, WorkloadHandle(id=wid, impl=name))
            if self.store.get(wid) is not None:
                continue                       # durable store kept the record — handle was the gap
            owner_val = (info.get("owner") or "").strip()
            env = {"TINA_OWNER": owner_val} if owner_val else {}
            spec = WorkloadSpec(workloadId=wid, profile="adopted", env=env)
            status = WorkloadStatus(
                workloadId=wid, profile=spec.profile,
                state=RuntimeState.running, backend=self.backend.name,
            )
            if not info.get("running"):
                code = info.get("exit_code")
                status.state = RuntimeState.stopped
                status.exitCode = code
                status.stoppedAt = _now()
                status.stopReason = StopReason.completed if code == 0 else StopReason.failed
            self._persist(spec, status)
            adopted += 1

        # Reconcile persisted active records that vanished from the substrate while the runtime was
        # down so stale running/starting entries never permanently occupy quota slots after restart.
        for rec in list(self.store.list()):
            wid = rec.spec.workloadId
            if wid in discovered_ids:
                continue
            if rec.status.state in (RuntimeState.starting, RuntimeState.running):
                st = rec.status
                was_starting = st.state is RuntimeState.starting
                st.state = RuntimeState.stopped
                st.stoppedAt = _now()
                st.stopReason = StopReason.start_failed if was_starting else StopReason.completed
                self._persist(rec.spec, st)
                self._handles.pop(wid, None)
                if self.enforcer is not None:
                    self.enforcer.forget(wid)
                self._emit(wid, RuntimeState.stopped, stopReason=st.stopReason)
        return adopted

    # ── runtime.v1 operations ────────────────────────────────────────────────
    def create(self, spec: WorkloadSpec) -> WorkloadStatus:
        with self._workload_lock(spec.workloadId):
            return self._create_locked(spec)

    def _create_locked(self, spec: WorkloadSpec) -> WorkloadStatus:
        # runtime.v1: workloadId is the caller-assigned IDEMPOTENCY KEY (ADR 0027). A create for a
        # workload that is still starting/running is a TOUCH — return the live status unchanged: no
        # respawn (the docker backend's name-conflict path would force-delete the RUNNING container,
        # the copilot-churn defect), no spec overwrite, no quota charge. This check runs BEFORE the
        # profile resolve and the quota gate so a keep-alive touch can never 400/429 an owner at cap.
        # get() reflects a self-exited workload to stopped (and re-derives the handle across a
        # runtime restart via backend.find), so a stale "running" record falls through to the spawn
        # path, where the backend's stale-name replace reclaims the exited container. `starting` is
        # touched too — the truthful read of a concurrent create mid-spawn; a record crashed stuck
        # in `starting` was already unrecoverable-by-create before this (stop/destroy clears it).
        try:
            existing = self.get(spec.workloadId)
        except KeyError:
            existing = None
        if existing is not None and existing.state in (RuntimeState.starting, RuntimeState.running):
            if self.enforcer is not None:
                self.enforcer.touch(spec.workloadId)
            return existing

        profile = self.profiles.get(spec.profile)
        if profile is None:
            raise ValueError(f"unknown profile: {spec.profile!r}")
        runnable = profile.runnable

        # Quota checks (O-RT-2 + org/global cap): refresh exited workloads before rejecting so a
        # self-exited Fargate task never falsely trips 429 QuotaExceeded.
        if self.owner_quota is not None or self.global_quota is not None:
            owner = self.owner_resolver(spec)
            owner_over = self.owner_quota is not None and self.store.count_for_owner(owner) >= self.owner_quota
            active_total = sum(
                1 for r in self.store.list()
                if r.status.state in (RuntimeState.starting, RuntimeState.running)
            )
            global_over = self.global_quota is not None and active_total >= self.global_quota
            if owner_over or global_over:
                self._refresh_exited_for_quota(spec.workloadId)
                if self.owner_quota is not None and self.store.count_for_owner(owner) >= self.owner_quota:
                    raise QuotaExceeded(owner, self.owner_quota)
                if self.global_quota is not None:
                    active_total = sum(
                        1 for r in self.store.list()
                        if r.status.state in (RuntimeState.starting, RuntimeState.running)
                    )
                    if active_total >= self.global_quota:
                        raise QuotaExceeded("__global__", self.global_quota)

        status = WorkloadStatus(
            workloadId=spec.workloadId, profile=spec.profile,
            state=RuntimeState.starting, backend=self.backend.name,
        )
        self._persist(spec, status)
        self._emit(spec.workloadId, RuntimeState.starting)
        try:
            # The profile's base_env is the deployment-wide floor (e.g. meeting-bot's BOT_SPEAKER_*
            # tuning, rendered onto the runtime pod by the chart); the per-workload spec.env is
            # layered on top so an explicit spec value always wins. Without this merge the base_env
            # never reaches the spawned pod and chart-set tuning is dead config (issue #771).
            effective_env = {**profile.base_env, **spec.env}
            # Resource intent must cross the Backend port or it is dead contract: the schema accepts
            # `resources`, and a quota-controlled namespace rejects every container that declares
            # none. The spec's own sizing wins; otherwise the profile's deployment default (the
            # chart's per-class sizing) applies; neither ⇒ None, today's unsized spawn.
            effective_resources = spec.resources or profile.resources
            self._handles[spec.workloadId] = self.backend.start(
                spec.workloadId, runnable, effective_env, effective_resources,
            )
        except Exception as exc:
            # Record the honest terminal state (persist + emit) FIRST — GET /workloads and the
            # callback stream must still see stopped/start_failed — THEN raise so the API answers a
            # non-201 naming the cause. A caught-and-returned status here is a false "spawned" 201
            # over a workload that never came up (#718): the create response must not read as success.
            status.state = RuntimeState.stopped
            status.stopReason = StopReason.start_failed
            status.stoppedAt = _now()
            self._persist(spec, status)
            self._emit(spec.workloadId, RuntimeState.stopped, stopReason=StopReason.start_failed)
            raise StartFailed(spec.workloadId, str(exc)) from exc
        status.state = RuntimeState.running
        status.startedAt = _now()
        status.ports = {}
        self._persist(spec, status)
        if self.enforcer is not None:
            self.enforcer.track(spec.workloadId)
        self._emit(spec.workloadId, RuntimeState.running, ports={})
        return status

    def _refresh_exited_for_quota(self, skip_wid: str) -> None:
        """Best-effort exit reflection across other active workloads while holding ``skip_wid``'s
        lock. Uses non-blocking lock acquisition on peer workloads so concurrent ``create()`` calls
        at quota cap can never AB/BA deadlock."""
        for rec in list(self.store.list()):
            wid = rec.spec.workloadId
            if wid == skip_wid:
                continue
            if rec.status.state not in (RuntimeState.starting, RuntimeState.running):
                continue
            lock = self._workload_lock(wid)
            if not lock.acquire(blocking=False):
                continue
            try:
                self._get_locked(wid)
            except KeyError:
                pass
            finally:
                lock.release()

    def get(self, workload_id: str) -> WorkloadStatus:
        # Fast-fail unknown IDs before allocating a per-workload lock entry (bounds 404 probes).
        if self.store.get(workload_id) is None:
            raise KeyError(workload_id)
        with self._workload_lock(workload_id):
            return self._get_locked(workload_id)

    def _get_locked(self, workload_id: str) -> WorkloadStatus:
        record = self._record(workload_id)
        status = record.status
        # A running record with NO in-process handle (restart) re-derives one from the substrate,
        # so the exit-reflection below stays truthful across a runtime recreate. If a backend
        # supporting `find` definitively confirms the workload is absent (returns None without
        # error), mark it stopped so vanished containers/tasks never leak quota slots.
        handle = self._handles.get(workload_id)
        definitively_missing = False
        if status.state == RuntimeState.running and handle is None:
            finder = getattr(self.backend, "find", None)
            if finder is not None:
                try:
                    handle = finder(workload_id)
                except Exception:  # noqa: BLE001 — transient lookup failure must never falsely stop a live workload
                    handle = None
                else:
                    if handle is not None:
                        self._handles[workload_id] = handle
                    else:
                        definitively_missing = True
        if status.state == RuntimeState.running and definitively_missing:
            status.state = RuntimeState.stopped
            status.stoppedAt = _now()
            status.stopReason = StopReason.completed
            self._persist(record.spec, status)
            if self.enforcer is not None:
                self.enforcer.forget(workload_id)
            self._emit(workload_id, RuntimeState.stopped, stopReason=status.stopReason)
            return status
        # reflect a workload that exited on its own (only observable while we hold a live handle)
        if status.state == RuntimeState.running and handle is not None:
            code = self.backend.exit_code(handle)
            if code is not None:
                status.state = RuntimeState.stopped
                status.exitCode = code
                status.stoppedAt = _now()
                status.stopReason = StopReason.completed if code == 0 else StopReason.failed
                self._persist(record.spec, status)
                if self.enforcer is not None:
                    self.enforcer.forget(workload_id)
                self._emit(workload_id, RuntimeState.stopped, exitCode=code, stopReason=status.stopReason)
        return status

    def list(self) -> list[WorkloadStatus]:
        return [self.get(r.spec.workloadId) for r in self.store.list()]

    def stop(self, workload_id: str, reason: StopReason = StopReason.stopped) -> WorkloadStatus:
        with self._workload_lock(workload_id):
            record = self._record(workload_id)
            status = record.status
            if status.state in (RuntimeState.stopped, RuntimeState.destroyed):
                return status
            status.state = RuntimeState.stopping
            self._persist(record.spec, status)
            self._emit(workload_id, RuntimeState.stopping)
            h = self._handle_for(workload_id)                           # re-derives post-restart handles
            if h is not None:
                self.backend.terminate(h)                               # graceful SIGTERM + grace window
                deadline = time.time() + self.grace_sec
                while self.backend.exit_code(h) is None and time.time() < deadline:
                    time.sleep(getattr(self.backend, "stop_poll_interval", 0.02))
                if self.backend.exit_code(h) is None:
                    self.backend.kill(h)                                # force after grace
                code = self.backend.exit_code(h)
            else:
                code = None                                             # no live handle (post-restart stop)
            status.state = RuntimeState.stopped
            status.exitCode = code
            status.stoppedAt = _now()
            status.stopReason = reason
            self._persist(record.spec, status)
            if self.enforcer is not None:
                self.enforcer.forget(workload_id)
            self._emit(workload_id, RuntimeState.stopped, exitCode=code, stopReason=reason)
            return status

    def destroy(self, workload_id: str) -> WorkloadStatus:
        with self._workload_lock(workload_id):
            record = self._record(workload_id)
            h = self._handle_for(workload_id, raise_on_error=True)      # never mark destroyed on lookup failure
            if h is not None:
                self.backend.cleanup(h)   # raises on an unconfirmed reclaim — destroyed is never a lie
            self._handles.pop(workload_id, None)
            status = record.status
            status.state = RuntimeState.destroyed
            self._persist(record.spec, status)
            self._emit(workload_id, RuntimeState.destroyed)
            result = status
        self._prune_stale_locks()
        return result

    def reclaim_stopped(self, workload_id: str) -> bool:
        """Reclaim an already-stopped workload's exited substrate container without force-killing
        a running workload. Returns True when reclaimed (or already gone), False if skipped."""
        safe_cleanup = getattr(self.backend, "cleanup_exited", None)
        if not callable(safe_cleanup):
            # Never fall back to destructive backend.cleanup() on backends without a live-state check.
            return False
        reclaimed = False
        with self._workload_lock(workload_id):
            status = self.get(workload_id)
            if status.state is not RuntimeState.stopped:
                return False
            stopped_at = status.stoppedAt
            try:
                h = self._handle_for(workload_id, raise_on_error=True)
            except Exception:  # noqa: BLE001 — transient find() failure must not falsely mark destroyed
                return False
            if h is not None and not safe_cleanup(h):
                return False
            current = self._record(workload_id)
            if current.status.state is not RuntimeState.stopped or current.status.stoppedAt != stopped_at:
                return False
            self._handles.pop(workload_id, None)
            status = current.status
            status.state = RuntimeState.destroyed
            self._persist(current.spec, status)
            self._emit(workload_id, RuntimeState.destroyed)
            reclaimed = True
        if reclaimed:
            self._prune_stale_locks()
        return reclaimed


def _coerce_registry(profiles) -> ProfileRegistry:
    """Normalize the `profiles` arg into a ProfileRegistry.

    None → the real default registry (meeting-bot + agent).
    ProfileRegistry → used as-is.
    dict → a registry where each value is a Runnable (a bare command list is wrapped)."""
    if profiles is None:
        return default_registry()
    if isinstance(profiles, ProfileRegistry):
        return profiles
    resolved: dict[str, object] = {}
    for name, value in profiles.items():
        # A full Profile carries the deployment defaults (timeouts, base env, per-class sizing); a
        # bare Runnable or command list is the shorthand for "how to run it, nothing configured".
        if isinstance(value, (Profile, Runnable)):
            resolved[name] = value
        elif isinstance(value, list):
            resolved[name] = Runnable(command=value)
        else:
            raise TypeError(
                f"profile {name!r}: expected Profile, Runnable or command list, got {type(value)}"
            )
    return ProfileRegistry(resolved)
