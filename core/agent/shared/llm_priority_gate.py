"""Priority concurrency & rate-limit gate for live meeting inference (SPEAK > TRANSLATE > NOTES).

Adapted from Cicada's LingClient._Gate pattern (Apache-2.0): when a provider host or local worker
pool is saturated or cooling down from HTTP 429, higher-priority live voice and subtitle translation
requests always dequeue ahead of background notes, recaps, and discussion reviews.
"""
from __future__ import annotations

from contextlib import contextmanager
import email.utils
import heapq
import threading
import time
from typing import Iterator
from urllib.parse import urlsplit

PRIORITY_VOICE = 0
PRIORITY_TRANSLATE = 1
PRIORITY_NOTES = 2


def parse_retry_after(value: str | None, *, now: float | None = None) -> float | None:
    """Parse an HTTP Retry-After header (delta-seconds or HTTP-date) into non-negative seconds."""
    if not value:
        return None
    raw = value.strip()
    if not raw:
        return None
    try:
        return max(0.0, min(60.0, float(raw)))
    except ValueError:
        pass
    try:
        when = email.utils.parsedate_to_datetime(raw)
    except (TypeError, ValueError, IndexError):
        return None
    if when is None:
        return None
    base = time.time() if now is None else now
    return max(0.0, min(60.0, when.timestamp() - base))


def scope_for_url(url: str | None, fallback: str = "default") -> str:
    """Normalize a provider base URL into a stable host-level gate scope."""
    raw = (url or "").strip()
    if not raw:
        return fallback
    try:
        host = (urlsplit(raw if "://" in raw else "https://" + raw).hostname or "").strip().lower()
    except ValueError:
        host = ""
    return host or fallback


def provider_scope_from_env(env: dict[str, str] | None) -> str:
    """Derive a consistent host-level gate scope from a worker/provider env dict."""
    if not isinstance(env, dict):
        return "provider:default"
    provider = (env.get("TINA_LLM_PROVIDER") or "").strip().lower()
    if provider == "bedrock-converse":
        return "bedrock-converse"
    base_url = (env.get("TINA_LLM_BASE_URL") or env.get("ANTHROPIC_BASE_URL") or "").strip()
    if base_url:
        return scope_for_url(base_url, fallback=f"provider:{provider or 'default'}")
    if provider == "openai-responses":
        return "api.openai.com"
    if provider == "anthropic":
        return "api.anthropic.com"
    return f"provider:{provider or 'default'}"


class _ScopeState:
    __slots__ = ("in_flight", "waiting", "paused_until", "draft_paused_until")

    def __init__(self) -> None:
        self.in_flight = 0
        self.waiting: list[tuple[int, int]] = []
        self.paused_until = 0.0
        self.draft_paused_until = 0.0


class PriorityGate:
    """Thread-safe priority semaphore with per-scope 429 cooldown support."""

    def __init__(self, *, max_concurrent: int = 4, clock=time.monotonic) -> None:
        self._limit = max(1, int(max_concurrent))
        self._clock = clock
        self._cond = threading.Condition()
        self._scopes: dict[str, _ScopeState] = {}
        self._seq = 0

    def _state(self, scope: str) -> _ScopeState:
        state = self._scopes.get(scope)
        if state is None:
            state = _ScopeState()
            self._scopes[scope] = state
        return state

    def note_rate_limit(self, scope: str, retry_after: float | None = None) -> None:
        """Pause new dispatches for ``scope`` briefly after an upstream 429 response."""
        delay = 2.0 if retry_after is None else max(0.25, min(30.0, float(retry_after)))
        with self._cond:
            st = self._state(scope)
            st.paused_until = max(st.paused_until, self._clock() + delay)
            self._cond.notify_all()

    def note_draft_cooldown(self, scope: str, seconds: float = 15.0) -> None:
        """Pause only ``idle_only`` draft calls for ``scope`` without slowing finals or voice."""
        delay = max(0.5, min(120.0, float(seconds)))
        with self._cond:
            st = self._state(scope)
            st.draft_paused_until = max(st.draft_paused_until, self._clock() + delay)

    def draft_pause_remaining(self, scope: str) -> float:
        with self._cond:
            st = self._scopes.get(scope)
            if st is None:
                return 0.0
            return max(0.0, max(st.paused_until, st.draft_paused_until) - self._clock())

    def pause_remaining(self, scope: str) -> float:
        with self._cond:
            st = self._scopes.get(scope)
            if st is None:
                return 0.0
            return max(0.0, st.paused_until - self._clock())

    def _can_evict(self, st: _ScopeState, now: float) -> bool:
        return (
            st.in_flight == 0
            and not st.waiting
            and st.paused_until <= now
            and st.draft_paused_until <= now
        )

    def acquire(
        self,
        scope: str,
        priority: int,
        *,
        timeout: float | None = 15.0,
        idle_only: bool = False,
    ) -> bool:
        """Wait until a slot is free and this ticket sits at the head of ``scope``'s priority heap.

        When ``idle_only=True``, acquire immediately only if no work is in flight, no caller is
        waiting, and neither the scope nor draft cooldown is active (never competes with finals).
        """
        if idle_only:
            with self._cond:
                st = self._scopes.get(scope)
                now = self._clock()
                if st is not None:
                    if (
                        st.in_flight > 0
                        or st.waiting
                        or st.paused_until > now
                        or st.draft_paused_until > now
                    ):
                        return False
                st = self._state(scope)
                st.in_flight += 1
                return True
        deadline = None if timeout is None else (self._clock() + max(0.0, float(timeout)))
        with self._cond:
            st = self._state(scope)
            self._seq += 1
            ticket = (int(priority), self._seq)
            heapq.heappush(st.waiting, ticket)
            try:
                while True:
                    now = self._clock()
                    cooldown = st.paused_until - now
                    if st.waiting and st.waiting[0] == ticket and st.in_flight < self._limit and cooldown <= 0:
                        heapq.heappop(st.waiting)
                        st.in_flight += 1
                        return True
                    wait_for: float | None = None
                    if deadline is not None:
                        remaining = deadline - now
                        if remaining <= 0:
                            return False
                        wait_for = remaining
                    if st.waiting and st.waiting[0] == ticket and st.in_flight < self._limit and cooldown > 0:
                        wait_for = cooldown if wait_for is None else min(wait_for, cooldown)
                    self._cond.wait(timeout=wait_for)
            except BaseException:
                raise
            finally:
                if ticket in st.waiting:
                    st.waiting.remove(ticket)
                    heapq.heapify(st.waiting)
                    self._cond.notify_all()
                if self._can_evict(st, self._clock()):
                    self._scopes.pop(scope, None)

    def release(self, scope: str) -> None:
        with self._cond:
            st = self._scopes.get(scope)
            if st is not None:
                if st.in_flight > 0:
                    st.in_flight -= 1
                if self._can_evict(st, self._clock()):
                    self._scopes.pop(scope, None)
            self._cond.notify_all()

    @contextmanager
    def slot(
        self,
        scope: str,
        priority: int,
        *,
        timeout: float | None = 15.0,
        idle_only: bool = False,
    ) -> Iterator[bool]:
        acquired = self.acquire(scope, priority, timeout=timeout, idle_only=idle_only)
        try:
            yield acquired
        finally:
            if acquired:
                self.release(scope)


_PROVIDER_GATE = PriorityGate(max_concurrent=4)
_LOCAL_POOL_GATE = PriorityGate(max_concurrent=2)


def default_provider_gate() -> PriorityGate:
    """Shared host-scoped gate prioritizing VOICE > TRANSLATE > NOTES across external LLM calls."""
    return _PROVIDER_GATE


def local_pool_gate() -> PriorityGate:
    """Shared priority gate for stateless local_completion subprocesses."""
    return _LOCAL_POOL_GATE
