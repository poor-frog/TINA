"""claude_code.py — the Claude Code harness ADAPTER (vendor-named like runtime's docker_backend.py).

Everything this codebase knows about the ``claude`` CLI lives in THIS file: the headless argv, the
``--output-format stream-json`` parser, the ``~/.claude`` continuity/skills wiring, and the
Anthropic-credential preflight. The rest of the system sees only ``HarnessPort`` UnitEvents.

This is the proven ``claude -p --allowedTools --resume`` pattern (stream-json → SSE). The
subprocess is an INJECTED runner (``HarnessExec``), so the parser is offline-provable with a fake.

Credentials: ``ANTHROPIC_API_KEY`` / ``ANTHROPIC_AUTH_TOKEN`` / ``ANTHROPIC_BASE_URL`` (or the
``HOST_CLAUDE_CREDENTIALS`` subscription mount brokered by the runtime) — this adapter's concern
only; other runners declare their own.
"""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator, Optional

from llm.errors import LLMError, looks_like_auth_failure, preflight_provider_guard
from llm.http_client import (
    StreamingSecretRedactor,
    compact_and_redact_tool_args,
    redact_secrets,
    runtime_env_secrets,
)
from llm.meeting_tools import (
    MEETING_READ_TOOLS as _WORKSPACE_MEETING_READ_TOOLS,
    select_meeting_tools as _select_meeting_tools,
)
from llm.model_capabilities import normalized_effort
from llm.openui_prompt import (
    build_openui_system_prompt,
    build_openui_widget_system_prompt,
    has_untrusted_context_markers,
    is_research_or_council_prompt,
    sanitize_openui_followup_actions,
    should_enable_openui,
    strip_openui_prefix,
    strip_widget_prefix,
)
from llm.ports import HarnessExec, harness_subprocess_env, harness_turn_timeout_sec
from llm.workspace_tools import CONTEXT_SENTINEL, split_prompt
from llm.routine_tools import (
    ROUTINE_READ_TOOLS as _WORKSPACE_ROUTINE_READ_TOOLS,
    select_routine_tools as _select_routine_tools,
)
from llm.ui_payloads import project_tool_ui_data
from llm.workspace_mcp import (
    HITL_TOOLS as _WORKSPACE_HITL_TOOLS,
    SERVER_NAME as _WORKSPACE_MCP_SERVER,
    UI_TRUSTED_TOOLS as _WORKSPACE_UI_TOOLS,
    UTILITY_TOOLS as _WORKSPACE_UTILITY_TOOLS,
    attach_taint_guard as _attach_workspace_taint_guard,
    build_server_spec as _build_workspace_mcp_spec,
    load_mounts as _load_workspace_mounts,
    persist_session_taint as _persist_session_taint,
    prompt_allows_tainted_delete as _prompt_allows_tainted_delete,
    prompt_allows_tainted_routine_delete as _prompt_allows_tainted_routine_delete,
    prompt_allows_tainted_routine_write as _prompt_allows_tainted_routine_write,
    prompt_allows_tainted_write as _prompt_allows_tainted_write,
    select_workspace_tools as _select_workspace_mcp_tools,
    session_taint_file as _session_taint_file,
    shell_sandbox_available as _ws_shell_sandbox_available,
    workspace_mcp_instructions as _workspace_mcp_instructions,
)

_REAL_POPEN = subprocess.Popen
_DIRECT_WORKSPACE_TOOLS = frozenset({"Bash", "Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit"})
_FARGATE_DISALLOWED_WORKSPACE_TOOLS = ("Bash", "Read", "Write", "Edit", "Glob", "Grep", "NotebookEdit")


def _short(content: object, n: int = 80, *, secrets: Optional[tuple[str, ...]] = None) -> str:
    s = content if isinstance(content, str) else json.dumps(content, ensure_ascii=False, default=str)
    s = redact_secrets(s, runtime_env_secrets() if secrets is None else secrets)
    s = " ".join(s.split())
    return s[:n]


def parse_stream_json(
    lines: Iterable[str],
    *,
    structured_output: bool = False,
    extra_secrets: Iterable[str] = (),
) -> Iterator[dict]:
    """Normalize Claude Code `--output-format stream-json` JSONL into UnitEvent dicts.

    assistant text → message-delta · assistant thinking → thinking-delta · assistant tool_use →
    tool-call · user tool_result → tool-result · result → done. Malformed lines are skipped
    (fail-soft on the wire, P18 keeps the structured ones).

    All streamed prose, thinking, tool args/summaries, and final replies are scrubbed against
    runtime credential env vars; tool-call arguments are compacted to prevent SSE/Redis bloat.
    """
    secrets = runtime_env_secrets(extra_secrets)
    text_redactor = StreamingSecretRedactor(secrets)
    thinking_redactor = StreamingSecretRedactor(secrets)
    streamed_partial = False  # reset per assistant message so post-tool replies are never dropped
    streamed_thinking = False
    last_text_ended_nl = True
    emitted_text = False
    need_msg_sep = False
    emitted_thinking = False
    need_thinking_sep = False
    streamed_thinking_msg_ids: set[str] = set()
    emitted_assistant_thinking_sigs: set[tuple[str, str]] = set()
    active_stream_msg_id = ""
    last_step_in = 0
    last_step_out = 0
    last_step_cached = 0
    last_step_cache_write = 0
    last_model = ""
    tool_names_by_id: dict[tuple[str, str], str] = {}

    def _emit_text(chunk: str) -> Iterator[dict]:
        nonlocal emitted_text, last_text_ended_nl, need_msg_sep
        if not chunk:
            return
        if need_msg_sep and emitted_text:
            if not last_text_ended_nl and not chunk.startswith("\n"):
                chunk = "\n\n" + chunk
            need_msg_sep = False
        emitted_text = True
        last_text_ended_nl = chunk.endswith("\n")
        yield {"type": "message-delta", "text": chunk}

    def _emit_thinking(chunk: str) -> Iterator[dict]:
        nonlocal emitted_thinking, need_thinking_sep
        if not chunk:
            return
        if need_thinking_sep and emitted_thinking and not chunk.startswith("\n"):
            chunk = "\n\n" + chunk
        need_thinking_sep = False
        emitted_thinking = True
        yield {"type": "thinking-delta", "text": chunk}

    for raw in lines:
        raw = raw.strip()
        if not raw:
            continue
        try:
            obj = json.loads(raw)
        except json.JSONDecodeError:
            continue
        t = obj.get("type")
        if t == "stream_event":
            event = obj.get("event", {}) or {}
            ev_type = event.get("type")
            if ev_type == "message_start":
                streamed_partial = False
                streamed_thinking = False
                msg = event.get("message") if isinstance(event.get("message"), dict) else {}
                active_stream_msg_id = str(msg.get("id") or "")
                if isinstance(msg.get("model"), str) and msg["model"].strip():
                    last_model = msg["model"].strip()
                raw_u = msg.get("usage") if isinstance(msg.get("usage"), dict) else {}
                if raw_u:
                    last_step_in = int(raw_u.get("input_tokens") or 0)
                    last_step_cached = int(raw_u.get("cache_read_input_tokens") or 0)
                    last_step_cache_write = int(raw_u.get("cache_creation_input_tokens") or 0)
                    last_step_out = int(raw_u.get("output_tokens") or 0)
            elif ev_type == "message_delta":
                raw_u = event.get("usage") if isinstance(event.get("usage"), dict) else {}
                if raw_u.get("input_tokens") is not None:
                    last_step_in = int(raw_u["input_tokens"])
                if raw_u.get("cache_read_input_tokens") is not None:
                    last_step_cached = int(raw_u["cache_read_input_tokens"])
                if raw_u.get("cache_creation_input_tokens") is not None:
                    last_step_cache_write = int(raw_u["cache_creation_input_tokens"])
                if raw_u.get("output_tokens") is not None:
                    last_step_out = int(raw_u["output_tokens"])
            elif ev_type == "content_block_delta":
                delta = event.get("delta", {}) or {}
                if delta.get("type") == "text_delta" and delta.get("text"):
                    t_tail = thinking_redactor.flush()
                    if t_tail:
                        yield from _emit_thinking(t_tail)
                        need_thinking_sep = True
                    streamed_partial = True
                    ready = text_redactor.feed(delta["text"])
                    if ready:
                        yield from _emit_text(ready)
                elif not structured_output and delta.get("type") == "thinking_delta" and delta.get("thinking"):
                    streamed_thinking = True
                    if active_stream_msg_id:
                        streamed_thinking_msg_ids.add(active_stream_msg_id)
                    ready_t = thinking_redactor.feed(delta["thinking"])
                    if ready_t:
                        yield from _emit_thinking(ready_t)
            elif ev_type == "content_block_stop":
                t_tail = thinking_redactor.flush()
                if t_tail:
                    yield from _emit_thinking(t_tail)
                if streamed_thinking:
                    need_thinking_sep = True
                m_tail = text_redactor.flush()
                if m_tail:
                    yield from _emit_text(m_tail)
        elif t == "assistant":
            msg = obj.get("message", {}) if isinstance(obj.get("message"), dict) else {}
            msg_id = str(msg.get("id") or "")
            if isinstance(msg.get("model"), str) and msg["model"].strip():
                last_model = msg["model"].strip()
            raw_u = msg.get("usage") if isinstance(msg.get("usage"), dict) else {}
            if raw_u:
                u_in = int(raw_u.get("input_tokens") or 0)
                u_cr = int(raw_u.get("cache_read_input_tokens") or 0)
                u_cw = int(raw_u.get("cache_creation_input_tokens") or 0)
                u_out = int(raw_u.get("output_tokens") or 0)
                if u_in or u_cr or u_cw:
                    last_step_in = u_in
                    last_step_cached = u_cr
                    last_step_cache_write = u_cw
                if u_out:
                    last_step_out = u_out
            t_tail = thinking_redactor.flush()
            if t_tail:
                yield from _emit_thinking(t_tail)
            m_tail = text_redactor.flush()
            if m_tail:
                yield from _emit_text(m_tail)
            already_streamed_th = streamed_thinking or (bool(msg_id) and msg_id in streamed_thinking_msg_ids)
            for block in msg.get("content", []) or []:
                bt = block.get("type")
                if bt == "thinking" and block.get("thinking"):
                    if not structured_output and not already_streamed_th:
                        clean_th = redact_secrets(block["thinking"], secrets)
                        sig = (msg_id, clean_th)
                        if sig not in emitted_assistant_thinking_sigs:
                            emitted_assistant_thinking_sigs.add(sig)
                            yield from _emit_thinking(clean_th)
                            need_thinking_sep = True
                elif bt == "text" and block.get("text"):
                    if not streamed_partial:  # no partials for THIS message → emit the whole block
                        yield from _emit_text(redact_secrets(block["text"], secrets))
                elif bt == "tool_use":
                    tname = str(block.get("name") or "")
                    cid = str(block.get("id") or "")
                    if cid and tname:
                        parent_key = str(obj.get("parent_tool_use_id") or "")
                        tool_names_by_id[(parent_key, cid)] = tname
                        if len(tool_names_by_id) > 512:
                            tool_names_by_id.pop(next(iter(tool_names_by_id)))
                    yield {
                        "type": "tool-call",
                        "tool": tname,
                        "args": compact_and_redact_tool_args(block.get("input", {}), secrets),
                        "callId": cid,
                    }
            # End of this assistant message: reset partial state so the next assistant turn can emit.
            streamed_partial = False
            streamed_thinking = False
            if emitted_text:
                need_msg_sep = True
            if emitted_thinking:
                need_thinking_sep = True
        elif t == "user":
            streamed_partial = False
            streamed_thinking = False
            if emitted_text:
                need_msg_sep = True
            if emitted_thinking:
                need_thinking_sep = True
            for block in obj.get("message", {}).get("content", []) or []:
                if block.get("type") == "tool_result":
                    cid = str(block.get("tool_use_id") or "")
                    is_ok = not block.get("is_error", False)
                    parent_key = str(obj.get("parent_tool_use_id") or "")
                    tname = tool_names_by_id.pop((parent_key, cid), "")
                    ui_data = project_tool_ui_data(tname, block.get("content"), secrets) if (is_ok and tname) else None
                    ev_out: dict[str, Any] = {
                        "type": "tool-result",
                        "callId": cid,
                        "ok": is_ok,
                        "summary": _short(block.get("content"), 240, secrets=secrets),
                    }
                    if ui_data is not None:
                        ev_out["data"] = ui_data
                    yield ev_out
        elif t == "result":
            t_tail = thinking_redactor.flush()
            if t_tail:
                yield from _emit_thinking(t_tail)
            m_tail = text_redactor.flush()
            if m_tail:
                yield from _emit_text(m_tail)
            reply = obj.get("result", "")
            failed = obj.get('is_error') is True or obj.get('subtype') == 'error'
            if structured_output and str(obj.get('subtype', '')).startswith('error'):
                failed = True
            if structured_output and isinstance(obj.get('structured_output'), dict) and not failed:
                reply = json.dumps(obj['structured_output'], ensure_ascii=False)
            if obj.get("is_error") or obj.get("subtype") == "error":
                reply = _short(reply, max(400, len(str(reply))))
            elif isinstance(reply, str):
                reply = redact_secrets(reply, secrets)
            done = {
                "type": "done",
                "reply": reply,
                "sessionId": obj.get("session_id"),
                "ok": not failed,
            }
            if not failed:
                raw_usage = obj.get("usage")
                u_out_dict: dict[str, int] = {}
                if isinstance(raw_usage, dict):
                    u_in = int(raw_usage.get("input_tokens") or 0)
                    u_out = int(raw_usage.get("output_tokens") or 0)
                    u_cached = int(raw_usage.get("cache_read_input_tokens") or raw_usage.get("cached_tokens") or 0)
                    u_cw = int(raw_usage.get("cache_creation_input_tokens") or 0)
                    if u_in:
                        u_out_dict["input_tokens"] = u_in
                    if u_out:
                        u_out_dict["output_tokens"] = u_out
                    if u_cached:
                        u_out_dict["cached_tokens"] = u_cached
                    if u_cw:
                        u_out_dict["cache_write_tokens"] = u_cw
                # Use the LAST assistant step's prompt+output tokens for context window fill (not the
                # multi-step cumulative result.usage sum!). Fall back to result.usage on single-step turns.
                last_ctx = last_step_in + last_step_cached + last_step_cache_write + last_step_out
                if last_ctx > 0:
                    u_out_dict["context_tokens"] = last_ctx
                elif u_out_dict:
                    u_out_dict["context_tokens"] = (
                        u_out_dict.get("input_tokens", 0)
                        + u_out_dict.get("cached_tokens", 0)
                        + u_out_dict.get("cache_write_tokens", 0)
                        + u_out_dict.get("output_tokens", 0)
                    )
                if u_out_dict:
                    done["usage"] = u_out_dict
                resolved_model = last_model
                if not resolved_model:
                    model_usage = obj.get("modelUsage")
                    if isinstance(model_usage, dict) and model_usage:
                        # Prefer the model with the highest total token usage when multiple models ran.
                        best_model = max(
                            ((k, v) for k, v in model_usage.items() if isinstance(k, str) and k),
                            key=lambda kv: (
                                int(kv[1].get("inputTokens") or kv[1].get("input_tokens") or 0)
                                + int(kv[1].get("outputTokens") or kv[1].get("output_tokens") or 0)
                                if isinstance(kv[1], dict) else 0
                            ),
                            default=(None, None),
                        )[0]
                        if best_model:
                            resolved_model = best_model
                if resolved_model:
                    done["model"] = resolved_model
                    done["provider"] = "claude-code"
            if not done["ok"] and looks_like_auth_failure(reply):
                # The CLI's own auth text ("Not logged in · Please run /login") is an internal of
                # THIS adapter — /login doesn't exist for an API consumer. Rewrite to the
                # platform-actionable message; the raw text rides along in `detail` (additive).
                done["detail"] = _short(reply, 200)
                done["reply"] = (
                    "Model credentials are missing or expired for this deployment. "
                    "Set or refresh one of HOST_CLAUDE_CREDENTIALS, ANTHROPIC_API_KEY, "
                    "ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN or TINA_LLM_API_KEY, "
                    "or configure a model under Settings → Models."
                )
                if os.environ.get("ANTHROPIC_BASE_URL", "").rstrip("/") == "https://api.deepseek.com/anthropic":
                    done["reply"] = "DeepSeek could not authenticate. Check the DeepSeek API key in Settings → Models."
            yield done


def build_argv(
    prompt: str,
    *,
    allowed_tools: Iterable[str] = (),
    disallowed_tools: Iterable[str] = (),
    permission_mode: str = "acceptEdits",
    session: Optional[str] = None,
    model: Optional[str] = None,
    mcp_config: Optional[str] = None,
    effort: Optional[str] = None,
    output_schema: Optional[dict] = None,
    append_system_prompt: Optional[str] = None,
) -> list[str]:
    """The headless Claude Code argv — `claude -p <prompt> --output-format stream-json [...]`.

    `--permission-mode acceptEdits` auto-accepts Read/Edit/Write so the turn runs fully headless; the
    `--allowedTools` scope is the capability gate (the model writes entities, `run_harness_turn`
    does the git commit). When running without a Linux user-namespace sandbox (e.g. AWS ECS Fargate),
    callers pass `permission_mode="default"` and `disallowed_tools` so built-in `Bash`/`Edit`/`Write`
    are explicitly blocked and all workspace work routes through `--strict-mcp-config`.

    `effort` is retained as a compatibility argument and ignored. All providers use automatic
    thinking; old settings must never reintroduce a manual CLI effort pin.
    """
    argv = ["claude", "-p", prompt, "--output-format", "stream-json", "--verbose",
            "--include-partial-messages", "--permission-mode", permission_mode]
    tools = list(allowed_tools)
    if tools:
        argv += ["--allowedTools", ",".join(tools)]
    else:
        argv += ["--tools", ""]
    blocked = list(dict.fromkeys(t for t in disallowed_tools if isinstance(t, str) and t))
    if blocked:
        argv += ["--disallowedTools", ",".join(blocked)]
    if mcp_config:
        argv += ["--mcp-config", mcp_config, "--strict-mcp-config"]
    if session:
        argv += ["--resume", session]
    if model:
        argv += ["--model", model]
    if output_schema is not None:
        argv += ["--json-schema", json.dumps(output_schema, ensure_ascii=False)]
    if append_system_prompt:
        argv += ["--append-system-prompt", append_system_prompt]
    # The compatibility argument is deliberately ignored: thinking is always automatic.
    return argv


def _exec_subprocess(argv: list[str], cwd: str) -> Iterator[str]:
    # harness_subprocess_env: the model's Bash tool runs INSIDE this subprocess, so it must not inherit
    # the worker's data-plane secrets — ``REDIS_URL`` (which would let Bash reach the shared redis and
    # read/write another tenant's tc:meeting:* / unit:*:in streams, crossing the tenancy boundary the
    # mounts enforce on the filesystem) nor the minted per-dispatch bearer token. It also drops the
    # git repo-discovery redirects (a hook-exported GIT_DIR would re-point the workspace's git ops).
    # Feed the prompt on stdin so large authorized evidence packs do not exceed argv limits.
    command = [*argv[:2], *argv[3:]]
    proc = subprocess.Popen(command, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
                            env=harness_subprocess_env())
    assert proc.stdout is not None
    assert proc.stdin is not None
    input_errors = []
    def send_prompt():
        try:
            proc.stdin.write(argv[2])
        except BrokenPipeError:
            pass  # Preserve the CLI's structured startup/auth error on stdout.
        except Exception:
            input_errors.append(True)
        finally:
            try: proc.stdin.close()
            except BrokenPipeError: pass
            except Exception: input_errors.append(True)
    writer = threading.Thread(target=send_prompt, daemon=True)
    writer.start()
    timeout_sec = harness_turn_timeout_sec()
    timed_out = threading.Event()
    timer: Optional[threading.Timer] = None
    if timeout_sec > 0:
        def _expire() -> None:
            timed_out.set()
            try:
                if proc.poll() is None:
                    proc.kill()
            except OSError:
                pass

        timer = threading.Timer(timeout_sec, _expire)
        timer.daemon = True
        timer.start()
    finished = False
    try:
        yield from proc.stdout
        if timed_out.is_set():
            raise LLMError(f"Claude turn timed out after {int(round(timeout_sec))}s")
        finished = True
    finally:
        if timer is not None:
            timer.cancel()
        if not finished and proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
            except OSError:
                pass
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                pass
        writer.join(timeout=3)
        proc.stdout.close()
        if not timed_out.is_set() and (writer.is_alive() or input_errors):
            raise RuntimeError('Claude prompt input could not complete')


def _link_chat_into_workspace(work: Path) -> None:
    """Save + resume chats FROM THE WORKSPACE. claude-code stores a conversation's transcript at
    ``~/.claude/projects/<cwd-slug>/<session>.jsonl`` — inside the container, so it is wiped when the
    per-turn container is recreated (no memory). Symlink that dir into the workspace's ``.claude/projects``
    so the chat is written to the durable git folder and ``--resume`` reads it back across turns. We keep
    it under ``.claude`` (excluded from the governance ``git clean``) so a rejected turn never wipes the
    history; it persists on the workspace volume.

    SAFETY: only the disposable per-turn container HOME may be rewritten. Outside the container
    (a host test run, a developer shell) ``~/.claude/projects`` holds the developer's REAL session
    transcripts — this function must never delete data it didn't create. A pre-existing directory
    is therefore replaced only when EMPTY (``rmdir``, which cannot destroy content); a non-empty
    one is left alone and the link is skipped — the turn still works, without cross-turn resume."""
    ws_projects = work / ".claude" / "projects"
    home_claude = Path(os.environ.get("HOME", "/root")) / ".claude"
    link = home_claude / "projects"
    try:
        if link == ws_projects:
            # The S3 worker uses the private continuity root as HOME.
            if link.is_symlink() and os.readlink(link) == str(link):
                link.unlink()
            ws_projects.mkdir(parents=True, exist_ok=True)
            return
        ws_projects.mkdir(parents=True, exist_ok=True)
        home_claude.mkdir(parents=True, exist_ok=True)
        if link.is_symlink():
            if os.readlink(link) == str(ws_projects):
                return
            link.unlink()
        elif link.is_dir():
            if any(link.iterdir()):
                return  # real transcripts live here — never delete, skip the link
            link.rmdir()  # empty dir: safe to replace, nothing can be lost
        elif link.exists():
            return  # some other filesystem object — don't clobber
        link.symlink_to(ws_projects, target_is_directory=True)
    except OSError:
        pass  # best-effort; a fresh turn still works, just without cross-turn resume


def _link_skills_into_workspace(work: Path) -> None:
    """Expose the user's GOVERNED skills to the CLI. Skills live as VISIBLE, git-tracked files under the
    workspace's ``skills/<name>/SKILL.md`` (the ``skills/`` tree mirrors the ``agents/`` config home —
    not a dotfile, so it shows in the Files surface and is committed). claude-code auto-discovers skills
    from ``.claude/skills``, which is governance-excluded; so we point ``.claude/skills`` at the real
    ``skills/`` dir via a symlink. The real files stay durable + committed; the CLI finds them through
    the link. Idempotent: create ``skills/`` if absent, then (re)point a stale/wrong symlink — but never
    clobber a real ``.claude/skills`` directory."""
    try:
        skills = work / "skills"
        if not skills.is_dir():
            skills.mkdir(parents=True, exist_ok=True)
        link = work / ".claude" / "skills"
        if not link.parent.is_dir():
            link.parent.mkdir(parents=True, exist_ok=True)
        if link.is_symlink():
            if os.readlink(link) == str(skills):
                return
            link.unlink()
        elif link.exists():
            return  # a real dir already there — don't clobber
        link.symlink_to(skills, target_is_directory=True)
    except OSError:
        pass  # best-effort; read-only spaces still work cleanly without workspace skills


class ClaudeCodeHarness:
    """``HarnessPort`` adapter for the Claude Code CLI. ``exec_fn`` is injectable for tests."""

    name = "claude-code"

    def __init__(self, exec_fn: Optional[HarnessExec] = None) -> None:
        self._exec: HarnessExec = exec_fn or _exec_subprocess
        self._chat_root: Optional[Path] = None

    @staticmethod
    def _collect_inline_mcp_servers(
        mcp_servers: Optional[dict],
        allowed_set: set[str],
        gated_set: set[str],
        mcp_tools: Optional[dict[str, list[str]]],
    ) -> dict[str, dict]:
        selected: dict[str, dict] = {}
        for name, spec in sorted((mcp_servers or {}).items()):
            if (
                not isinstance(name, str)
                or name in gated_set
                or f"mcp__{name}" not in allowed_set
                or not isinstance(spec, dict)
                or not (mcp_tools or {}).get(name)
            ):
                continue
            if spec.get("env") or spec.get("env_vars") or spec.get("bearer_token_env_var") or spec.get("env_http_headers"):
                continue
            command = spec.get("command")
            url = spec.get("url")
            if isinstance(command, str) and command:
                entry: dict = {"command": command, "args": [str(a) for a in (spec.get("args") or [])]}
                if spec.get("cwd"):
                    entry["cwd"] = str(spec["cwd"])
                selected[name] = entry
            elif isinstance(url, str) and url.startswith(("http://", "https://")):
                selected[name] = {"url": url}
        return selected

    @staticmethod
    def _expand_mcp_allowed_tools(
        allowed_list: list[str],
        inline_servers: dict[str, dict],
        mcp_tools: Optional[dict[str, list[str]]],
    ) -> list[str]:
        """Scope inline MCP server grants to exact `mcp__<server>__<tool>` entries when tool lists are provided."""
        expanded: list[str] = []
        for entry in allowed_list:
            if entry.startswith("mcp__"):
                server = entry[5:]
                selected = (mcp_tools or {}).get(server)
                if server in inline_servers and isinstance(selected, list) and selected:
                    expanded.extend(
                        f"mcp__{server}__{tool}"
                        for tool in selected
                        if isinstance(tool, str) and tool
                    )
                    continue
            expanded.append(entry)
        return list(dict.fromkeys(expanded))

    def run_turn(self, work: Path, prompt: str, *, allowed_tools: Iterable[str] = (),
                 session: Optional[str] = None, model: Optional[str] = None,
                 mcp_config: Optional[str] = None, gated_mcp_servers: Iterable[str] = (),
                 mcp_servers: Optional[dict] = None, mcp_env: Optional[dict[str, str]] = None,
                 mcp_tools: Optional[dict[str, list[str]]] = None,
                 output_schema: Optional[dict] = None,
                 approval_handler: Optional[Callable[[dict], Optional[bool]]] = None) -> Iterator[dict]:
        mode = "bedrock" if os.environ.get("CLAUDE_CODE_USE_BEDROCK") == "1" else (
            "deepseek" if os.environ.get("ANTHROPIC_BASE_URL", "").rstrip("/") == "https://api.deepseek.com/anthropic"
            else "custom" if os.environ.get("ANTHROPIC_BASE_URL") else "subscription")
        effort = normalized_effort(mode, model or os.environ.get("TINA_AGENT_MODEL", ""), os.environ.get("TINA_AGENT_EFFORT"))
        allowed_list = list(allowed_tools)
        allowed_set = set(allowed_list)
        gated_set = set(gated_mcp_servers)
        mocked_runner = self._exec is not _exec_subprocess or subprocess.Popen is not _REAL_POPEN
        shell_disabled = bool(allowed_list) and not _ws_shell_sandbox_available(mocked_runner=mocked_runner)
        inline_servers = self._collect_inline_mcp_servers(mcp_servers, allowed_set, gated_set, mcp_tools)

        cc_interactive = os.environ.get("TINA_UNIT_TRIGGER", "message") == "message"
        cc_voice_sandbox = not allowed_list
        cc_turn_ctx, cc_user_text, cc_write_intent = split_prompt(prompt)
        cc_has_sentinel = bool(cc_write_intent)
        cc_openui_input = cc_write_intent if cc_has_sentinel else cc_user_text
        cc_openui_mode = (
            "off"
            if is_research_or_council_prompt(prompt, cc_openui_input)
            else should_enable_openui(
                cc_openui_input,
                interactive=cc_interactive,
                voice_sandbox=cc_voice_sandbox,
                output_schema=output_schema,
                allow_auto=cc_has_sentinel,
            )
        )
        cc_folded_taint = has_untrusted_context_markers(cc_turn_ctx)
        cc_session_taint_path = _session_taint_file(self._chat_root or work, session) if session else None
        cc_initial_taint = cc_folded_taint or bool(cc_session_taint_path and cc_session_taint_path.exists())
        cc_openui_sys: Optional[str] = (
            build_openui_widget_system_prompt(tainted=cc_initial_taint)
            if cc_openui_mode == "widget"
            else build_openui_system_prompt(
                allow_followup_actions=not cc_initial_taint,
                explicit=(cc_openui_mode == "explicit"),
                allow_mutations=not cc_initial_taint,
            )
            if cc_openui_mode != "off"
            else None
        )
        cc_prompt = prompt
        if cc_openui_mode == "explicit":
            if CONTEXT_SENTINEL in prompt:
                pre, sep, post = prompt.partition(CONTEXT_SENTINEL)
                cc_prompt = f"{pre}{sep}\n{strip_openui_prefix(post)}"
            else:
                cc_prompt = strip_openui_prefix(prompt)
        elif cc_openui_mode == "widget":
            if CONTEXT_SENTINEL in prompt:
                pre, sep, post = prompt.partition(CONTEXT_SENTINEL)
                cc_prompt = f"{pre}{sep}\n{strip_widget_prefix(post)}"
            else:
                cc_prompt = strip_widget_prefix(prompt)

        def _sanitize_done(ev: dict, active_taint_file: Optional[Path] = None) -> dict:
            if (
                output_schema is None
                and ev.get("type") == "done"
                and isinstance(ev.get("reply"), str)
                and (cc_initial_taint or bool(active_taint_file and active_taint_file.exists()))
            ):
                ev = {**ev, "reply": sanitize_openui_followup_actions(ev["reply"])}
            return ev

        if shell_disabled:
            trusted_trigger = os.environ.get("TINA_UNIT_TRIGGER", "message") in {"message", "scheduled"}
            try:
                raw_mounts = json.loads(os.environ.get("TINA_MOUNTS", "[]"))
            except (TypeError, ValueError):
                raw_mounts = []
            writable_mounts = any(
                isinstance(m, dict) and m.get("write") is True
                and m.get("role") not in ("global", "system") and m.get("slug") not in ("_global", "_system")
                for m in (raw_mounts if isinstance(raw_mounts, list) else [])
            )
            read_only = (
                not trusted_trigger
                or not {"Write", "Edit"}.intersection(allowed_set)
                or not writable_mounts
            )
            ws_mounts = _load_workspace_mounts(raw_mounts, read_only=read_only)
            meeting_bridge_url = (os.environ.get("TINA_MEETING_BRIDGE_URL") or "").strip() if trusted_trigger else ""
            meeting_token = (
                (os.environ.get("TINA_AGENT_IDENTITY_TOKEN") or (mcp_env.get("TINA_AGENT_IDENTITY_TOKEN") if isinstance(mcp_env, dict) else "") or "").strip()
                if trusted_trigger
                else ""
            )
            has_meetings = bool(meeting_bridge_url and meeting_token)
            has_writable_private = any(
                m.get("write") is True and m.get("role", "private") == "private"
                for m in ws_mounts.values()
            )
            is_interactive = os.environ.get("TINA_UNIT_TRIGGER", "message") == "message"
            ws_tools = _select_workspace_mcp_tools(
                allowed_set,
                read_only=read_only,
                include_meetings=has_meetings,
                meetings_read_only=read_only or not ws_mounts,
                routines_read_only=read_only or not has_writable_private,
                include_ui=trusted_trigger,
                include_hitl=is_interactive,
            )
            # Even when no workspace mounts are attached on Fargate, expose pure utility + read-only meeting/routine + UI nav tools.
            if not ws_mounts:
                non_mount_tools = (
                    set(_WORKSPACE_UTILITY_TOOLS)
                    | set(_WORKSPACE_MEETING_READ_TOOLS)
                    | set(_WORKSPACE_ROUTINE_READ_TOOLS)
                    | (set(_WORKSPACE_UI_TOOLS) if trusted_trigger else set())
                    | (set(_WORKSPACE_HITL_TOOLS) if is_interactive else set())
                )
                ws_tools = [t for t in ws_tools if t in non_mount_tools]
            effective_prompt = prompt
            effective_allowed = [tool for tool in allowed_list if tool != "Bash"]
            disallowed: tuple[str, ...] = ("Bash",)
            permission_mode = "default" if read_only else "acceptEdits"
            effective_mcp_tools = dict(mcp_tools) if mcp_tools else {}
            merged_servers: dict[str, dict] = {}
            if mcp_config and Path(mcp_config).is_file():
                try:
                    raw_cfg = json.loads(Path(mcp_config).read_text(encoding="utf-8"))
                    if isinstance(raw_cfg, dict) and isinstance(raw_cfg.get("mcpServers"), dict):
                        merged_servers.update(raw_cfg["mcpServers"])
                except (OSError, json.JSONDecodeError):
                    pass
            merged_servers.update(inline_servers)
            with tempfile.TemporaryDirectory(prefix="tina-mcp-") as directory:
                if ws_tools:
                    mounts_file = Path(directory) / "mounts.json"
                    mounts_file.write_text(
                        json.dumps(list(ws_mounts.values()), ensure_ascii=False),
                        encoding="utf-8",
                    )
                    try:
                        mounts_file.chmod(0o600)
                    except OSError:
                        pass
                    meeting_token_file: Optional[Path] = None
                    if has_meetings:
                        meeting_token_file = Path(directory) / "meeting.token"
                        meeting_token_file.write_text(meeting_token, encoding="utf-8")
                        try:
                            meeting_token_file.chmod(0o600)
                        except OSError:
                            pass
                    ws_spec = _build_workspace_mcp_spec(
                        mounts_file,
                        ws_tools,
                        read_only=read_only,
                        meeting_bridge_url=meeting_bridge_url if has_meetings else None,
                        meeting_token_file=meeting_token_file,
                    )
                    taint_base = self._chat_root or work
                    taint_file = _session_taint_file(taint_base, session) if session else (Path(directory) / "taint")
                    # Always attach taint guard when meetings or reach are present (even on read-only or mountless turns)
                    # so reading untrusted transcripts/web pages persists session taint across resumed turns!
                    if (ws_mounts and not read_only) or has_meetings or ("tina-reach" in merged_servers) or taint_file.exists():
                        ws_spec = _attach_workspace_taint_guard(
                            merged_servers,
                            ws_spec,
                            taint_file=taint_file,
                            allow_tainted_write=_prompt_allows_tainted_write(prompt),
                            allow_tainted_delete=_prompt_allows_tainted_delete(prompt),
                            allow_tainted_routine_write=_prompt_allows_tainted_routine_write(prompt),
                            allow_tainted_routine_delete=_prompt_allows_tainted_routine_delete(prompt),
                        )
                    merged_servers[_WORKSPACE_MCP_SERVER] = ws_spec
                    effective_mcp_tools[_WORKSPACE_MCP_SERVER] = ws_tools
                    effective_allowed = [
                        tool for tool in effective_allowed if tool not in _DIRECT_WORKSPACE_TOOLS
                    ]
                    ws_grant = f"mcp__{_WORKSPACE_MCP_SERVER}"
                    if ws_grant not in effective_allowed:
                        effective_allowed.append(ws_grant)
                    disallowed = _FARGATE_DISALLOWED_WORKSPACE_TOOLS
                    permission_mode = "default"
                    effective_prompt = (
                        _workspace_mcp_instructions(ws_mounts, ws_tools, read_only=read_only)
                        + "\n\n"
                        + cc_prompt
                    )
                else:
                    effective_prompt = cc_prompt
                    taint_base = None
                    taint_file = None
                effective_allowed = self._expand_mcp_allowed_tools(
                    effective_allowed, merged_servers, effective_mcp_tools,
                )
                temp_mcp_config: Optional[str] = mcp_config
                if merged_servers:
                    config = Path(directory) / "mcp.json"
                    config.write_text(json.dumps({"mcpServers": merged_servers}), encoding="utf-8")
                    temp_mcp_config = str(config)
                argv = build_argv(
                    effective_prompt, allowed_tools=effective_allowed, disallowed_tools=disallowed,
                    permission_mode=permission_mode, session=session, model=model,
                    effort=effort or None, mcp_config=temp_mcp_config, output_schema=output_schema,
                    append_system_prompt=cc_openui_sys,
                )
                returned_sid: Optional[str] = session
                fargate_extra_sec = [v for v in (mcp_env or {}).values() if isinstance(v, str) and v]
                if meeting_token:
                    fargate_extra_sec.append(meeting_token)
                try:
                    for ev in parse_stream_json(
                        self._exec(argv, str(work)),
                        structured_output=output_schema is not None,
                        extra_secrets=fargate_extra_sec,
                    ):
                        if ev.get("type") == "done" and ev.get("sessionId"):
                            returned_sid = str(ev["sessionId"])
                        yield _sanitize_done(ev, taint_file)
                finally:
                    _persist_session_taint(taint_file, taint_base, returned_sid)
            return

        # Local/Docker Claude Subscription path (`shell_disabled=False`): still expose Stage 2B live meeting tools
        # and Phase 2 click-only UI navigation (`open_ui`) via a scoped workspace_mcp server (token file unlinked
        # immediately after MCP startup read so Bash/Read cannot steal it).
        local_trusted = os.environ.get("TINA_UNIT_TRIGGER", "message") in {"message", "scheduled"}
        local_bridge_url = (os.environ.get("TINA_MEETING_BRIDGE_URL") or "").strip() if local_trusted else ""
        local_bridge_token = (
            (os.environ.get("TINA_AGENT_IDENTITY_TOKEN") or (mcp_env.get("TINA_AGENT_IDENTITY_TOKEN") if isinstance(mcp_env, dict) else "") or "").strip()
            if local_trusted
            else ""
        )
        has_local_workspace_env = bool(local_bridge_url and local_bridge_token) or bool((os.environ.get("TINA_MOUNTS") or "").strip())
        if allowed_list and local_trusted and has_local_workspace_env:
            try:
                raw_local_mounts = json.loads(os.environ.get("TINA_MOUNTS", "[]"))
            except (TypeError, ValueError):
                raw_local_mounts = []
            local_writable = any(
                isinstance(m, dict) and m.get("write") is True
                and m.get("role") not in ("global", "system") and m.get("slug") not in ("_global", "_system")
                for m in (raw_local_mounts if isinstance(raw_local_mounts, list) else [])
            )
            local_ro = not {"Write", "Edit"}.intersection(allowed_set) or not local_writable
            local_mounts = _load_workspace_mounts(raw_local_mounts, read_only=local_ro)
            local_has_private_write = any(
                m.get("write") is True and m.get("role", "private") == "private"
                for m in local_mounts.values()
            )
            local_meeting_tools = (
                _select_meeting_tools(allowed_set, read_only=local_ro or not local_mounts)
                if (local_bridge_url and local_bridge_token)
                else []
            )
            local_routine_tools = (
                _select_routine_tools(
                    allowed_set,
                    read_only=local_ro or not local_has_private_write,
                    interactive=os.environ.get("TINA_UNIT_TRIGGER", "message") == "message",
                )
                if (local_bridge_url and local_bridge_token)
                else []
            )
            local_interactive = os.environ.get("TINA_UNIT_TRIGGER", "message") == "message"
            local_ui_tools = (
                list(_WORKSPACE_UI_TOOLS) + (list(_WORKSPACE_HITL_TOOLS) if local_interactive else [])
                if bool({"Read", "Glob", "Grep", "Bash"} & allowed_set)
                else []
            )
            local_ws_tools = list(dict.fromkeys((*local_meeting_tools, *local_routine_tools, *local_ui_tools)))
            if local_ws_tools:
                local_servers: dict[str, dict] = {}
                if mcp_config and Path(mcp_config).is_file():
                    try:
                        raw_cfg = json.loads(Path(mcp_config).read_text(encoding="utf-8"))
                        if isinstance(raw_cfg, dict) and isinstance(raw_cfg.get("mcpServers"), dict):
                            local_servers.update(raw_cfg["mcpServers"])
                    except (OSError, json.JSONDecodeError):
                        pass
                local_servers.update(inline_servers)
                local_mcp_tools = dict(mcp_tools) if mcp_tools else {}
                with tempfile.TemporaryDirectory(prefix="tina-meeting-mcp-") as directory:
                    mounts_file = Path(directory) / "mounts.json"
                    mounts_file.write_text(
                        json.dumps(list(local_mounts.values()) if local_meeting_tools else [], ensure_ascii=False),
                        encoding="utf-8",
                    )
                    meeting_token_file: Optional[Path] = None
                    if local_meeting_tools and local_bridge_token:
                        meeting_token_file = Path(directory) / "meeting.token"
                        meeting_token_file.write_text(local_bridge_token, encoding="utf-8")
                    try:
                        mounts_file.chmod(0o600)
                        if meeting_token_file is not None:
                            meeting_token_file.chmod(0o600)
                    except OSError:
                        pass
                    taint_base = self._chat_root or work
                    taint_file = _session_taint_file(taint_base, session) if session else (Path(directory) / "taint")
                    ws_spec = _build_workspace_mcp_spec(
                        mounts_file,
                        local_ws_tools,
                        read_only=local_ro,
                        meeting_bridge_url=local_bridge_url if local_meeting_tools else None,
                        meeting_token_file=meeting_token_file,
                        unlink_meeting_token=bool(meeting_token_file),
                    )
                    ws_spec = _attach_workspace_taint_guard(
                        local_servers,
                        ws_spec,
                        taint_file=taint_file,
                        allow_tainted_write=_prompt_allows_tainted_write(prompt),
                        allow_tainted_delete=_prompt_allows_tainted_delete(prompt),
                        allow_tainted_routine_write=_prompt_allows_tainted_routine_write(prompt),
                        allow_tainted_routine_delete=_prompt_allows_tainted_routine_delete(prompt),
                    )
                    local_servers[_WORKSPACE_MCP_SERVER] = ws_spec
                    local_mcp_tools[_WORKSPACE_MCP_SERVER] = local_ws_tools
                    scoped_allowed = list(allowed_list)
                    ws_grant = f"mcp__{_WORKSPACE_MCP_SERVER}"
                    if ws_grant not in scoped_allowed:
                        scoped_allowed.append(ws_grant)
                    scoped_allowed = self._expand_mcp_allowed_tools(scoped_allowed, local_servers, local_mcp_tools)
                    config = Path(directory) / "mcp.json"
                    config.write_text(json.dumps({"mcpServers": local_servers}), encoding="utf-8")
                    argv = build_argv(
                        cc_prompt, allowed_tools=scoped_allowed, session=session, model=model,
                        effort=effort or None, mcp_config=str(config), output_schema=output_schema,
                        append_system_prompt=cc_openui_sys,
                    )
                    returned_sid = session
                    local_extra_sec = [v for v in (mcp_env or {}).values() if isinstance(v, str) and v]
                    if local_bridge_token:
                        local_extra_sec.append(local_bridge_token)
                    try:
                        for ev in parse_stream_json(
                            self._exec(argv, str(work)),
                            structured_output=output_schema is not None,
                            extra_secrets=local_extra_sec,
                        ):
                            if ev.get("type") == "done" and ev.get("sessionId"):
                                returned_sid = str(ev["sessionId"])
                            yield _sanitize_done(ev, taint_file)
                    finally:
                        _persist_session_taint(taint_file, taint_base, returned_sid)
                return

        if mcp_config is None and inline_servers:
            # Non-secret granted MCP servers (such as tina-reach) attach for the duration of the turn.
            scoped_allowed = self._expand_mcp_allowed_tools(allowed_list, inline_servers, mcp_tools)
            with tempfile.TemporaryDirectory(prefix="tina-reach-mcp-") as directory:
                config = Path(directory) / "mcp.json"
                config.write_text(json.dumps({"mcpServers": inline_servers}), encoding="utf-8")
                argv = build_argv(cc_prompt, allowed_tools=scoped_allowed, session=session, model=model,
                                  effort=effort or None, mcp_config=str(config), output_schema=output_schema,
                                  append_system_prompt=cc_openui_sys)
                for ev in parse_stream_json(self._exec(argv, str(work)), structured_output=output_schema is not None):
                    yield _sanitize_done(ev)
            return
        argv = build_argv(cc_prompt, allowed_tools=allowed_list, session=session, model=model,
                          effort=effort or None,
                          mcp_config=mcp_config, output_schema=output_schema,
                          append_system_prompt=cc_openui_sys)
        for ev in parse_stream_json(self._exec(argv, str(work)), structured_output=output_schema is not None):
            yield _sanitize_done(ev)

    def prepare(self, work: Path, chat_root: Optional[Path] = None) -> None:
        # chats are saved to / resumed from the PRIVATE continuity root (the _system mount when the
        # dispatch declares one — the flat model can make the cwd a SHARED workspace, and chats are
        # private), not ~/.claude; skills stay cwd-scoped (.claude/skills → <work>/skills)
        self._chat_root = chat_root or work
        _link_chat_into_workspace(self._chat_root)
        _link_skills_into_workspace(work)

    def transcript_bytes(self, work: Path, session_id: str) -> int:
        total = 0
        for path in (work / ".claude" / "projects").glob(f"*/{session_id}.jsonl"):
            try:
                total += path.stat().st_size
            except OSError:
                continue
        return total

    def preflight(self) -> Optional[str]:
        if os.environ.get("CLAUDE_CODE_USE_BEDROCK") == "1":
            if not os.environ.get("AWS_BEARER_TOKEN_BEDROCK"):
                return "Bedrock API key is missing. Add it in Settings → Models."
            if not os.environ.get("AWS_REGION") or not os.environ.get("TINA_AGENT_MODEL"):
                return "Choose a Bedrock region and an approved model in Settings → Models."
            return None
        if os.environ.get("ANTHROPIC_BASE_URL", "").rstrip("/") == "https://api.deepseek.com/anthropic":
            if not os.environ.get("ANTHROPIC_AUTH_TOKEN"):
                return "DeepSeek API key is missing. Add it in Settings → Models."
            if "TINA_AGENT_MODEL" in os.environ and not os.environ["TINA_AGENT_MODEL"].strip():
                return "No approved DeepSeek chat model is selected. Choose an allowed model in Settings → Models."
        return preflight_provider_guard()
