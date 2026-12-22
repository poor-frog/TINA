"""UnifiedWorkspaceHarness — provider-agnostic HarnessPort implementation.

Runs the agentic tool loop in Python over 5 streaming wire transports
(openai-responses, openai-compat, anthropic, gemini, bedrock) with uniform:
- In-process Knowledge Wiki tools + Agent Reach + external/gated MCP (no Bash)
- Universal approval_handler (tool-approval.v1) with wall-clock timer pause
- Fail-closed taint_guard across turns, cancellations, failures, and providers
- Canonical per-step cross-provider session history (.claude/tina-unified/unified-<32hex>.jsonl)
- Native output_schema with prompt fallback and 1-shot JSON Schema repair
- Zero-tool voice_sandbox isolation and prepare=False stateless execution
"""
from __future__ import annotations

import json
from pathlib import Path
import re
import time
from typing import Any, Callable, Iterable, Iterator, Optional

import httpx
import jsonschema

from llm.citations import render_citations, safe_web_source
from llm.errors import (
    LLMAuthError,
    LLMConfigError,
    LLMError,
    LLMStructuredOutputUnsupported,
    emit_provider_fallback_marker,
)
from llm.http_client import (
    StreamingSecretRedactor,
    compact_and_redact_tool_args,
    redact_secrets,
    redact_value,
    runtime_env_secrets,
)
from llm.openui_prompt import (
    has_untrusted_context_markers,
    is_research_or_council_prompt,
    sanitize_openui_followup_actions,
    should_enable_openui,
)
from llm.ports import harness_turn_timeout_sec, schema_system
from llm.ui_payloads import project_tool_ui_data
from llm.unified.history import (
    append_turn,
    load_session,
    new_session_id,
    transcript_bytes as history_transcript_bytes,
)
from llm.unified.prompt import build_turn_prompts, sanitize_assistant_markdown
from llm.unified.telemetry import SpanSink, span_sink_from_env
from llm.unified.tools import ToolRouter
from llm.unified.transports import StreamingToolTransport, resolve_transport_config, transport_for_dialect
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
    TransportConfig,
    TurnStep,
)
from llm.workspace_tools import split_prompt, strip_thinking

MAX_TOOL_STEPS = 12
MAX_CALLS_PER_STEP = 8
_JSON_FENCE_RE = re.compile(r"^```(?:json)?\s*\n(.*?)\n```\s*$", re.DOTALL | re.IGNORECASE)


def _strip_json_fences(raw: str) -> str:
    text = (raw or "").strip()
    m = _JSON_FENCE_RE.match(text)
    if m:
        return m.group(1).strip()
    return text


def _validate_structured_reply(raw_text: str, schema: dict[str, Any]) -> tuple[Optional[str], Optional[str]]:
    cleaned = _strip_json_fences(raw_text)
    if not cleaned:
        return None, "Model returned an empty response instead of JSON."
    try:
        parsed = json.loads(cleaned)
    except ValueError as exc:
        return None, f"Invalid JSON response: {exc}"
    try:
        jsonschema.validate(instance=parsed, schema=schema)
    except jsonschema.ValidationError as exc:
        path = ".".join(str(p) for p in exc.absolute_path)
        loc = f" at '{path}'" if path else ""
        return None, f"JSON schema validation failed{loc}: {exc.message}"
    return json.dumps(parsed, ensure_ascii=False), None


_StreamingSecretRedactor = StreamingSecretRedactor
_MAX_STREAMED_THINKING_CHARS = 32_000
_THINKING_COALESCE_CHARS = 120
_THINKING_COALESCE_SEC = 0.10


def _redact_steps(
    steps: list[TurnStep],
    secrets: tuple[str, ...],
    *,
    sanitize_markdown: bool = False,
) -> list[TurnStep]:
    if not secrets and not sanitize_markdown:
        return steps
    out: list[TurnStep] = []
    for st in steps:
        clean_text = redact_secrets(st.text, secrets) if secrets else st.text
        if sanitize_markdown and clean_text:
            clean_text = sanitize_assistant_markdown(clean_text)
        out.append(TurnStep(
            text=clean_text,
            thinking=tuple(
                ThinkingPart(
                    text=redact_secrets(th.text, secrets) if secrets else th.text,
                    signature=th.signature,
                    redacted_data=th.redacted_data,
                    dialect=th.dialect,
                    truncated=th.truncated,
                )
                for th in st.thinking
            ),
            tool_calls=tuple(
                ToolCallPart(
                    call_id=tc.call_id,
                    name=tc.name,
                    arguments=redact_value(tc.arguments, secrets) if secrets else tc.arguments,
                    provider_meta=tc.provider_meta,
                )
                for tc in st.tool_calls
            ),
            tool_results=tuple(
                ToolResultPart(
                    call_id=tr.call_id,
                    name=tr.name,
                    content=redact_secrets(tr.content, secrets) if secrets else tr.content,
                    is_error=tr.is_error,
                )
                for tr in st.tool_results
            ),
        ))
    return out


class UnifiedWorkspaceHarness:
    """Single provider-agnostic ``HarnessPort`` over TINA's 5 streaming wire transports."""

    name = "unified"

    def __init__(
        self,
        *,
        transport_factory: Optional[Callable[[TransportConfig], StreamingToolTransport]] = None,
        http_transport: Optional[httpx.BaseTransport] = None,
        bedrock_client_factory: Optional[Callable[[float], Any]] = None,
        span_sink: Optional[SpanSink] = None,
    ) -> None:
        self._chat_root: Optional[Path] = None
        self._transport_factory = transport_factory
        self._http_transport = http_transport
        self._bedrock_client_factory = bedrock_client_factory
        self._span_sink: Optional[SpanSink] = span_sink

    def prepare(self, work: Path, chat_root: Optional[Path] = None) -> None:
        self._chat_root = (chat_root or work).resolve()

    def transcript_bytes(self, work: Path, session_id: str) -> int:
        root = self._chat_root or Path(work)
        return history_transcript_bytes(root, session_id)

    def _get_transport(self, cfg: TransportConfig) -> StreamingToolTransport:
        if self._transport_factory is not None:
            return self._transport_factory(cfg)
        return transport_for_dialect(
            cfg.dialect,
            http_transport=self._http_transport,
            bedrock_client_factory=self._bedrock_client_factory,
        )

    def preflight(self) -> Optional[str]:
        try:
            cfg = resolve_transport_config()
            transport = self._get_transport(cfg)
            return transport.preflight(cfg)
        except LLMConfigError as exc:
            return str(exc)

    def run_turn(
        self,
        work: Path,
        prompt: str,
        *,
        allowed_tools: Iterable[str] = (),
        session: Optional[str] = None,
        model: Optional[str] = None,
        mcp_config: Optional[str] = None,
        gated_mcp_servers: Iterable[str] = (),
        mcp_servers: Optional[dict] = None,
        mcp_env: Optional[dict[str, str]] = None,
        mcp_tools: Optional[dict[str, list[str]]] = None,
        output_schema: Optional[dict] = None,
        approval_handler: Optional[Callable[[dict], Optional[bool]]] = None,
    ) -> Iterator[dict]:
        del mcp_config  # Unified harness routes structured mcp_servers/mcp_env/mcp_tools directly.
        work = Path(work)
        allowed_set = set(allowed_tools)
        voice_sandbox = not bool(allowed_set)

        try:
            cfg = resolve_transport_config(model=model)
            transport = self._get_transport(cfg)
            preflight_err = transport.preflight(cfg)
        except LLMConfigError as exc:
            yield {"type": "done", "reply": str(exc), "sessionId": None, "ok": False, "staleSession": False}
            return
        if preflight_err:
            yield {"type": "done", "reply": preflight_err, "sessionId": None, "ok": False, "staleSession": False}
            return

        # Stale/corrupt session resume MUST yield done(ok=False, staleSession=True) as the very first
        # event so worker/engine.py unlinks .session and retries fresh once (without wiping sessions
        # on transient Step-0 network/rate-limit errors).
        chat_root = self._chat_root
        prior_messages: list[CanonicalMessage] = []
        initial_taint = False
        resumed_root: Optional[Path] = None
        if session and not voice_sandbox:
            history_root = chat_root or work
            try:
                prior_messages, initial_taint = load_session(history_root, session)
            except (OSError, ValueError):
                yield {
                    "type": "done",
                    "reply": "Workspace session expired or unavailable.",
                    "sessionId": None,
                    "ok": False,
                    "staleSession": True,
                }
                return
            resumed_root = history_root
            sid: Optional[str] = session
        elif not voice_sandbox and chat_root is not None:
            sid = new_session_id()
        else:
            sid = None

        persist_root = chat_root or resumed_root
        session_persisted = bool(session and not voice_sandbox)
        turn_context_raw, raw_user_text, raw_write_intent = split_prompt(prompt)
        has_prompt_sentinel = bool(raw_write_intent)
        write_intent_text = "" if voice_sandbox else raw_write_intent
        persisted_user_text = raw_user_text or prompt.strip()
        folded_untrusted_context = has_untrusted_context_markers(turn_context_raw)

        router: Optional[ToolRouter] = None
        all_secrets = cfg.secrets
        effective_user = prompt.strip()
        turn_steps: list[TurnStep] = []
        turn_thinking: list[ThinkingPart] = []
        turn_tool_calls: list[ToolCallPart] = []
        turn_tool_results: list[ToolResultPart] = []

        def _error_session_id() -> Optional[str]:
            return sid if session_persisted else None

        try:
            router = ToolRouter(
                work=work,
                allowed_tools=allowed_set,
                write_intent_text=write_intent_text,
                initial_taint=initial_taint,
                gated_mcp_servers=gated_mcp_servers,
                mcp_servers=mcp_servers,
                mcp_env=mcp_env,
                mcp_tools=mcp_tools,
                approval_handler=approval_handler,
                structured_output=(output_schema is not None),
                secrets=cfg.secrets,
                http_transport=self._http_transport,
            )
            all_secrets = tuple(dict.fromkeys((*cfg.secrets, *router.all_secrets, *runtime_env_secrets())))
            openui_input_text = raw_write_intent if has_prompt_sentinel else raw_user_text
            openui_mode = (
                "off"
                if is_research_or_council_prompt(prompt, openui_input_text)
                else should_enable_openui(
                    openui_input_text,
                    interactive=router.is_interactive,
                    voice_sandbox=voice_sandbox,
                    output_schema=output_schema,
                    allow_auto=has_prompt_sentinel,
                )
            )
            effective_initial_taint = initial_taint or folded_untrusted_context

            system_blocks, effective_user, _wi, prefers_vi = build_turn_prompts(
                work,
                prompt,
                mounts=router.mounts,
                tool_names=router.tool_names,
                has_reach=router.has_reach,
                read_only=router.read_only,
                voice_sandbox=voice_sandbox,
                interactive=router.is_interactive,
                structured_output=(output_schema is not None),
                openui_mode=openui_mode,
                openui_allow_followup=not effective_initial_taint,
            )
            messages: list[CanonicalMessage] = [*prior_messages, CanonicalMessage(role="user", text=effective_user)]

            timeout_sec = harness_turn_timeout_sec(300.0)
            deadline = (time.monotonic() + timeout_sec) if timeout_sec > 0 else (time.monotonic() + 3600.0)
            pause_started: list[Optional[float]] = [None]

            def _pause_timer() -> None:
                if pause_started[0] is None:
                    pause_started[0] = time.monotonic()

            def _resume_timer() -> None:
                nonlocal deadline
                if pause_started[0] is not None:
                    deadline += max(0.0, time.monotonic() - pause_started[0])
                    pause_started[0] = None

            emitted_text_parts: list[str] = []
            provider_sources: list[dict[str, str]] = []
            provider_source_urls: set[str] = set()
            usage_totals = {
                "input_tokens": 0,
                "output_tokens": 0,
                "cached_tokens": 0,
                "cache_write_tokens": 0,
                "thinking_tokens": 0,
            }
            last_step_context_tokens = 0

            schema_fallback_active = False
            repair_attempted = False
            thinking_recovery_attempted = False
            synthesis_prompt_sent = False
            vi_reach_system_anchor = False
            needs_paragraph_sep = False
            emitted_thinking_any = False
            needs_thinking_sep = False
            emitted_thinking_chars = 0
            thinking_buf: list[str] = []
            thinking_buf_len = 0
            thinking_last_flush = time.monotonic()
            step_count = 0
            final_reply = ""
            active_sink = self._span_sink if self._span_sink is not None else span_sink_from_env()

            def _emit_delta(chunk: str) -> Iterator[dict]:
                nonlocal needs_paragraph_sep
                if not chunk:
                    return
                if needs_paragraph_sep:
                    prev_text = "".join(emitted_text_parts)
                    if prev_text.strip() and not prev_text.endswith("\n\n") and not chunk.startswith("\n"):
                        sep = "\n" if prev_text.endswith("\n") else "\n\n"
                        yield {"type": "message-delta", "text": sep}
                        emitted_text_parts.append(sep)
                    needs_paragraph_sep = False
                yield {"type": "message-delta", "text": chunk}
                emitted_text_parts.append(chunk)

            def _flush_thinking_buf() -> Iterator[dict]:
                nonlocal thinking_buf_len, thinking_last_flush
                if not thinking_buf:
                    return
                payload = "".join(thinking_buf)
                thinking_buf.clear()
                thinking_buf_len = 0
                thinking_last_flush = time.monotonic()
                if payload:
                    yield {"type": "thinking-delta", "text": payload}

            def _emit_thinking_delta(chunk: str, *, force_flush: bool = False) -> Iterator[dict]:
                nonlocal emitted_thinking_any, needs_thinking_sep, emitted_thinking_chars, thinking_buf_len
                if not chunk or emitted_thinking_chars >= _MAX_STREAMED_THINKING_CHARS:
                    return
                piece = chunk
                if needs_thinking_sep and emitted_thinking_any and not piece.startswith("\n"):
                    piece = "\n\n" + piece
                needs_thinking_sep = False
                emitted_thinking_any = True
                room = _MAX_STREAMED_THINKING_CHARS - emitted_thinking_chars
                if len(piece) > room:
                    piece = piece[:room]
                emitted_thinking_chars += len(piece)
                thinking_buf.append(piece)
                thinking_buf_len += len(piece)
                now_mono = time.monotonic()
                if (
                    force_flush
                    or thinking_buf_len >= _THINKING_COALESCE_CHARS
                    or "\n\n" in piece
                    or (now_mono - thinking_last_flush) >= _THINKING_COALESCE_SEC
                    or emitted_thinking_chars >= _MAX_STREAMED_THINKING_CHARS
                ):
                    yield from _flush_thinking_buf()

            with active_sink.span(
                "unified.turn",
                {
                    "provider": cfg.provider_label,
                    "dialect": cfg.dialect,
                    "model": cfg.model,
                    "voice_sandbox": voice_sandbox,
                },
            ) as turn_attrs:
                while True:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("Workspace turn exceeded wall-clock deadline.")

                    if step_count >= MAX_TOOL_STEPS and not synthesis_prompt_sent and not voice_sandbox:
                        synthesis_prompt_sent = True
                        messages.append(CanonicalMessage(
                            role="user",
                            text=(
                                "Đã hết lượt gọi công cụ trong lượt này. Không gọi thêm công cụ; "
                                "hãy tổng hợp câu trả lời cuối cùng bằng tiếng Việt dựa trên dữ liệu đã thu thập."
                                if prefers_vi
                                else "Tool step budget reached for this turn. Do not call more tools; "
                                "provide your best final answer now using the evidence already gathered."
                            ),
                        ))

                    active_system = list(system_blocks)
                    if vi_reach_system_anchor and output_schema is None:
                        active_system.append(
                            "Lưu ý ngôn ngữ: Nếu đã đủ thông tin từ kết quả web, hãy trả lời hoàn toàn bằng "
                            "tiếng Việt kèm nguồn trích dẫn URL; nếu cần, hãy gọi thêm công cụ trước khi trả lời."
                        )
                    if schema_fallback_active and output_schema is not None:
                        hint = schema_system("", output_schema)
                        if hint:
                            active_system.append(hint.strip())

                    step_schema = None if schema_fallback_active else output_schema
                    step_tools = (
                        []
                        if (step_count >= MAX_TOOL_STEPS or voice_sandbox or repair_attempted or thinking_recovery_attempted)
                        else router.schemas
                    )

                    step_text_chunks: list[str] = []
                    step_thinking: list[ThinkingPart] = []
                    step_tool_calls: list[ToolCallPart] = []
                    step_text_meta: dict[str, Any] = {}
                    step_streamed_thinking = False
                    step_emitted_thinking = False
                    stream_redactor = _StreamingSecretRedactor(all_secrets)
                    thinking_redactor = _StreamingSecretRedactor(all_secrets)

                    try:
                        with active_sink.span(
                            "unified.llm_step",
                            {"step": step_count, "dialect": cfg.dialect, "model": cfg.model},
                        ) as step_attrs:
                            for ev in transport.stream_step(
                                cfg=cfg,
                                system_blocks=active_system,
                                messages=messages,
                                tools=step_tools,
                                output_schema=step_schema,
                                deadline=deadline,
                            ):
                                if time.monotonic() >= deadline:
                                    raise TimeoutError("Workspace turn timed out while streaming.")
                                if isinstance(ev, TextDelta):
                                    if ev.provider_meta:
                                        step_text_meta.update(ev.provider_meta)
                                    if ev.text:
                                        step_text_chunks.append(ev.text)
                                        if output_schema is None:
                                            if step_emitted_thinking:
                                                t_tail = thinking_redactor.flush()
                                                if t_tail:
                                                    yield from _emit_thinking_delta(t_tail, force_flush=True)
                                                yield from _flush_thinking_buf()
                                                needs_thinking_sep = True
                                                step_streamed_thinking = False
                                            ready = stream_redactor.feed(ev.text)
                                            if ready:
                                                yield from _emit_delta(ready)
                                elif isinstance(ev, ThinkingTextDelta):
                                    if output_schema is None and not voice_sandbox and ev.text:
                                        step_streamed_thinking = True
                                        step_emitted_thinking = True
                                        ready_t = thinking_redactor.feed(ev.text)
                                        if ready_t:
                                            yield from _emit_thinking_delta(ready_t)
                                elif isinstance(ev, ThinkingDelta):
                                    step_thinking.append(ev.part)
                                    turn_thinking.append(ev.part)
                                    if output_schema is None and not voice_sandbox:
                                        if not step_streamed_thinking and ev.part.text and not ev.part.redacted_data:
                                            step_emitted_thinking = True
                                            ready_t = thinking_redactor.feed(ev.part.text)
                                            if ready_t:
                                                yield from _emit_thinking_delta(ready_t)
                                        t_tail = thinking_redactor.flush()
                                        if t_tail:
                                            yield from _emit_thinking_delta(t_tail, force_flush=True)
                                        yield from _flush_thinking_buf()
                                        if step_streamed_thinking or (ev.part.text and not ev.part.redacted_data):
                                            needs_thinking_sep = True
                                        step_streamed_thinking = False
                                elif isinstance(ev, ToolCallComplete):
                                    if output_schema is None and not voice_sandbox and step_emitted_thinking:
                                        t_tail = thinking_redactor.flush()
                                        if t_tail:
                                            yield from _emit_thinking_delta(t_tail, force_flush=True)
                                        yield from _flush_thinking_buf()
                                    step_tool_calls.append(ev.call)
                                elif isinstance(ev, StepComplete):
                                    usage_totals["input_tokens"] += ev.usage.input_tokens
                                    usage_totals["output_tokens"] += ev.usage.output_tokens
                                    usage_totals["cached_tokens"] += ev.usage.cached_tokens
                                    usage_totals["cache_write_tokens"] += ev.usage.cache_write_tokens
                                    usage_totals["thinking_tokens"] += ev.usage.thinking_tokens
                                    if (
                                        ev.usage.input_tokens
                                        or ev.usage.output_tokens
                                        or ev.usage.cached_tokens
                                        or ev.usage.cache_write_tokens
                                        or ev.usage.thinking_tokens
                                    ):
                                        # Anthropic/Bedrock report uncached input_tokens separately from cache
                                        # read/write tokens; OpenAI and Gemini already include cached tokens inside
                                        # input_tokens; Gemini candidatesTokenCount excludes thoughtsTokenCount.
                                        step_prompt_tokens = (
                                            ev.usage.input_tokens + ev.usage.cached_tokens + ev.usage.cache_write_tokens
                                            if cfg.dialect in ("anthropic", "bedrock")
                                            else ev.usage.input_tokens
                                        )
                                        step_output_tokens = (
                                            ev.usage.output_tokens + ev.usage.thinking_tokens
                                            if cfg.dialect == "gemini"
                                            else ev.usage.output_tokens
                                        )
                                        if step_prompt_tokens > 0 or last_step_context_tokens == 0:
                                            last_step_context_tokens = step_prompt_tokens + step_output_tokens
                                    step_attrs["input_tokens"] = ev.usage.input_tokens
                                    step_attrs["output_tokens"] = ev.usage.output_tokens
                                    step_attrs["cached_tokens"] = ev.usage.cached_tokens
                                    step_attrs["thinking_tokens"] = ev.usage.thinking_tokens
                                    step_attrs["stop_reason"] = ev.stop_reason
                                    turn_attrs["input_tokens"] = usage_totals["input_tokens"]
                                    turn_attrs["output_tokens"] = usage_totals["output_tokens"]
                                    turn_attrs["cached_tokens"] = usage_totals["cached_tokens"]
                                    turn_attrs["thinking_tokens"] = usage_totals["thinking_tokens"]
                                    turn_attrs["steps"] = step_count
                                    turn_attrs["tainted"] = bool(initial_taint or router.external_taint)
                                    for raw_src in ev.sources:
                                        src = safe_web_source(raw_src)
                                        if src and src["url"] not in provider_source_urls:
                                            provider_source_urls.add(src["url"])
                                            provider_sources.append(src)
                            if output_schema is None:
                                if not voice_sandbox:
                                    t_tail = thinking_redactor.flush()
                                    if t_tail:
                                        yield from _emit_thinking_delta(t_tail, force_flush=True)
                                    yield from _flush_thinking_buf()
                                    if step_emitted_thinking:
                                        needs_thinking_sep = True
                                tail = stream_redactor.flush()
                                if tail:
                                    yield from _emit_delta(tail)
                    except LLMStructuredOutputUnsupported:
                        if output_schema is not None and not schema_fallback_active:
                            schema_fallback_active = True
                            continue
                        raise

                    step_text = redact_secrets("".join(step_text_chunks), all_secrets)

                    if step_tool_calls and not voice_sandbox and step_count < MAX_TOOL_STEPS and not repair_attempted:
                        step_count += 1
                        exec_calls = step_tool_calls[:MAX_CALLS_PER_STEP]
                        messages.append(CanonicalMessage(
                            role="assistant",
                            text=step_text,
                            thinking=tuple(step_thinking),
                            tool_calls=tuple(exec_calls),
                            dialect=cfg.dialect,
                            provider_meta=step_text_meta,
                        ))
                        step_results: list[ToolResultPart] = []
                        for tc in exec_calls:
                            safe_args = compact_and_redact_tool_args(tc.arguments, all_secrets)
                            yield {
                                "type": "tool-call",
                                "tool": tc.name,
                                "args": safe_args,
                                "callId": tc.call_id,
                            }
                            with active_sink.span("unified.tool", {"tool": tc.name}) as tool_attrs:
                                remaining = max(0.5, deadline - time.monotonic())
                                result_json, ok, summary = router.execute(
                                    tc.name,
                                    tc.arguments,
                                    parse_error=tc.parse_error,
                                    remaining_sec=remaining,
                                    pause_timer=_pause_timer,
                                    resume_timer=_resume_timer,
                                )
                                tool_attrs["ok"] = ok
                            ui_data = project_tool_ui_data(tc.name, result_json, all_secrets) if ok else None
                            tool_ev: dict[str, Any] = {
                                "type": "tool-result",
                                "callId": tc.call_id,
                                "ok": ok,
                                "summary": redact_secrets(summary, all_secrets)[:2000],
                            }
                            if ui_data is not None:
                                tool_ev["data"] = ui_data
                            yield tool_ev
                            tr = ToolResultPart(
                                call_id=tc.call_id,
                                name=tc.name,
                                content=result_json,
                                is_error=not ok,
                            )
                            step_results.append(tr)
                            turn_tool_calls.append(tc)
                            turn_tool_results.append(tr)
                            if router.cancelled:
                                break
                        turn_steps.append(TurnStep(
                            text=step_text,
                            thinking=tuple(step_thinking),
                            tool_calls=tuple(exec_calls[: len(step_results)]),
                            tool_results=tuple(step_results),
                        ))
                        if router.cancelled:
                            turn_attrs["ok"] = False
                            turn_attrs["steps"] = step_count
                            turn_attrs["tainted"] = bool(initial_taint or router.external_taint)
                            if self._persist_taint_on_failure(
                                voice_sandbox=voice_sandbox,
                                persist_root=persist_root,
                                sid=sid,
                                initial_taint=initial_taint,
                                router=router,
                                effective_user=effective_user,
                                cfg=cfg,
                                turn_steps=turn_steps,
                                turn_thinking=turn_thinking,
                                turn_tool_calls=turn_tool_calls,
                                turn_tool_results=turn_tool_results,
                                secrets=all_secrets,
                            ):
                                session_persisted = True
                            yield {
                                "type": "done",
                                "reply": "Tool execution was cancelled.",
                                "sessionId": _error_session_id(),
                                "ok": False,
                                "staleSession": False,
                            }
                            return
                        called_reach = any(tc.name.startswith("reach_") for tc in exec_calls)
                        vi_anchor = ""
                        if prefers_vi and output_schema is None and called_reach:
                            if cfg.dialect in ("bedrock", "anthropic"):
                                vi_anchor = (
                                    "Lưu ý: Nếu đã đủ thông tin, hãy tổng hợp kết quả web ở trên và trả lời "
                                    "hoàn toàn bằng tiếng Việt kèm nguồn trích dẫn URL; nếu cần, hãy gọi thêm công cụ."
                                )
                            else:
                                vi_reach_system_anchor = True
                        messages.append(CanonicalMessage(
                            role="tool",
                            text=vi_anchor,
                            tool_results=tuple(step_results),
                            dialect=cfg.dialect,
                        ))
                        if "".join(emitted_text_parts).strip():
                            needs_paragraph_sep = True
                        continue

                    if output_schema is not None:
                        validated, err = _validate_structured_reply(step_text, output_schema)
                        if err is not None:
                            if not repair_attempted and (deadline - time.monotonic()) > 2.0:
                                repair_attempted = True
                                messages.append(CanonicalMessage(
                                    role="assistant",
                                    text=step_text or "(empty response)",
                                    thinking=tuple(step_thinking),
                                    dialect=cfg.dialect,
                                ))
                                messages.append(CanonicalMessage(
                                    role="user",
                                    text=(
                                        f"Your previous response did not match the required JSON schema ({err}). "
                                        "Return ONLY a single valid JSON document matching the schema, with no extra text."
                                    ),
                                ))
                                continue
                            turn_attrs["ok"] = False
                            turn_attrs["steps"] = step_count
                            turn_attrs["tainted"] = bool(initial_taint or router.external_taint)
                            if self._persist_taint_on_failure(
                                voice_sandbox=voice_sandbox,
                                persist_root=persist_root,
                                sid=sid,
                                initial_taint=initial_taint,
                                router=router,
                                effective_user=effective_user,
                                cfg=cfg,
                                turn_steps=turn_steps,
                                turn_thinking=turn_thinking,
                                turn_tool_calls=turn_tool_calls,
                                turn_tool_results=turn_tool_results,
                                secrets=all_secrets,
                            ):
                                session_persisted = True
                            safe_err = redact_secrets(err, all_secrets)
                            yield {
                                "type": "done",
                                "reply": safe_err,
                                "sessionId": _error_session_id(),
                                "ok": False,
                                "detail": safe_err[:240],
                                "staleSession": False,
                            }
                            return
                        assert validated is not None
                        final_reply = redact_secrets(validated, all_secrets)
                        turn_steps.append(TurnStep(text=final_reply, thinking=tuple(step_thinking)))
                        yield {"type": "message-delta", "text": final_reply}
                        break

                    raw_final = "".join(emitted_text_parts).strip()
                    final_reply = strip_thinking(raw_final) if "<thinking>" in raw_final else raw_final
                    if not final_reply and router.mutation_summaries:
                        prefix = "Đã cập nhật workspace: " if prefers_vi else "Updated workspace: "
                        fallback_text = prefix + "; ".join(router.mutation_summaries) + "."
                        yield {"type": "message-delta", "text": fallback_text}
                        final_reply = fallback_text
                    if (
                        not final_reply
                        and not voice_sandbox
                        and not thinking_recovery_attempted
                        and (step_thinking or "<thinking>" in raw_final or step_count > 0)
                        and (deadline - time.monotonic()) > 2.0
                    ):
                        thinking_recovery_attempted = True
                        messages.append(CanonicalMessage(
                            role="assistant",
                            text="(thinking only)",
                            thinking=tuple(step_thinking),
                            dialect=cfg.dialect,
                        ))
                        messages.append(CanonicalMessage(
                            role="user",
                            text=(
                                "Hãy viết câu trả lời trực tiếp bằng tiếng Việt cho người dùng ngay bây giờ (không dùng thẻ <thinking>)."
                                if prefers_vi
                                else "Please provide your direct visible answer to the user now (without <thinking> tags)."
                            ),
                        ))
                        continue
                    if not final_reply:
                        turn_attrs["ok"] = False
                        turn_attrs["steps"] = step_count
                        turn_attrs["tainted"] = bool(initial_taint or router.external_taint)
                        if self._persist_taint_on_failure(
                            voice_sandbox=voice_sandbox,
                            persist_root=persist_root,
                            sid=sid,
                            initial_taint=initial_taint,
                            router=router,
                            effective_user=effective_user,
                            cfg=cfg,
                            turn_steps=turn_steps,
                            turn_thinking=turn_thinking,
                            turn_tool_calls=turn_tool_calls,
                            turn_tool_results=turn_tool_results,
                            secrets=all_secrets,
                        ):
                            session_persisted = True
                        empty_msg = (
                            "Model không trả về nội dung phản hồi."
                            if prefers_vi
                            else "Model returned an empty response."
                        )
                        yield {
                            "type": "done",
                            "reply": empty_msg,
                            "sessionId": _error_session_id(),
                            "ok": False,
                            "staleSession": False,
                        }
                        return
                    turn_steps.append(TurnStep(text=final_reply, thinking=tuple(step_thinking)))
                    break
                turn_attrs["ok"] = True
                turn_attrs["steps"] = step_count
                turn_attrs["tainted"] = bool(initial_taint or router.external_taint)

            # Merge router reach citations + provider native citations
            combined_sources: list[dict[str, str]] = []
            seen_urls: set[str] = set()
            for src in (*router.sources, *provider_sources):
                url = src.get("url")
                if isinstance(url, str) and url not in seen_urls:
                    seen_urls.add(url)
                    combined_sources.append(src)

            # Redact sources & final_reply BEFORE render_citations so secrets never leak over SSE
            # and escaped bibliography stays idempotent on history reload.
            redacted_sources: list[dict[str, str]] = []
            if combined_sources:
                for raw_redacted in redact_value(combined_sources, all_secrets):
                    if not isinstance(raw_redacted, dict):
                        continue
                    # Percent-encode brackets produced by "[redacted]" inside URLs before re-validating.
                    url_val = raw_redacted.get("url")
                    if isinstance(url_val, str) and "[redacted]" in url_val:
                        raw_redacted = {**raw_redacted, "url": url_val.replace("[redacted]", "redacted")}
                    cleaned = safe_web_source(raw_redacted)
                    if cleaned:
                        redacted_sources.append(cleaned)

            final_reply = redact_secrets(final_reply, all_secrets)
            if output_schema is None:
                final_reply = sanitize_assistant_markdown(final_reply)
                if effective_initial_taint or router.external_taint:
                    final_reply = sanitize_openui_followup_actions(final_reply)

            if redacted_sources and output_schema is None:
                rendered = render_citations(final_reply, redacted_sources)
                if rendered != final_reply:
                    if rendered.startswith(final_reply):
                        suffix = rendered[len(final_reply):]
                        if suffix:
                            yield {"type": "message-delta", "text": suffix}
                    else:
                        bib_marker = "\n\nNguồn web đã mở/tra cứu:\n"
                        if bib_marker in rendered and bib_marker not in final_reply:
                            idx = rendered.rfind(bib_marker)
                            yield {"type": "message-delta", "text": rendered[idx:]}
                    final_reply = rendered

            usage_out = {k: v for k, v in usage_totals.items() if v}
            if last_step_context_tokens > 0:
                usage_out["context_tokens"] = last_step_context_tokens

            if not voice_sandbox and chat_root is not None and sid is not None:
                steps_for_persist = [
                    TurnStep(
                        text=(
                            sanitize_openui_followup_actions(st.text)
                            if (output_schema is None and (effective_initial_taint or router.external_taint))
                            else st.text
                        ),
                        thinking=st.thinking,
                        tool_calls=st.tool_calls,
                        tool_results=st.tool_results,
                    )
                    for st in turn_steps
                ]
                redacted_steps = _redact_steps(
                    steps_for_persist,
                    all_secrets,
                    sanitize_markdown=(output_schema is None),
                )
                append_turn(
                    chat_root,
                    sid,
                    user_text=redact_secrets(persisted_user_text, all_secrets),
                    agent_text=final_reply,
                    provider=cfg.provider_label,
                    dialect=cfg.dialect,
                    model=cfg.model,
                    thinking=[
                        ThinkingPart(
                            text=redact_secrets(th.text, all_secrets),
                            signature=th.signature,
                            redacted_data=th.redacted_data,
                            dialect=th.dialect,
                            truncated=th.truncated,
                        )
                        for th in turn_thinking
                    ],
                    tool_calls=[
                        ToolCallPart(
                            call_id=tc.call_id,
                            name=tc.name,
                            arguments=redact_value(tc.arguments, all_secrets),
                            provider_meta=tc.provider_meta,
                        )
                        for tc in turn_tool_calls
                    ],
                    tool_results=[
                        ToolResultPart(
                            call_id=tr.call_id,
                            name=tr.name,
                            content=redact_secrets(tr.content, all_secrets),
                            is_error=tr.is_error,
                        )
                        for tr in turn_tool_results
                    ],
                    ops=router.ops,
                    sources=redacted_sources,
                    external_taint=router.external_taint,
                    usage=usage_out or None,
                    steps=redacted_steps,
                    secrets=all_secrets,
                )
                session_persisted = True
            elif (
                not voice_sandbox
                and chat_root is None
                and resumed_root is not None
                and sid is not None
                and router.external_taint
                and not initial_taint
            ):
                # Persist newly acquired taint even on prepare=False resumed turns.
                self._persist_taint_on_failure(
                    voice_sandbox=voice_sandbox,
                    persist_root=resumed_root,
                    sid=sid,
                    initial_taint=initial_taint,
                    router=router,
                    effective_user=effective_user,
                    cfg=cfg,
                    turn_steps=turn_steps,
                    turn_thinking=turn_thinking,
                    turn_tool_calls=turn_tool_calls,
                    turn_tool_results=turn_tool_results,
                    secrets=all_secrets,
                    usage=usage_out or None,
                )

            done_ev: dict[str, Any] = {
                "type": "done",
                "reply": final_reply,
                "sessionId": sid if (chat_root is not None and not voice_sandbox) else None,
                "ok": True,
            }
            if usage_out:
                done_ev["usage"] = usage_out
            if cfg.model:
                done_ev["model"] = cfg.model
            if cfg.provider_label:
                done_ev["provider"] = cfg.provider_label
            if redacted_sources and output_schema is None:
                done_ev["sources"] = redacted_sources
            yield done_ev
        except TimeoutError as exc:
            partial_usage = {k: v for k, v in usage_totals.items() if v}
            if last_step_context_tokens > 0:
                partial_usage["context_tokens"] = last_step_context_tokens
            if router is not None and self._persist_taint_on_failure(
                voice_sandbox=voice_sandbox,
                persist_root=persist_root,
                sid=sid,
                initial_taint=initial_taint,
                router=router,
                effective_user=effective_user,
                cfg=cfg,
                turn_steps=turn_steps,
                turn_thinking=turn_thinking,
                turn_tool_calls=turn_tool_calls,
                turn_tool_results=turn_tool_results,
                secrets=all_secrets,
                usage=partial_usage or None,
            ):
                session_persisted = True
            safe_detail = redact_secrets(str(exc), all_secrets)[:240]
            yield {
                "type": "done",
                "reply": "Workspace turn timed out before completion.",
                "sessionId": _error_session_id(),
                "ok": False,
                "detail": safe_detail,
                "staleSession": False,
            }
        except (LLMAuthError, LLMError) as exc:
            emit_provider_fallback_marker(exc)
            partial_usage = {k: v for k, v in usage_totals.items() if v}
            if last_step_context_tokens > 0:
                partial_usage["context_tokens"] = last_step_context_tokens
            if router is not None and self._persist_taint_on_failure(
                voice_sandbox=voice_sandbox,
                persist_root=persist_root,
                sid=sid,
                initial_taint=initial_taint,
                router=router,
                effective_user=effective_user,
                cfg=cfg,
                turn_steps=turn_steps,
                turn_thinking=turn_thinking,
                turn_tool_calls=turn_tool_calls,
                turn_tool_results=turn_tool_results,
                secrets=all_secrets,
                usage=partial_usage or None,
            ):
                session_persisted = True
            safe_msg = redact_secrets(str(exc), all_secrets) or "Model provider request failed."
            yield {
                "type": "done",
                "reply": safe_msg[:600],
                "sessionId": _error_session_id(),
                "ok": False,
                "detail": safe_msg[:240],
                "staleSession": False,
            }
        except Exception as exc:  # noqa: BLE001 — never terminate UnitEvent stream without done
            partial_usage = {k: v for k, v in usage_totals.items() if v}
            if last_step_context_tokens > 0:
                partial_usage["context_tokens"] = last_step_context_tokens
            if router is not None and self._persist_taint_on_failure(
                voice_sandbox=voice_sandbox,
                persist_root=persist_root,
                sid=sid,
                initial_taint=initial_taint,
                router=router,
                effective_user=effective_user,
                cfg=cfg,
                turn_steps=turn_steps,
                turn_thinking=turn_thinking,
                turn_tool_calls=turn_tool_calls,
                turn_tool_results=turn_tool_results,
                secrets=all_secrets,
                usage=partial_usage or None,
            ):
                session_persisted = True
            safe_detail = redact_secrets(str(exc), all_secrets)[:240]
            yield {
                "type": "done",
                "reply": f"Unified harness error: {safe_detail or type(exc).__name__}",
                "sessionId": _error_session_id(),
                "ok": False,
                "detail": safe_detail,
                "staleSession": False,
            }
        finally:
            if router is not None:
                router.close()

    @staticmethod
    def _persist_taint_on_failure(
        *,
        voice_sandbox: bool,
        persist_root: Optional[Path],
        sid: Optional[str],
        initial_taint: bool,
        router: ToolRouter,
        effective_user: str,
        cfg: TransportConfig,
        turn_steps: list[TurnStep],
        turn_thinking: list[ThinkingPart],
        turn_tool_calls: list[ToolCallPart],
        turn_tool_results: list[ToolResultPart],
        secrets: tuple[str, ...],
        usage: Optional[dict[str, int]] = None,
    ) -> bool:
        """Fail-closed: persist newly acquired external taint even if a subsequent step fails.

        Skips writing if ``initial_taint`` was already True on disk (avoids polluting history with
        empty assistant records on repeated errors). Returns True when a record was persisted.
        """
        if voice_sandbox or persist_root is None or sid is None:
            return False
        if not router.external_taint or initial_taint:
            return False
        try:
            append_turn(
                persist_root,
                sid,
                user_text=redact_secrets(effective_user, secrets),
                agent_text="(turn interrupted after external tool call)",
                provider=cfg.provider_label,
                dialect=cfg.dialect,
                model=cfg.model,
                thinking=[],
                tool_calls=[
                    ToolCallPart(
                        call_id=tc.call_id,
                        name=tc.name,
                        arguments=redact_value(tc.arguments, secrets),
                        provider_meta=tc.provider_meta,
                    )
                    for tc in turn_tool_calls
                ],
                tool_results=[
                    ToolResultPart(
                        call_id=tr.call_id,
                        name=tr.name,
                        content=redact_secrets(tr.content, secrets),
                        is_error=tr.is_error,
                    )
                    for tr in turn_tool_results
                ],
                ops=router.ops,
                sources=redact_value(router.sources, secrets),
                external_taint=True,
                usage=usage or None,
                steps=_redact_steps(turn_steps, secrets),
                secrets=secrets,
            )
            return True
        except (OSError, ValueError):
            return False
