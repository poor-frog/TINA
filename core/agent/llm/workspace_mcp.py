"""Scoped stdio MCP server exposing bounded TINA workspace Markdown tools.

Used when the host container cannot create Linux user namespaces (for example AWS ECS Fargate),
so Codex disables its shell sandbox and interacts with authorized workspace mounts exclusively
through this server's allowlisted, symlink-safe, mount-scoped Markdown operations.
"""
from __future__ import annotations

import argparse
import functools
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from typing import Iterable
from urllib.parse import quote, unquote

# Harnesses scrub PYTHONPATH; this installed bridge must also launch from a workspace cwd.
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from llm.http_client import redact_secrets as _redact_secrets, runtime_env_secrets as _runtime_env_secrets
from llm.meeting_tools import (
    MEETING_READ_TOOLS as _MEETING_READ_TOOLS,
    MEETING_TAINT_TOOLS as _MEETING_TAINT_TOOLS,
    MEETING_TOOLS_SET as _MEETING_TOOLS,
    MEETING_TOOL_SPECS as _MEETING_TOOL_SPECS,
    MEETING_WRITE_TOOLS as _MEETING_WRITE_TOOLS,
    execute_meeting_tool as _meeting_tool,
    meeting_tool_input_schema as _meeting_tool_schema,
    select_meeting_tools as _select_meeting_tools,
)
from llm.routine_tools import (
    ROUTINE_READ_TOOLS as _ROUTINE_READ_TOOLS,
    ROUTINE_TOOLS_SET as _ROUTINE_TOOLS,
    ROUTINE_TOOL_SPECS as _ROUTINE_TOOL_SPECS,
    ROUTINE_WRITE_TOOLS as _ROUTINE_WRITE_TOOLS,
    execute_routine_tool as _routine_tool,
    routine_tool_input_schema as _routine_tool_schema,
    select_routine_tools as _select_routine_tools,
    user_requested_routine_delete as _user_requested_routine_delete,
    user_requested_routine_write as _user_requested_routine_write,
)
from llm.utility_tools import (
    HITL_TOOLS,
    HITL_TOOLS_SET as _HITL_TOOLS,
    UI_NAVIGATION_TOOLS,
    UI_TRUSTED_TOOLS,
    UI_TRUSTED_TOOLS_SET as _UI_TOOLS,
    UTILITY_TOOLS,
    UTILITY_TOOLS_SET as _UTILITY_TOOLS,
    UTILITY_TOOL_SPECS as _UTILITY_TOOL_SPECS,
    VIZ_TOOLS_SET as _VIZ_TOOLS,
    execute_utility_tool as _utility_tool,
    utility_tool_input_schema as _utility_tool_schema,
)
from llm.workspace_tools import (
    MAX_TOOL_RESULT_TOTAL_CHARS as _MAX_TOOL_RESULT_TOTAL_CHARS,
    READ_TOOLS,
    WIKI_TOOLS as _WIKI_TOOLS,
    WRITE_TOOLS,
    WRITE_TOOLS_SET as _WRITE_TOOLS,
    execute_wiki_tool as _wiki_tool,
    extract_title as _extract_title,
    fit_tool_result as _fit_tool_result,
    iter_workspace_files as _iter_workspace_files,
    read_regular_file_head as _read_regular_file_head,
    split_prompt as _split_prompt,
    tool_input_schema as _wiki_tool_schema,
    user_requested_delete as _user_requested_delete,
    user_requested_write as _user_requested_write,
    validate_wiki_tool_args as _validate_wiki_tool_args,
    wiki_parent as _wiki_parent,
)

# Accommodates _MAX_BYTES (32 KB) Markdown payloads even if a JSON-RPC client ASCII-escapes
# non-ASCII text (such as Vietnamese) as \uXXXX (~6 bytes/char => ~192 KiB + JSON envelope).
_MAX_RPC_LINE_BYTES = 262144
_MAX_WRITES_PER_SESSION = 16
_MAX_RESOURCES = 100
_RESOURCE_PREFIX = "tina-workspace://"
SERVER_NAME = "tina-workspace"


@functools.lru_cache(maxsize=1)
def _probe_linux_userns() -> bool:
    """Check once in a short-lived child whether Linux unprivileged user+mount namespaces work."""
    probe = (
        "import ctypes, sys; "
        "libc = ctypes.CDLL(None, use_errno=True); "
        "sys.exit(0 if libc.unshare(0x10000000 | 0x00020000) == 0 else 1)"
    )
    try:
        result = subprocess.run(
            [sys.executable, "-c", probe],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=3,
            check=False,
        )
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def shell_sandbox_available(*, mocked_runner: bool = False) -> bool:
    """Return False when the container runtime blocks Linux user namespaces (e.g. AWS ECS Fargate)."""
    if (
        os.environ.get("TINA_WORKSPACE_SYNC_SIDECAR") == "1"
        or os.environ.get("ECS_CONTAINER_METADATA_URI_V4")
        or os.environ.get("ECS_CONTAINER_METADATA_URI")
    ):
        return False
    if sys.platform != "linux":
        return True
    if mocked_runner:
        return True
    return _probe_linux_userns()


def select_workspace_tools(
    allowed: Iterable[str],
    *,
    read_only: bool,
    include_meetings: bool = False,
    meetings_read_only: bool | None = None,
    routines_read_only: bool | None = None,
    include_ui: bool = False,
    include_hitl: bool | None = None,
) -> list[str]:
    """Select allowed workspace MCP tools matching TINA's turn policy."""
    granted = set(allowed)
    selected: list[str] = []
    is_interactive = os.environ.get("TINA_UNIT_TRIGGER", "message") == "message"
    allow_hitl = (include_ui and is_interactive) if include_hitl is None else bool(include_hitl and is_interactive)
    if {"Read", "Glob", "Grep", "Bash"}.intersection(granted):
        selected.extend(READ_TOOLS)
        selected.extend(UTILITY_TOOLS)
        if include_ui:
            selected.extend(UI_TRUSTED_TOOLS)
        if allow_hitl:
            selected.extend(HITL_TOOLS)
    if not read_only and {"Write", "Edit"}.intersection(granted):
        selected.extend(WRITE_TOOLS)
    if include_meetings:
        m_ro = read_only if meetings_read_only is None else meetings_read_only
        r_ro = read_only if routines_read_only is None else routines_read_only
        selected.extend(_select_meeting_tools(granted, read_only=m_ro))
        selected.extend(_select_routine_tools(granted, read_only=r_ro, interactive=is_interactive))
    return selected


def build_server_spec(
    mounts_file: Path,
    tools: list[str],
    *,
    read_only: bool,
    taint_file: Path | None = None,
    taint_allow_write: bool = False,
    taint_allow_delete: bool = False,
    taint_allow_routine_write: bool = False,
    taint_allow_routine_delete: bool = False,
    meeting_bridge_url: str | None = None,
    meeting_token_file: Path | None = None,
    unlink_meeting_token: bool = False,
) -> dict:
    """Return the stdio MCP server descriptor launching workspace_mcp.py for one turn."""
    args = [
        "-B",
        str(Path(__file__).resolve()),
        "--mounts-file", str(mounts_file),
        "--tools", *tools,
    ]
    if read_only:
        args.append("--readonly")
    if taint_file is not None:
        args.extend(["--taint-file", str(taint_file)])
    if taint_allow_write:
        args.append("--taint-allow-write")
    if taint_allow_delete:
        args.append("--taint-allow-delete")
    if taint_allow_routine_write:
        args.append("--taint-allow-routine-write")
    if taint_allow_routine_delete:
        args.append("--taint-allow-routine-delete")
    if meeting_bridge_url and meeting_token_file is not None:
        args.extend(["--meeting-bridge-url", meeting_bridge_url, "--meeting-token-file", str(meeting_token_file)])
        if unlink_meeting_token:
            args.append("--unlink-meeting-token-file")
    return {"command": sys.executable, "args": args}


def prompt_allows_tainted_write(prompt: str) -> bool:
    """Return True only when authenticated user text after CONTEXT_SENTINEL requests a Knowledge edit."""
    _, _, write_intent_text = _split_prompt(prompt)
    return _user_requested_write(write_intent_text)


def prompt_allows_tainted_delete(prompt: str) -> bool:
    """Return True only when authenticated user text after CONTEXT_SENTINEL explicitly requests deletion."""
    _, _, write_intent_text = _split_prompt(prompt)
    return _user_requested_delete(write_intent_text)


def prompt_allows_tainted_routine_write(prompt: str) -> bool:
    """Return True only when authenticated user text after CONTEXT_SENTINEL requests creating/updating a routine."""
    _, _, write_intent_text = _split_prompt(prompt)
    return _user_requested_routine_write(write_intent_text)


def prompt_allows_tainted_routine_delete(prompt: str) -> bool:
    """Return True only when authenticated user text after CONTEXT_SENTINEL explicitly requests deleting a routine."""
    _, _, write_intent_text = _split_prompt(prompt)
    return _user_requested_routine_delete(write_intent_text)


def session_taint_file(base_dir: Path, session_id: str) -> Path:
    """Stable per-session external-web taint marker path under ``base_dir/.claude/tina-taint/``."""
    digest = hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:24]
    return base_dir / ".claude" / "tina-taint" / f"{digest}.taint"


def persist_session_taint(taint_file: Path | None, base_dir: Path | None, session_id: str | None) -> None:
    """Promote a newly-touched turn taint file into the persistent session marker once sessionId is known."""
    if taint_file is None or base_dir is None or not session_id:
        return
    try:
        if not taint_file.exists():
            return
        dest = session_taint_file(base_dir, session_id)
        if dest.resolve() == taint_file.resolve():
            return
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        dest.touch(exist_ok=True)
    except OSError:
        pass


def attach_taint_guard(
    mcp_servers: dict[str, dict],
    ws_spec: dict,
    *,
    taint_file: Path,
    allow_tainted_write: bool,
    allow_tainted_delete: bool | None = None,
    allow_tainted_routine_write: bool = False,
    allow_tainted_routine_delete: bool = False,
) -> dict:
    """Couple tina-reach and tina-workspace via a taint marker (persisting across turns of a session)."""
    eff_allow_delete = False if allow_tainted_delete is None else bool(allow_tainted_delete)
    has_reach = "tina-reach" in mcp_servers
    has_meetings = "--meeting-bridge-url" in (ws_spec.get("args") or ())
    already_tainted = taint_file.exists()
    if not has_reach and not has_meetings and not already_tainted:
        return ws_spec
    if has_reach:
        reach = mcp_servers.get("tina-reach")
        if isinstance(reach, dict) and isinstance(reach.get("args"), list):
            if "--taint-file" not in reach["args"]:
                try:
                    taint_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                except OSError:
                    pass
                mcp_servers["tina-reach"] = {**reach, "args": [*reach["args"], "--taint-file", str(taint_file)]}
    if allow_tainted_write and eff_allow_delete and not has_meetings:
        return ws_spec
    ws_args = list(ws_spec.get("args") or [])
    if "--taint-file" not in ws_args:
        ws_args.extend(["--taint-file", str(taint_file)])
    if allow_tainted_write and "--taint-allow-write" not in ws_args:
        ws_args.append("--taint-allow-write")
    if eff_allow_delete and "--taint-allow-delete" not in ws_args:
        ws_args.append("--taint-allow-delete")
    if allow_tainted_routine_write and "--taint-allow-routine-write" not in ws_args:
        ws_args.append("--taint-allow-routine-write")
    if allow_tainted_routine_delete and "--taint-allow-routine-delete" not in ws_args:
        ws_args.append("--taint-allow-routine-delete")
    return {**ws_spec, "args": ws_args}


def workspace_mcp_instructions(
    mounts: dict[str, dict],
    tools: list[str],
    *,
    read_only: bool,
) -> str:
    """Concise guidance telling a CLI harness to use tina-workspace MCP instead of shell tools."""
    is_interactive = os.environ.get("TINA_UNIT_TRIGGER", "message") == "message"
    effective_tools = [
        t for t in tools if is_interactive or (t not in _UI_TOOLS and t not in _HITL_TOOLS)
    ]
    mount_summary = ", ".join(
        f"'{slug}' ({m.get('role')}, {'writable' if m.get('write') else 'read-only'})"
        for slug, m in mounts.items()
    )
    tool_list = ", ".join(effective_tools)
    mode_note = (
        "This turn is read-only; do not attempt to modify files."
        if read_only
        else (
            "For tasks, prefer create_task and update_task so frontmatter stays synced with the Tasks view. "
            "For general writes, prefer patch_wiki for targeted edits on existing pages, or use create_wiki, "
            "update_wiki (mode='append' or 'replace' after read_wiki), move_wiki, or delete_wiki on "
            "writable workspaces only. Files under kg/entities/<type>/<slug>.md (except index.md/log.md) "
            "must start with YAML frontmatter containing type, id, and title."
        )
    )
    has_meetings = bool(set(effective_tools) & _MEETING_TOOLS)
    meeting_note = (
        " Use list_meetings, get_meeting_summary, search_transcript, and get_transcript_window to inspect live/recent meetings and transcripts "
        "(always quote meeting times using local_date/local_time/local_end_time in the user's timezone, never raw UTC ISO strings)"
        + (
            " (and sync_meeting_tasks to materialize action items into kg/entities/task/; pass dry_run=true to preview candidates before saving)."
            if (not read_only and "sync_meeting_tasks" in effective_tools)
            else "."
        )
        if has_meetings
        else ""
    )
    workspace_lines = (
        f"Authorized workspaces: {mount_summary}.\n"
        "Pass an exact workspace slug above (or 'personal' for your private space, or '*' with search_wiki/list_entities/get_backlinks/list_tasks) "
        "and a relative Markdown path under kg/, wiki/, notes/, sources/, concepts/, docs/, README.md, "
        "or onboarding.md (read-only; CLAUDE.md and mail/*.md are also readable in '_global'). "
        if mount_summary
        else ""
    )
    ui_note = (
        " Use open_ui only when the user explicitly asks to open or jump to a meeting, workspace document, or view; "
        "it displays a click-to-open button and never navigates automatically. Never write raw HTML (<button>, <br>, onclick) or fake TINA.open_ui(...) in Markdown replies."
        if "open_ui" in effective_tools
        else ""
    )
    viz_present = sorted(_VIZ_TOOLS & set(effective_tools))
    viz_note = (
        f" Proactively use {', '.join(viz_present)} on quantitative reports, comparisons, breakdowns, or progress checks "
        "(render_table supports kind='badge'|'number'; render_chart supports bar, horizontal_bar, stacked_bar, line, donut, "
        "and progress_ring for 1-5 percentage 0..100+ rings with unit='%') grounded in real tool/workspace numbers — never invent figures."
        if viz_present
        else ""
    )
    hitl_note = (
        " Use ask_user only when blocked by a genuine 2-5 option ambiguity (workspace, format, scope); after calling it, stop and wait for the user's choice."
        if "ask_user" in effective_tools
        else ""
    )
    genui_present = sorted(
        {
            "list_tasks",
            "create_task",
            "update_task",
            "list_meetings",
            "list_upcoming_schedule",
            "list_routines",
            "create_routine",
            "update_routine",
            "delete_routine",
            "get_meeting_summary",
            "search_transcript",
            "get_transcript_window",
            "sync_meeting_tasks",
            "list_entities",
            "get_backlinks",
            "open_ui",
            "render_kpi",
            "render_table",
            "render_chart",
            "ask_user",
        }
        & set(effective_tools)
    )
    genui_note = (
        "\nInteractive UI cards: TINA renders clickable cards below your reply for "
        f"{', '.join(genui_present)}. After calling them, reply with a concise 1-2 sentence takeaway "
        "instead of repeating every item verbatim unless the user asks for a full Markdown list or table."
        if genui_present and is_interactive
        else ""
    )
    return (
        "## Workspace access (MCP)\n"
        "Shell execution is disabled in this container runtime. Do NOT call shell or apply_patch tools. "
        f"Use the connected `{SERVER_NAME}` MCP tools ({tool_list}) to inspect and work with "
        "workspace Markdown files, Knowledge Graph entities/backlinks, workspace tasks, live meetings, and deterministic date/math utilities.\n"
        + workspace_lines
        + "When calling current_datetime, calculate with 'today', list_tasks with overdue_only/due_before='today', or list_meetings with date filters, "
        "pass the user's IANA timezone from <schedule tz=\"...\"> or their message if present."
        + meeting_note + ui_note + viz_note + hitl_note + genui_note + "\n"
        + mode_note
    )


TOOLS: dict[str, dict] = {**_WIKI_TOOLS, **_UTILITY_TOOL_SPECS, **_MEETING_TOOL_SPECS, **_ROUTINE_TOOL_SPECS}
_ALL_WRITE_TOOLS = _WRITE_TOOLS | frozenset(_MEETING_WRITE_TOOLS) | frozenset(_ROUTINE_WRITE_TOOLS)


def load_mounts(raw_mounts: object, *, read_only: bool = False) -> dict[str, dict]:
    """Filter TINA mount descriptors to authorized Knowledge mounts (excluding _system)."""
    if not isinstance(raw_mounts, list):
        return {}
    result: dict[str, dict] = {}
    for entry in raw_mounts:
        if not isinstance(entry, dict):
            continue
        slug = str(entry.get("slug") or "").strip()
        path = entry.get("path")
        if not slug or slug == "_system" or not isinstance(path, str) or not Path(path).is_absolute():
            continue
        role = str(entry.get("role") or "").strip()
        if role not in ("private", "shared", "global"):
            continue
        writable = (not read_only) and role != "global" and entry.get("write") is True
        cleaned = dict(entry)
        cleaned["slug"] = slug
        cleaned["role"] = role
        cleaned["write"] = writable
        result[slug] = cleaned
    return result


def _tool_schema(name: str) -> dict:
    if name in _UTILITY_TOOLS or name in _UI_TOOLS:
        return _utility_tool_schema(name)
    if name in _MEETING_TOOLS:
        return _meeting_tool_schema(name)
    if name in _ROUTINE_TOOLS:
        return _routine_tool_schema(name)
    return _wiki_tool_schema(name)


def _list_resources(mounts: dict[str, dict]) -> list[dict]:
    resources: list[dict] = []
    for slug, mount in mounts.items():
        remaining = _MAX_RESOURCES - len(resources)
        if remaining <= 0:
            break
        for rel, _full_path in _iter_workspace_files(mount, limit=remaining):
            try:
                with _wiki_parent(mount["path"], rel) as (directory, file):
                    head = _read_regular_file_head(directory, file, max_bytes=2048)
                title = _extract_title(head, rel)
            except (OSError, ValueError):
                title = _extract_title("", rel)
            uri = f"{_RESOURCE_PREFIX}{quote(slug, safe='')}/{quote(rel, safe='/')}"
            resources.append({
                "uri": uri,
                "name": title,
                "description": f"{slug}/{rel}",
                "mimeType": "text/markdown",
            })
            if len(resources) >= _MAX_RESOURCES:
                break
    return resources


def _read_resource(mounts: dict[str, dict], uri: object) -> dict:
    if not isinstance(uri, str) or not uri.startswith(_RESOURCE_PREFIX):
        raise ValueError("Unknown workspace resource URI.")
    remainder = uri[len(_RESOURCE_PREFIX):]
    if "/" not in remainder:
        raise ValueError("Invalid workspace resource URI.")
    raw_slug, raw_rel = remainder.split("/", 1)
    slug = unquote(raw_slug)
    rel = unquote(raw_rel)
    try:
        data = _wiki_tool(mounts, "read_wiki", {"workspace": slug, "path": rel}, "")
    except OSError as exc:
        raise ValueError("Unable to read workspace resource.") from exc
    return {
        "contents": [{
            "uri": uri,
            "mimeType": "text/markdown",
            "text": data["text"],
        }]
    }


def handle(
    message: dict,
    mounts: dict[str, dict],
    allowed: tuple[str, ...] | list[str] | set[str] = READ_TOOLS,
    *,
    read_only: bool = False,
    state: dict | None = None,
    external_taint: bool = False,
    taint_allow_write: bool = False,
    taint_allow_delete: bool = False,
    taint_allow_routine_write: bool = False,
    taint_allow_routine_delete: bool = False,
    taint_path: Path | None = None,
    meeting_bridge_url: str = "",
    meeting_token: str = "",
) -> dict:
    """Handle one MCP JSON-RPC request against authorized workspace mounts."""
    allowed_set = {
        name for name in allowed
        if name in TOOLS and not (read_only and name in _ALL_WRITE_TOOLS)
    }
    secrets = tuple(dict.fromkeys((*_runtime_env_secrets(), *((meeting_token,) if meeting_token else ()))))

    def _touch_taint() -> None:
        if state is not None:
            state["tainted"] = True
        if taint_path is not None:
            try:
                taint_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                taint_path.touch(exist_ok=True)
            except OSError:
                pass

    def _tool_response(payload: dict, *, is_error: bool) -> dict:
        used_so_far = int(state.get("result_chars", 0)) if state is not None else 0
        remaining = max(0, _MAX_TOOL_RESULT_TOTAL_CHARS - used_so_far)
        bounded, used_chars, exceeded = _fit_tool_result(payload, remaining)
        if state is not None:
            state["result_chars"] = used_so_far + used_chars
        text = _redact_secrets(json.dumps(bounded, ensure_ascii=False), secrets)
        return {
            "content": [{"type": "text", "text": text}],
            "isError": bool(is_error or exceeded),
        }

    def _error_response(detail: str) -> dict:
        safe = _redact_secrets(detail, secrets)[:240]
        return {
            "content": [{"type": "text", "text": json.dumps({"error": safe}, ensure_ascii=False)}],
            "isError": True,
        }
    can_read = bool(allowed_set.intersection(READ_TOOLS))
    method = message.get("method")

    if method == "initialize":
        capabilities: dict[str, dict] = {"tools": {}}
        if can_read:
            capabilities["resources"] = {}
        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        return {
            "protocolVersion": params.get("protocolVersion", "2024-11-05"),
            "capabilities": capabilities,
            "serverInfo": {"name": "tina-workspace", "version": "0.1.0"},
        }
    if method == "ping":
        return {}
    if method == "prompts/list":
        return {"prompts": []}
    if method == "resources/templates/list":
        return {"resourceTemplates": []}
    if method == "resources/list":
        return {"resources": _list_resources(mounts) if can_read else []}
    if method == "resources/read":
        if not can_read:
            raise ValueError("Workspace read access is not granted.")
        params = message.get("params") or {}
        return _read_resource(mounts, params.get("uri"))
    is_interactive = os.environ.get("TINA_UNIT_TRIGGER", "message") == "message"
    if method == "tools/list":
        return {
            "tools": [
                {
                    "name": name,
                    "description": spec["description"],
                    "annotations": dict(spec["annotations"]),
                    "inputSchema": _tool_schema(name),
                }
                for name, spec in TOOLS.items()
                if name in allowed_set
                and (is_interactive or name not in _UI_TOOLS)
                and (is_interactive or name not in _HITL_TOOLS)
            ]
        }
    if method == "tools/call":
        params = message.get("params") or {}
        name = params.get("name")
        args = params.get("arguments")
        if args is None:
            args = {}
        if name not in allowed_set or not isinstance(args, dict):
            raise ValueError("Unknown workspace tool or invalid arguments.")
        cleaned_args = {k: v for k, v in args.items() if v is not None}
        if name in _UI_TOOLS and not is_interactive:
            return _error_response("UI shortcut and visual component tools are available only on interactive user turns.")
        if name in _HITL_TOOLS:
            if not is_interactive:
                return _error_response("Interactive clarification tools are available only on interactive user turns.")
            effective_taint = bool(external_taint or (state is not None and state.get("tainted")))
            if effective_taint:
                return _error_response(
                    "ask_user is disabled after reading untrusted external content; "
                    "ask your clarifying question in plain text instead."
                )
        if name in _UTILITY_TOOLS or name in _UI_TOOLS or name in _HITL_TOOLS:
            try:
                result = _utility_tool(name, cleaned_args)
            except (ValueError, KeyError, TypeError, OverflowError) as exc:
                detail = str(exc).strip() or "Utility tool error."
                return _error_response(detail)
            return _tool_response(result, is_error=False)
        if name in _MEETING_TOOLS:
            raw_dry = cleaned_args.get("dry_run") if isinstance(cleaned_args, dict) else False
            is_dry_run = name == "sync_meeting_tasks" and (
                raw_dry is True or (isinstance(raw_dry, str) and raw_dry.strip().lower() == "true")
            )
            is_meeting_write = name in _MEETING_WRITE_TOOLS and not is_dry_run
            if is_meeting_write and state is not None and state.get("writes", 0) >= _MAX_WRITES_PER_SESSION:
                return _error_response("Write limit per turn reached.")
            # Capture prior taint BEFORE touching taint so an untainted sync_meeting_tasks call
            # does not self-block while still tainting all subsequent calls in this session.
            effective_taint = bool(external_taint or (state is not None and state.get("tainted")))
            eff_taint = bool(effective_taint and not taint_allow_write)
            if name in _MEETING_TAINT_TOOLS or name in _MEETING_WRITE_TOOLS:
                _touch_taint()
            try:
                result = _meeting_tool(
                    mounts,
                    name,
                    cleaned_args,
                    "",
                    bridge_url=meeting_bridge_url,
                    token=meeting_token,
                    external_taint=eff_taint,
                )
            except (ValueError, KeyError, TypeError, OSError) as exc:
                detail = str(exc).strip() or "Meeting tool action denied."
                return _error_response(detail)
            if is_meeting_write and state is not None:
                state["writes"] = state.get("writes", 0) + 1
            return _tool_response(result, is_error=False)
        if name in _ROUTINE_TOOLS:
            is_routine_write = name in _ROUTINE_WRITE_TOOLS
            if is_routine_write and os.environ.get("TINA_UNIT_TRIGGER", "message") != "message":
                return _error_response("Routine mutations are allowed only from interactive user turns.")
            if is_routine_write and state is not None and state.get("writes", 0) >= _MAX_WRITES_PER_SESSION:
                return _error_response("Write limit per turn reached.")
            effective_taint = bool(external_taint or (state is not None and state.get("tainted")))
            if name == "delete_routine":
                eff_taint = bool(effective_taint and not taint_allow_routine_delete)
                intent_hint = "delete routine" if taint_allow_routine_delete else ""
            else:
                eff_taint = bool(effective_taint and not taint_allow_routine_write)
                intent_hint = "create routine" if taint_allow_routine_write else ""
            try:
                result = _routine_tool(
                    name,
                    cleaned_args,
                    intent_hint,
                    bridge_url=meeting_bridge_url,
                    token=meeting_token,
                    external_taint=eff_taint,
                )
            except (ValueError, KeyError, TypeError, OSError) as exc:
                detail = str(exc).strip() or "Routine tool action denied."
                return _error_response(detail)
            if is_routine_write and state is not None:
                state["writes"] = state.get("writes", 0) + 1
            return _tool_response(result, is_error=False)
        try:
            validated_args = _validate_wiki_tool_args(name, cleaned_args)
            if name in _WRITE_TOOLS and state is not None:
                if state.get("writes", 0) >= _MAX_WRITES_PER_SESSION:
                    return _error_response("Write limit per turn reached.")
            effective_taint = bool(external_taint or (state is not None and state.get("tainted")))
            eff_taint = bool(
                effective_taint
                and (not taint_allow_delete if name == "delete_wiki" else not taint_allow_write)
            )
            result = _wiki_tool(mounts, name, validated_args, "", external_taint=eff_taint)
        except (ValueError, KeyError, TypeError, OSError) as exc:
            detail = str(exc).strip() or "Workspace tool action denied."
            return _error_response(detail)
        if name in _WRITE_TOOLS and state is not None:
            state["writes"] = state.get("writes", 0) + 1
        return _tool_response(result, is_error=False)
    raise ValueError("Unsupported MCP method.")


def _load_raw_mounts(mounts_file: str | None) -> object:
    if mounts_file:
        try:
            return json.loads(Path(mounts_file).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
    try:
        return json.loads(os.environ.get("TINA_MOUNTS", "[]"))
    except ValueError:
        return []


def _read_token_file(path: str | None, *, unlink: bool = False) -> str:
    if not path:
        return ""
    p = Path(path)
    try:
        token = p.read_text(encoding="utf-8").strip()
    except OSError:
        return ""
    if unlink:
        try:
            p.unlink(missing_ok=True)
        except OSError:
            pass
    return token


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mounts-file", default=None)
    parser.add_argument("--tools", nargs="+", choices=sorted(TOOLS), required=True)
    parser.add_argument("--readonly", action="store_true")
    parser.add_argument("--taint-file", default=None)
    parser.add_argument("--taint-allow-write", action="store_true")
    parser.add_argument("--taint-allow-delete", action="store_true")
    parser.add_argument("--taint-allow-routine-write", action="store_true")
    parser.add_argument("--taint-allow-routine-delete", action="store_true")
    parser.add_argument("--meeting-bridge-url", default="")
    parser.add_argument("--meeting-token-file", default=None)
    parser.add_argument("--unlink-meeting-token-file", action="store_true")
    args = parser.parse_args()

    taint_path = Path(args.taint_file) if args.taint_file else None
    meeting_bridge_url = (args.meeting_bridge_url or "").strip()
    meeting_token = _read_token_file(args.meeting_token_file, unlink=args.unlink_meeting_token_file)
    rpc_secrets = tuple(dict.fromkeys((*_runtime_env_secrets(), *((meeting_token,) if meeting_token else ()))))
    mounts = load_mounts(_load_raw_mounts(args.mounts_file), read_only=args.readonly)
    state: dict[str, object] = {"writes": 0, "tainted": False, "result_chars": 0}
    while line := sys.stdin.buffer.readline(_MAX_RPC_LINE_BYTES + 1):
        if len(line) > _MAX_RPC_LINE_BYTES:
            return
        message: dict = {}
        try:
            parsed = json.loads(line)
            if not isinstance(parsed, dict):
                raise ValueError("Invalid message")
            message = parsed
            if "id" not in message:
                continue
            tainted = bool(state.get("tainted") or (taint_path is not None and taint_path.exists()))
            response = {
                "result": handle(
                    message,
                    mounts,
                    args.tools,
                    read_only=args.readonly,
                    state=state,
                    external_taint=tainted,
                    taint_allow_write=args.taint_allow_write,
                    taint_allow_delete=args.taint_allow_delete,
                    taint_allow_routine_write=args.taint_allow_routine_write,
                    taint_allow_routine_delete=args.taint_allow_routine_delete,
                    taint_path=taint_path,
                    meeting_bridge_url=meeting_bridge_url,
                    meeting_token=meeting_token,
                )
            }
        except (ValueError, TypeError, AttributeError, OSError) as exc:
            safe_msg = _redact_secrets(str(exc), rpc_secrets)[:200] or "Invalid workspace request"
            response = {"error": {"code": -32602, "message": safe_msg}}
        print(
            json.dumps({"jsonrpc": "2.0", "id": message.get("id"), **response}, ensure_ascii=False),
            flush=True,
        )


if __name__ == "__main__":
    main()
