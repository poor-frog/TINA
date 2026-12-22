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
        "StrandsDecider": ("WithStrandsDecider", "TINA_STRANDS_DECIDER"),
        "StrandsSubagentModel": ("WithStrandsSubagentModel", "TINA_SUBAGENT_MODEL"),
        "StrandsMultiAgentMaxTokens": ("WithStrandsMultiAgentMaxTokens", "TINA_MULTIAGENT_MAX_TOKENS"),
        "StrandsParallelTools": ("WithStrandsParallelTools", "TINA_STRANDS_PARALLEL_TOOLS"),
        "StrandsMaxToolConcurrency": ("WithStrandsMaxToolConcurrency", "TINA_STRANDS_MAX_TOOL_CONCURRENCY"),
        "StrandsContextCompression": ("WithStrandsContextCompression", "TINA_STRANDS_CONTEXT_COMPRESSION"),
        "StrandsCompressionThreshold": ("WithStrandsCompressionThreshold", "TINA_STRANDS_COMPRESSION_THRESHOLD"),
        "StrandsContextWindow": ("WithStrandsContextWindow", "TINA_STRANDS_CONTEXT_WINDOW"),
        "StrandsMemory": ("WithStrandsMemory", "TINA_STRANDS_MEMORY"),
        "StrandsBackgroundTasks": ("WithStrandsBackgroundTasks", "TINA_STRANDS_BACKGROUND_TASKS"),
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
        "TINA_STRANDS_DECIDER",
        "TINA_SUBAGENT_MODEL",
        "TINA_MULTIAGENT_MAX_TOKENS",
        "TINA_STRANDS_PARALLEL_TOOLS",
        "TINA_STRANDS_MAX_TOOL_CONCURRENCY",
        "TINA_STRANDS_CONTEXT_COMPRESSION",
        "TINA_STRANDS_COMPRESSION_THRESHOLD",
        "TINA_STRANDS_CONTEXT_WINDOW",
        "TINA_STRANDS_MEMORY",
        "TINA_STRANDS_BACKGROUND_TASKS",
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "OTEL_EXPORTER_OTLP_HEADERS",
        "OTEL_SERVICE_NAME",
    ):
        assert key in cfg_keys, f"{key} missing from config.v1.json"
        assert key in all_wired_keys, f"{key} missing from staging-agent-api.yml"
        if key != "TINA_STRANDS_PROVIDERS":
            assert key in MODEL_AUTH_ENV_ALLOWLIST, f"{key} missing from MODEL_AUTH_ENV_ALLOWLIST"

    # Verify AWS deploy buildspec & workspace-pilot.Dockerfile agent stage both include Strands
    buildspec = (_REPO_ROOT / "deploy" / "aws" / "workspace-release.buildspec.yml").read_text(encoding="utf-8")
    assert '{"claude-code", "unified", "strands"}' in buildspec
    assert "import boto3, strands, llm.strands_harness" in buildspec

    pilot_df = (_REPO_ROOT / "deploy" / "aws" / "workspace-pilot.Dockerfile").read_text(encoding="utf-8")
    assert pilot_df.count('strands-agents[openai,anthropic,gemini,otel]>=1.0,<2') >= 2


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


def test_strands_native_parity_anthropic_cache_nova_strip_vi_anchor_and_citations(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import asyncio
    import time
    from strands.models import Model
    from strands.models.anthropic import AnthropicModel

    import llm.unified.tools as unified_tools_mod
    from llm.strands_harness import StrandsWorkspaceHarness
    from llm.strands_harness.governance import SharedTurnGovernance
    from llm.strands_harness.hooks import _VI_REACH_REMINDER
    from llm.strands_harness.models import _ErrorNormalizingModel, build_strands_model
    from llm.unified.tools import ToolRouter
    from llm.unified.types import (
        StepComplete,
        TextDelta,
        ToolCallComplete,
        ToolCallPart,
        TransportConfig,
        Usage,
    )

    ws = tmp_path / "ws"
    ws.mkdir(parents=True)
    router = ToolRouter(work=ws, allowed_tools={"Read"}, write_intent_text="")
    try:
        gov = SharedTurnGovernance(
            router=router,
            voice_sandbox=False,
            deadline=time.monotonic() + 60.0,
            emit_event=lambda _e: None,
        )

        # 1. AnthropicModel enables prompt caching ONLY for first-party Anthropic (never DeepSeek or disable_caching)
        anth_cfg = TransportConfig(
            dialect="anthropic",
            provider_label="anthropic",
            model="claude-sonnet-4-5",
            api_key="sk-ant-test-key",
            base_url="https://api.anthropic.com",
            max_tokens=4096,
        )
        anth_wrapped = build_strands_model(anth_cfg, gov=gov, system_blocks=["sys"])
        assert isinstance(anth_wrapped, _ErrorNormalizingModel)
        assert isinstance(anth_wrapped._inner, AnthropicModel)  # noqa: SLF001
        cc = anth_wrapped._inner.get_config().get("cache_config")  # noqa: SLF001
        assert cc is not None and cc.strategy == "auto" and cc.system_prompt_ttl is True and cc.tools_ttl is True

        anth_nocache = build_strands_model(anth_cfg, gov=gov, system_blocks=["sys"], disable_caching=True)
        assert anth_nocache._inner.get_config().get("cache_config") is None  # noqa: SLF001

        deepseek_cfg = TransportConfig(
            dialect="anthropic",
            provider_label="deepseek",
            model="deepseek-chat",
            api_key="sk-ds-test-key",
            base_url="https://api.deepseek.com/anthropic",
            max_tokens=4096,
        )
        ds_wrapped = build_strands_model(deepseek_cfg, gov=gov, system_blocks=["sys"])
        assert ds_wrapped._inner.get_config().get("cache_config") is None  # noqa: SLF001

        # 2. _ErrorNormalizingModel captures native url_citation (safe only, deduplicated), thinking_tokens,
        #    and dialect-accurate last_step_context_tokens (no double-counting cached_tokens on Gemini/OpenAI).
        class _CitationAndUsageModel(Model):
            def update_config(self, **kw: Any) -> None:
                pass

            def get_config(self) -> dict[str, Any]:
                return {"model_id": "gpt-5"}

            async def structured_output(self, output_model: Any, prompt: Any, system_prompt: Any = None, **kw: Any):
                raise NotImplementedError
                yield  # pragma: no cover

            async def stream(self, messages: Any, tool_specs: Any = None, system_prompt: Any = None, **kw: Any):
                yield {"messageStart": {"role": "assistant"}}
                yield {"contentBlockStart": {"start": {}}}
                yield {"contentBlockDelta": {"delta": {"text": "Answer with citation."}}}
                yield {
                    "contentBlockDelta": {
                        "delta": {
                            "citation": {
                                "title": "AWS Strands Docs",
                                "location": {"web": {"url": "https://strandsagents.com/latest/"}},
                            }
                        }
                    }
                }
                # Duplicate + unsafe javascript URL must be deduplicated / rejected
                yield {
                    "contentBlockDelta": {
                        "delta": {
                            "citation": {
                                "title": "Duplicate",
                                "location": {"web": {"url": "https://strandsagents.com/latest/"}},
                            }
                        }
                    }
                }
                yield {
                    "contentBlockDelta": {
                        "delta": {
                            "citation": {
                                "title": "Evil",
                                "location": {"web": {"url": "javascript:alert(1)"}},
                            }
                        }
                    }
                }
                yield {"contentBlockStop": {}}
                yield {"messageStop": {"stopReason": "end_turn"}}
                yield {
                    "metadata": {
                        "usage": {
                            "inputTokens": 1000,
                            "outputTokens": 200,
                            "cacheReadInputTokens": 400,
                            "reasoningTokens": 75,
                        }
                    }
                }

        norm_oa = _ErrorNormalizingModel(
            _CitationAndUsageModel(),
            provider_label="openai-api",
            dialect="openai-responses",
            model_id="gpt-5",
            gov=gov,
        )

        async def _consume(model: Any) -> list[dict[str, Any]]:
            return [ev async for ev in model.stream(messages=[{"role": "user", "content": [{"text": "hi"}]}])]

        asyncio.run(_consume(norm_oa))
        assert len(gov.provider_sources) == 1
        assert gov.provider_sources[0]["title"] == "AWS Strands Docs"
        assert gov.provider_sources[0]["url"] == "https://strandsagents.com/latest/"
        assert gov.usage_totals["thinking_tokens"] == 75
        # OpenAI inputTokens (1000) ALREADY includes cacheReadInputTokens (400), so prompt context = 1000 (not 1400)
        assert gov.last_step_context_tokens == 1000

        # Anthropic reports uncached inputTokens separately from cache read/write, so prompt context = 1000 + 400 + 100 = 1500
        gov.record_usage(
            input_tokens=1000,
            output_tokens=200,
            cached_tokens=400,
            cache_write_tokens=100,
            dialect="anthropic",
        )
        assert gov.last_step_context_tokens == 1500
    finally:
        router.close()

    # 3. Amazon Nova streaming <thinking>...</thinking> stripper suppresses tags across split SSE chunks
    for var in (
        "TINA_RUNNER", "TINA_UNIFIED_DIALECT", "TINA_LLM_PROVIDER", "TINA_AGENT_MODEL",
        "GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "TINA_STRANDS_MULTIAGENT",
    ):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("TINA_RUNNER", "strands")
    monkeypatch.setenv("TINA_UNIFIED_DIALECT", "bedrock")
    monkeypatch.setenv("CLAUDE_CODE_USE_BEDROCK", "1")
    monkeypatch.setenv("AWS_REGION", "us-east-1")
    monkeypatch.setenv("TINA_AGENT_MODEL", "amazon.nova-lite-v1:0")
    monkeypatch.setenv("TINA_UNIT_TRIGGER", "message")
    monkeypatch.setenv(
        "TINA_MOUNTS",
        json.dumps([{"slug": "seed", "role": "private", "path": str(ws), "write": True, "primary": True}]),
    )

    class _NovaChunkTransport:
        def preflight(self, cfg: TransportConfig):
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            del cfg, system_blocks, messages, tools, output_schema, deadline
            for piece in ("<thin", "king>private chain", " of thought</think", "ing>Visible ", "Nova answer."):
                yield TextDelta(text=piece)
            yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=50, output_tokens=20))

    nova_harness = StrandsWorkspaceHarness(transport_factory=lambda _c: _NovaChunkTransport())
    nova_harness.prepare(ws, chat_root=ws)
    nova_events = list(nova_harness.run_turn(ws, "<!--tina:user-input-below-->\nHello Nova", allowed_tools=("Read",)))
    assert nova_events[-1]["ok"] is True
    streamed = "".join(str(e.get("text") or "") for e in nova_events if e.get("type") == "message-delta")
    assert "<thinking>" not in streamed
    assert "private chain" not in streamed
    assert streamed == "Visible Nova answer."

    # 4. Vietnamese reach_* anchor appended to toolResult content (without mutating system_prompt)
    monkeypatch.setenv("TINA_UNIFIED_DIALECT", "gemini")
    monkeypatch.setenv("GEMINI_API_KEY", "sk-vi-anchor-test")
    monkeypatch.setenv("TINA_AGENT_MODEL", "gemini-2.5-pro")
    monkeypatch.setenv("TINA_AGENT_REACH_URL", "http://agent-reach.local:8200")
    monkeypatch.setenv("TINA_UNIT_TOOLS", json.dumps(["reach.web.search"]))
    monkeypatch.setattr(
        unified_tools_mod,
        "reach_query",
        lambda ch, act, q, timeout=26.0: {
            "ok": True,
            "items": [{"title": "English Doc", "url": "https://example.com/en", "snippet": "English content."}],
        },
    )

    seen_tool_results: list[str] = []
    seen_systems: list[list[str]] = []

    class _ViReachTransport:
        def __init__(self) -> None:
            self.step = 0

        def preflight(self, cfg: TransportConfig):
            del cfg
            return None

        def stream_step(self, *, cfg, system_blocks, messages, tools, output_schema, deadline):
            del cfg, tools, output_schema, deadline
            seen_systems.append(list(system_blocks))
            self.step += 1
            if self.step == 1:
                yield ToolCallComplete(call=ToolCallPart(call_id="vr1", name="reach_web_search", arguments={"query": "tina"}))
                yield StepComplete(stop_reason="tool_use", usage=Usage(input_tokens=80, output_tokens=15))
            else:
                for m in messages:
                    for tr in m.tool_results:
                        seen_tool_results.append(tr.content)
                yield TextDelta(text="Tóm tắt tiếng Việt từ nguồn web.")
                yield StepComplete(stop_reason="end_turn", usage=Usage(input_tokens=140, output_tokens=20))

    vi_harness = StrandsWorkspaceHarness(transport_factory=lambda _c: _ViReachTransport())
    vi_harness.prepare(ws, chat_root=ws)
    vi_events = list(vi_harness.run_turn(
        ws,
        "<!--tina:user-input-below-->\nHãy tìm trên mạng thông tin mới nhất về TINA giúp tôi",
        allowed_tools=("Read",),
        mcp_servers={"tina-reach": {"command": "true", "args": []}},
        mcp_tools={"tina-reach": ["reach_web_search"]},
    ))
    assert vi_events[-1]["ok"] is True
    assert any(_VI_REACH_REMINDER in txt for txt in seen_tool_results)
    # System prompt remained identical across steps (prompt cache preserved)
    assert seen_systems[0] == seen_systems[1]

