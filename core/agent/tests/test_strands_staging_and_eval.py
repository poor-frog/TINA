"""Regression tests for:
1. Full Strands + OTEL CloudFormation wiring in ``deploy/aws/staging-agent-api.yml`` matching
   ``config.v1.json`` and ``dispatch.MODEL_AUTH_ENV_ALLOWLIST`` (incl. Secrets Manager for OTLP headers).
2. Strands vs Unified offline evaluation & benchmark suite (``eval/harness/strands_vs_unified.py``).
3. ``_redact_steps`` Markdown sanitization preventing Turn-2 ``<button onclick=...>`` replay poisoning.
"""
from __future__ import annotations

import json
from pathlib import Path
import re
from typing import Any

import pytest
import yaml

from control_plane.dispatch import MODEL_AUTH_ENV_ALLOWLIST
from eval.harness.strands_vs_unified import (
    _EVAL_SECRET,
    OFFLINE_CASE_IDS,
    main as eval_cli_main,
    render_markdown_report,
    run_offline_eval,
)
from llm.unified.harness import _redact_steps
from llm.unified.types import TurnStep

_REPO_ROOT = Path(__file__).resolve().parents[3]
_STAGING_AGENT_API_YML = _REPO_ROOT / "deploy" / "aws" / "staging-agent-api.yml"
_CONFIG_V1_JSON = _REPO_ROOT / "core" / "agent" / "control_plane" / "config.v1.json"


class _CfnSafeLoader(yaml.SafeLoader):
    """YAML SafeLoader supporting AWS CloudFormation intrinsic tags."""


def _cfn_tag_constructor(tag: str):
    def _ctor(loader: yaml.SafeLoader, node: yaml.Node) -> dict[str, Any]:
        if isinstance(node, yaml.ScalarNode):
            return {tag: loader.construct_scalar(node)}
        if isinstance(node, yaml.SequenceNode):
            return {tag: loader.construct_sequence(node)}
        return {tag: loader.construct_mapping(node)}
    return _ctor


for _tag in (
    "!Ref", "!If", "!Not", "!Equals", "!Sub", "!GetAtt",
    "!And", "!Or", "!Select", "!Condition", "!Join", "!Split",
):
    _CfnSafeLoader.add_constructor(_tag, _cfn_tag_constructor(_tag))


def test_staging_agent_api_cloudformation_exposes_all_strands_and_otel_config() -> None:
    tpl = yaml.load(_STAGING_AGENT_API_YML.read_text(encoding="utf-8"), Loader=_CfnSafeLoader)
    params: dict[str, Any] = tpl["Parameters"]
    conds: dict[str, Any] = tpl["Conditions"]

    expected_env_wiring = {
        "StrandsProviders": ("WithStrandsProviders", "TINA_STRANDS_PROVIDERS"),
        "StrandsMultiAgent": ("WithStrandsMultiAgent", "TINA_STRANDS_MULTIAGENT"),
        "StrandsSubagentModel": ("WithStrandsSubagentModel", "TINA_SUBAGENT_MODEL"),
        "StrandsMultiAgentMaxTokens": ("WithStrandsMultiAgentMaxTokens", "TINA_MULTIAGENT_MAX_TOKENS"),
        "StrandsParallelTools": ("WithStrandsParallelTools", "TINA_STRANDS_PARALLEL_TOOLS"),
        "StrandsMaxToolConcurrency": ("WithStrandsMaxToolConcurrency", "TINA_STRANDS_MAX_TOOL_CONCURRENCY"),
        "StrandsContextCompression": ("WithStrandsContextCompression", "TINA_STRANDS_CONTEXT_COMPRESSION"),
        "StrandsCompressionThreshold": ("WithStrandsCompressionThreshold", "TINA_STRANDS_COMPRESSION_THRESHOLD"),
        "StrandsContextWindow": ("WithStrandsContextWindow", "TINA_STRANDS_CONTEXT_WINDOW"),
        "OtelExporterOtlpEndpoint": ("WithOtelEndpoint", "OTEL_EXPORTER_OTLP_ENDPOINT"),
        "OtelExporterOtlpTracesEndpoint": ("WithOtelTracesEndpoint", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"),
        "OtelServiceName": ("WithOtelServiceName", "OTEL_SERVICE_NAME"),
    }

    container_defs = tpl["Resources"]["TaskDefinition"]["Properties"]["ContainerDefinitions"]
    agent_api = next(c for c in container_defs if isinstance(c, dict) and c.get("Name") == "agent-api")

    env_by_name: dict[str, tuple[str, str]] = {}
    for entry in agent_api["Environment"]:
        if isinstance(entry, dict) and "!If" in entry:
            cond_name, env_obj, _else = entry["!If"]
            if isinstance(env_obj, dict) and "Name" in env_obj:
                val = env_obj.get("Value")
                ref_param = val.get("!Ref") if isinstance(val, dict) else ""
                env_by_name[env_obj["Name"]] = (cond_name, str(ref_param))

    for param_name, (cond_name, env_key) in expected_env_wiring.items():
        assert param_name in params, f"Missing Parameter {param_name}"
        assert params[param_name].get("Default") == "", f"{param_name} must default to empty string (opt-in)"
        assert cond_name in conds, f"Missing Condition {cond_name}"
        assert env_key in env_by_name, f"Missing Environment entry for {env_key}"
        assert env_by_name[env_key] == (cond_name, param_name)

    # OTEL_EXPORTER_OTLP_HEADERS MUST be injected via Secrets Manager, NEVER plaintext Environment.
    assert "OTEL_EXPORTER_OTLP_HEADERS" not in env_by_name
    assert "OtelExporterOtlpHeadersSecretArn" in params
    assert params["OtelExporterOtlpHeadersSecretArn"].get("Default") == ""
    assert "WithOtelHeadersSecret" in conds

    secrets_by_name: dict[str, tuple[str, str]] = {}
    for sec in agent_api["Secrets"]:
        if isinstance(sec, dict) and "!If" in sec:
            cond_name, sec_obj, _else = sec["!If"]
            if isinstance(sec_obj, dict) and "Name" in sec_obj:
                val_from = sec_obj.get("ValueFrom")
                ref_param = val_from.get("!Ref") if isinstance(val_from, dict) else ""
                secrets_by_name[sec_obj["Name"]] = (cond_name, str(ref_param))
    assert secrets_by_name.get("OTEL_EXPORTER_OTLP_HEADERS") == (
        "WithOtelHeadersSecret",
        "OtelExporterOtlpHeadersSecretArn",
    )

    # ExecutionRole must conditionally allow secretsmanager:GetSecretValue on OtelExporterOtlpHeadersSecretArn.
    exec_policies = tpl["Resources"]["ExecutionRole"]["Properties"]["Policies"]
    has_otel_secret_policy = any(
        isinstance(p, dict)
        and "!If" in p
        and p["!If"][0] == "WithOtelHeadersSecret"
        and p["!If"][1].get("PolicyName") == "ReadOtelHeadersSecret"
        for p in exec_policies
    )
    assert has_otel_secret_policy

    # Validate AllowedPattern guardrails on CloudFormation parameters.
    pat_conc = re.compile("^" + params["StrandsMaxToolConcurrency"]["AllowedPattern"] + "$")
    for ok in ("", "1", "4", "8"):
        assert pat_conc.match(ok)
    for bad in ("0", "9", "16", "abc"):
        assert not pat_conc.match(bad)

    pat_thresh = re.compile("^" + params["StrandsCompressionThreshold"]["AllowedPattern"] + "$")
    for ok in ("", "0.15", "0.2", "0.7", "0.70", "0.85", "0.9", "0.95"):
        assert pat_thresh.match(ok)
    for bad in ("0.05", "0.14", "0.96", "1.0", "abc"):
        assert not pat_thresh.match(bad)

    pat_win = re.compile("^" + params["StrandsContextWindow"]["AllowedPattern"] + "$")
    for ok in ("", "8192", "128000", "200000", "1000000"):
        assert pat_win.match(ok)
    for bad in ("0", "500", "0128000", "abc"):
        assert not pat_win.match(bad)

    pat_arn = re.compile("^" + params["OtelExporterOtlpHeadersSecretArn"]["AllowedPattern"] + "$")
    assert pat_arn.match("")
    assert pat_arn.match("arn:aws:secretsmanager:us-east-1:123456789012:secret:tina/otel-headers-AbCdEf")
    assert not pat_arn.match("Authorization=Bearer raw-secret")

    # Cross-check against config.v1.json and dispatch.MODEL_AUTH_ENV_ALLOWLIST.
    cfg_keys = {entry["key"] for entry in json.loads(_CONFIG_V1_JSON.read_text(encoding="utf-8"))["keys"]}
    all_wired_keys = set(env_by_name) | set(secrets_by_name)
    for key in (
        "TINA_STRANDS_PROVIDERS",
        "TINA_STRANDS_MULTIAGENT",
        "TINA_SUBAGENT_MODEL",
        "TINA_MULTIAGENT_MAX_TOKENS",
        "TINA_STRANDS_PARALLEL_TOOLS",
        "TINA_STRANDS_MAX_TOOL_CONCURRENCY",
        "TINA_STRANDS_CONTEXT_COMPRESSION",
        "TINA_STRANDS_COMPRESSION_THRESHOLD",
        "TINA_STRANDS_CONTEXT_WINDOW",
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "OTEL_EXPORTER_OTLP_HEADERS",
        "OTEL_SERVICE_NAME",
    ):
        assert key in cfg_keys, f"{key} missing from config.v1.json"
        assert key in all_wired_keys, f"{key} missing from staging-agent-api.yml"
        if key != "TINA_STRANDS_PROVIDERS":
            assert key in MODEL_AUTH_ENV_ALLOWLIST, f"{key} missing from MODEL_AUTH_ENV_ALLOWLIST"


def test_redact_steps_sanitizes_markdown_without_touching_structured_json() -> None:
    raw = (
        "Kết quả họp 98.\n"
        "<br>\n"
        '<button onclick="TINA.open_ui({target:\'meeting\', meeting_id:98})">Mở cuộc họp 98</button>\n'
        "```html\n<button>Keep</button>\n```"
    )
    step = TurnStep(text=raw)

    sanitized = _redact_steps([step], (), sanitize_markdown=True)
    assert "<button onclick" not in sanitized[0].text
    assert "<br>" not in sanitized[0].text
    assert "<button>Keep</button>" in sanitized[0].text

    # When sanitize_markdown=False (e.g. structured output_schema JSON turns), text is preserved verbatim.
    preserved = _redact_steps([step], (), sanitize_markdown=False)
    assert preserved[0].text == raw


def test_strands_vs_unified_offline_eval_suite_passes_and_emits_scorecards(tmp_path: Path) -> None:
    report = run_offline_eval(io_latency_ms=40)

    assert report.mode == "offline"
    assert report.rollout_verdict == "READY"
    assert len(report.cases) == len(OFFLINE_CASE_IDS)
    assert report.summary["strands_parity_passed"] == report.summary["parity_gate_cases"] == 6
    assert report.summary["unified_parity_passed"] == report.summary["parity_gate_cases"] == 6
    assert report.summary["strands_total_passed"] == len(OFFLINE_CASE_IDS)
    assert report.summary["strands_wins"] >= 4
    assert report.summary["unified_wins"] == 0
    assert (report.summary["parallel_speedup_x"] or 0.0) >= 1.5
    assert (report.summary["context_prompt_reduction_pct"] or 0.0) >= 40.0

    md = render_markdown_report(report)
    assert "**READY**" in md
    assert "parallel_readonly_speedup" in md
    assert _EVAL_SECRET not in md
    assert _EVAL_SECRET not in json.dumps(report.to_dict(), ensure_ascii=False)

    # CLI exit 0 + writes JSON and Markdown files cleanly.
    json_out = tmp_path / "scorecard.json"
    md_out = tmp_path / "scorecard.md"
    rc = eval_cli_main([
        "--cases", "genui_and_tool_parity,parallel_readonly_speedup",
        "--io-latency-ms", "40",
        "--json-out", str(json_out),
        "--md-out", str(md_out),
    ])
    assert rc == 0
    payload = json.loads(json_out.read_text(encoding="utf-8"))
    assert payload["rollout_verdict"] == "READY"
    assert len(payload["cases"]) == 2
    assert md_out.exists() and "**READY**" in md_out.read_text(encoding="utf-8")


def test_strands_vs_unified_rejects_unknown_case_ids() -> None:
    with pytest.raises(ValueError, match="Unknown offline case IDs"):
        run_offline_eval(cases=["does_not_exist"])
