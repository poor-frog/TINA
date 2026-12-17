"""OpenAI Chat Completions SSE streaming transport (Groq, DeepSeek, OpenRouter, Ollama, Custom)."""
from __future__ import annotations

import json
import time
from typing import Any, Iterator, Optional
from uuid import uuid4

import httpx

from llm.errors import (
    LLMAuthError,
    LLMConfigError,
    LLMError,
    LLMResponseError,
    LLMStructuredOutputUnsupported,
    structured_output_unsupported,
)
from llm.http_client import make_http_client
from llm.model_capabilities import groq_chat_model_error
from llm.ports import schema_system
from llm.unified.transports.base import (
    iter_sse_data,
    normalize_messages,
    parse_tool_arguments,
    stream_with_retry,
)
from llm.unified.types import (
    CanonicalMessage,
    StepComplete,
    StreamEvent,
    TextDelta,
    ThinkingDelta,
    ThinkingPart,
    ThinkingTextDelta,
    ToolCallComplete,
    ToolCallPart,
    ToolSchema,
    TransportConfig,
    Usage,
)


class _StreamOptionsUnsupported(Exception):
    """Internal signal to retry once without stream_options on strict OpenAI-compat gateways."""


def _encode_messages(
    system_blocks: list[str],
    messages: list[CanonicalMessage],
    *,
    dialect: str,
    emit_reasoning: bool,
) -> list[dict[str, Any]]:
    encoded: list[dict[str, Any]] = []
    system_text = "\n\n".join(b for b in system_blocks if b.strip())
    if system_text:
        encoded.append({"role": "system", "content": system_text})
    for msg in messages:
        if msg.role == "user":
            if msg.text.strip():
                encoded.append({"role": "user", "content": msg.text})
        elif msg.role == "assistant":
            entry: dict[str, Any] = {"role": "assistant", "content": msg.text if msg.text.strip() else None}
            if emit_reasoning and msg.dialect == dialect and msg.thinking:
                reasoning = "\n".join(t.text for t in msg.thinking if t.text).strip()
                if reasoning:
                    entry["reasoning_content"] = reasoning
            if msg.tool_calls:
                entry["tool_calls"] = [
                    {
                        "id": tc.call_id,
                        "type": "function",
                        "function": {
                            "name": tc.name,
                            "arguments": json.dumps(tc.arguments, ensure_ascii=False),
                        },
                    }
                    for tc in msg.tool_calls
                ]
            if entry["content"] is not None or "tool_calls" in entry:
                encoded.append(entry)
        elif msg.role == "tool":
            for tr in msg.tool_results:
                encoded.append({
                    "role": "tool",
                    "tool_call_id": tr.call_id,
                    "content": tr.content,
                })
    return encoded


class OpenAICompatTransport:
    dialect = "openai-compat"

    def __init__(self, *, http_transport: Optional[httpx.BaseTransport] = None) -> None:
        self._http_transport = http_transport

    def preflight(self, cfg: TransportConfig) -> Optional[str]:
        if not cfg.base_url:
            return "OpenAI-compatible base URL is missing."
        if not cfg.model:
            return f"No model is selected for {cfg.provider_label}."
        if cfg.is_groq:
            if not cfg.api_key:
                return "Groq API key is missing. Add it in Settings → Models."
            if problem := groq_chat_model_error(cfg.model):
                return problem
        return None

    def stream_step(
        self,
        *,
        cfg: TransportConfig,
        system_blocks: list[str],
        messages: list[CanonicalMessage],
        tools: list[ToolSchema],
        output_schema: Optional[dict[str, Any]] = None,
        deadline: float,
    ) -> Iterator[StreamEvent]:
        if problem := self.preflight(cfg):
            raise LLMConfigError(problem)

        base = cfg.base_url.rstrip("/")
        url = base if base.endswith("/chat/completions") else f"{base}/chat/completions"
        headers: dict[str, str] = {"Content-Type": "application/json"}
        if cfg.api_key:
            headers["Authorization"] = f"Bearer {cfg.api_key}"

        effective_system = list(system_blocks)
        # Groq & DeepSeek reject combining native response_format json_schema with tools on the same turn.
        use_native_schema = output_schema is not None and not (
            tools and (cfg.is_groq or cfg.provider_label == "deepseek")
        )
        if output_schema is not None and not use_native_schema:
            hint = schema_system("", output_schema)
            if hint:
                effective_system.append(hint.strip())

        norm_messages = normalize_messages(messages, allow_tools=bool(tools))
        # Only echo reasoning_content for DeepSeek; Groq rejects reasoning_content with HTTP 400.
        emit_reasoning = cfg.provider_label == "deepseek"

        def _build_body(*, include_stream_options: bool) -> dict[str, Any]:
            payload: dict[str, Any] = {
                "model": cfg.model,
                "messages": _encode_messages(
                    effective_system,
                    norm_messages,
                    dialect=self.dialect,
                    emit_reasoning=emit_reasoning,
                ),
                "stream": True,
            }
            if include_stream_options:
                payload["stream_options"] = {"include_usage": True}
            if cfg.is_groq:
                payload["max_completion_tokens"] = cfg.max_tokens
            else:
                payload["max_tokens"] = cfg.max_tokens
            if tools:
                payload["tools"] = [
                    {
                        "type": "function",
                        "function": {
                            "name": t.name,
                            "description": t.description,
                            "parameters": t.parameters,
                        },
                    }
                    for t in tools
                ]
                if cfg.is_groq:
                    payload["parallel_tool_calls"] = False
            if use_native_schema and output_schema is not None:
                payload["response_format"] = {
                    "type": "json_schema",
                    "json_schema": {
                        "name": "tina_output",
                        "strict": True,
                        "schema": output_schema,
                    },
                }
            return payload

        client = make_http_client(timeout=60.0, transport=self._http_transport, target_url=url)
        try:
            include_stream_options = True
            for _opt_attempt in range(2):
                body = _build_body(include_stream_options=include_stream_options)

                def _check_non_2xx(status_code: int, raw_body: str, resp: httpx.Response) -> None:
                    if status_code not in (400, 422):
                        return
                    low = raw_body.lower()
                    if include_stream_options and any(
                        tok in low for tok in ("stream_options", "include_usage", "extra_forbidden")
                    ):
                        raise _StreamOptionsUnsupported()
                    if use_native_schema:
                        if structured_output_unsupported(resp, "response_format") or any(
                            cue in low
                            for cue in (
                                "must be 'json_object'",
                                'must be "json_object"',
                                "responseformat",
                                "response_format",
                                "json_schema",
                            )
                        ) and any(
                            reason in low
                            for reason in (
                                "unsupported",
                                "not support",
                                "does not support",
                                "must be",
                                "failed to deserialize",
                                "invalid",
                            )
                        ):
                            raise LLMStructuredOutputUnsupported(f"{cfg.provider_label} rejected response_format schema.")

                try:
                    with stream_with_retry(
                        client,
                        method="POST",
                        url=url,
                        headers=headers,
                        json_body=body,
                        provider_label=cfg.provider_label,
                        secrets=cfg.secrets,
                        deadline=deadline,
                        on_non_2xx=_check_non_2xx,
                    ) as resp:
                        yield from self._consume_response(resp, cfg=cfg, deadline=deadline)
                        return
                except _StreamOptionsUnsupported:
                    include_stream_options = False
                    continue
        finally:
            client.close()

    def _consume_response(
        self,
        resp: httpx.Response,
        *,
        cfg: TransportConfig,
        deadline: float,
    ) -> Iterator[StreamEvent]:
        content_type = (resp.headers.get("content-type") or "").lower()
        usage = Usage()
        stop_reason = "end_turn"
        tool_slots: list[dict[str, Any]] = []
        slot_by_key: dict[tuple[Optional[int], str], dict[str, Any]] = {}
        slot_by_index: dict[int, dict[str, Any]] = {}
        saw_terminal = False

        if "text/event-stream" not in content_type:
            raw_buf = bytearray()
            for chunk in resp.iter_bytes():
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"{cfg.provider_label} response exceeded turn deadline.")
                raw_buf.extend(chunk)
                if len(raw_buf) > 2_000_000:
                    raise LLMResponseError(f"{cfg.provider_label} response exceeded size limit.")
            try:
                payload = json.loads(raw_buf.decode("utf-8", errors="replace"))
            except ValueError as exc:
                raise LLMResponseError(f"{cfg.provider_label} returned invalid JSON.") from exc
            if not isinstance(payload, dict):
                raise LLMResponseError(f"{cfg.provider_label} returned unexpected JSON envelope.")
            if isinstance(payload.get("error"), dict):
                self._raise_stream_error(cfg.provider_label, payload["error"])
            choices = payload.get("choices")
            if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
                raise LLMResponseError(f"{cfg.provider_label} response missing choices.")
            choice = choices[0]
            msg = choice.get("message") if isinstance(choice.get("message"), dict) else {}
            reasoning = msg.get("reasoning_content") or msg.get("reasoning")
            if isinstance(reasoning, str) and reasoning:
                yield ThinkingDelta(ThinkingPart(text=reasoning, dialect=self.dialect))
            if isinstance(msg.get("content"), str) and msg["content"]:
                yield TextDelta(msg["content"])
            for tc in msg.get("tool_calls") or []:
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                tool_slots.append({
                    "id": str(tc.get("id") or f"call_{uuid4().hex[:12]}"),
                    "name": str(fn.get("name") or ""),
                    "arguments": fn.get("arguments") if isinstance(fn.get("arguments"), (str, dict)) else "",
                })
            raw_usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}
            if not raw_usage and isinstance(payload.get("x_groq"), dict) and isinstance(payload["x_groq"].get("usage"), dict):
                raw_usage = payload["x_groq"]["usage"]
            usage = self._parse_usage(raw_usage)
            stop_reason = self._map_finish_reason(choice.get("finish_reason"), bool(tool_slots))
            saw_terminal = True
        else:
            reasoning_chunks: list[str] = []

            def _flush_reasoning() -> Optional[ThinkingDelta]:
                if not reasoning_chunks:
                    return None
                joined = "".join(reasoning_chunks)
                reasoning_chunks.clear()
                return ThinkingDelta(ThinkingPart(text=joined, dialect=self.dialect)) if joined else None

            for _ev_name, data in iter_sse_data(resp.iter_lines(), deadline=deadline):
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"{cfg.provider_label} stream exceeded turn deadline.")
                if data == "[DONE]":
                    saw_terminal = True
                    break
                try:
                    chunk = json.loads(data)
                except ValueError:
                    continue
                if not isinstance(chunk, dict):
                    continue
                if chunk.get("error") is not None:
                    self._raise_stream_error(cfg.provider_label, chunk["error"])
                if isinstance(chunk.get("usage"), dict):
                    usage = self._parse_usage(chunk["usage"])
                elif isinstance(chunk.get("x_groq"), dict) and isinstance(chunk["x_groq"].get("usage"), dict):
                    usage = self._parse_usage(chunk["x_groq"]["usage"])
                choices = chunk.get("choices")
                if not isinstance(choices, list) or not choices:
                    continue
                choice = choices[0] if isinstance(choices[0], dict) else {}
                delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
                reasoning = delta.get("reasoning_content") or delta.get("reasoning")
                if isinstance(reasoning, str) and reasoning:
                    reasoning_chunks.append(reasoning)
                    yield ThinkingTextDelta(reasoning)
                text = delta.get("content")
                if isinstance(text, str) and text:
                    flushed = _flush_reasoning()
                    if flushed is not None:
                        yield flushed
                    yield TextDelta(text)
                for tc in delta.get("tool_calls") or []:
                    flushed = _flush_reasoning()
                    if flushed is not None:
                        yield flushed
                    if not isinstance(tc, dict):
                        continue
                    raw_idx = tc.get("index")
                    idx = int(raw_idx) if isinstance(raw_idx, int) else None
                    tc_id = str(tc.get("id") or "")
                    slot: Optional[dict[str, Any]] = None
                    if tc_id and (idx, tc_id) in slot_by_key:
                        slot = slot_by_key[(idx, tc_id)]
                    elif tc_id:
                        existing = slot_by_index.get(idx) if idx is not None else None
                        if existing is not None and (not existing["id"] or existing["id"] == tc_id):
                            slot = existing
                            slot["id"] = tc_id
                        else:
                            slot = {"id": tc_id, "name": "", "arguments": ""}
                            tool_slots.append(slot)
                        slot_by_key[(idx, tc_id)] = slot
                        if idx is not None:
                            slot_by_index[idx] = slot
                    elif idx is not None and idx in slot_by_index:
                        slot = slot_by_index[idx]
                    elif tool_slots and idx is None:
                        slot = tool_slots[-1]
                    else:
                        slot = {"id": "", "name": "", "arguments": ""}
                        tool_slots.append(slot)
                        if idx is not None:
                            slot_by_index[idx] = slot
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    fn_name = fn.get("name")
                    if isinstance(fn_name, str) and fn_name:
                        # Avoid doubling repeated full tool names emitted across deltas.
                        if not slot["name"]:
                            slot["name"] = fn_name
                        elif fn_name != slot["name"]:
                            slot["name"] += fn_name
                    fn_args = fn.get("arguments")
                    if isinstance(fn_args, str) and fn_args:
                        slot["arguments"] = (slot["arguments"] if isinstance(slot["arguments"], str) else "") + fn_args
                    elif isinstance(fn_args, dict):
                        slot["arguments"] = fn_args
                if choice.get("finish_reason"):
                    saw_terminal = True
                    stop_reason = self._map_finish_reason(choice.get("finish_reason"), bool(tool_slots))

        if not saw_terminal:
            raise LLMError(f"{cfg.provider_label}: stream ended before completion.")

        if "text/event-stream" in content_type:
            flushed = _flush_reasoning()
            if flushed is not None:
                yield flushed

        emitted_tools = False
        for slot in tool_slots:
            if not slot["name"]:
                continue
            emitted_tools = True
            parsed_args, parse_err = parse_tool_arguments(slot["arguments"])
            yield ToolCallComplete(ToolCallPart(
                call_id=slot["id"] or f"call_{uuid4().hex[:12]}",
                name=slot["name"],
                arguments=parsed_args,
                parse_error=parse_err,
            ))
        yield StepComplete(
            stop_reason="tool_use" if emitted_tools else stop_reason,
            usage=usage,
        )

    @staticmethod
    def _raise_stream_error(provider_label: str, err: Any) -> None:
        if isinstance(err, dict):
            msg = str(err.get("message") or err.get("code") or "Stream error")
            code = str(err.get("code") or err.get("type") or "").lower()
            status = err.get("status") if isinstance(err.get("status"), int) else None
            if status in (401, 403) or "auth" in code or "api_key" in code:
                raise LLMAuthError(f"{provider_label}: {msg}", status_code=status or 401)
            if status == 429 or "rate_limit" in code or "quota" in code:
                raise LLMError(f"{provider_label}: {msg}", status_code=429)
            raise LLMError(f"{provider_label}: {msg}", status_code=status)
        raise LLMError(f"{provider_label}: {err}")

    @staticmethod
    def _parse_usage(raw: dict[str, Any]) -> Usage:
        prompt_details = raw.get("prompt_tokens_details") if isinstance(raw.get("prompt_tokens_details"), dict) else {}
        comp_details = raw.get("completion_tokens_details") if isinstance(raw.get("completion_tokens_details"), dict) else {}
        return Usage(
            input_tokens=int(raw.get("prompt_tokens") or 0),
            output_tokens=int(raw.get("completion_tokens") or 0),
            cached_tokens=int(prompt_details.get("cached_tokens") or raw.get("prompt_cache_hit_tokens") or 0),
            thinking_tokens=int(comp_details.get("reasoning_tokens") or 0),
        )

    @staticmethod
    def _map_finish_reason(finish_reason: Any, has_tools: bool) -> str:
        if has_tools or finish_reason == "tool_calls":
            return "tool_use"
        if finish_reason == "length":
            return "max_tokens"
        return "end_turn"
