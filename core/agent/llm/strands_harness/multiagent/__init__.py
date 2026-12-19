"""Strands Multi-Agent topologies (Agents-as-Tools, Research Graph, Swarm) for TINA."""
from llm.strands_harness.multiagent.delegation import (
    SPECIALIST_TOOL_NAMES,
    build_delegation_tools,
)
from llm.strands_harness.multiagent.research_graph import run_research_graph
from llm.strands_harness.multiagent.router import (
    MultiAgentMode,
    ResearchRequestSpec,
    is_council_prompt,
    parse_research_request,
    resolve_multiagent_max_tokens,
    resolve_subagent_config,
    select_topology,
)
from llm.strands_harness.multiagent.swarm import run_council_swarm

__all__ = [
    "MultiAgentMode",
    "ResearchRequestSpec",
    "SPECIALIST_TOOL_NAMES",
    "build_delegation_tools",
    "is_council_prompt",
    "parse_research_request",
    "resolve_multiagent_max_tokens",
    "resolve_subagent_config",
    "run_council_swarm",
    "run_research_graph",
    "select_topology",
]
