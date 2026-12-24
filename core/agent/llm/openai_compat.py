"""openai_compat.py — the DEFAULT CompletionPort adapter: any OpenAI-compatible endpoint.

One dialect covers nearly every provider — OpenRouter, Ollama, vLLM, LM Studio, OpenAI itself, and
most gateways all speak ``POST {base}/chat/completions``. Raw httpx, no vendor SDK: the request is
~10 lines and a pinned SDK would be a heavier supply-chain surface than the protocol itself.

Config (constructor args win over env): ``TINA_LLM_BASE_URL`` (required — e.g.
``https://openrouter.ai/api/v1``, ``http://ollama:11434/v1``; falls back to ``ANTHROPIC_BASE_URL``
for deployments that already point one at a multi-protocol gateway), ``TINA_LLM_API_KEY`` (falls
back ``ANTHROPIC_AUTH_TOKEN`` → ``ANTHROPIC_API_KEY``; optional — local runtimes need none),
``TINA_LLM_MODEL`` (the deployment-default model).
"""
from __future__ import annotations

import os
import math
import threading
from typing import Optional
from urllib.parse import urlsplit

import httpx

from llm.errors import (LLMAuthError, LLMConfigError, LLMError, LLMResponseError,
                        LLMStructuredOutputUnsupported, structured_output_unsupported)
from llm.ports import CompletionResult


_UNSUPPORTED_NO_THINK: set[tuple[str, str]] = set()
_UNSUPPORTED_NO_THINK_LOCK = threading.Lock()
_MAX_UNSUPPORTED_NO_THINK = 256
_NO_THINK_REJECT_TERMS = (
    "thinking", "reasoning", "reasoning_effort", "chat_template_kwargs",
    "extra_body", "unrecognized", "unknown", "unexpected", "additional properties",
)


def _host_matches(host: str, domain: str) -> bool:
    return host == domain or host.endswith("." + domain)


def _no_thinking_hint(base_url: str, model: str) -> dict:
    """Provider-specific payload fields that disable hidden thinking tokens (Cicada shape() pattern)."""
    host = (urlsplit(base_url).hostname or "").rstrip(".").lower()
    low_model = (model or "").lower()
    if _host_matches(host, "ant-ling.com"):
        return {"thinking": {"type": "disabled"}}
    if _host_matches(host, "openrouter.ai") or _host_matches(host, "zenmux.ai"):
        return {"reasoning": {"enabled": False}}
    if _host_matches(host, "groq.com"):
        if "gpt-oss" in low_model:
            return {"reasoning_effort": "low"}
        if "qwen" in low_model:
            return {"reasoning_effort": "none"}
        return {}
    if _host_matches(host, "openai.com"):
        if any(tok in low_model for tok in ("gpt-5", "gpt-6", "o1", "o3", "o4")):
            return {"reasoning_effort": "low"}
        return {}
    if _host_matches(host, "generativelanguage.googleapis.com"):
        if "gemini-2.5-flash" in low_model:
            return {"reasoning_effort": "none"}
        if any(tok in low_model for tok in ("gemini-2.5-pro", "gemini-3", "gemini-4")):
            return {"reasoning_effort": "low"}
        return {}
    return {"chat_template_kwargs": {"enable_thinking": False}}


class OpenAICompatCompletion:
    name = "openai-compat"

    def __init__(self, *, base_url: Optional[str] = None, api_key: Optional[str] = None,
                 model: Optional[str] = None, timeout: float = 120.0,
                 transport: Optional[httpx.BaseTransport] = None,
                 client: Optional[httpx.Client] = None,
                 temperature: Optional[float] = None,
                 max_tokens: Optional[int] = None,
                 reasoning_effort: Optional[str] = None,
                 disable_thinking: bool = False) -> None:
        self._base = (base_url or os.environ.get("TINA_LLM_BASE_URL")
                      or os.environ.get("ANTHROPIC_BASE_URL") or "").rstrip("/")
        self._key = (api_key or os.environ.get("TINA_LLM_API_KEY")
                     or os.environ.get("ANTHROPIC_AUTH_TOKEN")
                     or os.environ.get("ANTHROPIC_API_KEY") or "")
        self._model = model or os.environ.get("TINA_LLM_MODEL") or ""
        self._owns_client = client is None
        self._timeout = timeout
        self._client = client if client is not None else httpx.Client(timeout=timeout, transport=transport)
        self._temperature = temperature
        self._max_tokens = max_tokens
        self._reasoning_effort = reasoning_effort
        self._disable_thinking = bool(disable_thinking)

    def complete(self, prompt: str, *, system: Optional[str] = None,
                 model: Optional[str] = None, response_schema: Optional[dict] = None) -> CompletionResult:
        return self._complete(prompt, system=system, model=model, schema=response_schema,
                              schema_name="structured_completion")

    def complete_structured(self, prompt: str, *, system: str, schema: dict) -> CompletionResult:
        return self._complete(prompt, system=system, schema=schema)

    def _complete(self, prompt: str, *, system: Optional[str] = None,
                  model: Optional[str] = None, schema: dict | None = None, schema_name: str = "tina_voice") -> CompletionResult:
        target = (model or "").strip() or self._model
        if not self._base:
            raise LLMConfigError(
                "no completion endpoint: set TINA_LLM_BASE_URL (e.g. https://openrouter.ai/api/v1, "
                "http://ollama:11434/v1) — the openai-compat provider has no default host"
            )
        if not target:
            raise LLMConfigError(
                "no model: set TINA_LLM_MODEL (deployment default) or a model in the workspace's "
                "agents/meeting.md"
            )
        messages = ([{"role": "system", "content": system}] if system else [])
        messages.append({"role": "user", "content": prompt})
        headers = {"Authorization": f"Bearer {self._key}"} if self._key else {}
        if self._max_tokens is not None:
            max_tokens = self._max_tokens
        else:
            try:
                max_tokens = int(os.environ.get("TINA_LLM_MAX_TOKENS", "4096"))
            except ValueError:
                max_tokens = 4096
        payload: dict = {"model": target, "messages": messages, "max_tokens": max_tokens}
        if self._temperature is not None:
            payload["temperature"] = self._temperature
        applied_hint: dict = {}
        if self._reasoning_effort:
            payload["reasoning_effort"] = self._reasoning_effort
        elif self._disable_thinking:
            hint_key = (self._base, target)
            with _UNSUPPORTED_NO_THINK_LOCK:
                hint_blocked = hint_key in _UNSUPPORTED_NO_THINK
            if not hint_blocked:
                applied_hint = _no_thinking_hint(self._base, target)
                payload.update(applied_hint)
        if schema is not None:
            payload['response_format'] = {'type': 'json_schema', 'json_schema': {
                'name': schema_name, 'strict': True, 'schema': schema}}
        try:
            r = self._client.post(f"{self._base}/chat/completions",
                                  json=payload, headers=headers, timeout=self._timeout)
        except httpx.HTTPError as exc:
            detail = str(exc).replace(self._key, "[redacted]") if self._key else str(exc)
            raise LLMError(f"completion transport failure against {self._base}: {detail}") from exc
        if applied_hint and r.status_code in (400, 422):
            low_err = (r.text or "").lower()
            if any(term in low_err for term in _NO_THINK_REJECT_TERMS):
                with _UNSUPPORTED_NO_THINK_LOCK:
                    if len(_UNSUPPORTED_NO_THINK) >= _MAX_UNSUPPORTED_NO_THINK:
                        _UNSUPPORTED_NO_THINK.clear()
                    _UNSUPPORTED_NO_THINK.add((self._base, target))
                for k in applied_hint:
                    payload.pop(k, None)
                try:
                    r = self._client.post(f"{self._base}/chat/completions",
                                          json=payload, headers=headers, timeout=self._timeout)
                except httpx.HTTPError as exc:
                    detail = str(exc).replace(self._key, "[redacted]") if self._key else str(exc)
                    raise LLMError(f"completion transport failure against {self._base}: {detail}") from exc
        if schema is not None and structured_output_unsupported(r, 'response_format'):
            raise LLMStructuredOutputUnsupported('Structured output is unsupported')
        if r.status_code in (401, 403):
            detail = r.text.replace(self._key, "[redacted]") if self._key else r.text
            raise LLMAuthError(f"{r.status_code} from {self._base}: {detail[:300]}", status_code=r.status_code)
        if r.status_code >= 400:
            detail = r.text.replace(self._key, "[redacted]") if self._key else r.text
            raise LLMError(f"{r.status_code} from {self._base}: {detail[:300]}", status_code=r.status_code)
        try:
            body = r.json()
            content = body['choices'][0]['message'].get('content')
            if content is not None and not isinstance(content, str):
                raise TypeError('Expected completion text')
            text = content or ''
        except (ValueError, AttributeError, KeyError, IndexError, TypeError) as exc:
            raise LLMResponseError('Malformed completion payload') from exc
        usage = body.get('usage') or {}
        usage = usage if isinstance(usage, dict) else {}
        cached = usage.get('prompt_tokens_details') or {}
        cached = cached if isinstance(cached, dict) else {}
        count = lambda v: v if type(v) is int and v >= 0 else None
        # Compatible providers such as Groq report these usage durations in seconds.
        timings = {target: usage[key]*1000 for key, target in (('queue_time', 'queue_ms'),
            ('prompt_time', 'prefill_ms'), ('completion_time', 'generation_ms'))
            if type(usage.get(key)) in (int, float) and math.isfinite(usage[key]) and usage[key] >= 0}
        return CompletionResult(text=str(text), model=target, usage={
            'input_tokens': count(usage.get('prompt_tokens')), 'output_tokens': count(usage.get('completion_tokens')),
            'cache_read_tokens': count(cached.get('cached_tokens')), 'provider_timings': timings})
