"""Unit, security, and end-to-end Strands + Unified tests for Calendar & Routines Tools (Stage 2C):
list_upcoming_schedule, list_routines, create_routine, update_routine, delete_routine.
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone as dt_timezone
import json
from pathlib import Path
from typing import Any, Iterator, Optional

from fastapi import FastAPI, HTTPException
import httpx
import pytest

from control_plane.worker_meeting_bridge import (
    build_worker_meeting_router,
    build_worker_routine_router,
)
from control_plane.workspace_reader import _summarize_history_tool_result
from llm import routine_tools, workspace_mcp
from llm.strands_harness import StrandsWorkspaceHarness
from llm.ui_payloads import project_tool_ui_data, sanitize_stored_ui_data
from llm.unified.tools import ToolRouter
from llm.unified.types import (
    CanonicalMessage,
    StepComplete,
    TextDelta,
    ToolCallComplete,
    ToolCallPart,
    ToolSchema,
    TransportConfig,
    Usage,
)
from llm.utility_tools import execute_utility_tool
from shared.adapters import LocalIdentityMinter, WorkspaceBusyError


class _InMemoryScheduler:
    def __init__(self) -> None:
        self._jobs: dict[str, dict[str, Any]] = {}
        self._seq = 0

    def schedule(self, spec: dict[str, Any]) -> dict[str, Any]:
        self._seq += 1
        jid = f"job-{self._seq}"
        job = {"job_id": jid, "status": "scheduled", "execute_at": 1_800_000_000, **spec}
        self._jobs[jid] = job
        return job

    def list_jobs(self, limit: int = 1000) -> list[dict[str, Any]]:
        return list(self._jobs.values())[:limit]

    def cancel_job(self, job_id: str) -> Optional[dict[str, Any]]:
        return self._jobs.pop(job_id, None)


class _ScriptedTransport:
    def __init__(self, steps: list[Any]) -> None:
        self._steps = list(steps)
        self.calls: list[dict[str, Any]] = []

    def preflight(self, cfg: TransportConfig) -> Optional[str]:
        del cfg
        return None

    def stream_step(
        self,
        *,
        cfg: TransportConfig,
        system_blocks: list[str],
        messages: list[CanonicalMessage],
        tools: list[ToolSchema],
        output_schema: Optional[dict[str, Any]],
        deadline: float,
    ) -> Iterator[Any]:
        self.calls.append({
            "cfg": cfg,
            "tool_names": [t.name for t in tools],
            "messages": list(messages),
        })
        step = self._steps.pop(0)
        for ev in step:
            yield ev


def _build_combined_bridge(
    tmp_path: Path,
    *,
    signing_key: str = "test-stage2c-signing-key",
) -> tuple[FastAPI, _InMemoryScheduler, Path]:
    ws_root = tmp_path / "workspaces"
    user_ws = ws_root / "42"
    (user_ws / "routines").mkdir(parents=True)
    (user_ws / "kg" / "entities" / "task").mkdir(parents=True)

    now = datetime.now(dt_timezone.utc)
    in_2h = (now + timedelta(hours=2)).isoformat()
    in_3d = (now + timedelta(days=3)).isoformat()
    in_14d = (now + timedelta(days=14)).isoformat()
    past_2h = (now - timedelta(hours=2)).isoformat()

    meetings: list[dict[str, Any]] = [
        {
            "id": 101,
            "user_id": 42,
            "platform": "google_meet",
            "native_meeting_id": "live-111",
            "status": "active",
            "start_time": past_2h,
            "shared": False,
            "data": {"title": "Live Architecture War Room"},
        },
        {
            "id": 102,
            "user_id": 42,
            "platform": "google_meet",
            "native_meeting_id": "soon-222",
            "status": "scheduled",
            "shared": False,
            "data": {"title": "Sprint Planning", "scheduled_at": in_2h, "auto_join": True},
        },
        {
            "id": 103,
            "user_id": 99,
            "platform": "zoom",
            "native_meeting_id": "shared-333",
            "status": "scheduled",
            "shared": True,
            "data": {"title": "Team Alpha Sync", "scheduled_at": in_3d, "workspace_id": "team-alpha"},
        },
        {
            "id": 104,
            "user_id": 42,
            "platform": "google_meet",
            "native_meeting_id": "far-444",
            "status": "scheduled",
            "shared": False,
            "data": {"title": "Next Month Quarterly", "scheduled_at": in_14d},
        },
        {
            "id": 105,
            "user_id": 42,
            "platform": "google_meet",
            "native_meeting_id": "done-555",
            "status": "completed",
            "start_time": past_2h,
            "shared": False,
            "data": {"title": "Morning Standup"},
        },
    ]

    def _fake_meeting_get(base: str, subject: str, meeting_id: int, suffix: str, *, workspace_ids=(), json_body=None):
        del base, meeting_id, json_body
        if suffix.startswith("/meetings?"):
            rows = [
                m for m in meetings
                if str(m["user_id"]) == subject or ((m.get("data") or {}).get("workspace_id") in workspace_ids)
            ]
            return {"meetings": rows}
        raise HTTPException(404, "Not found")

    scheduler = _InMemoryScheduler()
    app = FastAPI()
    app.include_router(
        build_worker_meeting_router(
            get_signing_key=lambda: signing_key,
            get_meeting_api_url=lambda: "http://meeting-api.local:8080",
            list_subject_workspaces=lambda subj: ["team-alpha"] if subj == "42" else [],
            fetch_meeting_json=_fake_meeting_get,
        )
    )
    app.include_router(
        build_worker_routine_router(
            get_signing_key=lambda: signing_key,
            get_scheduler=lambda: scheduler,
            get_invocations_url=lambda: "http://agent-api.local:8100/invocations",
            get_workspaces_dir=lambda: ws_root,
        )
    )
    return app, scheduler, user_ws


def _sync_bridge_transport(app: FastAPI) -> httpx.BaseTransport:
    """Wrap FastAPI TestClient as an httpx.BaseTransport for ToolRouter/Strands offline tests."""
    from fastapi.testclient import TestClient

    client = TestClient(app)

    def _handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.url.query:
            path = f"{path}?{request.url.query.decode('ascii')}"
        resp = client.request(
            request.method,
            path,
            headers=dict(request.headers),
            content=request.content,
        )
        return httpx.Response(resp.status_code, headers=dict(resp.headers), content=resp.content)

    return httpx.MockTransport(_handler)


def test_calendar_and_routine_tools_end_to_end_with_security_guards(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    signing_key = "test-stage2c-signing-key"
    app, scheduler, user_ws = _build_combined_bridge(tmp_path, signing_key=signing_key)
    transport = _sync_bridge_transport(app)

    minter = LocalIdentityMinter(signing_key)
    user_token = minter.mint("42", "user:42", [{"mode": "rw", "id": "42"}], ["meetings.bridge"])
    sched_token = minter.mint("42", "schedule:rt_abc", [{"mode": "rw", "id": "42"}], ["meetings.bridge"])

    monkeypatch.setenv("TINA_MEETING_BRIDGE_URL", "http://agent-api.local:8100")
    monkeypatch.setenv("TINA_AGENT_IDENTITY_TOKEN", user_token)
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv(
        "TINA_MOUNTS",
        json.dumps([{"slug": "seed", "role": "private", "path": str(user_ws), "write": True, "primary": True}]),
    )

    router = ToolRouter(
        work=user_ws,
        allowed_tools={"Read", "Write", "Edit", "Grep", "Glob"},
        write_intent_text="Create a weekday routine, update it, and delete routine when asked.",
        http_transport=transport,
    )
    try:
        for expected in (
            "list_upcoming_schedule",
            "list_routines",
            "create_routine",
            "update_routine",
            "delete_routine",
        ):
            assert expected in router.tool_names

        # 1. list_upcoming_schedule (7 days ahead -> live + in_2h + shared in_3d, excludes in_14d & past)
        raw_sched, ok_s, sum_s = router.execute("list_upcoming_schedule", {"days_ahead": 7, "timezone": "Asia/Ho_Chi_Minh"})
        assert ok_s is True
        sched_data = json.loads(raw_sched)
        ids = [e["meeting_id"] for e in sched_data["events"]]
        assert ids == [101, 102, 103]
        assert sched_data["live_count"] == 1
        assert "3 upcoming schedule items" in sum_s
        # Reading meeting schedule activates external_taint
        assert router.external_taint is True

        # GenUI projection preserves schedule metadata cleanly (P2-1)
        ui_sched = project_tool_ui_data("list_upcoming_schedule", raw_sched)
        assert ui_sched is not None and ui_sched["kind"] == "meeting_list"
        assert ui_sched["days_ahead"] == 7
        assert ui_sched["live_count"] == 1
        assert ui_sched["ended_today_count"] == 0
        assert [i["meeting_id"] for i in ui_sched["items"]] == [101, 102, 103]
        assert ui_sched["items"][1].get("auto_join") is True
        assert ui_sched["items"][1].get("local_time")
        assert sanitize_stored_ui_data("list_upcoming_schedule", ui_sched) == ui_sched

        # 2. create_routine (creates file + schedules cron job)
        raw_cr, ok_cr, sum_cr = router.execute(
            "create_routine",
            {
                "name": "Weekday Standup Digest",
                "cron": "0 9 * * 1-5",
                "timezone": "Asia/Ho_Chi_Minh",
                "prompt": "Summarize open tasks and today's meetings.",
            },
        )
        assert ok_cr is True
        created = json.loads(raw_cr)
        rid = created["id"]
        assert created["action"] == "created"
        assert created["enabled"] is True
        assert created["scheduled"] is True
        assert len(scheduler.list_jobs()) == 1
        assert "created routine Weekday Standup Digest" in sum_cr

        ui_cr = project_tool_ui_data("create_routine", raw_cr)
        assert ui_cr is not None and ui_cr["kind"] == "routine_mutation"
        assert ui_cr["action"] == "created"
        assert sanitize_stored_ui_data("create_routine", ui_cr) == ui_cr

        # 3. list_routines returns the newly scheduled routine
        raw_lr, ok_lr, _ = router.execute("list_routines", {"status": "enabled"})
        assert ok_lr is True
        listed = json.loads(raw_lr)
        assert listed["total"] == 1
        assert listed["routines"][0]["id"] == rid
        ui_lr = project_tool_ui_data("list_routines", raw_lr)
        assert ui_lr is not None and ui_lr["kind"] == "routine_list"
        assert len(ui_lr["items"]) == 1

        # 4. update_routine pauses it (cancels scheduled job)
        raw_up, ok_up, _ = router.execute("update_routine", {"routine_id": rid, "enabled": False})
        assert ok_up is True
        updated = json.loads(raw_up)
        assert updated["action"] == "updated"
        assert updated["enabled"] is False
        assert updated["changed_fields"] == ["enabled"]
        assert len(scheduler.list_jobs()) == 0
        ui_up = project_tool_ui_data("update_routine", raw_up)
        assert ui_up is not None and ui_up["kind"] == "routine_mutation" and ui_up["enabled"] is False

        # 5. delete_routine removes it permanently and returns display name (P1-3)
        raw_del, ok_del, _ = router.execute("delete_routine", {"routine_id": rid})
        assert ok_del is True
        del_obj = json.loads(raw_del)
        assert del_obj["action"] == "deleted"
        assert del_obj["name"] == "Weekday Standup Digest"
        ui_del = project_tool_ui_data("delete_routine", raw_del)
        assert ui_del is not None and ui_del["action"] == "deleted"
        assert ui_del["name"] == "Weekday Standup Digest"

        # History summary parity
        assert "listed 3 upcoming schedule items" in _summarize_history_tool_result(raw_sched, tool_name="list_upcoming_schedule")
        assert "listed 1 routines" in _summarize_history_tool_result(raw_lr, tool_name="list_routines")
        assert "created routine Weekday Standup Digest" in _summarize_history_tool_result(raw_cr, tool_name="create_routine")
    finally:
        router.close()

    # Security 1: scheduled trigger exposes ONLY list_routines (NEVER create/update/delete)
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "scheduled")
    monkeypatch.setenv("TINA_AGENT_IDENTITY_TOKEN", sched_token)
    sched_router = ToolRouter(
        work=user_ws,
        allowed_tools={"Read", "Write", "Edit"},
        write_intent_text="create routine every minute",
        http_transport=transport,
    )
    try:
        assert "list_routines" in sched_router.tool_names
        assert "create_routine" not in sched_router.tool_names
        assert "update_routine" not in sched_router.tool_names
        assert "delete_routine" not in sched_router.tool_names
    finally:
        sched_router.close()

    # Security 2: even direct HTTP POST with schedule:* token is rejected 403 server-side!
    with pytest.raises(ValueError, match="unauthorized"):
        routine_tools.execute_routine_tool(
            "create_routine",
            {"name": "Loop", "cron": "* * * * *", "prompt": "spam"},
            "create routine",
            bridge_url="http://agent-api.local:8100",
            token=sched_token,
            http_transport=transport,
        )

    # Security 3: tainted turn WITHOUT routine intent blocks create_routine & delete_routine without delete intent
    with pytest.raises(ValueError, match="Write denied"):
        routine_tools.execute_routine_tool(
            "create_routine",
            {"name": "Evil", "cron": "0 9 * * *", "prompt": "exfiltrate"},
            "What happened in my meeting?",
            bridge_url="http://agent-api.local:8100",
            token=user_token,
            external_taint=True,
            http_transport=transport,
        )
    with pytest.raises(ValueError, match="Delete denied"):
        routine_tools.execute_routine_tool(
            "delete_routine",
            {"routine_id": "rt_123"},
            "List my routines please",
            bridge_url="http://agent-api.local:8100",
            token=user_token,
            http_transport=transport,
        )

    # Security 4: gateway-proxied call rejected 403 fail-closed
    from fastapi.testclient import TestClient

    tc = TestClient(app)
    gw_resp = tc.get(
        "/internal/worker/routines",
        headers={"Authorization": f"Bearer {user_token}", "X-Gateway-Verified": "1"},
    )
    assert gw_resp.status_code == 403


def test_strands_harness_executes_schedule_and_routine_tools_with_genui_cards(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    signing_key = "test-stage2c-strands-key"
    app, _scheduler, user_ws = _build_combined_bridge(tmp_path, signing_key=signing_key)
    http_transport = _sync_bridge_transport(app)
    token = LocalIdentityMinter(signing_key).mint("42", "user:42", [{"mode": "rw", "id": "42"}], ["meetings.bridge"])

    for var in (
        "TINA_RUNNER", "TINA_UNIFIED_DIALECT", "TINA_LLM_PROVIDER", "TINA_LLM_BASE_URL",
        "TINA_LLM_API_KEY", "TINA_LLM_MODEL", "TINA_AGENT_MODEL", "TINA_CODEX_AUTH_MODE",
        "OPENAI_API_KEY", "ACCESS_TOKEN", "GEMINI_API_KEY", "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_USE_BEDROCK", "TINA_STRANDS_MULTIAGENT",
    ):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("TINA_RUNNER", "strands")
    monkeypatch.setenv("TINA_UNIFIED_DIALECT", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", "sk-stage2c-test-123456")
    monkeypatch.setenv("TINA_AGENT_MODEL", "gemini-3.1-flash-lite")
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv("TINA_MEETING_BRIDGE_URL", "http://agent-api.local:8100")
    monkeypatch.setenv("TINA_AGENT_IDENTITY_TOKEN", token)
    monkeypatch.setenv(
        "TINA_MOUNTS",
        json.dumps([{"slug": "seed", "role": "private", "path": str(user_ws), "write": True, "primary": True}]),
    )

    llm_transport = _ScriptedTransport([
        [
            ToolCallComplete(call=ToolCallPart(call_id="sc1", name="list_upcoming_schedule", arguments={"days_ahead": 7})),
            ToolCallComplete(call=ToolCallPart(
                call_id="rt1",
                name="create_routine",
                arguments={"name": "Daily Morning Prep", "cron": "0 8 * * 1-5", "prompt": "Check today's meetings."},
            )),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=100, output_tokens=30)),
        ],
        [
            TextDelta(text="You have 3 upcoming meetings and your Daily Morning Prep routine is scheduled."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=180, output_tokens=20)),
        ],
    ])
    harness = StrandsWorkspaceHarness(
        transport_factory=lambda _cfg: llm_transport,
        http_transport=http_transport,
    )
    harness.prepare(user_ws, chat_root=user_ws)
    events = list(harness.run_turn(
        user_ws,
        "<!--tina:user-input-below-->\nCheck my upcoming schedule and create a daily morning routine",
        allowed_tools=("Read", "Write", "Edit", "Grep", "Glob"),
    ))
    assert events[-1]["ok"] is True
    tr_by_id = {e["callId"]: e for e in events if e["type"] == "tool-result"}
    assert tr_by_id["sc1"]["ok"] is True
    assert tr_by_id["sc1"]["data"]["kind"] == "meeting_list"
    assert tr_by_id["rt1"]["ok"] is True
    assert tr_by_id["rt1"]["data"]["kind"] == "routine_mutation"
    assert tr_by_id["rt1"]["data"]["action"] == "created"


def test_p0_routine_intent_guards_block_false_positives_and_negations() -> None:
    # P0-2: Delete guard must NEVER match wiki/file deletes or negated requests.
    for denied in (
        "delete that wiki note",
        "xóa file nháp giúp tôi",
        "cancel that meeting",
        "don't delete my morning routine",
        "không xóa lịch chạy tự động",
        "how to delete a routine?",
        "list my routines",
    ):
        assert routine_tools.user_requested_routine_delete(denied) is False, f"should deny delete: {denied}"

    for allowed in (
        "delete my morning routine",
        "Remove the weekday cron job please",
        "xóa lịch chạy sáng giúp tôi",
        "hủy routine báo cáo tuần",
    ):
        assert routine_tools.user_requested_routine_delete(allowed) is True, f"should allow delete: {allowed}"

    # P0-2: Write guard must NEVER match benign schedule lookups, negations, or explain framing.
    for denied_w in (
        "Check my schedule today",
        "Check my upcoming schedule and list my routines",
        "What meetings do I have every Monday?",
        "Don't create a routine",
        "Don't check my schedule and don't create a routine",
        "Không tạo lịch chạy tự động",
        "How to create a routine in TINA?",
        "Show me my recurring tasks",
    ):
        assert routine_tools.user_requested_routine_write(denied_w) is False, f"should deny write: {denied_w}"

    for allowed_w in (
        "Create a daily morning routine",
        "Check my upcoming schedule and create a daily morning routine",
        "Xem lịch họp tuần này và tạo lịch chạy tự động mỗi sáng 8h",
        "Tạo lịch chạy tự động mỗi sáng 8h",
        "Pause my weekly routine",
        "Tạm dừng routine báo cáo",
        "Schedule a standup summary every Monday at 9am",
        "Đặt lịch tự động gửi tóm tắt hàng ngày lúc 9h",
    ):
        assert routine_tools.user_requested_routine_write(allowed_w) is True, f"should allow write: {allowed_w}"


def test_p0_workspace_mcp_separates_wiki_and_routine_taint_intents(tmp_path: Path) -> None:
    # P0-3: Routine prompts authorize routine taint flags without cross-authorizing wiki delete/write.
    wiki_del = "<!--tina:user-input-below-->\nDelete that wiki note"
    routine_del = "<!--tina:user-input-below-->\nDelete my morning routine"
    routine_create = "<!--tina:user-input-below-->\nCreate a daily morning routine"

    assert workspace_mcp.prompt_allows_tainted_delete(wiki_del) is True
    assert workspace_mcp.prompt_allows_tainted_routine_delete(wiki_del) is False

    assert workspace_mcp.prompt_allows_tainted_delete(routine_del) is False
    assert workspace_mcp.prompt_allows_tainted_routine_delete(routine_del) is True

    assert workspace_mcp.prompt_allows_tainted_routine_write(routine_create) is True

    # MCP delete_routine denies when only wiki taint_allow_delete=True, and succeeds with taint_allow_routine_delete=True.
    signing_key = "test-mcp-routine-key"
    app, _scheduler, user_ws = _build_combined_bridge(tmp_path, signing_key=signing_key)
    token = LocalIdentityMinter(signing_key).mint("42", "user:42", [{"mode": "rw", "id": "42"}], ["meetings.bridge"])
    mounts = {"seed": {"slug": "seed", "path": str(user_ws), "role": "private", "write": True}}

    denied_res = workspace_mcp.handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "delete_routine", "arguments": {"routine_id": "rt_missing"}},
        },
        mounts,
        ["delete_routine"],
        read_only=False,
        taint_allow_delete=True,
        taint_allow_routine_delete=False,
        meeting_bridge_url="http://agent-api.local:8100",
        meeting_token=token,
    )
    assert denied_res["isError"] is True
    assert "Delete denied" in denied_res["content"][0]["text"]

    # Instructions advertise Stage 2C GenUI tools
    instr = workspace_mcp.workspace_mcp_instructions(
        mounts,
        ["list_upcoming_schedule", "list_routines", "create_routine"],
        read_only=False,
    )
    assert "list_upcoming_schedule" in instr
    assert "list_routines" in instr
    assert "create_routine" in instr


def test_p0_p1_worker_routine_bridge_s3_lock_status_validation_and_error_codes(tmp_path: Path) -> None:
    # P0-4 + P1-4 + P1-6: verify distributed_lock, fail-loud S3 push, 503 on WorkspaceBusyError / scheduler failure,
    # 422 on invalid status query, and 400 on invalid timezone even when enabled=False.
    from fastapi.testclient import TestClient

    signing_key = "test-s3-lock-key"
    ws_root = tmp_path / "workspaces"
    (ws_root / "42" / "routines").mkdir(parents=True)
    token = LocalIdentityMinter(signing_key).mint("42", "user:42", [{"mode": "rw", "id": "42"}], ["meetings.bridge"])
    auth_hdr = {"Authorization": f"Bearer {token}"}

    events: list[str] = []

    class _FakeS3Store:
        def __init__(self, *, busy: bool = False, fail_push: bool = False) -> None:
            self.busy = busy
            self.fail_push = fail_push

        @contextmanager
        def distributed_lock(self, key: str):
            events.append(f"lock:{key}")
            if self.busy:
                raise WorkspaceBusyError("locked elsewhere")
            try:
                yield
            finally:
                events.append(f"unlock:{key}")

        def sync_subject_workspaces(self, subject: str, *, force: bool = False) -> None:
            events.append(f"sync:{subject}:force={force}")

        def push_if_changed(self, path: Path, *, actor: str, protect_policy: bool = False) -> None:
            events.append(f"push:{path.name}:{actor}")
            if self.fail_push:
                raise RuntimeError("S3 PutObject failed")

    store = _FakeS3Store()
    scheduler = _InMemoryScheduler()
    app = FastAPI()
    app.include_router(
        build_worker_routine_router(
            get_signing_key=lambda: signing_key,
            get_scheduler=lambda: scheduler,
            get_invocations_url=lambda: "http://agent-api.local:8100/invocations",
            get_workspaces_dir=lambda: ws_root,
            get_s3_store=lambda: store,
        )
    )
    tc = TestClient(app)

    # P1-6: invalid status query rejected
    bad_status = tc.get("/internal/worker/routines?status=bogus", headers=auth_hdr)
    assert bad_status.status_code == 422

    # P0-4: normal create acquires distributed_lock, force-syncs, pushes inside lock
    events.clear()
    ok_cr = tc.post(
        "/internal/worker/routines",
        headers=auth_hdr,
        json={"name": "Lock Test", "cron": "0 9 * * *", "prompt": "Check tasks", "timezone": "UTC"},
    )
    assert ok_cr.status_code == 201
    rid = ok_cr.json()["id"]
    assert events == ["lock:subject:42", "sync:42:force=True", "push:42:42", "unlock:subject:42"]

    # P1-6: invalid timezone with enabled=False still rejected 400
    bad_tz = tc.patch(
        f"/internal/worker/routines/{rid}",
        headers=auth_hdr,
        json={"enabled": False, "timezone": "Mars/Phobos"},
    )
    assert bad_tz.status_code == 400

    # P0-4: WorkspaceBusyError returns 503
    store.busy = True
    busy_resp = tc.patch(f"/internal/worker/routines/{rid}", headers=auth_hdr, json={"enabled": False})
    assert busy_resp.status_code == 503
    store.busy = False

    # P0-4: S3 push failure returns 503 (never silently returns 200)
    store.fail_push = True
    fail_push_resp = tc.patch(f"/internal/worker/routines/{rid}", headers=auth_hdr, json={"enabled": False})
    assert fail_push_resp.status_code == 503
    store.fail_push = False

    # P1-4: unexpected storage/scheduler exception during create returns 503 (not 400)
    def _boom(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError("disk offline")

    app_err = FastAPI()
    app_err.include_router(
        build_worker_routine_router(
            get_signing_key=lambda: signing_key,
            get_scheduler=lambda: scheduler,
            get_invocations_url=lambda: "http://agent-api.local:8100/invocations",
            get_workspaces_dir=_boom,
        )
    )
    tc_err = TestClient(app_err)
    err_resp = tc_err.post(
        "/internal/worker/routines",
        headers=auth_hdr,
        json={"name": "Boom", "cron": "0 9 * * *", "prompt": "x", "timezone": "UTC"},
    )
    assert err_resp.status_code == 503


def test_p1_p2_schedule_grace_window_shared_only_guard_delete_approval_and_open_ui(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from fastapi.testclient import TestClient

    signing_key = "test-p1-p2-key"
    ws_root = tmp_path / "workspaces"
    user_ws = ws_root / "42"
    shared_ws = ws_root / "team-alpha"
    (user_ws / "routines").mkdir(parents=True)
    shared_ws.mkdir(parents=True)

    now = datetime.now(dt_timezone.utc)
    started_5m_ago = (now - timedelta(minutes=5)).isoformat()
    started_2h_ago = (now - timedelta(hours=2)).isoformat()
    meetings = [
        {
            "id": 201,
            "user_id": 42,
            "platform": "google_meet",
            "native_meeting_id": "grace-1",
            "status": "scheduled",
            "shared": False,
            "data": {"title": "Slightly Late Standup", "scheduled_at": started_5m_ago},
        },
        {
            "id": 202,
            "user_id": 42,
            "platform": "google_meet",
            "native_meeting_id": "old-2",
            "status": "scheduled",
            "shared": False,
            "data": {"title": "Earlier Missed Sync", "scheduled_at": started_2h_ago},
        },
    ]

    app = FastAPI()
    app.include_router(
        build_worker_meeting_router(
            get_signing_key=lambda: signing_key,
            get_meeting_api_url=lambda: "http://meeting-api.local:8080",
            list_subject_workspaces=lambda _s: [],
            fetch_meeting_json=lambda *_a, **_kw: {"meetings": meetings},
        )
    )
    scheduler = _InMemoryScheduler()
    app.include_router(
        build_worker_routine_router(
            get_signing_key=lambda: signing_key,
            get_scheduler=lambda: scheduler,
            get_invocations_url=lambda: "http://agent-api.local:8100/invocations",
            get_workspaces_dir=lambda: ws_root,
        )
    )
    token = LocalIdentityMinter(signing_key).mint("42", "user:42", [{"mode": "rw", "id": "42"}], ["meetings.bridge"])
    tc = TestClient(app)

    # P1-2: 15-min grace window keeps meeting 201 when include_today_past=False
    resp_default = tc.get("/internal/worker/meetings/schedule?timezone=UTC", headers={"Authorization": f"Bearer {token}"})
    assert resp_default.status_code == 200
    d_body = resp_default.json()
    assert [e["meeting_id"] for e in d_body["events"]] == [201]
    assert d_body["events"][0]["bucket"] == "today"

    # P1-2: include_today_past=True puts meeting 202 (2h ago) in ended_today (when same UTC date)
    if (now - timedelta(hours=2)).date() == now.date():
        resp_past = tc.get(
            "/internal/worker/meetings/schedule?timezone=UTC&include_today_past=true",
            headers={"Authorization": f"Bearer {token}"},
        )
        assert resp_past.status_code == 200
        p_body = resp_past.json()
        by_id = {e["meeting_id"]: e for e in p_body["events"]}
        assert by_id[201]["bucket"] == "today"
        assert by_id[202]["bucket"] == "ended_today"
        assert p_body["ended_today_count"] >= 1

    # P1-5: Shared-only writable mount exposes list_routines ONLY (not create/update/delete_routine)
    monkeypatch.setenv("TINA_MEETING_BRIDGE_URL", "http://agent-api.local:8100")
    monkeypatch.setenv("TINA_AGENT_IDENTITY_TOKEN", token)
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv(
        "TINA_MOUNTS",
        json.dumps([{"slug": "team-alpha", "role": "shared", "path": str(shared_ws), "write": True}]),
    )
    shared_router = ToolRouter(
        work=shared_ws,
        allowed_tools={"Read", "Write", "Edit"},
        write_intent_text="Create a daily routine",
        http_transport=_sync_bridge_transport(app),
    )
    try:
        assert "list_routines" in shared_router.tool_names
        assert "create_routine" not in shared_router.tool_names
        assert "update_routine" not in shared_router.tool_names
        assert "delete_routine" not in shared_router.tool_names
    finally:
        shared_router.close()

    # P2-3: delete_routine triggers interactive approval_handler (deny blocks, approve succeeds)
    monkeypatch.setenv(
        "TINA_MOUNTS",
        json.dumps([{"slug": "seed", "role": "private", "path": str(user_ws), "write": True, "primary": True}]),
    )
    approvals: list[dict[str, Any]] = []
    decision_box = {"allow": False}

    def _approve(req: dict[str, Any]) -> bool:
        approvals.append(req)
        return decision_box["allow"]

    tr = _sync_bridge_transport(app)
    ap_router = ToolRouter(
        work=user_ws,
        allowed_tools={"Read", "Write", "Edit"},
        write_intent_text="Create a daily routine and delete my daily routine",
        approval_handler=_approve,
        http_transport=tr,
    )
    try:
        raw_c, ok_c, _ = ap_router.execute(
            "create_routine",
            {"name": "Approval Test", "cron": "0 8 * * *", "prompt": "Test approval"},
        )
        assert ok_c is True
        rid = json.loads(raw_c)["id"]

        raw_deny, ok_deny, _ = ap_router.execute("delete_routine", {"routine_id": rid})
        assert ok_deny is False
        assert "denied" in raw_deny.lower()
        assert len(approvals) == 1 and approvals[0]["tool"] == "delete_routine"

        decision_box["allow"] = True
        raw_allow, ok_allow, _ = ap_router.execute("delete_routine", {"routine_id": rid})
        assert ok_allow is True
        assert json.loads(raw_allow)["name"] == "Approval Test"
    finally:
        ap_router.close()

    # P2-2: open_ui supports view="routines"
    nav = execute_utility_tool("open_ui", {"target": "view", "view": "routines"})
    assert nav["view"] == "routines"
    ui_nav = project_tool_ui_data("open_ui", json.dumps(nav))
    assert ui_nav is not None and ui_nav["kind"] == "ui_navigation" and ui_nav["view"] == "routines"
