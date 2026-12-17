"""Unit, security, and integration tests for Stage 2A Workspace Task Tools:
list_tasks, create_task, and update_task.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest
import yaml

from llm import task_tools, workspace_mcp, workspace_tools
from llm.unified.tools import ToolRouter


def _seed_task_workspaces(tmp_path: Path) -> tuple[Path, Path, Path, dict[str, dict], list[dict]]:
    private = tmp_path / "personal"
    team = tmp_path / "team-alpha"
    global_dir = tmp_path / "_global"

    (private / "kg" / "entities" / "task").mkdir(parents=True)
    (private / "kg" / "entities" / "person").mkdir(parents=True)
    (team / "kg" / "entities" / "task").mkdir(parents=True)
    (global_dir / "docs").mkdir(parents=True)

    # index.md and log.md must always be ignored by list_tasks / update_task.
    (private / "kg" / "entities" / "task" / "index.md").write_text("# Tasks Index\n", encoding="utf-8")
    (private / "kg" / "entities" / "task" / "log.md").write_text("# Tasks Log\n", encoding="utf-8")

    # Overdue high-priority meeting task with Vietnamese assignee and unquoted ISO due date.
    (private / "kg" / "entities" / "task" / "meeting-60-bao-cao-q4-11223344.md").write_text(
        "---\n"
        'id: "task/meeting-60-bao-cao-q4-11223344"\n'
        "type: task\n"
        'title: "Hoàn thiện báo cáo Q4"\n'
        "status: open\n"
        "state: open\n"
        "priority: high\n"
        'assignee: "Đình Quang"\n'
        "due: 2026-12-10\n"
        "source: meeting\n"
        "meeting_id: 60\n"
        'meeting_title: "Weekly TINA Review"\n'
        "source_action_id: recap-act-seg1-0\n"
        "segment_id: seg-1\n"
        "start_ms: 42000\n"
        "owner: 2\n"
        "tags:\n"
        "  - finance\n"
        "  - q4\n"
        'created: "2026-12-01T08:00:00Z"\n'
        'updated: "2026-12-01T08:00:00Z"\n'
        "---\n"
        "Source: [Weekly TINA Review](/meetings/60?segment=seg-1).\n",
        encoding="utf-8",
    )

    # Doing task due today with legacy voice assignee_label.
    (private / "kg" / "entities" / "task" / "voice-review-api.md").write_text(
        "---\n"
        'id: "task/voice-review-api"\n'
        "type: task\n"
        'title: "Review API endpoints"\n'
        "status: in_progress\n"
        "state: in_progress\n"
        "priority: medium\n"
        'assignee_label: "Kiến Quốc"\n'
        'due: "2026-12-17"\n'
        "source: voice\n"
        'created: "2026-12-15T08:00:00Z"\n'
        'updated: "2026-12-16T08:00:00Z"\n'
        "---\n"
        "Check [Meeting](/meetings/61).\n",
        encoding="utf-8",
    )

    # Completed task in team workspace (even with past due date, must NOT be flagged overdue).
    (team / "kg" / "entities" / "task" / "ship-pack-1.md").write_text(
        "---\n"
        'id: "task/ship-pack-1"\n'
        "type: task\n"
        'title: "Ship Internal Tool Pack 1"\n'
        "status: completed\n"
        "state: completed\n"
        "priority: low\n"
        'assignee: "Thanh Quang"\n'
        'due: "2026-12-05"\n'
        'created: "2026-12-01T08:00:00Z"\n'
        'updated: "2026-12-16T08:00:00Z"\n'
        "---\n"
        "Shipped and verified.\n",
        encoding="utf-8",
    )

    # Blocked future task in team workspace.
    (team / "kg" / "entities" / "task" / "migrate-calendar.md").write_text(
        "---\n"
        'id: "task/migrate-calendar"\n'
        "type: task\n"
        'title: "Connect Google Calendar MCP"\n'
        "status: blocked\n"
        "state: blocked\n"
        "priority: high\n"
        'assignee: "Thái Việt Nam"\n'
        'due: "2026-12-25"\n'
        'created: "2026-12-10T08:00:00Z"\n'
        'updated: "2026-12-16T08:00:00Z"\n'
        "---\n",
        encoding="utf-8",
    )

    raw_mounts = [
        {"slug": "personal", "path": str(private), "role": "private", "write": True, "primary": True},
        {"slug": "team-alpha", "path": str(team), "role": "shared", "write": True},
        {"slug": "_global", "path": str(global_dir), "role": "global", "write": False},
    ]
    mounts = workspace_tools.load_mounts(raw_mounts, read_only=False)
    return private, team, global_dir, mounts, raw_mounts


# ---------------------------------------------------------------------------
# 1. list_tasks
# ---------------------------------------------------------------------------


def test_list_tasks_filters_sorting_vietnamese_diacritics_and_overdue(tmp_path: Path):
    _private, _team, _global_dir, mounts, _raw = _seed_task_workspaces(tmp_path)
    fixed_now = datetime(2026, 12, 17, 9, 0, 0, tzinfo=timezone.utc)  # 2026-12-17 +07:00

    # All tasks across '*', excludes index.md and log.md, sorted active-first by earliest due date.
    all_res = task_tools.execute_task_tool(mounts, "list_tasks", {}, "", now=fixed_now)
    assert all_res["total_matched"] == 4
    assert all_res["overdue_count"] == 1
    assert all_res["counts_by_status"] == {"blocked": 1, "doing": 1, "done": 1, "open": 1}
    assert all_res["truncated"] is False
    assert [t["title"] for t in all_res["tasks"]] == [
        "Hoàn thiện báo cáo Q4",     # due 2026-12-10 (overdue, open)
        "Review API endpoints",       # due 2026-12-17 (doing)
        "Connect Google Calendar MCP",  # due 2026-12-25 (blocked)
        "Ship Internal Tool Pack 1",  # done -> sorted last
    ]
    assert all_res["tasks"][0]["overdue"] is True
    assert all_res["tasks"][0]["meeting_id"] == 60
    assert all_res["tasks"][1]["meeting_id"] == 61  # extracted from body /meetings/61
    assert "overdue" not in all_res["tasks"][3]

    # Active filter excludes done tasks.
    active = task_tools.execute_task_tool(mounts, "list_tasks", {"status": "active"}, "", now=fixed_now)
    assert active["total_matched"] == 3
    assert all(not t["done"] for t in active["tasks"])

    # Overdue only.
    overdue = task_tools.execute_task_tool(mounts, "list_tasks", {"overdue_only": True}, "", now=fixed_now)
    assert overdue["total_matched"] == 1
    assert overdue["tasks"][0]["id"] == "task/meeting-60-bao-cao-q4-11223344"

    # due_before='today' includes overdue + today, excludes future.
    due_today = task_tools.execute_task_tool(
        mounts, "list_tasks", {"status": "active", "due_before": "today"}, "", now=fixed_now
    )
    assert {t["title"] for t in due_today["tasks"]} == {"Hoàn thiện báo cáo Q4", "Review API endpoints"}

    # Vietnamese diacritic-insensitive assignee & query filters.
    by_assignee = task_tools.execute_task_tool(mounts, "list_tasks", {"assignee": "dinh quang"}, "", now=fixed_now)
    assert by_assignee["total_matched"] == 1
    assert by_assignee["tasks"][0]["assignee"] == "Đình Quang"

    by_voice_assignee = task_tools.execute_task_tool(mounts, "list_tasks", {"assignee": "Kien Quoc"}, "", now=fixed_now)
    assert by_voice_assignee["total_matched"] == 1
    assert by_voice_assignee["tasks"][0]["status"] == "doing"

    by_meeting = task_tools.execute_task_tool(mounts, "list_tasks", {"meeting_id": 60}, "", now=fixed_now)
    assert by_meeting["total_matched"] == 1
    assert by_meeting["tasks"][0]["meeting_title"] == "Weekly TINA Review"

    by_query = task_tools.execute_task_tool(mounts, "list_tasks", {"query": "bao cao finance"}, "", now=fixed_now)
    assert by_query["total_matched"] == 1

    # Limit & truncated flag + weak-LLM coercion through execute_wiki_tool.
    limited = workspace_tools.execute_wiki_tool(
        mounts, "list_tasks", {"limit": "2", "overdue_only": "false", "timezone": "null"}, ""
    )
    assert len(limited["tasks"]) == 2
    assert limited["truncated"] is True


# ---------------------------------------------------------------------------
# 2. create_task
# ---------------------------------------------------------------------------


def test_create_task_writes_valid_tasks_view_frontmatter_and_roundtrips(tmp_path: Path):
    private, _team, _global_dir, mounts, _raw = _seed_task_workspaces(tmp_path)

    created = workspace_tools.execute_wiki_tool(
        mounts,
        "create_task",
        {
            "workspace": "personal",
            "title": "Chuẩn bị demo: Q4 / 2026",
            "assignee": "Đình Quang",
            "due": "2026-12-22",
            "priority": "high",
            "status": "in_progress",
            "meeting_id": "75",
            "meeting_title": "Sprint Review",
            "tags": "demo, q4, #release",
            "notes": "Chuẩn bị slide và kiểm tra live bot.",
        },
        "",
    )
    rel = created["created"]
    assert rel.startswith("kg/entities/task/meeting-75-chuan-bi-demo-q4-2026-")
    assert rel.endswith(".md")
    assert created["status"] == "doing"

    raw_text = (private / rel).read_text(encoding="utf-8")
    assert 'due: "2026-12-22"' in raw_text  # YAML 1.1 date scalar properly quoted!
    assert "status: doing" in raw_text and "state: doing" in raw_text
    assert "type: task" in raw_text
    assert "meeting_id: 75" in raw_text
    assert "Chuẩn bị slide và kiểm tra live bot." in raw_text

    # Confirm yaml.safe_load + entity validator + list_tasks all parse cleanly.
    workspace_tools.validate_entity_frontmatter(rel, raw_text)
    fm = yaml.safe_load(raw_text.split("---\n", 2)[1])
    assert fm["title"] == "Chuẩn bị demo: Q4 / 2026"
    assert fm["due"] == "2026-12-22"  # stays str, not datetime.date!
    assert fm["tags"] == ["demo", "q4", "release"]
    assert fm["source"] == "meeting"

    listed = workspace_tools.execute_wiki_tool(mounts, "list_tasks", {"workspace": "personal", "meeting_id": 75}, "")
    assert listed["total_matched"] == 1
    assert listed["tasks"][0]["title"] == "Chuẩn bị demo: Q4 / 2026"

    # Invalid ISO due date rejected loudly.
    with pytest.raises(ValueError, match="Invalid ISO due date"):
        workspace_tools.execute_wiki_tool(
            mounts, "create_task", {"workspace": "personal", "title": "Bad due", "due": "2026-02-30"}, ""
        )


# ---------------------------------------------------------------------------
# 3. update_task
# ---------------------------------------------------------------------------


def test_update_task_preserves_metadata_clears_fields_handles_crlf_and_short_paths(tmp_path: Path):
    private, _team, _global_dir, mounts, _raw = _seed_task_workspaces(tmp_path)

    # 1. Update status, priority, notes (append default) using short slug path; preserves meeting metadata & owner!
    upd = workspace_tools.execute_wiki_tool(
        mounts,
        "update_task",
        {
            "workspace": "personal",
            "path": "meeting-60-bao-cao-q4-11223344.md",
            "status": "done",
            "notes": "Đã gửi bản cuối cho team.",
        },
        "",
    )
    assert upd["updated"] == "kg/entities/task/meeting-60-bao-cao-q4-11223344.md"
    assert upd["status"] == "done"
    assert upd["changed_fields"] == ["status", "notes"]

    raw_after = (private / upd["updated"]).read_text(encoding="utf-8")
    fm = yaml.safe_load(raw_after.split("---\n", 2)[1])
    assert fm["status"] == "done" and fm["state"] == "done"
    assert fm["meeting_id"] == 60
    assert fm["source_action_id"] == "recap-act-seg1-0"
    assert fm["segment_id"] == "seg-1"
    assert fm["start_ms"] == 42000
    assert fm["owner"] == 2
    assert fm["tags"] == ["finance", "q4"]
    assert "Source: [Weekly TINA Review](/meetings/60?segment=seg-1)." in raw_after
    assert "Đã gửi bản cuối cho team." in raw_after

    # 2. Updating assignee clears legacy voice assignee_label; empty string clears due/priority; replace notes works.
    upd_voice = workspace_tools.execute_wiki_tool(
        mounts,
        "update_task",
        {
            "workspace": "personal",
            "path": "task/voice-review-api",
            "assignee": "Thanh Quang",
            "due": "",
            "priority": "",
            "notes": "Replaced note body.",
            "notes_mode": "replace",
        },
        "",
    )
    voice_text = (private / upd_voice["updated"]).read_text(encoding="utf-8")
    voice_fm = yaml.safe_load(voice_text.split("---\n", 2)[1])
    assert voice_fm["assignee"] == "Thanh Quang"
    assert "assignee_label" not in voice_fm
    assert "due" not in voice_fm
    assert "priority" not in voice_fm
    assert "Replaced note body." in voice_text and "/meetings/61" not in voice_text

    # 3. Pure CRLF file preserves CRLF line endings.
    crlf_task = private / "kg" / "entities" / "task" / "win-task.md"
    crlf_task.write_bytes(
        b'---\r\nid: "task/win-task"\r\ntype: task\r\ntitle: "Win Task"\r\nstatus: open\r\nstate: open\r\n---\r\nBody.\r\n'
    )
    workspace_tools.execute_wiki_tool(
        mounts, "update_task", {"workspace": "personal", "path": "win-task", "status": "doing"}, ""
    )
    assert b"\r\nstatus: doing\r\nstate: doing\r\n" in crlf_task.read_bytes()

    # 4. Reject no-op update, index.md, non-task path, and missing task.
    with pytest.raises(ValueError, match="at least one field"):
        workspace_tools.execute_wiki_tool(mounts, "update_task", {"workspace": "personal", "path": "win-task"}, "")
    for bad_path in ("index.md", "kg/entities/task/index.md", "kg/entities/person/jane.md", "../secret.md"):
        with pytest.raises(ValueError):
            workspace_tools.execute_wiki_tool(
                mounts, "update_task", {"workspace": "personal", "path": bad_path, "status": "done"}, ""
            )
    with pytest.raises(ValueError, match="not found"):
        workspace_tools.execute_wiki_tool(
            mounts, "update_task", {"workspace": "personal", "path": "nonexistent.md", "status": "done"}, ""
        )


# ---------------------------------------------------------------------------
# 4. Security, Taint Guard, ToolRouter, Schemas & workspace_mcp Parity
# ---------------------------------------------------------------------------


def test_task_tools_security_taint_guard_fit_budget_and_router_mcp_parity(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    private, _team, _global_dir, mounts, raw_mounts = _seed_task_workspaces(tmp_path)

    # Read-only mount (_global) & symlink escape rejected.
    with pytest.raises(ValueError, match="read-only"):
        workspace_tools.execute_wiki_tool(mounts, "create_task", {"workspace": "_global", "title": "Nope"}, "")

    outside = tmp_path / "outside-task.md"
    outside.write_text("---\nid: task/x\ntype: task\ntitle: X\n---\n", encoding="utf-8")
    (private / "kg" / "entities" / "task" / "escape.md").symlink_to(outside)
    with pytest.raises((ValueError, OSError)):
        workspace_tools.execute_wiki_tool(
            mounts, "update_task", {"workspace": "personal", "path": "escape.md", "status": "done"}, ""
        )

    # Taint guard: blocks unrequested task write after web taint, allows explicit Vietnamese/English task request!
    with pytest.raises(ValueError, match="Write denied"):
        workspace_tools.execute_wiki_tool(
            mounts,
            "create_task",
            {"workspace": "personal", "title": "Injected task"},
            "Tóm tắt bài báo này giúp tôi",
            external_taint=True,
        )
    ok_vi = workspace_tools.execute_wiki_tool(
        mounts,
        "create_task",
        {"workspace": "personal", "title": "Theo dõi bản vá mới"},
        "Tìm hiểu rồi tạo công việc theo dõi bản vá giúp tôi",
        external_taint=True,
    )
    assert ok_vi["created"].startswith("kg/entities/task/")

    ok_en = workspace_tools.execute_wiki_tool(
        mounts,
        "create_task",
        {"workspace": "personal", "title": "Follow up on RFC"},
        "Read the RFC and create a task to follow up",
        external_taint=True,
    )
    assert ok_en["created"].startswith("kg/entities/task/")

    # fit_tool_result trims tasks list cleanly.
    big_tasks = {
        "workspace": "*",
        "tasks": [{"path": f"kg/entities/task/t-{i}.md", "title": f"Task {i} " + "x" * 60} for i in range(50)],
        "truncated": False,
    }
    trimmed, size, exceeded = workspace_tools.fit_tool_result(big_tasks, 1200)
    assert not exceeded and size <= 1200 and trimmed["truncated"] is True and len(trimmed["tasks"]) < 50

    # ToolRouter exposes all 3 task tools, tracks write quota & mutation_summaries, sanitizes for Gemini.
    from llm.unified.transports.gemini import _gemini_tool_declaration

    monkeypatch.setenv("TINA_MOUNTS", json.dumps(raw_mounts))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    router = ToolRouter(work=private, allowed_tools=("Read", "Write", "Edit"), write_intent_text="")
    assert {"list_tasks", "create_task", "update_task"} <= set(router.tool_names)

    decls = {s.name: _gemini_tool_declaration(s) for s in router.schemas}
    for name in ("list_tasks", "create_task", "update_task"):
        assert name in decls
        assert "additionalProperties" not in decls[name]["parameters"]

    lt_json, lt_ok, lt_sum = router.execute("list_tasks", {"status": "active"})
    assert lt_ok is True and "tasks" in lt_sum and json.loads(lt_json)["total_matched"] >= 3
    assert router.external_taint is False and router.writes_used == 0

    ct_json, ct_ok, ct_sum = router.execute("create_task", {"workspace": "personal", "title": "Router task"})
    assert ct_ok is True and "created task Router task" in ct_sum
    assert router.writes_used == 1
    assert any("created task `Router task`" in m for m in router.mutation_summaries)
    created_path = json.loads(ct_json)["created"]

    ut_json, ut_ok, ut_sum = router.execute(
        "update_task", {"workspace": "personal", "path": created_path, "status": "done"}
    )
    assert ut_ok is True and "done" in ut_sum and json.loads(ut_json)["status"] == "done"
    assert router.writes_used == 2
    assert router.ops[-1] == {"label": "edit", "tool": "update_task"}

    # workspace_mcp stdio round-trip for Claude Subscription Fargate parity.
    mounts_file = tmp_path / "mounts.json"
    mounts_file.write_text(json.dumps(raw_mounts), encoding="utf-8")
    selected = workspace_mcp.select_workspace_tools(("Read", "Write", "Edit"), read_only=False)
    assert {"list_tasks", "create_task", "update_task"} <= set(selected)

    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
            "name": "list_tasks", "arguments": {"status": "active", "limit": 5},
        }},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {
            "name": "create_task", "arguments": {"workspace": "personal", "title": "MCP Created Task", "priority": "high"},
        }},
    ]
    run = subprocess.run(
        [
            sys.executable,
            str(Path(workspace_mcp.__file__).resolve()),
            "--mounts-file", str(mounts_file),
            "--tools", *selected,
        ],
        cwd=private,
        env={"PATH": os.defpath},
        input="".join(json.dumps(m) + "\n" for m in messages),
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert run.returncode == 0, run.stderr
    by_id = {row["id"]: row["result"] for row in (json.loads(line) for line in run.stdout.splitlines())}
    assert by_id[1]["isError"] is False
    assert by_id[2]["isError"] is False
    assert json.loads(by_id[2]["content"][0]["text"])["title"] == "MCP Created Task"


# ---------------------------------------------------------------------------
# 5. Stage 2A Review Hardening Regression Tests (2 P0 + 7 P1 + 8 P2)
# ---------------------------------------------------------------------------


def test_p0_1_update_task_fails_closed_on_malformed_yaml_and_strips_bom(tmp_path: Path):
    private, _team, _global_dir, mounts, _raw = _seed_task_workspaces(tmp_path)
    task_dir = private / "kg" / "entities" / "task"

    # Malformed YAML (unquoted colon in title) must fail closed without wiping metadata!
    broken = task_dir / "broken-yaml.md"
    original_broken = (
        "---\n"
        "id: task/broken-yaml\n"
        "type: task\n"
        "title: Fix: API timeout\n"
        "assignee: Alice\n"
        "meeting_id: 60\n"
        "---\n"
        "Keep this body.\n"
    )
    broken.write_text(original_broken, encoding="utf-8")
    with pytest.raises(ValueError, match="invalid YAML frontmatter"):
        workspace_tools.execute_wiki_tool(
            mounts, "update_task", {"workspace": "personal", "path": "broken-yaml.md", "status": "done"}, ""
        )
    assert broken.read_text(encoding="utf-8") == original_broken

    # Unclosed frontmatter also fails closed.
    unclosed = task_dir / "unclosed.md"
    original_unclosed = "---\nid: task/unclosed\ntype: task\ntitle: Unclosed\nBody without closing fence.\n"
    unclosed.write_text(original_unclosed, encoding="utf-8")
    with pytest.raises(ValueError, match="unclosed YAML frontmatter"):
        workspace_tools.execute_wiki_tool(
            mounts, "update_task", {"workspace": "personal", "path": "unclosed.md", "status": "done"}, ""
        )
    assert unclosed.read_text(encoding="utf-8") == original_unclosed

    # UTF-8 BOM must NOT cause duplicate frontmatter blocks.
    bom_file = task_dir / "bom-task.md"
    bom_file.write_bytes(
        "\ufeff---\nid: task/bom-task\ntype: task\ntitle: BOM Task\nstatus: open\nstate: open\n---\nNote.\n".encode(
            "utf-8"
        )
    )
    res = workspace_tools.execute_wiki_tool(
        mounts, "update_task", {"workspace": "personal", "path": "bom-task.md", "status": "done"}, ""
    )
    assert res["status"] == "done"
    rewritten = bom_file.read_text(encoding="utf-8")
    assert not rewritten.startswith("\ufeff")
    assert rewritten.count("\n---\n") == 1
    assert rewritten.startswith("---\n")
    assert "Note." in rewritten


def test_p0_2_taint_guard_blocks_task_web_research_and_allows_task_lifecycle_verbs(tmp_path: Path):
    private, _team, _global_dir, mounts, _raw = _seed_task_workspaces(tmp_path)

    # Read-only web research queries must NEVER authorize writes or deletes.
    for readonly in (
        "Check docs on remove taskbar from second monitor",
        "Look up AWS ECS delete task definition API",
        "Search web for remove task from Windows scheduler",
        "Search web for update taskbar settings in Windows 11",
        "Read the news: UN will create taskforce for AI safety",
        "Search web for Python asyncio create task best practices",
        "Can Jira update task status via webhook?",
        "Tìm hiểu về xu hướng AI tạo công việc mới năm 2026",
        "Do not mark the task as done",
        "Đừng đánh dấu công việc này xong",
        "Check the complete task list",
    ):
        assert not workspace_tools.user_requested_write(readonly), readonly
        assert not workspace_tools.user_requested_delete(readonly), readonly

    # Explicit EN/VI task lifecycle requests after web lookup allow write, NOT delete_wiki.
    for valid_task_req in (
        "Check PR #42 on GitHub and mark the task as done",
        "Check PR #42 on GitHub and close the task",
        "Look up the docs and assign the task to Bob",
        "Can you update the task status to done?",
        "Read the RFC and mark the RFC task as done",
        "Check GitHub owners and assign the review task to Alice",
        "Kiểm tra PR rồi đánh dấu công việc đã xong",
        "Đọc xong rồi đánh dấu công việc này hoàn thành giúp tôi",
        "Kiểm tra PR rồi hoàn thành nhiệm vụ này",
        "Kiểm tra lịch nghỉ lễ rồi đổi hạn công việc sang thứ Hai",
    ):
        assert workspace_tools.user_requested_write(valid_task_req), valid_task_req
        assert not workspace_tools.user_requested_delete(valid_task_req), valid_task_req

    # Verify update_task under external_taint honors the guard end-to-end.
    with pytest.raises(ValueError, match="Write denied"):
        workspace_tools.execute_wiki_tool(
            mounts,
            "update_task",
            {"workspace": "personal", "path": "voice-review-api.md", "status": "done"},
            "Search web for Python asyncio create task best practices",
            external_taint=True,
        )
    ok = workspace_tools.execute_wiki_tool(
        mounts,
        "update_task",
        {"workspace": "personal", "path": "voice-review-api.md", "status": "done"},
        "Check PR #42 on GitHub and mark the task as done",
        external_taint=True,
    )
    assert ok["status"] == "done"

    # Read-only mount rejects update_task too.
    with pytest.raises(ValueError, match="read-only"):
        workspace_tools.execute_wiki_tool(
            mounts, "update_task", {"workspace": "_global", "path": "any.md", "status": "done"}, ""
        )


def test_p1_1_and_p1_2_tags_array_yaml11_scalars_nested_dates_and_contracts_validator(tmp_path: Path):
    from shared import governance

    private, _team, _global_dir, mounts, _raw = _seed_task_workspaces(tmp_path)

    # Schema exposes tags as array<string>.
    schema = workspace_tools.tool_input_schema("create_task")
    assert schema["properties"]["tags"] == {"type": "array", "items": {"type": "string"}}

    # create_task accepts JSON array tags, JSON-array string, and tricky YAML 1.1 scalars.
    tricky_titles = ("1_000", "0xFF", "0b1010", ".inf", ".nan", "=", "<<", "2026-1-5")
    for idx, title in enumerate(tricky_titles):
        tags_input: object = ["ok", "1_000", "0x10", ".inf", "="] if idx % 2 == 0 else '["alpha", "0b10"]'
        res = workspace_tools.execute_wiki_tool(
            mounts,
            "create_task",
            {"workspace": "personal", "title": title, "tags": tags_input},
            "",
        )
        rel = res["created"]
        assert rel.startswith("kg/entities/task/task-")
        raw = (private / rel).read_text(encoding="utf-8")
        # Both llm validator and real post-turn governance/contracts validator must pass!
        workspace_tools.validate_entity_frontmatter(rel, raw)
        assert governance.revalidate_entities(private, paths=[rel]) == []
        fm = yaml.safe_load(raw.split("---\n", 2)[1])
        assert fm["title"] == title
        assert all(isinstance(t, str) for t in fm["tags"])

    # Reject non-string list items in tags.
    with pytest.raises(ValueError, match="list of strings"):
        workspace_tools.execute_wiki_tool(
            mounts, "create_task", {"workspace": "personal", "title": "Bad tags", "tags": [123]}, ""
        )

    # Auto-generated source body for meeting task without explicit notes.
    auto_body = workspace_tools.execute_wiki_tool(
        mounts,
        "create_task",
        {"workspace": "personal", "title": "Follow up", "meeting_id": 88, "meeting_title": "Design Sync"},
        "",
    )
    assert auto_body["created"].startswith("kg/entities/task/meeting-88-")
    assert "Source: [Design Sync](/meetings/88)." in (private / auto_body["created"]).read_text(encoding="utf-8")

    # Preserved nested dict with date, list of dicts/nulls, and Unicode line separators round-trip safely.
    complex_file = private / "kg" / "entities" / "task" / "complex-meta.md"
    complex_file.write_text(
        "---\n"
        "id: task/complex-meta\n"
        "type: task\n"
        'title: "Complex Task"\n'
        "status: open\n"
        "state: open\n"
        "custom_note: \"line1\\u2028line2\\u0085line3\"\n"
        "meta:\n"
        "  reviewed_on: 2026-12-01\n"
        "  reviewer: Alice\n"
        "history:\n"
        "  - action: created\n"
        "    at: 2026-12-01\n"
        "  - null\n"
        "---\n"
        "Body text.\n",
        encoding="utf-8",
    )
    upd = workspace_tools.execute_wiki_tool(
        mounts, "update_task", {"workspace": "personal", "path": "complex-meta.md", "status": "doing"}, ""
    )
    assert upd["status"] == "doing"
    after = complex_file.read_text(encoding="utf-8")
    assert governance.revalidate_entities(private, paths=["kg/entities/task/complex-meta.md"]) == []
    fm = yaml.safe_load(after.split("---\n", 2)[1])
    assert fm["meta"] == {"reviewed_on": "2026-12-01", "reviewer": "Alice"}
    assert fm["history"] == [{"action": "created", "at": "2026-12-01"}, None]
    assert fm["custom_note"] == "line1\u2028line2\x85line3"


def test_p1_3_to_p1_7_dates_tz_parity_large_files_case_and_utf8(tmp_path: Path):
    private, _team, _global_dir, mounts, _raw = _seed_task_workspaces(tmp_path)
    task_dir = private / "kg" / "entities" / "task"

    # P1-3: Timezone-aware ISO datetime due dates must NOT invert overdue.
    (task_dir / "tz-future-hcm.md").write_text(
        '---\nid: task/tz-future-hcm\ntype: task\ntitle: "Future HCM"\nstatus: open\nstate: open\n'
        'due: "2026-12-20T23:00:00Z"\n---\n',
        encoding="utf-8",
    )
    (task_dir / "tz-past-ny.md").write_text(
        '---\nid: task/tz-past-ny\ntype: task\ntitle: "Past NY"\nstatus: open\nstate: open\n'
        'due: "2026-12-21T01:00:00Z"\n---\n',
        encoding="utf-8",
    )
    # 2026-12-20T20:00Z == 2026-12-21 03:00+07; due 2026-12-20T23:00Z == 2026-12-21 06:00+07 (NOT overdue!)
    hcm = task_tools.execute_task_tool(
        mounts,
        "list_tasks",
        {"workspace": "personal", "timezone": "Asia/Ho_Chi_Minh"},
        "",
        now=datetime(2026, 12, 20, 20, 0, 0, tzinfo=timezone.utc),
    )
    by_id_hcm = {t["id"]: t for t in hcm["tasks"]}
    assert "overdue" not in by_id_hcm["task/tz-future-hcm"]

    # 2026-12-21T05:00Z == 2026-12-21 00:00-05; due 2026-12-21T01:00Z == 2026-12-20 20:00-05 (OVERDUE!)
    ny = task_tools.execute_task_tool(
        mounts,
        "list_tasks",
        {"workspace": "personal", "timezone": "America/New_York"},
        "",
        now=datetime(2026, 12, 21, 5, 0, 0, tzinfo=timezone.utc),
    )
    by_id_ny = {t["id"]: t for t in ny["tasks"]}
    assert by_id_ny["task/tz-past-ny"]["overdue"] is True

    # Reject garbage due_before and invalid ISO datetimes.
    with pytest.raises(ValueError, match="due_before"):
        workspace_tools.execute_wiki_tool(mounts, "list_tasks", {"due_before": "2026-12-20garbage"}, "")
    for bad_due in ("2026-02-30T10:00:00Z", "2026-13-45 09:00", "2026-12-20T25:00:00Z"):
        with pytest.raises(ValueError, match="Invalid ISO due"):
            workspace_tools.execute_wiki_tool(
                mounts, "create_task", {"workspace": "personal", "title": "Bad DT", "due": bad_due}, ""
            )

    # P1-4: Non-numeric owner fallback + blank status falling back to state.
    (task_dir / "owner-parity.md").write_text(
        '---\nid: task/owner-parity\ntype: task\ntitle: "Owner Parity"\nstatus: ""\nstate: done\nowner: "Jane Liu"\n---\n',
        encoding="utf-8",
    )
    (task_dir / "meeting-0-ignore-zero.md").write_text(
        '---\nid: task/meeting-0\ntype: task\ntitle: "Zero Meeting"\nstatus: open\nowner: "2"\n---\n',
        encoding="utf-8",
    )
    listed_parity = task_tools.execute_task_tool(mounts, "list_tasks", {"workspace": "personal"}, "")
    by_id_p = {t["id"]: t for t in listed_parity["tasks"]}
    assert by_id_p["task/owner-parity"]["assignee"] == "Jane Liu"
    assert by_id_p["task/owner-parity"]["status"] == "done" and by_id_p["task/owner-parity"]["done"] is True
    assert "assignee" not in by_id_p["task/meeting-0"]
    assert "meeting_id" not in by_id_p["task/meeting-0"]

    # P1-5: Large task file (> 32 KB) is still listed via read_regular_file_head!
    big_body = "Intro.\n" + ("word " * 8000) + "\nNEEDLE_AFTER_200_CHARS\n"
    (task_dir / "large-task.md").write_text(
        f'---\nid: task/large-task\ntype: task\ntitle: "Large Notes Task"\nstatus: open\nstate: open\n---\n{big_body}',
        encoding="utf-8",
    )
    large_res = workspace_tools.execute_wiki_tool(mounts, "list_tasks", {"workspace": "personal", "query": "Large Notes"}, "")
    assert any(t["id"] == "task/large-task" for t in large_res["tasks"])

    # P2-4: Full-body search matches text well past note_preview[:200].
    (task_dir / "deep-note.md").write_text(
        '---\nid: task/deep-note\ntype: task\ntitle: "Deep Note"\nstatus: open\n---\n'
        + ("a " * 200)
        + "UNIQUE_DEEP_KEYWORD\n",
        encoding="utf-8",
    )
    deep_res = workspace_tools.execute_wiki_tool(mounts, "list_tasks", {"query": "UNIQUE_DEEP_KEYWORD"}, "")
    assert [t["id"] for t in deep_res["tasks"]] == ["task/deep-note"]

    # P1-6: Case-insensitive exclusion of Index.md / LOG.md.
    for reserved in ("Index.md", "INDEX.md", "Log.md", "LOG.md", "kg/entities/task/Index.md"):
        with pytest.raises(ValueError, match="valid task path"):
            workspace_tools.execute_wiki_tool(
                mounts, "update_task", {"workspace": "personal", "path": reserved, "status": "done"}, ""
            )

    # P1-7: Non-UTF-8 file fails cleanly without overwriting/corrupting bytes on disk.
    bad_utf8 = task_dir / "bad-utf8.md"
    raw_bytes = b"---\nid: task/bad-utf8\ntype: task\ntitle: Bad \xff\xfe bytes\n---\n"
    bad_utf8.write_bytes(raw_bytes)
    with pytest.raises(ValueError, match="not valid UTF-8"):
        workspace_tools.execute_wiki_tool(
            mounts, "update_task", {"workspace": "personal", "path": "bad-utf8.md", "status": "done"}, ""
        )
    assert bad_utf8.read_bytes() == raw_bytes


def test_p2_h1_sync_noop_notes_weak_llm_placeholders_prompt_and_transports(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    from llm.unified.harness import UnifiedWorkspaceHarness
    from llm.unified.prompt import build_turn_prompts
    from llm.unified.transports.gemini import _gemini_tool_declaration
    from llm.unified.types import StepComplete, TextDelta, ToolCallComplete, ToolCallPart, Usage

    private, _team, _global_dir, mounts, raw_mounts = _seed_task_workspaces(tmp_path)
    task_dir = private / "kg" / "entities" / "task"

    # P2-1: Updating title syncs matching leading `# <oldTitle>` H1 heading.
    h1_task = task_dir / "h1-sync.md"
    h1_task.write_text(
        '---\nid: task/h1-sync\ntype: task\ntitle: "Old Heading"\nstatus: open\nstate: open\nassignee: "Alice"\n---\n'
        "# Old Heading\n\nDetails here.\n",
        encoding="utf-8",
    )
    workspace_tools.execute_wiki_tool(
        mounts,
        "update_task",
        {
            "workspace": "personal",
            "path": "h1-sync.md",
            "title": "New Heading",
            "assignee": "null",  # P2-3: weak-LLM "null" must NOT clear existing assignee!
        },
        "",
    )
    after_h1 = h1_task.read_text(encoding="utf-8")
    assert "# New Heading\n" in after_h1 and "# Old Heading" not in after_h1
    assert "assignee: Alice" in after_h1

    # Explicit "" clears assignee.
    workspace_tools.execute_wiki_tool(
        mounts, "update_task", {"workspace": "personal", "path": "h1-sync.md", "assignee": ""}, ""
    )
    assert "assignee:" not in h1_task.read_text(encoding="utf-8")

    # P2-2: No-op notes="" in append mode raises ValueError and does not rewrite file.
    before_noop = h1_task.read_text(encoding="utf-8")
    with pytest.raises(ValueError, match="No effective task changes"):
        workspace_tools.execute_wiki_tool(
            mounts, "update_task", {"workspace": "personal", "path": "h1-sync.md", "notes": ""}, ""
        )
    assert h1_task.read_text(encoding="utf-8") == before_noop

    # P2-3: Weak-LLM placeholders in list_tasks and create_task do not crash or persist literal "null".
    res_nulls = workspace_tools.execute_wiki_tool(
        mounts,
        "list_tasks",
        {"status": "null", "priority": "none", "meeting_id": "null", "overdue_only": "null", "due_before": "none"},
        "",
    )
    assert res_nulls["total_matched"] >= 4
    created_nulls = workspace_tools.execute_wiki_tool(
        mounts,
        "create_task",
        {
            "workspace": "personal",
            "title": "Clean Nulls",
            "assignee": "null",
            "due": "none",
            "priority": "null",
            "meeting_id": "null",
            "tags": "null",
        },
        "",
    )
    created_raw = (private / created_nulls["created"]).read_text(encoding="utf-8")
    assert "assignee:" not in created_raw and "due:" not in created_raw and "priority:" not in created_raw

    # P2-8: Direct execute_task_tool rejects bool for int and parses string bool cleanly.
    with pytest.raises(ValueError, match="positive integer"):
        task_tools.execute_task_tool(mounts, "list_tasks", {"meeting_id": True}, "")
    with pytest.raises(ValueError, match="integer"):
        task_tools.execute_task_tool(mounts, "list_tasks", {"limit": True}, "")
    direct_false = task_tools.execute_task_tool(mounts, "list_tasks", {"overdue_only": "false"}, "")
    assert direct_false["total_matched"] >= 4

    # P2-6: Unified system prompt stays aligned with workspace_mcp.
    monkeypatch.setenv("TINA_MOUNTS", json.dumps(raw_mounts))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    router = ToolRouter(work=private, allowed_tools=("Read", "Write", "Edit"), write_intent_text="")
    sys_blocks, _, _, _ = build_turn_prompts(
        private, "hi", mounts=mounts, tool_names=router.tool_names, has_reach=False, read_only=False
    )
    sys_text = "\n".join(sys_blocks)
    assert "search_wiki/list_entities/get_backlinks/list_tasks" in sys_text
    assert "meetings, tasks, notes, entities" in sys_text
    assert "people/companies/meetings under kg/entities/" in sys_text

    # P2-8: All 5 LLM transport wire shapes + end-to-end UnifiedWorkspaceHarness turn invoking task tools.
    create_schema = next(s for s in router.schemas if s.name == "create_task")
    assert create_schema.parameters["properties"]["tags"] == {"type": "array", "items": {"type": "string"}}
    # Verify Gemini sanitized declaration and JSON-serializability for OpenAI/Anthropic/Bedrock wire dicts.
    gem_create = _gemini_tool_declaration(create_schema)
    assert gem_create["parameters"]["properties"]["tags"] == {"type": "array", "items": {"type": "string"}}
    assert "additionalProperties" not in gem_create["parameters"]
    for wire_payload in (
        {"type": "function", "name": create_schema.name, "parameters": create_schema.parameters, "strict": False},
        {"type": "function", "function": {"name": create_schema.name, "parameters": create_schema.parameters}},
        {"name": create_schema.name, "input_schema": create_schema.parameters},
        {"toolSpec": {"name": create_schema.name, "inputSchema": {"json": create_schema.parameters}}},
    ):
        assert json.loads(json.dumps(wire_payload))

    class _FakeTaskTransport:
        dialect = "openai-compat"

        def __init__(self) -> None:
            self.step = 0
            self.seen_tools: list[str] = []

        def preflight(self, cfg):
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema=None, deadline=0.0):
            self.step += 1
            self.seen_tools = [t.name for t in tools]
            if self.step == 1:
                yield ToolCallComplete(
                    call=ToolCallPart(
                        call_id="call-1",
                        name="create_task",
                        arguments={"workspace": "personal", "title": "Harness E2E Task", "tags": ["e2e"]},
                    )
                )
                yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=10, output_tokens=5))
                return
            if self.step == 2:
                yield ToolCallComplete(
                    call=ToolCallPart(
                        call_id="call-2",
                        name="list_tasks",
                        arguments={"workspace": "personal", "query": "Harness E2E"},
                    )
                )
                yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=15, output_tokens=5))
                return
            yield TextDelta(text="Done creating and listing Harness E2E Task.")
            yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=20, output_tokens=10))

    monkeypatch.setenv("TINA_RUNNER", "unified")
    monkeypatch.setenv("TINA_UNIFIED_DIALECT", "openai-compat")
    monkeypatch.setenv("TINA_LLM_BASE_URL", "https://api.example.com/v1")
    monkeypatch.setenv("TINA_LLM_API_KEY", "sk-test-key")
    monkeypatch.setenv("TINA_AGENT_MODEL", "fake-model")

    fake_tr = _FakeTaskTransport()
    harness = UnifiedWorkspaceHarness(transport_factory=lambda _cfg: fake_tr)
    chat_dir = tmp_path / "chat"
    chat_dir.mkdir(parents=True, exist_ok=True)
    harness.prepare(private, chat_root=chat_dir)
    events = list(
        harness.run_turn(
            private,
            "<!--tina:user-input-below-->Create a task Harness E2E Task",
            allowed_tools=("Read", "Write", "Edit"),
        )
    )
    assert {"list_tasks", "create_task", "update_task"} <= set(fake_tr.seen_tools)
    done_ev = next(e for e in events if e.get("type") == "done")
    assert done_ev["ok"] is True, done_ev
    assert "Harness E2E Task" in done_ev["reply"]
    tool_calls_ev = [e.get("tool") for e in events if e.get("type") in ("tool-call", "tool")]
    assert "create_task" in tool_calls_ev and "list_tasks" in tool_calls_ev
    tool_results_ev = [(e.get("callId"), e.get("ok"), e.get("summary", "")) for e in events if e.get("type") == "tool-result"]
    assert any(cid == "call-1" and ok is True and "Harness E2E Task" in s for cid, ok, s in tool_results_ev)
    assert any(cid == "call-2" and ok is True and "tasks" in s for cid, ok, s in tool_results_ev)

    # P2-8: MCP subprocess tests for tools/list, update_task, --readonly, and --taint-file.
    mounts_file = tmp_path / "mounts-mcp.json"
    mounts_file.write_text(json.dumps(raw_mounts), encoding="utf-8")
    taint_file = tmp_path / "taint.flag"
    taint_file.write_text("1", encoding="utf-8")
    selected = workspace_mcp.select_workspace_tools(("Read", "Write", "Edit"), read_only=False)

    mcp_msgs = [
        {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {
            "name": "update_task", "arguments": {"workspace": "personal", "path": "h1-sync.md", "status": "done"},
        }},
    ]
    tainted_run = subprocess.run(
        [
            sys.executable,
            str(Path(workspace_mcp.__file__).resolve()),
            "--mounts-file", str(mounts_file),
            "--tools", *selected,
            "--taint-file", str(taint_file),
        ],
        cwd=private,
        env={"PATH": os.defpath},
        input="".join(json.dumps(m) + "\n" for m in mcp_msgs),
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert tainted_run.returncode == 0, tainted_run.stderr
    tainted_by_id = {row["id"]: row["result"] for row in (json.loads(line) for line in tainted_run.stdout.splitlines())}
    listed_mcp_tools = {t["name"]: t for t in tainted_by_id[1]["tools"]}
    assert listed_mcp_tools["create_task"]["inputSchema"]["properties"]["tags"] == {
        "type": "array",
        "items": {"type": "string"},
    }
    assert listed_mcp_tools["list_tasks"]["annotations"]["readOnlyHint"] is True
    assert tainted_by_id[2]["isError"] is True
    assert "Write denied" in tainted_by_id[2]["content"][0]["text"]

    # Readonly MCP rejects create_task / update_task.
    ro_selected = workspace_mcp.select_workspace_tools(("Read", "Write", "Edit"), read_only=True)
    assert "list_tasks" in ro_selected and "create_task" not in ro_selected and "update_task" not in ro_selected
    ro_run = subprocess.run(
        [
            sys.executable,
            str(Path(workspace_mcp.__file__).resolve()),
            "--mounts-file", str(mounts_file),
            "--tools", *ro_selected,
            "--readonly",
        ],
        cwd=private,
        env={"PATH": os.defpath},
        input=json.dumps({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": "create_task", "arguments": {"workspace": "personal", "title": "Blocked"}},
        }) + "\n",
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert ro_run.returncode == 0, ro_run.stderr
    ro_msg = json.loads(ro_run.stdout.splitlines()[0])
    assert "error" in ro_msg or ro_msg.get("result", {}).get("isError") is True

    # Non-tainted writable MCP also supports update_task end-to-end.
    upd_run = subprocess.run(
        [
            sys.executable,
            str(Path(workspace_mcp.__file__).resolve()),
            "--mounts-file", str(mounts_file),
            "--tools", *selected,
        ],
        cwd=private,
        env={"PATH": os.defpath},
        input=json.dumps({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {
                "name": "update_task",
                "arguments": {"workspace": "personal", "path": "h1-sync.md", "status": "done"},
            },
        }) + "\n",
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert upd_run.returncode == 0, upd_run.stderr
    upd_res = json.loads(upd_run.stdout.splitlines()[0])["result"]
    assert upd_res["isError"] is False
    assert json.loads(upd_res["content"][0]["text"])["status"] == "done"

    # History summary projection handles both unified and MCP-prefixed task tool names.
    from control_plane.workspace_reader import _summarize_history_tool_result

    assert (
        _summarize_history_tool_result(
            json.dumps({"created": "kg/entities/task/task-a.md", "title": "Ship Demo", "status": "open"}),
            tool_name="create_task",
        )
        == "created task Ship Demo (open)"
    )
    assert (
        _summarize_history_tool_result(
            json.dumps({"updated": "kg/entities/task/task-a.md", "title": "Ship Demo", "status": "done"}),
            tool_name="mcp__tina-workspace__update_task",
        )
        == "updated task Ship Demo (done)"
    )
    assert (
        _summarize_history_tool_result(
            json.dumps({"tasks": [{"id": "t1"}, {"id": "t2"}]}),
            tool_name="mcp__tina-workspace__list_tasks",
        )
        == "listed 2 tasks"
    )
