import copy

import pytest
from pydantic import ValidationError

from meeting_api.collector.speakers import SpeakerUpdate, observe, overlay, record_avatars, update, valid_avatar_url, view
from meeting_api.collector.transcript_document import CorrectionConflict

MEETING = {"id": 42, "platform": "google_meet", "native_meeting_id": "abc-defg-hij"}


def segment(sid="turn:1:1000", key="turn:1", participant="participant-a", name="Minh"):
    return {"segment_id": sid, "speaker_key": key, "session_uid": "session", "participant_id": participant,
            "speaker": name, "source": "glow-bound", "text": "raw spoken words", "start": 1, "end": 2}


def test_platform_identity_is_stable_across_turns_but_same_names_never_merge():
    data = {}
    rows = [segment(), segment("turn:2:3000", "turn:2"), segment("turn:3:5000", "turn:3", "participant-b")]
    assert observe(data, MEETING, rows)
    assert rows[0]["speaker_id"] == rows[1]["speaker_id"] != rows[2]["speaker_id"]
    assert rows[0]["speaker_status"] == "observed"
    before = copy.deepcopy(data)
    assert not observe(data, MEETING, rows)
    assert data == before
    assert rows[0]["text"] == "raw spoken words"


def test_unattributed_names_remain_unknown_and_chat_is_not_a_voice():
    data = {}
    rows = [segment(participant=None), {**segment("chat:1"), "source": "chat"}]
    observe(data, MEETING, rows)
    assert rows[0]["speaker"] == "Unknown speaker"
    assert rows[0]["speaker_status"] == "unknown"
    assert "speaker_id" not in rows[1]
    assert view(data, 42)["speakers"][0]["candidate_name"] == "Minh"


def test_confirmation_history_cas_unknown_and_later_metadata_preserve_raw_words():
    data, rows = {}, [segment()]
    observe(data, MEETING, rows)
    sid = rows[0]["speaker_id"]
    update(data, MEETING, sid, SpeakerUpdate(expected_revision=1, name="Nguyễn Minh"), 7)
    with pytest.raises(CorrectionConflict):
        update(data, MEETING, sid, SpeakerUpdate(expected_revision=1, name="Other"), 7)
    later = [segment("turn:2:3000", "turn:2", name="New Meet label")]
    observe(data, MEETING, later)
    assert later[0]["speaker_id"] == sid
    assert later[0]["speaker"] == "Nguyễn Minh"
    assert later[0]["text"] == "raw spoken words"
    assert overlay([segment()], data)[0]["speaker"] == "Nguyễn Minh"
    update(data, MEETING, sid, SpeakerUpdate(expected_revision=2, name=None), 7)
    speaker = view(data, 42)["speakers"][0]
    assert speaker["status"] == "unknown" and speaker["name"] is None
    assert [h["revision"] for h in speaker["history"]] == [1, 2, 3]
    assert all("name" not in e and "actor_id" not in e for e in data["transcript_outbox"])


@pytest.mark.parametrize("body", [{"expected_revision": True, "name": "A"}, {"expected_revision": 0, "name": "A"},
                                  {"expected_revision": 1, "name": " "}, {"expected_revision": 1, "name": "A\nB"},
                                  {"expected_revision": 1, "name": "A" * 121}, {"expected_revision": 1, "name": "A", "actor_id": 99}])
def test_invalid_updates_are_refused(body):
    with pytest.raises(ValidationError):
        SpeakerUpdate(**body)


@pytest.mark.parametrize("status", ["active", "completed"])
def test_owner_endpoints_persist_identity_notify_and_preserve_text(status):
    from fastapi.testclient import TestClient
    from meeting_api.collector import create_app
    from meeting_api.collector.fakes import InMemoryTranscriptStore
    store = InMemoryTranscriptStore()
    mid = store.seed_meeting(user_id=7, platform="google_meet", native_meeting_id="abc", status=status, segments=[segment()])
    client = TestClient(create_app(store, None))
    path = f"/transcripts/by-id/{mid}/speakers"
    assert client.get(path).status_code == 401
    assert client.get(path, headers={"x-user-id":"99"}).status_code == 404
    first = client.get(path, headers={"x-user-id":"7"}).json()["speakers"][0]
    endpoint = path + "/" + first["speaker_id"]
    assert client.patch(endpoint, headers={"x-user-id":"99"}, json={"name":"Private","expected_revision":1}).status_code == 404
    assert client.patch(endpoint, headers={"x-user-id":"7"}, json={"name":"Nguyễn Minh","expected_revision":1}).status_code == 200
    doc = client.get(f"/transcripts/by-id/{mid}", headers={"x-user-id":"7"}).json()
    assert doc["segments"][0]["text"] == "raw spoken words"
    assert doc["segments"][0]["speaker"] == "Nguyễn Minh"
    assert doc["segments"][0]["speaker_revision"] == 2
    assert "speaker_registry" not in doc["data"]
    assert client.patch(endpoint, headers={"x-user-id":"7"}, json={"name":"Stale","expected_revision":1}).status_code == 409
    event = store._meetings[mid]["data"]["transcript_outbox"][-1]
    assert event["kind"] == "speaker" and event["speaker_id"] == first["speaker_id"]
    assert "segment_id" not in event and "name" not in event
    assert client.patch(endpoint, headers={"x-user-id":"7"}, json={"name":None,"expected_revision":2}).status_code == 200
    assert client.get(path, headers={"x-user-id":"7"}).json()["speakers"][0]["status"] == "unknown"


@pytest.mark.asyncio
async def test_deleting_artifacts_removes_identity_history_and_refuses_late_observations():
    from meeting_api.collector.fakes import InMemoryTranscriptStore
    store=InMemoryTranscriptStore()
    mid=store.seed_meeting(user_id=7,platform="google_meet",native_meeting_id="abc",status="completed",segments=[segment()])
    await store.get_speakers(7,mid)
    await store.prepare_completed_artifact_deletion(7,mid)
    await store.finalize_completed_artifact_deletion(7,mid)
    assert "speaker_registry" not in store._meetings[mid]["data"]
    assert await store.get_speakers(7,mid) is None
    await store.append_segment(mid,segment("late:1"))
    assert "speaker_registry" not in store._meetings[mid]["data"]


def test_registry_provenance_stays_off_ordinary_and_webhook_payloads():
    from meeting_api.collector.projection import project_response_data, project_list_data
    from meeting_api.webhooks.delivery import clean_meeting_data
    data={"title":"Meeting","speaker_registry":{"speakers":{"private":{"history":[{"actor_id":7,"participant_id":"private-platform-id"}]}}}}
    assert "speaker_registry" not in project_response_data(data,viewer_is_owner=True)
    assert "speaker_registry" not in project_response_data(data,viewer_is_owner=False)
    assert "speaker_registry" not in project_list_data(data)
    assert "speaker_registry" not in clean_meeting_data(data)


def test_teams_csrc_identity_unifies_turns_accepts_late_repaint_and_preserves_manual_override():
    teams_meeting = {"id": 99, "platform": "teams", "native_meeting_id": "9340446274818"}
    data = {}
    first = {"segment_id": "csrc-201:1:1000", "speaker_key": "csrc:201", "session_uid": "sess-1",
             "speaker": "", "source": "merged", "text": "hello", "start": 1, "end": 2}
    assert observe(data, teams_meeting, [first])
    assert first["speaker"] == "Unknown speaker"
    assert first["speaker_status"] == "unknown"

    # Late TrackNamer repaint + a second turn (even loaded from Postgres without speaker_key/source) unify under one speaker_id.
    repainted = [
        {"segment_id": "csrc-201:1:1000", "speaker_key": "csrc:201", "session_uid": "sess-1",
         "speaker": "v nam", "source": "merged", "text": "hello", "start": 1, "end": 2},
        {"segment_id": "csrc-201:2:4000", "session_uid": "sess-1", "speaker": "v nam", "text": "next turn", "start": 4, "end": 5},
    ]
    assert observe(data, teams_meeting, repainted)
    assert repainted[0]["speaker_id"] == repainted[1]["speaker_id"] == first["speaker_id"]
    assert repainted[0]["speaker"] == "v nam" and repainted[1]["speaker"] == "v nam"
    assert repainted[0]["speaker_status"] == "observed"

    # A stale blank row on the same CSRC never wipes an already-observed Teams name.
    stale_blank = [{"segment_id": "csrc-201:3:7000", "speaker_key": "csrc:201", "session_uid": "sess-1",
                    "speaker": "", "source": "merged", "text": "late draft", "start": 7, "end": 8}]
    observe(data, teams_meeting, stale_blank)
    assert stale_blank[0]["speaker_id"] == first["speaker_id"]
    assert stale_blank[0]["speaker"] == "v nam"

    # Manual owner rename still overrides later Teams repaints.
    sid = first["speaker_id"]
    rev = view(data, 99)["speakers"][0]["revision"]
    update(data, teams_meeting, sid, SpeakerUpdate(expected_revision=rev, name="Việt Nam"), 7)
    later = [{"segment_id": "csrc-201:4:9000", "speaker_key": "csrc:201", "session_uid": "sess-1",
              "speaker": "v nam", "source": "merged", "text": "after rename", "start": 9, "end": 10}]
    observe(data, teams_meeting, later)
    assert later[0]["speaker"] == "Việt Nam"

    # Non-CSRC Teams segments stay unattributed/unknown.
    legacy = [{"segment_id": "seg_0:1000", "speaker_key": "seg_0", "session_uid": "sess-1",
               "speaker": "Some Label", "source": "merged", "text": "legacy", "start": 10, "end": 11}]
    observe(data, teams_meeting, legacy)
    assert legacy[0]["speaker"] == "Unknown speaker"
    assert legacy[0]["speaker_status"] == "unknown"


def test_teams_csrc_ignores_unknown_speaker_and_unordered_reads_without_source():
    teams_meeting = {"id": 100, "platform": "teams", "native_meeting_id": "9340446274819"}
    data = {}
    initial = [{"segment_id": "csrc-301:1:1000", "speaker_key": "csrc:301", "session_uid": "sess-1",
                "speaker": "v nam", "source": "merged", "text": "hi", "start": 1, "end": 2}]
    assert observe(data, teams_meeting, initial)
    rev_before = view(data, 100)["speakers"][0]["revision"]

    # DB rows without source/raw_speaker carrying "Unknown speaker" or another label never flip observed entry.
    db_rows = [
        {"segment_id": "csrc-301:2:3000", "session_uid": "sess-1", "speaker": "Unknown speaker"},
        {"segment_id": "csrc-301:3:5000", "session_uid": "sess-1", "speaker": "Việt Nam (Guest)"},
    ]
    observe(data, teams_meeting, db_rows)
    speaker = view(data, 100)["speakers"][0]
    assert speaker["name"] == "v nam"
    assert speaker["status"] == "observed"
    assert speaker["revision"] == rev_before


def test_participant_avatars_validate_persist_overlay_and_respect_unknown_and_deletion(monkeypatch):
    from fastapi.testclient import TestClient
    from meeting_api.collector import create_app
    from meeting_api.collector.fakes import InMemoryTranscriptStore
    from meeting_api.collector.projection import project_list_data, project_response_data
    from meeting_api.webhooks.delivery import clean_meeting_data

    alice_url = "https://lh3.googleusercontent.com/a/alice-avatar=s96-c"
    bob_url = "https://lh5.googleusercontent.com/a-/bob-avatar=s128-c"

    assert valid_avatar_url(alice_url) == alice_url
    assert valid_avatar_url("http://lh3.googleusercontent.com/a/alice") is None
    assert valid_avatar_url("https://user@lh3.googleusercontent.com/a/alice") is None
    assert valid_avatar_url("https://lh3.googleusercontent.com:443/a/alice") is None
    assert valid_avatar_url("https://evil.example.com/a/alice") is None

    # Avatars recorded BEFORE or AFTER observe() attach to speaker view + transcript overlay.
    data = {}
    changed, accepted = record_avatars(data, {
        "participant-a": alice_url,
        "participant-bad": "https://evil.example.com/evil.png",
    })
    assert changed and accepted == 1
    rows = [segment(participant="participant-a", name="Alice"), segment("turn:2:3000", "turn:2", "participant-b", "Bob")]
    observe(data, MEETING, rows)
    assert rows[0]["speaker_avatar_url"] == alice_url
    assert "speaker_avatar_url" not in rows[1]

    changed2, accepted2 = record_avatars(data, {"participant-b": bob_url})
    assert changed2 and accepted2 == 1
    by_name = {s["name"]: s for s in view(data, 42)["speakers"]}
    assert by_name["Alice"]["avatar_url"] == alice_url
    assert by_name["Bob"]["avatar_url"] == bob_url
    overlaid = overlay(rows, data)
    assert overlaid[0]["speaker_avatar_url"] == alice_url
    assert overlaid[1]["speaker_avatar_url"] == bob_url

    # Manual rename keeps the avatar; marking speaker unknown hides the avatar.
    alice_id = by_name["Alice"]["speaker_id"]
    update(data, MEETING, alice_id, SpeakerUpdate(expected_revision=1, name="Alice Nguyen"), 7)
    assert overlay([rows[0]], data)[0]["speaker_avatar_url"] == alice_url
    update(data, MEETING, alice_id, SpeakerUpdate(expected_revision=2, name=None), 7)
    assert "speaker_avatar_url" not in overlay([rows[0]], data)[0]
    assert "avatar_url" not in {s["speaker_id"]: s for s in view(data, 42)["speakers"]}[alice_id]

    # Registry stays stripped from list, ordinary data, and webhook payloads.
    assert "speaker_registry" not in project_response_data(data, viewer_is_owner=True)
    assert "speaker_registry" not in project_response_data(data, viewer_is_owner=False)
    assert "speaker_registry" not in project_list_data(data)
    assert "speaker_registry" not in clean_meeting_data(data)

    # Internal bot callback enforces x-internal-secret + active session and exposes avatar_url to viewers.
    monkeypatch.setenv("INTERNAL_API_SECRET", "top-secret-avatar-key")
    store = InMemoryTranscriptStore()
    mid = store.seed_meeting(
        user_id=7,
        platform="google_meet",
        native_meeting_id="nqm-edgq-wxs",
        status="active",
        sessions=["sess-live"],
        data={"transcript_viewers": [88]},
        segments=[segment(participant="participant-a", name="Alice")],
    )
    client = TestClient(create_app(store, None))
    assert client.post(
        "/bots/internal/callback/participant-avatars",
        json={"meeting_id": mid, "session_uid": "sess-live", "avatars": {"participant-a": alice_url}},
    ).status_code == 401
    assert client.post(
        "/bots/internal/callback/participant-avatars",
        headers={"x-internal-secret": "wrong"},
        json={"meeting_id": mid, "session_uid": "sess-live", "avatars": {"participant-a": alice_url}},
    ).status_code == 401
    assert client.post(
        "/bots/internal/callback/participant-avatars",
        headers={"x-internal-secret": "top-secret-avatar-key"},
        json={"meeting_id": mid, "session_uid": "wrong-session", "avatars": {"participant-a": alice_url}},
    ).status_code == 409
    ok = client.post(
        "/bots/internal/callback/participant-avatars",
        headers={"x-internal-secret": "top-secret-avatar-key"},
        json={"meeting_id": mid, "session_uid": "sess-live", "avatars": {"participant-a": alice_url, "x": "http://bad.test/a.png"}},
    )
    assert ok.status_code == 200 and ok.json() == {"ok": True, "stored": 1}

    # Owner gets avatar_url on /speakers AND both owner & shared viewer get speaker_avatar_url on transcript segments.
    speakers_resp = client.get(f"/transcripts/by-id/{mid}/speakers", headers={"x-user-id": "7"}).json()
    assert speakers_resp["speakers"][0]["avatar_url"] == alice_url
    owner_doc = client.get(f"/transcripts/by-id/{mid}", headers={"x-user-id": "7"}).json()
    shared_doc = client.get(f"/transcripts/by-id/{mid}", headers={"x-user-id": "88"}).json()
    assert owner_doc["segments"][0]["speaker_avatar_url"] == alice_url
    assert shared_doc["segments"][0]["speaker_avatar_url"] == alice_url
    assert "speaker_registry" not in shared_doc["data"]
