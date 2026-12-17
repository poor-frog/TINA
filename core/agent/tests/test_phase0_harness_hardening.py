"""Regression tests for Phase 0 harness hardening fixes (P0/P1 audit findings)."""
from __future__ import annotations

import json
from pathlib import Path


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


def test_list_wiki_and_mcp_resources_extract_titles_over_512_bytes_and_filter_prefix_before_limit(tmp_path):
    from llm import workspace_mcp, workspace_tools

    ws = tmp_path / "personal"
    (ws / "kg" / "entities" / "meeting").mkdir(parents=True)
    (ws / "notes").mkdir(parents=True)

    # Create 105 files in kg/ (> MAX_LIST_FILES = 100)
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
    res = workspace_tools.execute_wiki_tool(mounts, "list_wiki", {"workspace": "personal", "prefix": "notes/"}, "")
    assert res["truncated"] is False
    assert res["files"] == [{"path": "notes/q4-launch-plan.md", "title": "Q4 Launch Plan & Milestones"}]

    # MCP resources/list also preserves title for files > 512 bytes
    resources = workspace_mcp._list_resources({"personal": {"slug": "personal", "path": str(ws), "role": "private", "write": True}})
    by_path = {r["description"]: r["name"] for r in resources}
    assert by_path["personal/kg/entities/meeting/m-000.md"] == "Meeting 000"


def test_unified_bedrock_blocks_reach_and_writes_on_empty_grant_or_untrusted_trigger_and_taints_before_call(
    monkeypatch, tmp_path
):
    from llm.errors import LLMError
    from llm.unified import UnifiedWorkspaceHarness

    ws = tmp_path / "personal"
    (ws / "notes").mkdir(parents=True)
    monkeypatch.setenv("TINA_UNIFIED_DIALECT", "bedrock")
    monkeypatch.setenv("TINA_AGENT_MODEL", "amazon.nova-lite-v1:0")
    monkeypatch.setenv("TINA_MOUNTS", json.dumps([
        {"slug": "personal", "path": str(ws), "role": "private", "write": True},
    ]))
    monkeypatch.setenv("TINA_AGENT_REACH_URL", "http://reach.internal:8080")
    monkeypatch.setenv("TINA_UNIT_TOOLS", json.dumps(["reach.web.search"]))

    captured_tools: list[list[str]] = []

    class InspectStreamClient:
        def converse_stream(self, **req):
            tool_cfg = req.get("toolConfig") or {}
            names = [t["toolSpec"]["name"] for t in tool_cfg.get("tools", [])]
            captured_tools.append(names)
            return {"stream": [
                {"contentBlockDelta": {"delta": {"text": "ok"}}},
                {"messageStop": {"stopReason": "end_turn"}},
            ]}

    harness = UnifiedWorkspaceHarness(bedrock_client_factory=lambda _t: InspectStreamClient())
    harness.prepare(ws)

    # 1. Voice sandbox: allowed_tools=() -> ZERO tools (even with env reach vars set)
    list(harness.run_turn(ws, "<!--tina:user-input-below-->hi", allowed_tools=(), model="amazon.nova-lite-v1:0"))
    assert captured_tools[-1] == []

    # 2. Explicit empty mcp_servers={} -> NO reach tools
    list(harness.run_turn(ws, "<!--tina:user-input-below-->hi", allowed_tools=("Read",), mcp_servers={}, model="amazon.nova-lite-v1:0"))
    assert "reach_web_search" not in captured_tools[-1]
    assert "read_wiki" in captured_tools[-1]

    # 3. Untrusted event trigger -> NO write tools and NO reach tools (only read + pure deterministic utilities)
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "event")
    list(harness.run_turn(ws, "<!--tina:user-input-below-->hi", allowed_tools=("Read", "Write", "Edit"), model="amazon.nova-lite-v1:0"))
    assert captured_tools[-1] == [
        "list_wiki",
        "search_wiki",
        "read_wiki",
        "list_entities",
        "get_backlinks",
        "list_tasks",
        "calculate",
        "current_datetime",
    ]
    assert "patch_wiki" not in captured_tools[-1]
    assert "create_task" not in captured_tools[-1]
    assert "update_task" not in captured_tools[-1]
    assert "reach_web_search" not in captured_tools[-1]
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")

    # 4. Fail-closed taint BEFORE reach_query executes (even when reach_query raises)
    step = {"n": 0}
    write_errors: list[str] = []

    class TaintFailStreamClient:
        def converse_stream(self, **req):
            step["n"] += 1
            if step["n"] == 1:
                return {"stream": [
                    {"contentBlockStart": {"contentBlockIndex": 0, "start": {"toolUse": {"toolUseId": "r1", "name": "reach_web_search"}}}},
                    {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"toolUse": {"input": '{"query":"test"}'}}}},
                    {"contentBlockStop": {"contentBlockIndex": 0}},
                    {"contentBlockStart": {"contentBlockIndex": 1, "start": {"toolUse": {"toolUseId": "w1", "name": "create_wiki"}}}},
                    {"contentBlockDelta": {"contentBlockIndex": 1, "delta": {"toolUse": {"input": json.dumps({
                        "workspace": "personal", "path": "notes/injected.md", "text": "# Injected",
                    })}}}},
                    {"contentBlockStop": {"contentBlockIndex": 1}},
                    {"messageStop": {"stopReason": "tool_use"}},
                ]}
            for item in req["messages"][-1]["content"]:
                tr = item.get("toolResult") or {}
                if tr.get("toolUseId") == "w1":
                    write_errors.append(json.dumps(tr))
            return {"stream": [
                {"contentBlockDelta": {"delta": {"text": "done"}}},
                {"messageStop": {"stopReason": "end_turn"}},
            ]}

    harness_taint = UnifiedWorkspaceHarness(bedrock_client_factory=lambda _t: TaintFailStreamClient())
    harness_taint.prepare(ws)
    monkeypatch.setattr("llm.agent_reach.query", lambda *_a, **_kw: (_ for _ in ()).throw(LLMError("upstream 502")))

    list(harness_taint.run_turn(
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
        assert model_capabilities.model_runtime_revision() != rev1
    finally:
        model_capabilities.model_runtime_revision.cache_clear()
