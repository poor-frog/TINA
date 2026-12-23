"""Hybrid tool executor for Strands Agents — runs read-only batches concurrently while
enforcing strict sequential barriers for writes, gated approvals, external MCP, and handoffs.

Security & correctness invariants:
1. Only explicitly allowlisted pure read-only built-in tools (Wiki/Task/Meeting/Schedule/Routine
   reads, deterministic utilities, display-only GenUI cards, read-only specialist sub-agents,
   dry-run ``sync_meeting_tasks``, and ungated ``tina-reach``) may execute concurrently.
2. Any mutating tool, gated-approval tool, external MCP tool, coordination tool
   (``handoff_to_agent``), or unknown tool acts as a strict sequential barrier: every preceding
   parallel read batch finishes completely (committing ``external_taint`` and workspace state)
   BEFORE the barrier tool starts.
3. Concurrency is bounded via chunk size ``TINA_STRANDS_MAX_TOOL_CONCURRENCY`` (default 4,
   range 1..8) and can be disabled instantly via ``TINA_STRANDS_PARALLEL_TOOLS=0``.
"""
from __future__ import annotations

import os
from typing import TYPE_CHECKING, Any, AsyncGenerator, Iterable, Mapping, Optional
from typing_extensions import override

from strands.tools.executors import ConcurrentToolExecutor, SequentialToolExecutor
from strands.tools.executors._executor import ToolExecutor
from strands.types._events import ToolInterruptEvent, ToolResultEvent, TypedEvent
from strands.types.tools import ToolResult, ToolUse

if TYPE_CHECKING:
    from strands.agent import Agent
    from strands.agent.invocation_context import InvocationContext
    from strands.telemetry.metrics import Trace
    from strands.tools.structured_output._structured_output_context import StructuredOutputContext

DEFAULT_MAX_TOOL_CONCURRENCY = 4
_MAX_ALLOWED_CONCURRENCY = 8

# Strictly allowlisted read-only built-in tools that never mutate workspace/schedule state
# and never trigger interactive approval prompts.
PARALLEL_SAFE_BUILTIN_TOOLS: frozenset[str] = frozenset({
    # Workspace Wiki & Task reads
    "list_wiki",
    "search_wiki",
    "read_wiki",
    "list_entities",
    "get_backlinks",
    "list_tasks",
    # Live Meeting & Schedule reads
    "list_meetings",
    "list_upcoming_schedule",
    "get_meeting_summary",
    "search_transcript",
    "get_transcript_window",
    # Recurring Routine reads
    "list_routines",
    # Deterministic pure utilities & display-only GenUI cards
    "calculate",
    "current_datetime",
    "open_ui",
    "render_kpi",
    "render_table",
    "render_chart",
    # Read-only Phase 2 specialist sub-agents
    "consult_wiki_researcher",
    "consult_meeting_analyst",
    "consult_web_researcher",
    # Strands L1 Archive & static AgentSkills pure in-memory read-only lookups
    "retrieve_context",
    "skills",
})

_REACH_TOOL_NAMES: frozenset[str] = frozenset({
    "reach_web_search",
    "reach_web_read",
    "reach_github_search",
    "reach_github_read",
})


def resolve_parallel_tools_enabled() -> bool:
    """Return True unless ``TINA_STRANDS_PARALLEL_TOOLS`` explicitly disables concurrent reads."""
    raw = (os.environ.get("TINA_STRANDS_PARALLEL_TOOLS") or "").strip().lower()
    if raw in ("0", "false", "no", "off", "disabled"):
        return False
    return True


def resolve_max_tool_concurrency() -> int:
    """Return bounded concurrent read batch size (default 4, range 1..8)."""
    raw = (os.environ.get("TINA_STRANDS_MAX_TOOL_CONCURRENCY") or "").strip()
    if not raw:
        return DEFAULT_MAX_TOOL_CONCURRENCY
    try:
        parsed = int(raw)
    except ValueError:
        return DEFAULT_MAX_TOOL_CONCURRENCY
    return max(1, min(parsed, _MAX_ALLOWED_CONCURRENCY))


def _is_true_flag(val: Any) -> bool:
    if val is True:
        return True
    if isinstance(val, str):
        return val.strip().lower() == "true"
    return False


def is_parallel_safe_tool_use(
    tool_use: ToolUse,
    *,
    gated_servers: Iterable[str] = (),
    external_tools: Optional[Mapping[str, Any]] = None,
) -> bool:
    """Fail-closed check: return True ONLY when ``tool_use`` is strictly read-only and non-gated."""
    name = str(tool_use.get("name") or "").strip()
    if not name:
        return False
    # External MCP tools always run sequentially (unknown side effects, shared stdio pipe, or gated).
    if external_tools and name in external_tools:
        return False
    if name.startswith("mcp__"):
        return False
    if name in PARALLEL_SAFE_BUILTIN_TOOLS:
        return True
    if name == "sync_meeting_tasks":
        raw_input = tool_use.get("input")
        return isinstance(raw_input, dict) and _is_true_flag(raw_input.get("dry_run"))
    if name in _REACH_TOOL_NAMES:
        gated = set(gated_servers)
        return "tina-reach" not in gated
    # Unknown tools, write tools, interactive clarification tools, and handoff_to_agent stay strictly sequential.
    return False


def partition_tool_uses(
    tool_uses: list[ToolUse],
    *,
    parallel_enabled: bool = True,
    max_concurrency: int = DEFAULT_MAX_TOOL_CONCURRENCY,
    gated_servers: Iterable[str] = (),
    external_tools: Optional[Mapping[str, Any]] = None,
) -> list[tuple[bool, list[ToolUse]]]:
    """Partition ``tool_uses`` into ordered ``(is_parallel, batch)`` chunks preserving barrier order.

    Contiguous runs of ``>= 2`` parallel-safe read-only tools execute concurrently in chunks of
    at most ``max_concurrency``; any sequential-only tool forms a strict barrier so prior taint
    and workspace reads settle completely before it runs.
    """
    if not tool_uses:
        return []
    cap = max(1, min(int(max_concurrency), _MAX_ALLOWED_CONCURRENCY))
    if not parallel_enabled or cap <= 1 or len(tool_uses) <= 1:
        return [(False, [tu]) for tu in tool_uses]

    # Duplicate or empty toolUseIds in one step would collide in active_call_keys under concurrent
    # execution; fall back to sequential execution so each call completes before the next starts.
    seen_ids: set[str] = set()
    for tu in tool_uses:
        cid = str(tu.get("toolUseId") or "").strip()
        if not cid or cid in seen_ids:
            return [(False, [x]) for x in tool_uses]
        seen_ids.add(cid)

    gated = frozenset(gated_servers)
    chunks: list[tuple[bool, list[ToolUse]]] = []
    run: list[ToolUse] = []

    def _flush_run() -> None:
        nonlocal run
        if not run:
            return
        for offset in range(0, len(run), cap):
            piece = run[offset : offset + cap]
            chunks.append((len(piece) > 1, piece))
        run = []

    for tu in tool_uses:
        if is_parallel_safe_tool_use(tu, gated_servers=gated, external_tools=external_tools):
            run.append(tu)
        else:
            _flush_run()
            chunks.append((False, [tu]))
    _flush_run()
    return chunks


class TinaHybridToolExecutor(ToolExecutor):
    """Strands ``ToolExecutor`` running contiguous read-only tool runs concurrently with write barriers."""

    def __init__(
        self,
        *,
        gated_servers: Iterable[str] = (),
        external_tools: Optional[Mapping[str, Any]] = None,
        max_concurrency: Optional[int] = None,
        parallel_enabled: Optional[bool] = None,
    ) -> None:
        self._gated_servers = frozenset(gated_servers)
        self._external_tools = external_tools
        self._max_concurrency = (
            resolve_max_tool_concurrency()
            if max_concurrency is None
            else max(1, min(int(max_concurrency), _MAX_ALLOWED_CONCURRENCY))
        )
        self._parallel_enabled = (
            resolve_parallel_tools_enabled() if parallel_enabled is None else bool(parallel_enabled)
        )
        self._concurrent = ConcurrentToolExecutor()
        self._sequential = SequentialToolExecutor()
        self.parallel_batches_run = 0
        self.sequential_batches_run = 0

    @override
    async def _execute(
        self,
        agent: "Agent",
        tool_uses: list[ToolUse],
        tool_results: list[ToolResult],
        cycle_trace: "Trace",
        cycle_span: Any,
        invocation_state: dict[str, Any],
        structured_output_context: "StructuredOutputContext | None" = None,
        invocation_context: "InvocationContext | None" = None,
    ) -> AsyncGenerator[TypedEvent, None]:
        chunks = partition_tool_uses(
            tool_uses,
            parallel_enabled=self._parallel_enabled,
            max_concurrency=self._max_concurrency,
            gated_servers=self._gated_servers,
            external_tools=self._external_tools,
        )
        interrupted = False

        for is_parallel, batch in chunks:
            if interrupted:
                break
            if agent._observe_cancellation():  # noqa: SLF001 — matches SequentialToolExecutor contract
                for tu in batch:
                    cancel_result: ToolResult = {
                        "toolUseId": str(tu.get("toolUseId")),
                        "status": "error",
                        "content": [{"text": "Tool execution cancelled"}],
                    }
                    tool_results.append(cancel_result)
                    yield ToolResultEvent(cancel_result)
                continue

            if is_parallel and len(batch) > 1:
                self.parallel_batches_run += 1
                executor: ToolExecutor = self._concurrent
            else:
                self.sequential_batches_run += 1
                executor = self._sequential

            async for event in executor._execute(  # noqa: SLF001 — Strands ToolExecutor delegation contract
                agent,
                batch,
                tool_results,
                cycle_trace,
                cycle_span,
                invocation_state,
                structured_output_context,
                invocation_context,
            ):
                if isinstance(event, ToolInterruptEvent):
                    interrupted = True
                yield event
