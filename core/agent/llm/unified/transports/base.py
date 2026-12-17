"""StreamingToolTransport protocol, message normalization, config resolution, and shared wire helpers."""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
import time
from typing import Any, Iterator, Optional, Protocol

import httpx

from llm.errors import LLMAuthError, LLMConfigError, LLMError
from llm.http_client import (
    RETRYABLE_STATUSES,
    configured_https_proxy_secrets,
    extract_error_reason,
    redact_secrets,
    retry_delay,
)
from llm.unified.types import (
    CanonicalMessage,
    StreamEvent,
    ToolCallPart,
    ToolResultPart,
    ToolSchema,
    TransportConfig,
)

STRUCTURED_OUTPUT_TOOL = "tina_structured_output"
_MAX_ERROR_BODY_BYTES = 65_536


class StreamingToolTransport(Protocol):
    """Uniform streaming step interface implemented by each provider wire adapter."""

    dialect: str

    def preflight(self, cfg: TransportConfig) -> Optional[str]: ...

    def stream_step(
        self,
        *,
        cfg: TransportConfig,
        system_blocks: list[str],
        messages: list[CanonicalMessage],
        tools: list[ToolSchema],
        output_schema: Optional[dict[str, Any]] = None,
        deadline: float,
    ) -> Iterator[StreamEvent]: ...


def parse_tool_arguments(raw: Any) -> tuple[dict[str, Any], str]:
    """Parse tool-call JSON arguments strictly, returning ``(args_dict, parse_error)``."""
    if isinstance(raw, dict):
        return raw, ""
    text = (raw if isinstance(raw, str) else "").strip()
    if not text:
        return {}, ""
    try:
        parsed = json.loads(text)
    except ValueError as exc:
        return {}, f"Invalid JSON arguments: {exc}"
    if parsed is None:
        return {}, ""
    if not isinstance(parsed, dict):
        return {}, "Tool arguments must be a JSON object."
    return parsed, ""


def parse_json_arguments(raw: str) -> dict[str, Any]:
    """Back-compat helper returning parsed dict (empty dict on parse error)."""
    args, _err = parse_tool_arguments(raw)
    return args


def iter_sse_data(
    lines: Iterator[str],
    *,
    deadline: Optional[float] = None,
) -> Iterator[tuple[str, str]]:
    """Yield ``(event_name, data_payload)`` pairs per WHATWG SSE spec with deadline checks."""
    event_name = ""
    data_lines: list[str] = []
    for raw_line in lines:
        if deadline is not None and time.monotonic() >= deadline:
            raise TimeoutError("SSE stream exceeded turn deadline.")
        line = raw_line.rstrip("\r")
        if not line:
            if data_lines:
                yield event_name, "\n".join(data_lines)
            event_name = ""
            data_lines = []
            continue
        if line.startswith(":"):
            continue
        if line.startswith("event:"):
            payload = line[6:]
            event_name = (payload[1:] if payload.startswith(" ") else payload).strip()
        elif line.startswith("data:"):
            payload = line[5:]
            if payload.startswith(" "):
                payload = payload[1:]
            data_lines.append(payload)
    if data_lines:
        yield event_name, "\n".join(data_lines)


def _read_bounded_response_body(resp: httpx.Response, max_bytes: int = _MAX_ERROR_BODY_BYTES) -> str:
    buf = bytearray()
    for chunk in resp.iter_bytes():
        buf.extend(chunk)
        if len(buf) >= max_bytes:
            del buf[max_bytes:]
            break
    return buf.decode("utf-8", errors="replace")


def raise_http_error(
    provider_label: str,
    status_code: int,
    body: str,
    secrets: tuple[str, ...],
) -> None:
    reason = extract_error_reason(body, secrets)
    suffix = f": {reason}" if reason else ""
    if status_code in (401, 403):
        raise LLMAuthError(f"{provider_label} authentication failed (HTTP {status_code}){suffix}", status_code=status_code)
    raise LLMError(f"{provider_label} request failed (HTTP {status_code}){suffix}", status_code=status_code)


@contextmanager
def stream_with_retry(
    client: httpx.Client,
    *,
    method: str,
    url: str,
    headers: dict[str, str],
    json_body: dict[str, Any],
    provider_label: str,
    secrets: tuple[str, ...],
    deadline: float,
    max_retries: int = 2,
    on_non_2xx: Optional[Any] = None,
) -> Iterator[httpx.Response]:
    """Context manager yielding a 2xx streaming ``httpx.Response`` with bounded retry on 429/5xx/timeouts."""
    for attempt in range(max_retries + 1):
        remaining = deadline - time.monotonic()
        if remaining <= 0.5:
            raise TimeoutError(f"{provider_label} request timed out before sending.")
        req_timeout = httpx.Timeout(min(remaining, 120.0), connect=min(15.0, remaining))
        try:
            ctx = client.stream(method, url, headers=headers, json=json_body, timeout=req_timeout)
            resp = ctx.__enter__()
        except httpx.TimeoutException as exc:
            if attempt < max_retries:
                delay = retry_delay(attempt, None, deadline - time.monotonic())
                if delay is not None:
                    time.sleep(delay)
                    continue
            raise TimeoutError(f"{provider_label} timed out: {redact_secrets(str(exc), secrets)[:200]}") from exc
        except httpx.HTTPError as exc:
            if attempt < max_retries:
                delay = retry_delay(attempt, None, deadline - time.monotonic())
                if delay is not None:
                    time.sleep(delay)
                    continue
            raise LLMError(f"{provider_label} transport error: {redact_secrets(str(exc), secrets)[:200]}") from exc

        if 200 <= resp.status_code < 300:
            try:
                yield resp
            except httpx.TimeoutException as exc:
                raise TimeoutError(
                    f"{provider_label} stream timed out: {redact_secrets(str(exc), secrets)[:200]}"
                ) from exc
            except httpx.HTTPError as exc:
                raise LLMError(
                    f"{provider_label} stream interrupted: {redact_secrets(str(exc), secrets)[:200]}"
                ) from exc
            finally:
                ctx.__exit__(None, None, None)
            return

        status_code = resp.status_code
        retry_after = resp.headers.get("retry-after")
        try:
            raw_body = _read_bounded_response_body(resp)
        except httpx.HTTPError as exc:
            ctx.__exit__(None, None, None)
            if attempt < max_retries:
                delay = retry_delay(attempt, retry_after, deadline - time.monotonic())
                if delay is not None:
                    time.sleep(delay)
                    continue
            raise LLMError(f"{provider_label} error body read failed (HTTP {status_code}): {redact_secrets(str(exc), secrets)[:160]}", status_code=status_code) from exc
        else:
            ctx.__exit__(None, None, None)

        if on_non_2xx is not None:
            on_non_2xx(status_code, raw_body, resp)

        if status_code in RETRYABLE_STATUSES and attempt < max_retries:
            delay = retry_delay(attempt, retry_after, deadline - time.monotonic())
            if delay is not None:
                time.sleep(delay)
                continue
        raise_http_error(provider_label, status_code, raw_body, secrets)
    raise LLMError(f"{provider_label} request failed after retries.")


def _summarize_tool_calls(calls: tuple[ToolCallPart, ...]) -> str:
    lines: list[str] = []
    for tc in calls:
        args_preview = json.dumps(tc.arguments, ensure_ascii=False)[:300]
        lines.append(f"[Used tool {tc.name}({args_preview})]")
    return "\n".join(lines)


def _summarize_tool_results(results: tuple[ToolResultPart, ...]) -> str:
    lines: list[str] = []
    for tr in results:
        label = tr.name or tr.call_id
        snippet = tr.content[:1200]
        lines.append(f"[Tool result {label}: {snippet}]")
    return "\n".join(lines)


def normalize_messages(
    messages: list[CanonicalMessage],
    *,
    allow_tools: bool,
) -> list[CanonicalMessage]:
    """Normalize conversation messages for strict provider role alternation and tool pairing.

    - Expands legacy assistant messages carrying both ``tool_calls`` and ``tool_results``.
    - When ``allow_tools=False`` (e.g. ``MAX_TOOL_STEPS`` synthesis or no-tool resumed turns),
      converts historical tool calls/results into compact plain text so Bedrock/Anthropic never
      receive ``toolUse``/``toolResult`` blocks when ``toolConfig``/``tools`` is omitted.
    - Reconciles ``call_id`` pairs between ``assistant(tool_calls)`` and ``tool(tool_results)``.
    - Guarantees conversation starts with ``role="user"`` and never emits consecutive same-role
      plain turns or empty assistant messages that get dropped between two user turns.
    """
    # 1. Expand any combined assistant(tool_calls + tool_results) records.
    expanded: list[CanonicalMessage] = []
    for msg in messages:
        if msg.role == "assistant" and msg.tool_calls and msg.tool_results:
            expanded.append(CanonicalMessage(
                role="assistant",
                text="",
                thinking=msg.thinking,
                tool_calls=msg.tool_calls,
                dialect=msg.dialect,
                external_taint=msg.external_taint,
                from_history=msg.from_history,
            ))
            expanded.append(CanonicalMessage(
                role="tool",
                tool_results=msg.tool_results,
                dialect=msg.dialect,
                from_history=msg.from_history,
            ))
            if msg.text.strip():
                expanded.append(CanonicalMessage(
                    role="assistant",
                    text=msg.text,
                    dialect=msg.dialect,
                    external_taint=msg.external_taint,
                    sources=msg.sources,
                    provider_meta=msg.provider_meta,
                    from_history=msg.from_history,
                ))
        else:
            expanded.append(msg)

    # 2. If tools are disallowed on this step, flatten tool_calls/tool_results into text turns.
    if not allow_tools:
        flattened: list[CanonicalMessage] = []
        for msg in expanded:
            if msg.role == "tool":
                parts = [p for p in (_summarize_tool_results(msg.tool_results), msg.text.strip()) if p]
                if parts:
                    flattened.append(CanonicalMessage(role="user", text="\n".join(parts), from_history=msg.from_history))
            elif msg.role == "assistant" and msg.tool_calls:
                parts = [p for p in (msg.text.strip(), _summarize_tool_calls(msg.tool_calls)) if p]
                flattened.append(CanonicalMessage(
                    role="assistant",
                    text="\n".join(parts) or "(tool step)",
                    dialect=msg.dialect,
                    from_history=msg.from_history,
                ))
            else:
                flattened.append(msg)
        expanded = flattened

    # 3. Reconcile paired assistant(tool_calls) -> tool(tool_results) when allow_tools=True.
    reconciled: list[CanonicalMessage] = []
    i = 0
    while i < len(expanded):
        msg = expanded[i]
        if msg.role == "assistant" and msg.tool_calls:
            valid_calls = tuple(tc for tc in msg.tool_calls if tc.call_id and tc.name)
            if not valid_calls:
                reconciled.append(CanonicalMessage(
                    role="assistant",
                    text=msg.text.strip() or "(no response)",
                    thinking=msg.thinking,
                    dialect=msg.dialect,
                    provider_meta=msg.provider_meta,
                    from_history=msg.from_history,
                ))
                i += 1
                continue
            reconciled.append(CanonicalMessage(
                role="assistant",
                text=msg.text,
                thinking=msg.thinking,
                tool_calls=valid_calls,
                dialect=msg.dialect,
                external_taint=msg.external_taint,
                provider_meta=msg.provider_meta,
                from_history=msg.from_history,
            ))
            raw_results: list[ToolResultPart] = []
            tool_notes: list[str] = []
            j = i + 1
            while j < len(expanded) and expanded[j].role == "tool":
                raw_results.extend(expanded[j].tool_results)
                if expanded[j].text.strip():
                    tool_notes.append(expanded[j].text.strip())
                j += 1
            by_id = {tr.call_id: tr for tr in raw_results if tr.call_id}
            paired_results = tuple(
                by_id.get(
                    tc.call_id,
                    ToolResultPart(
                        call_id=tc.call_id,
                        name=tc.name,
                        content='{"error":"Tool result unavailable."}',
                        is_error=True,
                    ),
                )
                for tc in valid_calls
            )
            reconciled.append(CanonicalMessage(
                role="tool",
                text="\n".join(tool_notes),
                tool_results=paired_results,
                dialect=msg.dialect,
                from_history=msg.from_history,
            ))
            i = j
            continue
        if msg.role == "tool":
            # Orphan tool message with no preceding tool_calls -> drop safely.
            i += 1
            continue
        reconciled.append(msg)
        i += 1

    # 4. Drop leading non-user messages so conversation starts with user.
    while reconciled and reconciled[0].role != "user":
        reconciled.pop(0)

    # 5. Prevent empty assistant messages from disappearing and merge consecutive same-role text turns.
    merged: list[CanonicalMessage] = []
    for msg in reconciled:
        if msg.role == "user":
            text = msg.text.strip()
            if not text:
                continue
            if merged and merged[-1].role == "user":
                prev = merged[-1]
                merged[-1] = CanonicalMessage(
                    role="user",
                    text=f"{prev.text}\n\n{text}",
                    from_history=prev.from_history and msg.from_history,
                )
            elif merged and merged[-1].role == "tool":
                # Keep user message cleanly separate after tool results; if prior tool result ended a turn,
                # Bedrock/Anthropic/Gemini consider tool results role="user", so insert a minimal assistant bridge.
                merged.append(CanonicalMessage(role="assistant", text="(tool completed)", dialect=msg.dialect, from_history=True))
                merged.append(CanonicalMessage(role="user", text=text, from_history=msg.from_history))
            else:
                merged.append(CanonicalMessage(role="user", text=text, from_history=msg.from_history))
        elif msg.role == "assistant":
            if msg.tool_calls:
                merged.append(msg)
            else:
                text = msg.text.strip() or "(no response)"
                if merged and merged[-1].role == "assistant" and not merged[-1].tool_calls:
                    prev = merged[-1]
                    merged[-1] = CanonicalMessage(
                        role="assistant",
                        text=f"{prev.text}\n\n{text}",
                        thinking=(*prev.thinking, *msg.thinking),
                        dialect=msg.dialect or prev.dialect,
                        provider_meta=msg.provider_meta or prev.provider_meta,
                        from_history=prev.from_history and msg.from_history,
                    )
                else:
                    merged.append(CanonicalMessage(
                        role="assistant",
                        text=text,
                        thinking=msg.thinking,
                        dialect=msg.dialect,
                        external_taint=msg.external_taint,
                        sources=msg.sources,
                        provider_meta=msg.provider_meta,
                        from_history=msg.from_history,
                    ))
        else:
            merged.append(msg)

    return merged


def resolve_transport_config(model: Optional[str] = None) -> TransportConfig:
    """Resolve ``TransportConfig`` from TINA's standard dispatch environment variables."""
    explicit_dialect = (os.environ.get("TINA_UNIFIED_DIALECT") or "").strip().lower()
    llm_provider = (os.environ.get("TINA_LLM_PROVIDER") or "").strip().lower()
    codex_mode = (os.environ.get("TINA_CODEX_AUTH_MODE") or "").strip().lower()
    llm_base_url = (os.environ.get("TINA_LLM_BASE_URL") or "").strip().rstrip("/")
    anth_base_url = (os.environ.get("ANTHROPIC_BASE_URL") or "").strip().rstrip("/")
    base_url = llm_base_url or anth_base_url

    # Respect explicit empty TINA_AGENT_MODEL (set by dispatch.py when TINA_MODEL_ALLOWLIST rejects a model).
    explicit_empty_model = (
        not (model or "").strip()
        and "TINA_AGENT_MODEL" in os.environ
        and not os.environ["TINA_AGENT_MODEL"].strip()
        and not (os.environ.get("TINA_LLM_MODEL") or "").strip()
    )
    chosen_model = (
        (model or "").strip()
        or (os.environ.get("TINA_AGENT_MODEL") or "").strip()
        or (os.environ.get("TINA_LLM_MODEL") or "").strip()
    )
    try:
        max_tokens = max(256, min(32768, int(os.environ.get("TINA_LLM_MAX_TOKENS") or "4096")))
    except ValueError:
        max_tokens = 4096

    gemini_key = (os.environ.get("GEMINI_API_KEY") or "").strip()
    access_token = (os.environ.get("ACCESS_TOKEN") or "").strip()
    openai_key = (os.environ.get("OPENAI_API_KEY") or "").strip()
    anthropic_key = (os.environ.get("ANTHROPIC_API_KEY") or "").strip()
    anthropic_token = (os.environ.get("ANTHROPIC_AUTH_TOKEN") or "").strip()
    llm_key = (os.environ.get("TINA_LLM_API_KEY") or "").strip()
    bedrock_bearer = (os.environ.get("AWS_BEARER_TOKEN_BEDROCK") or "").strip()
    use_bedrock = os.environ.get("CLAUDE_CODE_USE_BEDROCK") == "1"
    region = (os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1").strip()

    all_secrets = tuple(
        s for s in dict.fromkeys(
            (
                gemini_key, access_token, openai_key, anthropic_key,
                anthropic_token, llm_key, bedrock_bearer, *configured_https_proxy_secrets(),
            )
        )
        if s
    )

    def _default_model(fallback: str) -> str:
        if chosen_model:
            return chosen_model
        return "" if explicit_empty_model else fallback

    def _dialect() -> str:
        if explicit_dialect in ("openai-responses", "openai-compat", "anthropic", "gemini", "bedrock"):
            if explicit_dialect == "anthropic" and "bedrock-runtime." in (anth_base_url or llm_base_url):
                return "bedrock"
            return explicit_dialect
        if llm_provider == "bedrock-converse" or use_bedrock or "bedrock-runtime." in base_url:
            return "bedrock"
        if llm_provider == "chatgpt-plan" or codex_mode == "chatgpt-plan":
            return "openai-responses"
        if llm_provider == "openai-responses" or (codex_mode == "api-key" and openai_key):
            return "openai-responses"
        if "api.deepseek.com/anthropic" in anth_base_url or "api.deepseek.com/anthropic" in llm_base_url:
            return "anthropic"
        if "generativelanguage.googleapis.com" in base_url:
            return "gemini"
        if (
            llm_provider == "anthropic"
            or "api.anthropic.com" in anth_base_url
            or "api.anthropic.com" in llm_base_url
            or (anthropic_key and not llm_base_url and not anth_base_url)
        ):
            return "anthropic"
        if "api.groq.com" in llm_base_url or codex_mode == "groq":
            return "openai-compat"
        if llm_provider == "openai-compat" or llm_base_url:
            return "openai-compat"
        if gemini_key:
            return "gemini"
        if openai_key:
            return "openai-responses"
        if anth_base_url:
            return "anthropic"
        raise LLMConfigError("No LLM provider credentials or endpoint configured for unified runner.")

    dialect = _dialect()

    if dialect == "bedrock":
        return TransportConfig(
            dialect="bedrock",
            provider_label="bedrock",
            model=_default_model("amazon.nova-lite-v1:0"),
            api_key=bedrock_bearer,
            region=region,
            max_tokens=max_tokens,
            secrets=all_secrets,
        )

    if dialect == "gemini":
        # Never send a foreign provider's TINA_LLM_API_KEY to Google Gemini unless TINA_LLM_BASE_URL is Gemini.
        key = gemini_key or (llm_key if "generativelanguage.googleapis.com" in llm_base_url else "")
        return TransportConfig(
            dialect="gemini",
            provider_label="gemini",
            model=_default_model("gemini-3.8-flash"),
            api_key=key,
            base_url="https://generativelanguage.googleapis.com/v1beta",
            max_tokens=max_tokens,
            secrets=all_secrets,
        )

    if dialect == "openai-responses":
        is_plan = (
            llm_provider == "chatgpt-plan"
            or codex_mode == "chatgpt-plan"
            or (bool(access_token) and not openai_key and not llm_key)
        )
        key = access_token if is_plan else (llm_key or openai_key or access_token)
        resolved_base = "https://api.openai.com/v1" if is_plan else (llm_base_url or "https://api.openai.com/v1")
        return TransportConfig(
            dialect="openai-responses",
            provider_label="chatgpt-plan" if is_plan else "openai",
            model=_default_model("gpt-6-luna" if is_plan else "gpt-5"),
            api_key=key,
            base_url=resolved_base,
            max_tokens=max_tokens,
            plan_usage=is_plan,
            secrets=all_secrets,
        )

    if dialect == "anthropic":
        if anth_base_url:
            eff_url = anth_base_url
        elif anthropic_key:
            eff_url = "https://api.anthropic.com"
        else:
            eff_url = llm_base_url or "https://api.anthropic.com"
        is_deepseek = "api.deepseek.com" in eff_url
        key = (anthropic_token or llm_key) if is_deepseek else (anthropic_key or anthropic_token or llm_key)
        return TransportConfig(
            dialect="anthropic",
            provider_label="deepseek" if is_deepseek else "anthropic",
            model=_default_model("deepseek-flash" if is_deepseek else "claude-sonnet-4-6"),
            api_key=key,
            base_url=eff_url,
            max_tokens=max_tokens,
            use_bearer_auth=bool(is_deepseek or (anthropic_token and not anthropic_key)),
            secrets=all_secrets,
        )

    # openai-compat (Groq, DeepSeek, OpenRouter, Ollama, Custom)
    is_groq = "api.groq.com" in llm_base_url or codex_mode == "groq"
    is_deepseek = "api.deepseek.com" in llm_base_url
    resolved_base = llm_base_url or ("https://api.groq.com/openai/v1" if is_groq else "")
    # Never steal OPENAI_API_KEY for non-OpenAI custom/local gateways (e.g. keyless Ollama).
    key = llm_key or (openai_key if "api.openai.com" in resolved_base else "")
    return TransportConfig(
        dialect="openai-compat",
        provider_label="groq" if is_groq else ("deepseek" if is_deepseek else "custom"),
        model=_default_model("openai/gpt-oss-20b" if is_groq else ""),
        api_key=key,
        base_url=resolved_base,
        max_tokens=max_tokens,
        is_groq=is_groq,
        secrets=all_secrets,
    )
