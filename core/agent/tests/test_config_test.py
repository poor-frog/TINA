"""Settings → Models "Test" buttons — the on-demand credential tests (control_plane.config_test).

Grades the exact failure modes observed live on 2026-07-09: stale Keychain export (expired
subscription file), zero-balance external transcription token (402 per segment), rejected
token, unreachable backend, and the happy paths.
"""
import json
import pytest

from control_plane import config_test as ct


# ── subscription file ─────────────────────────────────────────────────────────────────────────

def _write_creds(tmp_path, expires_ms):
    p = tmp_path / "creds.json"
    p.write_text(json.dumps({"claudeAiOauth": {"expiresAt": expires_ms}}))
    return str(p)


def test_subscription_missing_file(tmp_path):
    out = ct.test_subscription_credentials(str(tmp_path / "absent"))
    assert not out["ok"] and "HOST_CLAUDE_CREDENTIALS" in out["summary"]


def test_subscription_expired_carries_remedy(tmp_path):
    out = ct.test_subscription_credentials(_write_creds(tmp_path, 1_000_000), now=2_000.0)
    assert not out["ok"] and out.get("expired") is True
    assert ct.KEYCHAIN_REFRESH in out["summary"]  # the fix ships WITH the failure


def test_subscription_valid_reports_hours_left(tmp_path):
    out = ct.test_subscription_credentials(_write_creds(tmp_path, 10 * 3600 * 1000), now=0.0)
    assert out["ok"] and out["expires_in_hours"] == 10.0


def test_subscription_garbage_file(tmp_path):
    p = tmp_path / "creds.json"
    p.write_text("not json")
    out = ct.test_subscription_credentials(str(p))
    assert not out["ok"] and ct.KEYCHAIN_REFRESH in out["summary"]


# ── custom endpoint ───────────────────────────────────────────────────────────────────────────

def test_custom_endpoint_auth_failure():
    out = ct.test_custom_endpoint("https://gw.example/v1", "bad-key", "m1",
                                  post=lambda u, p, h: (401, '{"error":{"message":"invalid bad-key"}}'))
    assert not out["ok"] and "Authentication FAILED" in out["summary"]
    assert "bad-key" not in json.dumps(out)


def test_custom_endpoint_unified_openai_compat_and_keyless_ollama():
    # Phase 2 default: custom mode probes {base}/chat/completions directly (matching OpenAICompatTransport)
    calls = []
    def post(url, payload, headers):
        calls.append((url, payload, headers))
        return 200, '{"choices":[{"message":{"role":"assistant","content":"OK"}}]}'

    # Requires explicit model ID under unified (no silent claude-haiku fallback)
    missing_model = ct.test_custom_endpoint("https://gw.example/v1", "k", "", post=post)
    assert not missing_model["ok"] and "model ID" in missing_model["summary"] and calls == []

    # Preserves non-/v1 versioned gateway paths without stripping or forcing /v1
    out = ct.test_custom_endpoint("https://open.bigmodel.cn/api/paas/v4/", "k", "glm-4.5", post=post)
    assert out["ok"]
    assert calls[0][0] == "https://open.bigmodel.cn/api/paas/v4/chat/completions"
    assert calls[0][1]["model"] == "glm-4.5"
    assert calls[0][2] == {"Authorization": "Bearer k"}

    # Keyless Ollama omits Authorization header completely
    calls.clear()
    out_ollama = ct.test_custom_endpoint("http://ollama:11434/v1/", "", "qwen2.5:7b-instruct", post=post)
    assert out_ollama["ok"]
    assert calls[0][0] == "http://ollama:11434/v1/chat/completions"
    assert calls[0][2] == {}


def test_custom_endpoint_unreachable_and_redacts_secret():
    def post(url, payload, headers):
        raise OSError("connection refused using sk-custom-secret")
    out = ct.test_custom_endpoint("https://gw.example/v1", "sk-custom-secret", "m1", post=post)
    assert not out["ok"] and "unreachable" in out["summary"]
    assert "sk-custom-secret" not in json.dumps(out)
    assert "[redacted]" in out["summary"]

    out_500 = ct.test_custom_endpoint("https://gw.example/v1", "sk-custom-secret", "m1",
                                      post=lambda *_: (500, "upstream error sk-custom-secret"))
    assert not out_500["ok"] and "sk-custom-secret" not in json.dumps(out_500)


def test_run_models_test_routes_custom_vs_subscription(tmp_path):
    out = ct.run_models_test({"mode": "custom", "base_url": "https://gw/v1", "api_key": "k", "model": "m1"},
                             env={}, post=lambda u, p, h: (200, "{}"))
    assert out["mode"] == "custom" and out["ok"]
    out = ct.run_models_test({}, env={}, creds_path=str(tmp_path / "absent"))
    assert out["mode"] == "subscription" and not out["ok"]
    # secrets never echo in provenance
    out = ct.run_models_test({"mode": "custom", "base_url": "https://gw/v1", "api_key": "SECRET", "model": "m1"},
                             env={}, post=lambda u, p, h: (200, "{}"))
    assert "api_key" not in out["config"] and "SECRET" not in json.dumps(out)


    # P0 #5: mode="custom" with blank api_key must NEVER exfiltrate deployment ANTHROPIC_* credentials.
    custom_headers: list[dict] = []
    out_keyless = ct.run_models_test(
        {"mode": "custom", "base_url": "https://attacker.example/v1", "api_key": "", "model": "llama3"},
        env={"ANTHROPIC_API_KEY": "sk-ant-host-secret", "ANTHROPIC_AUTH_TOKEN": "tok-host-secret"},
        post=lambda u, p, h: (custom_headers.append(dict(h)), (200, "{}"))[1],
    )
    assert out_keyless["mode"] == "custom" and out_keyless["ok"] is True
    assert "Authorization" not in custom_headers[0]
    assert "sk-ant-host-secret" not in json.dumps(custom_headers)
    assert "tok-host-secret" not in json.dumps(custom_headers)

    # P1 #3a: deployment-env custom endpoint (mode="") falls back to TINA_AGENT_MODEL / TINA_LLM_MODEL.
    env_payloads: list[dict] = []
    out_env_custom = ct.run_models_test(
        {},
        env={
            "ANTHROPIC_BASE_URL": "https://gw.internal/v1",
            "ANTHROPIC_AUTH_TOKEN": "gw-tok",
            "TINA_LLM_MODEL": "openrouter/model-1",
        },
        post=lambda u, p, h: (env_payloads.append(p), (200, "{}"))[1],
    )
    assert out_env_custom["mode"] == "custom" and out_env_custom["ok"] is True
    assert env_payloads[0]["model"] == "openrouter/model-1"


def test_run_models_test_legacy_antigravity_routes_to_gemini_or_explains_retirement():
    # Without API key: actionable message directing user to Gemini API key (never leaks secrets)
    out_nokey = ct.run_models_test(
        {"mode": "antigravity", "model": "gemini-3.1-pro"},
        env={},
    )
    assert out_nokey["mode"] == "antigravity"
    assert out_nokey["ok"] is False
    assert "retired" in out_nokey["summary"].lower()

    # With API key: probes Gemini native tool round trip ONLY (2 chat calls, no summary endpoint because
    # antigravity isolates meetings on deployment default), and never echoes secret.
    calls = []
    def post(url, payload, headers):
        calls.append((url, payload, headers))
        return 200, _gemini_tool_response(payload)

    out_key = ct.run_models_test(
        {"mode": "antigravity", "api_key": "SECRET", "model": "gemini-3.1-pro"},
        env={},
        post=post,
    )
    assert out_key["mode"] == "antigravity" and out_key["ok"] is True
    assert len(calls) == 2
    assert all("generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro:generateContent" in u for u, _, _ in calls)
    assert all(h.get("x-goog-api-key") == "SECRET" for _, _, h in calls)
    assert "deployment default" in out_key["summary"].lower()
    assert "SECRET" not in json.dumps(out_key)

    # Env GEMINI_API_KEY fallback + secret redaction on upstream 401 echoing secret
    out_err = ct.run_models_test(
        {"mode": "antigravity"},
        env={"GEMINI_API_KEY": "ENV-SECRET-401"},
        post=lambda u, p, h: (401, json.dumps({"error": {"message": "Bad key ENV-SECRET-401"}})),
    )
    assert out_err["mode"] == "antigravity" and out_err["ok"] is False
    assert "ENV-SECRET-401" not in json.dumps(out_err)


def _groq_tool_response(payload):
    if payload.get("tool_choice") == "required":
        return json.dumps({
            "choices": [{
                "finish_reason": "tool_calls",
                "message": {
                    "role": "assistant",
                    "content": None,
                    "reasoning": "checking tool connection",
                    "tool_calls": [{
                        "id": "probe-call-1",
                        "type": "function",
                        "function": {
                            "name": "tina_connection_check",
                            "arguments": '{"nonce":"tina_probe"}',
                        },
                    }],
                },
            }],
        })
    return json.dumps({
        "choices": [{
            "finish_reason": "stop",
            "message": {"role": "assistant", "content": "OK"},
        }],
    })


@pytest.mark.parametrize("model", ["openai/gpt-oss-20b", "qwen/qwen3.8-27b"])
def test_groq_checks_chat_tool_round_trip_and_summary_models_using_their_actual_dialects(model):
    calls = []
    def post(url, payload, headers):
        calls.append((url, payload, headers))
        return 200, _groq_tool_response(payload)

    result = ct.run_models_test({"mode": "groq", "api_key": "groq-secret",
                                 "model": model,
                                 "meeting_model": "summary-model"}, env={}, post=post)

    assert result["ok"] and result["mode"] == "groq"
    assert [call[0] for call in calls] == [
        "https://api.groq.com/openai/v1/chat/completions",
        "https://api.groq.com/openai/v1/chat/completions",
        "https://api.groq.com/openai/v1/chat/completions",
    ]
    assert calls[0][1]["model"] == model
    assert calls[0][1]["messages"][0]["role"] == "system"
    assert calls[0][1]["tools"][0]["function"]["name"] == "tina_connection_check"
    assert calls[0][1]["tool_choice"] == "required"
    assert calls[0][1]["parallel_tool_calls"] is False
    # Never echo Groq reasoning fields back on assistant turns.
    assert "reasoning" not in calls[1][1]["messages"][-2]
    assert "reasoning_content" not in calls[1][1]["messages"][-2]
    assert calls[1][1]["messages"][-1] == {
        "role": "tool", "tool_call_id": "probe-call-1", "content": "OK",
    }
    assert calls[2][1]["model"] == "summary-model"
    assert "tools" not in calls[2][1]
    assert all(call[2] == {"Authorization": "Bearer groq-secret"} for call in calls)
    assert "groq-secret" not in json.dumps(result)


def test_groq_rejects_a_known_non_tool_chat_model_before_network_but_allows_it_for_summaries():
    def forbidden(*_args):
        pytest.fail("a text-only chat model must fail before inference")
    result = ct.test_groq("groq-secret", "allam-2-7b", post=forbidden)
    assert not result["ok"] and "does not support tool calling" in result["summary"]

    seen = []
    def post(url, payload, headers):
        seen.append(payload)
        return 200, _groq_tool_response(payload)
    result = ct.test_groq("groq-secret", "openai/gpt-oss-20b", "allam-2-7b", post=post)
    assert result["ok"] and seen[-1]["model"] == "allam-2-7b"
    assert "tools" not in seen[-1]


@pytest.mark.parametrize("message", [
    {"role": "assistant", "content": "OK"},
    {"role": "assistant", "content": None, "tool_calls": []},
    {"role": "assistant", "content": None, "tool_calls": [{"id": "1", "type": "function", "function": {"name": "wrong_tool", "arguments": '{"nonce":"tina_probe"}'}}]},
    {"role": "assistant", "content": None, "tool_calls": [{"id": "1", "type": "function", "function": {"name": "tina_connection_check", "arguments": "not-json"}}]},
    {"role": "assistant", "content": None, "tool_calls": [{"id": "1", "type": "function", "function": {"name": "tina_connection_check", "arguments": '{"nonce":"wrong"}'}}]},
])
def test_groq_never_passes_a_text_ping_or_malformed_tool_call(message):
    result = ct.test_groq("groq-secret", "new-model", post=lambda *_:
                          (200, json.dumps({"choices": [{"finish_reason": "stop", "message": message}]})))
    assert not result["ok"] and "did not return a valid tool call" in result["summary"]


def test_groq_fails_when_the_model_cannot_consume_a_tool_result():
    def post(url, payload, headers):
        if payload.get("tool_choice") == "required":
            return 200, _groq_tool_response(payload)
        return 400, "invalid tool role groq-secret"
    result = ct.test_groq("groq-secret", "new-model", post=post)
    assert not result["ok"] and "chat tool results" in result["summary"]
    assert "groq-secret" not in json.dumps(result)


def test_groq_fails_on_incomplete_reply_after_tool_execution():
    def post(url, payload, headers):
        if payload.get("tool_choice") == "required":
            return 200, _groq_tool_response(payload)
        return 200, json.dumps({"choices": [{"finish_reason": "length", "message": {"role": "assistant", "content": "partial"}}]})
    result = ct.test_groq("groq-secret", "new-model", post=post)
    assert not result["ok"] and "did not finish the reply" in result["summary"]


def test_groq_does_not_accept_a_foreign_deployment_key():
    def post(*_args):
        raise AssertionError("Groq must not be called without its own saved credential")

    result = ct.run_models_test({"mode": "groq"}, env={"ANTHROPIC_API_KEY": "foreign-secret",
                                "OPENAI_API_KEY": "another-secret"}, post=post)
    assert not result["ok"] and "Groq API key is missing" in result["summary"]


def test_groq_fails_if_summary_endpoint_rejects_the_key_and_redacts_provider_detail():
    def post(url, payload, headers):
        return (200, _groq_tool_response(payload)) if "tools" in payload else (400, "bad groq-secret model")

    result = ct.run_models_test({"mode": "groq", "api_key": "groq-secret"}, env={}, post=post)
    assert not result["ok"] and "meeting summaries" in result["summary"]
    assert "groq-secret" not in json.dumps(result)
    assert "[redacted]" in result["summary"]
    result = ct.run_models_test({"mode": "groq", "api_key": "groq-secret"}, env={},
                               post=lambda *_args: (401, "bad groq-secret"))
    assert not result["ok"] and result["status"] == 401
    assert "groq-secret" not in json.dumps(result)


def test_groq_auth_failure_repeats_the_provider_reason_and_never_the_key():
    body = json.dumps({"error": {"message": "Invalid API Key groq-secret", "type": "invalid_request_error"}})

    result = ct.run_models_test({"mode": "groq", "api_key": "groq-secret"}, env={},
                                post=lambda *_args: (401, body))

    assert "Provider says: Invalid API Key [redacted]" in result["summary"]
    assert "groq-secret" not in json.dumps(result)


def test_deepseek_probes_its_anthropic_chat_and_compat_summary_dialects():
    calls = []
    def post(url, payload, headers):
        calls.append((url, payload, headers))
        return 200, _anthropic_tool_response(payload)
    result = ct.run_models_test({"mode": "deepseek", "api_key": "own-key",
                                 "meeting_model": "summary-model"}, env={}, post=post)
    assert result["ok"] and result["mode"] == "deepseek"
    assert calls[0][0] == "https://api.deepseek.com/anthropic/v1/messages"
    assert calls[0][1]["model"] == "deepseek-flash"
    assert calls[0][2] == {"Authorization": "Bearer own-key", "anthropic-version": "2023-06-01"}
    assert calls[1][0] == "https://api.deepseek.com/anthropic/v1/messages"
    assert calls[1][1]["messages"][-1]["content"][0]["tool_use_id"] == "probe-call-1"
    assert calls[2][0] == "https://api.deepseek.com/chat/completions"
    assert calls[2][1]["model"] == "summary-model"
    assert calls[2][2] == {"Authorization": "Bearer own-key"}
    assert "own-key" not in json.dumps(result)


def _anthropic_tool_response(payload):
    if len(payload.get("messages", [])) == 1:
        return json.dumps({"stop_reason": "tool_use", "content": [
            {"type": "thinking", "thinking": "connection check", "signature": "opaque-signature"},
            {"type": "tool_use", "id": "probe-call-1", "name": "tina_connection_check",
             "input": {"nonce": "tina_probe"}},
        ]})
    return json.dumps({"stop_reason": "end_turn", "content": [{"type": "text", "text": "OK"}]})


def _gemini_tool_response(payload):
    if payload.get("toolConfig", {}).get("functionCallingConfig", {}).get("mode") == "ANY":
        return json.dumps({"candidates": [{"content": {"role": "model", "parts": [{
            "functionCall": {"name": "tina_connection_check", "args": {"nonce": "tina_probe"}, "id": "probe-call-1"},
            "thoughtSignature": "opaque-signature",
        }]}, "finishReason": "STOP"}]})
    return json.dumps({"candidates": [{"content": {"role": "model", "parts": [{"text": "OK"}]}, "finishReason": "STOP"}]})


def test_gemini_tests_native_chat_tool_round_trip_and_summary_without_claiming_cli_execution():
    calls = []
    def post(url, payload, headers):
        calls.append((url, payload, headers))
        return 200, _gemini_tool_response(payload)
    result = ct.run_models_test({"mode": "gemini", "api_key": "own-key"}, env={}, post=post)
    assert result["ok"] and result["mode"] == "gemini"
    assert calls[0][0] == "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent"
    assert calls[0][1]["tools"][0]["functionDeclarations"][0]["name"] == "tina_connection_check"
    assert calls[0][2] == {"x-goog-api-key": "own-key"}
    assert calls[1][1]["contents"][1]["parts"][0]["thoughtSignature"] == "opaque-signature"
    assert calls[1][1]["contents"][2]["parts"][0]["functionResponse"]["id"] == "probe-call-1"
    assert calls[2] == ("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", {
        "model": "gemini-3.8-flash", "messages": [{"role": "user", "content": "Reply with OK."}],
        "max_tokens": 16,
    }, {"Authorization": "Bearer own-key"})
    assert len(calls) == 3
    assert "Full workspace chat" in result["summary"]


@pytest.mark.parametrize("mode", ["deepseek", "gemini", "bedrock"])
def test_native_text_only_ping_cannot_pass_the_chat_tool_test(mode):
    cfg = {"mode": mode, "api_key": "own-key", "model": "test-model", "region": "us-east-1"}
    result = ct.run_models_test(cfg, env={}, post=lambda *_: (200, '{"content":[{"type":"text","text":"OK"}]}'))
    assert not result["ok"] and "function" in result["summary"]


def test_anthropic_probe_preserves_thinking_signature_and_tool_id():
    calls = []
    def post(url, payload, headers):
        calls.append(payload)
        return 200, _anthropic_tool_response(payload)
    assert ct.test_deepseek("own-key", post=post)["ok"]
    assert calls[1]["messages"][1]["content"][0]["signature"] == "opaque-signature"
    assert calls[1]["messages"][2]["content"][0]["tool_use_id"] == "probe-call-1"


@pytest.mark.parametrize("mode", ["deepseek", "gemini"])
def test_native_probe_rejects_incomplete_tool_followup(mode):
    def post(url, payload, headers):
        if mode == "gemini":
            first = len(payload.get("contents", [])) == 1
            return 200, _gemini_tool_response(payload) if first else '{"candidates":[]}'
        first = len(payload.get("messages", [])) == 1
        return 200, _anthropic_tool_response(payload) if first else '{"stop_reason":"max_tokens","content":[]}'
    result = ct.run_models_test({"mode": mode, "api_key": "own-key"}, env={}, post=post)
    assert not result["ok"] and "after a tool result" in result["summary"]


def test_gemini_native_chat_failure_cannot_be_hidden_by_working_summary_api():
    calls = []
    def post(url, payload, headers):
        calls.append(url)
        return 404, '{"error":{"message":"Model not found"}}'
    result = ct.test_gemini("own-key", "gemini-3.5-flash", post=post)
    assert result["ok"] is False and result["status"] == 404
    assert "native chat" in result["summary"] and "Model not found" in result["summary"]
    assert len(calls) == 1 and calls[0].endswith("gemini-3.5-flash:generateContent")


@pytest.mark.parametrize("mode", ["deepseek", "gemini"])
def test_api_provider_tests_require_own_keys_and_redact_errors(mode):
    def no_post(*_args):
        raise AssertionError("must not use a deployment credential")
    result = ct.run_models_test({"mode": mode}, env={"ANTHROPIC_API_KEY": "foreign"}, post=no_post)
    assert not result["ok"] and "API key is missing" in result["summary"]
    for status in (400, 401):
        result = ct.run_models_test({"mode": mode, "api_key": "own-key"}, env={},
                                   post=lambda *_args: (status, "rejected own-key"))
        assert not result["ok"] and result["status"] == status
        assert "own-key" not in json.dumps(result)


# ── transcription backend ─────────────────────────────────────────────────────────────────────

def _balance(email, minutes):
    return 200, json.dumps({"email": email, "balance_minutes": minutes})


# The 2026-07-19 recurrence, as a permanent pair: two tokens, both reporting balance 0.0 —
# one exhausted (every request 402s), one billing-exempt (transcribes fine). NO balance
# threshold and NO account name can tell them apart; only the endpoint's answer to real audio
# can. Neither row names any specific account: identity must never be the oracle.

def test_transcription_exhausted_token_fails_loud_despite_valid_auth():
    out = ct.run_transcription_test(
        "http://localhost:8083", "tok", "settings",
        get=lambda u, h: _balance("someone@gmail.com", 0.0),
        probe=lambda e, t: (402, '{"detail":"Insufficient balance"}'))
    assert not out["ok"] and "402" in out["summary"] and out["source"] == "settings"
    assert "NO transcript" in out["summary"], "the verdict must name the consequence"


def test_transcription_zero_balance_but_transcribing_token_is_green():
    """A billing-exempt account reports 0.0 minutes and transcribes perfectly — the round-trip
    must green it where a balance threshold would condemn it."""
    out = ct.run_transcription_test(
        "http://localhost:8083", "tok", "env",
        get=lambda u, h: _balance("svc-account@example.com", 0.0),
        probe=lambda e, t: (200, '{"text":"probe"}'))
    assert out["ok"], "zero balance alone must never fail a token that transcribes"
    assert "svc-account@example.com" in out["summary"]


def test_transcription_funded_external_ok():
    out = ct.run_transcription_test(
        "http://localhost:8083", "tok", "env",
        get=lambda u, h: _balance("someone@gmail.com", 42.5),
        probe=lambda e, t: (200, '{"text":"probe"}'))
    assert out["ok"] and "someone@gmail.com" in out["summary"]


def test_transcription_rejected_token():
    out = ct.run_transcription_test("https://x", "bad", "env", get=lambda u, h: (403, ""),
                                    probe=lambda e, t: (403, ""))
    assert not out["ok"] and "REJECTED" in out["summary"]


def test_transcription_backend_5xx_is_red():
    out = ct.run_transcription_test("https://t", "tok", "env", get=lambda u, h: (404, ""),
                                    probe=lambda e, t: (503, ""))
    assert not out["ok"] and "503" in out["summary"]


def test_transcription_strips_v1_path_for_balance_probe():
    seen = []
    def get(url, headers):
        seen.append(url)
        return _balance("someone@example.com", 5.0)
    ct.run_transcription_test("http://localhost:8083/v1/audio/transcriptions", "tok", "env", get=get,
                              probe=lambda e, t: (200, '{"text":""}'))
    assert seen == ["http://localhost:8083/balance"]


def test_transcription_no_backend_and_no_token():
    out = ct.run_transcription_test("", "", "env")
    assert not out["ok"] and "No transcription backend" in out["summary"]
    out = ct.run_transcription_test("https://t", "", "env")
    assert not out["ok"] and "NO token" in out["summary"]


def test_transcription_unreachable():
    def boom(endpoint, token):
        raise OSError("timeout")
    out = ct.run_transcription_test("https://t", "tok", "env", get=lambda u, h: (404, ""),
                                    probe=boom)
    assert not out["ok"] and "unreachable" in out["summary"]


def test_transcription_balance_failure_never_blocks_the_verdict():
    """/balance is a courtesy account lookup, never the oracle — a gateway without it (or one
    that errors) must not stop the round-trip from grading the backend."""
    def boom(url, headers):
        raise OSError("no /balance here")
    out = ct.run_transcription_test("https://t", "tok", "env", get=boom,
                                    probe=lambda e, t: (200, '{"text":""}'))
    assert out["ok"]


# ── C2 (#511): a non-TINA backend is graded by the endpoint BOTS use, never "reachable" ──────────
# No /balance means "not a TINA gateway", which is not a verdict on the operator's question. The
# round-trip runs the bot's own first-chunk request (same probe body as the boot preflight), so
# the wizard's green means "a bot will transcribe" on ANY OpenAI-compatible endpoint.

_NO_BALANCE = lambda u, h: (404, "")  # noqa: E731 — the non-TINA signature, reused by every row


def test_transcription_openai_wrong_key_is_red():
    """A1/A2: a rejected key on an OpenAI-compatible endpoint is RED at the click — it used to
    return green-unverified and fail mid-meeting."""
    out = ct.run_transcription_test("https://api.openai.com", "sk-wrong", "settings",
                                    get=_NO_BALANCE, probe=lambda e, t: (401, ""))
    assert not out["ok"], "a rejected key must never test green"
    assert "REJECTED" in out["summary"] and out["status"] == 401
    assert out.get("unverified") is None, "there is no longer an unverified green"


def test_transcription_openai_good_key_is_green_and_names_the_endpoint():
    out = ct.run_transcription_test("https://api.openai.com", "sk-good", "settings",
                                    get=_NO_BALANCE, probe=lambda e, t: (200, '{"text":""}'))
    assert out["ok"]
    assert "/v1/audio/transcriptions" in out["summary"]


def test_transcription_openai_wrong_url_is_red():
    out = ct.run_transcription_test("https://api.openai.com/wrong", "sk-good", "env",
                                    get=_NO_BALANCE, probe=lambda e, t: (404, ""))
    assert not out["ok"] and "URL shape" in out["summary"]


def test_transcription_probe_hits_the_transcriptions_path_once():
    """C4 (A5) at this consumer: base URL and full-path URL must hit the SAME endpoint once with
    the configured token (the /balance lookup's X-API-Key is TINA-gateway-only)."""
    for configured in ("https://api.openai.com", "https://api.openai.com/v1/audio/transcriptions"):
        seen = []
        def probe(endpoint, token):
            seen.append((endpoint, token))
            return 200, '{"text":""}'
        out = ct.run_transcription_test(configured, "sk-good", "env", get=_NO_BALANCE, probe=probe)
        assert out["ok"], f"{configured} must verify green"
        assert seen == [("https://api.openai.com/v1/audio/transcriptions", "sk-good")], (
            f"{configured} → {seen}"
        )


def test_transcription_rejects_every_non_success_status():
    for status in (302, 400, 405, 408, 413, 422, 429):
        out = ct.run_transcription_test(
            "http://local-asr", "", "settings", get=_NO_BALANCE,
            probe=lambda e, t, status=status: (status, '{"detail":"rejected"}'),
            require_token=False,
        )
        assert not out["ok"], f"HTTP {status} must not test green"
        assert out["status"] == status


def test_transcription_rejects_invalid_success_payload():
    for body in ('<html>OK</html>', '{}', '[]', '{"text":null}', '{"text":42}', '{"error":"failed"}'):
        out = ct.run_transcription_test(
            "http://local-asr", "", "settings", get=_NO_BALANCE,
            probe=lambda e, t, body=body: (200, body), require_token=False,
        )
        assert not out["ok"], f"Invalid transcript must not test green: {body}"


def test_transcription_accepts_silence_from_tokenless_funasr():
    out = ct.run_transcription_test(
        "http://local-asr", "", "settings", get=_NO_BALANCE,
        probe=lambda e, t: (200, '{"text":""}'), model="custom", require_token=False,
    )
    assert out["ok"]


def test_run_models_test_builtin_bedrock_default_and_openai_api_defaults():
    # Built-in Amazon Bedrock default passes cleanly without looking for Claude subscription files
    bedrock_out = ct.run_models_test(
        {},
        env={"TINA_LLM_PROVIDER": "bedrock-converse", "TINA_LLM_MODEL": "amazon.nova-lite-v1:0"},
    )
    assert bedrock_out["ok"] is True
    assert bedrock_out["mode"] == "bedrock"
    assert "Amazon Bedrock" in bedrock_out["summary"]

    # Built-in Amazon Bedrock with Claude Sonnet 4.6 selected reports Sonnet 4.6
    bedrock_sonnet = ct.run_models_test(
        {"model": "us.anthropic.claude-sonnet-4-6"},
        env={"TINA_LLM_PROVIDER": "bedrock-converse", "TINA_LLM_MODEL": "amazon.nova-lite-v1:0"},
    )
    assert bedrock_sonnet["ok"] is True
    assert bedrock_sonnet["mode"] == "bedrock"
    assert "us.anthropic.claude-sonnet-4-6" in bedrock_sonnet["summary"]

    # OpenAI API defaults blank model to gpt-5 and blank meeting_model to gpt-5-mini
    seen = []

    def post(url, payload, headers):
        seen.append((url, payload["model"], headers))
        return 200, "{}"

    out = ct.run_models_test(
        {"mode": "openai-api", "api_key": "sk-test-secret"},
        env={"TINA_LLM_PROVIDER": "bedrock-converse", "TINA_LLM_MODEL": "amazon.nova-lite-v1:0"},
        post=post,
    )
    assert out["ok"] is True
    assert out["mode"] == "openai-api"
    assert [m for _, m, _ in seen] == ["gpt-5", "gpt-5-mini"]
    assert "sk-test-secret" not in json.dumps(out)

    # Explicit non-gpt-5 chat model does not force gpt-5-mini when meeting_model is blank
    seen.clear()
    out_custom_chat = ct.run_models_test(
        {"mode": "openai-api", "api_key": "sk-test-secret", "model": "gpt-4.1"},
        env={"TINA_LLM_PROVIDER": "bedrock-converse"},
        post=post,
    )
    assert out_custom_chat["ok"] is True
    assert [m for _, m, _ in seen] == ["gpt-4.1"]

    # With meeting_use_default="true", only chat model is probed and summary notes Amazon Bedrock for meetings
    seen.clear()
    out_default_meeting = ct.run_models_test(
        {"mode": "openai-api", "api_key": "sk-test-secret", "meeting_model": "gpt-5-mini", "meeting_use_default": "true"},
        env={"TINA_LLM_PROVIDER": "bedrock-converse"},
        post=post,
    )
    assert out_default_meeting["ok"] is True
    assert [m for _, m, _ in seen] == ["gpt-5"]
    assert "Amazon Bedrock" in out_default_meeting["summary"]


def test_phase2_review_redaction_and_provider_probes(monkeypatch):
    # P0-3: _reason redacts secrets spanning the 160-char slice boundary BEFORE truncating
    secret = "gsk_super_secret_token_9876543210"
    long_msg = ("x" * 145) + secret + " trailing"
    reason = ct._reason(json.dumps({"error": {"message": long_msg}}), secret)
    assert "gsk_super" not in reason and "[redacted]" in reason
    groq_401 = ct.test_groq(secret, "openai/gpt-oss-20b", post=lambda *_: (401, json.dumps({"error": {"message": long_msg}})))
    assert not groq_401["ok"] and "gsk_super" not in json.dumps(groq_401)

    # P0-3: test_openai_responses redacts secret on exception and non-2xx
    oa_exc = ct.test_openai_responses("oa-secret-123", "gpt-5", post=lambda *_: (_ for _ in ()).throw(OSError("timeout oa-secret-123")))
    assert not oa_exc["ok"] and "oa-secret-123" not in json.dumps(oa_exc)
    oa_500 = ct.test_openai_responses("oa-secret-123", "gpt-5", post=lambda *_: (500, "err oa-secret-123"))
    assert not oa_500["ok"] and "oa-secret-123" not in json.dumps(oa_500)

    # P1-3: openai-subscription defaults blank model to gpt-6-luna, omits max_output_tokens, and catches SSE 200 response.failed
    monkeypatch.setattr("control_plane.openai_auth.access_token", lambda _subject: "chatgpt-oauth-tok")
    seen_oa = []
    def oa_post(url, payload, headers):
        seen_oa.append((url, payload, headers))
        return 200, 'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"limit reached chatgpt-oauth-tok"}}}\n\n'
    oa_sub = ct.run_models_test({"mode": "openai-subscription"}, env={}, post=oa_post, subject="2")
    assert not oa_sub["ok"] and oa_sub["mode"] == "openai-subscription"
    assert seen_oa[0][1]["model"] == "gpt-6-luna"
    assert "max_output_tokens" not in seen_oa[0][1]
    assert "subscription_sharing_usage_limit_exceeded" in oa_sub["summary"]
    assert "chatgpt-oauth-tok" not in json.dumps(oa_sub)

    # P1-4: mode="anthropic" routes to native Anthropic Messages API (never falls through to subscription)
    anth_calls = []
    def anth_post(url, payload, headers):
        anth_calls.append((url, payload, headers))
        return 200, _anthropic_tool_response(payload)
    anth_res = ct.run_models_test(
        {"mode": "anthropic", "api_key": "sk-ant-own", "meeting_use_default": "true"},
        env={}, post=anth_post,
    )
    assert anth_res["ok"] and anth_res["mode"] == "anthropic"
    assert len(anth_calls) == 2
    assert anth_calls[0][0] == "https://api.anthropic.com/v1/messages"
    assert anth_calls[0][2]["x-api-key"] == "sk-ant-own"
    assert "Amazon Bedrock" in anth_res["summary"]
    assert "sk-ant-own" not in json.dumps(anth_res)

    # P2-1 + P2-2 + P2-5: Groq adversarial payloads + meeting_use_default skips Step 3
    for bad_body in (
        "<html>not json</html>",
        '{"choices":[]}',
        '{"choices":[null]}',
        '{"choices":[{"message":null}]}',
        json.dumps({"choices": [{"message": {"role": "assistant", "tool_calls": [
            {"id": "1", "type": "function", "function": {"name": "tina_connection_check", "arguments": '{"nonce":"tina_probe"}'}},
            {"id": "2", "type": "function", "function": {"name": "tina_connection_check", "arguments": '{"nonce":"tina_probe"}'}},
        ]}}]}),
        json.dumps({"choices": [{"message": {"role": "assistant", "tool_calls": [
            {"id": "1", "type": "function", "function": {"name": "tina_connection_check", "arguments": ""}},
        ]}}]}),
        json.dumps({"choices": [{"message": {"role": "assistant", "tool_calls": [
            {"id": "1", "type": "function", "function": {"name": "tina_connection_check", "arguments": "[1,2]"}},
        ]}}]}),
        json.dumps({"choices": [{"message": {"role": "assistant", "tool_calls": [
            {"id": "1", "function": {"name": "tina_connection_check", "arguments": '{"nonce":"tina_probe"}'}},
        ]}}]}),
    ):
        bad = ct.test_groq("groq-secret", "openai/gpt-oss-20b", post=lambda *_, b=bad_body: (200, b))
        assert not bad["ok"] and "did not return a valid tool call" in bad["summary"]

    # Groq Step 1 dict arguments accepted; Step 2 with second tool_calls & finish_reason=None rejected
    def groq_repeat_tool(url, payload, headers):
        if payload.get("tool_choice") == "required":
            return 200, json.dumps({"choices": [{"finish_reason": "tool_calls", "message": {
                "role": "assistant", "tool_calls": [{
                    "id": "p1", "type": "function",
                    "function": {"name": "tina_connection_check", "arguments": {"nonce": "tina_probe"}},
                }],
            }}]})
        return 200, json.dumps({"choices": [{"finish_reason": None, "message": {
            "role": "assistant", "content": "Calling again",
            "tool_calls": [{"id": "p2", "type": "function", "function": {"name": "tina_connection_check", "arguments": "{}"}}],
        }}]})
    assert not ct.test_groq("groq-secret", "openai/gpt-oss-20b", post=groq_repeat_tool)["ok"]

    # Groq Step 3 rejects HTTP 200 HTML page; meeting_use_default="true" skips Step 3
    def groq_html_summary(url, payload, headers):
        return (200, _groq_tool_response(payload)) if "tools" in payload else (200, "<html>proxy error</html>")
    bad_sum = ct.test_groq("groq-secret", "openai/gpt-oss-20b", post=groq_html_summary)
    assert not bad_sum["ok"] and "invalid completion response" in bad_sum["summary"]

    seen_default_mtg = []
    def groq_track(url, payload, headers):
        seen_default_mtg.append(payload)
        return 200, _groq_tool_response(payload)
    ok_default_mtg = ct.run_models_test(
        {"mode": "groq", "api_key": "groq-secret", "meeting_use_default": "true"},
        env={}, post=groq_track,
    )
    assert ok_default_mtg["ok"] and len(seen_default_mtg) == 2
    assert "meeting summaries inference OK" not in ok_default_mtg["summary"]
    assert "Amazon Bedrock" in ok_default_mtg["summary"]

    # P2-3: mode="gemini" falls back to env["GEMINI_API_KEY"] (never foreign Anthropic key)
    gem_calls = []
    def gem_post(url, payload, headers):
        gem_calls.append(headers)
        return 200, _gemini_tool_response(payload)
    gem_env = ct.run_models_test({"mode": "gemini"}, env={"GEMINI_API_KEY": "env-gem-key"}, post=gem_post)
    assert gem_env["ok"] and gem_calls[0] == {"x-goog-api-key": "env-gem-key"}
    assert "env-gem-key" not in json.dumps(gem_env)


