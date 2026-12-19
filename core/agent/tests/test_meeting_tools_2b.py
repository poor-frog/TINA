"""Unit, security, and integration tests for Stage 2B Live Meeting Tools:
list_meetings, get_meeting_summary, search_transcript, get_transcript_window, sync_meeting_tasks.
"""
from __future__ import annotations

import ast
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import httpx
import pytest
import yaml

from control_plane.worker_meeting_bridge import build_worker_meeting_router, verify_dispatch_token
from control_plane.workspace_reader import _summarize_history_tool_result
from llm import meeting_tools, workspace_mcp, workspace_tools
from llm.unified.tools import ToolRouter
from llm.unified.transports.gemini import _gemini_tool_declaration
from shared.adapters import LocalIdentityMinter


def _build_fake_meeting_bridge(
    *,
    signing_key: str = "test-stage2b-signing-key",
    memberships: dict[str, list[str]] | None = None,
) -> tuple[FastAPI, list[dict[str, Any]]]:
    calls: list[dict[str, Any]] = []
    ws_map = memberships or {"42": ["team-alpha"]}

    meetings_by_id: dict[int, dict[str, Any]] = {
        60: {
            "id": 60,
            "user_id": 42,
            "platform": "google_meet",
            "native_meeting_id": "abc-defg-hij",
            "status": "completed",
            "start_time": "2026-12-16T08:00:00Z",
            "end_time": "2026-12-16T09:00:00Z",
            "shared": False,
            "data": {
                "title": "Weekly TINA Review",
                "summary": "- Agreed to launch Stage 2B.\n- Follow up on Q4 report.",
                "attendees": [{"name": "Đình Quang"}, {"name": "Kiến Quốc"}],
                "metadata": {
                    "tina_meeting_type": "weekly_sync",
                    "tina_decisions": [
                        {"text": "Use signed dispatch tokens for worker meeting bridge", "owner": "Đình Quang", "segment_id": "seg-2", "start_ms": 42000}
                    ],
                    "tina_action_items": [
                        {"text": "Hoàn thiện báo cáo Q4", "owner": "Đình Quang", "due": "2026-12-22", "segment_id": "seg-1", "start_ms": 15000},
                        {"text": "Kiểm tra bảo mật Stage 2B", "owner": "Unassigned", "due": "2026-12-24", "segment_id": "seg-2", "start_ms": 42000},
                    ],
                    "tina_chapters": [
                        {"title": "Architecture", "summary": "Reviewed Stage 2B proxy", "segment_id": "seg-1", "start_ms": 0}
                    ],
                    "tina_questions": [
                        {"text": "Do we need S3 lock?", "status": "answered", "answer_summary": "Write in-process on worker mount."}
                    ],
                },
                "docs": [{"workspace": "personal", "path": "kg/entities/meeting/brief-row-60.md", "title": "Brief 60"}],
            },
        },
        61: {
            "id": 61,
            "user_id": 99,
            "platform": "zoom",
            "native_meeting_id": "99887766",
            "status": "active",
            "start_time": "2026-12-17T10:00:00Z",
            "shared": True,
            "data": {
                "title": "Team Alpha Standup",
                "workspace_id": "team-alpha",
                "attendees": ["Alice", "Bob"],
                "metadata": {
                    "tina_action_items": [
                        {"text": "Prepare shared team sprint board", "owner": "Alice", "segment_id": "s-10", "start_ms": 10000}
                    ]
                },
            },
        },
        62: {
            "id": 62,
            "user_id": 42,
            "platform": "google_meet",
            "native_meeting_id": "erased-meet",
            "status": "completed",
            "start_time": "2026-12-15T08:00:00Z",
            "shared": False,
            "data": {
                "title": "Erased Confidential Call",
                "artifact_deletion": {"state": "completed"},
            },
        },
    }

    # Epoch seconds for meeting 60: 2026-12-16T08:00:00Z == 1797408000
    base_epoch_sec = 1797408000.0
    transcripts_by_id: dict[int, dict[str, Any]] = {
        60: {
            "id": 60,
            "platform": "google_meet",
            "native_meeting_id": "abc-defg-hij",
            "start_time": "2026-12-16T08:00:00Z",
            "data": {"title": "Weekly TINA Review"},
            "segments": [
                {"segment_id": "seg-0", "speaker": "Kiến Quốc", "start": base_epoch_sec + 5.0, "end": base_epoch_sec + 10.0, "text": "Chào mọi người, bắt đầu họp nhé."},
                {"segment_id": "seg-1", "speaker": "Đình Quang", "start": base_epoch_sec + 15.0, "end": base_epoch_sec + 25.0, "text": "Mình sẽ hoàn thiện báo cáo Q4 trước ngày 22."},
                {"segment_id": "seg-2", "speaker": "Đình Quang", "start": base_epoch_sec + 42.0, "end": base_epoch_sec + 55.0, "text": "Chốt dùng signed dispatch token cho Stage 2B."},
                {"segment_id": "seg-3", "speaker": "Kiến Quốc", "start": base_epoch_sec + 60.0, "end": base_epoch_sec + 70.0, "text": "OK, đồng ý phương án này."},
            ],
        },
        61: {
            "id": 61,
            "platform": "zoom",
            "native_meeting_id": "99887766",
            "start_time": "2026-12-17T10:00:00Z",
            "data": {"title": "Team Alpha Standup", "workspace_id": "team-alpha"},
            "segments": [
                {"segment_id": "s-10", "speaker": "Alice", "start": 10.0, "end": 18.0, "text": "We should prepare the shared sprint board today."},
            ],
        },
        62: {
            "id": 62,
            "data": {"title": "Erased", "artifact_deletion": {"state": "completed"}},
            "segments": [{"segment_id": "e-1", "speaker": "X", "start": 1.0, "end": 2.0, "text": "Secret"}],
        },
    }

    def fake_fetch(base: str, subject: str, meeting_id: int, suffix: str, *, workspace_ids=(), json_body=None):
        calls.append({"base": base, "subject": subject, "meeting_id": meeting_id, "suffix": suffix, "workspace_ids": tuple(workspace_ids)})
        if suffix.startswith("/meetings?"):
            rows = []
            for row in meetings_by_id.values():
                row_ws = (row.get("data") or {}).get("workspace_id")
                if str(row["user_id"]) == subject or (row_ws and row_ws in workspace_ids):
                    rows.append(row)
            return {"meetings": rows}
        if suffix.startswith("/meetings/"):
            mid = int(suffix.split("/meetings/", 1)[1])
            row = meetings_by_id.get(mid)
            if not row:
                raise HTTPException(404, "Meeting unavailable")
            row_ws = (row.get("data") or {}).get("workspace_id")
            if str(row["user_id"]) != subject and not (row_ws and row_ws in workspace_ids):
                raise HTTPException(404, "Meeting unavailable")
            return row
        if suffix.startswith("/transcripts/search?"):
            # Return empty for Vietnamese diacritic queries or shared-only content to test fallback!
            if "dispatch" in suffix.lower():
                return {
                    "query": "dispatch",
                    "count": 1,
                    "hits": [{
                        "meeting_db_id": 60,
                        "start": base_epoch_sec + 42.0,
                        "end": base_epoch_sec + 55.0,
                        "speaker": "Đình Quang",
                        "text": "Chốt dùng signed dispatch token cho Stage 2B.",
                    }],
                }
            return {"query": "", "count": 0, "hits": []}
        if suffix.endswith("/state"):
            return {
                "configured": True,
                "summaries": {"current": "Standup in progress: discussing sprint board."},
                "items": [{"kind": "task", "text": "Prepare shared team sprint board"}],
            }
        if suffix.startswith("/transcripts/by-id/"):
            mid = int(suffix.split("/transcripts/by-id/", 1)[1])
            tr = transcripts_by_id.get(mid)
            row = meetings_by_id.get(mid)
            if not tr or not row:
                raise HTTPException(404, "Meeting unavailable")
            row_ws = (row.get("data") or {}).get("workspace_id")
            if str(row["user_id"]) != subject and not (row_ws and row_ws in workspace_ids):
                raise HTTPException(404, "Meeting unavailable")
            return tr
        raise HTTPException(404, f"Unexpected route {suffix}")

    app = FastAPI()
    app.include_router(
        build_worker_meeting_router(
            get_signing_key=lambda: signing_key,
            get_meeting_api_url=lambda: "http://meeting-api:8080",
            list_subject_workspaces=lambda subj: list(ws_map.get(subj, [])),
            fetch_meeting_json=fake_fetch,
        )
    )
    return app, calls


def _seed_mounts(tmp_path: Path, *, team_writable: bool = True) -> tuple[Path, Path, dict[str, dict], list[dict]]:
    personal = tmp_path / "personal"
    team = tmp_path / "team-alpha"
    (personal / "kg" / "entities" / "task").mkdir(parents=True)
    (team / "kg" / "entities" / "task").mkdir(parents=True)
    raw_mounts = [
        {"slug": "personal", "path": str(personal), "role": "private", "write": True, "primary": True},
        {"slug": "team-alpha", "path": str(team), "role": "shared", "write": team_writable},
    ]
    return personal, team, workspace_tools.load_mounts(raw_mounts, read_only=False), raw_mounts


def _make_asgi_sync_transport(app: FastAPI) -> httpx.MockTransport:
    client = TestClient(app)

    def handler(request: httpx.Request) -> httpx.Response:
        path_with_qs = request.url.raw_path.decode("ascii")
        resp = client.request(request.method, path_with_qs, headers=dict(request.headers))
        return httpx.Response(status_code=resp.status_code, content=resp.content, headers=dict(resp.headers))

    return httpx.MockTransport(handler)


# ---------------------------------------------------------------------------
# 1. Standalone isolation & dispatch token security
# ---------------------------------------------------------------------------


def test_meeting_tools_module_has_zero_product_imports():
    src = Path(meeting_tools.__file__).read_text(encoding="utf-8")
    tree = ast.parse(src)
    forbidden = ("shared", "control_plane", "worker", "contracts", "meeting_api", "identity_core", "runtime_kernel")
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert not alias.name.startswith(forbidden), alias.name
        elif isinstance(node, ast.ImportFrom) and node.module:
            assert not node.module.startswith(forbidden), node.module


def test_worker_meeting_bridge_auth_strict_verification_and_no_header_spoofing():
    signing_key = "stage2b-secret-key"
    app, calls = _build_fake_meeting_bridge(signing_key=signing_key)
    client = TestClient(app)
    minter = LocalIdentityMinter(signing_key, ttl_sec=600)
    valid_token = minter.mint("42", "user:42", [{"id": "personal", "mode": "rw"}], ["meetings.bridge"])

    # Missing/malformed/tampered/expired/non-ASCII/malleable-b64 tokens are rejected with 401 (never 500).
    assert client.get("/internal/worker/meetings").status_code == 401
    assert client.get("/internal/worker/meetings", headers={"Authorization": "Bearer bad.token"}).status_code == 401
    with pytest.raises(HTTPException) as non_ascii_exc:
        verify_dispatch_token("é.b.c", signing_key)
    assert non_ascii_exc.value.status_code == 401
    p0, p1, p2 = valid_token.split(".")
    assert client.get("/internal/worker/meetings", headers={"Authorization": f"Bearer {p0}.{p1}.{p2}!!!"}).status_code == 401
    wrong_key_tok = LocalIdentityMinter("other-key").mint("42", "user:42", [], ["meetings.bridge"])
    assert client.get("/internal/worker/meetings", headers={"Authorization": f"Bearer {wrong_key_tok}"}).status_code == 401
    expired_tok = LocalIdentityMinter(signing_key, ttl_sec=-120).mint("42", "user:42", [], ["meetings.bridge"])
    assert client.get("/internal/worker/meetings", headers={"Authorization": f"Bearer {expired_tok}"}).status_code == 401
    with pytest.raises(HTTPException) as exc_info:
        verify_dispatch_token(valid_token, "")
    assert exc_info.value.status_code == 503

    # P0-1: Reject requests carrying X-Gateway-Verified and reject default dev key in strict mode.
    assert client.get(
        "/internal/worker/meetings",
        headers={"Authorization": f"Bearer {valid_token}", "X-Gateway-Verified": "1"},
    ).status_code == 403
    dev_tok = LocalIdentityMinter("dev-dispatch-signing-key").mint("42", "user:42", [], ["meetings.bridge"])
    with pytest.raises(HTTPException) as dev_exc:
        verify_dispatch_token(dev_tok, "dev-dispatch-signing-key", reject_default_key=True)
    assert dev_exc.value.status_code == 503

    # P1-1: Reject tokens with untrusted launcher or missing meetings.bridge scope.
    untrusted_lch_tok = minter.mint("42", "integration:meetings", [], ["meetings.bridge"])
    assert client.get("/internal/worker/meetings", headers={"Authorization": f"Bearer {untrusted_lch_tok}"}).status_code == 403
    no_scope_tok = minter.mint("42", "user:42", [], [])
    assert client.get("/internal/worker/meetings", headers={"Authorization": f"Bearer {no_scope_tok}"}).status_code == 403

    # Spoofed X-User-Id / X-User-Workspaces headers MUST be ignored in favor of verified token subject!
    resp = client.get(
        "/internal/worker/meetings",
        headers={
            "Authorization": f"Bearer {valid_token}",
            "X-User-Id": "999",
            "X-User-Workspaces": "victim-ws",
        },
    )
    assert resp.status_code == 200
    assert calls and all(c["subject"] == "42" for c in calls)
    assert all(c["workspace_ids"] == ("team-alpha",) for c in calls)
    # Erased meeting #62 must be excluded!
    ids = [m["meeting_id"] for m in resp.json()["meetings"]]
    assert ids == [61, 60]  # active meeting pinned first, erased #62 hidden!


# ---------------------------------------------------------------------------
# 2. All 5 Stage 2B tools end-to-end (Bridge + meeting_tools + sync_meeting_tasks)
# ---------------------------------------------------------------------------


def test_stage_2b_five_tools_roundtrip_idempotency_tombstones_and_confidentiality(tmp_path: Path):
    from shared import governance

    signing_key = "stage2b-e2e-key"
    app, _calls = _build_fake_meeting_bridge(signing_key=signing_key)
    transport = _make_asgi_sync_transport(app)
    token = LocalIdentityMinter(signing_key).mint("42", "user:42", [{"id": "personal", "mode": "rw"}], ["meetings.bridge"])
    bridge_url = "http://agent-api:8100"
    personal, team, mounts, _raw = _seed_mounts(tmp_path, team_writable=True)

    # 1. list_meetings: filters by status, workspace, Vietnamese diacritic-insensitive query, date range.
    all_m = meeting_tools.execute_meeting_tool(
        mounts, "list_meetings", {"timezone": "Asia/Ho_Chi_Minh"}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert all_m["total_matched"] == 2
    assert [m["meeting_id"] for m in all_m["meetings"]] == [61, 60]

    q_vi = meeting_tools.execute_meeting_tool(
        mounts, "list_meetings", {"query": "dinh quang", "status": "completed", "from_date": "2026-12-16", "to_date": "2026-12-16"}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert [m["meeting_id"] for m in q_vi["meetings"]] == [60]

    ws_shared = meeting_tools.execute_meeting_tool(
        mounts, "list_meetings", {"workspace": "team-alpha", "status": "active"}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert [m["meeting_id"] for m in ws_shared["meetings"]] == [61]

    # 2. get_meeting_summary: structured recap + auto live_state on active shared meeting.
    s60 = meeting_tools.execute_meeting_tool(
        mounts, "get_meeting_summary", {"meeting_id": "60"}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert s60["title"] == "Weekly TINA Review"
    assert len(s60["action_items"]) == 2
    assert s60["action_items"][0]["source_action_id"] == "recap-act-seg-1-0"
    assert s60["decisions"][0]["segment_id"] == "seg-2"

    s61 = meeting_tools.execute_meeting_tool(
        mounts, "get_meeting_summary", {"meeting_id": 61}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert s61["workspace_id"] == "team-alpha"
    assert "Standup in progress" in s61["live_state"]["summary"]

    # Erased meeting #62 returns not found.
    with pytest.raises(ValueError, match="not found"):
        meeting_tools.execute_meeting_tool(
            mounts, "get_meeting_summary", {"meeting_id": 62}, "",
            bridge_url=bridge_url, token=token, http_transport=transport,
        )

    # 3. search_transcript: FTS hit, Vietnamese diacritic fallback across accessible meetings, and single-meeting shared search.
    hit_fts = meeting_tools.execute_meeting_tool(
        mounts, "search_transcript", {"query": "dispatch"}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert hit_fts["total_hits"] == 1 and hit_fts["hits"][0]["meeting_id"] == 60

    hit_vi_fallback = meeting_tools.execute_meeting_tool(
        mounts, "search_transcript", {"query": "bao cao q4", "speaker": "dinh quang"}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert hit_vi_fallback["total_hits"] == 1
    assert hit_vi_fallback["hits"][0]["segment_id"] == "seg-1"

    hit_shared = meeting_tools.execute_meeting_tool(
        mounts, "search_transcript", {"meeting_id": 61, "query": "sprint board"}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert hit_shared["total_hits"] == 1 and hit_shared["hits"][0]["speaker"] == "Alice"

    # 4. get_transcript_window: by segment_id AND by relative around_ms against epoch-ms transcript!
    w_seg = meeting_tools.execute_meeting_tool(
        mounts, "get_transcript_window", {"meeting_id": 60, "segment_id": "seg-2", "window": 2}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert w_seg["total_segments"] == 4
    assert any(s.get("segment_id") == "seg-2" for s in w_seg["segments"])

    w_ms = meeting_tools.execute_meeting_tool(
        mounts, "get_transcript_window", {"meeting_id": 60, "around_ms": 42000, "window": 1}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert [s["segment_id"] for s in w_ms["segments"]] == ["seg-2"]

    # 5. sync_meeting_tasks: respects dismissed tombstones, writes valid governance-passing tasks, idempotent!
    tomb_dir = personal / ".tina-meeting-tasks"
    tomb_dir.mkdir(parents=True)
    (tomb_dir / "dismissed-60.json").write_text(
        json.dumps({"action_ids": ["recap-act-seg-2-1"], "titles": []}),
        encoding="utf-8",
    )
    sync1 = meeting_tools.execute_meeting_tool(
        mounts, "sync_meeting_tasks", {"meeting_id": 60}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert sync1["workspace"] == "personal"
    assert sync1["created_count"] == 1
    assert sync1["skipped"] == 1  # dismissed item was NOT resurrected!
    rel = sync1["created"][0]
    assert rel.startswith("kg/entities/task/meeting-60-")
    assert governance.revalidate_entities(personal, paths=[rel]) == []
    fm = yaml.safe_load((personal / rel).read_text(encoding="utf-8").split("---\n", 2)[1])
    assert fm["meeting_id"] == 60 and fm["assignee"] == "Đình Quang" and fm["due"] == "2026-12-22"

    # Second run is 100% idempotent.
    sync2 = meeting_tools.execute_meeting_tool(
        mounts, "sync_meeting_tasks", {"meeting_id": 60}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert sync2["created_count"] == 0 and sync2["skipped"] == 2

    # Shared-workspace confidentiality boundary: meeting 61 belongs to team-alpha -> CANNOT sync to personal!
    with pytest.raises(ValueError, match="shared workspace 'team-alpha'"):
        meeting_tools.execute_meeting_tool(
            mounts, "sync_meeting_tasks", {"meeting_id": 61, "workspace": "personal"}, "",
            bridge_url=bridge_url, token=token, http_transport=transport,
        )
    # Syncing meeting 61 without workspace (or with 'team-alpha') writes into team-alpha!
    sync_team = meeting_tools.execute_meeting_tool(
        mounts, "sync_meeting_tasks", {"meeting_id": 61}, "",
        bridge_url=bridge_url, token=token, http_transport=transport,
    )
    assert sync_team["workspace"] == "team-alpha" and sync_team["created_count"] == 1
    assert (team / sync_team["created"][0]).is_file()

    # SSRF metadata IP blocked & bearer token redacted from error messages!
    with pytest.raises(ValueError, match="not allowed"):
        meeting_tools.execute_meeting_tool(
            mounts, "list_meetings", {}, "",
            bridge_url="http://169.254.169.254", token=token,
        )

    def _leak_transport(req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"boom leaked {token}")

    with pytest.raises(ValueError) as err:
        meeting_tools.execute_meeting_tool(
            mounts, "list_meetings", {}, "",
            bridge_url=bridge_url, token=token, http_transport=httpx.MockTransport(_leak_transport),
        )
    assert token not in str(err.value)


# ---------------------------------------------------------------------------
# 3. ToolRouter, Taint Guard, Schemas, Dispatch/Warm Refresh, MCP & History
# ---------------------------------------------------------------------------


def test_stage_2b_router_taint_schemas_dispatch_warm_refresh_mcp_and_history(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    from control_plane.dispatch import build_unit_env
    from shared.config import load_settings
    from worker import engine

    signing_key = "stage2b-router-key"
    app, _calls = _build_fake_meeting_bridge(signing_key=signing_key)
    transport = _make_asgi_sync_transport(app)
    token = LocalIdentityMinter(signing_key).mint("42", "user:42", [{"id": "personal", "mode": "rw"}], ["meetings.bridge"])
    personal, _team, mounts, raw_mounts = _seed_mounts(tmp_path)

    monkeypatch.setenv("TINA_MOUNTS", json.dumps(raw_mounts))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv("TINA_MEETING_BRIDGE_URL", "http://agent-api:8100")
    monkeypatch.setenv("TINA_AGENT_IDENTITY_TOKEN", token)

    # ToolRouter exposes all 5 meeting tools and sanitizes schemas for Gemini cleanly.
    router = ToolRouter(
        work=personal,
        allowed_tools=("Read", "Write", "Edit"),
        write_intent_text="Summarize meeting 60",
        http_transport=transport,
    )
    assert set(meeting_tools.MEETING_TOOLS_SET) <= set(router.tool_names)
    decls = {s.name: _gemini_tool_declaration(s) for s in router.schemas}
    for tname in meeting_tools.MEETING_TOOLS_SET:
        assert tname in decls
        assert "additionalProperties" not in decls[tname]["parameters"]

    # Reading a meeting summary activates external_taint -> blocks unrequested sync_meeting_tasks & wiki writes!
    s_json, s_ok, s_sum = router.execute("get_meeting_summary", {"meeting_id": 60})
    assert s_ok is True and "Weekly TINA Review" in s_sum and json.loads(s_json)["meeting_id"] == 60
    assert router.external_taint is True

    sync_denied_json, sync_denied_ok, _ = router.execute("sync_meeting_tasks", {"meeting_id": 60})
    assert sync_denied_ok is False and "Write denied" in json.loads(sync_denied_json)["error"]
    assert router.writes_used == 0

    # Explicit user sync request (EN & VI) succeeds even after taint!
    assert workspace_tools.user_requested_write("Check meeting 60 and sync the action items")
    assert workspace_tools.user_requested_write("Xem cuộc họp 60 rồi đồng bộ công việc giúp tôi")
    router_allowed = ToolRouter(
        work=personal,
        allowed_tools=("Read", "Write", "Edit"),
        write_intent_text="Xem cuộc họp 60 rồi đồng bộ công việc giúp tôi",
        initial_taint=True,
        http_transport=transport,
    )
    ok_json, ok_flag, ok_sum = router_allowed.execute("sync_meeting_tasks", {"meeting_id": 60})
    assert ok_flag is True and "synced 2 tasks" in ok_sum and json.loads(ok_json)["created_count"] == 2
    assert router_allowed.writes_used == 1
    assert any("meeting #60" in m for m in router_allowed.mutation_summaries)

    # fit_tool_result trims meetings / hits / segments lists cleanly.
    big_segs = {
        "meeting_id": 60,
        "segments": [{"index": i, "text": f"Segment {i} " + "x" * 80} for i in range(40)],
        "truncated": False,
    }
    trimmed, size, exceeded = workspace_tools.fit_tool_result(big_segs, 1000)
    assert not exceeded and size <= 1000 and trimmed["truncated"] is True and len(trimmed["segments"]) < 40

    # dispatch.build_unit_env stamps TINA_MEETING_BRIDGE_URL from settings.agent_api_self_url for trusted turns only.
    settings = load_settings(agent_api_self_url="http://agent-api:8100/")
    inv = {
        "version": "unit.v1",
        "trigger": "message",
        "identity": {"subject": "42", "launcher": "user:42"},
        "workspaces": [{"id": "personal", "mode": "rw"}],
        "start": {"entrypoint": {"inline": "hi"}},
    }
    env = build_unit_env(settings, inv, unit_id="u-2b", token="tok-1")
    assert env["TINA_MEETING_BRIDGE_URL"] == "http://agent-api:8100"

    # Untrusted trigger / private transcript job does NOT receive TINA_MEETING_BRIDGE_URL.
    inv_event = {
        **inv,
        "trigger": "event",
        "identity": {"subject": "42", "launcher": "integration:webhook"},
    }
    assert "TINA_MEETING_BRIDGE_URL" not in build_unit_env(settings, inv_event, unit_id="u-2b-ev", token="tok-1")

    # worker/engine.py:serve() refreshes TINA_AGENT_IDENTITY_TOKEN on warm follow-up message.
    seen_tokens: list[str] = []

    class _FakeStream:
        def __init__(self) -> None:
            self._queue = [
                {"turn": json.dumps({"type": "message", "prompt": "follow up", "nonce": "n2", "identity_token": "fresh-tok-2"})},
                {"turn": json.dumps({"type": "stop"})},
            ]

        def xrevrange(self, topic, count=1):
            return []

        def xread(self, streams, count=1, block=0):
            if not self._queue:
                return []
            item = self._queue.pop(0)
            return [(next(iter(streams)), [("1-0", item)])]

        def xadd(self, topic, fields, **kwargs):
            return "1-0"

        def expire(self, topic, ttl):
            return True

    def _turn(prompt: str, _approval):
        seen_tokens.append(os.environ.get("TINA_AGENT_IDENTITY_TOKEN", ""))
        yield {"type": "done", "reply": "ok", "ok": True}

    monkeypatch.setenv("TINA_AGENT_IDENTITY_TOKEN", "old-tok-1")
    engine.serve(_FakeStream(), out_topic="u:out", in_topic="u:in", turn=_turn, start={}, idle_ms=10)
    assert seen_tokens == ["fresh-tok-2"]

    # workspace_mcp subprocess exposes all 5 meeting tools when configured and respects --readonly & taint!
    mounts_file = tmp_path / "mounts-2b.json"
    mounts_file.write_text(json.dumps(raw_mounts), encoding="utf-8")
    token_file = tmp_path / "meeting.token"
    token_file.write_text(token, encoding="utf-8")
    selected_all = workspace_mcp.select_workspace_tools(("Read", "Write", "Edit"), read_only=False, include_meetings=True)
    assert set(meeting_tools.MEETING_TOOLS_SET) <= set(selected_all)

    mcp_run = subprocess.run(
        [
            sys.executable,
            str(Path(workspace_mcp.__file__).resolve()),
            "--mounts-file", str(mounts_file),
            "--tools", *selected_all,
            "--meeting-bridge-url", "http://agent-api:8100",
            "--meeting-token-file", str(token_file),
        ],
        cwd=personal,
        env={"PATH": os.defpath},
        input=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}) + "\n",
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert mcp_run.returncode == 0, mcp_run.stderr
    listed = {t["name"]: t for t in json.loads(mcp_run.stdout.splitlines()[0])["result"]["tools"]}
    assert set(meeting_tools.MEETING_TOOLS_SET) <= set(listed)
    assert listed["list_meetings"]["annotations"]["readOnlyHint"] is True
    assert listed["sync_meeting_tasks"]["annotations"]["readOnlyHint"] is False

    # Readonly workspace_mcp excludes sync_meeting_tasks.
    selected_ro = workspace_mcp.select_workspace_tools(("Read", "Write", "Edit"), read_only=True, include_meetings=True)
    assert set(meeting_tools.MEETING_READ_TOOLS) <= set(selected_ro)
    assert "sync_meeting_tasks" not in selected_ro

    # WorkspaceReader history summaries handle all 5 meeting tools (raw & MCP-prefixed).
    assert _summarize_history_tool_result(json.dumps({"meetings": [{"meeting_id": 60}]}), tool_name="list_meetings") == "listed 1 meetings"
    assert _summarize_history_tool_result(json.dumps({"meeting_id": 60, "title": "Weekly"}), tool_name="mcp__tina-workspace__get_meeting_summary") == "read summary for Weekly"
    assert _summarize_history_tool_result(json.dumps({"hits": [{"meeting_id": 60}]}), tool_name="search_transcript") == "1 transcript matches"
    assert _summarize_history_tool_result(json.dumps({"segments": [{"index": 0}, {"index": 1}]}), tool_name="get_transcript_window") == "read 2 transcript segments"
    assert _summarize_history_tool_result(json.dumps({"created_count": 2, "skipped": 1}), tool_name="mcp__tina-workspace__sync_meeting_tasks") == "synced 2 tasks (1 skipped)"

    # ClaudeCodeHarness Fargate path passes --meeting-bridge-url & --meeting-token-file to workspace_mcp
    # while keeping TINA_AGENT_IDENTITY_TOKEN scrubbed from claude's subprocess env!
    from llm.claude_code import ClaudeCodeHarness
    from llm.ports import harness_subprocess_env

    monkeypatch.setenv("TINA_AGENT_IDENTITY_TOKEN", token)
    assert "TINA_AGENT_IDENTITY_TOKEN" not in harness_subprocess_env()
    monkeypatch.setenv("TINA_WORKSPACE_SYNC_SIDECAR", "1")
    captured_cfg: dict[str, Any] = {}

    def _fake_exec(argv: list[str], cwd: str):
        idx = argv.index("--mcp-config")
        cfg_data = json.loads(Path(argv[idx + 1]).read_text(encoding="utf-8"))
        ws_args = cfg_data["mcpServers"]["tina-workspace"]["args"]
        captured_cfg["ws_args"] = ws_args
        captured_cfg["argv"] = argv
        tf_idx = ws_args.index("--meeting-token-file")
        captured_cfg["token_file_text"] = Path(ws_args[tf_idx + 1]).read_text(encoding="utf-8")
        yield json.dumps({"type": "result", "subtype": "success", "result": "OK", "session_id": "s1"})

    cc = ClaudeCodeHarness(exec_fn=_fake_exec)
    cc_events = list(cc.run_turn(personal, "<!--tina:user-input-below-->List meetings", allowed_tools=("Read", "Write", "Edit")))
    assert any(e.get("type") == "done" and e.get("ok") is True for e in cc_events)
    assert "--meeting-bridge-url" in captured_cfg["ws_args"]
    assert "--taint-file" in captured_cfg["ws_args"]
    assert captured_cfg["token_file_text"] == token
    allowed_arg = captured_cfg["argv"][captured_cfg["argv"].index("--allowedTools") + 1]
    assert "mcp__tina-workspace__list_meetings" in allowed_arg.split(",")
    assert "mcp__tina-workspace__sync_meeting_tasks" in allowed_arg.split(",")


# ---------------------------------------------------------------------------
# 4. Stage 2B Adversarial Review Regression Tests (3 P0 + 10 P1 + 8 P2)
# ---------------------------------------------------------------------------


def test_p0_2_create_app_real_wiring_passes_shared_workspaces_from_dict_membership_index(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    from control_plane import api as api_mod
    from control_plane.workspace_membership import InMemoryMembershipIndex
    from control_plane.workspace_reader import WorkspaceReader
    from shared.config import load_settings
    import control_plane.worker_meeting_bridge as bridge_mod

    signing_key = "real-create-app-key"
    settings = load_settings(
        dispatch_signing_key=signing_key,
        meeting_api_url="http://meeting-api:8080",
        workspaces_dir=str(tmp_path),
    )

    class _FakeDispatcher:
        def __init__(self) -> None:
            self.settings = settings

    mindex = InMemoryMembershipIndex()
    mindex.add("42", "team-alpha", "member", "2026-12-01T00:00:00Z")

    seen_ws: list[tuple[str, ...]] = []

    def _fake_meeting_get(base, subject, meeting_id, suffix, *, workspace_ids=(), json_body=None):
        seen_ws.append(tuple(workspace_ids))
        return {"meetings": []}

    monkeypatch.setattr(bridge_mod, "meeting_get", _fake_meeting_get)
    # build_worker_meeting_router binds default fetch_meeting_json at import time; pass via monkeypatched wrapper.
    orig_builder = bridge_mod.build_worker_meeting_router

    def _wrapped_builder(**kwargs):
        kwargs["fetch_meeting_json"] = _fake_meeting_get
        return orig_builder(**kwargs)

    monkeypatch.setattr(bridge_mod, "build_worker_meeting_router", _wrapped_builder)

    app = api_mod.create_app(
        _FakeDispatcher(),
        reader=WorkspaceReader(str(tmp_path)),
        membership_index=mindex,
    )
    tok = LocalIdentityMinter(signing_key).mint("42", "user:42", [], ["meetings.bridge"])
    resp = TestClient(app).get("/internal/worker/meetings", headers={"Authorization": f"Bearer {tok}"})
    assert resp.status_code == 200
    assert seen_ws and all("team-alpha" in ws for ws in seen_ws)


def test_p1_2_sync_meeting_tasks_confidentiality_md_escape_and_parity(tmp_path: Path):
    from control_plane import meeting_task_sync

    personal = tmp_path / "personal"
    team_a = tmp_path / "team-alpha"
    team_b = tmp_path / "team-beta"
    for d in (personal, team_a, team_b):
        (d / "kg" / "entities" / "task").mkdir(parents=True)

    # Personal mount has display name colliding with unmounted shared workspace 'team-ghost' (alias-leak check).
    mounts = workspace_tools.load_mounts(
        [
            {"slug": "personal", "name": "team-ghost", "path": str(personal), "role": "private", "write": True, "primary": True},
            {"slug": "team-alpha", "path": str(team_a), "role": "shared", "write": True},
            {"slug": "team-beta", "path": str(team_b), "role": "shared", "write": True},
        ],
        read_only=False,
    )

    def _make_summary_transport(payload: dict[str, Any]) -> httpx.MockTransport:
        return httpx.MockTransport(lambda req: httpx.Response(200, json=payload))

    # 1. Personal -> shared leak rejected.
    personal_summary = {
        "meeting_id": 70, "title": "Private 1:1", "shared": False,
        "action_items": [{"text": "Discuss salary", "source_action_id": "a0"}],
    }
    with pytest.raises(ValueError, match="Personal meetings cannot sync"):
        meeting_tools.execute_meeting_tool(
            mounts, "sync_meeting_tasks", {"meeting_id": 70, "workspace": "team-beta"}, "",
            bridge_url="http://agent-api:8100", token="t", http_transport=_make_summary_transport(personal_summary),
        )

    # 2. Transcript-share (shared=True, no workspace_id) rejected.
    link_share_summary = {
        "meeting_id": 71, "title": "Shared Link Call", "shared": True,
        "action_items": [{"text": "Item", "source_action_id": "a0"}],
    }
    with pytest.raises(ValueError, match="transcript-link"):
        meeting_tools.execute_meeting_tool(
            mounts, "sync_meeting_tasks", {"meeting_id": 71}, "",
            bridge_url="http://agent-api:8100", token="t", http_transport=_make_summary_transport(link_share_summary),
        )

    # 3. Unmounted shared workspace 'team-ghost' must NOT fall back to private mount named 'team-ghost'.
    ghost_summary = {
        "meeting_id": 72, "title": "Ghost WS Call", "shared": True, "workspace_id": "team-ghost",
        "action_items": [{"text": "Item", "source_action_id": "a0"}],
    }
    with pytest.raises(ValueError, match="not mounted"):
        meeting_tools.execute_meeting_tool(
            mounts, "sync_meeting_tasks", {"meeting_id": 72}, "",
            bridge_url="http://agent-api:8100", token="t", http_transport=_make_summary_transport(ghost_summary),
        )

    # 4. Markdown link injection escaped + segment_id URL-encoded + Vietnamese placeholders stripped + >12 truncated.
    items = [
        {"text": f"Task {i}", "owner": "không rõ", "due": "Chưa rõ", "segment_id": "seg 1)&#x", "source_action_id": f"recap-act-{i}"}
        for i in range(15)
    ]
    tricky_summary = {
        "meeting_id": 73,
        "title": "Sync](https://evil.example)[",
        "shared": False,
        "action_items": items,
    }
    res = meeting_tools.execute_meeting_tool(
        mounts, "sync_meeting_tasks", {"meeting_id": 73}, "",
        bridge_url="http://agent-api:8100", token="t", http_transport=_make_summary_transport(tricky_summary),
    )
    assert res["created_count"] == 12
    assert res["skipped"] == 3
    assert res["truncated"] is True
    first_raw = (personal / res["created"][0]).read_text(encoding="utf-8")
    assert "Source: [Sync\\](https://evil.example)\\[](/meetings/73?segment=seg%201%29%26%23x)." in first_raw
    assert "assignee:" not in first_raw and "due:" not in first_raw

    # 5. Slug & filename parity with meeting_task_sync.py.
    long_title = "Đánh giá kế hoạch quý 4 — " + ("x" * 260)
    assert meeting_tools._slugify_sync_title(long_title) == meeting_task_sync._slugify_title(long_title)
    assert meeting_tools._slugify_sync_title("!!!") == meeting_task_sync._slugify_title("!!!") == "action"

    # 6. >400 unrelated tasks in kg/entities/task/ do NOT cause duplicate sync for meeting 73.
    task_dir = personal / "kg" / "entities" / "task"
    for i in range(410):
        (task_dir / f"a-unrelated-{i:04d}.md").write_text("---\nid: task/u\ntype: task\ntitle: U\n---\n", encoding="utf-8")
    res_again = meeting_tools.execute_meeting_tool(
        mounts, "sync_meeting_tasks", {"meeting_id": 73}, "",
        bridge_url="http://agent-api:8100", token="t", http_transport=_make_summary_transport(tricky_summary),
    )
    assert res_again["created_count"] == 0 and res_again["skipped"] == 15

    # 7. 3xx redirect surfaces explicit redirect error (not invalid JSON).
    redir_transport = httpx.MockTransport(lambda req: httpx.Response(302, headers={"Location": "https://evil.example"}))
    with pytest.raises(ValueError, match="redirect"):
        meeting_tools.execute_meeting_tool(
            mounts, "list_meetings", {}, "",
            bridge_url="http://agent-api:8100", token="t", http_transport=redir_transport,
        )


def test_p1_and_p2_bridge_fts_erased_shared_merge_statuses_nan_and_summary_fallback():
    signing_key = "bridge-edge-key"
    tok = LocalIdentityMinter(signing_key).mint("42", "user:42", [], ["meetings.bridge"])
    hdrs = {"Authorization": f"Bearer {tok}"}

    base_epoch = 1797408000.0
    meetings = {
        1: {"id": 1, "user_id": 42, "status": "completed", "start_time": "2026-12-16T08:00:00Z", "shared": False,
            "data": {"title": "Owned Call", "notes": "Fallback notes from completed meeting."}},
        2: {"id": 2, "user_id": 99, "status": "completed", "start_time": "2026-12-17T08:00:00Z", "shared": True,
            "data": {"title": "Shared Call", "workspace_id": "team-alpha"}},
        3: {"id": 3, "user_id": 42, "status": "completed", "start_time": "2026-12-15T08:00:00Z", "shared": False,
            "data": {"title": "Pending Erase", "artifact_deletion": {"state": "pending"}}},
        4: {"id": 4, "user_id": 42, "status": "needs_help", "start_time": "2026-12-17T09:00:00Z", "shared": False,
            "data": {"title": "Bot Stuck Call"}},
        5: {"id": 5, "user_id": 42, "status": "idle", "start_time": "2026-12-18T09:00:00Z", "shared": False,
            "data": {"title": "Idle Upcoming"}},
    }
    transcripts = {
        1: {
            "id": 1, "start_time": "2026-12-16T08:00:00Z", "data": {"title": "Owned Call"},
            "segments": [
                {"segment_id": "s-nan", "start": float("nan"), "end": 1.0, "text": "Zero placeholder"},
                {"segment_id": "s-real", "start": base_epoch + 30.0, "end": base_epoch + 40.0, "text": "Budget roadmap item"},
            ],
        },
        2: {
            "id": 2, "start_time": "2026-12-17T08:00:00Z", "data": {"title": "Shared Call"},
            "segments": [
                {"segment_id": "sh-1", "start": 10.0, "end": 20.0, "speaker": "Alice", "text": "Shared budget discussion"},
            ],
        },
        4: {"id": 4, "data": {"title": "Bot Stuck Call"}, "segments": []},
    }

    def _fetch(base, subject, mid, suffix, *, workspace_ids=(), json_body=None):
        if suffix.startswith("/meetings?"):
            return {"meetings": list(meetings.values())}
        if suffix.startswith("/meetings/"):
            m = meetings.get(int(suffix.split("/meetings/", 1)[1]))
            if not m:
                raise HTTPException(404)
            return m
        if suffix.startswith("/transcripts/search?"):
            return {
                "hits": [
                    {"meeting_db_id": 3, "start": 1.0, "end": 2.0, "text": "Leaked pending-erase budget"},
                    {"meeting_db_id": 1, "start": -5.0, "end": 2.0, "text": "Budget roadmap item"},
                ]
            }
        if suffix.endswith("/state"):
            return {"configured": False}
        if suffix.startswith("/transcripts/by-id/"):
            t = transcripts.get(int(suffix.split("/transcripts/by-id/", 1)[1]))
            if not t:
                raise HTTPException(404)
            return t
        raise HTTPException(404)

    app = FastAPI()
    app.include_router(
        build_worker_meeting_router(
            get_signing_key=lambda: signing_key,
            get_meeting_api_url=lambda: "http://meeting-api:8080",
            list_subject_workspaces=lambda s: ["team-alpha"],
            fetch_meeting_json=_fetch,
        )
    )
    client = TestClient(app)

    # P2-2: needs_help matches active & idle matches upcoming; numeric subject slug '42' matches personal; from>to -> 400.
    assert [m["meeting_id"] for m in client.get("/internal/worker/meetings?status=active", headers=hdrs).json()["meetings"]] == [4]
    assert [m["meeting_id"] for m in client.get("/internal/worker/meetings?status=upcoming", headers=hdrs).json()["meetings"]] == [5]
    assert 2 not in [m["meeting_id"] for m in client.get("/internal/worker/meetings?workspace=42", headers=hdrs).json()["meetings"]]
    assert client.get("/internal/worker/meetings?from_date=2026-12-20&to_date=2026-12-10", headers=hdrs).status_code == 400

    # P1-3 & P1-4 & P2-3: Erased FTS hit (#3) dropped, shared meeting (#2) merged even when FTS hits (#1),
    # negative start clamped to 0, meeting_title enriched, truncated accurately False when exact fit!
    sr = client.get("/internal/worker/meetings/transcript-search?query=budget&limit=2", headers=hdrs).json()
    assert sr["total_hits"] == 2 and sr["truncated"] is False
    by_mid = {h["meeting_id"]: h for h in sr["hits"]}
    assert 3 not in by_mid
    assert by_mid[1]["meeting_title"] == "Owned Call" and by_mid[1]["start_ms"] == 0
    assert by_mid[2]["meeting_title"] == "Shared Call" and by_mid[2]["segment_id"] == "sh-1"

    # P2-4: NaN timestamp does not 500, and zero-placeholder segment 0 does not break epoch around_ms anchoring!
    win = client.get("/internal/worker/meetings/1/transcript-window?around_ms=30000&window=1", headers=hdrs).json()
    assert [s["segment_id"] for s in win["segments"]] == ["s-real"]
    # Reverse: epoch around_ms against relative transcript anchors via start_time.
    win_rev = client.get(
        f"/internal/worker/meetings/2/transcript-window?around_ms={int((1797494400 + 10) * 1000)}&window=1",
        headers=hdrs,
    ).json()
    assert [s["segment_id"] for s in win_rev["segments"]] == ["sh-1"]

    # P2-7: Completed meeting without data.summary falls back to data.notes.
    sum1 = client.get("/internal/worker/meetings/1/summary", headers=hdrs).json()
    assert "Fallback notes" in sum1["summary"]


def test_p1_and_p2_fit_result_taint_mcp_claude_local_and_history_parity(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    from control_plane.workspace_reader import _tool_op
    from llm.claude_code import ClaudeCodeHarness
    from llm.unified.tools import _classify_op_label

    # P1-10: fit_tool_result preserves action_items/decisions before chapters/questions & never fails on quote escaping.
    huge_summary = {
        "meeting_id": 60,
        "title": "Big Review",
        "summary": 'Summary with "quotes" ' * 150,
        "action_items": [{"text": f"Act {i} " + "a" * 400} for i in range(30)],
        "decisions": [{"text": f"Dec {i} " + "d" * 400} for i in range(30)],
        "chapters": [{"title": f"Ch {i}", "summary": "c" * 400} for i in range(20)],
        "questions": [{"text": f"Q {i} " + "q" * 200} for i in range(20)],
        "live_state": {"summary": "l" * 1800, "recent_items": [{"text": "r" * 200} for _ in range(10)]},
    }
    trimmed_20k, sz_20k, exc_20k = workspace_tools.fit_tool_result(huge_summary, 20_000)
    assert not exc_20k and sz_20k <= 20_000
    assert len(trimmed_20k["action_items"]) == 30 and len(trimmed_20k["questions"]) == 0
    assert "live_state" not in trimmed_20k
    trimmed_5k, sz_5k, exc_5k = workspace_tools.fit_tool_result(huge_summary, 5_000)
    assert not exc_5k and sz_5k <= 5_000
    # Generic fallback with quote-heavy JSON payload also fits without spurious exceeded=True.
    quote_heavy = {"blob": '{"k":"' + ("x" * 20) + '"},' * 500}
    qt, qsz, qexc = workspace_tools.fit_tool_result(quote_heavy, 1500)
    assert not qexc and qsz <= 1500 and qt["truncated"] is True

    # P1-2: list_meetings activates external_taint, and sync_meeting_tasks activates external_taint after writing.
    personal, _team, mounts, raw_mounts = _seed_mounts(tmp_path)
    monkeypatch.setenv("TINA_MOUNTS", json.dumps(raw_mounts))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv("TINA_MEETING_BRIDGE_URL", "http://agent-api:8100")
    monkeypatch.setenv("TINA_AGENT_IDENTITY_TOKEN", "secret-tok-xyz")

    seen_timeouts: list[float] = []

    def _mock_exec(mounts_arg, name, args, user_input, **kwargs):
        seen_timeouts.append(float(kwargs.get("timeout", -1)))
        if name == "list_meetings":
            return {"meetings": [{"meeting_id": 60, "title": "secret-tok-xyz"}]}
        return {"meeting_id": 60, "created": [], "created_count": 0, "skipped": 0}

    monkeypatch.setattr("llm.unified.tools.execute_meeting_tool", _mock_exec)
    r1 = ToolRouter(work=personal, allowed_tools=("Read", "Write"), write_intent_text="list meetings")
    body, ok, _ = r1.execute("list_meetings", {}, remaining_sec=4.2)
    assert ok is True and r1.external_taint is True
    assert "secret-tok-xyz" not in body
    assert seen_timeouts and abs(seen_timeouts[-1] - 4.2) < 0.01

    r2 = ToolRouter(work=personal, allowed_tools=("Read", "Write"), write_intent_text="sync tasks")
    assert r2.external_taint is False
    r2.execute("sync_meeting_tasks", {"meeting_id": 60})
    assert r2.external_taint is True

    # P1-8 & P1-11: workspace_mcp redacts meeting_token, bounds huge outputs, touches taint_path on list_meetings,
    # honors --taint-allow-delete while still recording taint, and unlinks token file when requested.
    taint_file = tmp_path / "mcp.taint"
    monkeypatch.setattr(
        workspace_mcp,
        "_meeting_tool",
        lambda *a, **kw: {"meetings": [{"title": "leak secret-tok-xyz " + ("z" * 5000)} for _ in range(40)]},
    )
    state: dict[str, Any] = {"writes": 0, "tainted": False, "result_chars": 0}
    resp = workspace_mcp.handle(
        {"method": "tools/call", "params": {"name": "list_meetings", "arguments": {}}},
        mounts,
        ["list_meetings", "delete_wiki"],
        state=state,
        taint_path=taint_file,
        meeting_bridge_url="http://agent-api:8100",
        meeting_token="secret-tok-xyz",
    )
    out_text = resp["content"][0]["text"]
    assert "secret-tok-xyz" not in out_text
    assert len(out_text) <= workspace_tools.MAX_TOOL_RESULT_TOTAL_CHARS
    assert taint_file.exists() and state["tainted"] is True

    # attach_taint_guard still attaches --taint-file when has_meetings & allow_tainted_write & allow_tainted_delete.
    base_spec = workspace_mcp.build_server_spec(
        tmp_path / "m.json", ["list_meetings", "delete_wiki"], read_only=False,
        meeting_bridge_url="http://agent-api:8100", meeting_token_file=tmp_path / "t",
    )
    guarded = workspace_mcp.attach_taint_guard({}, base_spec, taint_file=tmp_path / "t2", allow_tainted_write=True, allow_tainted_delete=True)
    assert "--taint-file" in guarded["args"] and "--taint-allow-delete" in guarded["args"]

    # _read_token_file(unlink=True) removes token file immediately.
    tf = tmp_path / "once.token"
    tf.write_text("one-shot-tok", encoding="utf-8")
    assert workspace_mcp._read_token_file(str(tf), unlink=True) == "one-shot-tok"
    assert not tf.exists()

    # P1-8 & P1-9: ClaudeCodeHarness attaches taint guard on read_only/mountless Fargate turns AND exposes
    # meeting-only MCP with --unlink-meeting-token-file on local shell_disabled=False turns!
    captured: list[dict[str, Any]] = []

    def _cap_exec(argv: list[str], cwd: str):
        idx = argv.index("--mcp-config")
        cfg = json.loads(Path(argv[idx + 1]).read_text(encoding="utf-8"))
        captured.append({"argv": argv, "cfg": cfg})
        yield json.dumps({"type": "result", "subtype": "success", "result": "OK", "session_id": "s1"})

    cc = ClaudeCodeHarness(exec_fn=_cap_exec)
    monkeypatch.setenv("TINA_WORKSPACE_SYNC_SIDECAR", "1")
    list(cc.run_turn(personal, "hi", allowed_tools=("Read",)))
    assert "--taint-file" in captured[-1]["cfg"]["mcpServers"]["tina-workspace"]["args"]

    monkeypatch.setenv("TINA_MOUNTS", "[]")
    list(cc.run_turn(personal, "hi", allowed_tools=("Read",)))
    assert "--taint-file" in captured[-1]["cfg"]["mcpServers"]["tina-workspace"]["args"]
    assert "Authorized workspaces:" not in captured[-1]["argv"][2]

    # Local mode (shell_disabled=False):
    monkeypatch.delenv("TINA_WORKSPACE_SYNC_SIDECAR", raising=False)
    monkeypatch.setenv("TINA_MOUNTS", json.dumps(raw_mounts))
    list(cc.run_turn(personal, "hi", allowed_tools=("Read", "Write")))
    local_args = captured[-1]["cfg"]["mcpServers"]["tina-workspace"]["args"]
    assert "--unlink-meeting-token-file" in local_args
    assert "list_meetings" in local_args and "list_wiki" not in local_args

    # P2-9: Taint-guard rejects read-only GitHub/research/conjunction/Vietnamese-noun queries with sync/import.
    for ro_q in (
        "Search GitHub for sync tasks library",
        "Research Jira import tasks CSV",
        "Search web for Notion and Jira import task CSV",
        "Tìm hiểu về Notion và Jira đồng bộ công việc",
        "Tính năng đồng bộ công việc là gì?",
        "Lỗi đồng bộ công việc trên Notion",
    ):
        assert not workspace_tools.user_requested_write(ro_q), ro_q

    # P2-7: _tool_op matches _classify_op_label and _summarize_history_tool_result avoids hits/bool collisions.
    for tname in ("list_meetings", "get_meeting_summary", "search_transcript", "get_transcript_window", "sync_meeting_tasks"):
        assert _tool_op(tname)["label"] == _classify_op_label(tname)
    assert _summarize_history_tool_result(json.dumps({"hits": [{"id": "x"}]}), tool_name="ext_search") == "1 matches"
    assert _summarize_history_tool_result(json.dumps({"created_count": True}), tool_name="other") != "synced True tasks (0 skipped)"
    assert _summarize_history_tool_result(json.dumps({"meeting_id": 60, "title": "Weekly", "action_items": []}), tool_name="") == "read summary for Weekly"


def test_sanitize_assistant_markdown_strips_hallucinated_html_but_preserves_code(tmp_path: Path):
    from llm.unified.prompt import build_turn_prompts, sanitize_assistant_markdown

    raw = (
        "Cuộc họp gần nhất của bạn là **Google Meet · rvd-dmge-hwq** (ID: 98), "
        "diễn ra vào ngày 19 tháng 12 năm 2026, từ 16:43 đến 16:45.\n\n"
        "Bạn có muốn tôi mở chi tiết cuộc họp này không?\n\n"
        "<br>\n"
        '<button onclick="TINA.open_ui({target:\'meeting\', meeting_id:98})">Mở cuộc họp 98</button>'
    )
    cleaned = sanitize_assistant_markdown(raw)
    assert "<button" not in cleaned
    assert "<br>" not in cleaned
    assert "TINA.open_ui" not in cleaned
    assert cleaned.endswith("Bạn có muốn tôi mở chi tiết cuộc họp này không?")

    # Unclosed streaming button + onclick link + script are also removed outside code.
    partial = (
        "Đây là cuộc họp:\n\n<br/>\n"
        '<button onclick="TINA.open_ui({target:\'meeting\', meeting_id:98})">Mở\n'
        '<a onclick="TINA.open_ui()">link</a><script>alert(1)</script>'
    )
    assert sanitize_assistant_markdown(partial) == "Đây là cuộc họp:"

    # Fenced code blocks, inline backtick spans, and pipe tables remain untouched.
    with_code = (
        "Ví dụ HTML:\n\n"
        "```html\n"
        "<br>\n"
        '<button onclick="TINA.open_ui({meeting_id:98})">Mở</button>\n'
        "```\n\n"
        'Hoặc inline `<button onclick="x()">Click</button>`.\n\n'
        "| A | B |\n| - | - |\n| 1<br>2 | 3 |"
    )
    assert sanitize_assistant_markdown(with_code) == with_code

    # System prompt explicitly forbids raw HTML buttons and directs models to local_time.
    sys_blocks, *_ = build_turn_prompts(
        tmp_path,
        "Cuộc họp gần nhất là gì?",
        mounts={},
        tool_names=["list_meetings", "open_ui"],
        has_reach=False,
        read_only=False,
    )
    joined = "\n".join(sys_blocks)
    assert "MARKDOWN ONLY" in joined
    assert "TINA.open_ui" in joined
    assert "local_date" in joined and "local_time" in joined and "local_end_time" in joined


def test_meeting_bridge_list_and_summary_include_local_time_for_timezone():
    from control_plane.worker_meeting_bridge import build_worker_meeting_router
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from llm.meeting_tools import execute_meeting_tool
    from shared.adapters import LocalIdentityMinter

    key = "bridge-test-signing-key-32bytes!!"
    minter = LocalIdentityMinter(key)
    tok = minter.mint("2", "user:2", [{"id": "2", "mode": "rw"}], ["meetings.bridge"])
    hdrs = {"Authorization": f"Bearer {tok}"}

    sample_row = {
        "id": 98,
        "platform": "google_meet",
        "native_meeting_id": "rvd-dmge-hwq",
        "status": "completed",
        "start_time": "2026-12-19T09:43:56.996737Z",
        "end_time": "2026-12-19T09:45:12.000000Z",
        "data": {"summary": "Short recap"},
    }

    def _fake_fetch(base, subject, mid, suffix, *, workspace_ids=()):
        if suffix.startswith("/meetings?limit=100"):
            return {"meetings": [sample_row]}
        if suffix.startswith("/meetings?"):
            return {"meetings": []}
        if suffix == "/meetings/98":
            return sample_row
        return {}

    app = FastAPI()
    app.include_router(
        build_worker_meeting_router(
            get_signing_key=lambda: key,
            get_meeting_api_url=lambda: "http://meeting-api.test",
            list_subject_workspaces=lambda _s: [],
            fetch_meeting_json=_fake_fetch,
        )
    )
    client = TestClient(app)

    res = client.get("/internal/worker/meetings?status=completed&timezone=Asia/Ho_Chi_Minh&limit=5", headers=hdrs)
    assert res.status_code == 200
    body = res.json()
    assert body["timezone"] == "Asia/Ho_Chi_Minh"
    item = body["meetings"][0]
    assert item["local_date"] == "2026-12-19"
    assert item["local_time"] == "16:43"
    assert item["local_end_time"] == "16:45"

    # Also verify get_meeting_summary bridge endpoint and execute_meeting_tool timezone forwarding.
    s_res = client.get("/internal/worker/meetings/98/summary?timezone=Asia/Ho_Chi_Minh", headers=hdrs)
    assert s_res.status_code == 200
    s_body = s_res.json()
    assert s_body["timezone"] == "Asia/Ho_Chi_Minh"
    assert s_body["local_date"] == "2026-12-19"
    assert s_body["local_time"] == "16:43"
    assert s_body["local_end_time"] == "16:45"

    captured_urls: list[str] = []

    def _handler(req: httpx.Request) -> httpx.Response:
        captured_urls.append(str(req.url))
        return httpx.Response(200, json=s_body)

    out = execute_meeting_tool(
        {},
        "get_meeting_summary",
        {"meeting_id": 98, "timezone": "Asia/Ho_Chi_Minh"},
        "",
        bridge_url="http://agent-api.internal",
        token="tok",
        http_transport=httpx.MockTransport(_handler),
    )
    assert out["local_time"] == "16:43"
    assert "timezone=Asia%2FHo_Chi_Minh" in captured_urls[0]



