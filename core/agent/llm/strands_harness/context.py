"""Strategy-driven context management & L1 Archive for ``StrandsWorkspaceHarness``.

Uses Strands' first-class ``ContextManager`` + ``Offload`` pipeline backed by an ephemeral
in-memory L1 ``Archive`` (``InMemoryStorage`` + automatic ``retrieve_context`` tool):
1. ``Offload.truncate("tool_results", ...)`` offloads oversized tool outputs (long meeting
   transcripts, large wiki documents) above ``TINA_STRANDS_TOOL_OFFLOAD_TOKENS`` (default 2,500
   tokens) into the L1 Archive, leaving a concise preview + ``[ref: <id>]`` in active messages so
   the agent can retrieve exact quotes on demand via ``retrieve_context``.
2. ``Offload.summarize("*", {"model": aux_model, "system_prompt": ...})`` performs proactive
   summarization at ``TINA_STRANDS_COMPRESSION_THRESHOLD`` (default 0.70) and reactive overflow
   recovery powered by ``aux_model`` (honoring ``TINA_SUBAGENT_MODEL``), archiving removed turns
   so exact details remain retrievable while preserving ``@file:`` paths, meeting/task/routine IDs,
   and citations.
3. Voice sandbox (``allowed_tools=()``), strict JSON ``output_schema`` turns, and explicit kill-switch
   (``TINA_STRANDS_CONTEXT_COMPRESSION=0``) return ``context_manager=False`` so zero Archive state
   and zero ``retrieve_context`` tool are ever registered.
"""
from __future__ import annotations

import json
import os
from typing import TYPE_CHECKING, Literal, Optional, Union

from strands.context_manager import ArchiveConfig, ContextManager, Offload
from strands.storage import InMemoryStorage

if TYPE_CHECKING:
    from strands.models import Model
    from strands.types.content import Message

DEFAULT_COMPRESSION_THRESHOLD = 0.70
DEFAULT_PRESERVE_RECENT_MESSAGES = 8
DEFAULT_TOOL_OFFLOAD_TOKENS = 2_500
DEFAULT_TOOL_PREVIEW_TOKENS = 900
RETRIEVAL_TOOL_NAME = "retrieve_context"

TINA_SUMMARIZATION_SYSTEM_PROMPT = (
    "You are TINA's conversation context compressor.\n"
    "Summarize the earlier turns concisely and factually so the assistant can continue seamlessly.\n"
    "MUST preserve:\n"
    "1. User goals, constraints, language preference, and explicit instructions.\n"
    "2. Exact workspace slugs, `@file:` Markdown paths, `meeting_id`s, task/routine IDs and statuses, "
    "verified HTTP(S) URLs, dates, numbers, and finalized decisions.\n"
    "3. Unresolved open questions or pending follow-ups.\n"
    "Rules:\n"
    "- Never invent facts, IDs, or URLs not present in the messages.\n"
    "- Never include raw secrets, tokens, or API keys.\n"
    "- Omit verbose tool boilerplate and redundant excerpts; keep dense, high-signal bullets."
)


def resolve_context_compression_enabled() -> bool:
    """Return True unless ``TINA_STRANDS_CONTEXT_COMPRESSION`` explicitly disables compression."""
    raw = (os.environ.get("TINA_STRANDS_CONTEXT_COMPRESSION") or "").strip().lower()
    if raw in ("0", "false", "no", "off", "disabled"):
        return False
    return True


def resolve_compression_threshold() -> float:
    """Return proactive context-utilization ratio in ``[0.15, 0.95]`` (default ``0.70``)."""
    raw = (os.environ.get("TINA_STRANDS_COMPRESSION_THRESHOLD") or "").strip()
    if not raw:
        return DEFAULT_COMPRESSION_THRESHOLD
    try:
        val = float(raw)
    except ValueError:
        return DEFAULT_COMPRESSION_THRESHOLD
    if not (val == val):  # NaN check
        return DEFAULT_COMPRESSION_THRESHOLD
    return max(0.15, min(0.95, val))


def resolve_preserve_recent_messages() -> int:
    """Return minimum number of recent messages always kept intact (default ``8``, range ``2..40``)."""
    raw = (os.environ.get("TINA_STRANDS_PRESERVE_RECENT_MESSAGES") or "").strip()
    if not raw:
        return DEFAULT_PRESERVE_RECENT_MESSAGES
    try:
        val = int(raw)
    except ValueError:
        return DEFAULT_PRESERVE_RECENT_MESSAGES
    return max(2, min(40, val))


def resolve_tool_offload_tokens() -> int:
    """Return token threshold above which large tool results offload to L1 Archive (default ``2500``).

    Setting ``0`` / ``off`` / ``false`` / ``none`` / ``disabled`` returns ``0`` and disables tool-result
    truncation while keeping summarization and L1 Archive enabled.
    """
    raw = (os.environ.get("TINA_STRANDS_TOOL_OFFLOAD_TOKENS") or "").strip().lower()
    if not raw:
        return DEFAULT_TOOL_OFFLOAD_TOKENS
    if raw in ("0", "false", "no", "off", "none", "disabled"):
        return 0
    try:
        val = int(raw)
    except ValueError:
        return DEFAULT_TOOL_OFFLOAD_TOKENS
    if val <= 0:
        return 0
    return max(500, min(32_000, val))


def build_context_manager(
    *,
    aux_model: Optional[Model] = None,
    voice_sandbox: bool = False,
    structured_output: bool = False,
    enabled: Optional[bool] = None,
    compression_threshold: Optional[float] = None,
    preserve_recent_messages: Optional[int] = None,
    tool_offload_tokens: Optional[int] = None,
    tool_preview_tokens: Optional[int] = None,
    enable_archive: bool = True,
) -> tuple[Union[ContextManager, Literal[False]], bool]:
    """Construct TINA's Strands ``ContextManager`` + in-memory L1 ``Archive``.

    Voice sandbox, strict JSON ``output_schema`` turns, and explicit opt-out
    (``TINA_STRANDS_CONTEXT_COMPRESSION=0``) always return ``(False, False)`` so neither
    extra latency, summary prose, nor ``retrieve_context`` ever leaks into isolated turns.
    """
    active = resolve_context_compression_enabled() if enabled is None else bool(enabled)
    if voice_sandbox or structured_output or not active:
        return False, False

    threshold = (
        resolve_compression_threshold()
        if compression_threshold is None
        else max(0.15, min(0.95, float(compression_threshold)))
    )
    preserve = (
        resolve_preserve_recent_messages()
        if preserve_recent_messages is None
        else max(2, min(40, int(preserve_recent_messages)))
    )
    offload_thresh = (
        resolve_tool_offload_tokens()
        if tool_offload_tokens is None
        else (0 if int(tool_offload_tokens) <= 0 else max(500, min(32_000, int(tool_offload_tokens))))
    )

    summarize_cfg: dict[str, object] = {
        "system_prompt": TINA_SUMMARIZATION_SYSTEM_PROMPT,
    }
    if aux_model is not None:
        summarize_cfg["model"] = aux_model

    strategies = []
    if offload_thresh > 0:
        default_preview = min(DEFAULT_TOOL_PREVIEW_TOKENS, max(200, offload_thresh // 3))
        preview = (
            default_preview
            if tool_preview_tokens is None
            else max(100, min(offload_thresh - 100, int(tool_preview_tokens)))
        )
        strategies.append(
            Offload.truncate("tool_results", {"preview_tokens": preview}).when(
                block_threshold=offload_thresh,
            )
        )
    strategies.append(
        Offload.summarize("*", summarize_cfg).when(
            context_utilization=threshold,
            preserve_recent=preserve,
        )
    )

    archive_cfg: Union[ArchiveConfig, Literal[False]] = (
        ArchiveConfig(storage=InMemoryStorage(), retrieval_tool=True)
        if enable_archive
        else False
    )

    mgr = ContextManager(strategies=strategies, archive=archive_cfg)
    return mgr, True


def flatten_messages_for_toolless_pass(
    messages: list[Message],
    run_prompt: str,
) -> tuple[list[Message], str]:
    """Flatten toolUse/toolResult blocks into strictly alternating plain-text messages for ``tools=[]`` passes.

    Bedrock Converse rejects ``toolUse``/``toolResult`` blocks when ``toolConfig`` is absent, and
    Anthropic/Bedrock reject consecutive ``role='user'`` turns. Flattening guarantees every
    synthesis/repair/recovery call succeeds across all 5 dialects.
    """
    flattened: list[tuple[str, str]] = []
    for msg in messages:
        role = "assistant" if msg.get("role") == "assistant" else "user"
        parts: list[str] = []
        for block in msg.get("content") or []:
            if not isinstance(block, dict):
                continue
            if isinstance(block.get("text"), str) and block["text"].strip():
                parts.append(block["text"].strip())
            elif isinstance(block.get("toolUse"), dict):
                tu = block["toolUse"]
                tname = str(tu.get("name") or "tool")
                inp = tu.get("input")
                try:
                    args_str = json.dumps(inp, ensure_ascii=False)[:400]
                except (TypeError, ValueError):
                    args_str = str(inp)[:400]
                parts.append(f"[Called tool {tname}({args_str})]")
            elif isinstance(block.get("toolResult"), dict):
                tr = block["toolResult"]
                status = str(tr.get("status") or "success")
                tr_texts = [
                    str(tb.get("text") or "")
                    for tb in (tr.get("content") or [])
                    if isinstance(tb, dict) and isinstance(tb.get("text"), str)
                ]
                body = "\n".join(t for t in tr_texts if t).strip()[:4000]
                parts.append(f"[Tool result ({status}): {body}]")
        combined = "\n".join(parts).strip()
        if not combined:
            continue
        if flattened and flattened[-1][0] == role:
            prev_role, prev_text = flattened[-1]
            flattened[-1] = (prev_role, f"{prev_text}\n\n{combined}")
        else:
            flattened.append((role, combined))

    while flattened and flattened[0][0] != "user":
        flattened.pop(0)

    effective_prompt = run_prompt
    if flattened and flattened[-1][0] == "user":
        _, trailing_user = flattened.pop()
        effective_prompt = f"{trailing_user}\n\n{run_prompt}".strip()

    out: list[Message] = [
        {"role": role, "content": [{"text": text}]}  # type: ignore[typeddict-item]
        for role, text in flattened
    ]
    return out, effective_prompt
