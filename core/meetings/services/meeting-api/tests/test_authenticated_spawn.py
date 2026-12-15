"""Authenticated-bot spawn wiring (#724 C2) + per-identity serialization (#725 C2).

Drives the SHIPPED ``request_bot`` over the in-memory fakes, offline. The deployment-scoped
``BOT_AUTHENTICATED`` knob makes every stock ``POST /bots`` spawn carry the sealed invocation.v1
auth block; without the knob the invocation carries none of it (the anonymous flow untouched).
Config gaps refuse loud (503-shaped) before any DB write; a second concurrent spawn against the
same stored session is refused with a typed 409 naming the conflicting meeting.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import json

from fastapi.testclient import TestClient
import pytest

from meeting_api import create_app
from meeting_api.bot_spawn import (
    AuthSessionBusy,
    AuthSessionNotConfigured,
    AuthSessionQuarantined,
    DuplicateMeeting,
    SpawnFailed,
    build_invocation,
    mint_meeting_token,
    parse_bot_userdata_pool,
    request_bot,
)
from meeting_api.bot_spawn.auto_join import auto_join_tick
from meeting_api.bot_spawn.fakes import FakeRuntimeClient, InMemoryMeetingRepo
from meeting_api.bot_spawn.invocation import conforms_invocation
from meeting_api.bot_spawn.ports import select_bot_userdata_from_pool

SECRET = "test-admin-token"
USER = 7

AUTH_FIELDS = ("authenticated", "userdataS3Path", "s3Endpoint", "s3Bucket", "s3AccessKey", "s3SecretKey")


def _set_auth_env(monkeypatch, **overrides):
    env = {
        "BOT_AUTHENTICATED": "true",
        "BOT_USERDATA_S3_PATH": "userdata/bot-identity-1",
        "BOT_S3_ENDPOINT": "http://minio:9000",
        "BOT_S3_BUCKET": "tina",
        "BOT_S3_ACCESS_KEY": "userdata-key",
        "BOT_S3_SECRET_KEY": "userdata-secret",
        "TRANSCRIPTION_SERVICE_URL": "http://localhost:8083",
        "TRANSCRIPTION_SERVICE_TOKEN": "tok-test",
    }
    env.update(overrides)
    for k, v in env.items():
        if v is None:
            monkeypatch.delenv(k, raising=False)
        else:
            monkeypatch.setenv(k, v)


async def _spawn(repo, runtime, native_id="abc-defg-hij", *, user_id=USER, continue_meeting=False):
    return await request_bot(
        repo, runtime, user_id=user_id, platform="google_meet",
        native_meeting_id=native_id, bot_name="TINA",
        continue_meeting=continue_meeting,
        redis_url="redis://redis:6379/0", meeting_api_url="http://meeting-api:8080",
        token_secret=SECRET,
    )


# ── unit: build_invocation carries the sealed auth block ─────────────────────────────────────────

def test_build_invocation_carries_auth_block():
    token = mint_meeting_token(1, USER, "google_meet", "abc-defg-hij", secret=SECRET)
    base = dict(meeting_id=1, platform="google_meet",
                meeting_url="https://meet.google.com/abc-defg-hij", bot_name="TINA",
                token=token, native_meeting_id="abc-defg-hij", connection_id="conn-1",
                redis_url="redis://redis:6379/0")
    inv = build_invocation(**base, authenticated=True, userdata_s3_path="userdata/id-1",
                           s3_endpoint="http://minio:9000", s3_bucket="tina",
                           s3_access_key="k", s3_secret_key="s")
    conforms_invocation(inv)
    assert inv["authenticated"] is True
    assert inv["userdataS3Path"] == "userdata/id-1"
    assert inv["s3Endpoint"] == "http://minio:9000"
    assert inv["s3Bucket"] == "tina"
    # negative control: without the params, NO auth field ships (None-stripped).
    plain = build_invocation(**base)
    assert not any(f in plain for f in AUTH_FIELDS)


# ── flow: the deployment knob populates every spawn ──────────────────────────────────────────────

async def test_knob_populates_stock_post_bots_spawn(monkeypatch):
    _set_auth_env(monkeypatch)
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    await _spawn(repo, runtime)
    inv = json.loads(runtime.specs[0]["env"]["TINA_BOT_CONFIG"])
    conforms_invocation(inv)
    assert inv["authenticated"] is True
    assert inv["userdataS3Path"] == "userdata/bot-identity-1"
    assert inv["s3AccessKey"] == "userdata-key"
    assert inv["s3SecretKey"] == "userdata-secret"


async def test_knob_off_ships_no_auth_fields(monkeypatch):
    """Base control: without the knob the invocation is the anonymous shape — zero auth fields."""
    _set_auth_env(monkeypatch, BOT_AUTHENTICATED=None)
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    await _spawn(repo, runtime)
    inv = json.loads(runtime.specs[0]["env"]["TINA_BOT_CONFIG"])
    assert not any(f in inv for f in AUTH_FIELDS)


async def test_incomplete_config_refuses_before_any_db_write(monkeypatch):
    _set_auth_env(monkeypatch, BOT_S3_BUCKET=None)
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    with pytest.raises(AuthSessionNotConfigured):
        await _spawn(repo, runtime)
    assert repo._meetings == {}          # refused BEFORE the meeting-row insert
    assert runtime.specs == []           # nothing spawned


# ── per-identity serialization (#725 C2): one stored session, one live bot ───────────────────────

async def test_second_concurrent_authenticated_spawn_refused(monkeypatch):
    _set_auth_env(monkeypatch)
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    first = await _spawn(repo, runtime, native_id="aaa-aaaa-aaa")
    with pytest.raises(AuthSessionBusy) as exc:
        await _spawn(repo, runtime, native_id="bbb-bbbb-bbb")   # different meeting, same identity
    assert exc.value.conflicting_meeting_id == first["id"]      # refusal names the conflict
    assert str(first["id"]) in str(exc.value)
    assert len(runtime.specs) == 1                              # exactly one bot ran


async def test_terminal_meeting_releases_the_identity(monkeypatch):
    """Negative control: once the first meeting is terminal, the next spawn proceeds — the
    serialization gate holds only while the session is actually in use."""
    _set_auth_env(monkeypatch)
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    first = await _spawn(repo, runtime, native_id="aaa-aaaa-aaa")
    repo._meetings[first["id"]]["status"] = "completed"
    second = await _spawn(repo, runtime, native_id="bbb-bbbb-bbb")
    assert second["id"] != first["id"]
    assert len(runtime.specs) == 2


async def test_anonymous_spawns_do_not_serialize(monkeypatch):
    """Anonymous flow untouched: with the knob off, concurrent spawns of different meetings
    never hit the identity gate."""
    _set_auth_env(monkeypatch, BOT_AUTHENTICATED=None)
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    await _spawn(repo, runtime, native_id="aaa-aaaa-aaa")
    await _spawn(repo, runtime, native_id="bbb-bbbb-bbb")
    assert len(runtime.specs) == 2


# ── Phase 1 Bot Account Pool: parsing, concurrency, LRU, quarantine, reopen, operator API ────────

def test_parse_bot_userdata_pool_normalizes_and_deduplicates():
    assert parse_bot_userdata_pool(None) == []
    assert parse_bot_userdata_pool("  , / ,  ") == []
    assert parse_bot_userdata_pool("userdata/bot-1") == ["userdata/bot-1"]
    assert parse_bot_userdata_pool(
        " userdata/bot-1/ , /userdata/bot-2 , userdata/bot-1 , , userdata/bot-3/ "
    ) == ["userdata/bot-1", "userdata/bot-2", "userdata/bot-3"]


async def test_pool_leases_distinct_prefixes_and_refuses_when_exhausted(monkeypatch):
    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH="userdata/bot-1, userdata/bot-2, userdata/bot-3")
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()

    m1 = await _spawn(repo, runtime, native_id="aaa-aaaa-aaa", user_id=1)
    m2 = await _spawn(repo, runtime, native_id="bbb-bbbb-bbb", user_id=2)
    m3 = await _spawn(repo, runtime, native_id="ccc-cccc-ccc", user_id=3)

    paths = [json.loads(s["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] for s in runtime.specs]
    assert paths == ["userdata/bot-1", "userdata/bot-2", "userdata/bot-3"]

    with pytest.raises(AuthSessionBusy) as exc:
        await _spawn(repo, runtime, native_id="ddd-dddd-ddd", user_id=4)
    assert exc.value.pool_size == 3
    assert set(exc.value.conflicting_meeting_ids) == {m1["id"], m2["id"], m3["id"]}
    assert len(runtime.specs) == 3
    assert len(repo._meetings) == 3


async def test_pool_concurrent_gather_never_double_leases(monkeypatch):
    """Under true concurrent spawns across users with an interleaving await before the guarded
    transaction, atomic pool leasing hands out each prefix at most once."""
    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH="userdata/bot-1,userdata/bot-2,userdata/bot-3")

    class YieldingRepo(InMemoryMeetingRepo):
        async def count_active_bots(self, **kw):
            await asyncio.sleep(0)
            return await super().count_active_bots(**kw)

    repo, runtime = YieldingRepo(), FakeRuntimeClient()
    results = await asyncio.gather(
        *[
            _spawn(repo, runtime, native_id=f"room-{i}-aaaa", user_id=100 + i)
            for i in range(5)
        ],
        return_exceptions=True,
    )
    ok = [r for r in results if isinstance(r, dict)]
    busy = [r for r in results if isinstance(r, AuthSessionBusy)]
    assert len(ok) == 3
    assert len(busy) == 2
    leased_paths = [json.loads(s["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] for s in runtime.specs]
    assert len(set(leased_paths)) == 3
    assert set(leased_paths) == {"userdata/bot-1", "userdata/bot-2", "userdata/bot-3"}


async def test_pool_lru_prefers_never_used_then_oldest_used(monkeypatch):
    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH="userdata/bot-1,userdata/bot-2")
    clock = [datetime(2026, 6, 20, 10, 0, tzinfo=timezone.utc)]
    repo = InMemoryMeetingRepo(clock=lambda: clock[0])
    runtime = FakeRuntimeClient()

    # 1. bot-1 leased and completes at T+1m.
    m1 = await _spawn(repo, runtime, native_id="aaa-aaaa-aaa")
    assert json.loads(runtime.specs[-1]["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] == "userdata/bot-1"
    clock[0] += timedelta(minutes=1)
    await repo.update_meeting_status(
        session_uid=repo.sessions[-1]["session_uid"], status="completed", completion_reason="left_alone"
    )

    # 2. bot-2 has NEVER been used → picked ahead of bot-1; completes at T+2m.
    await _spawn(repo, runtime, native_id="bbb-bbbb-bbb")
    assert json.loads(runtime.specs[-1]["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] == "userdata/bot-2"
    clock[0] += timedelta(minutes=1)
    await repo.update_meeting_status(
        session_uid=repo.sessions[-1]["session_uid"], status="completed", completion_reason="left_alone"
    )

    # 3. Both used → bot-1 (T+1m) is older than bot-2 (T+2m) → LRU picks bot-1; completes at T+3m.
    m3 = await _spawn(repo, runtime, native_id="ccc-cccc-ccc")
    assert m3["id"] != m1["id"]
    assert json.loads(runtime.specs[-1]["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] == "userdata/bot-1"
    clock[0] += timedelta(minutes=1)
    await repo.update_meeting_status(
        session_uid=repo.sessions[-1]["session_uid"], status="completed", completion_reason="left_alone"
    )

    # 4. Now bot-2 (T+2m) is older than bot-1 (T+3m) → LRU picks bot-2.
    await _spawn(repo, runtime, native_id="ddd-dddd-ddd")
    assert json.loads(runtime.specs[-1]["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] == "userdata/bot-2"


async def test_pool_quarantines_auth_session_missing_and_recovers_after_cooldown(monkeypatch):
    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH="userdata/bot-1,userdata/bot-2")
    clock = [datetime(2026, 6, 20, 10, 0, tzinfo=timezone.utc)]
    repo = InMemoryMeetingRepo(clock=lambda: clock[0])
    runtime = FakeRuntimeClient()

    # bot-1 fails with auth_session_missing at T=10:00 → quarantined until T=10:30.
    await _spawn(repo, runtime, native_id="aaa-aaaa-aaa")
    assert json.loads(runtime.specs[-1]["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] == "userdata/bot-1"
    await repo.update_meeting_status(
        session_uid=repo.sessions[-1]["session_uid"],
        status="failed",
        completion_reason="auth_session_missing",
    )

    # Next spawn skips quarantined bot-1 and leases healthy bot-2.
    clock[0] += timedelta(minutes=5)
    m2 = await _spawn(repo, runtime, native_id="bbb-bbbb-bbb")
    assert json.loads(runtime.specs[-1]["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] == "userdata/bot-2"

    # While bot-2 is busy and bot-1 is quarantined → 409 AuthSessionBusy naming both.
    with pytest.raises(AuthSessionBusy) as busy_exc:
        await _spawn(repo, runtime, native_id="ccc-cccc-ccc")
    assert busy_exc.value.conflicting_meeting_id == m2["id"]
    assert busy_exc.value.quarantined_paths == ["userdata/bot-1"]

    # Now bot-2 ALSO fails with auth_session_missing → ZERO healthy sessions → 503 AuthSessionQuarantined.
    await repo.update_meeting_status(
        session_uid=repo.sessions[-1]["session_uid"],
        status="failed",
        completion_reason="auth_session_missing",
    )
    with pytest.raises(AuthSessionQuarantined) as q_exc:
        await _spawn(repo, runtime, native_id="ddd-dddd-ddd")
    assert isinstance(q_exc.value, AuthSessionNotConfigured)
    assert set(q_exc.value.quarantined_paths) == {"userdata/bot-1", "userdata/bot-2"}
    assert len(runtime.specs) == 2

    # Advance clock past bot-1's 30-min cooldown (10:31; bot-2 still quarantined until 10:35) → bot-1 recovers!
    clock[0] = datetime(2026, 6, 20, 10, 31, tzinfo=timezone.utc)
    await _spawn(repo, runtime, native_id="eee-eeee-eee")
    assert json.loads(runtime.specs[-1]["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] == "userdata/bot-1"


async def test_stopping_status_still_holds_lease(monkeypatch):
    """A bot in `stopping` is still writing back cookies on teardown; never double-lease it."""
    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH="userdata/bot-1")
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    first = await _spawn(repo, runtime, native_id="aaa-aaaa-aaa")
    repo._meetings[first["id"]]["status"] = "stopping"
    with pytest.raises(AuthSessionBusy) as exc:
        await _spawn(repo, runtime, native_id="bbb-bbbb-bbb")
    assert exc.value.conflicting_meeting_id == first["id"]


async def test_continue_meeting_reopen_leases_free_prefix_and_fails_over(monkeypatch):
    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH="userdata/bot-1,userdata/bot-2")
    clock = [datetime(2026, 6, 20, 10, 0, tzinfo=timezone.utc)]
    repo = InMemoryMeetingRepo(clock=lambda: clock[0])
    runtime = FakeRuntimeClient()

    # Room A fails with auth_session_missing on bot-1.
    m1 = await _spawn(repo, runtime, native_id="aaa-aaaa-aaa")
    assert json.loads(runtime.specs[-1]["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] == "userdata/bot-1"
    await repo.update_meeting_status(
        session_uid=repo.sessions[-1]["session_uid"],
        status="failed",
        completion_reason="auth_session_missing",
    )

    # continue_meeting on Room A reopens the SAME row, skips quarantined bot-1, and leases bot-2!
    clock[0] += timedelta(minutes=2)
    reopened = await _spawn(repo, runtime, native_id="aaa-aaaa-aaa", continue_meeting=True)
    assert reopened["id"] == m1["id"]
    assert repo._meetings[m1["id"]]["data"]["auth_userdata_path"] == "userdata/bot-2"
    assert json.loads(runtime.specs[-1]["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] == "userdata/bot-2"


async def test_planned_row_upgrade_stamps_leased_prefix(monkeypatch):
    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH="userdata/bot-1,userdata/bot-2")
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    repo._meetings[99] = {
        "id": 99,
        "user_id": USER,
        "platform": "google_meet",
        "native_meeting_id": "pln-nedd-row",
        "platform_specific_id": "pln-nedd-row",
        "status": "scheduled",
        "bot_container_id": None,
        "start_time": None,
        "end_time": None,
        "data": {"title": "Weekly Sync"},
        "created_at": "2026-06-20T09:00:00Z",
        "updated_at": "2026-06-20T09:00:00Z",
    }
    row = await _spawn(repo, runtime, native_id="pln-nedd-row")
    assert row["id"] == 99
    assert repo._meetings[99]["data"]["title"] == "Weekly Sync"
    assert repo._meetings[99]["data"]["auth_userdata_path"] == "userdata/bot-1"
    assert json.loads(runtime.specs[0]["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] == "userdata/bot-1"


async def test_internal_bot_accounts_endpoints_and_http_error_mapping(monkeypatch):
    _set_auth_env(
        monkeypatch,
        BOT_USERDATA_S3_PATH="userdata/bot-1,userdata/bot-2,userdata/bot-3",
        INTERNAL_API_SECRET="internal-ops-secret",
        ADMIN_TOKEN=SECRET,
    )
    clock = [datetime(2026, 6, 20, 10, 0, tzinfo=timezone.utc)]
    repo = InMemoryMeetingRepo(clock=lambda: clock[0])
    runtime = FakeRuntimeClient()
    app = create_app(meeting_repo=repo, runtime=runtime, token_secret=SECRET)
    client = TestClient(app)

    # 1. Fail-closed auth on internal endpoints.
    assert client.get("/internal/bot-accounts").status_code == 401
    assert client.get("/internal/bot-accounts", headers={"X-Internal-Secret": "wrong"}).status_code == 401
    assert client.post("/internal/bot-accounts/clear-quarantine").status_code == 401

    headers = {"X-Internal-Secret": "internal-ops-secret"}

    # 2. Spawn 1 active (bot-1) and 1 auth_session_missing (bot-2); leave bot-3 free.
    r1 = client.post(
        "/bots",
        headers={"X-User-Id": str(USER)},
        json={"platform": "google_meet", "native_meeting_id": "aaa-aaaa-aaa"},
    )
    assert r1.status_code == 201
    r2 = client.post(
        "/bots",
        headers={"X-User-Id": str(USER)},
        json={"platform": "google_meet", "native_meeting_id": "bbb-bbbb-bbb"},
    )
    assert r2.status_code == 201
    await repo.update_meeting_status(
        session_uid=repo.sessions[-1]["session_uid"],
        status="failed",
        completion_reason="auth_session_missing",
    )

    status_resp = client.get("/internal/bot-accounts", headers=headers)
    assert status_resp.status_code == 200
    body = status_resp.json()
    assert body["authenticated"] is True
    assert body["pool_size"] == 3
    assert body["counts"] == {"free": 1, "busy": 1, "quarantined": 1}
    states = {a["prefix"]: a["state"] for a in body["accounts"]}
    assert states == {
        "userdata/bot-1": "busy",
        "userdata/bot-2": "quarantined",
        "userdata/bot-3": "free",
    }
    # Never leaks S3 keys or secrets.
    raw_text = status_resp.text
    assert "userdata-key" not in raw_text
    assert "userdata-secret" not in raw_text

    # 3. Exhaust remaining free slot (bot-3) → 4th spawn gets HTTP 409 (AuthSessionBusy).
    r3 = client.post(
        "/bots",
        headers={"X-User-Id": str(USER)},
        json={"platform": "google_meet", "native_meeting_id": "ccc-cccc-ccc"},
    )
    assert r3.status_code == 201
    r4 = client.post(
        "/bots",
        headers={"X-User-Id": str(USER)},
        json={"platform": "google_meet", "native_meeting_id": "ddd-dddd-ddd"},
    )
    assert r4.status_code == 409
    assert "quarantined" in r4.json()["detail"]

    # 4. Operator re-logs bot-2 and clears quarantine → immediately free and usable!
    clear_resp = client.post(
        "/internal/bot-accounts/clear-quarantine",
        headers=headers,
        json={"prefix": "userdata/bot-2"},
    )
    assert clear_resp.status_code == 200
    assert clear_resp.json() == {"cleared": ["userdata/bot-2"]}
    after_clear = client.get("/internal/bot-accounts", headers=headers).json()
    assert after_clear["counts"] == {"free": 1, "busy": 2, "quarantined": 0}

    r5 = client.post(
        "/bots",
        headers={"X-User-Id": str(USER)},
        json={"platform": "google_meet", "native_meeting_id": "ddd-dddd-ddd"},
    )
    assert r5.status_code == 201
    assert json.loads(runtime.specs[-1]["env"]["TINA_BOT_CONFIG"])["userdataS3Path"] == "userdata/bot-2"

    # 5. All accounts quarantined with zero active → HTTP 503 (AuthSessionQuarantined).
    clock[0] += timedelta(minutes=1)
    for sess in list(repo.sessions):
        await repo.update_meeting_status(
            session_uid=sess["session_uid"],
            status="failed",
            completion_reason="auth_session_missing",
        )
    r6 = client.post(
        "/bots",
        headers={"X-User-Id": str(USER)},
        json={"platform": "google_meet", "native_meeting_id": "eee-eeee-eee"},
    )
    assert r6.status_code == 503
    assert "auth_session_missing" in r6.json()["detail"]

    # 6. Strict validation on clear-quarantine (empty → 422, unsafe → 422, unconfigured → 404).
    assert client.post(
        "/internal/bot-accounts/clear-quarantine", headers=headers, json={"prefix": ""}
    ).status_code == 422
    assert client.post(
        "/internal/bot-accounts/clear-quarantine", headers=headers, json={"prefix": "userdata/*"}
    ).status_code == 422
    unknown_resp = client.post(
        "/internal/bot-accounts/clear-quarantine", headers=headers, json={"prefix": "userdata/unknown-99"}
    )
    assert unknown_resp.status_code == 404
    assert "userdata/unknown-99" not in repo._quarantine_cleared_at


# ── Phase 1 review regression tests (1 P0 + 5 P1 + 2 P2) ───────────────────────────────────────

@pytest.mark.parametrize(
    "bad",
    [
        "*",
        "userdata/*",
        "userdata/bot-?",
        "userdata/../recordings",
        "userdata/./bot-1",
        "userdata//bot-1",
        "userdata/bot 1",
        "recordings",
        "recordings/bot-1",
        ".tina-storage-init/bot-1",
        "userdata/bot-1, *",
    ],
)
async def test_parse_bot_userdata_pool_rejects_unsafe_prefixes(monkeypatch, bad):
    with pytest.raises(ValueError):
        parse_bot_userdata_pool(bad)

    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH=bad)
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    with pytest.raises(AuthSessionNotConfigured):
        await _spawn(repo, runtime, native_id="aaa-aaaa-aaa")
    assert repo._meetings == {}
    assert runtime.specs == []


async def test_reopen_failover_preserves_quarantine_on_prior_prefix(monkeypatch):
    """P1 #3: reopening a row that failed with auth_session_missing onto a healthy prefix must NOT
    erase the dead prefix's quarantine when auth_userdata_path is overwritten."""
    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH="userdata/bot-1,userdata/bot-2")
    clock = [datetime(2026, 6, 20, 10, 0, tzinfo=timezone.utc)]
    repo = InMemoryMeetingRepo(clock=lambda: clock[0])
    runtime = FakeRuntimeClient()

    m1 = await _spawn(repo, runtime, native_id="aaa-aaaa-aaa")
    await repo.update_meeting_status(
        session_uid=repo.sessions[-1]["session_uid"],
        status="failed",
        completion_reason="auth_session_missing",
    )

    clock[0] += timedelta(minutes=2)
    reopened = await _spawn(repo, runtime, native_id="aaa-aaaa-aaa", continue_meeting=True)
    assert reopened["id"] == m1["id"]
    assert repo._meetings[m1["id"]]["data"]["auth_userdata_path"] == "userdata/bot-2"

    # A brand-new meeting MUST NOT receive dead bot-1 while within cooldown.
    clock[0] += timedelta(minutes=1)
    with pytest.raises(AuthSessionBusy) as exc:
        await _spawn(repo, runtime, native_id="bbb-bbbb-bbb")
    assert exc.value.conflicting_meeting_id == m1["id"]
    assert exc.value.quarantined_paths == ["userdata/bot-1"]

    status = await repo.list_bot_account_pool_status(["userdata/bot-1", "userdata/bot-2"])
    by_prefix = {s["prefix"]: s["state"] for s in status}
    assert by_prefix == {"userdata/bot-1": "quarantined", "userdata/bot-2": "busy"}

    # Missing row on reopen raises DuplicateMeeting cleanly instead of KeyError.
    with pytest.raises(DuplicateMeeting):
        await repo.reopen_meeting(meeting_id=99999, auth_userdata_pool=["userdata/bot-1"])


async def test_clear_quarantine_handles_db_clock_skew(monkeypatch):
    """P1 #4: if a terminal row's ended_at is slightly ahead of app clock, clear still advances
    the watermark past ended_at while letting a newer failure re-quarantine."""
    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH="userdata/bot-1")
    app_now = [datetime(2026, 6, 20, 10, 0, tzinfo=timezone.utc)]
    repo = InMemoryMeetingRepo(clock=lambda: app_now[0])
    runtime = FakeRuntimeClient()

    m1 = await _spawn(repo, runtime, native_id="aaa-aaaa-aaa")
    await repo.update_meeting_status(
        session_uid=repo.sessions[-1]["session_uid"],
        status="failed",
        completion_reason="auth_session_missing",
    )
    # Simulate Postgres clock 10s ahead of app clock.
    repo._meetings[m1["id"]]["end_time"] = (app_now[0] + timedelta(seconds=10)).isoformat().replace("+00:00", "Z")

    cleared = await repo.clear_bot_account_quarantine(["userdata/bot-1"], "userdata/bot-1", now=app_now[0])
    assert cleared == ["userdata/bot-1"]

    # Immediate spawn succeeds despite clock skew.
    m2 = await _spawn(repo, runtime, native_id="bbb-bbbb-bbb")
    assert m2["id"] != m1["id"]

    # A LATER failure after the skewed watermark still re-quarantines.
    app_now[0] += timedelta(seconds=15)
    await repo.update_meeting_status(
        session_uid=repo.sessions[-1]["session_uid"],
        status="failed",
        completion_reason="auth_session_missing",
    )
    with pytest.raises(AuthSessionQuarantined):
        await _spawn(repo, runtime, native_id="ccc-cccc-ccc")


async def test_post_spawn_and_pre_spawn_failures_release_leased_pool_slot(monkeypatch):
    """P1 #2: if mint/invocation or create_session fails after the row was leased, fail_meeting
    runs immediately so the single-slot pool is not leaked until reconcile."""
    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH="userdata/bot-1")

    class FailingSessionRepo(InMemoryMeetingRepo):
        def __init__(self):
            super().__init__()
            self.fail_once = True

        async def create_session(self, *, meeting_id, session_uid):
            if self.fail_once:
                self.fail_once = False
                raise RuntimeError("transient db error")
            return await super().create_session(meeting_id=meeting_id, session_uid=session_uid)

    repo, runtime = FailingSessionRepo(), FakeRuntimeClient()
    with pytest.raises(SpawnFailed):
        await _spawn(repo, runtime, native_id="aaa-aaaa-aaa")
    assert repo._meetings[1]["status"] == "failed"

    # Pool slot was released immediately — next spawn succeeds with the same prefix.
    m2 = await _spawn(repo, runtime, native_id="bbb-bbbb-bbb")
    assert repo._meetings[m2["id"]]["data"]["auth_userdata_path"] == "userdata/bot-1"

    # Pre-spawn failure (e.g. missing ADMIN_TOKEN after row commit) also releases the slot.
    repo2, runtime2 = InMemoryMeetingRepo(), FakeRuntimeClient()
    with pytest.raises(ValueError):
        await request_bot(
            repo2, runtime2, user_id=USER, platform="google_meet",
            native_meeting_id="pre-fail-aaa", bot_name="TINA",
            redis_url="redis://redis:6379/0", meeting_api_url="http://meeting-api:8080",
            token_secret="",
        )
    assert repo2._meetings[1]["status"] == "failed"
    m3 = await _spawn(repo2, runtime2, native_id="pre-okkk-bbb")
    assert repo2._meetings[m3["id"]]["data"]["auth_userdata_path"] == "userdata/bot-1"


async def test_auto_join_tick_handles_pool_busy_and_quarantined_without_aborting_batch(monkeypatch):
    """P0 #1: AuthSessionBusy / AuthSessionQuarantined during auto_join_tick must stamp
    auto_join_error on the blocked row and keep processing remaining due meetings."""
    _set_auth_env(monkeypatch, BOT_USERDATA_S3_PATH="userdata/bot-1")
    now = datetime(2026, 6, 20, 10, 0, tzinfo=timezone.utc)
    repo = InMemoryMeetingRepo(clock=lambda: now)
    runtime = FakeRuntimeClient()

    def _seed_scheduled(mid, platform, native_id, *, meeting_url=None):
        data = {"scheduled_at": now.isoformat().replace("+00:00", "Z"), "auto_join": True}
        if meeting_url:
            data["constructed_meeting_url"] = meeting_url
        repo._meetings[mid] = {
            "id": mid,
            "user_id": USER,
            "platform": platform,
            "native_meeting_id": native_id,
            "platform_specific_id": native_id,
            "status": "scheduled",
            "bot_container_id": None,
            "start_time": None,
            "end_time": None,
            "data": data,
            "created_at": "2026-06-20T09:00:00Z",
            "updated_at": "2026-06-20T09:00:00Z",
        }

    _seed_scheduled(1, "google_meet", "aaa-aaaa-aaa")
    _seed_scheduled(2, "google_meet", "bbb-bbbb-bbb")
    _seed_scheduled(
        3,
        "discord",
        "123456789012345678:987654321098765432",
        meeting_url="https://discord.com/channels/123456789012345678/987654321098765432",
    )

    counters = await auto_join_tick(
        repo,
        runtime,
        fetch_bot_context=None,
        allow_uncapped=True,
        now=now,
        token_secret=SECRET,
    )
    # Row 1 took bot-1; Row 2 stamped AuthSessionBusy error (no crash!); Row 3 (Discord) still spawned!
    assert counters["spawned"] == 2
    assert counters["errors"] == 1
    assert "in use by active meeting 1" in repo._meetings[2]["data"]["auto_join_error"]
    assert repo._meetings[3]["status"] == "requested"

    # Also test AuthSessionQuarantined (503) in auto_join_tick.
    await repo.update_meeting_status(
        session_uid=repo.sessions[0]["session_uid"],
        status="failed",
        completion_reason="auth_session_missing",
    )
    _seed_scheduled(4, "google_meet", "ccc-cccc-ccc")
    counters2 = await auto_join_tick(
        repo,
        runtime,
        fetch_bot_context=None,
        allow_uncapped=True,
        now=now + timedelta(seconds=10),
        token_secret=SECRET,
    )
    assert counters2["errors"] == 1
    assert "quarantined" in repo._meetings[4]["data"]["auto_join_error"]


def test_select_bot_userdata_handles_missing_active_meeting_id_defensively():
    """P2 #7: synthetic active entry without id never crashes with TypeError."""
    with pytest.raises(AuthSessionBusy) as exc:
        select_bot_userdata_from_pool(
            ["userdata/bot-1"],
            active_by_path={"userdata/bot-1": {"status": "active"}},
            last_terminal_by_path={},
        )
    assert exc.value.conflicting_meeting_id == 0
