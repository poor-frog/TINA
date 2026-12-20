"""Tests for ECS and Docker runtime seams supporting TINA_RUNNER=unified."""
from __future__ import annotations

import pytest

from runtime_kernel.ecs_backend import (
    _NOVA_FIELDS,
    _WORKSPACE_ALLOWED_ENV_FIELDS,
    _validate_workspace_runner,
)


def test_unified_dialect_allowed_in_ecs_workspace_and_nova_env() -> None:
    assert "TINA_UNIFIED_DIALECT" in _WORKSPACE_ALLOWED_ENV_FIELDS
    assert "TINA_UNIFIED_DIALECT" in _NOVA_FIELDS
    assert "TINA_LLM_PROVIDER" in _NOVA_FIELDS
    assert {"TINA_MEETING_BRIDGE_URL", "TINA_AGENT_IDENTITY_TOKEN"} <= _WORKSPACE_ALLOWED_ENV_FIELDS
    assert {"TINA_MEETING_BRIDGE_URL", "TINA_AGENT_IDENTITY_TOKEN"} <= _NOVA_FIELDS


def test_ecs_validate_unified_runner_dialects() -> None:
    # ChatGPT plan on unified passes even when allow_multi_provider=False
    _validate_workspace_runner(
        {
            "TINA_RUNNER": "unified",
            "TINA_UNIFIED_DIALECT": "openai-responses",
            "TINA_CODEX_AUTH_MODE": "chatgpt-plan",
            "ACCESS_TOKEN": "tok-1",
        },
        allow_multi_provider=False,
    )

    # All 5 dialects + keyless HTTPS custom pass when allow_multi_provider=True
    for env in (
        {"TINA_RUNNER": "unified", "TINA_UNIFIED_DIALECT": "openai-responses", "OPENAI_API_KEY": "sk-1"},
        {
            "TINA_RUNNER": "unified",
            "TINA_UNIFIED_DIALECT": "openai-compat",
            "TINA_LLM_BASE_URL": "https://api.groq.com/openai/v1",
            "TINA_LLM_API_KEY": "gsk-1",
        },
        {
            "TINA_RUNNER": "unified",
            "TINA_UNIFIED_DIALECT": "openai-compat",
            "TINA_LLM_BASE_URL": "https://custom-gateway.example/v1",
        },
        {"TINA_RUNNER": "unified", "TINA_UNIFIED_DIALECT": "gemini", "GEMINI_API_KEY": "gm-1"},
        {"TINA_RUNNER": "unified", "TINA_UNIFIED_DIALECT": "anthropic", "ANTHROPIC_API_KEY": "ant-1"},
        {"TINA_RUNNER": "unified", "TINA_UNIFIED_DIALECT": "bedrock", "CLAUDE_CODE_USE_BEDROCK": "1"},
    ):
        _validate_workspace_runner(env, allow_multi_provider=True)

    # Groq without API key is still rejected
    with pytest.raises(ValueError, match="Groq"):
        _validate_workspace_runner(
            {
                "TINA_RUNNER": "unified",
                "TINA_UNIFIED_DIALECT": "openai-compat",
                "TINA_LLM_BASE_URL": "https://api.groq.com/openai/v1",
            },
            allow_multi_provider=True,
        )

    # Non-HTTPS openai-compat endpoint rejected
    with pytest.raises(ValueError, match="HTTPS"):
        _validate_workspace_runner(
            {
                "TINA_RUNNER": "unified",
                "TINA_UNIFIED_DIALECT": "openai-compat",
                "TINA_LLM_BASE_URL": "http://insecure.local/v1",
                "TINA_LLM_API_KEY": "k-1",
            },
            allow_multi_provider=True,
        )

    # Unknown dialect rejected
    with pytest.raises(ValueError, match="Unsupported"):
        _validate_workspace_runner(
            {"TINA_RUNNER": "unified", "TINA_UNIFIED_DIALECT": "bogus"},
            allow_multi_provider=True,
        )


def test_ecs_start_routes_unified_nova_through_nova_workspace_and_preserves_dialect() -> None:
    from datetime import datetime, timedelta, timezone
    import json
    from unittest.mock import Mock

    from runtime_kernel.ecs_backend import ECSBackend
    from runtime_kernel.profiles import Runnable
    from runtime_kernel.s3_workspace import S3WorkspaceConfig, S3WorkspaceLauncher

    bot_def = "arn:aws:ecs:us-east-1:123456789012:task-definition/tina-bot:1"
    eph_def = "arn:aws:ecs:us-east-1:123456789012:task-definition/tina-ws-eph:1"
    nova_def = "arn:aws:ecs:us-east-1:123456789012:task-definition/tina-ws-nova:1"
    bot_img = "123456789012.dkr.ecr.us-east-1.amazonaws.com/bot@sha256:" + ("a" * 64)
    ws_img = "123456789012.dkr.ecr.us-east-1.amazonaws.com/worker@sha256:" + ("b" * 64)
    task_arn = "arn:aws:ecs:us-east-1:123456789012:task/tina/1234"

    ecs = Mock()

    def _describe(taskDefinition: str):
        if taskDefinition == bot_def:
            return {"taskDefinition": {
                "requiresCompatibilities": ["FARGATE"], "networkMode": "awsvpc",
                "cpu": "2048", "memory": "4096",
                "containerDefinitions": [{"name": "bot", "image": bot_img}],
            }}
        return {"taskDefinition": {
            "requiresCompatibilities": ["FARGATE"], "networkMode": "awsvpc",
            "cpu": "1024", "memory": "2048",
            "containerDefinitions": [
                {"name": "worker", "image": ws_img},
                {"name": "sync", "image": ws_img},
                {"name": "stream", "image": ws_img},
            ],
        }}

    ecs.describe_task_definition.side_effect = _describe
    ecs.run_task.return_value = {"tasks": [{"taskArn": task_arn, "lastStatus": "PROVISIONING"}]}
    sts = Mock()
    sts.assume_role.return_value = {"Credentials": {
        "AccessKeyId": "ASIA_TEST",
        "SecretAccessKey": "SECRET_TEST",
        "SessionToken": "SESSION_TEST",
        "Expiration": datetime.now(timezone.utc) + timedelta(minutes=15),
    }}
    s3 = Mock()
    uploaded: dict[str, bytes] = {}
    s3.put_object.side_effect = lambda **kw: uploaded.__setitem__(kw["Key"], kw["Body"])

    base_cfg = S3WorkspaceConfig(
        task_definition=eph_def,
        security_group="sg-0123456789abcdef0",
        broker_role_arn="arn:aws:iam::123456789012:role/BrokerRole",
        bucket="tina-ws-bucket",
        kms_key_arn="arn:aws:kms:us-east-1:123456789012:key/data-key",
    )
    nova_cfg = S3WorkspaceConfig(
        task_definition=nova_def,
        security_group="sg-0123456789abcdef0",
        broker_role_arn="arn:aws:iam::123456789012:role/BrokerRole",
        bucket="tina-ws-bucket",
        kms_key_arn="arn:aws:kms:us-east-1:123456789012:key/data-key",
    )
    backend = ECSBackend(
        ecs=ecs, s3=s3, cluster="tina", task_definition=bot_def,
        subnets=["subnet-1"], security_groups=["sg-1"], bucket="inv-bucket",
        s3_workspace=S3WorkspaceLauncher(ecs=ecs, sts=sts, config=base_cfg),
        nova_workspace=S3WorkspaceLauncher(ecs=ecs, sts=sts, config=nova_cfg),
        nova_owners=frozenset({"42"}),
    )

    uid = "agent-42-chat-main"
    env = {
        "TINA_WORKSPACE_ATTEMPT": "c" * 32,
        "TINA_WORKSPACE_STORAGE": "s3",
        "TINA_OWNER": "42",
        "TINA_UNIT_ID": uid,
        "TINA_CHAT_SESSION": "main",
        "TINA_UNIT_TRIGGER": "message",
        "TINA_UNIT_IN_TOPIC": f"unit:{uid}:in",
        "TINA_UNIT_OUT_TOPIC": f"unit:{uid}:out",
        "TINA_WORKSPACE_PATH": "/workspaces/_system/42",
        "TINA_MOUNTS": json.dumps([{"path": "/workspaces/_system/42", "write": True}]),
        "TINA_RUNNER": "unified",
        "TINA_UNIFIED_DIALECT": "bedrock",
        "TINA_LLM_PROVIDER": "bedrock-converse",
        "TINA_AGENT_MODEL": "amazon.nova-lite-v1:0",
        "TINA_MEETING_BRIDGE_URL": "http://agent-api.tina-staging.local:8100",
        "TINA_AGENT_IDENTITY_TOKEN": "scoped-jwt-nova",
        "OPENAI_API_KEY": "should-be-stripped-by-nova-fields",
    }
    backend.start(uid, Runnable(image=ws_img, command=["python", "-m", "worker"]), env)
    assert ecs.run_task.call_args.kwargs["taskDefinition"] == nova_def
    worker_dotenv = next(v.decode() for k, v in uploaded.items() if "/workspace/42/" in k)
    assert "TINA_RUNNER=unified\n" in worker_dotenv
    assert "TINA_UNIFIED_DIALECT=bedrock\n" in worker_dotenv
    assert "TINA_LLM_PROVIDER=bedrock-converse\n" in worker_dotenv
    assert "TINA_MEETING_BRIDGE_URL=http://agent-api.tina-staging.local:8100\n" in worker_dotenv
    assert "TINA_AGENT_IDENTITY_TOKEN=scoped-jwt-nova\n" in worker_dotenv
    assert "OPENAI_API_KEY" not in worker_dotenv

    # Unauthorized owner still blocked by nova_owners isolation
    with pytest.raises(ValueError, match="Nova is not authorized"):
        backend.start(uid, Runnable(image=ws_img, command=["python", "-m", "worker"]), {**env, "TINA_OWNER": "99"})

    # P0-2: BYO Bedrock amazon.nova-lite-v1:0 (with AWS_BEARER_TOKEN_BEDROCK) must NEVER be
    # hijacked into platform native_nova — routes to ephemeral workspace and keeps user's bearer key & region.
    uploaded.clear()
    byo_uid = "agent-99-chat-byo-nova"
    byo_env = {
        "TINA_WORKSPACE_ATTEMPT": "d" * 32,
        "TINA_WORKSPACE_STORAGE": "s3",
        "TINA_OWNER": "99",
        "TINA_UNIT_ID": byo_uid,
        "TINA_CHAT_SESSION": "byo-nova",
        "TINA_UNIT_TRIGGER": "message",
        "TINA_UNIT_IN_TOPIC": f"unit:{byo_uid}:in",
        "TINA_UNIT_OUT_TOPIC": f"unit:{byo_uid}:out",
        "TINA_WORKSPACE_PATH": "/workspaces/_system/99",
        "TINA_MOUNTS": json.dumps([{"path": "/workspaces/_system/99", "write": True}]),
        "TINA_RUNNER": "unified",
        "TINA_UNIFIED_DIALECT": "bedrock",
        "TINA_AGENT_MODEL": "amazon.nova-lite-v1:0",
        "AWS_REGION": "us-west-2",
        "AWS_BEARER_TOKEN_BEDROCK": "byo-bedrock-key",
        "TINA_MEETING_BRIDGE_URL": "http://agent-api.tina-staging.local:8100",
        "TINA_AGENT_IDENTITY_TOKEN": "scoped-jwt-eph",
    }
    backend.start(byo_uid, Runnable(image=ws_img, command=["python", "-m", "worker"]), byo_env)
    assert ecs.run_task.call_args.kwargs["taskDefinition"] == eph_def
    byo_dotenv = next(v.decode() for k, v in uploaded.items() if "/workspace/99/" in k)
    assert "AWS_BEARER_TOKEN_BEDROCK=byo-bedrock-key\n" in byo_dotenv
    assert "AWS_REGION=us-west-2\n" in byo_dotenv
    assert "TINA_MEETING_BRIDGE_URL=http://agent-api.tina-staging.local:8100\n" in byo_dotenv
    assert "TINA_AGENT_IDENTITY_TOKEN=scoped-jwt-eph\n" in byo_dotenv
    assert "TINA_RUNNER=unified\n" in byo_dotenv
    assert "TINA_UNIFIED_DIALECT=bedrock\n" in byo_dotenv

    # Stage 2B P1-1: live transcription tasks MUST strip Meeting Bridge URL and identity token.
    uploaded.clear()
    tx_uid = "agent-meet-60"
    tx_env = {
        **byo_env,
        "TINA_UNIT_ID": tx_uid,
        "TINA_UNIT_TRIGGER": "transcription",
        "TINA_UNIT_IN_TOPIC": f"unit:{tx_uid}:in",
        "TINA_UNIT_OUT_TOPIC": f"unit:{tx_uid}:out",
        "TINA_TRANSCRIPT_STREAM": "tc:meeting:60",
        "TINA_MEETING_NUMERIC_ID": "60",
    }
    backend.start(tx_uid, Runnable(image=ws_img, command=["python", "-m", "worker"]), tx_env)
    tx_dotenv = next(v.decode() for k, v in uploaded.items() if "/workspace/99/" in k)
    assert "TINA_MEETING_BRIDGE_URL" not in tx_dotenv
    assert "TINA_AGENT_IDENTITY_TOKEN" not in tx_dotenv


def test_phase3_retired_runners_rejected_telemetry_plumbed_and_docker_no_seccomp_unconfined(monkeypatch):
    from runtime_kernel import docker_backend, egress_proxy
    from runtime_kernel.ecs_backend import (
        _NOVA_FIELDS,
        _WORKSPACE_ALLOWED_ENV_FIELDS,
        _validate_workspace_runner,
    )
    from runtime_kernel.profiles import Runnable

    # 1. Retired runners rejected fail-closed
    for retired in ("codex", "antigravity", "bedrock-workspace"):
        with pytest.raises(ValueError, match="Unsupported"):
            _validate_workspace_runner({"TINA_RUNNER": retired, "OPENAI_API_KEY": "k"}, allow_multi_provider=True)

    # 2. Gemini dialect rejects foreign TINA_LLM_API_KEY when TINA_LLM_BASE_URL is not Google Gemini
    with pytest.raises(ValueError, match="Gemini API key"):
        _validate_workspace_runner(
            {
                "TINA_RUNNER": "unified",
                "TINA_UNIFIED_DIALECT": "gemini",
                "TINA_LLM_API_KEY": "sk-foreign-openai-key",
                "TINA_LLM_BASE_URL": "https://api.openai.com/v1",
            },
            allow_multi_provider=True,
        )
    _validate_workspace_runner(
        {
            "TINA_RUNNER": "unified",
            "TINA_UNIFIED_DIALECT": "gemini",
            "TINA_LLM_API_KEY": "gm-valid-key",
            "TINA_LLM_BASE_URL": "https://generativelanguage.googleapis.com/v1beta/openai",
        },
        allow_multi_provider=True,
    )

    # 3. Telemetry allowlist plumbed to both regular & Nova S3 workspaces; TINA_ANTIGRAVITY_* removed
    for key in ("LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY", "LANGFUSE_BASE_URL", "LANGFUSE_HOST", "TINA_TELEMETRY_LOG"):
        assert key in _WORKSPACE_ALLOWED_ENV_FIELDS
        assert key in _NOVA_FIELDS
    assert not any(k.startswith("TINA_ANTIGRAVITY_") for k in _WORKSPACE_ALLOWED_ENV_FIELDS)

    # 4. Egress allowlist dropped retired cloudcode-pa.googleapis.com and allows cloud.langfuse.com
    assert "cloudcode-pa.googleapis.com" not in egress_proxy.DEFAULT_ALLOWLIST
    assert "cloud.langfuse.com" in egress_proxy.DEFAULT_ALLOWLIST

    # 5. DockerBackend never applies seccomp=unconfined and forwards telemetry env only when absent
    captured_payloads = []

    class _FakeResp:
        def __init__(self, status_code=201, data=None):
            self.status_code = status_code
            self._data = data or {"Id": "cid-1"}
            self.text = ""
        def json(self):
            return self._data

    monkeypatch.setenv("TINA_TELEMETRY_LOG", "1")
    monkeypatch.setenv("LANGFUSE_PUBLIC_KEY", "pk-lf-1")
    monkeypatch.setenv("GEMINI_API_KEY", "gm-host-key")
    backend = docker_backend.DockerBackend()
    def _fake_req(method, path, **kw):
        if method == "POST" and path.startswith("/containers/create"):
            captured_payloads.append(kw["json"])
            return _FakeResp(201, {"Id": "cid-1"})
        return _FakeResp(204)
    monkeypatch.setattr(backend, "_req", _fake_req)
    backend.start(
        "agent-2-chat-test",
        Runnable(image="tina/v012-agent-worker:dev", command=["python", "-m", "worker"]),
        {"TINA_RUNNER": "unified", "TINA_UNIFIED_DIALECT": "gemini", "GEMINI_API_KEY": ""},
    )
    assert len(captured_payloads) == 1
    hc = captured_payloads[0]["HostConfig"]
    assert "seccomp=unconfined" not in (hc.get("SecurityOpt") or [])
    env_map = dict(item.split("=", 1) for item in captured_payloads[0]["Env"])
    assert env_map.get("TINA_TELEMETRY_LOG") == "1"
    assert env_map.get("LANGFUSE_PUBLIC_KEY") == "pk-lf-1"
    # Explicitly scrubbed empty key in dispatch env must NOT be overwritten by host env
    assert env_map.get("GEMINI_API_KEY") == ""


def test_strands_runner_accepted_on_ecs_fargate_and_docker_with_otel_plumbing(monkeypatch):
    from datetime import datetime, timedelta, timezone
    import json
    from unittest.mock import MagicMock

    from runtime_kernel import docker_backend
    from runtime_kernel.ecs_backend import (
        ECSBackend,
        _NOVA_FIELDS,
        _WORKSPACE_ALLOWED_ENV_FIELDS,
        _validate_workspace_runner,
    )
    from runtime_kernel.profiles import Runnable
    from runtime_kernel.s3_workspace import S3WorkspaceConfig, S3WorkspaceLauncher

    # 1. All 5 dialects + ChatGPT plan accepted for TINA_RUNNER=strands
    for env in (
        {"TINA_RUNNER": "strands", "TINA_UNIFIED_DIALECT": "openai-responses", "OPENAI_API_KEY": "sk-1"},
        {"TINA_RUNNER": "strands", "TINA_UNIFIED_DIALECT": "openai-responses", "TINA_CODEX_AUTH_MODE": "chatgpt-plan", "ACCESS_TOKEN": "tok-1"},
        {"TINA_RUNNER": "strands", "TINA_UNIFIED_DIALECT": "openai-compat", "TINA_LLM_BASE_URL": "https://api.groq.com/openai/v1", "TINA_LLM_API_KEY": "gsk-1"},
        {"TINA_RUNNER": "strands", "TINA_UNIFIED_DIALECT": "gemini", "GEMINI_API_KEY": "gm-1"},
        {"TINA_RUNNER": "strands", "TINA_UNIFIED_DIALECT": "anthropic", "ANTHROPIC_API_KEY": "ak-1"},
        {"TINA_RUNNER": "strands", "TINA_UNIFIED_DIALECT": "bedrock", "CLAUDE_CODE_USE_BEDROCK": "1"},
    ):
        _validate_workspace_runner(env, allow_multi_provider=True)

    # ChatGPT plan works even when allow_multi_provider=False
    _validate_workspace_runner(
        {"TINA_RUNNER": "strands", "TINA_UNIFIED_DIALECT": "openai-responses", "TINA_CODEX_AUTH_MODE": "chatgpt-plan", "ACCESS_TOKEN": "tok-1"},
        allow_multi_provider=False,
    )

    # 2. OTLP + Strands multi-agent keys plumbed to both regular and Nova Fargate workspaces
    for key in (
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "OTEL_EXPORTER_OTLP_HEADERS",
        "OTEL_SERVICE_NAME",
        "TINA_STRANDS_MULTIAGENT",
        "TINA_STRANDS_DECIDER",
        "TINA_SUBAGENT_MODEL",
        "TINA_MULTIAGENT_MAX_TOKENS",
        "TINA_STRANDS_PARALLEL_TOOLS",
        "TINA_STRANDS_MAX_TOOL_CONCURRENCY",
        "TINA_STRANDS_CONTEXT_COMPRESSION",
        "TINA_STRANDS_COMPRESSION_THRESHOLD",
        "TINA_STRANDS_CONTEXT_WINDOW",
    ):
        assert key in _WORKSPACE_ALLOWED_ENV_FIELDS
        assert key in _NOVA_FIELDS

    # 3. Native Nova S3 Fargate chat accepts TINA_RUNNER=strands and writes OTLP env into S3 dotenv
    bot_img = "111111111111.dkr.ecr.us-east-1.amazonaws.com/tina/bot@sha256:" + "1" * 64
    ws_img = "111111111111.dkr.ecr.us-east-1.amazonaws.com/tina/ws@sha256:" + "2" * 64
    bot_def = "arn:aws:ecs:us-east-1:111111111111:task-definition/tina-bot:1"
    eph_def = "arn:aws:ecs:us-east-1:111111111111:task-definition/tina-ws-eph:1"
    nova_def = "arn:aws:ecs:us-east-1:111111111111:task-definition/tina-ws-nova:1"
    ecs = MagicMock()
    ecs.describe_task_definition.side_effect = lambda taskDefinition: {
        bot_def: {"taskDefinition": {"requiresCompatibilities": ["FARGATE"], "networkMode": "awsvpc", "cpu": "512", "memory": "1024", "containerDefinitions": [{"name": "bot", "image": bot_img}]}},
        eph_def: {"taskDefinition": {"requiresCompatibilities": ["FARGATE"], "networkMode": "awsvpc", "cpu": "1024", "memory": "2048", "containerDefinitions": [{"name": "worker", "image": ws_img}, {"name": "stream", "image": ws_img}, {"name": "sync", "image": ws_img}]}},
        nova_def: {"taskDefinition": {"requiresCompatibilities": ["FARGATE"], "networkMode": "awsvpc", "cpu": "1024", "memory": "2048", "containerDefinitions": [{"name": "worker", "image": ws_img}, {"name": "stream", "image": ws_img}, {"name": "sync", "image": ws_img}]}},
    }[taskDefinition]
    ecs.run_task.return_value = {"tasks": [{"taskArn": "arn:aws:ecs:us-east-1:111111111111:task/c/strands-1", "lastStatus": "PROVISIONING"}], "failures": []}
    sts = MagicMock()
    sts.assume_role.return_value = {"Credentials": {
        "AccessKeyId": "ASIA1",
        "SecretAccessKey": "sec",
        "SessionToken": "tok",
        "Expiration": datetime.now(timezone.utc) + timedelta(minutes=15),
    }}
    uploaded: dict[str, bytes] = {}
    s3 = MagicMock()
    s3.put_object.side_effect = lambda **kw: uploaded.__setitem__(kw["Key"], kw["Body"])

    s3_cfg = S3WorkspaceConfig(
        task_definition=eph_def,
        security_group="sg-0123456789abcdef0",
        broker_role_arn="arn:aws:iam::111111111111:role/BrokerRole",
        bucket="tina-ws-bucket",
        kms_key_arn="arn:aws:kms:us-east-1:111111111111:key/data-key",
    )
    nova_cfg = S3WorkspaceConfig(
        task_definition=nova_def,
        security_group="sg-0123456789abcdef0",
        broker_role_arn="arn:aws:iam::111111111111:role/BrokerRole",
        bucket="tina-ws-bucket",
        kms_key_arn="arn:aws:kms:us-east-1:111111111111:key/data-key",
    )
    backend = ECSBackend(
        ecs=ecs, s3=s3, cluster="c", task_definition=bot_def,
        subnets=["subnet-1"], security_groups=["sg-bot"], bucket="b",
        s3_workspace=S3WorkspaceLauncher(ecs=ecs, sts=sts, config=s3_cfg),
        nova_workspace=S3WorkspaceLauncher(ecs=ecs, sts=sts, config=nova_cfg),
        nova_owners=frozenset({"*"}),
    )
    uid = "agent-7-chat-strands-nova"
    backend.start(uid, Runnable(image=ws_img, command=["python", "-m", "worker"]), {
        "TINA_WORKSPACE_ATTEMPT": "e" * 32,
        "TINA_WORKSPACE_STORAGE": "s3",
        "TINA_OWNER": "7",
        "TINA_UNIT_ID": uid,
        "TINA_CHAT_SESSION": "strands-nova",
        "TINA_UNIT_TRIGGER": "message",
        "TINA_UNIT_IN_TOPIC": f"unit:{uid}:in",
        "TINA_UNIT_OUT_TOPIC": f"unit:{uid}:out",
        "TINA_WORKSPACE_PATH": "/workspaces/_system/7",
        "TINA_MOUNTS": json.dumps([{"path": "/workspaces/_system/7", "write": True}]),
        "TINA_RUNNER": "strands",
        "TINA_UNIFIED_DIALECT": "bedrock",
        "TINA_AGENT_MODEL": "amazon.nova-lite-v1:0",
        "OTEL_EXPORTER_OTLP_ENDPOINT": "https://cloud.langfuse.com/api/public/otel",
        "OTEL_SERVICE_NAME": "tina-agent-worker",
        "TINA_STRANDS_PARALLEL_TOOLS": "1",
        "TINA_STRANDS_MAX_TOOL_CONCURRENCY": "4",
        "TINA_STRANDS_CONTEXT_COMPRESSION": "1",
        "TINA_STRANDS_COMPRESSION_THRESHOLD": "0.70",
    })
    assert ecs.run_task.call_args.kwargs["taskDefinition"] == nova_def
    dotenv = next(v.decode() for k, v in uploaded.items() if "/workspace/7/" in k)
    assert "TINA_RUNNER=strands\n" in dotenv
    assert "OTEL_EXPORTER_OTLP_ENDPOINT=https://cloud.langfuse.com/api/public/otel\n" in dotenv
    assert "OTEL_SERVICE_NAME=tina-agent-worker\n" in dotenv
    assert "TINA_STRANDS_PARALLEL_TOOLS=1\n" in dotenv
    assert "TINA_STRANDS_MAX_TOOL_CONCURRENCY=4\n" in dotenv
    assert "TINA_STRANDS_CONTEXT_COMPRESSION=1\n" in dotenv
    assert "TINA_STRANDS_COMPRESSION_THRESHOLD=0.70\n" in dotenv

    # 4. DockerBackend forwards OTLP env vars to strands worker
    captured = []
    class _FakeResp:
        def __init__(self, status_code: int = 201):
            self.status_code = status_code
            self.text = ""
        def json(self):
            return {"Id": "cid-strands"}
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4318")
    d_backend = docker_backend.DockerBackend()
    monkeypatch.setattr(
        d_backend,
        "_req",
        lambda m, p, **kw: (captured.append(kw["json"]) or _FakeResp(201)) if m == "POST" and p.startswith("/containers/create") else _FakeResp(204),
    )
    d_backend.start(
        "agent-2-chat-strands",
        Runnable(image="tina/v012-agent-worker:dev", command=["python", "-m", "worker"]),
        {"TINA_RUNNER": "strands", "TINA_UNIFIED_DIALECT": "gemini", "GEMINI_API_KEY": "gm-1"},
    )
    env_map = dict(item.split("=", 1) for item in captured[0]["Env"])
    assert env_map["TINA_RUNNER"] == "strands"
    assert env_map["OTEL_EXPORTER_OTLP_ENDPOINT"] == "http://127.0.0.1:4318"




