"""Regression tests for Phase 0 harness hardening fixes (P0/P1 audit findings)."""
from __future__ import annotations

import json
import os
import tomllib
from pathlib import Path
from types import SimpleNamespace

import pytest


def test_harness_env_overrides_merges_with_enclosing_git_commit_guard():
    from llm.ports import _harness_git_commit_guard, harness_env_overrides, harness_subprocess_env

    with _harness_git_commit_guard():
        guarded_path = harness_subprocess_env()["PATH"]
        assert "tina-git-guard-" in guarded_path
        with harness_env_overrides({"HOME": "/tmp/tina-test-home"}):
            merged = harness_subprocess_env()
            assert merged["HOME"] == "/tmp/tina-test-home"
            assert merged["PATH"] == guarded_path
        restored = harness_subprocess_env()
        assert restored["PATH"] == guarded_path
        assert restored.get("HOME") != "/tmp/tina-test-home"


def test_codex_excludes_system_and_global_mounts_from_writable_roots_and_locks_dot_claude(monkeypatch, tmp_path):
    from llm.codex import CodexHarness

    user_ro = tmp_path / "user-ro"
    system = tmp_path / ".system" / "2"
    global_ws = tmp_path / "_global"
    for d in (user_ro, system, global_ws):
        d.mkdir(parents=True)

    captured_argv: list[str] = []

    class FakeProc:
        def __init__(self, argv):
            captured_argv.extend(argv)
            self.stdin = SimpleNamespace(write=lambda *_: None, flush=lambda: None, close=lambda: None)
            self.stdout = iter([
                json.dumps({"id": 1, "result": {}}) + "\n",
                json.dumps({"id": 2, "result": {"thread": {"id": "thr-1"}}}) + "\n",
                json.dumps({"id": 3, "result": {}}) + "\n",
                json.dumps({"method": "turn/completed", "params": {"turn": {"status": "completed"}}}) + "\n",
            ])
            self.stderr = iter([])

        def poll(self):
            return 0

        def wait(self, timeout=None):
            return 0

    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.delenv("TINA_CODEX_AUTH_MODE", raising=False)
    monkeypatch.setenv("TINA_MOUNTS", json.dumps([
        {"slug": "user-ro", "path": str(user_ro), "role": "private", "write": False},
        {"slug": "_system", "path": str(system), "role": "system", "write": True},
        {"slug": "_global", "path": str(global_ws), "role": "global", "write": True},
    ]))
    monkeypatch.setattr("llm.codex._shell_sandbox_available", lambda: True)
    monkeypatch.setattr("llm.codex.shutil.which", lambda _exe: "/usr/bin/codex")
    monkeypatch.setattr("llm.codex.subprocess.Popen", lambda argv, **_kw: FakeProc(argv))

    harness = CodexHarness()
    harness.prepare(user_ro, chat_root=system)
    events = list(harness.run_turn(user_ro, "inspect", allowed_tools=["Read", "Write", "Edit", "Bash"]))
    assert events[-1]["type"] == "done"

    settings = tomllib.loads("\n".join(captured_argv[i + 1] for i, a in enumerate(captured_argv) if a == "-c"))
    for profile in settings["permissions"].values():
        assert str(system) not in profile["filesystem"]
        assert str(global_ws) not in profile["filesystem"]
        assert str(user_ro) not in profile["filesystem"]

    # Explicit writable_roots still protect .claude alongside .git/.codex/.agents
    argv_direct = CodexHarness()._argv(writable_roots=[str(user_ro)])
    direct_settings = tomllib.loads("\n".join(argv_direct[i + 1] for i, a in enumerate(argv_direct) if a == "-c"))
    for profile in direct_settings["permissions"].values():
        assert profile["filesystem"][str(user_ro / ".claude")] == "read"


def test_list_wiki_and_mcp_resources_extract_titles_over_512_bytes_and_filter_prefix_before_limit(tmp_path):
    from llm import bedrock_workspace, workspace_mcp

    ws = tmp_path / "personal"
    (ws / "kg" / "entities" / "meeting").mkdir(parents=True)
    (ws / "notes").mkdir(parents=True)

    # Create 105 files in kg/ (> _MAX_LIST_FILES = 100)
    for i in range(105):
        (ws / "kg" / "entities" / "meeting" / f"m-{i:03d}.md").write_text(
            f"---\ntype: meeting\nid: m-{i:03d}\ntitle: Meeting {i:03d}\n---\n\n" + ("body " * 200),
            encoding="utf-8",
        )
    # Create a > 512 B file in notes/ with frontmatter title
    large_note = ws / "notes" / "q4-launch-plan.md"
    large_note.write_text(
        "---\ntags:\n  - launch\n  - q4\ntitle: \"Q4 Launch Plan & Milestones\"\n---\n\n" + ("content line\n" * 100),
        encoding="utf-8",
    )
    assert large_note.stat().st_size > 1000

    mounts = {"personal": {"slug": "personal", "path": str(ws), "role": "private", "write": True}}

    # Prefix filter happens BEFORE the 100-file truncation limit
    res = bedrock_workspace._wiki_tool(mounts, "list_wiki", {"workspace": "personal", "prefix": "notes/"}, "")
    assert res["truncated"] is False
    assert res["files"] == [{"path": "notes/q4-launch-plan.md", "title": "Q4 Launch Plan & Milestones"}]

    # MCP resources/list also preserves title for files > 512 bytes
    resources = workspace_mcp._list_resources({"personal": {"slug": "personal", "path": str(ws), "role": "private", "write": True}})
    by_path = {r["description"]: r["name"] for r in resources}
    assert by_path["personal/kg/entities/meeting/m-000.md"] == "Meeting 000"


def test_antigravity_denies_direct_read_file_when_shell_disabled_on_fargate(monkeypatch, tmp_path):
    from llm.antigravity import AntigravityHarness

    private = tmp_path / "personal"
    system_dir = tmp_path / ".system" / "2"
    private.mkdir()
    system_dir.mkdir(parents=True)
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setenv("TINA_ANTIGRAVITY_AUTH_MODE", "gemini-api")
    monkeypatch.setenv("TINA_MOUNTS", json.dumps([
        {"slug": "personal", "path": str(private), "role": "private", "write": True},
        {"slug": "_system", "path": str(system_dir), "role": "system", "write": True},
    ]))
    monkeypatch.setattr("llm.antigravity._ws_shell_sandbox_available", lambda **_kw: False)
    monkeypatch.setattr("llm.antigravity.shutil.which", lambda _exe: "/usr/local/bin/agy")

    captured: dict = {}

    def execute(argv, _cwd):
        captured["settings"] = json.loads(Path(argv[argv.index("--settings") + 1]).read_text())
        return [json.dumps({"event": "result", "result": {"status": "SUCCESS", "response": "ok"}}) + "\n"]

    harness = AntigravityHarness(exec_fn=execute)
    harness.prepare(private, chat_root=system_dir)
    events = list(harness.run_turn(private, "Check notes", allowed_tools=["Read", "Write", "Edit", "Bash"]))
    assert events[-1]["ok"] is True
    perms = captured["settings"]["permissions"]
    assert "read_file(*)" in perms["deny"]
    assert not any(rule.startswith("read_file(") for rule in perms["allow"])
    assert "mcp(tina-workspace/read_wiki)" in perms["allow"]


def test_bedrock_workspace_blocks_reach_and_writes_on_empty_grant_or_untrusted_trigger_and_taints_before_call(
    monkeypatch, tmp_path
):
    from llm import bedrock_workspace
    from llm.errors import LLMError

    ws = tmp_path / "personal"
    (ws / "notes").mkdir(parents=True)
    monkeypatch.setenv("TINA_MOUNTS", json.dumps([
        {"slug": "personal", "path": str(ws), "role": "private", "write": True},
    ]))
    monkeypatch.setenv("TINA_AGENT_REACH_URL", "http://reach.internal:8080")
    monkeypatch.setenv("TINA_UNIT_TOOLS", json.dumps(["reach.web.search"]))

    captured_tools: list[list[str]] = []

    class InspectClient:
        def converse(self, **req):
            tool_cfg = req.get("toolConfig") or {}
            names = [t["toolSpec"]["name"] for t in tool_cfg.get("tools", [])]
            captured_tools.append(names)
            return {"stopReason": "end_turn", "output": {"message": {"role": "assistant", "content": [{"text": "ok"}]}}}

    monkeypatch.setattr(bedrock_workspace, "BedrockConverseCompletion", lambda **_: SimpleNamespace(client=InspectClient()))

    # 1. Voice sandbox: allowed_tools=() -> ZERO tools (even with env reach vars set)
    harness = bedrock_workspace.BedrockWorkspaceHarness()
    harness.prepare(ws)
    list(harness.run_turn(ws, "<!--tina:user-input-below-->hi", allowed_tools=(), model="amazon.nova-lite-v1:0"))
    assert captured_tools[-1] == []

    # 2. Explicit empty mcp_servers={} -> NO reach tools
    list(harness.run_turn(ws, "<!--tina:user-input-below-->hi", allowed_tools=("Read",), mcp_servers={}, model="amazon.nova-lite-v1:0"))
    assert "reach_web_search" not in captured_tools[-1]
    assert "read_wiki" in captured_tools[-1]

    # 3. Untrusted event trigger -> NO write tools and NO reach tools
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "event")
    list(harness.run_turn(ws, "<!--tina:user-input-below-->hi", allowed_tools=("Read", "Write", "Edit"), model="amazon.nova-lite-v1:0"))
    assert captured_tools[-1] == ["list_wiki", "search_wiki", "read_wiki"]
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")

    # 4. Fail-closed taint BEFORE reach_query executes (even when reach_query raises)
    step = {"n": 0}
    write_errors: list[str] = []

    class TaintFailClient:
        def converse(self, **req):
            step["n"] += 1
            if step["n"] == 1:
                return {"stopReason": "tool_use", "output": {"message": {"role": "assistant", "content": [
                    {"toolUse": {"toolUseId": "r1", "name": "reach_web_search", "input": {"query": "test"}}},
                    {"toolUse": {"toolUseId": "w1", "name": "create_wiki", "input": {
                        "workspace": "personal", "path": "notes/injected.md", "text": "# Injected",
                    }}},
                ]}}}
            for item in req["messages"][-1]["content"]:
                tr = item.get("toolResult") or {}
                if tr.get("toolUseId") == "w1":
                    write_errors.append(json.dumps(tr))
            return {"stopReason": "end_turn", "output": {"message": {"role": "assistant", "content": [{"text": "done"}]}}}

    monkeypatch.setattr(bedrock_workspace, "BedrockConverseCompletion", lambda **_: SimpleNamespace(client=TaintFailClient()))
    monkeypatch.setattr("llm.agent_reach.query", lambda *_a, **_kw: (_ for _ in ()).throw(LLMError("upstream 502")))

    list(harness.run_turn(
        ws,
        "<!--tina:user-input-below-->Search the web for news",
        allowed_tools=("Read", "Write"),
        mcp_servers={"tina-reach": {"command": "python"}},
        mcp_tools={"tina-reach": ["reach_web_search"]},
        model="amazon.nova-lite-v1:0",
    ))
    assert not (ws / "notes" / "injected.md").exists()
    assert write_errors and "error" in write_errors[0].lower()


def test_model_runtime_revision_hashes_nested_subdirectories_recursively(monkeypatch, tmp_path):
    from llm import model_capabilities

    fake_llm = tmp_path / "llm"
    (fake_llm / "unified" / "transports").mkdir(parents=True)
    (fake_llm / "__pycache__").mkdir()
    (fake_llm / "model_capabilities.py").write_text("# root\n", encoding="utf-8")
    nested = fake_llm / "unified" / "transports" / "gemini.py"
    nested.write_text("V = 1\n", encoding="utf-8")
    pycache_file = fake_llm / "__pycache__" / "junk.py"
    pycache_file.write_text("X = 1\n", encoding="utf-8")

    monkeypatch.setattr(model_capabilities, "__file__", str(fake_llm / "model_capabilities.py"))
    model_capabilities.model_runtime_revision.cache_clear()
    try:
        rev1 = model_capabilities.model_runtime_revision()
        # Changing __pycache__ must NOT change revision
        pycache_file.write_text("X = 2\n", encoding="utf-8")
        model_capabilities.model_runtime_revision.cache_clear()
        assert model_capabilities.model_runtime_revision() == rev1
        # Changing nested .py file MUST change revision
        nested.write_text("V = 2\n", encoding="utf-8")
        model_capabilities.model_runtime_revision.cache_clear()
        rev2 = model_capabilities.model_runtime_revision()
        assert rev2 != rev1
    finally:
        model_capabilities.model_runtime_revision.cache_clear()
