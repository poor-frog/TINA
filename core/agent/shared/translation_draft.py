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
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from shared.translation_text import visible_translation

_GOOGLE_TRANSLATE_URL = "https://translate.googleapis.com/translate_a/single"
_GOOGLE_BACKOFF_SECONDS = 10.0
_GOOGLE_TIMEOUT_SECONDS = 4.0


def draft_provider_mode() -> str:
    raw = (os.environ.get("TINA_TRANSLATION_DRAFT_PROVIDER") or "llm").strip().lower()
    if raw in ("off", "none", "0", "false", "disabled"):
        return "off"
    if raw == "google":
        return "google"
    return "llm"


class GoogleDraftTranslator:
    """Opt-in Cicada-style fast draft translator using Google's public gtx endpoint."""

    def __init__(self, *, timeout: float = _GOOGLE_TIMEOUT_SECONDS, opener=None, clock=time.monotonic) -> None:
        self._timeout = max(1.0, float(timeout))
        self._opener = opener
        self._clock = clock
        self._lock = threading.Lock()
        self._backoff_until = 0.0

    def translate(self, text: str, *, source: str = "auto", target: str = "en") -> str | None:
        clean = (text or "").strip()
        if not clean or len(clean) > 2000:
            return None
        with self._lock:
            if self._clock() < self._backoff_until:
                return None
        query = urllib.parse.urlencode({
            "client": "gtx",
            "sl": source or "auto",
            "tl": target or "en",
            "dt": "t",
            "q": clean,
        })
        req = urllib.request.Request(
            f"{_GOOGLE_TRANSLATE_URL}?{query}",
            method="GET",
            headers={"User-Agent": "TINA-LiveTranslate/1.0"},
        )
        try:
            open_fn = self._opener if self._opener is not None else urllib.request.urlopen
            with open_fn(req, timeout=self._timeout) as resp:
                status = getattr(resp, "status", 200)
                body = resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            if exc.code == 429:
                with self._lock:
                    self._backoff_until = self._clock() + _GOOGLE_BACKOFF_SECONDS
            return None
        except Exception:  # noqa: BLE001 — draft failures stay silent and never pause durable translation
            return None
        if status != 200:
            if status == 429:
                with self._lock:
                    self._backoff_until = self._clock() + _GOOGLE_BACKOFF_SECONDS
            return None
        try:
            root = json.loads(body)
        except ValueError:
            return None
        if not isinstance(root, list) or not root or not isinstance(root[0], list):
            return None
        parts = [item[0] for item in root[0] if isinstance(item, list) and item and isinstance(item[0], str)]
        joined = "".join(parts).strip()
        if not joined:
            return None
        try:
            return visible_translation(joined)
        except ValueError:
            return None


_GOOGLE_DRAFT = GoogleDraftTranslator()


def default_google_draft_translator() -> GoogleDraftTranslator:
    return _GOOGLE_DRAFT
