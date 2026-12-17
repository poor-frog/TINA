"""Anthropic Messages API SSE streaming transport (Anthropic API & DeepSeek Anthropic)."""
from __future__ import annotations

import json
import time
from typing import Any, Iterator, Optional
from uuid import uuid4

import httpx

from llm.errors import LLMAuthError, LLMConfigError, LLMError, LLMStructuredOutputUnsupported
from llm.http_client import make_http_client
from llm.ports import schema_system
from llm.unified.transports.base import (
    STRUCTURED_OUTPUT_TOOL,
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

_ANTHROPIC_VERSION = "2023-06-01"


def _encode_messages(
    messages: list[CanonicalMessage],
    *,
    dialect: str,
    is_deepseek: bool,
) -> list[dict[str, Any]]:
    encoded: list[dict[str, Any]] = []
    for msg in messages:
        if msg.role == "user":
            if msg.text.strip():
                encoded.append({"role": "user", "content": [{"type": "text", "text": msg.text}]})
        elif msg.role == "assistant":
            blocks: list[dict[str, Any]] = []
            # Replay signed thinking blocks only on live steps (or non-truncated same-dialect history).
            # DeepSeek Anthropic emits signature-less thinking blocks that MUST be replayed during live tool loops.
            if msg.dialect == dialect:
                for th in msg.thinking:
                    if th.truncated:
                        continue
                    if th.redacted_data and not msg.from_history:
                        blocks.append({"type": "redacted_thinking", "data": th.redacted_data})
                    elif is_deepseek and not msg.from_history and th.text:
                        blocks.append({"type": "thinking", "thinking": th.text})
                    elif th.text and th.signature and not msg.from_history:
                        blocks.append({"type": "thinking", "thinking": th.text, "signature": th.signature})
            if msg.text.strip():
                blocks.append({"type": "text", "text": msg.text})
            for tc in msg.tool_calls:
                blocks.append({
                    "type": "tool_use",
                    "id": tc.call_id,
                    "name": tc.name,
                    "input": tc.arguments,
                })
            # Never emit an assistant message containing ONLY thinking blocks (HTTP 400 on Anthropic).
            has_visible_or_tool = any(b.get("type") in ("text", "tool_use") for b in blocks)
            if not has_visible_or_tool:
                blocks = [{"type": "text", "text": "(no response)"}]
            encoded.append({"role": "assistant", "content": blocks})
        elif msg.role == "tool" and msg.tool_results:
            blocks: list[dict[str, Any]] = [
                {
                    "type": "tool_result",
                    "tool_use_id": tr.call_id,
                    "content": tr.content or "(empty)",
                    **({"is_error": True} if tr.is_error else {}),
                }
                for tr in msg.tool_results
            ]
            if msg.text.strip():
                blocks.append({"type": "text", "text": msg.text.strip()})
            encoded.append({"role": "user", "content": blocks})
    return encoded


class AnthropicTransport:
    dialect = "anthropic"

    def __init__(self, *, http_transport: Optional[httpx.BaseTransport] = None) -> None:
        self._http_transport = http_transport

    def preflight(self, cfg: TransportConfig) -> Optional[str]:
        if not cfg.api_key:
            return f"{cfg.provider_label} API key is missing."
        if not cfg.model:
            return f"No model is selected for {cfg.provider_label}."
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
        if base.endswith("/messages"):
            url = base
        elif base.endswith("/v1"):
            url = f"{base}/messages"
        else:
            url = f"{base}/v1/messages"
        headers: dict[str, str] = {
            "Content-Type": "application/json",
            "anthropic-version": _ANTHROPIC_VERSION,
        }
        if cfg.use_bearer_auth:
            headers["Authorization"] = f"Bearer {cfg.api_key}"
        else:
            headers["x-api-key"] = cfg.api_key

        forced_structured = output_schema is not None and not tools
        norm_messages = normalize_messages(messages, allow_tools=bool(tools))
        body: dict[str, Any] = {
            "model": cfg.model,
            "max_tokens": cfg.max_tokens,
            "messages": _encode_messages(
                norm_messages,
                dialect=self.dialect,
                is_deepseek=(cfg.provider_label == "deepseek"),
            ),
            "stream": True,
        }
        non_empty_sys = [b for b in system_blocks if b.strip()]
        if output_schema is not None and tools:
            hint = schema_system("", output_schema)
            if hint:
                non_empty_sys.append(hint.strip())
        if non_empty_sys:
            sys_payload = [{"type": "text", "text": b} for b in non_empty_sys]
            if cfg.provider_label == "anthropic":
                sys_payload[-1]["cache_control"] = {"type": "ephemeral"}
            body["system"] = sys_payload

        if forced_structured:
            body["tools"] = [{
                "name": STRUCTURED_OUTPUT_TOOL,
                "description": "Return the final structured JSON response matching the required schema.",
                "input_schema": output_schema,
            }]
            body["tool_choice"] = {"type": "tool", "name": STRUCTURED_OUTPUT_TOOL}
        elif tools:
            tool_defs = [
                {"name": t.name, "description": t.description, "input_schema": t.parameters}
                for t in tools
            ]
            if cfg.provider_label == "anthropic":
                tool_defs[-1]["cache_control"] = {"type": "ephemeral"}
            body["tools"] = tool_defs

        def _check_non_2xx(status_code: int, raw_body: str, _resp: httpx.Response) -> None:
            if forced_structured and status_code in (400, 422):
                low = raw_body.lower()
                if any(
                    tok in low
                    for tok in (
                        "tool_choice",
                        "input_schema",
                        "unsupported",
                        "does not support function",
                        "thinking cannot be used",
                    )
                ):
                    raise LLMStructuredOutputUnsupported(f"{cfg.provider_label} rejected structured tool schema.")

        client = make_http_client(timeout=60.0, transport=self._http_transport, target_url=url)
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
                blocks: dict[int, dict[str, Any]] = {}
                in_tokens = 0
                out_tokens = 0
                cached_tokens = 0
                cache_write_tokens = 0
                stop_reason = "end_turn"
                saw_tool_call = False
                saw_terminal = False
                saw_structured_tool = False
                buffered_forced_text: list[str] = []

                for ev_name, data in iter_sse_data(resp.iter_lines(), deadline=deadline):
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"{cfg.provider_label} stream exceeded turn deadline.")
                    if data == "[DONE]":
                        saw_terminal = True
                        break
                    try:
                        event = json.loads(data)
                    except ValueError:
                        continue
                    if not isinstance(event, dict):
                        continue
                    etype = str(event.get("type") or ev_name)
                    if etype == "message_start":
                        msg = event.get("message") if isinstance(event.get("message"), dict) else {}
                        raw_u = msg.get("usage") if isinstance(msg.get("usage"), dict) else {}
                        in_tokens = int(raw_u.get("input_tokens") or 0)
                        cached_tokens = int(raw_u.get("cache_read_input_tokens") or 0)
                        cache_write_tokens = int(raw_u.get("cache_creation_input_tokens") or 0)
                    elif etype == "content_block_start":
                        idx = int(event.get("index") or 0)
                        cb = event.get("content_block") if isinstance(event.get("content_block"), dict) else {}
                        btype = str(cb.get("type") or "")
                        initial_input = cb.get("input") if isinstance(cb.get("input"), dict) and cb.get("input") else None
                        blocks[idx] = {
                            "type": btype,
                            "id": str(cb.get("id") or ""),
                            "name": str(cb.get("name") or ""),
                            "text": str(cb.get("text") or ""),
                            "thinking": str(cb.get("thinking") or ""),
                            "signature": str(cb.get("signature") or ""),
                            "data": str(cb.get("data") or ""),
                            "input_json": "",
                            "initial_input": initial_input,
                        }
                        if btype == "text" and blocks[idx]["text"]:
                            if forced_structured:
                                buffered_forced_text.append(blocks[idx]["text"])
                            else:
                                yield TextDelta(blocks[idx]["text"])
                        elif btype == "thinking" and blocks[idx]["thinking"]:
                            yield ThinkingTextDelta(blocks[idx]["thinking"])
                    elif etype == "content_block_delta":
                        idx = int(event.get("index") or 0)
                        delta = event.get("delta") if isinstance(event.get("delta"), dict) else {}
                        dtype = str(delta.get("type") or "")
                        slot = blocks.setdefault(idx, {
                            "type": "", "id": "", "name": "", "text": "",
                            "thinking": "", "signature": "", "data": "",
                            "input_json": "", "initial_input": None,
                        })
                        if dtype == "text_delta":
                            piece = delta.get("text")
                            if isinstance(piece, str) and piece:
                                slot["text"] += piece
                                if forced_structured:
                                    buffered_forced_text.append(piece)
                                else:
                                    yield TextDelta(piece)
                        elif dtype == "input_json_delta":
                            piece = delta.get("partial_json")
                            if isinstance(piece, str):
                                slot["input_json"] += piece
                        elif dtype == "thinking_delta":
                            piece = delta.get("thinking")
                            if isinstance(piece, str) and piece:
                                if not slot["type"]:
                                    slot["type"] = "thinking"
                                slot["thinking"] += piece
                                yield ThinkingTextDelta(piece)
                        elif dtype == "signature_delta":
                            piece = delta.get("signature")
                            if isinstance(piece, str):
                                slot["signature"] += piece
                    elif etype == "content_block_stop":
                        idx = int(event.get("index") or 0)
                        slot = blocks.pop(idx, None)
                        if not slot:
                            continue
                        btype = slot["type"]
                        if btype == "thinking" and (slot["thinking"] or slot["signature"]):
                            yield ThinkingDelta(ThinkingPart(
                                text=slot["thinking"],
                                signature=slot["signature"],
                                dialect=self.dialect,
                            ))
                        elif btype == "redacted_thinking" and slot["data"]:
                            yield ThinkingDelta(ThinkingPart(
                                redacted_data=slot["data"],
                                dialect=self.dialect,
                            ))
                        elif btype == "tool_use" and slot["name"]:
                            if slot["input_json"]:
                                parsed_args, parse_err = parse_tool_arguments(slot["input_json"])
                            elif isinstance(slot.get("initial_input"), dict):
                                parsed_args, parse_err = slot["initial_input"], ""
                            else:
                                parsed_args, parse_err = {}, ""
                            if forced_structured and slot["name"] == STRUCTURED_OUTPUT_TOOL:
                                saw_structured_tool = True
                                if parse_err:
                                    yield TextDelta(slot["input_json"])
                                else:
                                    yield TextDelta(json.dumps(parsed_args, ensure_ascii=False))
                            else:
                                saw_tool_call = True
                                yield ToolCallComplete(ToolCallPart(
                                    call_id=slot["id"] or f"toolu_{uuid4().hex[:12]}",
                                    name=slot["name"],
                                    arguments=parsed_args,
                                    parse_error=parse_err,
                                ))
                    elif etype == "message_delta":
                        delta = event.get("delta") if isinstance(event.get("delta"), dict) else {}
                        raw_stop = str(delta.get("stop_reason") or "")
                        if raw_stop:
                            saw_terminal = True
                        if raw_stop == "max_tokens":
                            stop_reason = "max_tokens"
                        elif raw_stop == "tool_use" and not forced_structured:
                            stop_reason = "tool_use"
                        raw_u = event.get("usage") if isinstance(event.get("usage"), dict) else {}
                        if raw_u.get("input_tokens") is not None:
                            in_tokens = int(raw_u["input_tokens"])
                        if raw_u.get("cache_read_input_tokens") is not None:
                            cached_tokens = int(raw_u["cache_read_input_tokens"])
                        if raw_u.get("cache_creation_input_tokens") is not None:
                            cache_write_tokens = int(raw_u["cache_creation_input_tokens"])
                        if raw_u.get("output_tokens") is not None:
                            out_tokens = int(raw_u["output_tokens"])
                    elif etype == "message_stop":
                        saw_terminal = True
                    elif etype == "error":
                        err = event.get("error") if isinstance(event.get("error"), dict) else {}
                        err_type = str(err.get("type") or "")
                        msg = str(err.get("message") or err_type or "Anthropic stream error")
                        if err_type == "authentication_error":
                            raise LLMAuthError(f"{cfg.provider_label}: {msg}", status_code=401)
                        if err_type == "rate_limit_error":
                            raise LLMError(f"{cfg.provider_label}: {msg}", status_code=429)
                        if err_type == "overloaded_error":
                            raise LLMError(f"{cfg.provider_label}: {msg}", status_code=529)
                        raise LLMError(f"{cfg.provider_label}: {msg}")

                if not saw_terminal:
                    raise LLMError(f"{cfg.provider_label}: stream ended before completion.")

                # If model returned valid JSON text directly instead of calling tina_structured_output, forward it.
                if forced_structured and not saw_structured_tool and buffered_forced_text:
                    yield TextDelta("".join(buffered_forced_text))

                yield StepComplete(
                    stop_reason="tool_use" if saw_tool_call else stop_reason,
                    usage=Usage(
                        input_tokens=in_tokens,
                        output_tokens=out_tokens,
                        cached_tokens=cached_tokens,
                        cache_write_tokens=cache_write_tokens,
                    ),
                )
        finally:
            client.close()
