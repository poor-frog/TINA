"""Bedrock settings use native InvokeModel and region-scoped discovery."""
import json

import httpx
import pytest

from control_plane import config_test, dispatch, model_catalog
from llm.anthropic_api import AnthropicCompletion
from llm.claude_code import ClaudeCodeHarness


def test_native_bedrock_completion_encodes_profile_and_preserves_system():
    seen = []

    def respond(request):
        seen.append(request)
        return httpx.Response(200, json={"content": [{"type": "text", "text": "OK"}]})

    client = AnthropicCompletion(base_url="https://bedrock-runtime.us-east-1.amazonaws.com/anthropic",
                                 api_key="test-key", model="us.anthropic.claude-sonnet-4-6",
                                 transport=httpx.MockTransport(respond))
    assert client.complete("Hi", system="Be concise").text == "OK"
    request = seen[0]
    assert request.url.path.endswith("/model/us.anthropic.claude-sonnet-4-6/invoke")
    assert request.headers["Authorization"] == "Bearer test-key"
    assert "x-api-key" not in request.headers
    payload = json.loads(request.content)
    assert payload["anthropic_version"] == "bedrock-2023-05-31"
    assert payload["system"] == "Be concise"
    assert "model" not in payload
    assert payload["max_tokens"] > 0


def test_bedrock_test_explains_model_access_and_redacts_key(monkeypatch):
    # Phase 2 default: Bedrock probes Converse API (works for Claude and Nova alike)
    def post_converse(url, body, headers):
        assert url.endswith("/model/us.anthropic.claude-sonnet-5/converse")
        assert headers == {"Authorization": "Bearer private-test-key"}
        return 403, json.dumps({"message": "Model is not available for this account. private-test-key"})

    result = config_test.test_bedrock("private-test-key", "us.anthropic.claude-sonnet-5", "us-east-1", post=post_converse)
    assert not result["ok"]
    assert "not available for this account" in result["summary"]
    assert "private-test-key" not in result["summary"]

    # Non-Claude Bedrock model (amazon.nova-lite-v1:0) passes Converse tool round trip
    nova_calls = []
    def post_nova(url, body, headers):
        nova_calls.append(url)
        if len(nova_calls) == 1:
            return 200, json.dumps({"stopReason": "tool_use", "output": {"message": {"role": "assistant", "content": [
                {"toolUse": {"toolUseId": "nova-1", "name": "tina_connection_check", "input": {"nonce": "tina_probe"}}},
            ]}}})
        return 200, json.dumps({"stopReason": "end_turn", "output": {"message": {"role": "assistant", "content": [{"text": "OK"}]}}})

    nova_res = config_test.test_bedrock("nova-key", "amazon.nova-lite-v1:0", "us-east-1", post=post_nova)
    assert nova_res["ok"] and len(nova_calls) == 2
    assert nova_calls[0].endswith("/model/amazon.nova-lite-v1%3A0/converse")

    # Workspace-pilot IAM role without bearer key probes via boto3 Converse
    iam_calls = []
    class _FakeBedrockClient:
        def converse(self, **kw):
            iam_calls.append(kw)
            if len(iam_calls) == 1:
                return {"stopReason": "tool_use", "output": {"message": {"role": "assistant", "content": [
                    {"toolUse": {"toolUseId": "iam-1", "name": "tina_connection_check", "input": {"nonce": "tina_probe"}}},
                ]}}}
            return {"stopReason": "end_turn", "output": {"message": {"role": "assistant", "content": [{"text": "OK"}]}}}

    monkeypatch.setattr("llm.bedrock_converse._cached_bedrock_client", lambda *a, **k: _FakeBedrockClient())
    iam_res = config_test.run_models_test(
        {"mode": "bedrock", "model": "amazon.nova-lite-v1:0", "region": "us-east-1"},
        env={"TINA_WORKSPACE_PILOT_USER_IDS": "*"},
    )
    assert iam_res["ok"] and "IAM role" in iam_res["summary"] and len(iam_calls) == 2

    # Emergency rollback TINA_UNIFIED_HARNESS=0 falls back to legacy Anthropic InvokeModelWithResponseStream
    monkeypatch.setenv("TINA_UNIFIED_HARNESS", "0")
    def post_legacy(url, body, headers):
        assert url.endswith("/model/us.anthropic.claude-sonnet-5/invoke-with-response-stream")
        assert headers == {"Authorization": "Bearer private-test-key"}
        return 403, json.dumps({"message": "Model is not available for this account. private-test-key"})

    legacy_res = config_test.test_bedrock("private-test-key", "us.anthropic.claude-sonnet-5", "us-east-1", post=post_legacy)
    assert not legacy_res["ok"] and "private-test-key" not in legacy_res["summary"]


def test_bedrock_summary_model_is_tested_separately_and_no_foreign_key_fallback():
    seen = []

    def post(url, body, headers):
        seen.append(url)
        if len(seen) == 1:
            return 200, json.dumps({"stopReason": "tool_use", "output": {"message": {"role": "assistant", "content": [
                {"toolUse": {"toolUseId": "probe-1", "name": "tina_connection_check", "input": {"nonce": "tina_probe"}}},
            ]}}})
        if len(seen) == 2:
            return 200, json.dumps({"stopReason": "end_turn", "output": {"message": {"role": "assistant", "content": [{"text": "OK"}]}}})
        return 403, '{"message":"Meeting model denied"}'

    config = {"mode": "bedrock", "api_key": "own-key", "region": "us-east-1",
              "model": "chat", "meeting_model": "meeting"}
    result = config_test.run_models_test(config, env={}, post=post)
    assert len(seen) == 3
    assert not result["ok"] and "Meeting model" in result["summary"]
    del config["api_key"]
    seen.clear()
    result = config_test.run_models_test(config, env={"ANTHROPIC_AUTH_TOKEN": "foreign"}, post=post)
    assert not result["ok"] and seen == []


def test_bedrock_dispatch_pins_native_auth_and_aliases(monkeypatch):
    from llm.unified import UnifiedWorkspaceHarness

    env = {}
    dispatch.overlay_model_config(env, {"mode": "bedrock", "api_key": "own-key",
                                       "region": "us-east-1", "model": "us.anthropic.claude-sonnet-4-6"})
    assert env["TINA_RUNNER"] == "unified"
    assert env["TINA_UNIFIED_DIALECT"] == "bedrock"
    assert env["CLAUDE_CODE_USE_BEDROCK"] == "1"
    assert env["AWS_BEARER_TOKEN_BEDROCK"] == "own-key"
    assert env["AWS_REGION"] == "us-east-1"
    assert env["ANTHROPIC_API_KEY"] == env["ANTHROPIC_AUTH_TOKEN"] == ""
    assert env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] == env["TINA_AGENT_MODEL"]
    assert env["TINA_MEETING_MODEL"] == env["TINA_AGENT_MODEL"]
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    assert UnifiedWorkspaceHarness().preflight() is None
    assert ClaudeCodeHarness().preflight() is None
    dispatch.overlay_model_config(env, {"mode": "groq", "api_key": "groq-key"})
    assert env["CLAUDE_CODE_USE_BEDROCK"] == env["AWS_BEARER_TOKEN_BEDROCK"] == ""


def test_regional_bedrock_catalog_uses_control_plane_and_inference_profiles():
    calls = []

    def get(url, headers):
        calls.append(url)
        assert url.startswith("https://bedrock.us-east-1.amazonaws.com/")
        assert headers == {"Authorization": "Bearer own-key"}
        if "inference-profiles" in url:
            return 200, json.dumps({"inferenceProfileSummaries": [
                {"inferenceProfileId": "us.anthropic.claude-sonnet-4-6", "status": "ACTIVE"},
                {"inferenceProfileId": "us.amazon.nova", "status": "ACTIVE"},
            ]})
        return 200, json.dumps({"modelSummaries": [
            {"modelId": "anthropic.claude-haiku-4-5", "inferenceTypesSupported": ["ON_DEMAND"]},
            {"modelId": "anthropic.claude-sonnet-4-6", "inferenceTypesSupported": ["PROVISIONED"]},
        ]})

    result = model_catalog.list_models("bedrock", "own-key", region="us-east-1", get=get)
    assert len(calls) == 2
    assert [x["id"] for x in result["models"]] == ["us.anthropic.claude-sonnet-4-6", "anthropic.claude-haiku-4-5"]


def test_bedrock_catalog_reads_later_pages_and_ranks_regional_suggestion():
    calls = []
    def get(url, headers):
        calls.append(url)
        if "foundation-models" in url:
            return 200, '{"modelSummaries":[]}'
        if "nextToken=" not in url:
            return 200, json.dumps({"inferenceProfileSummaries": [
                {"inferenceProfileId": "us.anthropic.claude-sonnet-5"}], "nextToken": "page/two+token"})
        assert "nextToken=page%2Ftwo%2Btoken" in url
        return 200, json.dumps({"inferenceProfileSummaries": [
            {"inferenceProfileId": "us.anthropic.claude-sonnet-4-6"}]})
    result = model_catalog.list_models("bedrock", "dummy", region="us-east-1", get=get)
    assert len(calls) == 3
    assert result["models"][0]["id"] == "us.anthropic.claude-sonnet-4-6"


@pytest.mark.parametrize("region", ["", "us-east-1.evil.test", "https://example.test", "../x"])
def test_bedrock_discovery_rejects_invalid_regions_without_sending_credentials(region):
    def forbidden(*args):
        raise AssertionError("must not call provider")

    with pytest.raises(model_catalog.CatalogError):
        model_catalog.list_models("bedrock", "key", region=region, get=forbidden)
