"""Deterministic topology router, sub-agent model resolver, and token budget helpers."""
from __future__ import annotations

from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import re
from typing import Literal, Optional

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
            dest_rel = ""
    if not dest_rel:
        marker = "/notes/research/"
        idx = dest_abs.find(marker)
        if idx >= 0:
            dest_rel = dest_abs[idx + 1:]
        else:
            dest_rel = Path(dest_abs).name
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


def resolve_subagent_config(primary_cfg: TransportConfig) -> TransportConfig:
    """Build sub-agent ``TransportConfig`` honoring optional ``TINA_SUBAGENT_MODEL``."""
    sub_model = (os.environ.get("TINA_SUBAGENT_MODEL") or "").strip()
    target_model = sub_model or primary_cfg.model
    return replace(
        primary_cfg,
        model=target_model,
        max_tokens=min(primary_cfg.max_tokens, _SUBAGENT_MAX_OUTPUT_TOKENS),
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


def select_topology(
    *,
    raw_prompt: str,
    effective_user: str,
    router: ToolRouter,
    voice_sandbox: bool,
    output_schema: Optional[dict],
) -> MultiAgentMode:
    """Choose the Strands execution topology for the current turn (fail-closed to ``single``)."""
    if voice_sandbox or output_schema is not None:
        return "single"

    setting = multiagent_env_setting()
    if not setting:
        return "single"

    if not router.trusted_trigger:
        return "single"

    research_spec = parse_research_request(raw_prompt, router.mounts)
    if setting == "graph":
        return "research_graph" if research_spec is not None else "single"
    if setting == "swarm":
        return "swarm"
    if setting == "delegation":
        return "delegation" if _count_distinct_read_sources(router) >= 1 else "single"

    # Auto mode ("1", "true", "yes", "on", "all", "auto")
    if research_spec is not None:
        return "research_graph"
    if is_council_prompt(effective_user):
        return "swarm"
    if _count_distinct_read_sources(router) >= 2:
        return "delegation"
    return "single"
