"""Zero-overhead observability seam for UnifiedWorkspaceHarness (Langfuse / structured log)."""
from __future__ import annotations

import base64
from contextlib import contextmanager
import contextvars
from datetime import datetime, timezone
import ipaddress
import json
import logging
import os
import queue
import threading
import time
from typing import Any, Iterator, Optional, Protocol
from urllib.parse import urlparse
from uuid import uuid4

import httpx

from llm.http_client import is_blocked_metadata_url, make_http_client

logger = logging.getLogger("tina.unified.telemetry")

_SAFE_ATTR_KEYS = frozenset({
    "provider",
    "dialect",
    "model",
    "step",
    "tool",
    "ok",
    "stop_reason",
    "input_tokens",
    "output_tokens",
    "cached_tokens",
    "thinking_tokens",
    "steps",
    "tainted",
    "voice_sandbox",
})


def _safe_attributes(attributes: dict[str, Any]) -> dict[str, Any]:
    """Allowlist strictly non-secret scalar telemetry attributes (never prompts, args, or tokens)."""
    out: dict[str, Any] = {}
    for key, val in attributes.items():
        if key not in _SAFE_ATTR_KEYS:
            continue
        if isinstance(val, (str, int, float, bool)) or val is None:
            out[key] = val[:120] if isinstance(val, str) else val
    return out


def _validate_langfuse_base_url(raw: str) -> Optional[str]:
    """Validate Langfuse base URL against SSRF, metadata IPs, embedded creds, and non-HTTPS schemes."""
    cleaned = (raw or "").strip().rstrip("/")
    if not cleaned or any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        return None
    parsed = urlparse(cleaned)
    if parsed.scheme != "https" or not parsed.hostname:
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    try:
        _ = parsed.port
    except ValueError:
        return None
    if is_blocked_metadata_url(cleaned):
        return None
    host = parsed.hostname.strip("[]").lower()
    if host in ("localhost", "localhost.localdomain") or host.endswith(".local") or host.endswith(".internal"):
        return None
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved or ip.is_unspecified:
            return None
    except ValueError:
        pass
    return cleaned


class SpanSink(Protocol):
    """Pluggable span sink invoked at turn, LLM step, and tool execution boundaries."""

    def span(self, name: str, attributes: dict[str, Any]): ...


class NoopSpanSink:
    """Default zero-allocation no-op sink."""

    @contextmanager
    def span(self, name: str, attributes: dict[str, Any]) -> Iterator[dict[str, Any]]:
        del name
        yield attributes


class StructuredLogSpanSink:
    """Emit one structured JSON log line per span when ``TINA_TELEMETRY_LOG=1``."""

    @contextmanager
    def span(self, name: str, attributes: dict[str, Any]) -> Iterator[dict[str, Any]]:
        t0 = time.monotonic()
        err_type: Optional[str] = None
        try:
            yield attributes
        except BaseException as exc:
            err_type = type(exc).__name__
            raise
        finally:
            duration_ms = round((time.monotonic() - t0) * 1000.0, 2)
            safe = _safe_attributes(attributes)
            # Compute final `ok` AFTER allowlist unpack so an exception always yields ok=False.
            record: dict[str, Any] = {
                **safe,
                "span": name,
                "duration_ms": duration_ms,
                "ok": err_type is None and attributes.get("ok", True) is not False,
            }
            if err_type:
                record["error_type"] = err_type
            logger.info("tina.span %s", json.dumps(record, ensure_ascii=False, sort_keys=True))


class _TraceBuffer:
    __slots__ = ("trace_id", "events")

    def __init__(self, trace_id: str) -> None:
        self.trace_id = trace_id
        self.events: list[dict[str, Any]] = []


_ACTIVE_SPAN_STACK: contextvars.ContextVar[tuple[tuple[str, str, _TraceBuffer], ...]] = contextvars.ContextVar(
    "tina_unified_span_stack", default=(),
)


class LangfuseSpanSink:
    """Zero-SDK fail-soft Langfuse ingestion sink (``/api/public/ingestion``).

    Buffers spans per turn and flushes ONE batch per root trace on a bounded daemon worker thread
    (reusing a pooled HTTP client) so telemetry never blocks streaming or eats into turn deadlines.
    Sends ONLY allowlisted scalar metadata — never prompts, tool args/outputs, or credentials.
    """

    def __init__(
        self,
        *,
        public_key: str,
        secret_key: str,
        base_url: str = "https://cloud.langfuse.com",
        http_transport: Optional[httpx.BaseTransport] = None,
        timeout_sec: float = 3.0,
        sync: bool = False,
        max_queue_size: int = 64,
    ) -> None:
        validated = _validate_langfuse_base_url(base_url)
        if not validated:
            raise ValueError("Langfuse base_url must be a valid public HTTPS URL.")
        self._public_key = public_key.strip()
        self._secret_key = secret_key.strip()
        self._base_url = validated
        self._http_transport = http_transport
        self._timeout_sec = max(0.5, min(5.0, float(timeout_sec)))
        self._sync = bool(sync)
        self._queue: queue.Queue[list[dict[str, Any]]] = queue.Queue(maxsize=max(1, int(max_queue_size)))
        self._client_lock = threading.Lock()
        self._client: Optional[httpx.Client] = None
        self._worker_lock = threading.Lock()
        self._worker_started = False

    def _auth_header(self) -> str:
        raw = f"{self._public_key}:{self._secret_key}".encode("utf-8")
        return "Basic " + base64.b64encode(raw).decode("ascii")

    def _get_client(self, url: str) -> httpx.Client:
        with self._client_lock:
            if self._client is None or self._client.is_closed:
                timeout = httpx.Timeout(self._timeout_sec, connect=min(2.0, self._timeout_sec))
                self._client = make_http_client(
                    timeout=timeout,
                    transport=self._http_transport,
                    target_url=url,
                )
            return self._client

    def _post_batch(self, events: list[dict[str, Any]]) -> None:
        if not events:
            return
        url = f"{self._base_url}/api/public/ingestion"
        try:
            client = self._get_client(url)
            resp = client.post(
                url,
                headers={
                    "Authorization": self._auth_header(),
                    "Content-Type": "application/json",
                },
                json={"batch": events},
            )
            if resp.status_code >= 400:
                logger.debug("Langfuse telemetry rejected with HTTP %s (non-fatal)", resp.status_code)
        except Exception:  # noqa: BLE001 — telemetry must never affect turn execution
            logger.debug("Langfuse telemetry export failed (non-fatal)")

    def _ensure_worker(self) -> None:
        if self._worker_started:
            return
        with self._worker_lock:
            if self._worker_started:
                return
            self._worker_started = True
            t = threading.Thread(target=self._drain_loop, name="tina-langfuse-telemetry", daemon=True)
            t.start()

    def _drain_loop(self) -> None:
        while True:
            batch = self._queue.get()
            try:
                self._post_batch(batch)
            finally:
                self._queue.task_done()

    def _enqueue_batch(self, events: list[dict[str, Any]]) -> None:
        if not events:
            return
        if self._sync:
            self._post_batch(events)
            return
        self._ensure_worker()
        try:
            self._queue.put_nowait(events)
        except queue.Full:
            logger.debug("Langfuse telemetry queue full; dropping batch")

    def flush(self, timeout: float = 2.0) -> bool:
        """Wait for queued telemetry batches to finish exporting (primarily for tests/shutdown)."""
        deadline = time.monotonic() + max(0.05, timeout)
        while self._queue.unfinished_tasks > 0 and time.monotonic() < deadline:
            time.sleep(0.01)
        return self._queue.unfinished_tasks == 0

    def close(self) -> None:
        with self._client_lock:
            if self._client is not None and not self._client.is_closed:
                try:
                    self._client.close()
                except Exception:  # noqa: BLE001
                    pass
            self._client = None

    @contextmanager
    def span(self, name: str, attributes: dict[str, Any]) -> Iterator[dict[str, Any]]:
        stack = _ACTIVE_SPAN_STACK.get()
        span_id = uuid4().hex
        if stack:
            trace_id, parent_id, buf = stack[-1]
            is_root = False
        else:
            trace_id = uuid4().hex
            parent_id = None
            buf = _TraceBuffer(trace_id=trace_id)
            is_root = True
        started_iso = datetime.now(timezone.utc).isoformat()
        t0 = time.monotonic()
        err_type: Optional[str] = None
        token = _ACTIVE_SPAN_STACK.set((*stack, (trace_id, span_id, buf)))
        try:
            yield attributes
        except BaseException as exc:
            err_type = type(exc).__name__
            raise
        finally:
            _ACTIVE_SPAN_STACK.reset(token)
            ended_iso = datetime.now(timezone.utc).isoformat()
            safe = _safe_attributes(attributes)
            failed = err_type is not None or attributes.get("ok") is False
            safe["ok"] = not failed
            safe["duration_ms"] = round((time.monotonic() - t0) * 1000.0, 2)
            if err_type:
                safe["error_type"] = err_type

            obs_type = "generation-create" if name == "unified.llm_step" else "span-create"
            body: dict[str, Any] = {
                "id": span_id,
                "traceId": trace_id,
                "name": name,
                "startTime": started_iso,
                "endTime": ended_iso,
                "metadata": safe,
                "level": "ERROR" if failed else "DEFAULT",
            }
            if parent_id:
                body["parentObservationId"] = parent_id
            if obs_type == "generation-create":
                if safe.get("model"):
                    body["model"] = safe["model"]
                usage = {
                    k: safe[k]
                    for k in ("input_tokens", "output_tokens")
                    if isinstance(safe.get(k), int) and not isinstance(safe.get(k), bool)
                }
                if usage:
                    body["usageDetails"] = {
                        "input": usage.get("input_tokens", 0),
                        "output": usage.get("output_tokens", 0),
                    }
            obs_event = {
                "id": uuid4().hex,
                "type": obs_type,
                "timestamp": ended_iso,
                "body": body,
            }
            if is_root:
                trace_event = {
                    "id": uuid4().hex,
                    "type": "trace-create",
                    "timestamp": started_iso,
                    "body": {
                        "id": trace_id,
                        "name": name,
                        "timestamp": started_iso,
                        "metadata": safe,
                    },
                }
                # Always emit trace-create + root span-create BEFORE child observations in one batch.
                batch = [trace_event, obs_event, *buf.events]
                if err_type != "GeneratorExit":
                    self._enqueue_batch(batch)
            else:
                buf.events.append(obs_event)


DEFAULT_SPAN_SINK = NoopSpanSink()


def span_sink_from_env() -> SpanSink:
    """Resolve optional observability sink from env vars (zero-overhead Noop by default)."""
    pk = (os.environ.get("LANGFUSE_PUBLIC_KEY") or "").strip()
    sk = (os.environ.get("LANGFUSE_SECRET_KEY") or "").strip()
    if pk and sk:
        base = (
            os.environ.get("LANGFUSE_BASE_URL")
            or os.environ.get("LANGFUSE_HOST")
            or "https://cloud.langfuse.com"
        ).strip()
        validated = _validate_langfuse_base_url(base)
        if validated:
            return LangfuseSpanSink(public_key=pk, secret_key=sk, base_url=validated)
    if (os.environ.get("TINA_TELEMETRY_LOG") or "").strip().lower() in ("1", "true", "yes"):
        return StructuredLogSpanSink()
    return DEFAULT_SPAN_SINK
