"""Native Google Gemini v1beta SSE streaming transport (preserves thoughtSignature across turns)."""
from __future__ import annotations

import json
import time
from typing import Any, Iterator, Optional
from urllib.parse import quote
from uuid import uuid4

import httpx

from llm.errors import (
    LLMAuthError,
    LLMConfigError,
    LLMError,
    LLMStructuredOutputUnsupported,
    structured_output_unsupported,
)
from llm.http_client import make_http_client
from llm.ports import schema_system
from llm.unified.transports.base import iter_sse_data, normalize_messages, stream_with_retry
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

_GEMINI_UNSUPPORTED_SCHEMA_KEYS = frozenset({
    "$schema",
    "$id",
    "$defs",
    "definitions",
    "$ref",
    "additionalProperties",
    "default",
    "const",
    "examples",
    "title",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "propertyNames",
    "patternProperties",
})
_GEMINI_SKIP_THOUGHT_SIG = "skip_thought_signature_validator"
_GEMINI_ERROR_FINISH_REASONS = frozenset({
    "SAFETY",
    "RECITATION",
    "MALFORMED_FUNCTION_CALL",
    "PROHIBITED_CONTENT",
    "BLOCKLIST",
    "SPII",
})


def _sanitize_gemini_schema(schema: Any) -> Any:
    """Recursively convert JSON Schema dicts into Gemini v1beta OpenAPI-subset Schema objects."""
    if isinstance(schema, list):
        return [_sanitize_gemini_schema(v) for v in schema]
    if not isinstance(schema, dict):
        return schema

    out: dict[str, Any] = {}
    nullable = False
    for k, v in schema.items():
        if k in _GEMINI_UNSUPPORTED_SCHEMA_KEYS:
            continue
        if k == "type" and isinstance(v, list):
            non_null = [t for t in v if isinstance(t, str) and t != "null"]
            if "null" in v:
                nullable = True
            out["type"] = non_null[0] if non_null else "string"
        elif k == "properties" and isinstance(v, dict):
            cleaned_props = {
                str(pk): _sanitize_gemini_schema(pv)
                for pk, pv in v.items()
                if isinstance(pv, dict)
            }
            if cleaned_props:
                out["properties"] = cleaned_props
        elif k in ("anyOf", "oneOf") and isinstance(v, list):
            non_null = [item for item in v if not (isinstance(item, dict) and item.get("type") == "null")]
            if len(non_null) < len(v):
                nullable = True
            if len(non_null) == 1 and isinstance(non_null[0], dict):
                merged = _sanitize_gemini_schema(non_null[0])
                if isinstance(merged, dict):
                    out.update(merged)
            elif non_null:
                out["anyOf"] = [_sanitize_gemini_schema(item) for item in non_null]
        else:
            out[k] = _sanitize_gemini_schema(v)
    if nullable:
        out["nullable"] = True
    if out.get("type") == "array" and not isinstance(out.get("items"), dict):
        # Gemini v1beta strictly requires `items` on every ARRAY schema node.
        out["items"] = {"type": "string"}
    if "required" in out and isinstance(out["required"], list):
        props = out.get("properties") if isinstance(out.get("properties"), dict) else {}
        out["required"] = [r for r in out["required"] if r in props]
        if not out["required"]:
            out.pop("required", None)
    return out


def _gemini_tool_declaration(tool: ToolSchema) -> dict[str, Any]:
    decl: dict[str, Any] = {
        "name": tool.name,
        "description": tool.description,
    }
    params = _sanitize_gemini_schema(tool.parameters)
    # Gemini v1beta rejects OBJECT parameters with empty or missing properties.
    if isinstance(params, dict) and isinstance(params.get("properties"), dict) and params["properties"]:
        decl["parameters"] = params
    return decl


def _encode_contents(messages: list[CanonicalMessage], *, dialect: str) -> list[dict[str, Any]]:
    contents: list[dict[str, Any]] = []
    # Track native Gemini call IDs (only echoed back when Gemini originally issued fc["id"]).
    native_ids: dict[str, str] = {}
    for msg in messages:
        if msg.role == "user":
            if msg.text.strip():
                contents.append({"role": "user", "parts": [{"text": msg.text}]})
        elif msg.role == "assistant":
            parts: list[dict[str, Any]] = []
            if msg.dialect == dialect:
                for th in msg.thinking:
                    if th.text or th.signature:
                        part: dict[str, Any] = {"thought": True}
                        if th.text:
                            part["text"] = th.text
                        if th.signature:
                            part["thoughtSignature"] = th.signature
                        parts.append(part)
            if msg.text.strip():
                text_part: dict[str, Any] = {"text": msg.text}
                if msg.dialect == dialect:
                    tsig = msg.provider_meta.get("gemini_thought_signature")
                    if isinstance(tsig, str) and tsig:
                        text_part["thoughtSignature"] = tsig
                parts.append(text_part)
            for tc in msg.tool_calls:
                fc_obj: dict[str, Any] = {
                    "name": tc.name,
                    "args": tc.arguments,
                }
                native_id = tc.provider_meta.get("gemini_call_id")
                if isinstance(native_id, str) and native_id:
                    fc_obj["id"] = native_id
                    native_ids[tc.call_id] = native_id
                fc_part: dict[str, Any] = {"functionCall": fc_obj}
                if msg.dialect == dialect:
                    sig = tc.provider_meta.get("gemini_thought_signature")
                    if isinstance(sig, str) and sig:
                        fc_part["thoughtSignature"] = sig
                    else:
                        fc_part["thoughtSignature"] = _GEMINI_SKIP_THOUGHT_SIG
                else:
                    # Cross-provider replay into Gemini 3 requires validator bypass sentinel on functionCall parts.
                    fc_part["thoughtSignature"] = _GEMINI_SKIP_THOUGHT_SIG
                parts.append(fc_part)
            if not parts:
                parts.append({"text": "(no response)"})
            contents.append({"role": "model", "parts": parts})
        elif msg.role == "tool" and msg.tool_results:
            contents.append({"role": "user", "parts": _encode_tool_results(msg.tool_results, native_ids)})
    return contents


def _encode_tool_results(results: tuple, native_ids: dict[str, str]) -> list[dict[str, Any]]:
    parts: list[dict[str, Any]] = []
    for tr in results:
        try:
            parsed = json.loads(tr.content)
            response_obj = parsed if isinstance(parsed, dict) else {"result": parsed}
        except ValueError:
            response_obj = {"result": tr.content}
        fn_resp: dict[str, Any] = {"name": tr.name, "response": response_obj}
        native_id = native_ids.get(tr.call_id)
        if native_id:
            fn_resp["id"] = native_id
        parts.append({"functionResponse": fn_resp})
    return parts


class GeminiTransport:
    dialect = "gemini"

    def __init__(self, *, http_transport: Optional[httpx.BaseTransport] = None) -> None:
        self._http_transport = http_transport

    def preflight(self, cfg: TransportConfig) -> Optional[str]:
        if not cfg.api_key:
            return "Gemini API key is missing. Add it in Settings → Models."
        if not cfg.model:
            return "No Gemini model is selected."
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

        base = (cfg.base_url or "https://generativelanguage.googleapis.com/v1beta").rstrip("/")
        model_id = cfg.model[len("models/"):] if cfg.model.startswith("models/") else cfg.model
        url = f"{base}/models/{quote(model_id, safe='')}:streamGenerateContent?alt=sse"
        headers = {"x-goog-api-key": cfg.api_key, "Content-Type": "application/json"}

        # Gemini v1beta rejects combining responseMimeType="application/json" with functionDeclarations.
        use_native_schema = output_schema is not None and not tools
        gen_config: dict[str, Any] = {"maxOutputTokens": cfg.max_tokens}
        if use_native_schema and output_schema is not None:
            gen_config["responseMimeType"] = "application/json"
            gen_config["responseJsonSchema"] = output_schema

        effective_system = [b for b in system_blocks if b.strip()]
        if output_schema is not None and not use_native_schema:
            hint = schema_system("", output_schema)
            if hint:
                effective_system.append(hint.strip())

        norm_messages = normalize_messages(messages, allow_tools=bool(tools))
        body: dict[str, Any] = {
            "contents": _encode_contents(norm_messages, dialect=self.dialect),
            "generationConfig": gen_config,
        }
        system_text = "\n\n".join(effective_system)
        if system_text:
            body["systemInstruction"] = {"parts": [{"text": system_text}]}
        if tools:
            body["tools"] = [{
                "functionDeclarations": [_gemini_tool_declaration(t) for t in tools]
            }]

        def _check_non_2xx(status_code: int, raw_body: str, resp: httpx.Response) -> None:
            if not use_native_schema or status_code not in (400, 422):
                return
            if structured_output_unsupported(resp, "response_format") or structured_output_unsupported(resp, "responseJsonSchema"):
                raise LLMStructuredOutputUnsupported("Gemini rejected responseJsonSchema.")
            low = raw_body.lower()
            if "invalid_argument" in low and any(
                tok in low
                for tok in (
                    "responsejsonschema",
                    "response_schema",
                    "responseschema",
                    "json_schema",
                    "responsemimetype",
                    "response mime type",
                    "additionalproperties",
                )
            ):
                raise LLMStructuredOutputUnsupported("Gemini rejected responseJsonSchema.")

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
                usage = Usage()
                stop_reason = "end_turn"
                saw_tool_call = False
                saw_text = False
                saw_terminal = False
                thought_texts: list[str] = []
                thought_sig = ""

                def _flush_thought() -> Optional[ThinkingDelta]:
                    nonlocal thought_sig
                    if not thought_texts and not thought_sig:
                        return None
                    part = ThinkingPart(
                        text="".join(thought_texts),
                        signature=thought_sig,
                        dialect=self.dialect,
                    )
                    thought_texts.clear()
                    thought_sig = ""
                    return ThinkingDelta(part)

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
                    if isinstance(chunk.get("error"), dict):
                        err = chunk["error"]
                        code = err.get("code")
                        msg = str(err.get("message") or "Gemini stream error")
                        if code in (401, 403):
                            raise LLMAuthError(f"{cfg.provider_label}: {msg}", status_code=code)
                        raise LLMError(f"{cfg.provider_label}: {msg}", status_code=code if isinstance(code, int) else None)
                    feedback = chunk.get("promptFeedback")
                    if isinstance(feedback, dict) and feedback.get("blockReason"):
                        raise LLMError(f"{cfg.provider_label}: prompt blocked ({feedback['blockReason']}).")
                    raw_u = chunk.get("usageMetadata")
                    if isinstance(raw_u, dict):
                        usage = Usage(
                            input_tokens=int(raw_u.get("promptTokenCount") or 0),
                            output_tokens=int(raw_u.get("candidatesTokenCount") or 0),
                            cached_tokens=int(raw_u.get("cachedContentTokenCount") or 0),
                            thinking_tokens=int(raw_u.get("thoughtsTokenCount") or 0),
                        )
                    candidates = chunk.get("candidates")
                    if not isinstance(candidates, list) or not candidates:
                        continue
                    cand = candidates[0] if isinstance(candidates[0], dict) else {}
                    content = cand.get("content") if isinstance(cand.get("content"), dict) else {}
                    for part in content.get("parts") or []:
                        if not isinstance(part, dict):
                            continue
                        if part.get("thought") is True:
                            if isinstance(part.get("text"), str) and part["text"]:
                                thought_texts.append(part["text"])
                                yield ThinkingTextDelta(part["text"])
                            if isinstance(part.get("thoughtSignature"), str) and part["thoughtSignature"]:
                                thought_sig = part["thoughtSignature"]
                            continue
                        # Flush any coalesced thought delta before text/functionCall parts.
                        flushed = _flush_thought()
                        if flushed is not None:
                            yield flushed
                        part_sig = part.get("thoughtSignature")
                        sig_meta = {"gemini_thought_signature": part_sig} if isinstance(part_sig, str) and part_sig else {}
                        if isinstance(part.get("text"), str):
                            if part["text"]:
                                saw_text = True
                                yield TextDelta(part["text"], provider_meta=sig_meta)
                            elif sig_meta:
                                # Preserve signature-only non-thought part.
                                yield TextDelta("", provider_meta=sig_meta)
                        fc = part.get("functionCall")
                        if isinstance(fc, dict) and isinstance(fc.get("name"), str) and fc["name"]:
                            saw_tool_call = True
                            native_id = fc.get("id") if isinstance(fc.get("id"), str) and fc["id"] else ""
                            call_id = native_id or f"gem_{uuid4().hex[:12]}"
                            args = fc.get("args") if isinstance(fc.get("args"), dict) else {}
                            meta = dict(sig_meta)
                            if native_id:
                                meta["gemini_call_id"] = native_id
                            yield ToolCallComplete(ToolCallPart(
                                call_id=call_id,
                                name=fc["name"],
                                arguments=args,
                                provider_meta=meta,
                            ))
                    finish = str(cand.get("finishReason") or "")
                    if finish:
                        saw_terminal = True
                        if finish in _GEMINI_ERROR_FINISH_REASONS and not saw_text and not saw_tool_call:
                            raise LLMError(f"{cfg.provider_label}: generation stopped ({finish}).")
                        if finish == "MAX_TOKENS":
                            stop_reason = "max_tokens"

                flushed = _flush_thought()
                if flushed is not None:
                    yield flushed

                if not saw_terminal:
                    raise LLMError(f"{cfg.provider_label}: stream ended before completion.")

                yield StepComplete(
                    stop_reason="tool_use" if saw_tool_call else stop_reason,
                    usage=usage,
                )
        finally:
            client.close()
