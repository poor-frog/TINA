"""Strands Model provider factory + ``TransportBridgeModel`` for ChatGPT Plan OAuth & offline tests.

Uses official Strands SDK model providers in production:
- ``BedrockModel`` (AWS Bedrock IAM Task Role / API key, native prompt & tool caching)
- ``AnthropicModel`` (Anthropic API & DeepSeek Anthropic-compatible endpoint)
- ``GeminiModel`` (Google Gemini API)
- ``OpenAIModel`` (OpenAI API, Groq, Custom OpenAI-compatible gateways — no litellm)
And uses ``TransportBridgeModel`` (a compliant ``strands.models.Model`` subclass) for:
- ``chatgpt-plan`` OAuth (custom ``openai-responses`` auth flow not shipped in Strands)
- Offline wire-level conformance tests injecting ``transport_factory`` / ``http_transport`` / ``bedrock_client_factory``
"""
from __future__ import annotations

import asyncio
import base64
from dataclasses import replace
import json
import os
import queue
import threading
import time
from typing import Any, AsyncGenerator, AsyncIterable, Callable, Optional, Type, TypeVar

from botocore.config import Config as BotocoreConfig
import httpx
from pydantic import BaseModel
from strands.models import BedrockModel, Model
from strands.models.model import CacheConfig, ModelInfo, ModelLimits
from strands.models.anthropic import AnthropicModel
from strands.models.gemini import GeminiModel
from strands.models.openai import OpenAIModel
from strands.models.openai_responses import OpenAIResponsesModel
from strands.retry import ExponentialBackoff, ModelRetryStrategy, RetryDecision
from strands.types.content import Message
from strands.types.exceptions import (
    ContextWindowOverflowException,
    ModelNetworkException,
    ModelThrottledException,
)
from strands.types.streaming import StreamEvent
from strands.types.tools import ToolSpec

from llm.citations import safe_web_source
from llm.errors import LLMAuthError, LLMConfigError, LLMError, LLMStructuredOutputUnsupported
from llm.http_client import USER_AGENT, redact_secrets
from llm.ports import schema_system
from llm.strands_harness.governance import SharedTurnGovernance
from llm.unified.transports import StreamingToolTransport, transport_for_dialect
from llm.unified.types import (
    CanonicalMessage,
    StepComplete,
    TextDelta,
    ThinkingDelta,
    ThinkingPart,
    ThinkingTextDelta,
    ToolCallComplete,
    ToolCallPart,
    ToolResultPart,
    ToolSchema,
    TransportConfig,
)

T = TypeVar("T", bound=BaseModel)

_DEFAULT_CONTEXT_WINDOW_LIMIT = 128_000
_MIN_CONFIGURED_CONTEXT_WINDOW = 1_000
_DEFAULT_PROVIDER_HTTP_TIMEOUT_SEC = 120.0
_DEFAULT_RETRY_MAX_ATTEMPTS = 3
_DEFAULT_RETRY_BASE_DELAY_SEC = 1.5
_DEFAULT_RETRY_MAX_DELAY_SEC = 8.0
_THROTTLE_STATUS_CODES = frozenset({429, 503, 529})
_TRANSIENT_HTTP_STATUS_CODES = frozenset({408, 500, 502, 504})
_SDK_TIMEOUT_ERRORS: tuple[type[BaseException], ...] = (TimeoutError, httpx.TimeoutException)
try:
    from anthropic import APITimeoutError as _AnthropicTimeoutError

    _SDK_TIMEOUT_ERRORS = (*_SDK_TIMEOUT_ERRORS, _AnthropicTimeoutError)
except ImportError:
    pass
try:
    from openai import APITimeoutError as _OpenAITimeoutError

    _SDK_TIMEOUT_ERRORS = (*_SDK_TIMEOUT_ERRORS, _OpenAITimeoutError)
except ImportError:
    pass
_TRANSIENT_ERROR_MARKERS = (
    "deadline_exceeded",
    "deadline expired",
    "gateway timeout",
    "bad gateway",
    "connection reset",
    "timed out",
)
_THROTTLE_MARKERS = (
    "throttl",
    "rate limit",
    "rate_limit",
    "too many requests",
    "overloaded",
    "resource_exhausted",
    "service unavailable",
    "temporarily unavailable",
)
_OVERFLOW_MARKERS = (
    "context_length_exceeded",
    "maximum context length",
    "input is too long",
    "prompt is too long",
    "too many tokens",
    "exceeds the maximum number of tokens",
    "context window",
    "input tokens exceed",
    "max_tokens_exceeded",
)


def resolve_context_window_limit(
    model_id: str,
    dialect: str = "",
    *,
    inner_limit: Optional[int] = None,
) -> int:
    """Resolve accurate context window token limit for proactive compression & utilization tracking."""
    raw_override = (os.environ.get("TINA_STRANDS_CONTEXT_WINDOW") or "").strip()
    if raw_override:
        try:
            parsed = int(raw_override)
            if parsed >= _MIN_CONFIGURED_CONTEXT_WINDOW:
                return parsed
        except ValueError:
            pass
    if isinstance(inner_limit, int) and inner_limit >= _MIN_CONFIGURED_CONTEXT_WINDOW:
        return inner_limit

    mid = (model_id or "").strip().lower()
    dl = (dialect or "").strip().lower()
    if "gemini-2" in mid or "gemini-3" in mid or dl == "gemini":
        return 1_000_000
    if "deepseek" in mid:
        return 128_000
    if "claude" in mid or dl == "anthropic":
        return 200_000
    if "gpt-4.1" in mid:
        return 1_000_000
    if "gpt-5" in mid:
        return 400_000
    if any(tok in mid for tok in ("gpt-4o", "o1", "o3", "o4", "deepseek", "qwen", "llama", "nova")):
        return 128_000
    return _DEFAULT_CONTEXT_WINDOW_LIMIT


def _is_context_overflow_error(exc: BaseException) -> bool:
    if isinstance(exc, ContextWindowOverflowException):
        return True
    msg = str(exc or "").lower()
    return any(marker in msg for marker in _OVERFLOW_MARKERS)


def _extract_http_status(exc: BaseException) -> Optional[int]:
    """Extract an HTTP status code across Anthropic, OpenAI, Gemini, httpx, and botocore exceptions."""
    for attr in ("status_code", "http_status", "code"):
        val = getattr(exc, attr, None)
        if isinstance(val, int) and not isinstance(val, bool) and 100 <= val <= 599:
            return val
    resp = getattr(exc, "response", None)
    if resp is not None:
        if isinstance(resp, dict):
            meta = resp.get("ResponseMetadata")
            if isinstance(meta, dict):
                code = meta.get("HTTPStatusCode")
                if isinstance(code, int) and not isinstance(code, bool) and 100 <= code <= 599:
                    return code
        else:
            code = getattr(resp, "status_code", None)
            if isinstance(code, int) and not isinstance(code, bool) and 100 <= code <= 599:
                return code
    return None


def _is_throttle_error(exc: BaseException, status: Optional[int]) -> bool:
    if isinstance(exc, ModelThrottledException):
        return True
    if status in _THROTTLE_STATUS_CODES:
        return True
    msg = str(exc or "").lower()
    return any(marker in msg for marker in _THROTTLE_MARKERS)


def _is_transient_network_error(exc: BaseException, status: Optional[int] = None) -> bool:
    if isinstance(exc, ModelNetworkException):
        return True
    if status in _TRANSIENT_HTTP_STATUS_CODES:
        return True
    if isinstance(
        exc,
        (
            httpx.TimeoutException,
            httpx.ConnectError,
            httpx.RemoteProtocolError,
            httpx.ReadError,
            ConnectionError,
            BrokenPipeError,
            TimeoutError,
        ),
    ):
        return True
    msg = str(exc or "").lower()
    return any(marker in msg for marker in _TRANSIENT_ERROR_MARKERS)


def _make_network_exception(message: str, status: Optional[int] = None) -> ModelNetworkException:
    err = ModelNetworkException(message)
    if isinstance(status, int) and not isinstance(status, bool):
        setattr(err, "status_code", status)
    return err


class TinaModelRetryStrategy(ModelRetryStrategy):
    """Deadline- and cancellation-aware Strands ``ModelRetryStrategy`` bounded for chat turns.

    Each Strands ``Agent`` MUST receive its own fresh instance (Strands tracks per-invocation retry
    state on the strategy object).
    """

    def __init__(
        self,
        gov: SharedTurnGovernance,
        *,
        max_attempts: int = _DEFAULT_RETRY_MAX_ATTEMPTS,
        base_delay: float = _DEFAULT_RETRY_BASE_DELAY_SEC,
        max_delay: float = _DEFAULT_RETRY_MAX_DELAY_SEC,
        min_headroom_sec: float = 2.0,
    ) -> None:
        super().__init__(
            max_attempts=max(1, int(max_attempts)),
            backoff=ExponentialBackoff(
                base_delay=max(0.05, float(base_delay)),
                max_delay=max(0.1, float(max_delay)),
                jitter="full",
            ),
        )
        self._gov = gov
        self._min_headroom_sec = max(2.0, float(min_headroom_sec))

    async def compute_retry_decision(self, event: Any) -> RetryDecision:
        if self._gov.cancelled:
            return RetryDecision(retry=False)
        decision = await super().compute_retry_decision(event)
        if not decision.retry or decision.wait is None:
            return decision
        remaining = self._gov.remaining_sec()
        if remaining <= decision.wait + self._min_headroom_sec:
            return RetryDecision(retry=False)
        return decision


def build_retry_strategy(
    gov: SharedTurnGovernance,
    *,
    request_timeout_sec: Optional[float] = None,
) -> TinaModelRetryStrategy:
    """Create a fresh deadline-bounded retry strategy for one Strands ``Agent``."""
    headroom = max(2.0, float(request_timeout_sec)) if request_timeout_sec is not None else 2.0
    return TinaModelRetryStrategy(gov, min_headroom_sec=headroom)


def _strands_messages_to_canonical(
    messages: list[Message],
    *,
    dialect: str,
    prior_thinking_by_idx: Optional[dict[int, tuple[ThinkingPart, ...]]] = None,
    compressed: bool = False,
    call_provider_meta: Optional[dict[str, dict[str, Any]]] = None,
) -> list[CanonicalMessage]:
    """Translate Strands ``Message`` list into TINA ``CanonicalMessage`` list for wire transports."""
    out: list[CanonicalMessage] = []
    meta_map = call_provider_meta or {}
    # Once SummarizingConversationManager removes/summarizes earlier turns, original message indices
    # have shifted; skip stale prior_thinking_by_idx replay permanently for the remainder of the turn.
    allow_prior_thinking = bool(prior_thinking_by_idx) and not compressed
    for idx, msg in enumerate(messages):
        role = str(msg.get("role") or "user")
        blocks = msg.get("content") or []
        text_parts: list[str] = []
        thinking_parts: list[ThinkingPart] = []
        tool_calls: list[ToolCallPart] = []
        tool_results: list[ToolResultPart] = []

        for block in blocks:
            if not isinstance(block, dict):
                continue
            if isinstance(block.get("text"), str):
                text_parts.append(block["text"])
            elif isinstance(block.get("reasoningContent"), dict):
                rc = block["reasoningContent"]
                rt = rc.get("reasoningText") if isinstance(rc.get("reasoningText"), dict) else {}
                redacted = rc.get("redactedContent")
                redacted_str = ""
                if isinstance(redacted, bytes):
                    import base64
                    redacted_str = base64.b64encode(redacted).decode("ascii")
                elif isinstance(redacted, str):
                    redacted_str = redacted
                thinking_parts.append(ThinkingPart(
                    text=str(rt.get("text") or ""),
                    signature=str(rt.get("signature") or ""),
                    redacted_data=redacted_str,
                    dialect=dialect,
                ))
            elif isinstance(block.get("toolUse"), dict):
                tu = block["toolUse"]
                cid = str(tu.get("toolUseId") or "")
                tname = str(tu.get("name") or "")
                inp = tu.get("input")
                tool_calls.append(ToolCallPart(
                    call_id=cid,
                    name=tname,
                    arguments=inp if isinstance(inp, dict) else {},
                    provider_meta=dict(meta_map.get(cid) or {}),
                ))
            elif isinstance(block.get("toolResult"), dict):
                tr = block["toolResult"]
                cid = str(tr.get("toolUseId") or "")
                status = str(tr.get("status") or "success")
                tr_blocks = tr.get("content") or []
                tr_texts: list[str] = []
                for tb in tr_blocks:
                    if isinstance(tb, dict):
                        if isinstance(tb.get("text"), str):
                            tr_texts.append(tb["text"])
                        elif "json" in tb:
                            tr_texts.append(json.dumps(tb["json"], ensure_ascii=False))
                tool_results.append(ToolResultPart(
                    call_id=cid,
                    name="",
                    content="\n".join(tr_texts),
                    is_error=(status == "error"),
                ))

        if allow_prior_thinking and role == "assistant" and prior_thinking_by_idx and idx in prior_thinking_by_idx and not thinking_parts:
            thinking_parts = list(prior_thinking_by_idx[idx])

        if role == "user" and tool_results:
            # Resolve tool names from the preceding assistant message when available.
            name_by_id: dict[str, str] = {}
            for prev in reversed(out):
                if prev.role == "assistant" and prev.tool_calls:
                    for tc in prev.tool_calls:
                        name_by_id[tc.call_id] = tc.name
                    break
            named_results = tuple(
                ToolResultPart(
                    call_id=r.call_id,
                    name=r.name or name_by_id.get(r.call_id, ""),
                    content=r.content,
                    is_error=r.is_error,
                )
                for r in tool_results
            )
            out.append(CanonicalMessage(
                role="tool",
                text="\n".join(text_parts),
                tool_results=named_results,
                dialect=dialect,
            ))
        elif role == "assistant":
            out.append(CanonicalMessage(
                role="assistant",
                text="\n".join(text_parts),
                thinking=tuple(thinking_parts),
                tool_calls=tuple(tool_calls),
                dialect=dialect,
            ))
        else:
            out.append(CanonicalMessage(
                role="user",
                text="\n".join(text_parts),
                dialect=dialect,
            ))
    return out


def _tool_specs_to_schemas(tool_specs: Optional[list[ToolSpec]]) -> list[ToolSchema]:
    if not tool_specs:
        return []
    schemas: list[ToolSchema] = []
    for spec in tool_specs:
        if not isinstance(spec, dict):
            continue
        name = str(spec.get("name") or "").strip()
        if not name:
            continue
        desc = str(spec.get("description") or "")
        inp_schema = spec.get("inputSchema")
        params: dict[str, Any] = {"type": "object", "properties": {}}
        if isinstance(inp_schema, dict) and isinstance(inp_schema.get("json"), dict):
            params = inp_schema["json"]
        schemas.append(ToolSchema(name=name, description=desc, parameters=params))
    return schemas


def _map_stop_reason(raw: str) -> str:
    if raw == "tool_use":
        return "tool_use"
    if raw == "max_tokens":
        return "max_tokens"
    return "end_turn"


class TransportBridgeModel(Model):
    """Strands ``Model`` adapter over TINA's ``StreamingToolTransport``.

    Powers ``chatgpt-plan`` OAuth in production and enables offline conformance testing across all
    5 wire dialects through Strands' real ``Agent`` + ``Hooks`` + ``AgentTool`` + OTel stack.
    """

    def __init__(
        self,
        *,
        cfg: TransportConfig,
        transport: StreamingToolTransport,
        gov: SharedTurnGovernance,
        system_blocks: list[str],
        output_schema: Optional[dict[str, Any]] = None,
        prior_thinking_by_idx: Optional[dict[int, tuple[ThinkingPart, ...]]] = None,
        is_compressed: Optional[Callable[[], bool]] = None,
        track_context_tokens: bool = True,
        http_timeout_sec: Optional[float] = None,
    ) -> None:
        super().__init__()
        self._cfg = cfg
        self._transport = transport
        self._gov = gov
        self._system_blocks = list(system_blocks)
        self._output_schema = output_schema
        self._schema_fallback_active = False
        self._schema_fallback_lock = threading.Lock()
        self._prior_thinking_by_idx = prior_thinking_by_idx or {}
        self._is_compressed = is_compressed
        self._track_context_tokens = track_context_tokens
        self._http_timeout_sec = (
            max(1.0, min(_DEFAULT_PROVIDER_HTTP_TIMEOUT_SEC, float(http_timeout_sec)))
            if http_timeout_sec is not None
            else None
        )
        self._config: dict[str, Any] = {
            "model_id": cfg.model,
            "dialect": cfg.dialect,
            "provider": cfg.provider_label,
        }

    @property
    def context_window_limit(self) -> int:
        return resolve_context_window_limit(self._cfg.model, self._cfg.dialect)

    def update_config(self, **model_config: Any) -> None:
        self._config.update(model_config)

    def get_config(self) -> dict[str, Any]:
        return dict(self._config)

    async def structured_output(
        self,
        output_model: Type[T],
        prompt: list[Message],
        system_prompt: Optional[str] = None,
        **kwargs: Any,
    ) -> AsyncGenerator[dict[str, T | Any], None]:
        del kwargs
        schema = output_model.model_json_schema()
        canonical_msgs = _strands_messages_to_canonical(prompt, dialect=self._cfg.dialect)
        active_system = [system_prompt] if system_prompt else []
        with self._gov.lock:
            deadline = self._gov.deadline

        cancel_event = threading.Event()

        def _collect() -> tuple[str, Any]:
            chunks: list[str] = []
            step_usage: Any = None
            stream_iter: Any = None
            try:
                stream_iter = self._transport.stream_step(
                    cfg=self._cfg,
                    system_blocks=active_system,
                    messages=canonical_msgs,
                    tools=[],
                    output_schema=schema,
                    deadline=deadline,
                )
                for ev in stream_iter:
                    if cancel_event.is_set():
                        break
                    if isinstance(ev, TextDelta) and ev.text:
                        chunks.append(ev.text)
                    elif isinstance(ev, StepComplete):
                        step_usage = ev.usage
            except LLMStructuredOutputUnsupported:
                fallback_system = list(active_system)
                hint = schema_system("", schema)
                if hint:
                    fallback_system.append(hint.strip())
                stream_iter = self._transport.stream_step(
                    cfg=self._cfg,
                    system_blocks=fallback_system,
                    messages=canonical_msgs,
                    tools=[],
                    output_schema=None,
                    deadline=deadline,
                )
                for ev in stream_iter:
                    if cancel_event.is_set():
                        break
                    if isinstance(ev, TextDelta) and ev.text:
                        chunks.append(ev.text)
                    elif isinstance(ev, StepComplete):
                        step_usage = ev.usage
            finally:
                if stream_iter is not None and hasattr(stream_iter, "close"):
                    try:
                        stream_iter.close()
                    except Exception:  # noqa: BLE001
                        pass
            return "".join(chunks), step_usage

        t0 = time.monotonic()
        try:
            raw_text, step_usage = await asyncio.to_thread(_collect)
        except BaseException as exc:  # noqa: BLE001
            cancel_event.set()
            if _is_context_overflow_error(exc):
                raise ContextWindowOverflowException(str(exc)) from exc
            if not isinstance(exc, (LLMAuthError, LLMConfigError)):
                status = _extract_http_status(exc)
                if _is_throttle_error(exc, status):
                    err = ModelThrottledException(str(exc))
                    setattr(err, "status_code", status or 429)
                    raise err from exc
                if _is_transient_network_error(exc, status):
                    raise _make_network_exception(str(exc), status) from exc
            raise
        finally:
            cancel_event.set()

        latency_ms = max(1, int((time.monotonic() - t0) * 1000))
        if step_usage is not None:
            self._gov.record_usage(
                input_tokens=step_usage.input_tokens,
                output_tokens=step_usage.output_tokens,
                cached_tokens=step_usage.cached_tokens,
                cache_write_tokens=step_usage.cache_write_tokens,
                thinking_tokens=step_usage.thinking_tokens,
                track_context=False,
                dialect=self._cfg.dialect,
            )
            yield {
                "event": {
                    "metadata": {
                        "usage": {
                            "inputTokens": step_usage.input_tokens,
                            "outputTokens": step_usage.output_tokens,
                            "totalTokens": step_usage.input_tokens + step_usage.output_tokens,
                            "cacheReadInputTokens": step_usage.cached_tokens,
                            "cacheWriteInputTokens": step_usage.cache_write_tokens,
                        },
                        "metrics": {"latencyMs": latency_ms},
                    }
                }
            }

        cleaned = raw_text.strip()
        if cleaned.startswith("```"):
            lines = cleaned.splitlines()
            if lines and lines[0].lstrip().startswith("```"):
                lines = lines[1:]
            if lines and lines[-1].strip() == "```":
                lines = lines[:-1]
            cleaned = "\n".join(lines).strip()
        if not cleaned:
            raise ValueError("Empty structured output response from model.")
        parsed = output_model.model_validate_json(cleaned)
        yield {"output": parsed}

    async def stream(
        self,
        messages: list[Message],
        tool_specs: Optional[list[ToolSpec]] = None,
        system_prompt: Optional[str] = None,
        *,
        tool_choice: Any = None,
        system_prompt_content: Any = None,
        invocation_state: Optional[dict[str, Any]] = None,
        model_state: Optional[dict[str, Any]] = None,
        dynamic_trailing_blocks: int = 0,
        cancel_signal: Optional[threading.Event] = None,
        agent_metadata: Any = None,
        structured_output_model: Any = None,
        **kwargs: Any,
    ) -> AsyncIterable[StreamEvent]:
        del tool_choice, system_prompt_content, invocation_state, model_state
        del dynamic_trailing_blocks, agent_metadata, structured_output_model, kwargs

        active_system = list(self._system_blocks)
        if not active_system and system_prompt:
            active_system = [system_prompt]
        elif active_system and system_prompt and "<available_skills>" in system_prompt:
            start_idx = system_prompt.rfind("<available_skills>")
            end_idx = system_prompt.find("</available_skills>", start_idx)
            if start_idx >= 0 and end_idx >= 0:
                skills_block = system_prompt[start_idx : end_idx + len("</available_skills>")]
                if (
                    "<skill>" in skills_block
                    or "No skills are currently available." in skills_block
                ) and not any(blk.strip() == skills_block.strip() for blk in active_system):
                    active_system.append(skills_block)
        with self._schema_fallback_lock:
            fallback_active = self._schema_fallback_active
        if fallback_active and self._output_schema is not None:
            hint = schema_system("", self._output_schema)
            if hint:
                active_system.append(hint.strip())

        with self._gov.lock:
            call_meta = dict(self._gov.call_provider_meta)
            deadline = self._gov.deadline
        if self._http_timeout_sec is not None:
            deadline = min(deadline, time.monotonic() + self._http_timeout_sec)

        canonical_msgs = _strands_messages_to_canonical(
            messages,
            dialect=self._cfg.dialect,
            prior_thinking_by_idx=self._prior_thinking_by_idx,
            compressed=bool(self._is_compressed()) if self._is_compressed is not None else False,
            call_provider_meta=call_meta,
        )
        schemas = _tool_specs_to_schemas(tool_specs)
        step_schema = None if fallback_active else self._output_schema

        ev_queue: queue.Queue[Any] = queue.Queue(maxsize=256)
        sentinel = object()
        local_cancel = threading.Event()

        def _is_cancelled() -> bool:
            return local_cancel.is_set() or (cancel_signal is not None and cancel_signal.is_set())

        def _put_ev(item: Any) -> bool:
            while not _is_cancelled():
                try:
                    ev_queue.put(item, timeout=0.1)
                    return True
                except queue.Full:
                    continue
            return False

        def _close_iter(it: Any) -> None:
            close_fn = getattr(it, "close", None)
            if callable(close_fn):
                try:
                    close_fn()
                except Exception:  # noqa: BLE001
                    pass

        def _producer() -> None:
            stream_iter: Any = None
            try:
                try:
                    stream_iter = self._transport.stream_step(
                        cfg=self._cfg,
                        system_blocks=active_system,
                        messages=canonical_msgs,
                        tools=schemas,
                        output_schema=step_schema,
                        deadline=deadline,
                    )
                    for ev in stream_iter:
                        if _is_cancelled():
                            break
                        if not _put_ev(("ev", ev)):
                            break
                except LLMStructuredOutputUnsupported:
                    if step_schema is None:
                        raise
                    _close_iter(stream_iter)
                    stream_iter = None
                    with self._schema_fallback_lock:
                        self._schema_fallback_active = True
                    fallback_system = list(active_system)
                    hint = schema_system("", self._output_schema)
                    if hint:
                        fallback_system.append(hint.strip())
                    stream_iter = self._transport.stream_step(
                        cfg=self._cfg,
                        system_blocks=fallback_system,
                        messages=canonical_msgs,
                        tools=schemas,
                        output_schema=None,
                        deadline=deadline,
                    )
                    for ev in stream_iter:
                        if _is_cancelled():
                            break
                        if not _put_ev(("ev", ev)):
                            break
            except BaseException as exc:  # noqa: BLE001
                _put_ev(("err", exc))
            finally:
                _close_iter(stream_iter)
                try:
                    ev_queue.put(("done", sentinel), timeout=0.25)
                except queue.Full:
                    try:
                        ev_queue.get_nowait()
                    except queue.Empty:
                        pass
                    try:
                        ev_queue.put_nowait(("done", sentinel))
                    except queue.Full:
                        pass

        t0 = time.monotonic()
        worker = threading.Thread(target=_producer, daemon=True)
        worker.start()

        yield {"messageStart": {"role": "assistant"}}
        in_text_block = False
        in_thinking_block = False
        stop_reason = "end_turn"
        usage_dict: dict[str, int] = {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}
        emitted_tool_calls = False

        try:
            while True:
                kind, payload = await asyncio.to_thread(ev_queue.get)
                if kind == "done":
                    break
                if kind == "err":
                    if _is_context_overflow_error(payload):
                        raise ContextWindowOverflowException(str(payload)) from payload
                    if not isinstance(payload, (LLMAuthError, LLMConfigError)):
                        status = _extract_http_status(payload)
                        if _is_throttle_error(payload, status):
                            err = ModelThrottledException(str(payload))
                            setattr(err, "status_code", status or 429)
                            raise err from payload
                        if _is_transient_network_error(payload, status):
                            raise _make_network_exception(str(payload), status) from payload
                    raise payload
                ev = payload

                if isinstance(ev, ThinkingTextDelta):
                    if in_text_block:
                        yield {"contentBlockStop": {}}
                        in_text_block = False
                    if not in_thinking_block:
                        yield {"contentBlockStart": {"start": {}}}
                        in_thinking_block = True
                    yield {"contentBlockDelta": {"delta": {"reasoningContent": {"text": ev.text}}}}
                elif isinstance(ev, ThinkingDelta):
                    with self._gov.lock:
                        self._gov.step_thinking.append(ev.part)
                        self._gov.turn_thinking.append(ev.part)
                    if ev.part.signature:
                        if in_text_block:
                            yield {"contentBlockStop": {}}
                            in_text_block = False
                        if not in_thinking_block:
                            yield {"contentBlockStart": {"start": {}}}
                            in_thinking_block = True
                        yield {"contentBlockDelta": {"delta": {"reasoningContent": {"signature": ev.part.signature}}}}
                elif isinstance(ev, TextDelta):
                    if in_thinking_block:
                        yield {"contentBlockStop": {}}
                        in_thinking_block = False
                    if not in_text_block:
                        yield {"contentBlockStart": {"start": {}}}
                        in_text_block = True
                    yield {"contentBlockDelta": {"delta": {"text": ev.text}}}
                elif isinstance(ev, ToolCallComplete):
                    if in_thinking_block:
                        yield {"contentBlockStop": {}}
                        in_thinking_block = False
                    if in_text_block:
                        yield {"contentBlockStop": {}}
                        in_text_block = False
                    emitted_tool_calls = True
                    tc = ev.call
                    with self._gov.lock:
                        if tc.parse_error:
                            self._gov.call_parse_errors[tc.call_id] = tc.parse_error
                        if tc.provider_meta:
                            self._gov.call_provider_meta[tc.call_id] = dict(tc.provider_meta)
                    yield {
                        "contentBlockStart": {
                            "start": {"toolUse": {"toolUseId": tc.call_id, "name": tc.name}},
                        }
                    }
                    yield {
                        "contentBlockDelta": {
                            "delta": {"toolUse": {"input": json.dumps(tc.arguments, ensure_ascii=False)}},
                        }
                    }
                    yield {"contentBlockStop": {}}
                elif isinstance(ev, StepComplete):
                    stop_reason = "tool_use" if emitted_tool_calls else _map_stop_reason(ev.stop_reason)
                    u = ev.usage
                    self._gov.record_usage(
                        input_tokens=u.input_tokens,
                        output_tokens=u.output_tokens,
                        cached_tokens=u.cached_tokens,
                        cache_write_tokens=u.cache_write_tokens,
                        thinking_tokens=u.thinking_tokens,
                        track_context=self._track_context_tokens,
                        dialect=self._cfg.dialect,
                    )
                    usage_dict = {
                        "inputTokens": u.input_tokens,
                        "outputTokens": u.output_tokens,
                        "totalTokens": u.input_tokens + u.output_tokens,
                    }
                    if u.cached_tokens:
                        usage_dict["cacheReadInputTokens"] = u.cached_tokens
                    if u.cache_write_tokens:
                        usage_dict["cacheWriteInputTokens"] = u.cache_write_tokens
                    if ev.sources:
                        with self._gov.lock:
                            self._gov.provider_sources.extend(ev.sources)
        finally:
            local_cancel.set()
            worker.join(timeout=2.0)

        if in_thinking_block or in_text_block:
            yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": stop_reason}}
        yield {
            "metadata": {
                "usage": usage_dict,
                "metrics": {"latencyMs": int((time.monotonic() - t0) * 1000)},
            }
        }


class _ErrorNormalizingModel(Model):
    """Wraps a native Strands provider ``Model`` to normalize exceptions and capture usage/thinking/signatures."""

    def __init__(
        self,
        inner: Model,
        *,
        provider_label: str,
        dialect: str,
        gov: SharedTurnGovernance,
        model_id: str = "",
        track_context_tokens: bool = True,
    ) -> None:
        super().__init__()
        self._inner = inner
        self._provider_label = provider_label
        self._dialect = dialect
        resolved_id = model_id
        if not resolved_id:
            try:
                resolved_id = str((inner.get_config() or {}).get("model_id") or "")
            except Exception:  # noqa: BLE001
                resolved_id = ""
        self._model_id = resolved_id
        self._gov = gov
        self._track_context_tokens = track_context_tokens

    @property
    def context_window_limit(self) -> int:
        return resolve_context_window_limit(
            self._model_id,
            self._dialect,
            inner_limit=getattr(self._inner, "context_window_limit", None),
        )

    @property
    def model_info(self) -> ModelInfo:
        """Preserve provider-specific capabilities from the wrapped Strands model while honoring TINA's window limit."""
        return ModelInfo.merge(
            self._inner.model_info,
            ModelInfo(limits=ModelLimits(context_window=self.context_window_limit)),
        )

    def update_config(self, **model_config: Any) -> None:
        self._inner.update_config(**model_config)

    def get_config(self) -> dict[str, Any]:
        return self._inner.get_config()

    def _normalize_provider_error(self, exc: Exception) -> Exception:
        secrets = self._gov.all_secrets
        if isinstance(exc, _SDK_TIMEOUT_ERRORS):
            if self._gov.cancelled or self._gov.remaining_sec() <= 2.0:
                return exc
            detail = redact_secrets(str(exc).strip() or type(exc).__name__, secrets)
            return ModelNetworkException(f"{self._provider_label} network timeout: {detail}")
        if _is_context_overflow_error(exc):
            return ContextWindowOverflowException(redact_secrets(str(exc), secrets))
        status = _extract_http_status(exc)
        raw_msg = str(exc).strip() or type(exc).__name__
        msg = redact_secrets(raw_msg, secrets)
        if status in (401, 403) or any(
            tok in raw_msg.lower()
            for tok in ("unauthorized", "authentication", "invalid api key", "accessdenied", "expiredtoken")
        ):
            return LLMAuthError(f"{self._provider_label} authentication failed: {msg}", status_code=status or 401)
        if _is_throttle_error(exc, status):
            err = ModelThrottledException(f"{self._provider_label} throttled ({status or 429}): {msg}")
            err.status_code = status or 429  # type: ignore[attr-defined]
            return err
        if _is_transient_network_error(exc, status):
            return _make_network_exception(f"{self._provider_label} network error: {msg}", status)
        return LLMError(f"{self._provider_label} request failed: {msg}", status_code=status)

    async def structured_output(self, output_model: Type[T], prompt: list[Message], system_prompt: Optional[str] = None, **kwargs: Any) -> AsyncGenerator[dict[str, T | Any], None]:
        try:
            async for ev in self._inner.structured_output(output_model, prompt, system_prompt=system_prompt, **kwargs):
                if isinstance(ev, dict):
                    inner_ev = ev.get("event")
                    if isinstance(inner_ev, dict):
                        meta = inner_ev.get("metadata")
                        if isinstance(meta, dict) and isinstance(meta.get("usage"), dict):
                            u = meta["usage"]
                            self._gov.record_usage(
                                input_tokens=int(u.get("inputTokens") or 0),
                                output_tokens=int(u.get("outputTokens") or 0),
                                cached_tokens=int(u.get("cacheReadInputTokens") or 0),
                                cache_write_tokens=int(u.get("cacheWriteInputTokens") or 0),
                                track_context=False,
                                dialect=self._dialect,
                            )
                yield ev
        except (
            ContextWindowOverflowException,
            ModelThrottledException,
            ModelNetworkException,
            LLMAuthError,
            LLMConfigError,
            LLMError,
        ):
            raise
        except Exception as exc:  # noqa: BLE001
            raise self._normalize_provider_error(exc) from exc

    async def stream(self, messages: list[Message], tool_specs: Optional[list[ToolSpec]] = None, system_prompt: Optional[str] = None, **kwargs: Any) -> AsyncIterable[StreamEvent]:
        reasoning_text_buf: list[str] = []
        reasoning_sig = ""
        reasoning_redacted = ""
        active_tool_id = ""

        def _flush_reasoning() -> None:
            nonlocal reasoning_sig, reasoning_redacted
            txt = "".join(reasoning_text_buf)
            if txt or reasoning_sig or reasoning_redacted:
                part = ThinkingPart(
                    text=txt,
                    signature=reasoning_sig,
                    redacted_data=reasoning_redacted,
                    dialect=self._dialect,
                )
                with self._gov.lock:
                    self._gov.step_thinking.append(part)
                    self._gov.turn_thinking.append(part)
            reasoning_text_buf.clear()
            reasoning_sig = ""
            reasoning_redacted = ""

        try:
            async for ev in self._inner.stream(messages, tool_specs=tool_specs, system_prompt=system_prompt, **kwargs):
                if isinstance(ev, dict):
                    cbs = ev.get("contentBlockStart")
                    if isinstance(cbs, dict):
                        start = cbs.get("start")
                        if isinstance(start, dict) and isinstance(start.get("toolUse"), dict):
                            tu = start["toolUse"]
                            active_tool_id = str(tu.get("toolUseId") or "")
                            sig = tu.get("reasoningSignature")
                            if active_tool_id and isinstance(sig, str) and sig:
                                with self._gov.lock:
                                    meta = dict(self._gov.call_provider_meta.get(active_tool_id) or {})
                                    meta["gemini_thought_signature"] = sig
                                    self._gov.call_provider_meta[active_tool_id] = meta

                    cbd = ev.get("contentBlockDelta")
                    if isinstance(cbd, dict):
                        delta = cbd.get("delta")
                        if isinstance(delta, dict):
                            rc = delta.get("reasoningContent")
                            if isinstance(rc, dict):
                                if isinstance(rc.get("text"), str):
                                    reasoning_text_buf.append(rc["text"])
                                if isinstance(rc.get("signature"), str) and rc["signature"]:
                                    reasoning_sig = rc["signature"]
                                raw_red = rc.get("redactedContent")
                                if isinstance(raw_red, bytes):
                                    reasoning_redacted = base64.b64encode(raw_red).decode("ascii")
                                elif isinstance(raw_red, str) and raw_red:
                                    reasoning_redacted = raw_red
                            tu_d = delta.get("toolUse")
                            if isinstance(tu_d, dict) and active_tool_id:
                                sig_d = tu_d.get("reasoningSignature")
                                if isinstance(sig_d, str) and sig_d:
                                    with self._gov.lock:
                                        meta = dict(self._gov.call_provider_meta.get(active_tool_id) or {})
                                        meta["gemini_thought_signature"] = sig_d
                                        self._gov.call_provider_meta[active_tool_id] = meta
                            cit = delta.get("citation")
                            if isinstance(cit, dict):
                                loc = cit.get("location")
                                web_loc = loc.get("web") if isinstance(loc, dict) else None
                                raw_url = web_loc.get("url") if isinstance(web_loc, dict) else cit.get("url")
                                cleaned_src = safe_web_source({
                                    "title": cit.get("title") or "",
                                    "url": raw_url or "",
                                })
                                if cleaned_src is not None:
                                    with self._gov.lock:
                                        if not any(s.get("url") == cleaned_src["url"] for s in self._gov.provider_sources):
                                            self._gov.provider_sources.append(cleaned_src)

                    if "contentBlockStop" in ev:
                        _flush_reasoning()
                        active_tool_id = ""
                    elif "messageStop" in ev:
                        _flush_reasoning()
                        active_tool_id = ""

                    meta = ev.get("metadata")
                    if isinstance(meta, dict) and isinstance(meta.get("usage"), dict):
                        u = meta["usage"]
                        thinking_toks = int(
                            u.get("reasoningTokens")
                            or u.get("thinkingTokens")
                            or u.get("thoughtsTokenCount")
                            or 0
                        )
                        self._gov.record_usage(
                            input_tokens=int(u.get("inputTokens") or 0),
                            output_tokens=int(u.get("outputTokens") or 0),
                            cached_tokens=int(u.get("cacheReadInputTokens") or 0),
                            cache_write_tokens=int(u.get("cacheWriteInputTokens") or 0),
                            thinking_tokens=thinking_toks,
                            track_context=self._track_context_tokens,
                            dialect=self._dialect,
                        )
                yield ev
            _flush_reasoning()
        except (
            ContextWindowOverflowException,
            ModelThrottledException,
            ModelNetworkException,
            LLMAuthError,
            LLMConfigError,
            LLMError,
        ):
            raise
        except Exception as exc:  # noqa: BLE001
            raise self._normalize_provider_error(exc) from exc


_GEMINI_THINKING_MIN_MAX_TOKENS = 8192


def _is_gemini_thinking_model(model_id: str) -> bool:
    """Return True for Gemini models whose internal thinking shares ``max_output_tokens``."""
    low = (model_id or "").strip().lower()
    if low.startswith("models/"):
        low = low[len("models/"):]
    return low.startswith("gemini-2.5") or low.startswith("gemini-3") or "thinking" in low


def _effective_gemini_max_tokens(
    model_id: str,
    requested: int,
    *,
    preserve_low_cap: bool = False,
) -> int:
    """Ensure Gemini thinking models have enough output headroom for thinking + tool calls.

    Gemini 2.5 / 3 models count internal reasoning tokens against ``max_output_tokens``.
    Sub-agent configs (1500) and the default 4096 cap routinely trigger
    ``MaxTokensReachedException`` mid-turn (especially on ``/council`` handoffs), so raise
    the floor to at least 8192 while preserving any higher explicit cap (or explicit low caps
    when ``preserve_low_cap=True``, e.g., tiny auxiliary extractors).
    """
    base = max(256, int(requested or 4096))
    if not preserve_low_cap and _is_gemini_thinking_model(model_id):
        return max(base, _GEMINI_THINKING_MIN_MAX_TOKENS)
    return base


def build_strands_model(
    cfg: TransportConfig,
    *,
    gov: SharedTurnGovernance,
    system_blocks: list[str],
    output_schema: Optional[dict[str, Any]] = None,
    prior_thinking_by_idx: Optional[dict[int, tuple[ThinkingPart, ...]]] = None,
    is_compressed: Optional[Callable[[], bool]] = None,
    disable_caching: bool = False,
    track_context_tokens: bool = True,
    preserve_low_max_tokens: bool = False,
    http_timeout_sec: Optional[float] = None,
    transport_factory: Optional[Callable[[TransportConfig], StreamingToolTransport]] = None,
    http_transport: Optional[httpx.BaseTransport] = None,
    bedrock_client_factory: Optional[Callable[[float], Any]] = None,
    model_factory: Optional[Callable[[TransportConfig], Model]] = None,
) -> Model:
    """Resolve the appropriate Strands ``Model`` for ``cfg``."""
    if model_factory is not None:
        return model_factory(cfg)

    force_bridge = (
        transport_factory is not None
        or http_transport is not None
        or bedrock_client_factory is not None
        or cfg.provider_label == "chatgpt-plan"
        or output_schema is not None
        or (os.environ.get("TINA_STRANDS_USE_UNIFIED_TRANSPORTS") or "").strip().lower() in ("1", "true", "yes")
    )
    if force_bridge:
        bridge_cfg = cfg
        if cfg.dialect == "gemini" and transport_factory is None:
            eff_gemini_max = _effective_gemini_max_tokens(
                cfg.model,
                cfg.max_tokens,
                preserve_low_cap=preserve_low_max_tokens,
            )
            if eff_gemini_max != cfg.max_tokens:
                bridge_cfg = replace(cfg, max_tokens=eff_gemini_max)
        transport = (
            transport_factory(bridge_cfg)
            if transport_factory is not None
            else transport_for_dialect(
                bridge_cfg.dialect,
                http_transport=http_transport,
                bedrock_client_factory=bedrock_client_factory,
            )
        )
        return TransportBridgeModel(
            cfg=bridge_cfg,
            transport=transport,
            gov=gov,
            system_blocks=system_blocks,
            output_schema=output_schema,
            prior_thinking_by_idx=prior_thinking_by_idx,
            is_compressed=is_compressed,
            track_context_tokens=track_context_tokens,
            http_timeout_sec=http_timeout_sec,
        )

    # Native Strands SDK Model providers (zero litellm):
    eff_http_timeout = (
        max(1.0, min(_DEFAULT_PROVIDER_HTTP_TIMEOUT_SEC, float(http_timeout_sec)))
        if http_timeout_sec is not None
        else _DEFAULT_PROVIDER_HTTP_TIMEOUT_SEC
    )
    if cfg.dialect == "bedrock":
        is_nova = "nova" in (cfg.model or "").lower()
        bedrock_kwargs: dict[str, Any] = {
            "model_id": cfg.model,
            "region_name": cfg.region or os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1",
            "max_tokens": cfg.max_tokens,
            # Disable SDK-level retries so TinaModelRetryStrategy is the single retry authority.
            "boto_client_config": BotocoreConfig(
                read_timeout=eff_http_timeout,
                connect_timeout=min(15.0, eff_http_timeout),
                retries={"max_attempts": 1},
            ),
        }
        if not disable_caching:
            # Amazon Nova does not support tool-level cache points; avoid UserWarning & invalid toolConfig blocks.
            bedrock_kwargs["cache_config"] = CacheConfig(
                strategy="auto",
                system_prompt_ttl=True,
                tools_ttl=None if is_nova else True,
            )
        if cfg.api_key:
            bedrock_kwargs["api_key"] = cfg.api_key
        return _ErrorNormalizingModel(
            BedrockModel(**bedrock_kwargs),
            provider_label=cfg.provider_label,
            dialect=cfg.dialect,
            model_id=cfg.model,
            gov=gov,
            track_context_tokens=track_context_tokens,
        )

    if cfg.dialect == "anthropic":
        client_args: dict[str, Any] = {"timeout": eff_http_timeout, "max_retries": 0}
        if cfg.use_bearer_auth and cfg.api_key:
            client_args["auth_token"] = cfg.api_key
        elif cfg.api_key:
            client_args["api_key"] = cfg.api_key
        if cfg.base_url:
            client_args["base_url"] = cfg.base_url
        anthropic_kwargs: dict[str, Any] = {
            "model_id": cfg.model,
            "max_tokens": cfg.max_tokens,
            "client_args": client_args,
        }
        # Only enable Anthropic ephemeral prompt caching on first-party Anthropic (DeepSeek rejects cache_control).
        if not disable_caching and cfg.provider_label == "anthropic":
            anthropic_kwargs["cache_config"] = CacheConfig(
                strategy="auto",
                system_prompt_ttl=True,
                tools_ttl=True,
            )
        return _ErrorNormalizingModel(
            AnthropicModel(**anthropic_kwargs),
            provider_label=cfg.provider_label,
            dialect=cfg.dialect,
            model_id=cfg.model,
            gov=gov,
            track_context_tokens=track_context_tokens,
        )

    if cfg.dialect == "gemini":
        effective_max_tokens = _effective_gemini_max_tokens(
            cfg.model,
            cfg.max_tokens,
            preserve_low_cap=preserve_low_max_tokens,
        )
        # Gemini server enforces a >= 10s manual request deadline (400 INVALID_ARGUMENT below 10s);
        # callers like Decider enforce tighter client-side cuts via asyncio.wait_for().
        gemini_timeout_ms = max(10_000, int(eff_http_timeout * 1000))
        return _ErrorNormalizingModel(
            GeminiModel(
                model_id=cfg.model,
                client_args={
                    "api_key": cfg.api_key,
                    "http_options": {"timeout": gemini_timeout_ms},
                },
                params={"max_output_tokens": effective_max_tokens},
            ),
            provider_label=cfg.provider_label,
            dialect=cfg.dialect,
            model_id=cfg.model,
            gov=gov,
            track_context_tokens=track_context_tokens,
        )

    if cfg.dialect == "openai-responses":
        # Direct OpenAI API (e.g. gpt-5 / o3 / o4) speaks the Responses API with max_output_tokens (never max_tokens).
        oa_resp_client_args: dict[str, Any] = {
            "api_key": cfg.api_key or "not-required",
            "default_headers": {"User-Agent": USER_AGENT},
            "timeout": eff_http_timeout,
            "max_retries": 0,
        }
        if cfg.base_url:
            oa_resp_client_args["base_url"] = cfg.base_url
        return _ErrorNormalizingModel(
            OpenAIResponsesModel(
                model_id=cfg.model,
                client_args=oa_resp_client_args,
                params={"max_output_tokens": cfg.max_tokens},
            ),
            provider_label=cfg.provider_label,
            dialect=cfg.dialect,
            model_id=cfg.model,
            gov=gov,
            track_context_tokens=track_context_tokens,
        )

    if cfg.dialect == "openai-compat":
        oa_client_args: dict[str, Any] = {
            "api_key": cfg.api_key or "not-required",
            "default_headers": {"User-Agent": USER_AGENT},
            "timeout": eff_http_timeout,
            "max_retries": 0,
        }
        if cfg.base_url:
            oa_client_args["base_url"] = cfg.base_url
        oa_params: dict[str, Any] = {"max_tokens": cfg.max_tokens}
        if cfg.is_groq:
            oa_params["parallel_tool_calls"] = False
        return _ErrorNormalizingModel(
            OpenAIModel(
                model_id=cfg.model,
                client_args=oa_client_args,
                params=oa_params,
            ),
            provider_label=cfg.provider_label,
            dialect=cfg.dialect,
            model_id=cfg.model,
            gov=gov,
            track_context_tokens=track_context_tokens,
        )

    raise LLMConfigError(f"Unsupported Strands model dialect: {cfg.dialect!r}")
