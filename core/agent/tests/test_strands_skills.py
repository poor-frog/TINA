"""Tests for opt-in static Strands ``AgentSkills`` plugin (capability filtering, validation, zero taint, ephemeral replay)."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Optional

import pytest
from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult

from llm.strands_harness.harness import StrandsWorkspaceHarness
from llm.strands_harness.skills import (
    SKILLS_TOOL_NAME,
    build_skills_plugin,
    build_static_skills,
    is_valid_skill_name,
    resolve_skills_enabled,
)
from llm.strands_harness.todos import TODO_WRITE_TOOL_NAME
from llm.unified.history import load_session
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


class _RecordingExporter(SpanExporter):
    def __init__(self) -> None:
        self.spans: list[Any] = []

    def export(self, spans: Any) -> SpanExportResult:
        self.spans.extend(spans)
        return SpanExportResult.SUCCESS

    def shutdown(self) -> None:
        return None


class _ScriptedTransport:
    def __init__(self, steps: list[list[Any]]) -> None:
        self._steps = list(steps)
        self.seen_tools: list[list[str]] = []
        self.seen_systems: list[str] = []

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
    ):
        del cfg, messages, output_schema, deadline
        self.seen_tools.append([t.name for t in tools])
        self.seen_systems.append("\n".join(system_blocks))
        assert self._steps, "unexpected extra model call"
        yield from self._steps.pop(0)


def test_skills_opt_in_gating_and_name_validation(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TINA_STRANDS_SKILLS", raising=False)
    assert resolve_skills_enabled() is False
    assert build_skills_plugin(
        voice_sandbox=False,
        structured_output=False,
        available_tools=("get_meeting_summary",),
    ) == (None, "off")

    assert is_valid_skill_name("meeting-coach") is True
    assert is_valid_skill_name("openui-layout") is True
    for bad in ("", "Meeting-Coach", "../secret", "a/b", "has space", "https://evil.test/SKILL.md", None, 123):
        assert is_valid_skill_name(bad) is False

    for on_val in ("1", "true", "yes", "on", "enabled"):
        monkeypatch.setenv("TINA_STRANDS_SKILLS", on_val)
        assert resolve_skills_enabled() is True
        plugin, mode = build_skills_plugin(
            voice_sandbox=False,
            structured_output=False,
            available_tools=("get_meeting_summary",),
        )
        assert plugin is not None and mode == "on"
        assert build_skills_plugin(
            voice_sandbox=True,
            structured_output=False,
            available_tools=("get_meeting_summary",),
        ) == (None, "off")
        assert build_skills_plugin(
            voice_sandbox=False,
            structured_output=True,
            available_tools=("get_meeting_summary",),
        ) == (None, "off")
        assert build_skills_plugin(
            voice_sandbox=False,
            structured_output=False,
            available_tools=("calculate",),
            openui_enabled=False,
        ) == (None, "off")


def test_static_skills_capability_filtering_and_no_external_sources() -> None:
    # Only meeting tools granted -> meeting-recap only, zero research/openui, allowed_tools intersected
    m_skills = build_static_skills(
        available_tools=("list_meetings", "get_meeting_summary"),
        openui_enabled=False,
    )
    assert [s.name for s in m_skills] == ["meeting-recap"]
    assert m_skills[0].allowed_tools == ["list_meetings", "get_meeting_summary"]
    assert m_skills[0].path is None

    # Full toolbelt with OpenUI -> all 4 static skills
    all_skills = build_static_skills(
        available_tools=(
            "list_meetings",
            "get_meeting_summary",
            "search_transcript",
            "get_transcript_window",
            "reach_web_search",
            "reach_web_read",
            "open_ui",
            "render_table",
        ),
        openui_enabled=True,
    )
    assert [s.name for s in all_skills] == [
        "meeting-recap",
        "meeting-coach",
        "deep-research",
        "openui-layout",
    ]
    assert all(s.path is None for s in all_skills)


def test_skills_end_to_end_with_todos_validation_no_taint_and_ephemeral_replay(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    chat_root = tmp_path / "chat"
    monkeypatch.setenv("TINA_STRANDS_SKILLS", "on")
    monkeypatch.setenv("TINA_STRANDS_TODOS", "on")
    monkeypatch.setenv("TINA_STRANDS_MEMORY", "off")
    monkeypatch.setenv("TINA_STRANDS_BACKGROUND_TASKS", "off")
    monkeypatch.setenv("TINA_MOUNTS", json.dumps([{"slug": "seed", "role": "private", "path": str(ws), "write": True, "primary": True}]))
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-skills-test-key-12345")
    monkeypatch.setenv("LLM_MODEL", "claude-3-5-haiku-latest")

    transport = _ScriptedTransport([
        [
            ToolCallComplete(call=ToolCallPart(
                call_id="sk_bad",
                name=SKILLS_TOOL_NAME,
                arguments={"skill_name": "../etc/passwd"},
            )),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=20, output_tokens=10)),
        ],
        [
            ToolCallComplete(call=ToolCallPart(
                call_id="sk_missing",
                name=SKILLS_TOOL_NAME,
                arguments={"skill_name": "nonexistent-skill"},
            )),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=20, output_tokens=10)),
        ],
        [
            ToolCallComplete(call=ToolCallPart(
                call_id="sk_ok",
                name=SKILLS_TOOL_NAME,
                arguments={"skill_name": "openui-layout"},
            )),
            StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=30, output_tokens=15)),
        ],
        [
            TextDelta(text="Used openui-layout guidance cleanly."),
            StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=25, output_tokens=10)),
        ],
    ])
    exporter = _RecordingExporter()
    harness = StrandsWorkspaceHarness(
        transport_factory=lambda _c: transport,
        span_exporter=exporter,
    )
    harness.prepare(ws, chat_root=chat_root)
    events = list(harness.run_turn(ws, "/ui compare options", allowed_tools=("Read",)))

    # Both plugins coexist cleanly and metadata XML is injected into system prompt
    assert SKILLS_TOOL_NAME in transport.seen_tools[0]
    assert TODO_WRITE_TOOL_NAME in transport.seen_tools[0]
    assert "<available_skills>" in transport.seen_systems[0]
    assert "<name>openui-layout</name>" in transport.seen_systems[0]

    done = events[-1]
    assert done["ok"] is True
    assert done["reply"] == "Used openui-layout guidance cleanly."

    t_results = [e for e in events if e["type"] == "tool-result"]
    assert len(t_results) == 3
    assert t_results[0]["ok"] is False
    assert "Invalid skill_name" in t_results[0]["summary"]
    assert t_results[1]["ok"] is False
    assert "not found" in t_results[1]["summary"].lower()
    assert t_results[2]["ok"] is True
    assert "openui-layout" in t_results[2]["summary"]

    # Turn-2 LLM replay strips `skills` (unified rollback safe) while ui_steps retains it
    sid = done["sessionId"]
    assert sid
    reloaded, _ = load_session(chat_root, sid)
    assert len(reloaded) == 2
    assert reloaded[1].tool_calls == ()
    assert reloaded[1].tool_results == ()

    jsonl_path = next((chat_root / ".claude" / "tina-unified").glob("unified-*.jsonl"))
    agent_rec = json.loads(jsonl_path.read_text(encoding="utf-8").splitlines()[1])
    assert agent_rec["external_taint"] is False
    assert any(s.get("tool") == SKILLS_TOOL_NAME for s in (agent_rec.get("ui_steps") or []))
    assert any((sp.attributes or {}).get("tina.skills_mode") == "on" for sp in exporter.spans)


def test_skills_excluded_when_default_off_or_voice_sandbox(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-skills-off-key")
    monkeypatch.setenv("LLM_MODEL", "claude-3-5-haiku-latest")
    monkeypatch.setenv("TINA_STRANDS_MEMORY", "off")
    monkeypatch.setenv("TINA_STRANDS_BACKGROUND_TASKS", "off")
    monkeypatch.delenv("TINA_STRANDS_SKILLS", raising=False)

    t_def = _ScriptedTransport([
        [TextDelta(text="Off ok"), StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=5, output_tokens=5))]
    ])
    h = StrandsWorkspaceHarness(transport_factory=lambda _c: t_def)
    h.prepare(ws, chat_root=tmp_path / "chat_def")
    assert list(h.run_turn(ws, "/ui hi", allowed_tools=("Read",)))[-1]["ok"] is True
    assert SKILLS_TOOL_NAME not in t_def.seen_tools[0]
    assert "<available_skills>" not in t_def.seen_systems[0]

    monkeypatch.setenv("TINA_STRANDS_SKILLS", "on")
    t_voice = _ScriptedTransport([
        [TextDelta(text="Voice ok"), StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=5, output_tokens=5))]
    ])
    h2 = StrandsWorkspaceHarness(transport_factory=lambda _c: t_voice)
    h2.prepare(ws, chat_root=None)
    assert list(h2.run_turn(ws, "hi", allowed_tools=()))[-1]["ok"] is True
    assert SKILLS_TOOL_NAME not in t_voice.seen_tools[0]
