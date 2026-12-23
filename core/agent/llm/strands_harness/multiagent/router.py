"""Deterministic topology router, sub-agent model resolver, and token budget helpers."""
from __future__ import annotations

from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import re
from typing import Any, Callable, Literal, Optional, Sequence

from llm.strands_harness.multiagent.decider import (
    DEFAULT_DECIDER_TIMEOUT_SEC,
    DeciderMode,
    RoutingDecision,
    decide_topology_sync,
)
from llm.unified.tools import ToolRouter
from llm.unified.types import TransportConfig
from llm.workspace_tools import CONTEXT_SENTINEL

MultiAgentMode = Literal["single", "delegation", "research_graph", "swarm"]

_DEFAULT_MULTIAGENT_MAX_TOKENS = 200_000
_SUBAGENT_MAX_OUTPUT_TOKENS = 1500
_RESEARCH_HEADER = "## Explicit Knowledge research and save request"
_RESEARCH_DEST_RE = re.compile(
    r'Create a NEW note at EXACTLY ("(?:\\.|[^"\\])*") in PRIVATE workspace ("(?:\\.|[^"\\])*")',
)
_RESEARCH_CREATED_RE = re.compile(r"created_at:\s*([0-9T:\-+Z]+)")
_COUNCIL_RE = re.compile(r"^\s*/council(?:\s|$)", re.IGNORECASE)


@dataclass(frozen=True)
class ResearchRequestSpec:
    """Parsed metadata from TINA's explicit ``/research`` save request block."""

    destination_abs: str
    destination_rel: str
    workspace_slug: str
    created_at: str = ""


def parse_research_request(
    raw_prompt: str,
    mounts: Optional[dict[str, dict]] = None,
) -> Optional[ResearchRequestSpec]:
    """Extract the exact destination file & workspace from an authenticated server-injected ``/research`` block.

    Fail-closed against prompt spoofing: inspects ONLY the trusted prefix BEFORE ``CONTEXT_SENTINEL``
    so user text or quoted untrusted content after the sentinel can never forge a save authorization.
    """
    if not raw_prompt or CONTEXT_SENTINEL not in raw_prompt:
        return None
    trusted_prefix = raw_prompt.partition(CONTEXT_SENTINEL)[0]
    if _RESEARCH_HEADER not in trusted_prefix:
        return None
    m = _RESEARCH_DEST_RE.search(trusted_prefix)
    if not m:
        return None
    try:
        dest_abs = str(json.loads(m.group(1)))
        ws_slug = str(json.loads(m.group(2)))
    except ValueError:
        return None
    if not dest_abs or not ws_slug:
        return None

    created_match = _RESEARCH_CREATED_RE.search(trusted_prefix)
    created_at = created_match.group(1) if created_match else ""

    dest_rel = ""
    if mounts and ws_slug in mounts:
        mount_root = Path(mounts[ws_slug]["path"]).resolve()
        try:
            dest_rel = Path(dest_abs).resolve().relative_to(mount_root).as_posix()
        except ValueError:
            return None
        if not dest_rel.startswith("notes/research/") or ".." in dest_rel.split("/"):
            return None
    if not dest_rel:
        marker = "/notes/research/"
        idx = dest_abs.find(marker)
        if idx < 0:
            return None
        candidate_rel = dest_abs[idx + 1:]
        if ".." in candidate_rel.split("/") or "\\" in candidate_rel:
            return None
        dest_rel = candidate_rel
    return ResearchRequestSpec(
        destination_abs=dest_abs,
        destination_rel=dest_rel,
        workspace_slug=ws_slug,
        created_at=created_at,
    )


def is_council_prompt(effective_user: str) -> bool:
    """Return True when the user explicitly invoked the ``/council`` Swarm analysis command."""
    return bool(effective_user and _COUNCIL_RE.match(effective_user))


def strip_council_prefix(effective_user: str) -> str:
    """Remove the leading ``/council`` slash command while preserving the user's analysis prompt."""
    cleaned = _COUNCIL_RE.sub("", effective_user or "", count=1).strip()
    return cleaned or (effective_user or "").strip()


def multiagent_env_setting() -> str:
    """Return normalized ``TINA_STRANDS_MULTIAGENT`` setting (empty string means disabled)."""
    raw = (os.environ.get("TINA_STRANDS_MULTIAGENT") or "").strip().lower()
    if raw in ("", "0", "false", "no", "off", "disabled", "single"):
        return ""
    return raw


def openui_multiagent_enabled() -> bool:
    """Return True unless ``TINA_OPENUI_MULTIAGENT`` is explicitly disabled."""
    raw = (os.environ.get("TINA_OPENUI_MULTIAGENT") or "").strip().lower()
    return raw not in ("0", "false", "no", "off", "disabled")


def resolve_multiagent_max_tokens() -> int:
    """Return the shared non-cached/weighted token cap for Phase 2 multi-agent turns."""
    raw = (os.environ.get("TINA_MULTIAGENT_MAX_TOKENS") or "").strip()
    if not raw:
        return _DEFAULT_MULTIAGENT_MAX_TOKENS
    try:
        parsed = int(raw)
    except ValueError:
        return _DEFAULT_MULTIAGENT_MAX_TOKENS
    if parsed <= 0:
        return 0
    return max(1_000, min(parsed, 1_000_000))


_REASONING_SUBAGENT_MAX_OUTPUT_TOKENS = 4096
_REASONING_MODEL_MARKERS = ("o1", "o3", "o4", "gpt-5", "reasoner", "deepseek-r1", "thinking", "claude-3-7", "claude-4")


def resolve_subagent_config(primary_cfg: TransportConfig) -> TransportConfig:
    """Build sub-agent ``TransportConfig`` honoring optional ``TINA_SUBAGENT_MODEL``."""
    sub_model = (os.environ.get("TINA_SUBAGENT_MODEL") or "").strip()
    target_model = sub_model or primary_cfg.model
    low_model = target_model.lower()
    cap = (
        _REASONING_SUBAGENT_MAX_OUTPUT_TOKENS
        if any(tok in low_model for tok in _REASONING_MODEL_MARKERS)
        else _SUBAGENT_MAX_OUTPUT_TOKENS
    )
    return replace(
        primary_cfg,
        model=target_model,
        max_tokens=min(primary_cfg.max_tokens, cap),
    )


def _count_distinct_read_sources(router: ToolRouter) -> int:
    names = set(router.tool_names)
    sources = 0
    if names.intersection({"read_wiki", "list_wiki", "search_wiki", "list_entities", "list_tasks"}):
        sources += 1
    if names.intersection({"list_meetings", "get_meeting_summary", "search_transcript", "get_transcript_window"}):
        sources += 1
    if router.has_reach:
        sources += 1
    return sources


def select_topology_with_decision(
    *,
    raw_prompt: str,
    effective_user: str,
    router: ToolRouter,
    voice_sandbox: bool,
    output_schema: Optional[dict],
    decision_model: Optional[Any] = None,
    decision_model_factory: Optional[Callable[[], Optional[Any]]] = None,
    decider_mode: Optional[DeciderMode] = None,
    timeout_sec: float = DEFAULT_DECIDER_TIMEOUT_SEC,
    secrets: Sequence[str] = (),
) -> RoutingDecision:
    """Choose TINA's Strands topology via two-stage Hybrid Decider and return full provenance."""
    return decide_topology_sync(
        raw_prompt=raw_prompt,
        effective_user=effective_user,
        router=router,
        voice_sandbox=voice_sandbox,
        output_schema=output_schema,
        parse_research_fn=parse_research_request,
        is_council_fn=is_council_prompt,
        multiagent_setting_fn=multiagent_env_setting,
        count_sources_fn=_count_distinct_read_sources,
        decision_model=decision_model,
        decision_model_factory=decision_model_factory,
        mode=decider_mode,
        timeout_sec=timeout_sec,
        secrets=secrets,
    )


def select_topology(
    *,
    raw_prompt: str,
    effective_user: str,
    router: ToolRouter,
    voice_sandbox: bool,
    output_schema: Optional[dict],
    decision_model: Optional[Any] = None,
    decision_model_factory: Optional[Callable[[], Optional[Any]]] = None,
    decider_mode: Optional[DeciderMode] = None,
    timeout_sec: float = DEFAULT_DECIDER_TIMEOUT_SEC,
    secrets: Sequence[str] = (),
) -> MultiAgentMode:
    """Choose the Strands execution topology for the current turn (fail-closed to ``single``)."""
    return select_topology_with_decision(
        raw_prompt=raw_prompt,
        effective_user=effective_user,
        router=router,
        voice_sandbox=voice_sandbox,
        output_schema=output_schema,
        decision_model=decision_model,
        decision_model_factory=decision_model_factory,
        decider_mode=decider_mode,
        timeout_sec=timeout_sec,
        secrets=secrets,
    ).topology
