"""Tests for automatic idempotent sync of meeting action items into kg/entities/task/*.md."""
from __future__ import annotations

import hashlib
import json

from fastapi.testclient import TestClient

from control_plane import api as agent_api
from control_plane import local_completion, meeting_knowledge
from control_plane.dispatch import Dispatcher
from control_plane.meeting_task_sync import (
    recap_action_item_id,
    record_dismissed_meeting_task,
    sync_meeting_action_items_at,
    sync_meeting_action_items_to_workspace,
)
from control_plane.workspace_reader import WorkspaceReader
from shared.adapters import parse_entity
from shared.config import load_settings
from shared.meeting_knowledge import PREFIX


class _FakeRuntime:
    def spawn(self, workload_id, profile, env):
        return workload_id

    def await_done(self, workload_id, timeout_sec=0.0):
        return "completed"


class _FakeIdentity:
    def mint(self, subject, launcher, workspaces, tools):
        return "tok"


class _FakeStreamReader:
    def read(self, unit_id, resume="0-0"):
        return iter(())


def test_sync_meeting_action_items_is_idempotent_and_respects_tombstones(tmp_path):
    base = tmp_path / "2"
    base.mkdir()
    actions = [
        {"text": "Gửi báo cáo: Q4 trước thứ Sáu", "owner": "Quang Thanh", "due": "2026-12-12", "segment_id": "seg-4", "start_ms": 42000},
        {"text": "Rà soát chi phí API", "owner": "Lan", "segment_id": "seg-9"},
    ]

    first = sync_meeting_action_items_at(
        base,
        meeting_id=60,
        meeting_title="Weekly TINA Review",
        action_items=actions,
    )
    assert len(first["created"]) == 2
    assert first["skipped"] == 0

    task_files = sorted((base / "kg/entities/task").glob("meeting-60-*.md"))
    assert len(task_files) == 2

    # Check YAML frontmatter & transcript jump link
    fm0, body0 = parse_entity((base / first["created"][0]).read_text(encoding="utf-8"))
    assert fm0["type"] == "task"
    assert fm0["title"] == "Gửi báo cáo: Q4 trước thứ Sáu"
    assert fm0["status"] == "open"
    assert fm0["meeting_id"] == 60
    assert fm0["meeting_title"] == "Weekly TINA Review"
    assert fm0["source_action_id"] == recap_action_item_id(actions[0], 0)
    assert fm0["assignee"] == "Quang Thanh"
    assert fm0["due"] == "2026-12-12"
    assert fm0["segment_id"] == "seg-4"
    assert fm0["start_ms"] == 42000
    assert "/meetings/60?segment=seg-4" in body0

    # Mark first task done manually -> re-sync must NOT duplicate or overwrite status!
    first_path = base / first["created"][0]
    first_path.write_text(first_path.read_text(encoding="utf-8").replace("status: open", "status: done"), encoding="utf-8")

    second = sync_meeting_action_items_at(
        base,
        meeting_id=60,
        meeting_title="Weekly TINA Review",
        action_items=actions,
    )
    assert second["created"] == []
    assert second["skipped"] == 2
    assert "status: done" in first_path.read_text(encoding="utf-8")

    # Delete second task + record tombstone -> re-sync must NEVER resurrect it!
    second_path = base / first["created"][1]
    fm1, _ = parse_entity(second_path.read_text(encoding="utf-8"))
    record_dismissed_meeting_task(base, fm1)
    second_path.unlink()

    third = sync_meeting_action_items_at(
        base,
        meeting_id=60,
        meeting_title="Weekly TINA Review",
        action_items=actions,
    )
    assert third["created"] == []
    assert not second_path.exists()


def test_shared_workspace_meeting_never_leaks_into_personal_workspace(tmp_path):
    wsr = WorkspaceReader(str(tmp_path))
    (tmp_path / "2").mkdir()
    (tmp_path / "eng-secret").mkdir()
    # Subject 2 is NOT a member of eng-secret -> sync must skip, NOT write to personal tmp_path/2!
    res = sync_meeting_action_items_to_workspace(
        wsr,
        "2",
        meeting_id=77,
        meeting_title="Secret Eng Sync",
        workspace_id="eng-secret",
        action_items=[{"text": "Rotate prod keys", "segment_id": "s1"}],
    )
    assert res["created"] == []
    assert not (tmp_path / "2" / "kg/entities/task").exists()
    assert not (tmp_path / "eng-secret" / "kg/entities/task").exists()

    # Reserved / invalid shared slugs must also refuse cleanly without falling back to personal workspace!
    for bad_slug in ("seed", "tasks", "_system", "../escape"):
        bad_res = sync_meeting_action_items_to_workspace(
            wsr,
            "2",
            meeting_id=78,
            meeting_title="Reserved Slug Guard",
            workspace_id=bad_slug,
            action_items=[{"text": "Must not leak", "segment_id": "s2"}],
        )
        assert bad_res["created"] == []
    assert not (tmp_path / "2" / "kg/entities/task").exists()


def test_recap_auto_sync_delete_tombstone_and_backfill_endpoint(tmp_path, monkeypatch):
    monkeypatch.setenv("TINA_REQUIRE_GATEWAY_IDENTITY", "1")
    monkeypatch.setenv("TINA_LOCAL_COMPLETION_POOL", "1")
    monkeypatch.delenv("TINA_WORKSPACE_STORAGE", raising=False)
    (tmp_path / "2").mkdir()

    stored_meetings = [
        {
            "id": 60,
            "user_id": 2,
            "status": "completed",
            "shared": False,
            "platform": "google_meet",
            "native_meeting_id": "abc-defg-hij",
            "data": {
                "title": "Weekly TINA Review",
                "metadata": {
                    "tina_action_items": [
                        {"text": "Hoàn thiện bộ lọc Tasks", "owner": "Quang Thanh", "due": "Thứ Sáu", "segment_id": "seg-1"},
                    ],
                },
            },
        },
        {
            "id": 61,
            "user_id": 2,
            "status": "completed",
            "shared": False,
            "data": {
                "title": "Shared Team Sync",
                "workspace_id": "team-ws",
                "metadata": {
                    "tina_action_items": [{"text": "Should not leak into personal", "segment_id": "s9"}],
                },
            },
        },
    ]

    seen_list_paths: list[str] = []

    def _fake_meeting_get(_base, subject, meeting_id, path, *, workspace_ids=(), json_body=None):
        if path.startswith("/meetings?"):
            seen_list_paths.append(path)
            return {"meetings": stored_meetings}
        if path == "/meetings/60":
            return stored_meetings[0]
        if path.endswith("/canonical"):
            return {
                "segments": [
                    {
                        "segment_id": "seg-1",
                        "revision": 0,
                        "speaker_name": "Quang Thanh",
                        "speaker_revision": 0,
                        "start_ms": 1000.0,
                        "end_ms": 6000.0,
                        "text": "Quang Thanh sẽ hoàn thiện bộ lọc Tasks trước thứ Sáu.",
                    }
                ]
            }
        if path.endswith("/annotate"):
            return {"ok": True}
        raise AssertionError(f"unexpected path: {path}")

    monkeypatch.setattr(meeting_knowledge, "meeting_get", _fake_meeting_get)
    monkeypatch.setattr(
        local_completion,
        "complete",
        lambda **kw: json.dumps({
            "claims": [{"topic": "Tasks", "text": "Hoàn thiện bộ lọc Tasks trước thứ Sáu.", "source_ids": [json.loads(json.loads(kw["inline"].removeprefix(PREFIX))["text"])["sources"][0]["id"]]}],
            "topics": ["Tasks"],
            "decisions": [],
            "action_items": [{"text": "Hoàn thiện bộ lọc Tasks", "owner": "Quang Thanh", "due": "Thứ Sáu", "source_ids": [json.loads(json.loads(kw["inline"].removeprefix(PREFIX))["text"])["sources"][0]["id"]]}],
            "questions": [],
            "chapters": [{"title": "Kế hoạch Tasks", "summary": "Chốt bộ lọc Tasks.", "source_ids": [json.loads(json.loads(kw["inline"].removeprefix(PREFIX))["text"])["sources"][0]["id"]]}],
            "sentiment": {"positive_pct": 60, "neutral_pct": 40, "negative_pct": 0, "moments": []},
        }, ensure_ascii=False),
    )

    settings = load_settings()
    app = agent_api.create_app(
        Dispatcher(settings, _FakeRuntime(), _FakeIdentity()),
        stream_reader=_FakeStreamReader(),
        reader=WorkspaceReader(str(tmp_path)),
    )
    client = TestClient(app)
    headers = {"X-User-Id": "2", "X-Gateway-Verified": "1"}

    # 1. Backfill endpoint queries status=completed so upcoming calendar meetings never push completed ones out,
    #    syncs legacy meeting 60 into personal workspace, skips shared-workspace meeting 61, and rejects extra fields.
    assert client.post("/api/workspace/tasks/sync-meetings", headers=headers, json={"bogus": 1}).status_code == 422
    sync_res = client.post("/api/workspace/tasks/sync-meetings", headers=headers, json={})
    assert sync_res.status_code == 200, sync_res.text
    assert seen_list_paths[-1] == "/meetings?status=completed&limit=30"
    sync_body = sync_res.json()
    assert sync_body["synced"] == 1
    assert sync_body["meetings_checked"] == 1
    created_rel = sync_body["created_paths"][0]
    created_file = tmp_path / "2" / created_rel
    assert created_file.is_file()

    # 2. Deleting via /api/workspace/document/delete records tombstone
    sha = hashlib.sha256(created_file.read_bytes()).hexdigest()
    del_res = client.post(
        "/api/workspace/document/delete",
        headers=headers,
        json={"path": created_rel, "expected_sha256": sha},
    )
    assert del_res.status_code == 200, del_res.text
    assert not created_file.exists()

    # 3. Subsequent backfill AND recap regenerate must NOT resurrect the deleted task!
    sync_again = client.post("/api/workspace/tasks/sync-meetings", headers=headers, json={})
    assert sync_again.status_code == 200
    assert sync_again.json()["synced"] == 0
    assert not created_file.exists()

    recap_res = client.post("/api/workspace/meeting-knowledge/60/recap", headers=headers, json={})
    assert recap_res.status_code == 200, recap_res.text
    assert recap_res.json()["synced_tasks"] == 0
    assert not created_file.exists()
