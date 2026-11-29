"""CompletionPort using the AWS credential chain and Bedrock Converse."""

import hashlib
import json
import os
import re
import threading

from llm.errors import (
    LLMAuthError,
    LLMConfigError,
    LLMError,
    LLMResponseError,
    LLMStructuredOutputUnsupported,
)
from llm.ports import CompletionResult, schema_system

_STRUCTURED_TOOL_NAME = "tina_structured_output"
_PROMPT_CACHE_MIN_SYSTEM_CHARS = 3400
_SOURCE_ID_RE = re.compile(r"^s[0-9]+$")
_CLIENT_CACHE: dict[tuple, object] = {}
_CLIENT_CACHE_LOCK = threading.Lock()
_MAX_CACHED_CLIENTS = 16


def _cached_bedrock_client(timeout: float):
    connect_timeout = round(min(3.0, float(timeout)), 2)
    read_timeout = round(float(timeout), 2)
    bearer = os.environ.get("AWS_BEARER_TOKEN_BEDROCK") or ""
    bearer_hash = hashlib.sha256(bearer.encode("utf-8")).hexdigest()[:16] if bearer else ""
    key = (
        connect_timeout,
        read_timeout,
        os.environ.get("AWS_REGION") or "",
        os.environ.get("AWS_DEFAULT_REGION") or "",
        os.environ.get("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI") or "",
        bearer_hash,
    )
    with _CLIENT_CACHE_LOCK:
        cached = _CLIENT_CACHE.get(key)
        if cached is not None:
            return cached
    try:
        import boto3
        from botocore.config import Config
    except ImportError as exc:
        raise LLMConfigError("Bedrock Converse requires the AWS SDK") from exc
    client = boto3.client("bedrock-runtime", config=Config(
        connect_timeout=connect_timeout,
        read_timeout=read_timeout,
        retries={"total_max_attempts": 1},
    ))
    with _CLIENT_CACHE_LOCK:
        if len(_CLIENT_CACHE) >= _MAX_CACHED_CLIENTS:
            _CLIENT_CACHE.pop(next(iter(_CLIENT_CACHE)), None)
        _CLIENT_CACHE[key] = client
    return client


def _bedrock_structured_unsupported(exc: Exception) -> bool:
    response = getattr(exc, "response", None) or {}
    status = response.get("ResponseMetadata", {}).get("HTTPStatusCode")
    err = response.get("Error") or {}
    code = str(err.get("Code") or "")
    msg = str(err.get("Message") or "").lower()
    if status != 400 or code != "ValidationException":
        return False
    return any(term in msg for term in (
        "toolchoice", "tool choice", "toolconfig", "tool config",
        "tool use", "tooluse", "inputschema", "input schema",
        "doesn't support tool", "does not support tool",
    ))


def _supports_prompt_cache(model_id: str) -> bool:
    return "anthropic.claude-" in (model_id or "").lower()


def _bedrock_cache_unsupported(exc: Exception) -> bool:
    response = getattr(exc, "response", None) or {}
    status = response.get("ResponseMetadata", {}).get("HTTPStatusCode")
    err = response.get("Error") or {}
    code = str(err.get("Code") or "")
    msg = str(err.get("Message") or "").lower()
    if status != 400 or code != "ValidationException":
        return False
    return any(term in msg for term in ("cachepoint", "cache point", "prompt caching"))


def _cacheable_schema(schema):
    """Clone schema replacing dynamic source-id enums (s0, s1, ...) with a static regex pattern so Bedrock toolSpec stays cacheable."""
    if isinstance(schema, list):
        return [_cacheable_schema(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    enum = schema.get("enum")
    if (schema.get("type") == "string" and isinstance(enum, list) and enum
            and all(isinstance(v, str) and _SOURCE_ID_RE.fullmatch(v) for v in enum)):
        cloned = {k: _cacheable_schema(v) for k, v in schema.items() if k != "enum"}
        cloned["pattern"] = "^s[0-9]+$"
        return cloned
    return {k: _cacheable_schema(v) for k, v in schema.items()}


def _extract_usage(response: dict) -> dict:
    usage = response.get("usage", {})
    out = {
        "input_tokens": usage.get("inputTokens"),
        "output_tokens": usage.get("outputTokens"),
    }
    if usage.get("cacheReadInputTokens") is not None:
        out["cache_read_tokens"] = usage.get("cacheReadInputTokens")
    if usage.get("cacheWriteInputTokens") is not None:
        out["cache_write_tokens"] = usage.get("cacheWriteInputTokens")
    return out


def _unescape_structured_input(tool_input: dict, schema: dict) -> dict:
    """Repair Nova Lite double-JSON-encoded array/object fields without weakening downstream validators."""
    if not isinstance(tool_input, dict):
        return tool_input
    props = schema.get("properties") if isinstance(schema, dict) else None
    if not isinstance(props, dict):
        return tool_input
    cleaned = dict(tool_input)
    for key, spec in props.items():
        val = cleaned.get(key)
        if not isinstance(val, str) or not isinstance(spec, dict):
            continue
        declared = spec.get("type")
        types = set(declared) if isinstance(declared, list) else ({declared} if isinstance(declared, str) else set())
        s = val.strip()
        if "null" in types and s.lower() in ("null", "none"):
            cleaned[key] = None
            continue
        if ("array" in types and s.startswith("[")) or ("object" in types and s.startswith("{")):
            try:
                parsed = json.loads(s)
            except ValueError:
                continue
            if ("array" in types and isinstance(parsed, list)) or ("object" in types and isinstance(parsed, dict)):
                cleaned[key] = parsed
    claims = cleaned.get("claims")
    if isinstance(claims, list):
        fixed_claims = []
        for item in claims:
            if isinstance(item, dict) and isinstance(item.get("source_ids"), str) and item["source_ids"].strip().startswith("["):
                try:
                    parsed_ids = json.loads(item["source_ids"])
                    if isinstance(parsed_ids, list):
                        item = dict(item, source_ids=parsed_ids)
                except ValueError:
                    pass
            fixed_claims.append(item)
        cleaned["claims"] = fixed_claims
    calls = cleaned.get("tool_calls")
    if isinstance(calls, list):
        fixed_calls = []
        for item in calls:
            if isinstance(item, dict) and isinstance(item.get("arguments"), str) and item["arguments"].strip().startswith("{"):
                try:
                    parsed_args = json.loads(item["arguments"])
                    if isinstance(parsed_args, dict):
                        item = dict(item, arguments=parsed_args)
                except ValueError:
                    pass
            fixed_calls.append(item)
        cleaned["tool_calls"] = fixed_calls
    return cleaned


class BedrockConverseCompletion:
    name = "bedrock-converse"

    def __init__(self, *, model=None, timeout=120.0, client=None):
        if client is None:
            client = _cached_bedrock_client(timeout)
        self.client = client
        self.model = (model or "").strip() or os.environ.get("TINA_LLM_MODEL", "")

    def _target_model(self, model=None):
        target = (model or "").strip() or self.model
        if not target:
            raise LLMConfigError("Set TINA_LLM_MODEL to a Bedrock model ID")
        return target

    def complete_structured(self, prompt, *, system, schema, model=None):
        target = self._target_model(model)
        use_cache = bool(system) and len(system) >= _PROMPT_CACHE_MIN_SYSTEM_CHARS and _supports_prompt_cache(target)
        tool_schema = _cacheable_schema(schema) if use_cache else schema
        request = {
            "modelId": target,
            "messages": [{"role": "user", "content": [{"text": prompt}]}],
            "inferenceConfig": {"maxTokens": 2048, "temperature": 0.0},
            "toolConfig": {
                "tools": [{
                    "toolSpec": {
                        "name": _STRUCTURED_TOOL_NAME,
                        "description": "Return the structured JSON response matching the required schema.",
                        "inputSchema": {"json": tool_schema},
                    },
                }],
                "toolChoice": {"tool": {"name": _STRUCTURED_TOOL_NAME}},
            },
        }
        if system:
            request["system"] = (
                [{"text": system}, {"cachePoint": {"type": "default"}}]
                if use_cache else [{"text": system}]
            )
        try:
            response = self.client.converse(**request)
        except Exception as exc:
            if use_cache and _bedrock_cache_unsupported(exc):
                request["toolConfig"]["tools"][0]["toolSpec"]["inputSchema"]["json"] = schema
                request["system"] = [{"text": system}]
                try:
                    response = self.client.converse(**request)
                except Exception as retry_exc:
                    if _bedrock_structured_unsupported(retry_exc):
                        raise LLMStructuredOutputUnsupported("Bedrock model does not support structured tool output") from retry_exc
                    status = getattr(retry_exc, "response", {}).get("ResponseMetadata", {}).get("HTTPStatusCode")
                    error = LLMAuthError if status in (401, 403) else LLMError
                    raise error("Bedrock Converse request failed", status_code=status) from retry_exc
            else:
                if _bedrock_structured_unsupported(exc):
                    raise LLMStructuredOutputUnsupported("Bedrock model does not support structured tool output") from exc
                status = getattr(exc, "response", {}).get("ResponseMetadata", {}).get("HTTPStatusCode")
                error = LLMAuthError if status in (401, 403) else LLMError
                raise error("Bedrock Converse request failed", status_code=status) from exc
        try:
            content = response["output"]["message"]["content"]
            tool_input = next(
                (block["toolUse"]["input"] for block in content
                 if isinstance(block, dict) and isinstance(block.get("toolUse"), dict)
                 and block["toolUse"].get("name") == _STRUCTURED_TOOL_NAME),
                None,
            )
        except (KeyError, TypeError) as exc:
            raise LLMResponseError("Malformed Bedrock Converse structured response") from exc
        if not isinstance(tool_input, dict) or response.get("stopReason") not in ("tool_use", "end_turn"):
            raise LLMResponseError("Bedrock did not return the requested structured tool payload")
        tool_input = _unescape_structured_input(tool_input, schema)
        return CompletionResult(text=json.dumps(tool_input, ensure_ascii=False), model=target, usage=_extract_usage(response))

    def complete(self, prompt, *, system=None, model=None, response_schema=None):
        target = self._target_model(model)
        system = schema_system(system, response_schema)
        use_cache = bool(system) and len(system) >= _PROMPT_CACHE_MIN_SYSTEM_CHARS and _supports_prompt_cache(target)
        request = {
            "modelId": target,
            "messages": [{"role": "user", "content": [{"text": prompt}]}],
            "inferenceConfig": {"maxTokens": 2048, "temperature": 0.0},
        }
        if system:
            request["system"] = (
                [{"text": system}, {"cachePoint": {"type": "default"}}]
                if use_cache else [{"text": system}]
            )
        try:
            response = self.client.converse(**request)
        except Exception as exc:
            if use_cache and _bedrock_cache_unsupported(exc):
                request["system"] = [{"text": system}]
                try:
                    response = self.client.converse(**request)
                except Exception as retry_exc:
                    status = getattr(retry_exc, "response", {}).get("ResponseMetadata", {}).get("HTTPStatusCode")
                    error = LLMAuthError if status in (401, 403) else LLMError
                    raise error("Bedrock Converse request failed", status_code=status) from retry_exc
            else:
                status = getattr(exc, "response", {}).get("ResponseMetadata", {}).get("HTTPStatusCode")
                error = LLMAuthError if status in (401, 403) else LLMError
                raise error("Bedrock Converse request failed", status_code=status) from exc
        try:
            text = "".join(part["text"] for part in response["output"]["message"]["content"] if "text" in part)
        except (KeyError, TypeError) as exc:
            raise LLMResponseError("Malformed Bedrock Converse response") from exc
        if not text or response.get("stopReason") not in ("end_turn", "stop_sequence"):
            raise LLMResponseError("Bedrock did not finish a text completion")
        fence = re.fullmatch(r"```(?:json)?[ \t]*\r?\n(.*?)\r?\n```", text.strip(), re.DOTALL | re.IGNORECASE)
        if fence and system and "JSON" in system:
            try:
                value = json.loads(fence[1])
            except ValueError as exc:
                raise LLMResponseError("Invalid JSON in Bedrock completion") from exc
            if isinstance(value, dict):
                text = fence[1]
        return CompletionResult(text=text, model=target, usage=_extract_usage(response))
