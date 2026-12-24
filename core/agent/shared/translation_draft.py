"""Fast ephemeral draft subtitle translator (Cicada two-tier DRAFT vs SENTENCE pattern).

Live waiting tails (before sentence completion / TAIL_QUIET_SECONDS) can display a sub-second
draft translation without blocking or polluting the durable SQLite LLM cache.

Modes controlled by ``TINA_TRANSLATION_DRAFT_PROVIDER``:
- ``llm`` (default): uses the owner's configured fast HTTP/Bedrock completion adapter with thinking
  disabled and tight max_tokens (zero third-party data leakage outside configured provider).
- ``google`` (opt-in, self-host/local): Cicada's free unofficial Google Translate ``gtx`` draft
  endpoint with 429 cooldown backoff.
- ``off``: disables ephemeral live drafts completely.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import httpx

from shared.translation_text import visible_translation

logger = logging.getLogger("tina.translation_draft")

_GOOGLE_TRANSLATE_URL = "https://translate.googleapis.com/translate_a/single"
# Cicada GoogleHealth parity: 429 starts with a 10s pause (escalating politely on repeated 429s
# so we never hammer an active IP cooldown), while 2 consecutive network/timeout errors pause 60s.
_GOOGLE_RATE_LIMIT_PAUSES = (10.0, 30.0, 60.0, 120.0)
_GOOGLE_DOWN_AFTER = 2
_GOOGLE_NETWORK_PAUSE_SECONDS = 60.0
_GOOGLE_MIN_SPACING_SECONDS = 0.25
_GOOGLE_TIMEOUT_SECONDS = 4.0
_GOOGLE_MAX_BATCH_CHARS = 1800


def draft_provider_mode() -> str:
    raw = (os.environ.get("TINA_TRANSLATION_DRAFT_PROVIDER") or "llm").strip().lower()
    if raw in ("off", "none", "0", "false", "disabled"):
        return "off"
    if raw == "google":
        return "google"
    return "llm"


def translation_provider_mode() -> str:
    """Durable finalized translation provider: ``llm`` (default) or ``google`` (Cicada ultra-fast gtx)."""
    raw = (os.environ.get("TINA_TRANSLATION_PROVIDER") or "llm").strip().lower()
    if raw == "google":
        return "google"
    return "llm"


def translation_model_override() -> str:
    """Optional dedicated fast model override for Live Translate only (does not affect Chat/Notes/Ask)."""
    return (os.environ.get("TINA_TRANSLATION_MODEL") or "").strip()


def translation_draft_model_override() -> str:
    """Optional dedicated fast model override for Live Translate drafts (``draft=True``) only."""
    return (os.environ.get("TINA_TRANSLATION_DRAFT_MODEL") or "").strip()


class GoogleDraftTranslator:
    """Opt-in Cicada-style fast draft translator using Google's public gtx endpoint.

    Serializes outbound requests with gentle pacing and packs multi-phrase batches
    into a single newline-delimited HTTP GET so concurrent UI polls never burst into 429s.
    """

    def __init__(
        self,
        *,
        timeout: float = _GOOGLE_TIMEOUT_SECONDS,
        opener=None,
        clock=time.monotonic,
        sleeper=time.sleep,
        min_spacing: float | None = None,
    ) -> None:
        self._timeout = max(1.0, float(timeout))
        self._opener = opener
        self._clock = clock
        self._sleeper = sleeper
        self._min_spacing = (0.0 if opener is not None else _GOOGLE_MIN_SPACING_SECONDS) if min_spacing is None else max(0.0, float(min_spacing))
        self._lock = threading.Lock()
        self._request_lock = threading.Lock()
        self._backoff_until = 0.0
        self._rate_limit_streak = 0
        self._network_failures = 0
        self._down = False
        self._last_request_at = 0.0
        self._http: httpx.Client | None = None

    def _note_succeeded(self) -> None:
        with self._lock:
            self._rate_limit_streak = 0
            self._network_failures = 0
            self._backoff_until = 0.0
            self._down = False

    def _note_rate_limited(self) -> None:
        now = self._clock()
        with self._lock:
            idx = min(self._rate_limit_streak, len(_GOOGLE_RATE_LIMIT_PAUSES) - 1)
            pause = _GOOGLE_RATE_LIMIT_PAUSES[idx]
            self._rate_limit_streak += 1
            # Cicada GoogleHealth: 429 pauses without marking Google as network-down.
            self._backoff_until = max(self._backoff_until, now + pause)
            streak = self._rate_limit_streak
        logger.warning("google draft translator rate-limited status=429 streak=%d pause=%.1fs", streak, pause)

    def _note_unreachable(self, *, status: int | str = "error", error: str = "none") -> None:
        now = self._clock()
        with self._lock:
            self._network_failures += 1
            failures = self._network_failures
            down = False
            if self._network_failures >= _GOOGLE_DOWN_AFTER:
                self._down = True
                self._backoff_until = max(self._backoff_until, now + _GOOGLE_NETWORK_PAUSE_SECONDS)
                down = True
        logger.warning(
            "google draft translator failed status=%s error=%s failures=%d down=%s",
            status, error, failures, down,
        )

    def _client(self) -> httpx.Client:
        with self._lock:
            if self._http is None or self._http.is_closed:
                self._http = httpx.Client(
                    timeout=self._timeout,
                    follow_redirects=False,
                    headers={"User-Agent": "TINA-LiveTranslate/1.0"},
                    limits=httpx.Limits(max_connections=2, max_keepalive_connections=2, keepalive_expiry=30.0),
                )
            return self._http

    @property
    def in_backoff(self) -> bool:
        with self._lock:
            return self._clock() < self._backoff_until

    @property
    def is_down(self) -> bool:
        with self._lock:
            return self._down and self._clock() < self._backoff_until

    def close(self) -> None:
        with self._lock:
            client = self._http
            self._http = None
        if client is not None:
            try:
                client.close()
            except Exception:  # noqa: BLE001
                pass

    def _fetch_raw(self, query_text: str, *, source: str = "auto", target: str = "en") -> str | None:
        with self._request_lock:
            now = self._clock()
            with self._lock:
                if now < self._backoff_until:
                    return None
            if self._min_spacing > 0.0 and self._last_request_at > 0.0:
                wait = self._min_spacing - (now - self._last_request_at)
                if wait > 0.0:
                    self._sleeper(wait)
                    now = self._clock()
                    with self._lock:
                        if now < self._backoff_until:
                            return None
            self._last_request_at = now
            params = {
                "client": "gtx",
                "sl": source or "auto",
                "tl": target or "en",
                "dt": "t",
                "q": query_text,
            }
            try:
                if self._opener is not None:
                    query = urllib.parse.urlencode(params)
                    req = urllib.request.Request(
                        f"{_GOOGLE_TRANSLATE_URL}?{query}",
                        method="GET",
                        headers={"User-Agent": "TINA-LiveTranslate/1.0"},
                    )
                    with self._opener(req, timeout=self._timeout) as resp:
                        status = getattr(resp, "status", 200)
                        body = resp.read().decode("utf-8", errors="replace")
                else:
                    resp = self._client().get(_GOOGLE_TRANSLATE_URL, params=params, timeout=self._timeout)
                    status = resp.status_code
                    body = resp.text
            except urllib.error.HTTPError as exc:
                if exc.code == 429:
                    self._note_rate_limited()
                else:
                    self._note_unreachable(status=exc.code, error=type(exc).__name__)
                return None
            except Exception as exc:  # noqa: BLE001 — draft failures stay silent and never pause durable translation
                self._note_unreachable(status="none", error=type(exc).__name__)
                return None
            if status != 200:
                if status == 429:
                    self._note_rate_limited()
                else:
                    self._note_unreachable(status=status, error="HTTPStatus")
                return None
            self._note_succeeded()
            try:
                root = json.loads(body)
            except ValueError:
                return None
            if not isinstance(root, list) or not root or not isinstance(root[0], list):
                return None
            parts = [item[0] for item in root[0] if isinstance(item, list) and item and isinstance(item[0], str)]
            raw = "".join(parts)
            return raw if raw.strip() else None

    def translate(self, text: str, *, source: str = "auto", target: str = "en") -> str | None:
        clean = (text or "").strip()
        if not clean or len(clean) > 2000:
            return None
        raw = self._fetch_raw(clean, source=source, target=target)
        if raw is None:
            return None
        try:
            return visible_translation(raw.strip())
        except ValueError:
            return None

    def translate_batch(self, texts: list[str], *, source: str = "auto", target: str = "en") -> list[str] | None:
        """Translate up to 8 phrases in ONE single newline-delimited HTTP GET request."""
        if not texts or len(texts) > 8:
            return None
        cleaned = [" ".join(str(item or "").splitlines()).strip() for item in texts]
        if any(not item for item in cleaned):
            return None
        if len(cleaned) == 1:
            one = self.translate(cleaned[0], source=source, target=target)
            return [one] if one is not None else None
        payload = "\n".join(cleaned)
        if len(payload) > _GOOGLE_MAX_BATCH_CHARS:
            return None
        raw = self._fetch_raw(payload, source=source, target=target)
        if raw is None:
            return None
        lines = raw.replace("\r\n", "\n").strip("\n").split("\n")
        if len(lines) != len(cleaned):
            return None
        out: list[str] = []
        for line in lines:
            try:
                out.append(visible_translation(line.strip()))
            except ValueError:
                return None
        return out


_GOOGLE_DRAFT = GoogleDraftTranslator()


def default_google_draft_translator() -> GoogleDraftTranslator:
    return _GOOGLE_DRAFT
