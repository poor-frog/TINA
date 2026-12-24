"""Enforcement — the runtime's reaper. Mirrors 0.11's `lifecycle.idle_loop` stop-decision, reimplemented
against the kernel + the Clock port so it is deterministic in evals (no wall-clock sleeps).

Two limits, both per-spec (runtime.v1):
  • idleTimeoutSec  — stop a workload that has had no activity (no /touch) for this long.
  • maxLifetimeSec  — stop a workload that has been alive this long, regardless of activity.

When a limit trips, the Enforcer stops the workload through the Runtime with the matching StopReason
(idle_timeout | max_lifetime — both already in the sealed runtime.v1 enum, NO schema change). Activity
is tracked in Clock epochs (independent of the ISO `startedAt` the contract shows), so a FakeClock can
drive the sweep frame-by-frame.

A profile may pin idleTimeoutSec=0 (meeting-bot — lifetime managed externally); 0 disables the idle
limit, matching 0.11's `idle_timeout: 0` semantics."""
from __future__ import annotations

import logging
from typing import Optional

from .clock import Clock, SystemClock
from .models import RuntimeState, StopReason

logger = logging.getLogger(__name__)


class Enforcer:
    def __init__(
        self,
        runtime,
        clock: Optional[Clock] = None,
        *,
        stopped_ttl_sec: Optional[float] = None,
        failed_ttl_sec: Optional[float] = None,
    ) -> None:
        self.runtime = runtime
        self.clock = clock or runtime.clock or SystemClock()
        self.stopped_ttl_sec = stopped_ttl_sec if (stopped_ttl_sec is not None and stopped_ttl_sec > 0) else None
        self.failed_ttl_sec = failed_ttl_sec if (failed_ttl_sec is not None and failed_ttl_sec > 0) else None
        # workload_id -> {"started": epoch, "last_active": epoch}
        self._tracked: dict[str, dict[str, float]] = {}
        # workload_id -> epoch when Enforcer first observed it in RuntimeState.stopped
        self._stopped_at: dict[str, float] = {}

    def track(self, workload_id: str) -> None:
        """Register a workload as running now. Call after create()."""
        now = self.clock.now()
        self._tracked[workload_id] = {"started": now, "last_active": now}
        self._stopped_at.pop(workload_id, None)

    def touch(self, workload_id: str) -> None:
        """Heartbeat — reset the idle clock (the /touch in 0.11)."""
        if workload_id in self._tracked:
            self._tracked[workload_id]["last_active"] = self.clock.now()

    def forget(self, workload_id: str) -> None:
        self._tracked.pop(workload_id, None)

    def _effective_limits(self, status, spec) -> tuple[Optional[int], Optional[int]]:
        """Resolve (idleTimeoutSec, maxLifetimeSec) — spec wins; profile defaults fill the gaps."""
        idle = spec.idleTimeoutSec
        max_life = spec.maxLifetimeSec
        profile = self.runtime.profiles.get(spec.profile)
        if profile is None and spec.profile == "adopted" and status.workloadId.startswith("agent-"):
            profile = self.runtime.profiles.get("workspace-agent") or self.runtime.profiles.get("agent")
        if profile is not None:
            if idle is None:
                idle = profile.idle_timeout_sec
            if max_life is None:
                max_life = profile.max_lifetime_sec
        return idle, max_life

    @staticmethod
    def _is_failed_stop(status) -> bool:
        if status.stopReason in (StopReason.failed, StopReason.start_failed):
            return True
        return status.exitCode is not None and status.exitCode != 0

    def sweep(self) -> list[str]:
        """One enforcement tick. Stop every running workload past a limit; return their ids."""
        now = self.clock.now()
        stopped: list[str] = []
        for record in list(self.runtime.store.list()):
            wid = record.status.workloadId
            try:
                status = self.runtime.get(wid)
            except KeyError:
                self.forget(wid)
                self._stopped_at.pop(wid, None)
                continue
            if status.state is not RuntimeState.running:
                self.forget(wid)
                continue
            self._stopped_at.pop(wid, None)
            track = self._tracked.get(wid)
            if track is None:
                continue  # never registered (e.g. created before enforcer attached)

            idle, max_life = self._effective_limits(status, record.spec)
            reason: Optional[StopReason] = None

            if max_life and now - track["started"] >= max_life:
                reason = StopReason.max_lifetime
            elif idle and now - track["last_active"] >= idle:
                reason = StopReason.idle_timeout

            if reason is not None:
                self.runtime.stop(wid, reason=reason)
                self.forget(wid)
                self._stopped_at[wid] = now
                stopped.append(wid)
        return stopped

    def sweep_stopped(self) -> list[str]:
        """Reclaim stopped disposable workload containers after their retention TTL expires so
        exited bots/workers stay inspectable briefly for debugging without accumulating forever."""
        if self.stopped_ttl_sec is None and self.failed_ttl_sec is None:
            return []
        now = self.clock.now()
        reclaimed: list[str] = []
        seen: set[str] = set()
        for record in list(self.runtime.store.list()):
            wid = record.status.workloadId
            seen.add(wid)
            try:
                status = self.runtime.get(wid)
            except KeyError:
                self._stopped_at.pop(wid, None)
                continue
            except Exception as exc:
                logger.warning("sweep_stopped: failed to inspect %s: %s", wid, exc)
                continue
            if status.state is RuntimeState.running or status.state is RuntimeState.starting:
                self._stopped_at.pop(wid, None)
                continue
            if status.state is RuntimeState.destroyed:
                self._stopped_at.pop(wid, None)
                continue
            if status.state is not RuntimeState.stopped:
                continue
            stopped_since = self._stopped_at.setdefault(wid, now)
            is_failed = self._is_failed_stop(status)
            ttl = self.failed_ttl_sec if is_failed else self.stopped_ttl_sec
            if ttl is None or now - stopped_since < ttl:
                continue
            reclaim_fn = getattr(self.runtime, "reclaim_stopped", None)
            try:
                if callable(reclaim_fn):
                    ok = reclaim_fn(wid)
                else:
                    self.runtime.destroy(wid)
                    ok = True
            except KeyError:
                self._stopped_at.pop(wid, None)
                continue
            except Exception as exc:
                logger.warning("sweep_stopped: failed to reclaim %s: %s", wid, exc)
                continue
            if ok:
                self._stopped_at.pop(wid, None)
                reclaimed.append(wid)
        for stale in list(self._stopped_at):
            if stale not in seen:
                self._stopped_at.pop(stale, None)
        return reclaimed
