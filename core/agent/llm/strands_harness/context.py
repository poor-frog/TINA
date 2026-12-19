"""Proactive & reactive context compression for ``StrandsWorkspaceHarness``.

Uses Strands' ``SummarizingConversationManager`` paired with ``proactive_compression`` and
``agent.aux_model`` (honoring ``TINA_SUBAGENT_MODEL`` for low-cost summarization) so long
conversations and large transcript/wiki tool outputs stay comfortably below the provider's
context window without losing workspace paths, meeting IDs, tasks, routines, or citations.
"""
from __future__ import annotations

import os
from typing import Optional

from strands.agent.conversation_manager import (
    ConversationManager,
    NullConversationManager,
    SummarizingConversationManager,
)

DEFAULT_COMPRESSION_THRESHOLD = 0.70
DEFAULT_SUMMARY_RATIO = 0.35
DEFAULT_PRESERVE_RECENT_MESSAGES = 8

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


def resolve_summary_ratio() -> float:
    """Return fraction of oldest messages summarized per pass in ``[0.10, 0.80]`` (default ``0.35``)."""
    raw = (os.environ.get("TINA_STRANDS_SUMMARY_RATIO") or "").strip()
    if not raw:
        return DEFAULT_SUMMARY_RATIO
    try:
        val = float(raw)
    except ValueError:
        return DEFAULT_SUMMARY_RATIO
    if not (val == val):
        return DEFAULT_SUMMARY_RATIO
    return max(0.10, min(0.80, val))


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


def build_conversation_manager(
    *,
    voice_sandbox: bool = False,
    structured_output: bool = False,
    enabled: Optional[bool] = None,
    compression_threshold: Optional[float] = None,
    summary_ratio: Optional[float] = None,
    preserve_recent_messages: Optional[int] = None,
) -> tuple[ConversationManager, bool]:
    """Construct TINA's Strands ``ConversationManager`` and report whether compression is active.

    Voice sandbox and strict JSON ``output_schema`` turns always stay on ``NullConversationManager``
    so neither extra latency nor summary prose interferes with deterministic replies.
    """
    active = resolve_context_compression_enabled() if enabled is None else bool(enabled)
    if voice_sandbox or structured_output or not active:
        return NullConversationManager(), False

    threshold = (
        resolve_compression_threshold()
        if compression_threshold is None
        else max(0.15, min(0.95, float(compression_threshold)))
    )
    ratio = (
        resolve_summary_ratio()
        if summary_ratio is None
        else max(0.10, min(0.80, float(summary_ratio)))
    )
    preserve = (
        resolve_preserve_recent_messages()
        if preserve_recent_messages is None
        else max(2, min(40, int(preserve_recent_messages)))
    )

    mgr = SummarizingConversationManager(
        summary_ratio=ratio,
        preserve_recent_messages=preserve,
        summarization_system_prompt=TINA_SUMMARIZATION_SYSTEM_PROMPT,
        proactive_compression={"compression_threshold": threshold},
    )
    return mgr, True
