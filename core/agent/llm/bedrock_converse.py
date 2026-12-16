"""CompletionPort using the AWS credential chain and Bedrock Converse."""

import hashlib
import json
import os
import random
import re
import threading
import time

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


_RETRYABLE_STATUS_CODES = frozenset({408, 429, 500, 502, 503, 504})
_RETRYABLE_ERROR_CODES = frozenset({
    "ThrottlingException",
    "TooManyRequestsException",
    "ServiceUnavailableException",
    "InternalServerException",
    "ModelTimeoutException",
    "RequestTimeout",
    "RequestTimeoutException",
})


def _env_hash(name: str) -> str:
    val = os.environ.get(name) or ""
    return hashlib.sha256(val.encode("utf-8")).hexdigest()[:16] if val else ""


def _is_retryable_bedrock_error(exc: Exception) -> bool:
    response = getattr(exc, "response", None)
    if not isinstance(response, dict):
        return False
    status = (response.get("ResponseMetadata") or {}).get("HTTPStatusCode")
    code = str((response.get("Error") or {}).get("Code") or "")
    return status in _RETRYABLE_STATUS_CODES or code in _RETRYABLE_ERROR_CODES


def converse_with_retry(
    client,
    request: dict,
    *,
    max_attempts: int = 3,
    base_delay: float = 0.25,
) -> dict:
    """Invoke ``client.converse(**request)`` with bounded exponential backoff + jitter on 429/5xx."""
    attempts = max(1, int(max_attempts))
    for attempt in range(attempts):
        try:
            return client.converse(**request)
        except Exception as exc:
            if attempt >= attempts - 1 or not _is_retryable_bedrock_error(exc):
                raise
            delay = min(2.0, base_delay * (2 ** attempt)) + random.uniform(0.0, 0.15)
            time.sleep(delay)
    raise AssertionError("unreachable")


def _cached_bedrock_client(timeout: float, *, region_name: str = "", force_sigv4: bool = False):
    connect_timeout = round(min(3.0, float(timeout)), 2)
    read_timeout = round(float(timeout), 2)
    resolved_region = (region_name or os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1").strip()
    has_bearer = (not force_sigv4) and bool((os.environ.get("AWS_BEARER_TOKEN_BEDROCK") or "").strip())
    key = (
        connect_timeout,
        read_timeout,
        resolved_region,
        os.environ.get("AWS_REGION") or "",
        os.environ.get("AWS_DEFAULT_REGION") or "",
        os.environ.get("AWS_ENDPOINT_URL") or "",
        os.environ.get("AWS_ENDPOINT_URL_BEDROCK_RUNTIME") or "",
        os.environ.get("AWS_PROFILE") or "",
        os.environ.get("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI") or "",
        os.environ.get("AWS_CONTAINER_CREDENTIALS_FULL_URI") or "",
        _env_hash("AWS_ACCESS_KEY_ID"),
        _env_hash("AWS_SECRET_ACCESS_KEY"),
        _env_hash("AWS_SESSION_TOKEN"),
        "" if force_sigv4 else _env_hash("AWS_BEARER_TOKEN_BEDROCK"),
        has_bearer,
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
    # Keep botocore retries at max_attempts=1 so converse_with_retry owns the single retry/backoff layer
    # (prevents 3x3=9 retry amplification on persistent 429/503 responses).
    # Strip empty AWS_PROFILE/AWS_DEFAULT_PROFILE (stamped blank by dispatch.py on non-profile modes)
    # under lock so botocore never raises ProfileNotFound(""), and ensure a fallback region_name.
    cfg_kwargs: dict = {
        "connect_timeout": connect_timeout,
        "read_timeout": read_timeout,
        "region_name": resolved_region,
        "retries": {"max_attempts": 1, "mode": "standard"},
    }
    if not has_bearer:
        # botocore's ScopedEnvTokenProvider treats AWS_BEARER_TOKEN_BEDROCK="" (stamped blank by
        # dispatch.py on IAM/SigV4 modes and forwarded verbatim by docker/k8s runtimes) as a present
        # empty bearer token, signing requests with `Authorization: Bearer ` instead of SigV4.
        # Pin SigV4 explicitly whenever no non-empty bearer token is configured.
        cfg_kwargs["auth_scheme_preference"] = "sigv4"
    with _CLIENT_CACHE_LOCK:
        cached = _CLIENT_CACHE.get(key)
        if cached is not None:
            return cached
        saved_blank_profiles: dict[str, str] = {}
        for prof_key in ("AWS_PROFILE", "AWS_DEFAULT_PROFILE"):
            if prof_key in os.environ and not os.environ[prof_key].strip():
                saved_blank_profiles[prof_key] = os.environ.pop(prof_key)
        try:
            client = boto3.client("bedrock-runtime", config=Config(**cfg_kwargs))
        finally:
            os.environ.update(saved_blank_profiles)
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
    low = (model_id or "").lower()
    return "anthropic.claude-" in low or "amazon.nova-" in low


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


def _parse_json_value(val, expected_type):
    if not isinstance(val, str):
        return val
    s = val.strip()
    if (expected_type is list and s.startswith("[")) or (expected_type is dict and s.startswith("{")):
        try:
            parsed = json.loads(s)
        except ValueError:
            return val
        if isinstance(parsed, expected_type):
            return parsed
    return val


def _normalize_tool_call_item(item):
    item = _parse_json_value(item, dict)
    if not isinstance(item, dict):
        return item
    out = dict(item)
    name = out.get("name")
    args = out.get("arguments")
    if name == "get_recent_transcript" and args is None and "arguments" in out:
        out["arguments"] = {}
        return out
    if name == "get_live_agenda" and (args is None or args == {}):
        out["arguments"] = {"section": "all"}
        return out
    args = _parse_json_value(args, dict)
    if not isinstance(args, dict):
        return out
    args = dict(args)
    if name == "calculate":
        if "context_handles" not in args or args.get("context_handles") is None:
            args["context_handles"] = []
        else:
            args["context_handles"] = _parse_json_value(args["context_handles"], list)
    elif "filters" in args:
        flt = args["filters"]
        if isinstance(flt, str) and flt.strip().lower() in ("null", "none", ""):
            args["filters"] = None
        else:
            flt = _parse_json_value(flt, dict)
            if isinstance(flt, dict):
                flt = dict(flt)
                if "entities" in flt:
                    if flt["entities"] is None or (isinstance(flt["entities"], str) and flt["entities"].strip().lower() in ("null", "none", "")):
                        flt["entities"] = []
                    else:
                        flt["entities"] = _parse_json_value(flt["entities"], list)
                if isinstance(flt.get("speaker_id"), str) and flt["speaker_id"].strip().lower() in ("null", "none", ""):
                    flt["speaker_id"] = None
                args["filters"] = flt
    out["arguments"] = args
    return out


def _unescape_structured_input(tool_input: dict, schema: dict) -> dict:
    """Repair Nova Lite double-JSON-encoded array/object fields and benign wire noise without weakening downstream validators."""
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
        if "null" in types and (s == "" or s.lower() in ("null", "none")):
            cleaned[key] = None
            continue
        if "array" in types and s.startswith("["):
            cleaned[key] = _parse_json_value(s, list)
        elif "object" in types and s.startswith("{"):
            cleaned[key] = _parse_json_value(s, dict)
    required = schema.get("required") if isinstance(schema, dict) else None
    if isinstance(required, list) and set(props) == {"tool_calls"} and (
        ("tool_calls" in cleaned and cleaned.get("tool_calls") is None) or not cleaned
    ):
        cleaned["tool_calls"] = []
    if isinstance(required, list) and "claims" in required and cleaned.get("claims") is None and (
        "claims" in cleaned
        or isinstance(cleaned.get("clarification"), str) and cleaned["clarification"].strip()
        or isinstance(cleaned.get("tool_calls"), list)
    ):
        cleaned["claims"] = []
    claims = cleaned.get("claims")
    if isinstance(claims, list):
        fixed_claims = []
        for item in claims:
            item = _parse_json_value(item, dict)
            if isinstance(item, dict):
                sids = item.get("source_ids")
                if isinstance(sids, str):
                    parsed_ids = _parse_json_value(sids, list)
                    if isinstance(parsed_ids, list):
                        item = dict(item, source_ids=parsed_ids)
                    elif _SOURCE_ID_RE.fullmatch(sids.strip()):
                        item = dict(item, source_ids=[sids.strip()])
            fixed_claims.append(item)
        cleaned["claims"] = fixed_claims
    calls = cleaned.get("tool_calls")
    if isinstance(calls, list):
        cleaned["tool_calls"] = [_normalize_tool_call_item(item) for item in calls]
    return cleaned


def _bedrock_max_tokens(default: int = 4096) -> int:
    raw = (os.environ.get("TINA_LLM_MAX_TOKENS") or "").strip()
    if raw:
        try:
            value = int(raw)
            if value >= 256:
                return min(value, 16384)
        except ValueError:
            pass
    return default


class BedrockConverseCompletion:
    name = "bedrock-converse"

    def __init__(self, *, model=None, timeout=120.0, client=None, max_tokens=None, temperature=None):
        if client is None:
            client = _cached_bedrock_client(timeout)
        self.client = client
        self.model = (model or "").strip() or os.environ.get("TINA_LLM_MODEL", "")
        self._max_tokens = int(max_tokens) if isinstance(max_tokens, int) and max_tokens > 0 else None
        self._temperature = float(temperature) if isinstance(temperature, (int, float)) else None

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
            "inferenceConfig": {"maxTokens": _bedrock_max_tokens(), "temperature": 0.0},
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
            response = converse_with_retry(self.client, request)
        except Exception as exc:
            if use_cache and _bedrock_cache_unsupported(exc):
                request["toolConfig"]["tools"][0]["toolSpec"]["inputSchema"]["json"] = schema
                request["system"] = [{"text": system}]
                try:
                    response = converse_with_retry(self.client, request)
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
            "inferenceConfig": {
                "maxTokens": self._max_tokens if self._max_tokens is not None else _bedrock_max_tokens(),
                "temperature": self._temperature if self._temperature is not None else 0.0,
            },
        }
        if system:
            request["system"] = (
                [{"text": system}, {"cachePoint": {"type": "default"}}]
                if use_cache else [{"text": system}]
            )
        try:
            response = converse_with_retry(self.client, request)
        except Exception as exc:
            if use_cache and _bedrock_cache_unsupported(exc):
                request["system"] = [{"text": system}]
                try:
                    response = converse_with_retry(self.client, request)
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
