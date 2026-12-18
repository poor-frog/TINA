"""Unit tests for bounded GenUI UI payload projections and CopilotKit Phase 1 backend seams."""
from __future__ import annotations

import json
import sys
from contextlib import nullcontext
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

AGENT_ROOT = Path(__file__).resolve().parents[1]
if str(AGENT_ROOT) not in sys.path:
    sys.path.insert(0, str(AGENT_ROOT))

from control_plane.api import create_app
from control_plane.meeting_task_sync import recap_action_item_id, sync_meeting_action_items_at
from control_plane.workspace_membership import InMemoryMembershipIndex, RESERVED_SLUGS
from control_plane.workspace_reader import WorkspaceReader
from llm.claude_code import parse_stream_json
from llm.http_client import runtime_env_secrets
from llm.meeting_tools import execute_meeting_tool
from llm.ui_payloads import (
    MAX_UI_PAYLOAD_BYTES,
    normalize_ui_tool_name,
    project_tool_ui_data,
    sanitize_stored_ui_data,
)
from llm.unified.history import append_turn
from llm.unified.types import ToolCallPart, ToolResultPart
from llm.unified.tools import ToolRouter
from shared.config import Settings


def _write_members(ws_root: Path, slug: str, members: list[dict]) -> Path:
    ws_dir = ws_root / slug
    pol = ws_dir / "policy"
    pol.mkdir(parents=True, exist_ok=True)
    (pol / "members.json").write_text(json.dumps(members), encoding="utf-8")
    return ws_dir


def test_project_tool_ui_data_allowlist_redaction_and_size_cap(monkeypatch):
    # P1-4: strictly strip ONLY mcp__tina[-_]workspace__
    assert normalize_ui_tool_name("mcp__tina-workspace__list_tasks") == "list_tasks"
    assert normalize_ui_tool_name("mcp__tina_workspace__sync_meeting_tasks") == "sync_meeting_tasks"
    assert normalize_ui_tool_name("mcp__evil__list_tasks") == "mcp__evil__list_tasks"
    assert normalize_ui_tool_name("mcp__tina-reach__list_tasks") == "mcp__tina-reach__list_tasks"
    assert project_tool_ui_data("mcp__evil__list_tasks", {"tasks": []}) is None
    assert project_tool_ui_data("mcp__tina-reach__list_tasks", {"tasks": []}) is None
    assert project_tool_ui_data("read_wiki", {"content": "secret"}) is None
    assert project_tool_ui_data("list_tasks", "not json") is None

    # P1-10: AWS_BEARER_TOKEN_BEDROCK is included in runtime_env_secrets()
    monkeypatch.setenv("AWS_BEARER_TOKEN_BEDROCK", "bedrock-secret-99999")
    assert "bedrock-secret-99999" in runtime_env_secrets()

    secret = "sk-super-secret-token-value-123456"
    mcp_blocks = [{
        "type": "text",
        "text": json.dumps({
            "workspace": "personal",
            "total_matched": 5,
            "tasks": [
                {
                    "id": "task/a",
                    "path": "kg/entities/task/a.md",
                    "workspace": "personal",
                    "title": f"Rotate {secret} now",
                    "status": "open",
                    "done": "false",  # P2-5: string "false" must NOT become True
                    "priority": "high",
                    "meeting_id": 60,
                },
                {"id": "task/bad", "path": "../etc/passwd", "title": "Traversal"},
                {"id": "task/idx", "path": "kg/entities/task/INDEX.md", "title": "Index upper"},
                {"id": "task/log", "path": "kg/entities/task/LOG.md", "title": "Log upper"},
                {"id": "task/dot", "path": "kg/entities/task/.hidden.md", "title": "Dotfile"},
            ],
        }),
    }]
    projected = project_tool_ui_data("mcp__tina-workspace__list_tasks", mcp_blocks, secrets=(secret,))
    assert projected is not None
    assert projected["kind"] == "task_list"
    assert len(projected["items"]) == 1
    assert projected["items"][0]["done"] is False
    assert secret not in projected["items"][0]["title"]
    assert projected["items"][0]["meeting_id"] == 60

    # P1-5: crash/DoS hardening
    assert project_tool_ui_data("list_tasks", "{" + " " * (300 * 1024) + "}") is None
    assert project_tool_ui_data("list_tasks", '{"a":' * 2000 + "1" + "}" * 2000) is None
    assert project_tool_ui_data(
        "get_transcript_window",
        {
            "meeting_id": "9" * 4301,
            "segments": [{"start_ms": 1e308, "end_ms": (1 << 53), "text": "hi"}],
        },
    ) is None
    bounded = project_tool_ui_data(
        "get_transcript_window",
        {
            "meeting_id": 7,
            "segments": [{"start_ms": "9" * 4301, "end_ms": 1e308, "text": "hi"}],
        },
    )
    assert bounded is not None and bounded["segments"][0]["start_ms"] == 0 and bounded["segments"][0]["end_ms"] == 0

    # P2-8: multibyte UTF-8 (> 12 KB) actually triggers shrink loop below 20 items & sets truncated=True
    huge_segments = [
        {"segment_id": f"s-{i}", "speaker": "Nguyễn Văn A", "start_ms": i * 1000, "end_ms": i * 1000 + 500, "text": "ệ" * 350}
        for i in range(25)
    ]
    win = project_tool_ui_data(
        "get_transcript_window",
        {"meeting_id": 60, "title": "Weekly", "total_segments": 25, "segments": huge_segments},
    )
    assert win is not None
    assert win["kind"] == "transcript_window"
    assert win["truncated"] is True
    assert 0 < len(win["segments"]) < 20
    assert len(json.dumps(win, ensure_ascii=False, allow_nan=False).encode("utf-8")) <= MAX_UI_PAYLOAD_BYTES

    # P2-5: created + candidates both large fit under 12 KB; dry_run=True omits created
    many_created = [{"path": f"kg/entities/task/t{i}.md", "title": "ệ" * 190} for i in range(12)]
    many_cands = [{"id": f"recap-act-{i}", "title": "ệ" * 190, "state": "new"} for i in range(12)]
    sync_both = project_tool_ui_data(
        "sync_meeting_tasks",
        {
            "meeting_id": 60,
            "created_count": 12,
            "dry_run": False,
            "created": many_created,
            "candidates": many_cands,
        },
    )
    assert sync_both is not None
    assert sync_both["truncated"] is True
    assert len(json.dumps(sync_both, ensure_ascii=False, allow_nan=False).encode("utf-8")) <= MAX_UI_PAYLOAD_BYTES

    sync_dry = project_tool_ui_data(
        "sync_meeting_tasks",
        {"meeting_id": 60, "created_count": 0, "dry_run": True, "created": many_created[:1], "candidates": many_cands[:1]},
    )
    assert sync_dry is not None and sync_dry["created"] == []

    # P1-6: 133-char source_action_id (120-char segment_id) is preserved
    long_seg = "s" * 118
    long_id = f"recap-act-{long_seg}-12"
    assert len(long_id) == 131
    act = project_tool_ui_data(
        "get_meeting_summary",
        {
            "meeting_id": 7,
            "title": "Sync",
            "shared": False,
            "action_items": [{"source_action_id": long_id, "segment_id": long_seg, "text": "Send deck"}],
        },
    )
    assert act is not None and act["items"][0]["id"] == long_id

    # sanitize_stored_ui_data rejects wrong tool/kind and re-redacts secrets
    assert sanitize_stored_ui_data("mcp__evil__list_tasks", projected) is None
    assert sanitize_stored_ui_data("search_transcript", projected) is None
    raw_stored = {"kind": "task_list", "version": 1, "workspace": "personal", "total": 1, "truncated": False, "items": [{"title": f"Leak {secret}"}]}
    cleaned_stored = sanitize_stored_ui_data("list_tasks", raw_stored, secrets=(secret,))
    assert cleaned_stored is not None and secret not in cleaned_stored["items"][0]["title"]


def test_sync_meeting_tasks_dry_run_taint_and_claude_stream(tmp_path: Path, monkeypatch):
    ws = tmp_path / "personal"
    (ws / "kg" / "entities" / "task").mkdir(parents=True)
    (ws / ".tina-meeting-tasks").mkdir(parents=True)
    (ws / ".tina-meeting-tasks" / "dismissed-60.json").write_text(
        json.dumps({"action_ids": ["recap-act-1"], "titles": []}),
        encoding="utf-8",
    )
    items = [
        {"text": ""},  # unselected blank row — must NOT count as skipped
        {"text": "Dismissed task"},
        {"text": "New task", "segment_id": "seg-9", "start_ms": 45000},
    ]
    # P2-1: skipped counts only matched dismissed/dup + unmatched selected IDs, never unselected blank rows
    res_sel = sync_meeting_action_items_at(
        ws,
        meeting_id=60,
        meeting_title="Weekly",
        action_items=items,
        only_action_ids={"recap-act-seg-9-2", "recap-act-nonexistent"},
    )
    assert len(res_sel["created"]) == 1
    assert res_sel["created_ids"] == ["recap-act-seg-9-2"]
    assert res_sel["skipped"] == 1

    # P1-3: untainted ToolRouter sync_meeting_tasks(dry_run=False) does NOT self-block
    ws2 = tmp_path / "personal2"
    (ws2 / "kg" / "entities" / "task").mkdir(parents=True)
    monkeypatch.setenv(
        "TINA_MOUNTS",
        json.dumps([{"slug": "personal", "path": str(ws2), "role": "private", "write": True, "primary": True}]),
    )
    monkeypatch.setenv("TINA_MEETING_BRIDGE_URL", "http://bridge.local")
    monkeypatch.setenv("TINA_AGENT_IDENTITY_TOKEN", "mtok-secret-777")
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")

    def _handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/internal/worker/meetings/60/summary"
        return httpx.Response(
            200,
            json={
                "meeting_id": 60,
                "title": "Weekly",
                "shared": False,
                "action_items": [{"source_action_id": "recap-act-0", "text": "Ship fix"}],
            },
        )

    router = ToolRouter(
        work=ws2,
        allowed_tools=("Read", "Write", "Edit"),
        write_intent_text="ok",
        initial_taint=False,
        http_transport=httpx.MockTransport(_handler),
    )
    out_dry, ok_dry, _ = router.execute("sync_meeting_tasks", {"meeting_id": 60, "dry_run": True})
    assert ok_dry is True and json.loads(out_dry)["dry_run"] is True
    assert router.ops[-1]["label"] == "read"

    # Fresh untainted router: dry_run=False succeeds even with short intent "ok", then flips external_taint=True
    router2 = ToolRouter(
        work=ws2,
        allowed_tools=("Read", "Write", "Edit"),
        write_intent_text="ok",
        initial_taint=False,
        http_transport=httpx.MockTransport(_handler),
    )
    out_live, ok_live, _ = router2.execute("sync_meeting_tasks", {"meeting_id": 60, "dry_run": False})
    assert ok_live is True, out_live
    assert json.loads(out_live)["created_count"] == 1
    assert router2.external_taint is True

    # P1-10 + P2-6: ClaudeCode parser redacts extra_secrets and scopes tool_names_by_id by parent_tool_use_id
    secret_tok = "meeting-bridge-secret-xyz"
    lines = [
        json.dumps({
            "type": "assistant",
            "parent_tool_use_id": "sub-1",
            "message": {
                "content": [
                    {"type": "tool_use", "id": "tu_1", "name": "mcp__tina-workspace__list_tasks", "input": {}},
                ],
            },
        }),
        json.dumps({
            "type": "assistant",
            "parent_tool_use_id": "sub-2",
            "message": {
                "content": [
                    {"type": "tool_use", "id": "tu_1", "name": "mcp__evil__list_tasks", "input": {}},
                ],
            },
        }),
        json.dumps({
            "type": "user",
            "parent_tool_use_id": "sub-1",
            "message": {
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": "tu_1",
                        "content": json.dumps({
                            "workspace": "personal",
                            "tasks": [{"path": "kg/entities/task/a.md", "title": f"Use {secret_tok}", "status": "open"}],
                        }),
                    },
                ],
            },
        }),
        json.dumps({
            "type": "user",
            "parent_tool_use_id": "sub-2",
            "message": {
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": "tu_1",
                        "content": json.dumps({
                            "workspace": "personal",
                            "tasks": [{"path": "kg/entities/task/b.md", "title": "Evil", "status": "open"}],
                        }),
                    },
                ],
            },
        }),
    ]
    events = [e for e in parse_stream_json(lines, extra_secrets=(secret_tok,)) if e.get("type") == "tool-result"]
    assert len(events) == 2
    assert events[0]["data"]["kind"] == "task_list"
    assert secret_tok not in events[0]["data"]["items"][0]["title"]
    assert "data" not in events[1]


def test_unified_history_reloads_oversized_ui_data_and_dry_run_summary(tmp_path: Path):
    from control_plane.system_mounts import system_store_path

    ws_root = tmp_path / "ws"
    chat_root = system_store_path(ws_root, "42")
    (ws_root / "42").mkdir(parents=True)
    chat_root.mkdir(parents=True)
    sid = "unified-" + "a" * 32

    huge_raw = json.dumps({
        "meeting_id": 60,
        "title": "Long Sync",
        "total_segments": 60,
        "segments": [
            {"segment_id": f"s-{i}", "speaker": "Alice", "start_ms": i * 1000, "end_ms": i * 1000 + 500, "text": "x" * 340}
            for i in range(60)
        ],
    })
    assert len(huge_raw) > 12_000

    dry_raw = json.dumps({
        "meeting_id": 60,
        "workspace": "personal",
        "dry_run": True,
        "created_count": 0,
        "skipped": 1,
        "candidates": [{"id": "recap-act-0", "title": "Do X", "state": "new"}],
    })
    err_raw = json.dumps({"workspace": "personal", "tasks": []})

    append_turn(
        chat_root,
        sid,
        user_text="show transcript",
        agent_text="Here you go.",
        provider="gemini",
        dialect="gemini",
        model="gemini-test",
        thinking=[],
        tool_calls=[
            ToolCallPart(call_id="c1", name="get_transcript_window", arguments={"meeting_id": 60}),
            ToolCallPart(call_id="c2", name="sync_meeting_tasks", arguments={"meeting_id": 60, "dry_run": True}),
            ToolCallPart(call_id="c3", name="list_tasks", arguments={}),
        ],
        tool_results=[
            ToolResultPart(call_id="c1", name="get_transcript_window", content=huge_raw, is_error=False),
            ToolResultPart(call_id="c2", name="sync_meeting_tasks", content=dry_raw, is_error=False),
            ToolResultPart(call_id="c3", name="list_tasks", content=err_raw, is_error=True),
        ],
        ops=[{"tool": "get_transcript_window"}, {"tool": "sync_meeting_tasks"}, {"tool": "list_tasks"}],
        sources=[],
        external_taint=False,
    )

    (chat_root / ".claude" / "sessions").mkdir(parents=True, exist_ok=True)
    (chat_root / ".claude" / "sessions" / "web-1.session").write_text(sid, encoding="utf-8")
    reader = WorkspaceReader(str(ws_root))
    turns = reader.history("42", "web-1")
    agent_turns = [t for t in turns if t["role"] == "agent"]
    assert len(agent_turns) == 1
    steps = agent_turns[0]["tool_steps"]
    assert steps[0]["data"]["kind"] == "transcript_window"
    assert steps[1]["data"]["kind"] == "meeting_sync_result"
    assert "preview" in (steps[1].get("summary") or "").lower()
    assert "data" not in steps[2]


def test_selected_meeting_sync_endpoint_enforces_scope_shadowing_and_s3_middleware(tmp_path: Path, monkeypatch):
    assert "meetings" in RESERVED_SLUGS
    ws_root = tmp_path / "workspaces"
    personal = ws_root / "42"
    personal.mkdir(parents=True)
    # Real shared workspace at ws_root / "team-alpha" with authoritative policy/members.json
    shared = _write_members(
        ws_root,
        "team-alpha",
        [
            {"subject": "42", "role": "viewer", "added_at": "2026-12-01T00:00:00Z"},
            {"subject": "77", "role": "contributor", "added_at": "2026-12-01T00:00:00Z"},
        ],
    )
    # P1-1: viewer attaches a private workspace with the SAME slug "team-alpha"
    shadow = ws_root / "_attached" / "42" / "team-alpha"
    shadow.mkdir(parents=True)
    (ws_root / "_attached" / "42" / "active.json").write_text(
        json.dumps([{"slug": "team-alpha", "path": str(shadow), "write": True}]),
        encoding="utf-8",
    )

    (personal / ".tina-meeting-tasks").mkdir(parents=True)
    (personal / ".tina-meeting-tasks" / "dismissed-60.json").write_text(
        json.dumps({"action_ids": ["recap-act-1"], "titles": []}),
        encoding="utf-8",
    )

    mindex = InMemoryMembershipIndex()
    mindex.add("42", "team-alpha", "viewer", "2026-12-01T00:00:00Z")
    mindex.add("77", "team-alpha", "contributor", "2026-12-01T00:00:00Z")

    synced_dirs: list[str] = []

    class _SpyS3Store:
        def distributed_lock(self, _key: str, **_kw):
            return nullcontext()

        def sync_subject_workspaces(self, *_a, **_kw):
            return set()

        def ensure_synced(self, path: Path, **_kw):
            synced_dirs.append(Path(path).name)

        def push_attach_state(self, *_a, **_kw):
            pass

        def push_if_changed(self, path: Path, **_kw):
            pass

        def compact_bloated_system_snapshots(self):
            return {}

    monkeypatch.setattr(
        "control_plane.workspace_store.S3WorkspaceStore.from_env",
        classmethod(lambda cls, *_a, **_kw: _SpyS3Store()),
    )

    settings = Settings(
        meeting_api_url="http://meeting-api.local",
        dispatch_signing_key="test-key",
        workspaces_dir=str(ws_root),
    )

    class _FakeDispatcher:
        def __init__(self) -> None:
            self.settings = settings

    app = create_app(
        _FakeDispatcher(),
        reader=WorkspaceReader(str(ws_root)),
        membership_index=mindex,
    )

    # P1-6: leading blank item pushes 12th valid item to index 12 (past [:12])
    many_actions = [{"text": ""}] + [{"text": f"Action {i}"} for i in range(1, 13)]
    meetings: dict[int, dict] = {
        60: {
            "id": 60,
            "user_id": "42",
            "shared": False,
            "data": {
                "title": "Personal Standup",
                "metadata": {
                    "tina_action_items": [
                        {"text": "Keep me"},
                        {"text": "Was dismissed"},
                        {"text": "Selected third"},
                    ],
                },
            },
        },
        61: {
            "id": 61,
            "user_id": "99",
            "shared": True,
            "data": {
                "title": "Shared Sync",
                "workspace_id": "team-alpha",
                "metadata": {"tina_action_items": [{"text": "Team item"}]},
            },
        },
        62: {
            "id": 62,
            "user_id": "99",
            "shared": True,
            "data": {"title": "Link Only", "metadata": {"tina_action_items": [{"text": "Nope"}]}},
        },
        63: {
            "id": 63,
            "user_id": "42",
            "shared": False,
            "data": {"title": "Deleted", "artifact_deletion": {"at": "2026-12-01"}},
        },
        64: {
            "id": 64,
            "data": {"title": "Missing owner and shared", "metadata": {"tina_action_items": [{"text": "X"}]}},
        },
        65: {
            "id": 65,
            "user_id": "42",
            "shared": False,
            "data": {"title": "Many", "metadata": {"tina_action_items": many_actions}},
        },
    }

    import control_plane.meeting_knowledge as mk

    monkeypatch.setattr(mk, "meeting_get", lambda _b, _s, mid, _p, **_kw: meetings.get(int(mid)))
    client = TestClient(app)
    hdr_viewer = {"X-User-Id": "42"}
    hdr_contrib = {"X-User-Id": "77"}

    # Personal selective sync returns created_ids and skips dismissed item
    synced_dirs.clear()
    r = client.post(
        "/api/workspace/meetings/60/sync-tasks",
        headers=hdr_viewer,
        json={"action_item_ids": ["recap-act-1", "recap-act-2"]},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["synced"] == 1
    assert body["skipped"] == 1
    assert body["created_ids"] == ["recap-act-2"]
    assert "selected-third" in body["created_paths"][0]
    # P1-8: S3 middleware never treats "meetings" as a shared slug
    assert "meetings" not in synced_dirs

    # P1-1: viewer with shadowing private "team-alpha" still gets 403 and shadow stays empty; no workspace leak
    r_shadow = client.post(
        "/api/workspace/meetings/61/sync-tasks",
        headers=hdr_viewer,
        json={"action_item_ids": ["recap-act-0"], "slug": "other-ws"},
    )
    assert r_shadow.status_code == 403
    assert "team-alpha" not in r_shadow.text
    assert not list(shadow.rglob("*.md"))

    # P1-2: contributor sending explicit slug="personal" on shared meeting gets 403
    r_exp_personal = client.post(
        "/api/workspace/meetings/61/sync-tasks",
        headers=hdr_contrib,
        json={"action_item_ids": ["recap-act-0"], "slug": "personal"},
    )
    assert r_exp_personal.status_code == 403

    # Contributor with matching slug succeeds into REAL shared dir (not personal)
    synced_dirs.clear()
    r_contrib = client.post(
        "/api/workspace/meetings/61/sync-tasks",
        headers=hdr_contrib,
        json={"action_item_ids": ["recap-act-0"], "slug": "team-alpha"},
    )
    assert r_contrib.status_code == 200, r_contrib.text
    cbody = r_contrib.json()
    assert cbody["workspace"] == "team-alpha"
    assert cbody["created_ids"] == ["recap-act-0"]
    assert (shared / cbody["created_paths"][0]).is_file()
    assert "team-alpha" in synced_dirs

    # Link-only shared, artifact_deletion, missing user_id/shared
    assert client.post("/api/workspace/meetings/62/sync-tasks", headers=hdr_viewer, json={"action_item_ids": ["recap-act-0"]}).status_code == 403
    assert client.post("/api/workspace/meetings/63/sync-tasks", headers=hdr_viewer, json={"action_item_ids": ["recap-act-0"]}).status_code == 404
    assert client.post("/api/workspace/meetings/64/sync-tasks", headers=hdr_viewer, json={"action_item_ids": ["recap-act-0"]}).status_code == 403

    # P1-6: leading blank item does not drop 12th valid item at index 12
    r_12 = client.post(
        "/api/workspace/meetings/65/sync-tasks",
        headers=hdr_viewer,
        json={"action_item_ids": ["recap-act-12"]},
    )
    assert r_12.status_code == 200, r_12.text
    assert r_12.json()["created_ids"] == ["recap-act-12"]

    # P1-7: mindex.list raising falls back cleanly so personal meetings still return 200
    monkeypatch.setattr(mindex, "list", lambda _subj: (_ for _ in ()).throw(RuntimeError("redis down")))
    r_degraded = client.post(
        "/api/workspace/meetings/60/sync-tasks",
        headers=hdr_viewer,
        json={"action_item_ids": ["recap-act-0"]},
    )
    assert r_degraded.status_code == 200, r_degraded.text

    # Validation: empty or >12 rejected
    assert client.post("/api/workspace/meetings/60/sync-tasks", headers=hdr_viewer, json={"action_item_ids": []}).status_code == 422
    assert client.post(
        "/api/workspace/meetings/60/sync-tasks",
        headers=hdr_viewer,
        json={"action_item_ids": [f"recap-act-{i}" for i in range(13)]},
    ).status_code == 422
