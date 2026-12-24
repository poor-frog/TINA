"""errors.py — provider-neutral failure taxonomy + the auth fail-loud machinery (WS1).

A 401 from a model provider (a key sent to the wrong endpoint) used to surface as a generic
"model inference failed" — the operator was never told the token and the endpoint disagreed. The
signature detector, the provider-host resolver, the boot preflight, and the two UnitEvent builders
live HERE so every adapter and every consumer shares one vocabulary. Event shapes are FROZEN — the
terminal reducer and the SSE relay consume them field-for-field.
"""
from __future__ import annotations

import os
import re
import subprocess

import httpx


class LLMError(Exception):
    """A completion/harness call failed for a non-auth reason (HTTP 5xx, bad payload, transport)."""

    def __init__(self, *args, status_code: int | None = None):
        super().__init__(*args)
        self.status_code = status_code


class LLMConfigError(LLMError):
    """The provider is not configured (missing base URL / model / unknown registry key) — fail loud
    with the exact env var to set, never limp into a confusing downstream error."""


class LLMAuthError(LLMError):
    """The provider rejected the credential (401/403) — surfaced distinctly so the operator sees the
    token/endpoint mismatch instead of a generic model error."""


class LLMStructuredOutputUnsupported(LLMError):
    """The endpoint explicitly rejected the structured-output request parameter."""


class LLMResponseError(LLMError):
    """The provider returned a malformed completion envelope."""


MODEL_REQUEST_FAILURE_CODES = frozenset({
    'auth', 'configuration', 'rate_limit', 'request_rejected', 'timeout',
    'http_error', 'transport', 'malformed_response', 'unknown',
})


def http_status_code(exc: Exception, *, include_cause: bool = False) -> int | None:
    """Return the first valid HTTP error status (400-599) without reading exception messages."""
    chain = (exc, exc.__cause__) if include_cause and exc.__cause__ is not None else (exc,)
    for item in chain:
        for candidate in (getattr(item, 'status_code', None), getattr(getattr(item, 'response', None), 'status_code', None)):
            if type(candidate) is int and 400 <= candidate <= 599:
                return candidate
    return None


def model_request_failure(exc: Exception) -> dict[str, str | int]:
    """Describe completion failures without inspecting exception messages or response bodies."""
    status = http_status_code(exc)
    if status is not None:
        code = completion_failure_code(exc)
        return {'failure_code': 'http_error' if code == 'unavailable' else code, 'http_status': status}
    if isinstance(exc, LLMResponseError):
        return {'failure_code': 'malformed_response'}
    code = completion_failure_code(exc)
    if code in ('auth', 'configuration', 'timeout'):
        return {'failure_code': code}
    if isinstance(exc, httpx.RequestError) or isinstance(exc.__cause__, httpx.RequestError):
        return {'failure_code': 'transport'}
    return {'failure_code': 'unknown'}


def structured_output_unsupported(response: httpx.Response, parameter: str) -> bool:
    if response.status_code not in (400, 422):
        return False
    try:
        payload = response.json()
    except (ValueError, AttributeError):
        return False
    if isinstance(payload, list) and payload and isinstance(payload[0], dict):
        error = payload[0].get('error', {})
    elif isinstance(payload, dict):
        error = payload.get('error', {})
    else:
        return False
    if not isinstance(error, dict):
        return False
    code = error.get('code')
    param = error.get('param')
    if (code in ('unsupported_parameter', 'unsupported_value')
            and isinstance(param, str)
            and (param == parameter or param.startswith(parameter + '.'))):
        return True
    if parameter != 'response_format' or code == 'invalid_json_schema':
        return False
    msg = (error.get('message') or '').lower() if isinstance(error.get('message'), str) else ''
    if not msg:
        return False
    # Gemini OpenAI-compat returns INVALID_ARGUMENT (often wrapped in a 1-element list) when rejecting
    # JSON Schema keywords such as additionalProperties, nullable unions, or strict response_format.
    if error.get('status') == 'INVALID_ARGUMENT' and any(
        token in msg for token in ('response_format', 'response_schema', 'json_schema', 'additionalproperties', 'schema', 'strict')
    ):
        return True
    # Groq and other OpenAI-compat endpoints return invalid_request_error when a model does not support
    # strict json_schema / structured outputs.
    if error.get('type') == 'invalid_request_error' and any(
        token in msg for token in ('response_format', 'response format', 'json_schema', 'structured output')
    ) and any(
        cue in msg for cue in ('not support', 'unsupported', 'does not support', 'only supported', 'not allowed')
    ):
        return True
    return False


def completion_failure_code(exc: Exception) -> str:
    """Classify typed failures only. Never infer status from model/provider text."""
    if isinstance(exc, LLMAuthError):
        return 'auth'
    if isinstance(exc, LLMConfigError):
        return 'configuration'
    status = getattr(exc, 'status_code', None)
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
    if status in (401, 403):
        return 'auth'
    if status == 429:
        return 'rate_limit'
    if status == 404:
        return 'configuration'
    if status in (400, 422):
        return 'request_rejected'
    if status in (408, 504):
        return 'timeout'
    if status is not None:
        return 'unavailable'
    if isinstance(exc, (TimeoutError, httpx.TimeoutException, subprocess.TimeoutExpired)):
        return 'timeout'
    if isinstance(exc, ValueError):
        return 'invalid_translation'
    if exc.__cause__ is not None and isinstance(exc.__cause__, Exception):
        # Adapters wrap typed transport/parse errors while retaining their cause.
        cause = exc.__cause__
        if isinstance(cause, (TimeoutError, httpx.TimeoutException, subprocess.TimeoutExpired, ValueError)):
            return completion_failure_code(cause)
    return 'unavailable'


PROVIDER_FALLBACK_MARKER = "TINA_PROVIDER_FALLBACK_ELIGIBLE:"


def provider_fallback_reason(exc: Exception) -> str | None:
    """Return 'auth' or 'rate_limit' when an external provider error should fall back to Bedrock."""
    fallback = getattr(exc, "fallback_reason", None)
    if fallback in ("auth", "rate_limit"):
        return fallback
    code = completion_failure_code(exc)
    return code if code in ("auth", "rate_limit") else None


def emit_provider_fallback_marker(exc: Exception) -> str | None:
    """Write a secret-free stderr marker line for local/voice subprocess fallback on 401/403/429."""
    reason = provider_fallback_reason(exc)
    if reason is not None:
        try:
            os.write(2, f"{PROVIDER_FALLBACK_MARKER}{reason}\n".encode("ascii"))
        except OSError:
            pass
    return reason


# Substrings that mark a provider authentication failure in provider/CLI output.
_AUTH_SIGNATURE_RE = re.compile(
    r"\b401\b"
    r"|unauthorized"
    r"|invalid[ _-]*bearer"
    r"|invalid[ _-]*(?:x-)?api[ _-]*key"
    r"|authentication[ _-]*error"
    r"|no auth credentials"
    r"|user not found"  # OpenRouter's 401 body for a bad key
    r"|not[ _-]*logged[ _-]*in"  # claude CLI: subscription credential absent or expired
    r"|please run /login",  # the claude CLI's remediation line for the same failure
    re.IGNORECASE,
)


def looks_like_auth_failure(text: object) -> bool:
    """True if a blob of provider/CLI output carries an authentication-failure signature (401/
    Unauthorized/invalid bearer/invalid api key/authentication_error). Used to upgrade a generic
    model error into a distinct, actionable auth-error."""
    if not text:
        return False
    return bool(_AUTH_SIGNATURE_RE.search(str(text)))


def provider_host(base_url: str | None = None) -> str:
    """The host the credential is being sent to, for the auth-error hint. Resolution order:
    explicit arg → ``TINA_LLM_BASE_URL`` (the completion provider) → ``ANTHROPIC_BASE_URL`` (the
    claude-code harness) → ``"unknown"``."""
    raw = base_url if base_url is not None else (
        os.environ.get("TINA_LLM_BASE_URL") or os.environ.get("ANTHROPIC_BASE_URL", "")
    )
    raw = (raw or "").strip()
    if not raw:
        return "unknown"
    from urllib.parse import urlparse

    host = urlparse(raw).netloc or urlparse(raw).path  # bare host (no scheme) lands in .path
    return host.strip("/") or raw


def auth_error_event(detail: object, *, model: str | None, stage: str) -> dict:
    """A DISTINCT auth-error event (NOT the generic model-error): names the provider host and tells
    the operator to reconcile the endpoint with the credential. Shape is frozen:
    ``{"type":"auth-error","error":{stage,model,provider_host,hint,message}}``."""
    host = provider_host()
    text = " ".join(str(detail or "provider rejected the token").split())
    return {
        "type": "auth-error",
        "error": {
            "stage": stage,
            "model": model or "",
            "provider_host": host,
            "hint": (
                f"provider {host} returned an auth failure (401) — token/endpoint mismatch; "
                "check TINA_LLM_BASE_URL vs TINA_LLM_API_KEY (completions) or ANTHROPIC_BASE_URL "
                "vs ANTHROPIC_AUTH_TOKEN (the claude-code runner) — an sk-or- token must go to "
                "openrouter.ai, an sk-ant- token to api.anthropic.com"
            ),
            "message": text[:600],
        },
    }


def model_error_event(message: object, *, model: str | None, stage: str) -> dict:
    """The generic model-failure event. Shape is frozen:
    ``{"type":"model-error","error":{stage,model,message}}``."""
    text = " ".join(str(message or "model inference failed").split())
    return {"type": "model-error", "error": {"stage": stage, "model": model or "", "message": text[:600]}}


def _mismatch(tok: str, host: str, *, key_var: str, url_var: str) -> str | None:
    """The known-bad prefix/host combinations. Conservative by design: only fires on a pair that
    WILL 401, never nags on a legitimate custom gateway."""
    is_openrouter_host = "openrouter.ai" in host
    is_anthropic_host = "api.anthropic.com" in host
    if tok.startswith("sk-or-") and is_anthropic_host:
        return (
            f"PROVIDER MISMATCH: {key_var} looks like an OpenRouter key (sk-or-…) but "
            f"{url_var} points at {host} — this will 401. Point the base_url at openrouter.ai/api "
            "or supply an Anthropic (sk-ant-…) token."
        )
    if tok.startswith("sk-ant-") and is_openrouter_host:
        return (
            f"PROVIDER MISMATCH: {key_var} looks like an Anthropic key (sk-ant-…) but "
            f"{url_var} points at {host} — this will 401. Point the base_url at api.anthropic.com "
            "or supply an OpenRouter (sk-or-…) token."
        )
    return None


def preflight_provider_guard(*, base_url: str | None = None, token: str | None = None) -> str | None:
    """Cheap boot guard: if a credential PREFIX and its base-url HOST obviously disagree, return a
    loud warning string (the caller logs it). Judges the completion pair (``TINA_LLM_API_KEY`` /
    ``TINA_LLM_BASE_URL``) first, then the claude-code pair (``ANTHROPIC_AUTH_TOKEN`` /
    ``ANTHROPIC_BASE_URL``). Explicit kwargs judge just that one pair (back-compat with callers
    that pass them). Returns None when consistent or unjudgeable."""
    if base_url is not None or token is not None:
        tok = (token if token is not None else os.environ.get("ANTHROPIC_AUTH_TOKEN", "")) or ""
        url = base_url if base_url is not None else os.environ.get("ANTHROPIC_BASE_URL", "")
        return _mismatch(tok.strip(), provider_host(url).lower(),
                         key_var="ANTHROPIC_AUTH_TOKEN", url_var="ANTHROPIC_BASE_URL")
    llm_key = (os.environ.get("TINA_LLM_API_KEY") or "").strip()
    llm_url = (os.environ.get("TINA_LLM_BASE_URL") or "").strip()
    if llm_key and llm_url:
        warn = _mismatch(llm_key, provider_host(llm_url).lower(),
                         key_var="TINA_LLM_API_KEY", url_var="TINA_LLM_BASE_URL")
        if warn:
            return warn
    tok = (os.environ.get("ANTHROPIC_AUTH_TOKEN") or "").strip()
    ant_url = os.environ.get("ANTHROPIC_BASE_URL", "")
    return _mismatch(tok, provider_host(ant_url).lower(),
                     key_var="ANTHROPIC_AUTH_TOKEN", url_var="ANTHROPIC_BASE_URL")
