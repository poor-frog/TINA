"""Adapters exposing TINA's built-in ToolRouter tools as Strands ``AgentTool`` instances."""
from __future__ import annotations

import asyncio
from typing import Any, AsyncGenerator, Iterable, Optional

from strands.types._events import ToolResultEvent
from strands.types.tools import AgentTool, ToolSpec, ToolUse

from llm.strands_harness.governance import SharedTurnGovernance
from llm.unified.types import ToolSchema


class TinaBuiltinAgentTool(AgentTool):
    """Wraps one built-in TINA tool (Wiki, Task, Meeting, Utility, open_ui, tina-reach) for Strands."""

    def __init__(self, schema: ToolSchema, gov: SharedTurnGovernance, *, call_id_prefix: str = "") -> None:
        super().__init__()
        self._schema = schema
        self._gov = gov
        self._call_id_prefix = call_id_prefix
        self._spec: ToolSpec = {
            "name": schema.name,
            "description": schema.description,
            "inputSchema": {"json": schema.parameters},
        }

    @property
    def tool_name(self) -> str:
        return self._schema.name

    @property
    def tool_spec(self) -> ToolSpec:
        return self._spec

    @property
    def tool_type(self) -> str:
        return "python"

    async def stream(
        self,
        tool_use: ToolUse,
        invocation_state: dict[str, Any],
        **kwargs: Any,
    ) -> AsyncGenerator[ToolResultEvent, None]:
        del invocation_state, kwargs
        call_id = str(tool_use.get("toolUseId") or "")
        raw_input = tool_use.get("input")
        args = raw_input if isinstance(raw_input, dict) else {}

        with self._gov.lock:
            parse_error = self._gov.call_parse_errors.pop(call_id, "")
            remaining = self._gov.remaining_sec()

        serialized, ok, summary = await asyncio.to_thread(
            self._gov.router.execute,
            self._schema.name,
            args,
            parse_error=parse_error,
            remaining_sec=remaining,
            pause_timer=self._gov.pause_timer,
            resume_timer=self._gov.resume_timer,
        )

        with self._gov.lock:
            if self._gov.router.cancelled:
                self._gov.cancelled = True
            scoped_id = self._gov.active_call_keys.get(
                (self._call_id_prefix, call_id),
                f"{self._call_id_prefix}{call_id}",
            )
            pending = self._gov.pending_calls.get(scoped_id)
            if pending is not None:
                pending.ok_override = ok
                pending.summary_override = summary
                pending.raw_output_override = serialized

        yield ToolResultEvent({
            "toolUseId": call_id,
            "status": "success" if ok else "error",
            "content": [{"text": serialized}],
        })


def build_builtin_strands_tools(
    gov: SharedTurnGovernance,
    *,
    only_names: Optional[Iterable[str]] = None,
    call_id_prefix: str = "",
) -> list[AgentTool]:
    """Build Strands ``AgentTool`` wrappers for all (or a subset of) built-in ``ToolRouter`` tools."""
    allowed = set(only_names) if only_names is not None else None
    out: list[AgentTool] = []
    for schema in gov.router.schemas:
        if allowed is not None and schema.name not in allowed:
            continue
        out.append(TinaBuiltinAgentTool(schema, gov, call_id_prefix=call_id_prefix))
    return out
