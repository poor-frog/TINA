"""Tests for structured post-meeting recap extraction and validation."""
import json

import pytest

from shared.meeting_knowledge import (
    PREFIX,
    RECAP_SYSTEM,
    count_transcript_questions,
    ground_recap_action_items,
    ground_recap_chapters,
    ground_recap_claims,
    ground_recap_decisions,
    ground_recap_questions,
    ground_recap_sentiment,
    normalize_meeting_type,
    pack_recap_excerpts,
    recap_schema,
    recap_system_prompt,
    validate_recap_answer,
)


SOURCES = [
    {"id": "s0", "quote": "Chúng ta cần kiểm tra giới hạn token cho 10.000 người dùng như thế nào?"},
    {"id": "s1", "quote": "Minh sẽ cập nhật bộ lọc Prompt Injection trước thứ Sáu. Còn câu hỏi nào về chi phí không?"},
]


def test_validate_recap_answer_parses_structured_recap_and_fences():
    raw = """```json
    {
      "claims": [
        {"topic": "Vấn đề kỹ thuật:", "text": "Thảo luận giới hạn token cho 10.000 người dùng.", "source_ids": ["s0", "s0"]},
        {"topic": "An toàn hệ thống", "text": "Cần cập nhật bộ lọc Prompt Injection trước thứ Sáu.", "source_ids": ["s1"]}
      ],
      "topics": ["Token", "Prompt Injection", "token", "  "],
      "action_items": [
        {"text": "Minh cập nhật bộ lọc Prompt Injection trước thứ Sáu.", "source_ids": ["s1"]}
      ],
      "questions": [
        {"text": "Kiểm tra giới hạn token cho 10.000 người dùng như thế nào?", "source_ids": ["s0"]}
      ],
      "chapters": [
        {"title": "Giới hạn token:", "summary": "Nhóm rà soát bài toán giới hạn token cho 10.000 người dùng.", "source_ids": ["s0"]},
        {"title": "Live Transcript", "summary": "Nhãn chung cần lọc bỏ.", "source_ids": ["s0"]},
        {"title": "Cập nhật bộ lọc bảo mật", "summary": "Minh nhận cập nhật bộ lọc Prompt Injection trước thứ Sáu.", "source_ids": ["s1"]}
      ]
    }
    ```"""
    recap = validate_recap_answer(raw, SOURCES)
    assert recap["claims"] == [
        {"topic": "Vấn đề kỹ thuật", "text": "Thảo luận giới hạn token cho 10.000 người dùng.", "source_ids": ["s0"]},
        {"topic": "An toàn hệ thống", "text": "Cần cập nhật bộ lọc Prompt Injection trước thứ Sáu.", "source_ids": ["s1"]},
    ]
    assert recap["topics"] == ["Token", "Prompt Injection"]
    assert len(recap["action_items"]) == 1
    assert len(recap["questions"]) == 1
    assert recap["chapters"] == [
        {"title": "Giới hạn token", "summary": "Nhóm rà soát bài toán giới hạn token cho 10.000 người dùng.", "source_ids": ["s0"]},
        {"title": "Cập nhật bộ lọc bảo mật", "summary": "Minh nhận cập nhật bộ lọc Prompt Injection trước thứ Sáu.", "source_ids": ["s1"]},
    ]


def test_validate_recap_answer_accepts_legacy_claims_only_payload():
    raw = json.dumps({"claims": [{"text": "Chốt lịch phát hành vào thứ Sáu.", "source_ids": ["s1"]}]})
    recap = validate_recap_answer(raw, SOURCES)
    assert recap["claims"] == [{"text": "Chốt lịch phát hành vào thứ Sáu.", "source_ids": ["s1"]}]
    assert recap["topics"] == []
    assert recap["action_items"] == []
    assert recap["questions"] == []
    assert recap["chapters"] == []


def test_validate_recap_answer_rejects_uncited_action_or_question():
    bad = json.dumps({
        "claims": [{"topic": "Kỹ thuật", "text": "Nội dung hợp lệ.", "source_ids": ["s0"]}],
        "topics": ["Token"],
        "action_items": [{"text": "Việc bịa đặt không có nguồn.", "source_ids": ["s99"]}],
        "questions": [],
    })
    with pytest.raises(ValueError, match="Invalid citation"):
        validate_recap_answer(bad, SOURCES)


def test_validate_recap_answer_rejects_uncited_chapter():
    bad = json.dumps({
        "claims": [{"topic": "Kỹ thuật", "text": "Nội dung hợp lệ.", "source_ids": ["s0"]}],
        "topics": ["Token"],
        "action_items": [],
        "questions": [],
        "chapters": [{"title": "Chương bịa", "summary": "Không có nguồn hợp lệ.", "source_ids": ["s42"]}],
    })
    with pytest.raises(ValueError, match="Invalid citation"):
        validate_recap_answer(bad, SOURCES)


def test_pack_recap_excerpts_preserves_timestamps_and_grounds_chapters_chronologically():
    # meeting-api emits canonical start_ms/end_ms as Python floats (float(start) * 1000).
    raw_sources = [
        {"segment_id": "seg-1", "speaker_name": "Lan", "start_ms": 1764500010000.0, "end_ms": 1764500040000.0, "quote": "A" * 340},
        {"segment_id": "seg-2", "speaker_name": "Minh", "start_ms": 1764500120000.4, "end_ms": 1764500160000.6, "quote": "B" * 340},
        {"segment_id": "seg-3", "speaker_name": "Lan", "start_ms": 1764500240000.0, "end_ms": 1764500280000.0, "quote": "C" * 340},
    ]
    excerpts, meta = pack_recap_excerpts(raw_sources)
    assert len(excerpts) == 3
    assert excerpts[0]["quote"].startswith("Lan: ")
    assert meta["s0"] == {"start_ms": 1764500010000, "end_ms": 1764500040000, "segment_id": "seg-1"}
    assert meta["s1"] == {"start_ms": 1764500120000, "end_ms": 1764500160001, "segment_id": "seg-2"}
    assert meta["s2"] == {"start_ms": 1764500240000, "end_ms": 1764500280000, "segment_id": "seg-3"}

    # Out-of-order chapters are sorted chronologically using server-grounded int start_ms.
    grounded = ground_recap_chapters(
        [
            {"title": "Chốt lịch demo", "summary": "Lan phụ trách quay video demo vào thứ Bảy.", "source_ids": ["s2"]},
            {"title": "Giá thị trường", "summary": "Nhóm kiểm tra giá Bitcoin và giá vàng hiện tại.", "source_ids": ["s0", "s1"]},
        ],
        meta,
    )
    assert grounded == [
        {
            "title": "Giá thị trường",
            "summary": "Nhóm kiểm tra giá Bitcoin và giá vàng hiện tại.",
            "start_ms": 1764500010000,
            "segment_id": "seg-1",
        },
        {
            "title": "Chốt lịch demo",
            "summary": "Lan phụ trách quay video demo vào thứ Bảy.",
            "start_ms": 1764500240000,
            "segment_id": "seg-3",
        },
    ]


def test_recap_system_prompt_bans_passive_meta_reporting():
    assert "dominant spoken language" in RECAP_SYSTEM
    assert "active-voice" in RECAP_SYSTEM
    assert "was asked about" in RECAP_SYSTEM
    assert '"chapters"' in RECAP_SYSTEM


def test_count_transcript_questions_counts_distinct_non_trivial_questions():
    assert count_transcript_questions(SOURCES) == 2
    assert count_transcript_questions([{"quote": "Ok? ??? Hả? Đây là câu hỏi thật sự về ngân sách?"}]) == 1


def test_recap_schema_constrains_source_ids():
    schema = recap_schema(SOURCES)
    assert set(schema["required"]) == {
        "claims", "topics", "decisions", "action_items", "questions", "chapters", "sentiment",
    }
    assert schema["properties"]["claims"]["items"]["properties"]["source_ids"]["items"]["enum"] == ["s0", "s1"]
    assert schema["properties"]["decisions"]["items"]["properties"]["source_ids"]["items"]["enum"] == ["s0", "s1"]
    assert set(schema["properties"]["decisions"]["items"]["required"]) == {"text", "owner", "source_ids"}
    assert set(schema["properties"]["action_items"]["items"]["required"]) == {"text", "owner", "due", "source_ids"}
    assert set(schema["properties"]["questions"]["items"]["required"]) == {"text", "status", "answer_summary", "source_ids"}
    assert schema["properties"]["questions"]["items"]["properties"]["status"]["enum"] == ["open", "answered"]
    assert schema["properties"]["chapters"]["items"]["properties"]["source_ids"]["items"]["enum"] == ["s0", "s1"]
    sentiment_schema = schema["properties"]["sentiment"]
    assert set(sentiment_schema["required"]) == {"positive_pct", "neutral_pct", "negative_pct", "moments"}
    assert sentiment_schema["properties"]["moments"]["items"]["properties"]["polarity"]["enum"] == ["positive", "negative"]
    assert sentiment_schema["properties"]["moments"]["items"]["properties"]["source_ids"]["items"]["enum"] == ["s0", "s1"]


def test_validate_and_ground_recap_sentiment_normalizes_pcts_and_rejects_bad_citations():
    raw = json.dumps({
        "claims": [{"topic": "Tiến độ", "text": "Nhóm chốt lộ trình phát hành.", "source_ids": ["s0"]}],
        "topics": ["Lộ trình"],
        "decisions": [],
        "action_items": [],
        "questions": [],
        "chapters": [],
        "sentiment": {
            "positive_pct": 30,
            "neutral_pct": 60,
            "negative_pct": 30,
            "moments": [
                {"polarity": "negative", "reason": "Lo ngại chi phí token tăng đột biến.", "source_ids": ["s1"]},
                {"polarity": "positive", "reason": "Đồng thuận kiểm tra giới hạn token sớm.", "source_ids": ["s0", "s0"]},
            ],
        },
    }, ensure_ascii=False)
    recap = validate_recap_answer(raw, SOURCES)
    sent = recap["sentiment"]
    assert sent is not None
    assert sent["positive_pct"] + sent["neutral_pct"] + sent["negative_pct"] == 100
    assert (sent["positive_pct"], sent["neutral_pct"], sent["negative_pct"]) == (25, 50, 25)
    assert sent["moments"] == [
        {"polarity": "negative", "reason": "Lo ngại chi phí token tăng đột biến.", "source_ids": ["s1"]},
        {"polarity": "positive", "reason": "Đồng thuận kiểm tra giới hạn token sớm.", "source_ids": ["s0"]},
    ]

    meta = {
        "s0": {"start_ms": 12_000, "end_ms": 20_000, "segment_id": "seg-0"},
        "s1": {"start_ms": 48_000, "end_ms": 58_000, "segment_id": "seg-1"},
    }
    grounded = ground_recap_sentiment(sent, meta)
    assert grounded == {
        "positive_pct": 25,
        "neutral_pct": 50,
        "negative_pct": 25,
        "moments": [
            {"polarity": "positive", "reason": "Đồng thuận kiểm tra giới hạn token sớm.", "start_ms": 12_000, "segment_id": "seg-0"},
            {"polarity": "negative", "reason": "Lo ngại chi phí token tăng đột biến.", "start_ms": 48_000, "segment_id": "seg-1"},
        ],
    }

    bad = json.dumps({
        "claims": [{"topic": "Kỹ thuật", "text": "Hợp lệ.", "source_ids": ["s0"]}],
        "sentiment": {
            "positive_pct": 50,
            "neutral_pct": 50,
            "negative_pct": 0,
            "moments": [{"polarity": "positive", "reason": "Bịa nguồn", "source_ids": ["s99"]}],
        },
    })
    with pytest.raises(ValueError, match="Invalid citation"):
        validate_recap_answer(bad, SOURCES)


def test_worker_post_meeting_recap_mode_uses_structured_schema(monkeypatch):
    from worker import engine

    captured = {}
    emitted = []

    class FakeReply:
        def __init__(self, text):
            self.text = text

    class FakeProvider:
        def complete_structured(self, prompt, *, system, schema):
            captured["system"] = system
            captured["schema"] = schema
            return FakeReply(json.dumps({
                "claims": [{"topic": "Kỹ thuật", "text": "Thảo luận giới hạn token.", "source_ids": ["s0"]}],
                "topics": ["Token"],
                "action_items": [{"text": "Minh cập nhật bộ lọc trước thứ Sáu.", "source_ids": ["s1"]}],
                "questions": [{"text": "Còn câu hỏi nào về chi phí không?", "source_ids": ["s1"]}],
                "chapters": [{"title": "Giới hạn token", "summary": "Nhóm rà soát giới hạn token cho 10.000 người dùng.", "source_ids": ["s0"]}],
            }, ensure_ascii=False))

    class FakeStream:
        def xadd(self, topic, fields):
            emitted.append((topic, json.loads(fields["event"])))

        def expire(self, topic, ttl):
            pass

    req_id = "recap-test-1"
    monkeypatch.setenv("TINA_CHAT_SESSION", f"meeting-knowledge-{req_id}")
    monkeypatch.setattr(engine, "completion_from_env", lambda timeout=45: FakeProvider())
    payload = {
        "request_id": req_id,
        "text": json.dumps({"mode": "post_meeting_recap", "question": "Summarize", "sources": SOURCES}),
    }
    engine._run_meeting_knowledge(FakeStream(), "out", {"entrypoint": {"inline": PREFIX + json.dumps(payload)}})
    assert "action_items" in captured["schema"]["required"]
    assert "chapters" in captured["schema"]["required"]
    deltas = [ev for _topic, ev in emitted if ev.get("type") == "message-delta"]
    assert len(deltas) == 1
    parsed = json.loads(deltas[0]["text"])
    assert parsed["topics"] == ["Token"]
    assert len(parsed["action_items"]) == 1
    assert len(parsed["chapters"]) == 1


def test_internal_post_meeting_report_works_with_require_gateway_identity(tmp_path, monkeypatch):
    """Regression: staging enables TINA_REQUIRE_GATEWAY_IDENTITY=1 while flows calls
    POST /internal/post-meeting/report/{id} directly with X-Internal-Secret + X-User-Id."""
    from fastapi.testclient import TestClient

    from control_plane import api as agent_api
    from control_plane import local_completion, meeting_knowledge
    from control_plane.dispatch import Dispatcher
    from control_plane.workspace_reader import WorkspaceReader
    from shared.config import load_settings

    monkeypatch.setenv("TINA_REQUIRE_GATEWAY_IDENTITY", "1")
    monkeypatch.setenv("TINA_INTERNAL_API_SECRET", "staging-internal-secret")
    monkeypatch.setenv("TINA_LOCAL_COMPLETION_POOL", "1")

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

    def _fake_meeting_get(_base, subject, meeting_id, path):
        assert subject == "2"
        assert meeting_id == 43
        if path == "/meetings/43":
            return {"id": 43, "user_id": 2, "status": "completed", "shared": False, "data": {}}
        if path == "/transcripts/by-id/43/canonical":
            return {
                "segments": [
                    {
                        "segment_id": "seg-1",
                        "revision": 0,
                        "speaker_name": "Quang Thanh",
                        "speaker_revision": 0,
                        "start_ms": 1000.0,
                        "end_ms": 5000.0,
                        "text": "Chốt lịch deploy bản vá vào chiều nay nhé?",
                    }
                ]
            }
        raise AssertionError(f"unexpected path: {path}")

    def _fake_local_complete(*, task, inline, session_id, label, timeout_seconds, model_env):
        assert task == "knowledge"
        payload = json.loads(inline.removeprefix(PREFIX))
        inner = json.loads(payload["text"])
        assert inner["mode"] == "post_meeting_recap"
        sid = inner["sources"][0]["id"]
        return json.dumps({
            "claims": [{"topic": "Kế hoạch", "text": "Chốt lịch deploy bản vá vào chiều nay.", "source_ids": [sid]}],
            "topics": ["Deploy"],
            "decisions": [{"text": "Chốt triển khai bản vá vào chiều nay.", "owner": "Quang", "source_ids": [sid]}],
            "action_items": [
                {"text": "Deploy bản vá vào chiều nay.", "owner": "Quang", "due": "Chiều nay", "source_ids": [sid]},
            ],
            "questions": [
                {"text": "Chốt lịch deploy bản vá vào chiều nay nhé?", "status": "answered", "answer_summary": "Đã thống nhất deploy chiều nay.", "source_ids": [sid]},
            ],
            "chapters": [{"title": "Kế hoạch deploy", "summary": "Chốt triển khai bản vá vào chiều nay.", "source_ids": [sid]}],
        }, ensure_ascii=False)

    monkeypatch.setattr(meeting_knowledge, "meeting_get", _fake_meeting_get)
    monkeypatch.setattr(local_completion, "complete", _fake_local_complete)

    settings = load_settings()
    app = agent_api.create_app(
        Dispatcher(settings, _FakeRuntime(), _FakeIdentity()),
        stream_reader=_FakeStreamReader(),
        reader=WorkspaceReader(str(tmp_path)),
    )
    client = TestClient(app)

    # Missing or wrong internal secret must fail closed with 403 (never reach subject_of).
    r_bad = client.post("/internal/post-meeting/report/43", headers={"X-User-Id": "2", "X-Internal-Secret": "wrong"})
    assert r_bad.status_code == 403

    # Valid internal secret without X-User-Id still fails closed with 401.
    r_no_uid = client.post(
        "/internal/post-meeting/report/43",
        headers={"X-Internal-Secret": "staging-internal-secret"},
    )
    assert r_no_uid.status_code == 401

    # Valid internal secret + X-User-Id (without X-Gateway-Verified, exactly as flows sends it) succeeds.
    r_ok = client.post(
        "/internal/post-meeting/report/43",
        headers={"X-User-Id": "2", "X-Internal-Secret": "staging-internal-secret"},
    )
    assert r_ok.status_code == 200, r_ok.text
    body = r_ok.json()
    assert "Chốt lịch deploy bản vá vào chiều nay." in body["report"]
    assert body["insights"]["topics"] == ["Deploy"]
    assert body["insights"]["action_item_count"] == 1
    assert body["insights"]["question_count"] >= 1
    assert body["insights"]["chapters"] == [
        {
            "title": "Kế hoạch deploy",
            "summary": "Chốt triển khai bản vá vào chiều nay.",
            "start_ms": 1000,
            "segment_id": "seg-1",
        }
    ]
    assert body["insights"]["decisions"] == [
        {
            "text": "Chốt triển khai bản vá vào chiều nay.",
            "owner": "Quang",
            "start_ms": 1000,
            "segment_id": "seg-1",
        }
    ]
    assert body["insights"]["action_items"] == ["Deploy bản vá vào chiều nay."]
    assert body["insights"]["action_item_records"] == [
        {
            "text": "Deploy bản vá vào chiều nay.",
            "owner": "Quang",
            "due": "Chiều nay",
            "start_ms": 1000,
            "segment_id": "seg-1",
        }
    ]
    assert body["insights"]["summary_claims"] == [
        {
            "title": "Kế hoạch",
            "text": "Chốt lịch deploy bản vá vào chiều nay.",
            "start_ms": 1000,
            "segment_id": "seg-1",
        }
    ]
    assert body["insights"]["question_records"] == [
        {
            "text": "Chốt lịch deploy bản vá vào chiều nay nhé?",
            "status": "answered",
            "answer_summary": "Đã thống nhất deploy chiều nay.",
            "start_ms": 1000,
            "segment_id": "seg-1",
        }
    ]


def test_validate_and_ground_recap_decisions_and_structured_action_items():
    raw = json.dumps({
        "claims": [{"topic": "Kiến trúc", "text": "Chốt lưu trữ AWS S3 cho staging.", "source_ids": ["s0"]}],
        "topics": ["AWS S3"],
        "decisions": [
            {"text": "Áp dụng bộ lọc Prompt Injection mới.", "owner": "N/A", "source_ids": ["s1"]},
            {"text": "Chốt dùng AWS S3 cho staging.", "owner": "@Linh", "source_ids": ["s0"]},
            {"text": "Chốt dùng AWS S3 cho staging.", "owner": "Linh", "source_ids": ["s0"]},
        ],
        "action_items": [
            {"text": "Cập nhật bộ lọc Prompt Injection.", "owner": "Minh", "due": "Thứ Sáu", "source_ids": ["s1"]},
            {"text": "Kiểm tra quota token.", "owner": "unknown", "due": "TBD", "source_ids": ["s0"]},
        ],
        "questions": [],
        "chapters": [],
    }, ensure_ascii=False)
    recap = validate_recap_answer(raw, SOURCES)
    assert recap["decisions"] == [
        {"text": "Áp dụng bộ lọc Prompt Injection mới.", "source_ids": ["s1"]},
        {"text": "Chốt dùng AWS S3 cho staging.", "owner": "Linh", "source_ids": ["s0"]},
        {"text": "Chốt dùng AWS S3 cho staging.", "owner": "Linh", "source_ids": ["s0"]},
    ]
    assert recap["action_items"] == [
        {"text": "Cập nhật bộ lọc Prompt Injection.", "owner": "Minh", "due": "Thứ Sáu", "source_ids": ["s1"]},
        {"text": "Kiểm tra quota token.", "source_ids": ["s0"]},
    ]
    excerpt_meta = {
        "s0": {"start_ms": 10_000, "end_ms": 20_000, "segment_id": "seg-1"},
        "s1": {"start_ms": 90_000, "end_ms": 110_000, "segment_id": "seg-9"},
    }
    assert ground_recap_decisions(recap["decisions"], excerpt_meta) == [
        {"text": "Chốt dùng AWS S3 cho staging.", "owner": "Linh", "start_ms": 10_000, "segment_id": "seg-1"},
        {"text": "Áp dụng bộ lọc Prompt Injection mới.", "start_ms": 90_000, "segment_id": "seg-9"},
    ]
    assert ground_recap_action_items(recap["action_items"], excerpt_meta) == [
        {
            "text": "Cập nhật bộ lọc Prompt Injection.",
            "owner": "Minh",
            "due": "Thứ Sáu",
            "start_ms": 90_000,
            "segment_id": "seg-9",
        },
        {
            "text": "Kiểm tra quota token.",
            "start_ms": 10_000,
            "segment_id": "seg-1",
        },
    ]

    bad = json.dumps({
        "claims": [{"topic": "Kỹ thuật", "text": "Nội dung hợp lệ.", "source_ids": ["s0"]}],
        "decisions": [{"text": "Quyết định bịa đặt.", "owner": "", "source_ids": ["s99"]}],
    })
    with pytest.raises(ValueError, match="Invalid citation"):
        validate_recap_answer(bad, SOURCES)


def test_validate_and_ground_recap_summary_claims_and_questions_open_first():
    raw = json.dumps({
        "claims": [
            {"topic": "Bảo mật", "text": "Cần nâng cấp bộ lọc Prompt Injection trước thứ Sáu.", "source_ids": ["s1"]},
            {"topic": "Hạ tầng", "text": "Giới hạn token đang ở mức 10.000 người dùng.", "source_ids": ["s0"]},
        ],
        "topics": ["Bảo mật"],
        "decisions": [],
        "action_items": [],
        "questions": [
            {"text": "Đã kiểm tra giới hạn token chưa?", "status": "answered", "answer_summary": "Đã chạy test ở mức 10.000 người dùng.", "source_ids": ["s0"]},
            {"text": "Ai sẽ duyệt ngân sách cho bản mở rộng?", "status": "open", "answer_summary": "N/A", "source_ids": ["s1"]},
            {"text": "Chính sách lưu log mấy ngày?", "source_ids": ["s0"]},
        ],
        "chapters": [],
    }, ensure_ascii=False)
    recap = validate_recap_answer(raw, SOURCES)
    excerpt_meta = {
        "s0": {"start_ms": 12_000, "end_ms": 20_000, "segment_id": "seg-1"},
        "s1": {"start_ms": 95_000, "end_ms": 110_000, "segment_id": "seg-9"},
    }
    assert ground_recap_claims(recap["claims"], excerpt_meta) == [
        {"title": "Bảo mật", "text": "Cần nâng cấp bộ lọc Prompt Injection trước thứ Sáu.", "start_ms": 95_000, "segment_id": "seg-9"},
        {"title": "Hạ tầng", "text": "Giới hạn token đang ở mức 10.000 người dùng.", "start_ms": 12_000, "segment_id": "seg-1"},
    ]
    # Open questions come first (sorted chronologically), followed by answered questions with answer_summary.
    assert ground_recap_questions(recap["questions"], excerpt_meta) == [
        {"text": "Chính sách lưu log mấy ngày?", "status": "open", "start_ms": 12_000, "segment_id": "seg-1"},
        {"text": "Ai sẽ duyệt ngân sách cho bản mở rộng?", "status": "open", "start_ms": 95_000, "segment_id": "seg-9"},
        {
            "text": "Đã kiểm tra giới hạn token chưa?",
            "status": "answered",
            "answer_summary": "Đã chạy test ở mức 10.000 người dùng.",
            "start_ms": 12_000,
            "segment_id": "seg-1",
        },
    ]
    # Direct call to ground_recap_questions also strips placeholder answer_summary values.
    assert ground_recap_questions(
        [{"text": "Câu hỏi kiểm chứng?", "status": "answered", "answer_summary": "N/A", "source_ids": ["s0"]}],
        excerpt_meta,
    ) == [{"text": "Câu hỏi kiểm chứng?", "status": "answered", "start_ms": 12_000, "segment_id": "seg-1"}]


def test_meeting_type_presets_tailor_recap_system_prompt_and_worker(monkeypatch):
    from worker import engine

    assert normalize_meeting_type(None) == "general"
    assert normalize_meeting_type("unknown-type") == "general"
    assert normalize_meeting_type("Tech-Review") == "tech_review"
    assert normalize_meeting_type("tech--review") == "tech_review"
    assert normalize_meeting_type("one   on  one") == "one_on_one"
    assert recap_system_prompt("general") == RECAP_SYSTEM
    assert "Client / Sales" in recap_system_prompt("client")
    assert "Product / Technical Review" in recap_system_prompt("tech_review")

    captured = {}

    class FakeReply:
        def __init__(self, text):
            self.text = text

    class FakeProvider:
        def complete_structured(self, prompt, *, system, schema):
            captured["system"] = system
            return FakeReply(json.dumps({
                "claims": [{"topic": "Kiến trúc", "text": "Chọn AWS S3 thay vì EFS.", "source_ids": ["s0"]}],
                "topics": ["AWS S3"],
                "decisions": [{"text": "Dùng AWS S3 cho staging.", "owner": "Linh", "source_ids": ["s0"]}],
                "action_items": [],
                "questions": [],
                "chapters": [{"title": "Đánh giá lưu trữ", "summary": "So sánh AWS S3 và EFS.", "source_ids": ["s0"]}],
            }, ensure_ascii=False))

    class FakeStream:
        def xadd(self, topic, fields):
            pass
        def expire(self, topic, ttl):
            pass

    monkeypatch.setenv("TINA_CHAT_SESSION", "meeting-knowledge-req-tech-1")
    monkeypatch.setattr(engine, "completion_from_env", lambda timeout=45: FakeProvider())
    payload = {
        "request_id": "req-tech-1",
        "text": json.dumps({
            "mode": "post_meeting_recap",
            "meeting_type": "tech_review",
            "question": "Summarize",
            "sources": SOURCES,
        }),
    }
    engine._run_meeting_knowledge(FakeStream(), "out", {"entrypoint": {"inline": PREFIX + json.dumps(payload)}})
    assert "Meeting type preset (tech_review):" in captured["system"]
    assert "trade-offs" in captured["system"]


def test_internal_post_meeting_report_forwards_meeting_type_preset(tmp_path, monkeypatch):
    """POST /internal/post-meeting/report/{id} reads data.metadata.tina_meeting_type and forwards non-default presets."""
    from fastapi.testclient import TestClient

    from control_plane import api as agent_api
    from control_plane import local_completion, meeting_knowledge
    from control_plane.dispatch import Dispatcher
    from control_plane.workspace_reader import WorkspaceReader
    from shared.config import load_settings

    monkeypatch.setenv("TINA_REQUIRE_GATEWAY_IDENTITY", "1")
    monkeypatch.setenv("TINA_INTERNAL_API_SECRET", "preset-secret")
    monkeypatch.setenv("TINA_LOCAL_COMPLETION_POOL", "1")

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

    stored_type = {"value": "client"}
    seen_payloads: list[dict] = []

    def _fake_meeting_get(_base, subject, meeting_id, path):
        if path == f"/meetings/{meeting_id}":
            meta = {"tina_meeting_type": stored_type["value"]} if stored_type["value"] is not None else {}
            return {"id": meeting_id, "user_id": 2, "status": "completed", "shared": False, "data": {"metadata": meta}}
        if path == f"/transcripts/by-id/{meeting_id}/canonical":
            return {
                "segments": [
                    {
                        "segment_id": "seg-1",
                        "revision": 0,
                        "speaker_name": "An",
                        "speaker_revision": 0,
                        "start_ms": 1000.0,
                        "end_ms": 4000.0,
                        "text": "Khách hàng chốt gói Enterprise 50 seat.",
                    }
                ]
            }
        raise AssertionError(f"unexpected path: {path}")

    def _fake_local_complete(*, task, inline, session_id, label, timeout_seconds, model_env):
        outer = json.loads(inline.removeprefix(PREFIX))
        inner = json.loads(outer["text"])
        seen_payloads.append(inner)
        sid = inner["sources"][0]["id"]
        return json.dumps({
            "claims": [{"topic": "Chốt gói", "text": "Khách hàng chốt gói Enterprise 50 seat.", "source_ids": [sid]}],
            "topics": ["Enterprise"],
            "decisions": [{"text": "Chốt gói Enterprise 50 seat.", "owner": "An", "source_ids": [sid]}],
            "action_items": [],
            "questions": [],
            "chapters": [{"title": "Thống nhất gói Enterprise", "summary": "Khách hàng chốt gói Enterprise 50 seat.", "source_ids": [sid]}],
        }, ensure_ascii=False)

    monkeypatch.setattr(meeting_knowledge, "meeting_get", _fake_meeting_get)
    monkeypatch.setattr(local_completion, "complete", _fake_local_complete)

    settings = load_settings()
    app = agent_api.create_app(
        Dispatcher(settings, _FakeRuntime(), _FakeIdentity()),
        stream_reader=_FakeStreamReader(),
        reader=WorkspaceReader(str(tmp_path)),
    )
    client = TestClient(app)
    headers = {"X-User-Id": "2", "X-Internal-Secret": "preset-secret"}

    r_client = client.post("/internal/post-meeting/report/55", headers=headers)
    assert r_client.status_code == 200, r_client.text
    assert seen_payloads[-1].get("meeting_type") == "client"

    stored_type["value"] = "general"
    r_general = client.post("/internal/post-meeting/report/55", headers=headers)
    assert r_general.status_code == 200, r_general.text
    assert "meeting_type" not in seen_payloads[-1]


def test_user_facing_recap_endpoint_regenerates_and_persists_with_security_and_413_fallback(tmp_path, monkeypatch):
    """POST /api/workspace/meeting-knowledge/{id}/recap lets the owner regenerate and persist recap
    with an optional meeting_type preset, rejects non-owners/live meetings/empty claims, and falls back on 413."""
    from fastapi import HTTPException
    from fastapi.testclient import TestClient

    from control_plane import api as agent_api
    from control_plane import local_completion, meeting_knowledge
    from control_plane.dispatch import Dispatcher
    from control_plane.workspace_reader import WorkspaceReader
    from shared.config import load_settings

    monkeypatch.setenv("TINA_REQUIRE_GATEWAY_IDENTITY", "1")
    monkeypatch.setenv("TINA_LOCAL_COMPLETION_POOL", "1")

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

    meeting_row = {
        "id": 60,
        "user_id": 2,
        "status": "completed",
        "shared": False,
        "data": {"metadata": {"tina_meeting_type": "standup"}},
    }
    stored_meta: dict = {
        "tina_meeting_type": "standup",
        "tina_chapters": [{"title": "Old chapter", "summary": "x" * 6000}],
        "tina_summary_claims": [{"text": "Old claim", "title": "Old"}],
        "tina_questions": [{"text": "Old question", "status": "open"}],
    }
    annotate_calls: list[dict] = []
    seen_payloads: list[dict] = []
    enforce_merge_limit = {"bytes": None}
    empty_claims = {"flag": False}
    mutate_transcript_on_second_read = {"flag": False, "reads": 0}

    def _fake_meeting_get(_base, subject, meeting_id, path, *, workspace_ids=(), json_body=None):
        if path == f"/meetings/{meeting_id}":
            return dict(meeting_row)
        if path == f"/transcripts/by-id/{meeting_id}/canonical":
            mutate_transcript_on_second_read["reads"] += 1
            extra = " extra" if mutate_transcript_on_second_read["flag"] and mutate_transcript_on_second_read["reads"] % 2 == 0 else ""
            return {
                "segments": [
                    {
                        "segment_id": "seg-1",
                        "revision": 0,
                        "speaker_name": "Quang Thanh",
                        "speaker_revision": 0,
                        "start_ms": 1000.0,
                        "end_ms": 6000.0,
                        "text": f"Chốt triển khai endpoint recap mới và nối Action Items vào workspace.{extra}",
                    }
                ]
            }
        if path == f"/meetings/{meeting_id}/annotate":
            annotate_calls.append(json_body)
            merged = dict(stored_meta)
            for k, v in (json_body.get("metadata") or {}).items():
                if v is None:
                    merged.pop(k, None)
                else:
                    merged[k] = v
            limit = enforce_merge_limit["bytes"]
            if limit is not None and len(json.dumps(merged).encode("utf-8")) > limit:
                raise HTTPException(413, "Meeting metadata exceeds size limit")
            stored_meta.clear()
            stored_meta.update(merged)
            return {"ok": True}
        raise AssertionError(f"unexpected path: {path}")

    def _fake_local_complete(*, task, inline, session_id, label, timeout_seconds, model_env):
        outer = json.loads(inline.removeprefix(PREFIX))
        inner = json.loads(outer["text"])
        seen_payloads.append(inner)
        sid = inner["sources"][0]["id"]
        if empty_claims["flag"]:
            return json.dumps({
                "claims": [],
                "topics": [],
                "decisions": [],
                "action_items": [],
                "questions": [],
                "chapters": [],
            })
        return json.dumps({
            "claims": [{"topic": "Recap API", "text": "Chốt mở endpoint recap và lưu workspace task.", "source_ids": [sid]}],
            "topics": ["Recap API"],
            "decisions": [{"text": "Mở endpoint user-facing recap", "owner": "Quang Thanh", "source_ids": [sid]}],
            "action_items": [{"text": "Nối Action Items vào workspace task store", "owner": "Quang Thanh", "due": "Thứ 6", "source_ids": [sid]}],
            "questions": [{"text": "Có giữ dropdown ngôn ngữ ở Notes không?", "status": "answered", "answer_summary": "Giữ với nhãn Transcript: Bilingual", "source_ids": [sid]}],
            "chapters": [{"title": "Triển khai recap mới", "summary": "Thống nhất mở endpoint recap mới.", "source_ids": [sid]}],
            "sentiment": {
                "positive_pct": 65,
                "neutral_pct": 30,
                "negative_pct": 5,
                "moments": [{"polarity": "positive", "reason": "Thống nhất nhanh phương án triển khai.", "source_ids": [sid]}],
            },
        }, ensure_ascii=False)

    monkeypatch.setattr(meeting_knowledge, "meeting_get", _fake_meeting_get)
    monkeypatch.setattr(local_completion, "complete", _fake_local_complete)

    settings = load_settings()
    app = agent_api.create_app(
        Dispatcher(settings, _FakeRuntime(), _FakeIdentity()),
        stream_reader=_FakeStreamReader(),
        reader=WorkspaceReader(str(tmp_path)),
    )
    client = TestClient(app)
    owner_headers = {"X-User-Id": "2", "X-Gateway-Verified": "1"}

    # 1. Owner regenerates recap with explicit meeting_type override -> persisted via /annotate
    res = client.post(
        "/api/workspace/meeting-knowledge/60/recap",
        headers=owner_headers,
        json={"meeting_type": "tech_review"},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["saved"] is True
    assert body["meeting_type"] == "tech_review"
    assert "**Recap API:**" in body["summary"]
    assert seen_payloads[-1]["meeting_type"] == "tech_review"
    assert len(annotate_calls) == 1
    assert annotate_calls[0]["metadata"]["tina_meeting_type"] == "tech_review"
    assert len(annotate_calls[0]["metadata"]["tina_chapters"]) == 1
    assert len(annotate_calls[0]["metadata"]["tina_action_items"]) == 1
    assert annotate_calls[0]["metadata"]["tina_sentiment"] == {
        "positive_pct": 65,
        "neutral_pct": 30,
        "negative_pct": 5,
        "moments": [
            {
                "polarity": "positive",
                "reason": "Thống nhất nhanh phương án triển khai.",
                "start_ms": 1000,
                "segment_id": "seg-1",
            }
        ],
    }

    # 2. Authz & validation edge cases
    assert client.post("/api/workspace/meeting-knowledge/60/recap", headers={"X-User-Id": "2"}, json={}).status_code == 401
    assert client.post("/api/workspace/meeting-knowledge/0/recap", headers=owner_headers, json={}).status_code == 400
    assert client.post(
        "/api/workspace/meeting-knowledge/60/recap",
        headers={"X-User-Id": "99", "X-Gateway-Verified": "1"},
        json={},
    ).status_code == 404

    meeting_row["shared"] = True
    assert client.post("/api/workspace/meeting-knowledge/60/recap", headers=owner_headers, json={}).status_code == 404
    meeting_row["shared"] = False

    meeting_row["data"] = {"artifact_deletion": {"state": "pending"}}
    assert client.post("/api/workspace/meeting-knowledge/60/recap", headers=owner_headers, json={}).status_code == 404
    meeting_row["data"] = {"metadata": {"tina_meeting_type": "standup"}}

    # 3. Unsupported meeting_type is rejected with 422; explicit "general" clears tina_meeting_type to None
    assert client.post(
        "/api/workspace/meeting-knowledge/60/recap",
        headers=owner_headers,
        json={"meeting_type": "invalid_preset"},
    ).status_code == 422
    gen_res = client.post(
        "/api/workspace/meeting-knowledge/60/recap",
        headers=owner_headers,
        json={"meeting_type": "general"},
    )
    assert gen_res.status_code == 200, gen_res.text
    assert annotate_calls[-1]["metadata"]["tina_meeting_type"] is None
    assert "tina_meeting_type" not in stored_meta

    # 4. Live meeting is rejected with 409; transcript digest mutation mid-recap is rejected with 409
    meeting_row["status"] = "active"
    assert client.post("/api/workspace/meeting-knowledge/60/recap", headers=owner_headers).status_code == 409
    meeting_row["status"] = "stopped"

    mutate_transcript_on_second_read["flag"] = True
    mutate_transcript_on_second_read["reads"] = 0
    assert client.post("/api/workspace/meeting-knowledge/60/recap", headers=owner_headers).status_code == 409
    mutate_transcript_on_second_read["flag"] = False

    # 5. Empty claims -> 422 without clobbering existing summary
    empty_claims["flag"] = True
    prev_annotates = len(annotate_calls)
    assert client.post("/api/workspace/meeting-knowledge/60/recap", headers=owner_headers).status_code == 422
    assert len(annotate_calls) == prev_annotates
    empty_claims["flag"] = False

    # 6. Merge-aware 413 fallback explicitly nulls dropped keys so stale chapters/claims/questions are evicted
    stored_meta["tina_sentiment"] = {"positive_pct": 50, "neutral_pct": 50, "negative_pct": 0, "moments": [{"polarity": "positive", "reason": "stale"}]}
    stored_meta["tina_chapters"] = [{"title": "Stale huge chapter", "summary": "z" * 4000}]
    stored_meta["tina_summary_claims"] = [{"title": "Stale", "text": "y" * 2000}]
    stored_meta["tina_questions"] = [{"text": "Stale question", "status": "open"}]
    # Cap allows core decisions+actions (~300B) ONLY if stale chapters/claims/questions/sentiment are explicitly nulled!
    enforce_merge_limit["bytes"] = 600
    fallback_res = client.post(
        "/api/workspace/meeting-knowledge/60/recap",
        headers=owner_headers,
        json={"meeting_type": "client"},
    )
    assert fallback_res.status_code == 200, fallback_res.text
    assert annotate_calls[-1]["metadata"]["tina_sentiment"] is None
    assert annotate_calls[-1]["metadata"]["tina_chapters"] is None
    assert annotate_calls[-1]["metadata"]["tina_summary_claims"] is None
    assert annotate_calls[-1]["metadata"]["tina_questions"] is None
    assert annotate_calls[-1]["metadata"]["tina_meeting_type"] == "client"
    assert "tina_sentiment" not in stored_meta
    assert "tina_chapters" not in stored_meta
    assert "tina_summary_claims" not in stored_meta
    assert "tina_questions" not in stored_meta
    assert stored_meta["tina_meeting_type"] == "client"


def test_s3_sync_middleware_bypasses_lock_for_recap(tmp_path, monkeypatch):
    """POST /api/workspace/meeting-knowledge/{id}/recap touches zero workspace files and must NOT hold S3 write lock."""
    from contextlib import asynccontextmanager, contextmanager
    from fastapi.testclient import TestClient

    from control_plane import api as agent_api
    from control_plane import local_completion, meeting_knowledge, workspace_store
    from control_plane.dispatch import Dispatcher
    from control_plane.workspace_reader import WorkspaceReader
    from shared.config import load_settings

    monkeypatch.setenv("TINA_REQUIRE_GATEWAY_IDENTITY", "1")
    monkeypatch.setenv("TINA_LOCAL_COMPLETION_POOL", "1")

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

    lock_calls: list[str] = []

    class _SpyS3Store:
        @contextmanager
        def distributed_lock(self, key: str, timeout: float = 30.0):
            yield

        def compact_bloated_system_snapshots(self):
            return None

        @asynccontextmanager
        async def async_distributed_lock(self, key: str):
            lock_calls.append(key)
            yield

        def ensure_synced(self, *args, **kwargs):
            lock_calls.append("ensure_synced")

        def push_if_changed(self, *args, **kwargs):
            lock_calls.append("push_if_changed")

    spy = _SpyS3Store()
    monkeypatch.setattr(workspace_store.S3WorkspaceStore, "from_env", classmethod(lambda cls, *a, **kw: spy))
    monkeypatch.setattr(meeting_knowledge, "meeting_get", lambda _b, _s, _m, path, **kw: (
        {"id": 60, "user_id": 2, "status": "completed", "shared": False, "data": {}}
        if path == "/meetings/60"
        else {"segments": [{"segment_id": "s1", "revision": 0, "speaker_name": "A", "speaker_revision": 0, "start_ms": 0.0, "end_ms": 1000.0, "text": "Chốt kế hoạch"}]}
        if path.endswith("/canonical")
        else {"ok": True}
    ))
    monkeypatch.setattr(local_completion, "complete", lambda **kw: json.dumps({
        "claims": [{"topic": "Plan", "text": "Chốt kế hoạch", "source_ids": [json.loads(json.loads(kw["inline"].removeprefix(PREFIX))["text"])["sources"][0]["id"]]}],
        "topics": ["Plan"],
        "decisions": [],
        "action_items": [],
        "questions": [],
        "chapters": [],
    }))

    settings = load_settings()
    app = agent_api.create_app(
        Dispatcher(settings, _FakeRuntime(), _FakeIdentity()),
        stream_reader=_FakeStreamReader(),
        reader=WorkspaceReader(str(tmp_path)),
    )
    client = TestClient(app)
    res = client.post(
        "/api/workspace/meeting-knowledge/60/recap",
        headers={"X-User-Id": "2", "X-Gateway-Verified": "1"},
        json={},
    )
    assert res.status_code == 200, res.text
    assert lock_calls == []


