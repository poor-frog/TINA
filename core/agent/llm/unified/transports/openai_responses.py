"""OpenAI Responses API streaming transport (OpenAI API key + ChatGPT Plan OAuth)."""
from __future__ import annotations

import json
import os
import time
from typing import Any, Iterator, Optional
from uuid import uuid4

import httpx

from llm.citations import safe_web_source
from llm.errors import (
    LLMAuthError,
    LLMConfigError,
    LLMError,
    LLMStructuredOutputUnsupported,
    structured_output_unsupported,
)
from llm.http_client import make_http_client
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


def _encode_messages(messages: list[CanonicalMessage]) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for msg in messages:
        if msg.role == "user":
            if msg.text.strip():
                items.append({
                    "role": "user",
                    "content": [{"type": "input_text", "text": msg.text}],
                })
        elif msg.role == "assistant":
            if msg.text.strip():
                items.append({
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": msg.text}],
                })
            for tc in msg.tool_calls:
                items.append({
                    "type": "function_call",
                    "call_id": tc.call_id,
                    "name": tc.name,
                    "arguments": json.dumps(tc.arguments, ensure_ascii=False),
                })
        elif msg.role == "tool":
            for tr in msg.tool_results:
                items.append({
                    "type": "function_call_output",
                    "call_id": tr.call_id,
                    "output": tr.content,
                })
    return items


def _emit_chatgpt_voice_marker(exc: LLMError, *, plan_usage: bool) -> None:
    """Emit ChatGPT voice-pilot stderr markers ONLY on final exhausted auth/rate-limit errors."""
    if not plan_usage or os.environ.get("TINA_CHATGPT_VOICE_PILOT") != "1":
        return
    try:
        if exc.status_code == 429:
            os.write(2, b"TINA_CHATGPT_PLAN_USAGE_LIMIT\n")
        elif isinstance(exc, LLMAuthError) or exc.status_code in (401, 403):
            os.write(2, b"TINA_CHATGPT_PLAN_RECONNECT_REQUIRED\n")
    except OSError:
        pass


class OpenAIResponsesTransport:
    dialect = "openai-responses"

    def __init__(self, *, http_transport: Optional[httpx.BaseTransport] = None) -> None:
        self._http_transport = http_transport

    def preflight(self, cfg: TransportConfig) -> Optional[str]:
        if not cfg.api_key:
            if cfg.plan_usage:
                return "ChatGPT plan access token is missing; reconnect ChatGPT in Settings → Models."
            return "OpenAI API key is missing."
        if not cfg.model:
            return "No OpenAI model is selected."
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
        url = base if base.endswith("/responses") else f"{base}/responses"
        headers = {"Authorization": f"Bearer {cfg.api_key}", "Content-Type": "application/json"}
        norm_messages = normalize_messages(messages, allow_tools=bool(tools))
        body: dict[str, Any] = {
            "model": cfg.model,
            "input": _encode_messages(norm_messages),
            "store": False,
            "stream": True,
        }
        instructions = "\n\n".join(b for b in system_blocks if b.strip())
        if instructions:
            body["instructions"] = instructions
        if not cfg.plan_usage:
            body["max_output_tokens"] = cfg.max_tokens
        if tools:
            body["tools"] = [
                {
                    "type": "function",
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.parameters,
                    "strict": False,
                }
                for t in tools
            ]
        if output_schema is not None:
            body["text"] = {
                "format": {
                    "type": "json_schema",
                    "name": "tina_output",
                    "strict": True,
                    "schema": output_schema,
                }
            }

        def _check_non_2xx(status_code: int, raw_body: str, resp: httpx.Response) -> None:
            if output_schema is None or status_code not in (400, 422):
                return
            if structured_output_unsupported(resp, "text.format"):
                raise LLMStructuredOutputUnsupported("OpenAI Responses endpoint rejected text.format schema.")
            low = raw_body.lower()
            if "text.format" in low and any(
                cue in low for cue in ("not support", "unsupported", "does not support", "unknown parameter", "invalid")
            ):
                raise LLMStructuredOutputUnsupported("OpenAI Responses endpoint rejected text.format schema.")

        client = make_http_client(timeout=60.0, transport=self._http_transport, target_url=url)
        try:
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
                    pending_calls: dict[str, dict[str, str]] = {}
                    emitted_call_ids: set[str] = set()
                    sources: list[dict[str, str]] = []
                    seen_urls: set[str] = set()
                    usage = Usage()
                    stop_reason = "end_turn"
                    saw_tool_call = False
                    saw_text_delta = False
                    saw_terminal = False
                    reasoning_by_index: dict[int, list[str]] = {}
                    saw_delta_indices: set[int] = set()
                    emitted_reasoning_any = False

                    def _flush_reasoning() -> Optional[ThinkingDelta]:
                        nonlocal emitted_reasoning_any
                        if not reasoning_by_index:
                            return None
                        parts = [
                            "".join(reasoning_by_index[idx])
                            for idx in sorted(reasoning_by_index.keys())
                            if "".join(reasoning_by_index[idx])
                        ]
                        reasoning_by_index.clear()
                        saw_delta_indices.clear()
                        if not parts:
                            return None
                        emitted_reasoning_any = True
                        return ThinkingDelta(ThinkingPart(text="\n\n".join(parts), dialect=self.dialect))

                    def _parse_responses_usage(raw_u: Any) -> Usage:
                        if not isinstance(raw_u, dict):
                            return Usage()
                        in_d = raw_u.get("input_tokens_details") if isinstance(raw_u.get("input_tokens_details"), dict) else {}
                        out_d = raw_u.get("output_tokens_details") if isinstance(raw_u.get("output_tokens_details"), dict) else {}
                        return Usage(
                            input_tokens=int(raw_u.get("input_tokens") or 0),
                            output_tokens=int(raw_u.get("output_tokens") or 0),
                            cached_tokens=int(in_d.get("cached_tokens") or 0),
                            thinking_tokens=int(out_d.get("reasoning_tokens") or 0),
                        )

                    def _record_annotation(ann: Any) -> None:
                        if not isinstance(ann, dict) or ann.get("type") != "url_citation":
                            return
                        src = safe_web_source({"url": ann.get("url"), "title": ann.get("title") or ""})
                        if src and src["url"] not in seen_urls:
                            seen_urls.add(src["url"])
                            sources.append(src)

                    for _ev_name, data in iter_sse_data(resp.iter_lines(), deadline=deadline):
                        if time.monotonic() >= deadline:
                            raise TimeoutError(f"{cfg.provider_label} stream exceeded turn deadline.")
                        if data == "[DONE]":
                            break
                        try:
                            event = json.loads(data)
                        except ValueError:
                            continue
                        if not isinstance(event, dict):
                            continue
                        etype = str(event.get("type") or "")
                        if etype == "response.output_text.delta":
                            delta = event.get("delta")
                            if isinstance(delta, str) and delta:
                                saw_text_delta = True
                                yield TextDelta(delta)
                        elif etype == "response.reasoning_summary_text.delta":
                            delta = event.get("delta")
                            if isinstance(delta, str) and delta:
                                sidx = int(event.get("summary_index") or 0)
                                is_new_part = sidx not in reasoning_by_index and bool(reasoning_by_index)
                                saw_delta_indices.add(sidx)
                                reasoning_by_index.setdefault(sidx, []).append(delta)
                                if is_new_part and not delta.startswith("\n"):
                                    yield ThinkingTextDelta("\n\n" + delta)
                                else:
                                    yield ThinkingTextDelta(delta)
                        elif etype == "response.reasoning_summary_text.done":
                            text_done = event.get("text")
                            sidx = int(event.get("summary_index") or 0)
                            if sidx not in saw_delta_indices and isinstance(text_done, str) and text_done:
                                is_new_part = sidx not in reasoning_by_index and bool(reasoning_by_index)
                                reasoning_by_index.setdefault(sidx, []).append(text_done)
                                if is_new_part and not text_done.startswith("\n"):
                                    yield ThinkingTextDelta("\n\n" + text_done)
                                else:
                                    yield ThinkingTextDelta(text_done)
                        elif etype == "response.output_text.annotation.added":
                            _record_annotation(event.get("annotation"))
                        elif etype == "response.output_item.added":
                            item = event.get("item")
                            if isinstance(item, dict) and item.get("type") == "function_call":
                                item_id = str(item.get("id") or item.get("call_id") or f"fc_{uuid4().hex[:12]}")
                                pending_calls[item_id] = {
                                    "call_id": str(item.get("call_id") or item_id),
                                    "name": str(item.get("name") or ""),
                                    "arguments": str(item.get("arguments") or ""),
                                }
                        elif etype == "response.function_call_arguments.delta":
                            item_id = str(event.get("item_id") or "")
                            entry = pending_calls.setdefault(item_id, {"call_id": item_id, "name": "", "arguments": ""})
                            delta = event.get("delta")
                            if isinstance(delta, str):
                                entry["arguments"] += delta
                        elif etype == "response.function_call_arguments.done":
                            item_id = str(event.get("item_id") or "")
                            entry = pending_calls.setdefault(item_id, {"call_id": item_id, "name": "", "arguments": ""})
                            if isinstance(event.get("arguments"), str):
                                entry["arguments"] = event["arguments"]
                            if isinstance(event.get("name"), str) and event["name"]:
                                entry["name"] = event["name"]
                        elif etype == "response.output_item.done":
                            item = event.get("item")
                            if isinstance(item, dict) and item.get("type") == "function_call":
                                item_id = str(item.get("id") or item.get("call_id") or "")
                                entry = pending_calls.pop(item_id, {})
                                call_id = str(item.get("call_id") or entry.get("call_id") or item_id or f"fc_{uuid4().hex[:12]}")
                                name = str(item.get("name") or entry.get("name") or "")
                                raw_args = str(item.get("arguments") or entry.get("arguments") or "")
                                if name and call_id not in emitted_call_ids:
                                    emitted_call_ids.add(call_id)
                                    saw_tool_call = True
                                    parsed_args, parse_err = parse_tool_arguments(raw_args)
                                    yield ToolCallComplete(ToolCallPart(
                                        call_id=call_id,
                                        name=name,
                                        arguments=parsed_args,
                                        provider_meta={"responses_item_id": item_id} if item_id else {},
                                        parse_error=parse_err,
                                    ))
                            elif isinstance(item, dict) and item.get("type") == "reasoning":
                                if not reasoning_by_index:
                                    for p_idx, part in enumerate(item.get("summary") or []):
                                        if isinstance(part, dict) and isinstance(part.get("text"), str) and part["text"]:
                                            is_new = p_idx > 0 and bool(reasoning_by_index)
                                            reasoning_by_index.setdefault(p_idx, []).append(part["text"])
                                            yield ThinkingTextDelta(
                                                ("\n\n" + part["text"]) if (is_new and not part["text"].startswith("\n")) else part["text"]
                                            )
                                flushed_r = _flush_reasoning()
                                if flushed_r is not None:
                                    yield flushed_r
                            elif isinstance(item, dict) and item.get("type") == "message":
                                for part in item.get("content") or []:
                                    if not isinstance(part, dict):
                                        continue
                                    for ann in part.get("annotations") or []:
                                        _record_annotation(ann)
                        elif etype in ("response.failed", "error"):
                            raw_err = event.get("error")
                            resp_obj = event.get("response")
                            if isinstance(raw_err, dict):
                                err: dict[str, Any] = raw_err
                            elif isinstance(resp_obj, dict) and isinstance(resp_obj.get("error"), dict):
                                err = resp_obj["error"]
                            else:
                                err = event
                            code = str(err.get("code") or "")
                            msg = str(err.get("message") or code or "Responses stream failed")
                            if code in ("invalid_api_key", "authentication_error", "account_deactivated"):
                                raise LLMAuthError(f"{cfg.provider_label}: {msg}", status_code=401)
                            if code in (
                                "subscription_sharing_usage_limit_exceeded",
                                "rate_limit_exceeded",
                                "insufficient_quota",
                                "too_many_requests",
                            ):
                                raise LLMError(f"{cfg.provider_label}: {msg}", status_code=429)
                            raise LLMError(f"{cfg.provider_label}: {msg}")
                        elif etype == "response.incomplete":
                            saw_terminal = True
                            resp_obj = event.get("response") if isinstance(event.get("response"), dict) else {}
                            details = resp_obj.get("incomplete_details") if isinstance(resp_obj.get("incomplete_details"), dict) else {}
                            reason = str(details.get("reason") or "")
                            if reason == "content_filter":
                                raise LLMError(f"{cfg.provider_label}: response blocked by content filter.")
                            if isinstance(resp_obj.get("usage"), dict):
                                usage = _parse_responses_usage(resp_obj["usage"])
                            stop_reason = "max_tokens"
                        elif etype == "response.completed":
                            completed = event.get("response") if isinstance(event.get("response"), dict) else {}
                            status = str(completed.get("status") or "completed")
                            if status != "completed":
                                raise LLMError(f"{cfg.provider_label}: Responses stream ended with status={status}.")
                            saw_terminal = True
                            usage = _parse_responses_usage(completed.get("usage"))
                            output_items = completed.get("output") or []
                            for item in output_items:
                                if not isinstance(item, dict):
                                    continue
                                if item.get("type") == "reasoning" and not emitted_reasoning_any and not reasoning_by_index:
                                    for p_idx, part in enumerate(item.get("summary") or []):
                                        if isinstance(part, dict) and isinstance(part.get("text"), str) and part["text"]:
                                            is_new = p_idx > 0 and bool(reasoning_by_index)
                                            reasoning_by_index.setdefault(p_idx, []).append(part["text"])
                                            yield ThinkingTextDelta(
                                                ("\n\n" + part["text"]) if (is_new and not part["text"].startswith("\n")) else part["text"]
                                            )
                                    flushed_r = _flush_reasoning()
                                    if flushed_r is not None:
                                        yield flushed_r
                                elif item.get("type") == "function_call":
                                    call_id = str(item.get("call_id") or item.get("id") or f"fc_{uuid4().hex[:12]}")
                                    name = str(item.get("name") or "")
                                    if name and call_id not in emitted_call_ids:
                                        emitted_call_ids.add(call_id)
                                        saw_tool_call = True
                                        parsed_args, parse_err = parse_tool_arguments(str(item.get("arguments") or ""))
                                        yield ToolCallComplete(ToolCallPart(
                                            call_id=call_id,
                                            name=name,
                                            arguments=parsed_args,
                                            parse_error=parse_err,
                                        ))
                                elif item.get("type") == "message":
                                    for part in item.get("content") or []:
                                        if not isinstance(part, dict):
                                            continue
                                        for ann in part.get("annotations") or []:
                                            _record_annotation(ann)
                            # Fallback text extraction when gateway omits output_text.delta events.
                            if not saw_text_delta:
                                out_text = completed.get("output_text")
                                if isinstance(out_text, str) and out_text:
                                    saw_text_delta = True
                                    yield TextDelta(out_text)
                                else:
                                    for item in output_items:
                                        if isinstance(item, dict) and item.get("type") == "message":
                                            for part in item.get("content") or []:
                                                if isinstance(part, dict) and part.get("type") == "output_text":
                                                    txt = part.get("text")
                                                    if isinstance(txt, str) and txt:
                                                        saw_text_delta = True
                                                        yield TextDelta(txt)

                    flushed_r = _flush_reasoning()
                    if flushed_r is not None:
                        yield flushed_r

                    if not saw_terminal:
                        raise LLMError(f"{cfg.provider_label}: stream ended before completion.")

                    yield StepComplete(
                        stop_reason="tool_use" if saw_tool_call else stop_reason,
                        usage=usage,
                        sources=tuple(sources),
                    )
            except LLMError as exc:
                _emit_chatgpt_voice_marker(exc, plan_usage=cfg.plan_usage)
                raise
        finally:
            client.close()
