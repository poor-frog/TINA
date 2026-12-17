"""AWS Bedrock ConverseStream transport (Amazon Nova Lite & Bedrock Claude + prompt caching)."""
from __future__ import annotations

import hashlib
import json
import re
import time
from typing import Any, Callable, Iterator, Optional
from uuid import uuid4

from llm.bedrock_converse import (
    _PROMPT_CACHE_MIN_SYSTEM_CHARS,
    _bedrock_cache_unsupported,
    _bedrock_structured_unsupported,
    _cacheable_schema,
    _cached_bedrock_client,
    _is_retryable_bedrock_error,
    _supports_prompt_cache,
    _unescape_structured_input,
)
from llm.errors import LLMAuthError, LLMConfigError, LLMError, LLMStructuredOutputUnsupported
from llm.http_client import redact_secrets, retry_delay
from llm.ports import schema_system
from llm.unified.transports.base import (
    STRUCTURED_OUTPUT_TOOL,
    normalize_messages,
    parse_tool_arguments,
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

_BEDROCK_TOOL_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_NOVA_MAX_OUTPUT_MODELS = ("amazon.nova-lite", "amazon.nova-micro", "amazon.nova-pro")


def _bedrock_tool_use_id(raw_id: str, id_map: dict[str, str]) -> str:
    """Ensure cross-provider call_ids strictly conform to Bedrock's [A-Za-z0-9_-]{1,64} rule."""
    if raw_id in id_map:
        return id_map[raw_id]
    if _BEDROCK_TOOL_ID_RE.fullmatch(raw_id):
        id_map[raw_id] = raw_id
        return raw_id
    sanitized = "br_" + hashlib.sha256(raw_id.encode("utf-8")).hexdigest()[:24]
    id_map[raw_id] = sanitized
    return sanitized


def _quantized_bedrock_timeout(remaining_sec: float) -> float:
    """Bucket client read_timeout so _CLIENT_CACHE hits consistently without exceeding deadline."""
    clamped = max(1.0, min(60.0, remaining_sec))
    for bucket in (60.0, 30.0, 15.0, 5.0):
        if clamped >= bucket:
            return bucket
    return round(clamped, 1)


def _effective_bedrock_max_tokens(model: str, requested: int) -> int:
    low = (model or "").lower()
    if any(tok in low for tok in _NOVA_MAX_OUTPUT_MODELS):
        return min(requested, 5000)
    return min(requested, 16384)


def _encode_messages(messages: list[CanonicalMessage], *, dialect: str) -> list[dict[str, Any]]:
    encoded: list[dict[str, Any]] = []
    id_map: dict[str, str] = {}
    for msg in messages:
        if msg.role == "user":
            if msg.text.strip():
                encoded.append({"role": "user", "content": [{"text": msg.text}]})
        elif msg.role == "assistant":
            blocks: list[dict[str, Any]] = []
            if msg.dialect == dialect and not msg.from_history:
                for th in msg.thinking:
                    if th.truncated:
                        continue
                    if th.redacted_data:
                        blocks.append({"reasoningContent": {"redactedContent": th.redacted_data.encode("latin-1", errors="ignore")}})
                    elif th.text or th.signature:
                        rt: dict[str, str] = {}
                        if th.text:
                            rt["text"] = th.text
                        if th.signature:
                            rt["signature"] = th.signature
                        blocks.append({"reasoningContent": {"reasoningText": rt}})
            if msg.text.strip():
                blocks.append({"text": msg.text})
            for tc in msg.tool_calls:
                blocks.append({
                    "toolUse": {
                        "toolUseId": _bedrock_tool_use_id(tc.call_id, id_map),
                        "name": tc.name,
                        "input": tc.arguments,
                    }
                })
            if not any("text" in b or "toolUse" in b for b in blocks):
                blocks = [{"text": "(no response)"}]
            encoded.append({"role": "assistant", "content": blocks})
        elif msg.role == "tool" and msg.tool_results:
            blocks = _encode_tool_results(msg.tool_results, id_map)
            if msg.text.strip():
                blocks.append({"text": msg.text.strip()})
            encoded.append({"role": "user", "content": blocks})
    return encoded


def _encode_tool_results(results: tuple, id_map: dict[str, str]) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    for tr in results:
        content_text = tr.content if tr.content else "(empty)"
        try:
            parsed = json.loads(content_text)
            content_item: dict[str, Any] = {"json": parsed} if isinstance(parsed, dict) else {"text": content_text}
        except ValueError:
            content_item = {"text": content_text}
        blocks.append({
            "toolResult": {
                "toolUseId": _bedrock_tool_use_id(tr.call_id, id_map),
                "content": [content_item],
                "status": "error" if tr.is_error else "success",
            }
        })
    return blocks


def _boto_http_status(exc: Exception) -> Optional[int]:
    resp = getattr(exc, "response", None)
    if not isinstance(resp, dict):
        return None
    meta = resp.get("ResponseMetadata")
    if not isinstance(meta, dict):
        return None
    code = meta.get("HTTPStatusCode")
    return code if isinstance(code, int) else None


def _boto_error_summary(exc: Exception, secrets: tuple[str, ...]) -> str:
    resp = getattr(exc, "response", None)
    if isinstance(resp, dict):
        err = resp.get("Error")
        if isinstance(err, dict):
            code = str(err.get("Code") or "").strip()
            msg = str(err.get("Message") or "").strip()
            joined = f"{code}: {msg}" if (code and msg) else (code or msg)
            if joined:
                return redact_secrets(joined, secrets)[:220]
    return redact_secrets(str(exc).strip(), secrets)[:220]


def _is_boto_timeout(exc: Exception) -> bool:
    name = type(exc).__name__
    return name in ("ReadTimeoutError", "ConnectTimeoutError") or isinstance(exc, TimeoutError)


class _ThinkingTagStripper:
    """Incremental stripper removing ``<thinking>...</thinking>`` from Amazon Nova text streams."""

    _OPEN = "<thinking>"
    _CLOSE = "</thinking>"

    def __init__(self) -> None:
        self._in_think = False
        self._buf = ""

    def feed(self, chunk: str) -> str:
        self._buf += chunk
        out: list[str] = []
        while self._buf:
            if self._in_think:
                idx = self._buf.find(self._CLOSE)
                if idx >= 0:
                    self._buf = self._buf[idx + len(self._CLOSE):]
                    self._in_think = False
                    continue
                keep = len(self._CLOSE) - 1
                if len(self._buf) > keep:
                    self._buf = self._buf[-keep:]
                break
            idx = self._buf.find(self._OPEN)
            if idx >= 0:
                if idx > 0:
                    out.append(self._buf[:idx])
                self._buf = self._buf[idx + len(self._OPEN):]
                self._in_think = True
                continue
            # Keep possible partial opening tag suffix buffered.
            tail = ""
            for k in range(min(len(self._OPEN) - 1, len(self._buf)), 0, -1):
                if self._buf.endswith(self._OPEN[:k]):
                    tail = self._buf[-k:]
                    out.append(self._buf[:-k])
                    self._buf = tail
                    return "".join(out)
            out.append(self._buf)
            self._buf = ""
        return "".join(out)

    def flush(self) -> str:
        if self._in_think:
            self._buf = ""
            return ""
        rem = self._buf
        self._buf = ""
        return rem


class BedrockConverseTransport:
    dialect = "bedrock"

    def __init__(self, *, client_factory: Optional[Callable[[float], Any]] = None) -> None:
        self._client_factory = client_factory or _cached_bedrock_client

    def preflight(self, cfg: TransportConfig) -> Optional[str]:
        if not cfg.model:
            return "No AWS Bedrock model is selected."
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

        sys_list: list[dict[str, Any]] = [{"text": b} for b in system_blocks if b.strip()]
        if output_schema is not None and tools:
            hint = schema_system("", output_schema)
            if hint:
                sys_list.append({"text": hint.strip()})
        sys_chars = sum(len(item["text"]) for item in sys_list)
        use_cache = bool(sys_list and sys_chars >= _PROMPT_CACHE_MIN_SYSTEM_CHARS and _supports_prompt_cache(cfg.model))

        forced_structured = output_schema is not None and not tools
        norm_messages = normalize_messages(messages, allow_tools=bool(tools))
        request: dict[str, Any] = {
            "modelId": cfg.model,
            "messages": _encode_messages(norm_messages, dialect=self.dialect),
            "inferenceConfig": {"maxTokens": _effective_bedrock_max_tokens(cfg.model, cfg.max_tokens)},
        }
        if sys_list:
            request["system"] = [*sys_list, {"cachePoint": {"type": "default"}}] if use_cache else list(sys_list)
        raw_struct_schema = output_schema
        if forced_structured and output_schema is not None:
            tool_schema = _cacheable_schema(output_schema) if use_cache else output_schema
            request["toolConfig"] = {
                "tools": [{
                    "toolSpec": {
                        "name": STRUCTURED_OUTPUT_TOOL,
                        "description": "Return the final structured JSON response matching the required schema.",
                        "inputSchema": {"json": tool_schema},
                    }
                }],
                "toolChoice": {"tool": {"name": STRUCTURED_OUTPUT_TOOL}},
            }
        elif tools:
            request["toolConfig"] = {
                "tools": [
                    {
                        "toolSpec": {
                            "name": t.name,
                            "description": t.description,
                            "inputSchema": {"json": t.parameters},
                        }
                    }
                    for t in tools
                ]
            }

        try:
            client = self._client_factory(_quantized_bedrock_timeout(deadline - time.monotonic()))
        except LLMError:
            raise
        except Exception as exc:
            name = type(exc).__name__
            detail = _boto_error_summary(exc, cfg.secrets)
            if name in ("NoRegionError", "ProfileNotFound"):
                raise LLMConfigError(f"Bedrock client configuration error ({name}): {detail}") from exc
            if name in ("NoCredentialsError", "PartialCredentialsError"):
                raise LLMAuthError(f"Bedrock credentials unavailable ({name}): {detail}", status_code=401) from exc
            raise LLMError(f"Bedrock client initialization failed: {detail}") from exc

        response = self._open_stream(
            client,
            request,
            forced_structured=forced_structured,
            raw_struct_schema=raw_struct_schema,
            secrets=cfg.secrets,
            deadline=deadline,
        )
        stream = response.get("stream")
        if stream is None:
            raise LLMError("Bedrock converse_stream returned no event stream.")

        is_nova = "amazon.nova" in (cfg.model or "").lower()
        stripper = _ThinkingTagStripper() if is_nova else None

        blocks: dict[int, dict[str, Any]] = {}
        usage = Usage()
        stop_reason = "end_turn"
        saw_tool_call = False
        saw_terminal = False
        saw_structured_tool = False
        buffered_forced_text: list[str] = []

        try:
            for event in stream:
                if time.monotonic() >= deadline:
                    raise TimeoutError("Bedrock stream exceeded turn deadline.")
                if not isinstance(event, dict):
                    continue
                if "contentBlockStart" in event:
                    start = event["contentBlockStart"]
                    idx = int(start.get("contentBlockIndex") or 0)
                    info = start.get("start") if isinstance(start.get("start"), dict) else {}
                    tu = info.get("toolUse") if isinstance(info.get("toolUse"), dict) else None
                    if tu:
                        blocks[idx] = {
                            "type": "toolUse",
                            "id": str(tu.get("toolUseId") or ""),
                            "name": str(tu.get("name") or ""),
                            "input_json": "",
                        }
                    else:
                        blocks[idx] = {"type": "text", "text": "", "reasoning": "", "signature": "", "redacted": ""}
                elif "contentBlockDelta" in event:
                    cbd = event["contentBlockDelta"]
                    idx = int(cbd.get("contentBlockIndex") or 0)
                    delta = cbd.get("delta") if isinstance(cbd.get("delta"), dict) else {}
                    slot = blocks.setdefault(
                        idx,
                        {"type": "text", "text": "", "reasoning": "", "signature": "", "redacted": "", "input_json": ""},
                    )
                    if isinstance(delta.get("text"), str) and delta["text"]:
                        piece = stripper.feed(delta["text"]) if stripper is not None else delta["text"]
                        if piece:
                            slot["text"] += piece
                            if forced_structured:
                                buffered_forced_text.append(piece)
                            else:
                                yield TextDelta(piece)
                    elif isinstance(delta.get("toolUse"), dict):
                        piece = delta["toolUse"].get("input")
                        if isinstance(piece, str):
                            slot["input_json"] += piece
                    elif isinstance(delta.get("reasoningContent"), dict):
                        rc = delta["reasoningContent"]
                        if isinstance(rc.get("text"), str) and rc["text"]:
                            slot["reasoning"] += rc["text"]
                            yield ThinkingTextDelta(rc["text"])
                        if isinstance(rc.get("signature"), str):
                            slot["signature"] += rc["signature"]
                        if isinstance(rc.get("redactedContent"), (bytes, bytearray)):
                            slot["redacted"] += rc["redactedContent"].decode("latin-1", errors="ignore")
                elif "contentBlockStop" in event:
                    idx = int(event["contentBlockStop"].get("contentBlockIndex") or 0)
                    slot = blocks.pop(idx, None)
                    if not slot:
                        continue
                    if slot["type"] == "toolUse" and slot["name"]:
                        parsed_args, parse_err = parse_tool_arguments(slot["input_json"])
                        if forced_structured and slot["name"] == STRUCTURED_OUTPUT_TOOL:
                            saw_structured_tool = True
                            if parse_err:
                                yield TextDelta(slot["input_json"])
                            else:
                                repaired = _unescape_structured_input(parsed_args, output_schema or {})
                                yield TextDelta(json.dumps(repaired, ensure_ascii=False))
                        else:
                            saw_tool_call = True
                            yield ToolCallComplete(ToolCallPart(
                                call_id=slot["id"] or f"br_{uuid4().hex[:12]}",
                                name=slot["name"],
                                arguments=parsed_args,
                                parse_error=parse_err,
                            ))
                    elif slot.get("reasoning") or slot.get("signature") or slot.get("redacted"):
                        yield ThinkingDelta(ThinkingPart(
                            text=slot.get("reasoning", ""),
                            signature=slot.get("signature", ""),
                            redacted_data=slot.get("redacted", ""),
                            dialect=self.dialect,
                        ))
                elif "messageStop" in event:
                    # Drain any unclosed content blocks (e.g. thinking or toolUse missing contentBlockStop).
                    for _bidx in sorted(list(blocks.keys())):
                        slot = blocks.pop(_bidx, None)
                        if not slot:
                            continue
                        if slot["type"] == "toolUse" and slot["name"]:
                            parsed_args, parse_err = parse_tool_arguments(slot["input_json"])
                            if forced_structured and slot["name"] == STRUCTURED_OUTPUT_TOOL:
                                saw_structured_tool = True
                                if parse_err:
                                    yield TextDelta(slot["input_json"])
                                else:
                                    repaired = _unescape_structured_input(parsed_args, output_schema or {})
                                    yield TextDelta(json.dumps(repaired, ensure_ascii=False))
                            else:
                                saw_tool_call = True
                                yield ToolCallComplete(ToolCallPart(
                                    call_id=slot["id"] or f"br_{uuid4().hex[:12]}",
                                    name=slot["name"],
                                    arguments=parsed_args,
                                    parse_error=parse_err,
                                ))
                        elif slot.get("reasoning") or slot.get("signature") or slot.get("redacted"):
                            yield ThinkingDelta(ThinkingPart(
                                text=slot.get("reasoning", ""),
                                signature=slot.get("signature", ""),
                                redacted_data=slot.get("redacted", ""),
                                dialect=self.dialect,
                            ))
                    saw_terminal = True
                    raw_stop = str(event["messageStop"].get("stopReason") or "")
                    if raw_stop == "max_tokens":
                        stop_reason = "max_tokens"
                    elif raw_stop == "tool_use" and not forced_structured:
                        stop_reason = "tool_use"
                elif "metadata" in event:
                    raw_u = event["metadata"].get("usage")
                    if isinstance(raw_u, dict):
                        usage = Usage(
                            input_tokens=int(raw_u.get("inputTokens") or 0),
                            output_tokens=int(raw_u.get("outputTokens") or 0),
                            cached_tokens=int(raw_u.get("cacheReadInputTokens") or 0),
                            cache_write_tokens=int(raw_u.get("cacheWriteInputTokens") or 0),
                        )
            if stripper is not None:
                rem = stripper.flush()
                if rem:
                    if forced_structured:
                        buffered_forced_text.append(rem)
                    else:
                        yield TextDelta(rem)
        except (LLMError, TimeoutError):
            raise
        except Exception as exc:
            if _is_boto_timeout(exc):
                raise TimeoutError(f"Bedrock stream timed out: {_boto_error_summary(exc, cfg.secrets)}") from exc
            status_code = _boto_http_status(exc)
            detail = _boto_error_summary(exc, cfg.secrets)
            if status_code in (401, 403):
                raise LLMAuthError(f"Bedrock authentication failed: {detail}", status_code=status_code) from exc
            raise LLMError(f"Bedrock stream interrupted: {detail}", status_code=status_code) from exc

        if not saw_terminal:
            raise LLMError("Bedrock stream ended before completion.")

        if forced_structured and not saw_structured_tool and buffered_forced_text:
            yield TextDelta("".join(buffered_forced_text))

        yield StepComplete(
            stop_reason="tool_use" if saw_tool_call else stop_reason,
            usage=usage,
        )

    @staticmethod
    def _open_stream(
        client: Any,
        request: dict[str, Any],
        *,
        forced_structured: bool,
        raw_struct_schema: Optional[dict[str, Any]],
        secrets: tuple[str, ...],
        deadline: float,
        max_retries: int = 2,
    ) -> dict[str, Any]:
        req = dict(request)
        retried_without_cache = False
        retry_count = 0
        while True:
            if deadline - time.monotonic() <= 0.5:
                raise TimeoutError("Bedrock request timed out before sending.")
            try:
                return client.converse_stream(**req)
            except Exception as exc:
                if not retried_without_cache and _bedrock_cache_unsupported(exc) and isinstance(req.get("system"), list):
                    req = {**req, "system": [b for b in req["system"] if "cachePoint" not in b]}
                    if forced_structured and raw_struct_schema is not None and isinstance(req.get("toolConfig"), dict):
                        req["toolConfig"] = {
                            **req["toolConfig"],
                            "tools": [{
                                "toolSpec": {
                                    "name": STRUCTURED_OUTPUT_TOOL,
                                    "description": "Return the final structured JSON response matching the required schema.",
                                    "inputSchema": {"json": raw_struct_schema},
                                }
                            }],
                        }
                    retried_without_cache = True
                    continue
                if forced_structured and _bedrock_structured_unsupported(exc):
                    raise LLMStructuredOutputUnsupported("Bedrock model rejected structured output tool.") from exc
                if _is_retryable_bedrock_error(exc) and retry_count < max_retries:
                    delay = retry_delay(retry_count, None, deadline - time.monotonic())
                    if delay is not None:
                        retry_count += 1
                        time.sleep(delay)
                        continue
                if _is_boto_timeout(exc):
                    raise TimeoutError(f"Bedrock request timed out: {_boto_error_summary(exc, secrets)}") from exc
                status_code = _boto_http_status(exc)
                detail = _boto_error_summary(exc, secrets)
                if status_code in (401, 403):
                    raise LLMAuthError(f"Bedrock authentication failed: {detail}", status_code=status_code) from exc
                raise LLMError(f"Bedrock Converse stream request failed: {detail}", status_code=status_code) from exc
