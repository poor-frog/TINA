"""Head-to-head Strands vs Unified harness evaluation suite."""
from eval.harness.strands_vs_unified import (
    OFFLINE_CASE_IDS,
    LIVE_CASE_IDS,
    EvalCaseComparison,
    EvalReport,
    RunnerOutcome,
    render_markdown_report,
    run_live_eval,
    run_offline_eval,
)

__all__ = [
    "OFFLINE_CASE_IDS",
    "LIVE_CASE_IDS",
    "EvalCaseComparison",
    "EvalReport",
    "RunnerOutcome",
    "render_markdown_report",
    "run_live_eval",
    "run_offline_eval",
]
