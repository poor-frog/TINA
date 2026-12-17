"""Regression tests for Internal Tool Pack 1:
patch_wiki, list_entities, get_backlinks, calculate, and current_datetime.

Covers workspace_tools, utility_tools, ToolRouter (UnifiedWorkspaceHarness), and workspace_mcp parity.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from llm import utility_tools, workspace_mcp, workspace_tools
from llm.unified.tools import ToolRouter


def _seed_workspace(tmp_path: Path) -> tuple[Path, Path, Path, dict[str, dict], list[dict]]:
    private = tmp_path / "personal"
    team = tmp_path / "team-alpha"
    global_dir = tmp_path / "_global"

    (private / "kg" / "entities" / "person").mkdir(parents=True)
    (private / "kg" / "entities" / "meeting").mkdir(parents=True)
    (private / "notes").mkdir(parents=True)
    (private / "policy").mkdir(parents=True)

    (team / "kg" / "entities" / "person").mkdir(parents=True)
    (team / "kg" / "entities" / "company").mkdir(parents=True)
    (team / "kg" / "entities" / "task").mkdir(parents=True)
    (team / "notes").mkdir(parents=True)

    (global_dir / "docs").mkdir(parents=True)

    (private / "README.md").write_text("# Personal Space\nSee [[Đình Quang]] and [[Jane Liu]].\n", encoding="utf-8")
    (private / "onboarding.md").write_text("# Onboarding\nRead only welcome.\n", encoding="utf-8")
    (private / "kg" / "entities" / "index.md").write_text("# Entities Index\n", encoding="utf-8")
    (private / "kg" / "entities" / "person" / "jane-liu.md").write_text(
        "---\n"
        "type: person\n"
        "id: person-jane-liu\n"
        "title: Jane Liu\n"
        "tags:\n"
        "  - engineering\n"
        "  - leadership\n"
        "aliases:\n"
        "  - JL\n"
        "  - Jane\n"
        "---\n\n"
        "# Jane Liu\n"
        "VP of Engineering at [[Kim Thiềm]]. Self ref [[Jane Liu]] should not appear as backlink.\n",
        encoding="utf-8",
    )
    (private / "kg" / "entities" / "meeting" / "brief-row-48.md").write_text(
        "---\n"
        "type: meeting\n"
        "id: meeting-row-48\n"
        "title: Weekly TINA Review\n"
        "tags:\n"
        "  - weekly\n"
        "---\n\n"
        "# Weekly TINA Review\n"
        "Attendees: [[Đình Quang]], [[JL|Jane L.]], and [Jane profile](kg/entities/person/jane-liu.md).\n"
        "External ref: [OpenAI](https://openai.com/jane-liu.md).\n",
        encoding="utf-8",
    )
    (private / "notes" / "draft.md").write_text(
        "# Draft Notes\n"
        "Line one: status = draft\n"
        "Line two: owner = Thanh Quang\n"
        "Line three: status = draft\n",
        encoding="utf-8",
    )
    (private / "policy" / "secret.md").write_text("# Policy\n[[Jane Liu]]\n", encoding="utf-8")

    (team / "kg" / "entities" / "person" / "dinh-quang.md").write_text(
        "---\n"
        "type: person\n"
        "id: person-dinh-quang\n"
        "title: Đình Quang\n"
        "aliases:\n"
        "  - DQ\n"
        "tags:\n"
        "  - core\n"
        "---\n\n"
        "# Đình Quang\n"
        "Works with [[Kiến Quốc]].\n",
        encoding="utf-8",
    )
    (team / "kg" / "entities" / "person" / "kien-quoc.md").write_text(
        "---\n"
        "type: person\n"
        "id: person-kien-quoc\n"
        "title: Kiến Quốc\n"
        "---\n\n"
        "# Kiến Quốc\n"
        "Collaborates with [[DQ]] on [[Weekly TINA Review]].\n",
        encoding="utf-8",
    )
    (team / "kg" / "entities" / "company" / "kim-thiem.md").write_text(
        "---\n"
        "type: company\n"
        "id: company-kim-thiem\n"
        "title: Kim Thiềm\n"
        "---\n\n"
        "# Kim Thiềm\n",
        encoding="utf-8",
    )
    (team / "kg" / "entities" / "task" / "ship-pack-1.md").write_text(
        "---\n"
        "type: task\n"
        "id: task-ship-pack-1\n"
        "title: Ship Tool Pack 1\n"
        "---\n\n"
        "# Ship Tool Pack 1\n"
        "Assigned to [[Dinh Quang]].\n",
        encoding="utf-8",
    )
    (team / "notes" / "roadmap.md").write_text(
        "# Roadmap\n"
        "Follow up with [[Jane]] on [[brief-row-48]].\n",
        encoding="utf-8",
    )
    (global_dir / "docs" / "guide.md").write_text("# Guide\nRead-only global doc.\n", encoding="utf-8")

    raw_mounts = [
        {"slug": "personal", "path": str(private), "role": "private", "write": True, "primary": True},
        {"slug": "team-alpha", "path": str(team), "role": "shared", "write": True},
        {"slug": "_global", "path": str(global_dir), "role": "global", "write": False},
    ]
    mounts = workspace_tools.load_mounts(raw_mounts, read_only=False)
    return private, team, global_dir, mounts, raw_mounts


# ---------------------------------------------------------------------------
# 1. patch_wiki
# ---------------------------------------------------------------------------


def test_patch_wiki_unique_replace_all_and_validation(tmp_path: Path):
    private, _team, _global_dir, mounts, _raw = _seed_workspace(tmp_path)

    # Ambiguous match without replace_all fails clearly.
    with pytest.raises(ValueError, match="matched 2 times"):
        workspace_tools.execute_wiki_tool(
            mounts,
            "patch_wiki",
            {
                "workspace": "personal",
                "path": "notes/draft.md",
                "old_text": "status = draft",
                "new_text": "status = done",
            },
            "",
        )

    # Unique match with extra context succeeds and preserves rest of file.
    res = workspace_tools.execute_wiki_tool(
        mounts,
        "patch_wiki",
        {
            "workspace": "personal",
            "path": "notes/draft.md",
            "old_text": "Line one: status = draft",
            "new_text": "Line one: status = review",
        },
        "",
    )
    assert res["patched"] == "notes/draft.md"
    assert res["replacements"] == 1
    content = (private / "notes" / "draft.md").read_text(encoding="utf-8")
    assert "Line one: status = review" in content
    assert "Line three: status = draft" in content

    # replace_all=True replaces all remaining occurrences.
    res_all = workspace_tools.execute_wiki_tool(
        mounts,
        "patch_wiki",
        {
            "workspace": "personal",
            "path": "notes/draft.md",
            "old_text": "Line ",
            "new_text": "Item ",
            "replace_all": True,
        },
        "",
    )
    assert res_all["replacements"] == 3
    content = (private / "notes" / "draft.md").read_text(encoding="utf-8")
    assert "Item one:" in content and "Item three:" in content

    # Missing old_text fails cleanly.
    with pytest.raises(ValueError, match="was not found"):
        workspace_tools.execute_wiki_tool(
            mounts,
            "patch_wiki",
            {
                "workspace": "personal",
                "path": "notes/draft.md",
                "old_text": "does not exist",
                "new_text": "x",
            },
            "",
        )

    # Identical old_text and new_text fails.
    with pytest.raises(ValueError, match="identical"):
        workspace_tools.execute_wiki_tool(
            mounts,
            "patch_wiki",
            {
                "workspace": "personal",
                "path": "notes/draft.md",
                "old_text": "Item one:",
                "new_text": "Item one:",
            },
            "",
        )

    # Emptying the whole file is denied (directs to delete_wiki).
    with pytest.raises(ValueError, match="delete_wiki"):
        workspace_tools.execute_wiki_tool(
            mounts,
            "patch_wiki",
            {
                "workspace": "personal",
                "path": "notes/draft.md",
                "old_text": content,
                "new_text": "   ",
            },
            "",
        )


def test_patch_wiki_enforces_frontmatter_taint_and_security(tmp_path: Path):
    private, _team, _global_dir, mounts, _raw = _seed_workspace(tmp_path)
    jane_path = private / "kg" / "entities" / "person" / "jane-liu.md"
    before = jane_path.read_text(encoding="utf-8")

    # Patching away required entity frontmatter field must fail without modifying disk.
    with pytest.raises(ValueError, match="Invalid entity frontmatter"):
        workspace_tools.execute_wiki_tool(
            mounts,
            "patch_wiki",
            {
                "workspace": "personal",
                "path": "kg/entities/person/jane-liu.md",
                "old_text": "title: Jane Liu\n",
                "new_text": "",
            },
            "",
        )
    assert jane_path.read_text(encoding="utf-8") == before

    # Valid entity patch succeeds.
    ok = workspace_tools.execute_wiki_tool(
        mounts,
        "patch_wiki",
        {
            "workspace": "personal",
            "path": "kg/entities/person/jane-liu.md",
            "old_text": "VP of Engineering",
            "new_text": "SVP of Engineering",
        },
        "",
    )
    assert ok["replacements"] == 1
    assert "SVP of Engineering" in jane_path.read_text(encoding="utf-8")

    # External taint denies patch without explicit write request, allows with explicit Vietnamese request.
    with pytest.raises(ValueError, match="Write denied"):
        workspace_tools.execute_wiki_tool(
            mounts,
            "patch_wiki",
            {
                "workspace": "personal",
                "path": "notes/draft.md",
                "old_text": "owner = Thanh Quang",
                "new_text": "owner = Attacker",
            },
            "Tóm tắt nội dung trang web này",
            external_taint=True,
        )
    res_taint = workspace_tools.execute_wiki_tool(
        mounts,
        "patch_wiki",
        {
            "workspace": "personal",
            "path": "notes/draft.md",
            "old_text": "owner = Thanh Quang",
            "new_text": "owner = Đình Quang",
        },
        "Hãy cập nhật ghi chú draft giúp tôi",
        external_taint=True,
    )
    assert res_taint["replacements"] == 1

    # Read-only targets (_global, onboarding.md, symlink) are rejected.
    outside = tmp_path / "outside.md"
    outside.write_text("# Secret\nhello\n", encoding="utf-8")
    (private / "notes" / "link.md").symlink_to(outside)
    for ws, rel in (
        ("_global", "docs/guide.md"),
        ("personal", "onboarding.md"),
        ("personal", "notes/link.md"),
    ):
        with pytest.raises((ValueError, OSError)):
            workspace_tools.execute_wiki_tool(
                mounts,
                "patch_wiki",
                {"workspace": ws, "path": rel, "old_text": "a", "new_text": "b"},
                "",
            )

    # Invalid non-boolean replace_all rejected, while stringified "true"/"false" coerces cleanly.
    for bad_bool in ("maybe", 1):
        with pytest.raises(ValueError, match="boolean"):
            workspace_tools.execute_wiki_tool(
                mounts,
                "patch_wiki",
                {
                    "workspace": "personal",
                    "path": "notes/draft.md",
                    "old_text": "owner",
                    "new_text": "lead",
                    "replace_all": bad_bool,
                },
                "",
            )
    coerced_patch = workspace_tools.execute_wiki_tool(
        mounts,
        "patch_wiki",
        {
            "workspace": "personal",
            "path": "notes/draft.md",
            "old_text": "status = draft",
            "new_text": "status = queued",
            "replace_all": "true",
        },
        "",
    )
    assert coerced_patch["replacements"] == 2


# ---------------------------------------------------------------------------
# 2. list_entities
# ---------------------------------------------------------------------------


def test_list_entities_filters_diacritics_counts_and_truncation(tmp_path: Path):
    _private, _team, _global_dir, mounts, _raw = _seed_workspace(tmp_path)

    # Full cross-workspace listing excludes index.md and policy/.
    all_res = workspace_tools.execute_wiki_tool(mounts, "list_entities", {}, "")
    assert all_res["workspace"] == "*"
    assert all_res["total_matched"] == 6
    assert all_res["counts_by_type"] == {"company": 1, "meeting": 1, "person": 3, "task": 1}
    assert all_res["truncated"] is False
    assert all(not e["path"].endswith("index.md") for e in all_res["entities"])

    # Filter by entity_type + Vietnamese diacritic-insensitive query.
    vi_res = workspace_tools.execute_wiki_tool(
        mounts,
        "list_entities",
        {"entity_type": "person", "query": "dinh quang"},
        "",
    )
    assert vi_res["total_matched"] == 1
    assert vi_res["entities"][0]["title"] == "Đình Quang"
    assert vi_res["entities"][0]["aliases"] == ["DQ"]

    # Match via alias & tag.
    alias_res = workspace_tools.execute_wiki_tool(
        mounts,
        "list_entities",
        {"workspace": "personal", "query": "leadership"},
        "",
    )
    assert alias_res["total_matched"] == 1
    assert alias_res["entities"][0]["id"] == "person-jane-liu"

    # Limit & truncated flag.
    limited = workspace_tools.execute_wiki_tool(
        mounts,
        "list_entities",
        {"entity_type": "person", "limit": 2},
        "",
    )
    assert limited["total_matched"] == 3
    assert len(limited["entities"]) == 2
    assert limited["truncated"] is True

    # Boolean limit must be rejected (isinstance(True, int) pitfall).
    with pytest.raises(ValueError, match="integer"):
        workspace_tools.execute_wiki_tool(mounts, "list_entities", {"limit": True}, "")


# ---------------------------------------------------------------------------
# 3. get_backlinks
# ---------------------------------------------------------------------------


def test_get_backlinks_resolves_aliases_vietnamese_mdlinks_and_truncation(tmp_path: Path):
    _private, _team, _global_dir, mounts, _raw = _seed_workspace(tmp_path)

    # Querying by path expands Đình Quang's title, slug, and alias "DQ", and ignores policy/.
    dq_res = workspace_tools.execute_wiki_tool(
        mounts,
        "get_backlinks",
        {"target": "kg/entities/person/dinh-quang.md"},
        "",
    )
    paths = {(b["workspace"], b["path"]) for b in dq_res["backlinks"]}
    assert paths == {
        ("personal", "README.md"),
        ("personal", "kg/entities/meeting/brief-row-48.md"),
        ("team-alpha", "kg/entities/person/kien-quoc.md"),
        ("team-alpha", "kg/entities/task/ship-pack-1.md"),
    }
    assert dq_res["truncated"] is False

    # Querying Jane Liu catches [[JL|Jane L.]], relative markdown link, and [[Jane]], skips self & policy/.
    jane_res = workspace_tools.execute_wiki_tool(
        mounts,
        "get_backlinks",
        {"target": "[[Jane Liu]]"},
        "",
    )
    jane_paths = {(b["workspace"], b["path"]) for b in jane_res["backlinks"]}
    assert jane_paths == {
        ("personal", "README.md"),
        ("personal", "kg/entities/meeting/brief-row-48.md"),
        ("team-alpha", "notes/roadmap.md"),
    }
    assert ("personal", "kg/entities/person/jane-liu.md") not in jane_paths
    assert ("personal", "policy/secret.md") not in jane_paths
    brief_hit = next(b for b in jane_res["backlinks"] if b["path"].endswith("brief-row-48.md"))
    assert "[[JL|Jane L.]]" in brief_hit["links"]
    assert "kg/entities/person/jane-liu.md" in brief_hit["links"]
    assert not any("openai.com" in lk for lk in brief_hit["links"])

    # Exact limit == total must NOT mark truncated=True; limit < total MUST mark truncated=True.
    exact = workspace_tools.execute_wiki_tool(mounts, "get_backlinks", {"target": "Jane Liu", "limit": 3}, "")
    assert exact["total"] == 3 and exact["truncated"] is False
    capped = workspace_tools.execute_wiki_tool(mounts, "get_backlinks", {"target": "Jane Liu", "limit": 2}, "")
    assert capped["total"] == 2 and capped["truncated"] is True


def test_fit_tool_result_trims_entities_and_backlinks():
    big_entities = {
        "workspace": "*",
        "entities": [{"path": f"kg/entities/person/p-{i}.md", "title": f"Person {i}"} for i in range(60)],
        "truncated": False,
    }
    bounded, size, exceeded = workspace_tools.fit_tool_result(big_entities, 1200)
    assert not exceeded
    assert size <= 1200
    assert bounded["truncated"] is True
    assert len(bounded["entities"]) < 60

    big_backlinks = {
        "target": "Jane",
        "backlinks": [{"path": f"notes/n-{i}.md", "snippet": "x" * 80} for i in range(40)],
        "truncated": False,
    }
    bounded_b, size_b, exceeded_b = workspace_tools.fit_tool_result(big_backlinks, 1200)
    assert not exceeded_b
    assert size_b <= 1200
    assert bounded_b["truncated"] is True
    assert len(bounded_b["backlinks"]) < 40


# ---------------------------------------------------------------------------
# 4. calculate & current_datetime
# ---------------------------------------------------------------------------


def test_calculate_arithmetic_precision_and_safety():
    # Exact Decimal arithmetic avoids IEEE-754 drift.
    r1 = utility_tools.execute_utility_tool("calculate", {"expression": "0.1 + 0.2"})
    assert r1 == {"mode": "arithmetic", "expression": "0.1 + 0.2", "result": "0.3"}

    r2 = utility_tools.execute_utility_tool("calculate", {"expression": "round((1250000 * 1.1) / 3, 2)"})
    assert r2["result"] == "458333.33"

    r3 = utility_tools.execute_utility_tool("calculate", {"expression": "max(sqrt(81), floor(7.9), ceil(8.1), 2 ** 4)"})
    assert r3["result"] == "16"

    r4 = utility_tools.execute_utility_tool("calculate", {"expression": "17 // 5 + 17 % 5 + abs(-3)"})
    assert r4["result"] == "8"

    # Security / DoS rejections.
    for bad_expr in (
        "__import__('os').system('id')",
        "9 ** 999",
        "1 / 0",
        "sqrt(-4)",
        "eval('1+1')",
        "1" + " + 1" * 100,
        "nan",
        "(1e20) * (1e20)",
    ):
        with pytest.raises(ValueError):
            utility_tools.execute_utility_tool("calculate", {"expression": bad_expr})

    # Conflicting modes rejected.
    with pytest.raises(ValueError, match="not both"):
        utility_tools.execute_utility_tool("calculate", {"expression": "1+1", "start_date": "2026-12-17", "add_days": 5})


def test_calculate_dates_business_days_and_current_datetime():
    fixed_now = datetime(2026, 12, 17, 9, 30, 15, tzinfo=timezone.utc)  # Thu 2026-12-17 16:30:15 +07:00

    dt_vn = utility_tools.execute_utility_tool("current_datetime", {}, now=fixed_now)
    assert dt_vn["timezone"] == "Asia/Ho_Chi_Minh"
    assert dt_vn["date"] == "2026-12-17"
    assert dt_vn["time"] == "16:30:15"
    assert dt_vn["utc_offset"] == "+07:00"
    assert dt_vn["weekday"] == "Thursday"
    assert dt_vn["iso_weekday"] == 4
    assert dt_vn["iso_week"] == "2026-W51"
    assert dt_vn["utc_iso"] == "2026-12-17T09:30:15Z"

    dt_utc = utility_tools.execute_utility_tool("current_datetime", {"timezone": "UTC"}, now=fixed_now)
    assert dt_utc["time"] == "09:30:15"
    assert dt_utc["utc_offset"] == "+00:00"

    with pytest.raises(ValueError, match="timezone"):
        utility_tools.execute_utility_tool("current_datetime", {"timezone": "../etc/passwd"}, now=fixed_now)

    # Calendar + business days forward & backward (including weekend boundary).
    diff_fwd = utility_tools.execute_utility_tool(
        "calculate",
        {"start_date": "today", "end_date": "2026-12-25"},
        now=fixed_now,
    )
    assert diff_fwd["calendar_days"] == 8
    assert diff_fwd["business_days"] == 6
    assert diff_fwd["weeks"] == 1 and diff_fwd["remaining_days"] == 1

    # Weekend start business day diff symmetry: Sat 2026-12-19 -> Mon 2026-12-21 (+1) and Sat -> Fri 2026-12-18 (-1).
    sat_to_mon = utility_tools.execute_utility_tool(
        "calculate", {"start_date": "2026-12-19", "end_date": "2026-12-21"}, now=fixed_now
    )
    sat_to_fri = utility_tools.execute_utility_tool(
        "calculate", {"start_date": "2026-12-19", "end_date": "2026-12-18"}, now=fixed_now
    )
    assert sat_to_mon["business_days"] == 1
    assert sat_to_fri["business_days"] == -1

    # Business-day shifting from Saturday: +5 biz days == Fri 2026-12-25, -5 biz days == Mon 2026-12-14.
    sat_plus_5 = utility_tools.execute_utility_tool(
        "calculate", {"start_date": "2026-12-19", "add_business_days": 5}, now=fixed_now
    )
    assert sat_plus_5["result_date"] == "2026-12-25"
    assert sat_plus_5["result_weekday"] == "Friday"

    sat_minus_5 = utility_tools.execute_utility_tool(
        "calculate", {"start_date": "2026-12-19", "add_business_days": -5}, now=fixed_now
    )
    assert sat_minus_5["result_date"] == "2026-12-14"
    assert sat_minus_5["result_weekday"] == "Monday"

    # Calendar add_days.
    add_res = utility_tools.execute_utility_tool(
        "calculate", {"start_date": "today", "add_days": 14}, now=fixed_now
    )
    assert add_res["result_date"] == "2026-12-31"
    assert add_res["result_weekday"] == "Thursday"

    # Boolean add_days rejected.
    with pytest.raises(ValueError, match="integer"):
        utility_tools.execute_utility_tool("calculate", {"start_date": "2026-12-17", "add_days": True}, now=fixed_now)


# ---------------------------------------------------------------------------
# 5. ToolRouter & workspace_mcp parity
# ---------------------------------------------------------------------------


def test_tool_router_exposes_all_pack1_tools_respects_sandbox_and_never_taints_on_utilities(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    private, _team, _global_dir, _mounts, raw_mounts = _seed_workspace(tmp_path)
    monkeypatch.setenv("TINA_MOUNTS", json.dumps(raw_mounts))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")

    # Voice sandbox: allowed_tools=() exposes ZERO tools (including zero utility tools).
    sandbox_router = ToolRouter(work=private, allowed_tools=(), write_intent_text="")
    assert sandbox_router.tool_names == []

    # Normal writable router exposes 10 wiki tools + 2 utility tools (no Bash).
    router = ToolRouter(work=private, allowed_tools=("Read", "Write", "Edit"), write_intent_text="")
    expected = {
        "list_wiki", "search_wiki", "read_wiki", "list_entities", "get_backlinks",
        "create_wiki", "update_wiki", "patch_wiki", "move_wiki", "delete_wiki",
        "calculate", "current_datetime",
    }
    assert expected <= set(router.tool_names)
    assert "Bash" not in router.tool_names

    # Pure utility calls succeed without tainting external_taint or consuming write quota.
    calc_json, calc_ok, calc_sum = router.execute("calculate", {"expression": "12 * 15"})
    assert calc_ok is True
    assert json.loads(calc_json)["result"] == "180"
    assert calc_sum == "= 180"
    assert router.external_taint is False
    assert router.writes_used == 0

    dt_json, dt_ok, _dt_sum = router.execute("current_datetime", {"timezone": "UTC"})
    assert dt_ok is True
    assert json.loads(dt_json)["timezone"] == "UTC"
    assert router.external_taint is False

    # list_entities + get_backlinks + patch_wiki through ToolRouter.
    ent_json, ent_ok, ent_sum = router.execute("list_entities", {"entity_type": "person"})
    assert ent_ok is True and len(json.loads(ent_json)["entities"]) == 3
    assert "3 entities" in ent_sum

    bl_json, bl_ok, bl_sum = router.execute("get_backlinks", {"target": "Đình Quang"})
    assert bl_ok is True and json.loads(bl_json)["total"] == 4
    assert "4 backlinks" in bl_sum

    patch_json, patch_ok, patch_sum = router.execute(
        "patch_wiki",
        {
            "workspace": "personal",
            "path": "notes/draft.md",
            "old_text": "owner = Thanh Quang",
            "new_text": "owner = Kiến Quốc",
        },
    )
    assert patch_ok is True
    assert json.loads(patch_json)["replacements"] == 1
    assert "patched notes/draft.md" in patch_sum
    assert router.writes_used == 1
    assert any("patched `notes/draft.md`" in m for m in router.mutation_summaries)
    assert router.ops[-1] == {"label": "edit", "tool": "patch_wiki"}


def test_workspace_mcp_stdio_supports_all_pack1_tools(tmp_path: Path):
    private, _team, _global_dir, _mounts, raw_mounts = _seed_workspace(tmp_path)
    mounts_file = tmp_path / "mounts.json"
    mounts_file.write_text(json.dumps(raw_mounts), encoding="utf-8")

    selected = workspace_mcp.select_workspace_tools(("Read", "Write", "Edit"), read_only=False)
    assert {"list_entities", "get_backlinks", "patch_wiki", "calculate", "current_datetime"} <= set(selected)

    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
            "name": "list_entities", "arguments": {"entity_type": "person", "limit": 2},
        }},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {
            "name": "get_backlinks", "arguments": {"target": "DQ", "limit": 10},
        }},
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {
            "name": "patch_wiki", "arguments": {
                "workspace": "personal",
                "path": "notes/draft.md",
                "old_text": "status = draft",
                "new_text": "status = final",
                "replace_all": True,
            },
        }},
        {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {
            "name": "calculate", "arguments": {"expression": "250000 * 4"},
        }},
        {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {
            "name": "current_datetime", "arguments": {"timezone": "UTC"},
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

    ent = json.loads(by_id[1]["content"][0]["text"])
    assert by_id[1]["isError"] is False and ent["total_matched"] == 3 and len(ent["entities"]) == 2

    bl = json.loads(by_id[2]["content"][0]["text"])
    assert by_id[2]["isError"] is False and bl["total"] == 4

    patched = json.loads(by_id[3]["content"][0]["text"])
    assert by_id[3]["isError"] is False and patched["replacements"] == 2

    calc = json.loads(by_id[4]["content"][0]["text"])
    assert by_id[4]["isError"] is False and calc["result"] == "1000000"

    dt = json.loads(by_id[5]["content"][0]["text"])
    assert by_id[5]["isError"] is False and dt["timezone"] == "UTC"


def test_pack1_tool_schemas_sanitize_cleanly_for_gemini_and_bedrock(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    from llm.unified.transports.gemini import _gemini_tool_declaration

    private, _team, _global_dir, _mounts, raw_mounts = _seed_workspace(tmp_path)
    monkeypatch.setenv("TINA_MOUNTS", json.dumps(raw_mounts))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    router = ToolRouter(work=private, allowed_tools=("Read", "Write", "Edit"), write_intent_text="")

    decls = {s.name: _gemini_tool_declaration(s) for s in router.schemas}
    for name in ("patch_wiki", "list_entities", "get_backlinks", "calculate", "current_datetime"):
        assert name in decls
        params = decls[name].get("parameters")
        assert isinstance(params, dict) and params.get("type") == "object"
        assert isinstance(params.get("properties"), dict) and len(params["properties"]) >= 1
        assert "additionalProperties" not in params
    assert decls["patch_wiki"]["parameters"]["properties"]["replace_all"]["type"] == "boolean"
    assert decls["list_entities"]["parameters"]["properties"]["limit"]["type"] == "integer"
    assert decls["calculate"]["parameters"]["properties"]["add_days"]["type"] == "integer"


# ---------------------------------------------------------------------------
# 6. Adversarial Review Regression Tests (3 P0 + 11 P1 + 5 P2)
# ---------------------------------------------------------------------------


def test_p0_openai_responses_sets_strict_false_and_base_accepts_null_args(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    import httpx
    from llm.unified.transports.base import parse_tool_arguments
    from llm.unified.transports.openai_responses import OpenAIResponsesTransport
    from llm.unified.types import CanonicalMessage, TransportConfig

    private, _team, _global_dir, _mounts, raw_mounts = _seed_workspace(tmp_path)
    monkeypatch.setenv("TINA_MOUNTS", json.dumps(raw_mounts))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    router = ToolRouter(work=private, allowed_tools=("Read", "Write", "Edit"), write_intent_text="")

    captured_body: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured_body.update(json.loads(request.content.decode("utf-8")))
        sse = (
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n'
            'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n'
        )
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse.encode("utf-8"))

    transport = OpenAIResponsesTransport(http_transport=httpx.MockTransport(handler))
    cfg = TransportConfig(
        dialect="openai-responses",
        provider_label="openai",
        model="gpt-5-mini",
        base_url="https://api.openai.com/v1",
        api_key="sk-test",
    )
    list(transport.stream_step(
        cfg=cfg,
        system_blocks=["System"],
        messages=[CanonicalMessage(role="user", text="hi")],
        tools=router.schemas,
        deadline=1e12,
    ))
    sent_tools = {t["name"]: t for t in captured_body["tools"]}
    for name in ("patch_wiki", "list_entities", "get_backlinks", "calculate", "current_datetime"):
        assert name in sent_tools
        assert sent_tools[name]["strict"] is False

    assert parse_tool_arguments("null") == ({}, "")
    assert parse_tool_arguments("") == ({}, "")
    assert parse_tool_arguments("{}") == ({}, "")


def test_p0_calculate_blocks_oom_exponents_and_patch_wiki_blocks_memory_amplification(tmp_path: Path):
    private, _team, _global_dir, mounts, _raw = _seed_workspace(tmp_path)

    # P0 #2: Extreme negative/positive exponents must raise ValueError in O(1), never MemoryError.
    for expr in ("1e-99999999999999999", "1e-500000000", "(1e-10) ** 100", "1e1000"):
        with pytest.raises(ValueError):
            utility_tools.execute_utility_tool("calculate", {"expression": expr})

    # P0 #3: patch_wiki(replace_all=True) must reject projected size > MAX_BYTES BEFORE .replace().
    big_file = private / "notes" / "big.md"
    big_file.write_text("a" * 30_000 + "\n", encoding="utf-8")
    with pytest.raises(ValueError, match="size limit"):
        workspace_tools.execute_wiki_tool(
            mounts,
            "patch_wiki",
            {
                "workspace": "personal",
                "path": "notes/big.md",
                "old_text": "a",
                "new_text": "b" * 100_000,
                "replace_all": True,
            },
            "",
        )
    # Smaller new_text (<= MAX_BYTES) whose multiplied output exceeds MAX_BYTES must also be rejected cleanly.
    with pytest.raises(ValueError, match="size limit"):
        workspace_tools.execute_wiki_tool(
            mounts,
            "patch_wiki",
            {
                "workspace": "personal",
                "path": "notes/big.md",
                "old_text": "a",
                "new_text": "bb",
                "replace_all": True,
            },
            "",
        )


def test_p1_calculate_modulo_round_weak_llm_and_arithmetic_tz_isolation(monkeypatch: pytest.MonkeyPatch):
    # P1 #1: Modulo precision / impossible remainders rejected; valid floored div/mod matches Python.
    for bad_mod in ("5 % 3e-28", "1e24 % 0.00003", "(-1e-29) % 1", "(-1e-10) % 1e20"):
        with pytest.raises(ValueError):
            utility_tools.execute_utility_tool("calculate", {"expression": bad_mod})
    assert utility_tools.execute_utility_tool("calculate", {"expression": "-7 % 4"})["result"] == "1"
    assert utility_tools.execute_utility_tool("calculate", {"expression": "-7 // 4"})["result"] == "-2"

    # P1 #2: round() on valid large Decimals succeeds without InvalidOperation.
    assert utility_tools.execute_utility_tool("calculate", {"expression": "round(1e20, 10)"})["result"] == "100000000000000000000"
    assert utility_tools.execute_utility_tool("calculate", {"expression": "round(1e24, 5)"})["result"] == "1000000000000000000000000"
    assert utility_tools.execute_utility_tool(
        "calculate", {"expression": "round(123456789012345678 + 0.1234567895, 9)"}
    )["result"] == "123456789012345678.12345679"
    assert utility_tools.execute_utility_tool(
        "calculate", {"expression": "round(123456789012345678 + 0.123456789, 11)"}
    )["result"] == "123456789012345678.123456789"

    # P1 #3: Empty optional strings, whole-number floats, stringified ints, and non-dict guard.
    fixed_now = datetime(2026, 12, 17, 9, 30, 0, tzinfo=timezone.utc)
    assert utility_tools.execute_utility_tool(
        "calculate", {"expression": "100 + 200", "start_date": "", "end_date": ""}
    )["result"] == "300"
    assert utility_tools.execute_utility_tool(
        "calculate", {"start_date": "today", "end_date": "", "add_days": 5.0}, now=fixed_now
    )["result_date"] == "2026-12-22"
    assert utility_tools.execute_utility_tool(
        "calculate", {"start_date": "today", "add_days": "7", "timezone": "null"}, now=fixed_now
    )["result_date"] == "2026-12-24"
    with pytest.raises(ValueError):
        utility_tools.execute_utility_tool("calculate", ["not", "a", "dict"])

    # P1 #9: Pure arithmetic never fails on bad TINA_TIMEZONE.
    monkeypatch.setenv("TINA_TIMEZONE", "Invalid/Zone")
    assert utility_tools.execute_utility_tool("calculate", {"expression": "2 + 2"})["result"] == "4"


def test_p1_list_entities_across_folders_and_weak_llm_coercion(tmp_path: Path):
    private, _team, _global_dir, mounts, _raw = _seed_workspace(tmp_path)
    # Folder named 'custom' holding an entity with frontmatter type: person, while kg/entities/person/ also has index.md.
    (private / "kg" / "entities" / "person" / "index.md").write_text("# People\n", encoding="utf-8")
    (private / "kg" / "entities" / "custom").mkdir(parents=True)
    (private / "kg" / "entities" / "custom" / "extra.md").write_text(
        "---\ntype: person\nid: person-extra\ntitle: Extra Person\n---\n\n# Extra Person\n",
        encoding="utf-8",
    )

    res = workspace_tools.execute_wiki_tool(
        mounts,
        "list_entities",
        {"workspace": "personal", "entity_type": "person", "limit": 10.0},
        "",
    )
    titles = {e["title"] for e in res["entities"]}
    assert {"Jane Liu", "Extra Person"} <= titles

    # Direct caller passing None or stringified integer for limit works cleanly.
    res_none = workspace_tools.execute_wiki_tool(mounts, "list_entities", {"limit": None}, "")
    assert res_none["total_matched"] >= 7
    res_str = workspace_tools.execute_wiki_tool(mounts, "list_entities", {"limit": "2"}, "")
    assert len(res_str["entities"]) == 2


def test_p1_get_backlinks_no_alias_contamination_cross_workspace_and_link_precision(tmp_path: Path):
    private, team, _global_dir, mounts, _raw = _seed_workspace(tmp_path)

    # P1 #5: Shared alias 'AS' must NOT transitively contaminate Alice Smith with AS Corp.
    (private / "kg" / "entities" / "person" / "alice-smith.md").write_text(
        "---\ntype: person\nid: person-alice-smith\ntitle: Alice Smith\naliases:\n  - AS\n---\n\n# Alice Smith\n",
        encoding="utf-8",
    )
    (private / "kg" / "entities" / "company").mkdir(parents=True, exist_ok=True)
    (private / "kg" / "entities" / "company" / "as-corp.md").write_text(
        "---\ntype: company\nid: company-as-corp\ntitle: AS Corp\naliases:\n  - AS\n---\n\n# AS Corp\nFounded by [[Alice Smith]].\n",
        encoding="utf-8",
    )
    (private / "notes" / "corp-note.md").write_text("# Corp Note\nPartnered with [[AS Corp]].\n", encoding="utf-8")

    alice_bl = workspace_tools.execute_wiki_tool(
        mounts, "get_backlinks", {"target": "kg/entities/person/alice-smith.md"}, ""
    )
    alice_paths = {b["path"] for b in alice_bl["backlinks"]}
    assert "kg/entities/company/as-corp.md" in alice_paths
    assert "notes/corp-note.md" not in alice_paths

    # P1 #6: workspace-filtered backlinks still resolve target entity metadata from other authorized mounts.
    cross_ws = workspace_tools.execute_wiki_tool(
        mounts,
        "get_backlinks",
        {"target": "kg/entities/meeting/brief-row-48.md", "workspace": "team-alpha"},
        "",
    )
    assert any(b["path"] == "kg/entities/person/kien-quoc.md" for b in cross_ws["backlinks"])

    # P1 #7 + P2: Uppercase URLs ignored, code blocks ignored, #anchors + ../ + link titles matched, unrelated stems ignored.
    (private / "docs").mkdir(parents=True, exist_ok=True)
    (private / "docs" / "archive").mkdir(parents=True, exist_ok=True)
    (private / "docs" / "archive" / "jane-liu.md").write_text("# Old Archive\n", encoding="utf-8")
    (private / "notes" / "edge-links.md").write_text(
        "---\n---\n"
        "# Edge Links\n"
        "Anchor: [[Jane Liu#Contact Info]].\n"
        "Relative with title: [Jane](../kg/entities/person/jane-liu.md \"Profile\").\n"
        "---\nFooter.\n",
        encoding="utf-8",
    )
    (private / "notes" / "false-positives.md").write_text(
        "# False Positives\n"
        "External uppercase: [Ex](HTTPS://openai.com/jane-liu.md) and [FTP](ftp://host/jane-liu.md).\n"
        "Different path same stem: [Old](../docs/archive/jane-liu.md).\n"
        "Inline code: `[[Jane Liu]]`.\n"
        "```\n[[Jane Liu]]\n```\n",
        encoding="utf-8",
    )

    jane_bl = workspace_tools.execute_wiki_tool(
        mounts, "get_backlinks", {"target": "kg/entities/person/jane-liu.md", "workspace": "personal"}, ""
    )
    jane_paths = {b["path"] for b in jane_bl["backlinks"]}
    assert "notes/edge-links.md" in jane_paths
    assert "notes/false-positives.md" not in jane_paths


def test_p1_frontmatter_strict_delimiter_crlf_preservation_and_fit_total(tmp_path: Path):
    private, _team, _global_dir, mounts, _raw = _seed_workspace(tmp_path)
    jane_path = private / "kg" / "entities" / "person" / "jane-liu.md"
    before = jane_path.read_text(encoding="utf-8")

    # P1 #8: Corrupting closing '---' into '--- # Heading' or '----' must be rejected.
    for bad_closing in ("--- # Jane Liu", "----"):
        with pytest.raises(ValueError, match="Invalid entity frontmatter"):
            workspace_tools.execute_wiki_tool(
                mounts,
                "patch_wiki",
                {
                    "workspace": "personal",
                    "path": "kg/entities/person/jane-liu.md",
                    "old_text": "aliases:\n  - JL\n  - Jane\n---",
                    "new_text": f"aliases:\n  - JL\n  - Jane\n{bad_closing}",
                },
                "",
            )
    assert jane_path.read_text(encoding="utf-8") == before

    # P2: Pure CRLF file keeps CRLF after patch_wiki.
    crlf_file = private / "notes" / "windows.md"
    crlf_file.write_bytes(b"# Win\r\nstatus: open\r\n")
    workspace_tools.execute_wiki_tool(
        mounts,
        "patch_wiki",
        {"workspace": "personal", "path": "notes/windows.md", "old_text": "status: open", "new_text": "status: closed"},
        "",
    )
    assert crlf_file.read_bytes() == b"# Win\r\nstatus: closed\r\n"

    # P2: fit_tool_result keeps total consistent with trimmed backlinks length.
    big_bl = {
        "target": "Jane",
        "total": 40,
        "backlinks": [{"path": f"notes/n-{i}.md", "snippet": "x" * 80} for i in range(40)],
        "truncated": False,
    }
    trimmed, _size, _exc = workspace_tools.fit_tool_result(big_bl, 1200)
    assert trimmed["total"] == len(trimmed["backlinks"])


def test_p1_p2_prompt_gating_mcp_is_error_plural_summary_and_workspace_reader(tmp_path: Path):
    from control_plane.workspace_reader import WorkspaceReader, _tool_op
    from llm.unified.prompt import build_turn_prompts

    private, _team, _global_dir, mounts, raw_mounts = _seed_workspace(tmp_path)

    # P1 #10 & P2 #1: Empty mounts with utility tools only -> no workspace rules, yes utility + tz rules.
    sys_blocks, _, _, _ = build_turn_prompts(
        private,
        "<!--tina:user-input-below-->hello",
        mounts={},
        tool_names=["calculate", "current_datetime"],
        has_reach=False,
        read_only=True,
    )
    combined = "\n".join(sys_blocks)
    assert "without calling list_wiki/search_wiki/list_entities" in combined
    assert "Workspace tool rules:" not in combined
    assert "Utility tool rules:" in combined
    assert '<schedule tz="...">' in combined

    # P1 #11: Invalid wiki args in workspace_mcp.handle() return isError=True (never protocol exception).
    res = workspace_mcp.handle(
        {"method": "tools/call", "params": {"name": "patch_wiki", "arguments": {"workspace": "personal"}}},
        mounts,
        (*workspace_mcp.READ_TOOLS, *workspace_mcp.WRITE_TOOLS),
        state={"writes": 0},
    )
    assert res["isError"] is True
    assert "Missing required argument" in res["content"][0]["text"]

    # P1 #11: workspace_reader._tool_op matches ToolRouter for Pack 1 tools + Claude JSONL preserves tool name.
    assert _tool_op("patch_wiki") == {"label": "edit"}
    assert _tool_op("mcp__tina-workspace__patch_wiki") == {"label": "edit"}
    assert _tool_op("get_backlinks") == {"label": "search"}
    assert _tool_op("list_entities") == {"label": "read"}
    assert _tool_op("reach_web_search") == {"label": "web"}

    # Verify Claude JSONL history includes "tool" on ops entries.
    sys_root = tmp_path / ".system" / "u_pack1"
    (sys_root / ".claude" / "sessions").mkdir(parents=True)
    (sys_root / ".claude" / "projects" / "ws").mkdir(parents=True)
    (sys_root / ".claude" / "sessions" / "s1.session").write_text("claude-sid-1", encoding="utf-8")
    (sys_root / ".claude" / "projects" / "ws" / "claude-sid-1.jsonl").write_text(
        json.dumps({"type": "user", "message": {"role": "user", "content": "Patch note"}}) + "\n"
        + json.dumps({
            "type": "assistant",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "tool_use", "id": "t1", "name": "mcp__tina-workspace__patch_wiki", "input": {"path": "notes/a.md"}},
                    {"type": "tool_use", "id": "t2", "name": "mcp__tina-workspace__get_backlinks", "input": {"target": "Jane"}},
                    {"type": "text", "text": "Done."},
                ],
            },
        }) + "\n",
        encoding="utf-8",
    )
    turns = WorkspaceReader(str(tmp_path)).history("u_pack1", "s1")
    assert turns[1]["ops"] == [
        {"label": "edit", "tool": "mcp__tina-workspace__patch_wiki"},
        {"label": "search", "tool": "mcp__tina-workspace__get_backlinks"},
    ]

    # P2: Pluralization in ToolRouter._summarize.
    assert ToolRouter._summarize("patch_wiki", {"patched": "notes/a.md", "replacements": 1}, True) == "patched notes/a.md (1 edit)"
    assert ToolRouter._summarize("patch_wiki", {"patched": "notes/a.md", "replacements": 3}, True) == "patched notes/a.md (3 edits)"


