"""Model/runner effort pins must not survive unsupported combinations."""
import pytest

from control_plane.dispatch import overlay_model_config
from llm.model_capabilities import normalized_effort


@pytest.mark.parametrize("mode,model", [
    ("gemini", "gemini-3.5-flash"), ("gemini", "gemini-3.8-flash"),
    ("antigravity", "gemini-3.1-pro"), ("groq", "openai/gpt-oss-20b"),
    ("groq", "qwen/qwen3-32b"), ("bedrock", "us.anthropic.claude-sonnet-4-6"),
    ("deepseek", "deepseek-reasoner"), ("openai-api", "gpt-5"),
    ("openai-subscription", "gpt-5.2"), ("subscription", "sonnet"),
    ("custom", "my-model"), ("", "deployment-model"),
])
def test_all_providers_ignore_every_legacy_effort(mode, model):
    for level in ["minimal", "low", "medium", "high", "xhigh", "max", "unexpected"]:
        assert normalized_effort(mode, model, level) == ""


@pytest.mark.parametrize("mode,model,effort", [
    ("gemini", "gemini-3.5-flash", "xhigh"),
    ("gemini", "gemini-3.8-flash", "max"),
    ("deepseek", "deepseek-chat", "high"),
    ("groq", "llama-3.3-70b-versatile", "high"),
])
def test_stale_saved_effort_is_explicitly_cleared_at_dispatch(mode, model, effort):
    env = {"TINA_AGENT_EFFORT": effort}
    overlay_model_config(env, {"mode": mode, "model": model, "effort": effort, "api_key": "dummy"})
    assert env["TINA_AGENT_EFFORT"] == ""
