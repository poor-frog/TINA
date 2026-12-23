"""Unified in-process ToolRouter for UnifiedWorkspaceHarness.

Dispatches:
- 13 Knowledge Wiki & Task tools in-process via ``llm/workspace_tools.py`` & ``llm/task_tools.py``
- 5 Live Meeting tools via ``llm/meeting_tools.py`` (authenticated worker -> agent-api Meeting Bridge)
- 2 pure deterministic utility tools (``calculate``, ``current_datetime``) + trusted-trigger click-only ``open_ui`` via ``llm/utility_tools.py``
- 4 Public retrieval tools (``tina-reach``) in-process via ``llm/agent_reach.py``
- External & gated MCP servers via ``McpClientPool``

Enforces uniform security invariants across ALL providers:
- ``allowed_tools == ()`` -> zero tools exposed (voice_sandbox isolation)
- No ``Bash`` tool exposed in unified mode
- Fail-closed authorization: external MCP servers require ``mcp__<server>`` in ``allowed_tools``
  or presence in ``gated_mcp_servers``, AND explicit tool names in ``mcp_tools[server]``
- Fail-closed ``taint_guard`` activated BEFORE any reach or external MCP call (even on RO turns)
- Universal ``approval_handler`` (``tool-approval.v1``) for ``gated_mcp_servers`` (incl. ``tina-reach``)
  with timer pause and secret-redacted parameters
- Per-turn write quotas, cumulative 140 KB output budget, and secret redaction
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import threading
from typing import Any, Callable, Iterable, Optional

import httpx

from llm import agent_reach
from llm.agent_reach import TOOLS as REACH_TOOLS
from llm.citations import safe_web_source
from llm.errors import LLMError
from llm.http_client import redact_secrets, redact_value
from llm.meeting_tools import (
    MEETING_TAINT_TOOLS,
    MEETING_TOOL_SPECS,
    MEETING_WRITE_TOOLS,
    execute_meeting_tool,
    meeting_tool_input_schema,
    select_meeting_tools,
)
from llm.routine_tools import (
    ROUTINE_TOOL_SPECS,
    ROUTINE_WRITE_TOOLS,
    execute_routine_tool,
    routine_tool_input_schema,
    select_routine_tools,
    user_requested_routine_delete,
    validate_routine_tool_args,
)
from llm.unified.mcp_client import McpClientPool
from llm.unified.types import ToolSchema
from llm.utility_tools import (
    HITL_TOOLS,
    HITL_TOOLS_SET,
    UI_TRUSTED_TOOLS,
    UI_TRUSTED_TOOLS_SET,
    UTILITY_TOOLS,
    UTILITY_TOOL_SPECS,
    execute_utility_tool,
    utility_tool_input_schema,
)
from llm.workspace_tools import (
    DESTRUCTIVE_WIKI_TOOLS,
    MAX_TOOL_RESULT_TOTAL_CHARS,
    WIKI_TOOLS,
    WRITE_TOOLS_SET,
    destructive_wiki_fingerprint,
    execute_wiki_tool,
    fit_tool_result,
    load_mounts,
    preflight_destructive_wiki,
    select_workspace_tools,
    tool_input_schema,
)

MAX_WRITES_PER_TURN = 12
_MAX_APPROVAL_PARAMS = 20


def reach_query(channel: str, action: str, query_text: str, *, timeout: float = 26.0) -> dict[str, Any]:
    """Forward to ``agent_reach.query`` dynamically so tests can patch either symbol."""
    return agent_reach.query(channel, action, query_text, timeout=timeout)

_REACH_UNIT_TO_TOOL = {
    "reach.web.search": "reach_web_search",
    "reach.web.read": "reach_web_read",
    "reach.github.search": "reach_github_search",
    "reach.github.read": "reach_github_read",
}


def _classify_op_label(tool_name: str) -> str:
    t = (tool_name or "").lower()
    if any(k in t for k in ("web", "fetch", "http", "reach")):
        return "web"
    if any(k in t for k in ("edit", "write", "append", "create", "update", "patch", "delete", "move", "sync")):
        return "edit"
    if any(k in t for k in ("search", "grep", "find", "glob", "backlink")):
        return "search"
    if any(k in t for k in ("read", "cat", "open", "list", "summary", "window")) and "edit" not in t:
        return "read"
    if any(k in t for k in ("git", "commit")):
        return "git"
    return "tool"


def _approval_parameters(arguments: dict[str, Any], secrets: Iterable[str] = ()) -> list[dict[str, Any]]:
    redacted = redact_value(arguments, secrets)
    params: list[dict[str, Any]] = []
    for key, value in list(redacted.items())[:_MAX_APPROVAL_PARAMS]:
        name = str(key)[:128]
        if not name:
            continue
        params.append({"name": name, "display_name": name, "value": value})
    return params


class ToolRouter:
    """Per-turn tool registry, policy enforcer, and executor."""

    def __init__(
        self,
        *,
        work: Path,
        allowed_tools: Iterable[str],
        write_intent_text: str,
        initial_taint: bool = False,
        gated_mcp_servers: Iterable[str] = (),
        mcp_servers: Optional[dict[str, dict[str, Any]]] = None,
        mcp_env: Optional[dict[str, str]] = None,
        mcp_tools: Optional[dict[str, list[str]]] = None,
        approval_handler: Optional[Callable[[dict[str, Any]], Optional[bool]]] = None,
        require_destructive_approval: bool = False,
        structured_output: bool = False,
        secrets: Iterable[str] = (),
        http_transport: Optional[httpx.BaseTransport] = None,
        mounts_override: Optional[Iterable[dict[str, Any]]] = None,
    ) -> None:
        self._allowed_raw = set(allowed_tools)
        self._write_intent_text = write_intent_text
        self._gated_servers = set(gated_mcp_servers)
        self._approval_handler = approval_handler
        self._require_destructive_approval = bool(require_destructive_approval)
        self.structured_output = bool(structured_output)
        self._denied_destructive: set[tuple[str, str, str, str]] = set()
        self._secrets: list[str] = [s for s in secrets if isinstance(s, str) and s]
        self._http_transport = http_transport
        self._meeting_bridge_url = (os.environ.get("TINA_MEETING_BRIDGE_URL") or "").strip()
        self._meeting_token = (
            os.environ.get("TINA_AGENT_IDENTITY_TOKEN")
            or (mcp_env.get("TINA_AGENT_IDENTITY_TOKEN") if isinstance(mcp_env, dict) else "")
            or ""
        ).strip()
        if self._meeting_token:
            self._secrets.append(self._meeting_token)
        self._state_lock = threading.RLock()
        self.external_taint = bool(initial_taint)
        self.cancelled = False
        self.writes_used = 0
        self.tool_result_chars = 0
        self.sources: list[dict[str, str]] = []
        self._source_urls: set[str] = set()
        self.ops: list[dict[str, str]] = []
        self.mutation_summaries: list[str] = []

        self.trusted_trigger = os.environ.get("TINA_UNIT_TRIGGER", "message") in {"message", "scheduled"}
        self.is_interactive = os.environ.get("TINA_UNIT_TRIGGER", "message") == "message"
        lookup_mode = (os.environ.get("TINA_LIVE_LOOKUP_MODE") or "").strip().lower()
        self.lookup_mode = lookup_mode if lookup_mode in ("internal", "web") else ""
        if self.lookup_mode == "web":
            raw_mounts = []
        elif mounts_override is not None:
            raw_mounts = list(mounts_override)
        else:
            try:
                raw_mounts = json.loads(os.environ.get("TINA_MOUNTS", "[]"))
            except (TypeError, ValueError):
                raw_mounts = []
        writable_grant = (
            not self.lookup_mode
            and self.trusted_trigger
            and bool({"Write", "Edit"}.intersection(self._allowed_raw))
        )
        self.mounts = (
            load_mounts(raw_mounts, read_only=not writable_grant)
            if (self._allowed_raw and self.lookup_mode != "web")
            else {}
        )
        self.read_only = bool(self.lookup_mode) or not any(m.get("write") is True for m in self.mounts.values())

        self._wiki_names: list[str] = []
        self._meeting_names: list[str] = []
        self._routine_names: list[str] = []
        self._utility_names: list[str] = []
        self._reach_names: list[str] = []
        self._schemas: list[ToolSchema] = []
        self._mcp_pool: Optional[McpClientPool] = None

        if not self._allowed_raw:
            return

        # 1. Built-in Knowledge Wiki tools (no Bash)
        if self.mounts:
            self._wiki_names = select_workspace_tools(self._allowed_raw, read_only=self.read_only)
            for name in self._wiki_names:
                spec = WIKI_TOOLS[name]
                self._schemas.append(ToolSchema(
                    name=name,
                    description=spec["description"],
                    parameters=tool_input_schema(name),
                ))

        # 1a. Live Meeting & Calendar tools (Stage 2B, authenticated via signed dispatch token -> agent-api)
        if self.trusted_trigger and self._meeting_bridge_url and self._meeting_token:
            meeting_ro = self.read_only or not self.mounts
            self._meeting_names = select_meeting_tools(self._allowed_raw, read_only=meeting_ro)
            for name in self._meeting_names:
                spec = MEETING_TOOL_SPECS[name]
                self._schemas.append(ToolSchema(
                    name=name,
                    description=spec["description"],
                    parameters=meeting_tool_input_schema(name),
                ))

            # 1a-2. Recurring Routine tools (Stage 2C; writes allowed only on interactive 'message' turns
            # and only when the user has a writable private workspace mount).
            is_interactive = os.environ.get("TINA_UNIT_TRIGGER", "message") == "message"
            has_writable_private = any(
                m.get("write") is True and m.get("role", "private") == "private"
                for m in self.mounts.values()
            )
            self._routine_names = select_routine_tools(
                self._allowed_raw,
                read_only=self.read_only or not has_writable_private,
                interactive=is_interactive,
            )
            for name in self._routine_names:
                spec = ROUTINE_TOOL_SPECS[name]
                self._schemas.append(ToolSchema(
                    name=name,
                    description=spec["description"],
                    parameters=routine_tool_input_schema(name),
                ))

        # 1b. Pure deterministic read-only utility & interactive UI component tools (zero I/O, zero taint, no Bash)
        if self.lookup_mode != "web" and {"Read", "Glob", "Grep", "Bash"}.intersection(self._allowed_raw):
            util_names = list(UTILITY_TOOLS)
            if self.is_interactive and not self.structured_output and not self.lookup_mode:
                util_names.extend(UI_TRUSTED_TOOLS)
                util_names.extend(HITL_TOOLS)
            for name in util_names:
                spec = UTILITY_TOOL_SPECS[name]
                self._utility_names.append(name)
                self._schemas.append(ToolSchema(
                    name=name,
                    description=spec["description"],
                    parameters=utility_tool_input_schema(name),
                ))

        # 2. Built-in tina-reach tools (fail-closed: require explicit mcp_tools["tina-reach"] when mcp args supplied)
        if self.lookup_mode != "internal" and self.trusted_trigger and (os.environ.get("TINA_AGENT_REACH_URL") or "").strip():
            granted_reach: list[str] = []
            if mcp_servers is not None or mcp_tools is not None:
                if (mcp_servers is None or "tina-reach" in mcp_servers) and isinstance(mcp_tools, dict):
                    raw_list = mcp_tools.get("tina-reach")
                    if isinstance(raw_list, list):
                        granted_reach = [str(n) for n in raw_list if isinstance(n, str)]
            else:
                try:
                    raw_unit_tools = json.loads(os.environ.get("TINA_UNIT_TOOLS") or "[]")
                except (TypeError, ValueError):
                    raw_unit_tools = []
                if isinstance(raw_unit_tools, list):
                    granted_reach = [_REACH_UNIT_TO_TOOL[u] for u in raw_unit_tools if u in _REACH_UNIT_TO_TOOL]
            if self.lookup_mode == "web":
                granted_reach = [n for n in granted_reach if n in ("reach_web_search", "reach_web_read")]
            for name in dict.fromkeys(granted_reach):
                if name in REACH_TOOLS:
                    _ch, _act, desc = REACH_TOOLS[name]
                    self._reach_names.append(name)
                    self._schemas.append(ToolSchema(
                        name=name,
                        description=desc,
                        parameters={
                            "type": "object",
                            "properties": {"query": {"type": "string"}},
                            "required": ["query"],
                            "additionalProperties": False,
                        },
                    ))

        # 3. External & gated MCP servers (only on trusted trigger AND explicitly authorized)
        if not self.lookup_mode and self.trusted_trigger and mcp_servers:
            external_servers = {
                srv: spec for srv, spec in mcp_servers.items()
                if srv not in ("tina-workspace", "tina-reach")
                and (f"mcp__{srv}" in self._allowed_raw or srv in self._gated_servers)
            }
            if external_servers:
                self._mcp_pool = McpClientPool(
                    work=work,
                    mcp_servers=external_servers,
                    mcp_env=mcp_env,
                    mcp_tools=mcp_tools,
                    http_transport=http_transport,
                )
                self._secrets.extend(self._mcp_pool.secrets)
                self._schemas.extend(self._mcp_pool.schemas())

    @property
    def schemas(self) -> list[ToolSchema]:
        return list(self._schemas)

    @property
    def tool_names(self) -> list[str]:
        return [s.name for s in self._schemas]

    @property
    def has_reach(self) -> bool:
        return bool(self._reach_names)

    @property
    def all_secrets(self) -> tuple[str, ...]:
        return tuple(dict.fromkeys(self._secrets))

    def _record_sources(self, items: object) -> None:
        if not isinstance(items, list):
            return
        with self._state_lock:
            for item in items:
                if not isinstance(item, dict) or len(self.sources) >= 50:
                    continue
                src = safe_web_source(item)
                if src and src["url"] not in self._source_urls:
                    self._source_urls.add(src["url"])
                    self.sources.append(src)

    def _request_approval(
        self,
        server: str,
        raw_tool: str,
        description: str,
        arguments: dict[str, Any],
        *,
        title: str = "",
        message: str = "",
        pause_timer: Optional[Callable[[], None]] = None,
        resume_timer: Optional[Callable[[], None]] = None,
    ) -> Optional[bool]:
        if self._approval_handler is None:
            return False
        req = {
            "server": server[:64],
            "tool": raw_tool[:128],
            "title": redact_secrets(title or raw_tool or "MCP tool", self._secrets)[:160],
            "description": redact_secrets(description or f"Execute {raw_tool} on {server}", self._secrets)[:500],
            "message": redact_secrets(message or f"Allow {server} tool '{raw_tool}'?", self._secrets)[:500],
            "parameters": _approval_parameters(arguments, self._secrets),
        }
        if pause_timer:
            pause_timer()
        try:
            return self._approval_handler(req)
        finally:
            if resume_timer:
                resume_timer()

    def execute(
        self,
        name: str,
        arguments: dict[str, Any],
        *,
        parse_error: str = "",
        remaining_sec: float = 30.0,
        pause_timer: Optional[Callable[[], None]] = None,
        resume_timer: Optional[Callable[[], None]] = None,
    ) -> tuple[str, bool, str]:
        """Execute one tool call. Returns ``(result_json, ok, short_summary)``."""
        args = {k: v for k, v in (arguments or {}).items() if v is not None}
        raw_dry_flag = args.get("dry_run") if name == "sync_meeting_tasks" else False
        is_sync_dry_run = name == "sync_meeting_tasks" and (
            raw_dry_flag is True or (isinstance(raw_dry_flag, str) and raw_dry_flag.strip().lower() == "true")
        )
        with self._state_lock:
            self.ops.append({"label": "read" if is_sync_dry_run else _classify_op_label(name), "tool": name})
            is_cancelled = self.cancelled
        ok = False
        value: dict[str, Any]
        try:
            if is_cancelled:
                raise ValueError("Turn was cancelled.")
            if parse_error:
                raise ValueError(f"Malformed tool arguments for {name}: {parse_error}")
            if name in self._wiki_names:
                if name in WRITE_TOOLS_SET:
                    if not self.trusted_trigger or self.read_only:
                        raise ValueError("This turn is read-only.")
                    if self.writes_used >= MAX_WRITES_PER_TURN:
                        raise ValueError("Write limit per turn reached.")
                wiki_exec_args: dict[str, Any] = args
                expected_fp: Optional[tuple[int, int, int, int]] = None
                if (
                    name in DESTRUCTIVE_WIKI_TOOLS
                    and self.is_interactive
                    and (self._approval_handler is not None or self._require_destructive_approval)
                ):
                    if self._approval_handler is None:
                        raise ValueError(
                            f"Destructive action '{name}' requires user confirmation, "
                            "but no approval channel is available."
                        )
                    meta = preflight_destructive_wiki(
                        self.mounts,
                        name,
                        args,
                        self._write_intent_text,
                        external_taint=self.external_taint,
                    )
                    deny_key = (name, meta["workspace"], meta["path"], meta.get("destination", ""))
                    if deny_key in self._denied_destructive:
                        raise ValueError(
                            f"User already denied '{name}' on '{meta['path']}' in workspace '{meta['workspace']}' "
                            "this turn. Do not retry this action unless the user explicitly asks again in a new message."
                        )
                    expected_fp = destructive_wiki_fingerprint(self.mounts, meta)
                    if name == "delete_wiki":
                        ap_title = f"Delete {meta['path']}"
                        ap_desc = "Permanently delete this Markdown page from your Knowledge workspace."
                        ap_msg = f"Permanently delete '{meta['path']}' in workspace '{meta['workspace']}'?"
                    else:
                        ap_title = f"Move {meta['path']}"
                        ap_desc = "Move or rename this Markdown page inside your Knowledge workspace."
                        ap_msg = (
                            f"Move '{meta['path']}' -> '{meta['destination']}' "
                            f"in workspace '{meta['workspace']}'?"
                        )
                    decision = self._request_approval(
                        "tina-workspace",
                        name,
                        ap_desc,
                        meta,
                        title=ap_title,
                        message=ap_msg,
                        pause_timer=pause_timer,
                        resume_timer=resume_timer,
                    )
                    if decision is None:
                        self.cancelled = True
                        raise ValueError(f"Approval for '{name}' was cancelled or timed out.")
                    if decision is not True:
                        self._denied_destructive.add(deny_key)
                        raise ValueError(
                            f"User denied '{name}' on '{meta['path']}' in workspace '{meta['workspace']}'. "
                            "Do not retry this action unless the user explicitly asks again in a new message."
                        )
                    wiki_exec_args = meta
                value = execute_wiki_tool(
                    self.mounts,
                    name,
                    wiki_exec_args,
                    self._write_intent_text,
                    external_taint=self.external_taint,
                    expected_fingerprint=expected_fp,
                )
                if name in WRITE_TOOLS_SET:
                    self.writes_used += 1
                    if name == "create_wiki":
                        self.mutation_summaries.append(f"created `{value['created']}` ({value['workspace']})")
                    elif name == "update_wiki":
                        self.mutation_summaries.append(f"updated `{value['updated']}` ({value['workspace']})")
                    elif name == "patch_wiki":
                        self.mutation_summaries.append(f"patched `{value['patched']}` ({value['workspace']})")
                    elif name == "delete_wiki":
                        self.mutation_summaries.append(f"deleted `{value['deleted']}` ({value['workspace']})")
                    elif name == "move_wiki":
                        self.mutation_summaries.append(
                            f"moved `{value['moved_from']}` -> `{value['moved_to']}` ({value['workspace']})"
                        )
                    elif name == "create_task":
                        self.mutation_summaries.append(f"created task `{value['title']}` ({value['workspace']})")
                    elif name == "update_task":
                        self.mutation_summaries.append(
                            f"updated task `{value['title']}` -> {value['status']} ({value['workspace']})"
                        )
                ok = True
            elif name in self._meeting_names:
                raw_dry = args.get("dry_run") if isinstance(args, dict) else False
                is_dry_run = name == "sync_meeting_tasks" and (
                    raw_dry is True or (isinstance(raw_dry, str) and raw_dry.strip().lower() == "true")
                )
                is_meeting_write = name in MEETING_WRITE_TOOLS and not is_dry_run
                if not self.trusted_trigger or (name == "sync_meeting_tasks" and not self.mounts):
                    raise ValueError("This turn is read-only.")
                if is_meeting_write:
                    if self.read_only:
                        raise ValueError("This turn is read-only.")
                    if self.writes_used >= MAX_WRITES_PER_TURN:
                        raise ValueError("Write limit per turn reached.")
                with self._state_lock:
                    prior_taint = self.external_taint
                    if name in MEETING_TAINT_TOOLS or name in MEETING_WRITE_TOOLS:
                        # External attendee speech/recap may contain indirect prompt injection.
                        # Taint subsequent calls in this turn while checking writes against prior taint
                        # so untainted sync_meeting_tasks calls (e.g. scheduled routines) do not self-block.
                        self.external_taint = True
                    eff_meeting_taint = prior_taint if is_meeting_write else self.external_taint
                value = execute_meeting_tool(
                    self.mounts,
                    name,
                    args,
                    self._write_intent_text,
                    bridge_url=self._meeting_bridge_url,
                    token=self._meeting_token,
                    external_taint=eff_meeting_taint,
                    timeout=min(15.0, max(0.5, remaining_sec)),
                    http_transport=self._http_transport,
                )
                if is_meeting_write:
                    self.writes_used += 1
                    created_count = int(value.get("created_count") or 0)
                    if created_count > 0:
                        self.mutation_summaries.append(
                            f"synced {created_count} task(s) from meeting #{value.get('meeting_id')} ({value.get('workspace')})"
                        )
                ok = True
            elif name in self._routine_names:
                is_routine_write = name in ROUTINE_WRITE_TOOLS
                if not self.trusted_trigger:
                    raise ValueError("This turn is read-only.")
                if is_routine_write:
                    if os.environ.get("TINA_UNIT_TRIGGER", "message") != "message":
                        raise ValueError("Routine mutations are allowed only from interactive user turns.")
                    if self.read_only:
                        raise ValueError("This turn is read-only.")
                    if self.writes_used >= MAX_WRITES_PER_TURN:
                        raise ValueError("Write limit per turn reached.")
                if name == "delete_routine" and self._approval_handler is not None:
                    norm_args = validate_routine_tool_args(name, args)
                    if not user_requested_routine_delete(self._write_intent_text):
                        raise ValueError("Delete denied: deleting a routine requires an explicit user request.")
                    rid = str(norm_args["routine_id"]).strip()
                    decision = self._request_approval(
                        "tina-workspace",
                        name,
                        "Permanently delete this recurring routine and cancel its cron schedule.",
                        {"routine_id": rid},
                        title=f"Delete routine {rid}",
                        message=f"Permanently delete recurring routine '{rid}'?",
                        pause_timer=pause_timer,
                        resume_timer=resume_timer,
                    )
                    if decision is None:
                        self.cancelled = True
                        raise ValueError("Approval for 'delete_routine' was cancelled or timed out.")
                    if decision is not True:
                        raise ValueError(f"User denied 'delete_routine' for '{rid}'.")
                value = execute_routine_tool(
                    name,
                    args,
                    self._write_intent_text,
                    bridge_url=self._meeting_bridge_url,
                    token=self._meeting_token,
                    external_taint=self.external_taint,
                    timeout=min(15.0, max(0.5, remaining_sec)),
                    http_transport=self._http_transport,
                )
                if is_routine_write:
                    self.writes_used += 1
                    if name == "create_routine":
                        self.mutation_summaries.append(f"created routine `{value.get('name', value.get('id', ''))}`")
                    elif name == "update_routine":
                        self.mutation_summaries.append(f"updated routine `{value.get('name', value.get('id', ''))}`")
                    elif name == "delete_routine":
                        self.mutation_summaries.append(f"deleted routine `{value.get('name') or value.get('id', '')}`")
                ok = True
            elif name in self._utility_names:
                if name in UI_TRUSTED_TOOLS_SET and not self.trusted_trigger:
                    raise ValueError("UI shortcut and visual component tools are unavailable on untrusted triggers.")
                if name in HITL_TOOLS_SET:
                    if not self.is_interactive:
                        raise ValueError("Interactive clarification tools are available only on interactive user turns.")
                    if self.external_taint:
                        raise ValueError(
                            "ask_user is disabled after reading untrusted external content; "
                            "ask your clarifying question in plain text instead."
                        )
                value = execute_utility_tool(name, args)
                ok = True
            elif name in self._reach_names:
                channel, action, desc = REACH_TOOLS[name]
                if "tina-reach" in self._gated_servers:
                    decision = self._request_approval(
                        "tina-reach",
                        name,
                        desc,
                        args,
                        pause_timer=pause_timer,
                        resume_timer=resume_timer,
                    )
                    if decision is None:
                        self.cancelled = True
                        raise ValueError(f"Tool '{name}' on 'tina-reach' was cancelled or timed out.")
                    if decision is not True:
                        raise ValueError(f"User denied tool '{name}' on 'tina-reach'.")
                # Fail-closed: mark tainted BEFORE performing external network I/O.
                with self._state_lock:
                    self.external_taint = True
                query_text = str(args.get("query") or "")
                if any(s and len(s) >= 6 and s in query_text for s in self._secrets):
                    raise ValueError("Refused to send sensitive secret material to public retrieval.")
                try:
                    value = reach_query(channel, action, query_text, timeout=min(26.0, max(0.5, remaining_sec)))
                except LLMError as exc:
                    cause = getattr(exc, "__cause__", None)
                    status_code = getattr(exc, "status_code", None)
                    err_code = (
                        "TIMEOUT"
                        if isinstance(cause, TimeoutError) or type(cause).__name__ in ("TimeoutException", "ReadTimeout", "ConnectTimeout")
                        else {
                            429: "RATE_LIMITED",
                            408: "TIMEOUT",
                            504: "TIMEOUT",
                            404: "NOT_FOUND",
                            403: "PLATFORM_BLOCKED",
                        }.get(status_code, "UPSTREAM_BROKEN")
                    )
                    detail = redact_secrets(str(exc).strip(), self._secrets) or "Public retrieval is unavailable."
                    value = {"ok": False, "items": [], "error": {"code": err_code, "message": detail[:240]}}
                    ok = False
                else:
                    ok = bool(value.get("ok", True))
                    if ok:
                        self._record_sources(value.get("items"))
            elif self._mcp_pool is not None and name in self._mcp_pool.bindings:
                binding = self._mcp_pool.bindings[name]
                if binding.server in self._gated_servers:
                    decision = self._request_approval(
                        binding.server,
                        binding.raw_name,
                        binding.description,
                        args,
                        pause_timer=pause_timer,
                        resume_timer=resume_timer,
                    )
                    if decision is None:
                        with self._state_lock:
                            self.cancelled = True
                        raise ValueError(f"Tool '{binding.raw_name}' on '{binding.server}' was cancelled or timed out.")
                    if decision is not True:
                        raise ValueError(f"User denied tool '{binding.raw_name}' on '{binding.server}'.")
                # Fail-closed: any external MCP call taints the session before execution.
                with self._state_lock:
                    self.external_taint = True
                value = self._mcp_pool.call(name, args, timeout=min(30.0, max(0.5, remaining_sec)))
                ok = True
            else:
                raise ValueError(f"Tool not allowed: {name}")
        except (AttributeError, KeyError, OSError, RuntimeError, TimeoutError, TypeError, ValueError, LLMError) as exc:
            detail = redact_secrets(str(exc).strip(), self._secrets) or "Tool action unavailable or denied."
            value = {"error": detail[:240]}
            ok = False

        with self._state_lock:
            remaining_budget = max(0, MAX_TOOL_RESULT_TOTAL_CHARS - self.tool_result_chars)
            bounded, used_chars, exceeded = fit_tool_result(value, remaining_budget)
            if exceeded:
                ok = False
            self.tool_result_chars += used_chars
        serialized = redact_secrets(json.dumps(bounded, ensure_ascii=False), self._secrets)
        summary = self._summarize(name, bounded, ok)
        return serialized, ok, redact_secrets(summary, self._secrets)[:160]

    @staticmethod
    def _summarize(name: str, payload: dict[str, Any], ok: bool) -> str:
        if not ok:
            err = payload.get("error")
            if isinstance(err, dict) and err.get("code"):
                return f"{name} failed ({err['code']})"
            return str(err or f"{name} failed")
        if name == "list_wiki":
            return f"listed {len(payload.get('files') or [])} files in {payload.get('workspace', '')}"
        if name == "list_entities":
            return f"listed {len(payload.get('entities') or [])} entities"
        if name == "get_backlinks":
            return f"{len(payload.get('backlinks') or [])} backlinks"
        if name == "search_wiki":
            return f"{len(payload.get('matches') or [])} matches"
        if name == "read_wiki":
            return f"read {payload.get('path', '')}"
        if name == "create_wiki":
            return f"created {payload.get('created', '')}"
        if name == "update_wiki":
            return f"updated {payload.get('updated', '')}"
        if name == "patch_wiki":
            count = int(payload.get("replacements") or 0)
            unit = "edit" if count == 1 else "edits"
            return f"patched {payload.get('patched', '')} ({count} {unit})"
        if name == "move_wiki":
            return f"moved {payload.get('moved_from', '')} -> {payload.get('moved_to', '')}"
        if name == "delete_wiki":
            return f"deleted {payload.get('deleted', '')}"
        if name == "list_tasks":
            return f"listed {len(payload.get('tasks') or [])} tasks"
        if name == "create_task":
            return f"created task {payload.get('title', '')}"
        if name == "update_task":
            return f"updated task {payload.get('title', '')} ({payload.get('status', '')})"
        if name == "list_meetings":
            return f"listed {len(payload.get('meetings') or [])} meetings"
        if name == "list_upcoming_schedule":
            return f"listed {len(payload.get('events') or [])} upcoming schedule items"
        if name == "list_routines":
            return f"listed {len(payload.get('routines') or [])} routines"
        if name in ("create_routine", "update_routine", "delete_routine"):
            verb = {"create_routine": "created", "update_routine": "updated", "delete_routine": "deleted"}[name]
            label = payload.get("name") or payload.get("id") or "routine"
            return f"{verb} routine {label}"
        if name == "get_meeting_summary":
            return f"read summary for {payload.get('title') or ('meeting #' + str(payload.get('meeting_id', '')))}"
        if name == "search_transcript":
            return f"{len(payload.get('hits') or [])} transcript matches"
        if name == "get_transcript_window":
            return f"read {len(payload.get('segments') or [])} transcript segments"
        if name == "sync_meeting_tasks":
            if payload.get("dry_run"):
                cands = payload.get("candidates") if isinstance(payload.get("candidates"), list) else []
                return f"previewed {len(cands)} meeting task candidates"
            return f"synced {payload.get('created_count', 0)} tasks ({payload.get('skipped', 0)} skipped)"
        if name == "calculate":
            if payload.get("mode") == "arithmetic":
                return f"= {payload.get('result', '')}"
            if payload.get("mode") == "date_diff":
                return f"{payload.get('calendar_days', '')} days"
            return f"-> {payload.get('result_date', '')}"
        if name == "current_datetime":
            return f"{payload.get('date', '')} {payload.get('time', '')} ({payload.get('timezone', '')})"
        if name == "open_ui":
            return f"offered link: {payload.get('label', 'Open')}"
        if name == "render_kpi":
            return f"rendered KPI card ({len(payload.get('items') or [])} metrics)"
        if name == "render_table":
            return f"rendered table ({len(payload.get('rows') or [])} rows)"
        if name == "render_chart":
            ctype = str(payload.get("chart_type") or "chart").replace("_", " ")
            return f"rendered {ctype} chart"
        if name == "ask_user":
            opts = payload.get("options") if isinstance(payload.get("options"), list) else []
            return f"asked user ({len(opts)} options)"
        if isinstance(payload.get("items"), list):
            return f"{len(payload['items'])} items"
        return "OK"

    def close(self) -> None:
        if self._mcp_pool is not None:
            self._mcp_pool.close()
            self._mcp_pool = None
