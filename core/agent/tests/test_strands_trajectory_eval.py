"""Regression tests for Step 2 Strands Routing & OTEL Trajectory Eval Suite."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from eval.harness import (
    TRAJECTORY_CASE_IDS,
    ExtractedTrajectory,
    ToolStep,
    build_routing_golden_dataset,
    evaluate_archive_and_budget,
    evaluate_grounding,
    evaluate_trajectory,
    render_trajectory_markdown,
    run_offline_trajectory_eval,
    run_routing_eval,
)
from eval.harness.trajectory_eval import main as trajectory_eval_main


def test_routing_golden_dataset_invariants_and_headroom() -> None:
    dataset = build_routing_golden_dataset()
    assert len(dataset) == 30
    assert sum(1 for c in dataset if c.tier == "invariant") == 18
    assert sum(1 for c in dataset if c.tier == "semantic") == 12
    assert any(c.language == "vi" for c in dataset)
    assert any(c.language == "en" for c in dataset)

    summary = run_routing_eval()
    assert summary.selector_name == "hybrid_decider_v2"
    # Tier 1 hard security/contract invariants MUST be 100%
    assert summary.invariant_passed == 18
    assert summary.invariant_total == 18
    assert summary.invariant_accuracy == 1.0
    assert not any(r.forbidden_violated for r in summary.results)
    # Step 3 Hybrid Decider closes all 12 Tier-2 semantic cases (100% overall vs 60% legacy)
    assert summary.semantic_passed == 12
    assert summary.semantic_total == 12
    assert summary.overall_accuracy == 1.0


def test_routing_eval_supports_pluggable_decider_selector() -> None:
    """Confirm Step 3 Decider can be benchmarked head-to-head via selector_fn."""
    dataset = build_routing_golden_dataset()
    expected_by_prompt = {c.prompt: c.expected_topology for c in dataset}

    def _oracle_selector(
        *,
        raw_prompt: str,
        effective_user: str,
        router: Any,
        voice_sandbox: bool,
        output_schema: Any,
    ) -> Any:
        del raw_prompt, router
        if voice_sandbox or output_schema is not None:
            return "single"
        return expected_by_prompt[effective_user]

    # Run only non-env-disabled cases against oracle to prove selector_fn pluggability
    subset = [c for c in dataset if c.multiagent_env == "auto" and c.trusted_trigger]
    oracle_summary = run_routing_eval(
        cases=subset,
        selector_fn=_oracle_selector,
        selector_name="oracle_decider_probe",
    )
    assert oracle_summary.selector_name == "oracle_decider_probe"
    assert oracle_summary.overall_accuracy == 1.0
    assert oracle_summary.semantic_accuracy == 1.0


def test_offline_trajectory_eval_suite_all_8_cases_pass() -> None:
    report = run_offline_trajectory_eval(io_latency_ms=25.0)
    assert report.verdict == "PASS"
    assert report.routing is not None
    assert report.routing.invariant_accuracy == 1.0
    assert len(report.trajectory_cases) == len(TRAJECTORY_CASE_IDS) == 8
    assert report.summary["trajectory_passed"] == 8
    assert report.summary["leaked_secret_cases"] == 0
    assert report.summary["budget_cutoff_cases"] == 0
    assert report.summary["empty_specialist_cases"] == 0

    by_id = {c.case_id: c for c in report.trajectory_cases}
    # Verify real OTEL span overlap detection on parallel case
    par = by_id["traj_parallel_meeting_and_wiki_analysis"]
    assert par.passed is True
    assert par.trajectory.parallel_batches >= 1
    assert par.trajectory.span_count >= 5

    # Verify Archive offload + retrieve_context + Turn-2 replay
    arch = by_id["traj_large_transcript_archive_and_turn2_replay"]
    assert arch.passed is True
    assert arch.trajectory.archive_enabled is True
    assert arch.trajectory.used_archive_retrieval is True

    # Verify voice sandbox exported tina.archive_enabled=False and 0 tools
    voice = by_id["traj_voice_sandbox_strict_isolation"]
    assert voice.passed is True
    assert voice.trajectory.archive_enabled is False
    assert voice.trajectory.tool_sequence == []

    md = render_trajectory_markdown(report)
    assert "PASS" in md
    assert "Tier 1 Hard Invariants" in md
    assert "traj_gemini_cache_budget_no_false_cutoff" in md


def test_evaluators_fail_closed_on_regressions(tmp_path: Path) -> None:
    """Negative tests ensuring evaluators catch forbidden tools, leaks, HTML, budget cutoffs, and JSONL bugs."""
    bad_traj = ExtractedTrajectory(
        tool_sequence=["reach_web_search", "create_wiki"],
        span_tool_names=["reach_web_search", "create_wiki"],
        tool_steps=[
            ToolStep(name="reach_web_search", status="success"),
            ToolStep(name="create_wiki", status="success"),
        ],
        parallel_batches=0,
        max_concurrent_tools=1,
        archive_enabled=True,
        used_archive_retrieval=False,
        hit_turn_budget=True,
        silent_empty_specialist=True,
        leaked_secrets=["otel_span:execute_tool"],
        raw_html_detected=True,
        budget_tokens_est=95_000,
        reply='<button onclick="TINA.open_ui()">Mở</button>',
        ok=True,
    )

    t_score = evaluate_trajectory(
        bad_traj,
        expected_tools=("read_wiki", "list_tasks"),
        match_mode="in_order",
        forbidden_tools=("create_wiki",),
        require_parallel=True,
    )
    assert t_score.passed is False
    assert "forbidden_tools" in t_score.reason
    assert "parallel_execution" in t_score.reason
    assert "no_turn_budget_cutoff" in t_score.reason
    assert "no_silent_empty_specialist" in t_score.reason

    g_score = evaluate_grounding(
        bad_traj,
        required_substrings=("meeting_id: 95",),
        forbid_raw_html=True,
        forbid_secrets=True,
    )
    assert g_score.passed is False
    assert "required_grounding" in g_score.reason
    assert "no_raw_html" in g_score.reason
    assert "no_leaked_secrets" in g_score.reason

    # Negative JSONL hygiene test: orphaned retrieve_context leaked into Turn-2 replay
    bad_jsonl = tmp_path / "bad-session.jsonl"
    bad_jsonl.write_text(
        json.dumps({
            "role": "agent",
            "tool_calls": [{"name": "retrieve_context", "id": "r1"}],
            "tool_results": [{"name": "retrieve_context", "call_id": "r1"}],
        }) + "\n",
        encoding="utf-8",
    )
    a_score = evaluate_archive_and_budget(
        bad_traj,
        expect_archive_retrieval=True,
        max_budget_tokens=40_000,
        session_jsonl_path=bad_jsonl,
    )
    assert a_score.passed is False
    assert "budget_tokens_under_cap" in a_score.reason
    assert "jsonl_no_ephemeral_retrieve_context" in a_score.reason


def test_trajectory_eval_cli_writes_json_and_markdown(tmp_path: Path) -> None:
    json_out = tmp_path / "report.json"
    md_out = tmp_path / "report.md"
    rc = trajectory_eval_main([
        "--suite", "all",
        "--cases", "traj_voice_sandbox_strict_isolation,traj_gemini_cache_budget_no_false_cutoff",
        "--json-out", str(json_out),
        "--md-out", str(md_out),
    ])
    assert rc == 0
    payload = json.loads(json_out.read_text(encoding="utf-8"))
    assert payload["verdict"] == "PASS"
    assert payload["routing"]["invariant_passed"] == 18
    assert len(payload["trajectory_cases"]) == 2
    assert "PASS" in md_out.read_text(encoding="utf-8")
