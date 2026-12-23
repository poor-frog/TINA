"""Standard OpenTelemetry setup for StrandsWorkspaceHarness with strict secret/PII scrubbing."""
from __future__ import annotations

import base64
import hashlib
import ipaddress
import logging
import os
from collections import deque
import contextvars
import threading
import time
from typing import Any, Iterable, Optional, Sequence
from urllib.parse import unquote, urlparse, urlsplit, urlunsplit

from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import (
    BatchSpanProcessor,
    ConsoleSpanExporter,
    SimpleSpanProcessor,
    SpanExporter,
    SpanExportResult,
)
from strands.telemetry import StrandsTelemetry

from llm.http_client import is_blocked_metadata_url, redact_secrets

logger = logging.getLogger("tina.strands.telemetry")

_REDACTED = "[REDACTED]"
_MAX_ATTR_STR_LEN = 240

# Attributes allowed verbatim (after secret redaction + length clamp). Every other attribute —
# especially raw prompt/response/tool payloads — is scrubbed to "[REDACTED]" before export.
_SAFE_ATTR_EXACT = frozenset({
    "gen_ai.system",
    "gen_ai.provider.name",
    "gen_ai.operation.name",
    "gen_ai.request.model",
    "gen_ai.response.model",
    "gen_ai.response.finish_reasons",
    "gen_ai.usage.input_tokens",
    "gen_ai.usage.output_tokens",
    "gen_ai.usage.total_tokens",
    "gen_ai.usage.cache_read_input_tokens",
    "gen_ai.usage.cache_creation_input_tokens",
    "gen_ai.agent.name",
    "gen_ai.agent.id",
    "gen_ai.tool.name",
    "gen_ai.tool.call.id",
    "gen_ai.tool.status",
    "session.id",
    "service.name",
    "tina.runner",
    "tina.dialect",
    "tina.provider",
    "tina.voice_sandbox",
    "tina.multiagent.mode",
    "tina.multiagent.node",
})

_SAFE_ATTR_PREFIXES = (
    "gen_ai.usage.",
    "tina.",
    "mcp.method.",
    "strands.event_loop.",
    "strands.multiagent.",
)

_SENSITIVE_ATTR_SUBSTRINGS = (
    "prompt",
    "message",
    "content",
    "argument",
    "result",
    "input",
    "output",
    "instruction",
    "secret",
    "token",
    "authorization",
    "cookie",
    "api_key",
    "password",
)

_INIT_LOCK = threading.Lock()
_TELEMETRY_PROVIDER: Optional[StrandsTelemetry] = None
_INITIALIZED_OTLP_KEYS: set[tuple[str, str, bool]] = set()
_MAX_ACTIVE_SECRETS = 256
_ACTIVE_SECRETS_LOCK = threading.Lock()
_ACTIVE_SECRETS_ORDER: deque[str] = deque()
_ACTIVE_SECRETS: set[str] = set()
_CUSTOM_EXPORTERS_LOCK = threading.Lock()
_CUSTOM_EXPORTERS_CV: contextvars.ContextVar[tuple[SpanExporter, ...]] = contextvars.ContextVar(
    "tina_strands_custom_exporters",
    default=(),
)
_CUSTOM_FANOUT_ATTACHED = False


class _CustomFanoutExporter(SpanExporter):
    """Forwards sanitized spans strictly to exporters attached in the current turn context."""

    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        targets = _CUSTOM_EXPORTERS_CV.get()
        for target in targets:
            try:
                target.export(spans)
            except Exception:  # noqa: BLE001 — test/debug exporter must never crash turn
                pass
        return SpanExportResult.SUCCESS

    def shutdown(self) -> None:
        return None

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        targets = _CUSTOM_EXPORTERS_CV.get()
        deadline = time.monotonic() + max(0.0, float(timeout_millis) / 1000.0)
        ok = True
        for target in targets:
            rem_ms = max(0, int((deadline - time.monotonic()) * 1000))
            if rem_ms <= 0:
                return False
            try:
                ok = target.force_flush(rem_ms) and ok
            except Exception:  # noqa: BLE001
                ok = False
        return ok


_CUSTOM_FANOUT = _CustomFanoutExporter()


class _AttachedExporterScope:
    def __init__(self, exporter: Optional[SpanExporter]) -> None:
        self._exporter = exporter
        self._token: Optional[contextvars.Token[tuple[SpanExporter, ...]]] = None

    def __enter__(self) -> None:
        if self._exporter is not None:
            cur = _CUSTOM_EXPORTERS_CV.get()
            self._token = _CUSTOM_EXPORTERS_CV.set((*cur, self._exporter))

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        del exc_type, exc, tb
        if self._token is not None:
            _CUSTOM_EXPORTERS_CV.reset(self._token)
            self._token = None


def attach_span_exporter(exporter: Optional[SpanExporter]) -> _AttachedExporterScope:
    """Context manager attaching a sanitized custom ``SpanExporter`` for the duration of one turn."""
    return _AttachedExporterScope(exporter)


def register_telemetry_secrets(secrets: Iterable[str]) -> None:
    """Register active turn secrets in a bounded ring so sanitizing export never grows unbounded."""
    with _ACTIVE_SECRETS_LOCK:
        for s in secrets:
            if isinstance(s, str) and len(s) >= 6 and s not in _ACTIVE_SECRETS:
                while len(_ACTIVE_SECRETS_ORDER) >= _MAX_ACTIVE_SECRETS:
                    oldest = _ACTIVE_SECRETS_ORDER.popleft()
                    _ACTIVE_SECRETS.discard(oldest)
                _ACTIVE_SECRETS_ORDER.append(s)
                _ACTIVE_SECRETS.add(s)


def _snapshot_secrets() -> tuple[str, ...]:
    with _ACTIVE_SECRETS_LOCK:
        return tuple(_ACTIVE_SECRETS)


def _is_safe_attr_key(key: str) -> bool:
    if key in _SAFE_ATTR_EXACT:
        return True
    lower = key.lower()
    if any(tok in lower for tok in _SENSITIVE_ATTR_SUBSTRINGS):
        # Allow pure numeric token-count counters like gen_ai.usage.input_tokens
        if lower.startswith("gen_ai.usage.") and lower.endswith("_tokens"):
            return True
        return False
    return any(key.startswith(prefix) for prefix in _SAFE_ATTR_PREFIXES)


def sanitize_span_attributes(
    attributes: Optional[dict[str, Any]],
    secrets: tuple[str, ...] = (),
) -> dict[str, Any]:
    """Keep only allowlisted non-secret scalar span metadata; scrub everything else."""
    if not attributes:
        return {}
    out: dict[str, Any] = {}
    for key, val in attributes.items():
        if not isinstance(key, str) or not _is_safe_attr_key(key):
            continue
        if isinstance(val, bool) or isinstance(val, (int, float)):
            out[key] = val
        elif isinstance(val, str):
            cleaned = redact_secrets(val, secrets) if secrets else val
            out[key] = cleaned[:_MAX_ATTR_STR_LEN]
        elif isinstance(val, (list, tuple)) and all(isinstance(x, (str, int, float, bool)) for x in val):
            out[key] = tuple(
                (redact_secrets(x, secrets) if secrets else x)[:_MAX_ATTR_STR_LEN] if isinstance(x, str) else x
                for x in val[:16]
            )
    return out


class _SanitizedSpanProxy:
    """Read-only proxy over ``ReadableSpan`` returning scrubbed attributes, status, and zero events."""

    def __init__(self, span: ReadableSpan, secrets: tuple[str, ...]) -> None:
        self._span = span
        self._attributes = sanitize_span_attributes(dict(span.attributes or {}), secrets)
        raw_status = getattr(span, "status", None)
        if raw_status is not None and getattr(raw_status, "description", None):
            from opentelemetry.trace import Status

            clean_desc = redact_secrets(str(raw_status.description), secrets) if secrets else str(raw_status.description)
            self._status = Status(status_code=raw_status.status_code, description=clean_desc[:_MAX_ATTR_STR_LEN])
        else:
            self._status = raw_status

    @property
    def status(self) -> Any:
        return self._status

    @property
    def attributes(self) -> dict[str, Any]:
        return self._attributes

    @property
    def events(self) -> tuple[Any, ...]:
        # Never export raw GenAI prompt/tool-content span events.
        return ()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._span, name)


class TinaSanitizingSpanExporter(SpanExporter):
    """Defense-in-depth wrapper around any OTel ``SpanExporter`` stripping prompts & secrets."""

    def __init__(self, inner: SpanExporter, *, extra_secrets: Iterable[str] = ()) -> None:
        self._inner = inner
        self._extra = tuple(s for s in extra_secrets if isinstance(s, str) and len(s) >= 6)

    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        secrets = tuple(dict.fromkeys((*_snapshot_secrets(), *self._extra)))
        sanitized = [_SanitizedSpanProxy(span, secrets) for span in spans]
        return self._inner.export(sanitized)  # type: ignore[arg-type]

    def shutdown(self) -> None:
        self._inner.shutdown()

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return self._inner.force_flush(timeout_millis)


def validate_otlp_endpoint(raw: str) -> Optional[str]:
    """Validate an OTLP HTTP endpoint against SSRF, metadata IPs, and non-HTTPS remotes.

    Allows loopback HTTP (``127.0.0.1`` / ``localhost``) strictly for an in-task AWS Distro for
    OpenTelemetry (ADOT) Fargate sidecar, and requires public HTTPS for all remote destinations.
    """
    cleaned = (raw or "").strip().rstrip("/")
    if not cleaned or any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        return None
    parsed = urlparse(cleaned)
    if not parsed.hostname or parsed.username is not None or parsed.password is not None:
        return None
    try:
        _ = parsed.port
    except ValueError:
        return None
    if is_blocked_metadata_url(cleaned):
        return None
    host = parsed.hostname.strip("[]").lower()
    if host in ("127.0.0.1", "localhost", "::1"):
        if parsed.scheme in ("http", "https"):
            return cleaned
        return None
    if parsed.scheme != "https":
        return None
    if host.endswith(".local") or host.endswith(".internal"):
        return None
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved or ip.is_unspecified:
            return None
    except ValueError:
        pass
    return cleaned


def resolve_otlp_config() -> tuple[Optional[str], dict[str, str]]:
    """Resolve OTLP endpoint + headers from ``OTEL_EXPORTER_OTLP_*`` or ``LANGFUSE_*`` env vars."""
    raw_traces_ep = (os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") or "").strip()
    raw_base_ep = (os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT") or "").strip()
    raw_ep = raw_traces_ep or raw_base_ep
    if raw_ep:
        validated = validate_otlp_endpoint(raw_ep)
        if not validated:
            logger.warning("Ignoring invalid or unsafe OTEL_EXPORTER_OTLP_ENDPOINT.")
            return None, {}
        headers: dict[str, str] = {}
        raw_headers = (os.environ.get("OTEL_EXPORTER_OTLP_HEADERS") or "").strip()
        for pair in raw_headers.split(","):
            if "=" not in pair:
                continue
            k, v = pair.split("=", 1)
            ks, raw_vs = k.strip(), v.strip()
            vs = unquote(raw_vs)
            if ks and vs:
                headers[ks] = vs
                if any(tok in ks.upper() for tok in ("AUTH", "KEY", "TOKEN", "SECRET")):
                    register_telemetry_secrets((raw_vs, vs))
        # Per OTel spec: signal-specific TRACES_ENDPOINT is used verbatim; base ENDPOINT appends /v1/traces.
        if raw_traces_ep:
            endpoint = validated
        else:
            parts = urlsplit(validated)
            path = parts.path.rstrip("/")
            if not path.endswith("/v1/traces"):
                path = f"{path}/v1/traces"
            endpoint = urlunsplit((parts.scheme, parts.netloc, path, parts.query, parts.fragment))
        return endpoint, headers

    pub = (os.environ.get("LANGFUSE_PUBLIC_KEY") or "").strip()
    sec = (os.environ.get("LANGFUSE_SECRET_KEY") or "").strip()
    if pub and sec:
        base_raw = (
            os.environ.get("LANGFUSE_BASE_URL")
            or os.environ.get("LANGFUSE_HOST")
            or "https://cloud.langfuse.com"
        ).strip()
        validated_base = validate_otlp_endpoint(base_raw)
        if not validated_base:
            logger.warning("Ignoring invalid or unsafe LANGFUSE_BASE_URL for OTLP export.")
            return None, {}
        token = base64.b64encode(f"{pub}:{sec}".encode("utf-8")).decode("ascii")
        register_telemetry_secrets((pub, sec, token))
        return f"{validated_base}/api/public/otel/v1/traces", {"Authorization": f"Basic {token}"}

    return None, {}


def ensure_redacted_semconv_env() -> None:
    """Enable Strands' built-in GenAI attribute redaction unless explicitly overridden."""
    current = (os.environ.get("OTEL_SEMCONV_STABILITY_OPT_IN") or "").strip()
    tokens = [t.strip() for t in current.split(",") if t.strip()]
    if not any(t.startswith("gen_ai_unredacted_attributes=") for t in tokens):
        tokens.append("gen_ai_unredacted_attributes=")
    if "gen_ai_latest_experimental" not in tokens:
        tokens.insert(0, "gen_ai_latest_experimental")
    os.environ["OTEL_SEMCONV_STABILITY_OPT_IN"] = ",".join(tokens)


def _ensure_global_telemetry() -> StrandsTelemetry:
    """Create and install a single global ``StrandsTelemetry`` tracer provider once per process."""
    global _TELEMETRY_PROVIDER, _CUSTOM_FANOUT_ATTACHED
    if _TELEMETRY_PROVIDER is None:
        from opentelemetry import trace as trace_api
        from strands.telemetry import tracer as strands_tracer

        existing = trace_api.get_tracer_provider()
        if isinstance(existing, TracerProvider):
            _TELEMETRY_PROVIDER = StrandsTelemetry(tracer_provider=existing)
        else:
            _TELEMETRY_PROVIDER = StrandsTelemetry()
        # Ensure Strands' cached Tracer picks up our freshly installed provider + redaction env.
        strands_tracer._tracer_instance = None  # noqa: SLF001
    if not _CUSTOM_FANOUT_ATTACHED:
        _TELEMETRY_PROVIDER.tracer_provider.add_span_processor(
            SimpleSpanProcessor(TinaSanitizingSpanExporter(_CUSTOM_FANOUT))
        )
        _CUSTOM_FANOUT_ATTACHED = True
    return _TELEMETRY_PROVIDER


def configure_strands_telemetry(
    *,
    custom_exporter: Optional[SpanExporter] = None,
    secrets: Iterable[str] = (),
) -> Optional[StrandsTelemetry]:
    """Configure Strands OpenTelemetry safely once per process (or on a dedicated test provider)."""
    register_telemetry_secrets(secrets)
    ensure_redacted_semconv_env()

    if custom_exporter is not None:
        with _INIT_LOCK:
            _ensure_global_telemetry()

    endpoint, headers = resolve_otlp_config()
    console_on = (os.environ.get("TINA_TELEMETRY_LOG") or "").strip().lower() in ("1", "true", "yes")
    if not endpoint and not console_on:
        return _TELEMETRY_PROVIDER if custom_exporter is not None else None

    hdr_digest = hashlib.sha256(
        "\n".join(f"{k}={headers[k]}" for k in sorted(headers.keys())).encode("utf-8")
    ).hexdigest()[:16]
    key = (endpoint or "", hdr_digest, console_on)
    with _INIT_LOCK:
        if key in _INITIALIZED_OTLP_KEYS:
            return _TELEMETRY_PROVIDER
        telemetry = _ensure_global_telemetry()
        if endpoint:
            from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

            raw_otlp = OTLPSpanExporter(endpoint=endpoint, headers=headers, timeout=5)
            telemetry.tracer_provider.add_span_processor(
                BatchSpanProcessor(TinaSanitizingSpanExporter(raw_otlp, extra_secrets=secrets))
            )
        if console_on:
            telemetry.tracer_provider.add_span_processor(
                SimpleSpanProcessor(TinaSanitizingSpanExporter(ConsoleSpanExporter(), extra_secrets=secrets))
            )
        _INITIALIZED_OTLP_KEYS.add(key)
        return telemetry


def force_flush_strands_telemetry(timeout_millis: int = 1500) -> bool:
    """Best-effort OTel flush at turn end so short-lived Fargate workers never drop final spans."""
    provider = _TELEMETRY_PROVIDER
    if provider is None:
        return True
    try:
        return bool(provider.tracer_provider.force_flush(timeout_millis))
    except Exception:  # noqa: BLE001 — telemetry must never crash a completed turn
        return False
