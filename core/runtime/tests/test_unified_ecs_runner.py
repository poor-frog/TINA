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
        "OPENAI_API_KEY": "should-be-stripped-by-nova-fields",
    }
    backend.start(uid, Runnable(image=ws_img, command=["python", "-m", "worker"]), env)
    assert ecs.run_task.call_args.kwargs["taskDefinition"] == nova_def
    worker_dotenv = next(v.decode() for k, v in uploaded.items() if "/workspace/42/" in k)
    assert "TINA_RUNNER=unified\n" in worker_dotenv
    assert "TINA_UNIFIED_DIALECT=bedrock\n" in worker_dotenv
    assert "TINA_LLM_PROVIDER=bedrock-converse\n" in worker_dotenv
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
    }
    backend.start(byo_uid, Runnable(image=ws_img, command=["python", "-m", "worker"]), byo_env)
    assert ecs.run_task.call_args.kwargs["taskDefinition"] == eph_def
    byo_dotenv = next(v.decode() for k, v in uploaded.items() if "/workspace/99/" in k)
    assert "AWS_BEARER_TOKEN_BEDROCK=byo-bedrock-key\n" in byo_dotenv
    assert "AWS_REGION=us-west-2\n" in byo_dotenv
    assert "TINA_RUNNER=unified\n" in byo_dotenv
    assert "TINA_UNIFIED_DIALECT=bedrock\n" in byo_dotenv


