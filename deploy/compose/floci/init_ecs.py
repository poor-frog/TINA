#!/usr/bin/env python3
"""Idempotent Level-2 ECS Fargate + EFS bootstrap for TINA on Floci.

Creates the staging-shaped networking (VPC/Subnet/SGs), EFS file system, CloudWatch log
groups, IAM execution/task roles, invocation S3 bucket, Valkey secret, ECS cluster, and
pinned Fargate ARM64 task definitions (bot, draft, ephemeral workspace) inside Floci, then
writes all resolved IDs and ARNs (shell-quoted) to FLOCI_ECS_ENV_OUT
(default /run/tina-floci-ecs/ecs.env).
"""
from __future__ import annotations

import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shlex
import socket
from typing import Any
from urllib.parse import quote

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

_DIGEST_RE = re.compile(r"@sha256:[0-9a-f]{64}$")


def say(msg: str) -> None:
    print(f"[floci-ecs-init] {msg}", flush=True)


def env_str(name: str, default: str) -> str:
    val = (os.getenv(name) or "").strip()
    return val or default


def err_code(exc: ClientError) -> str:
    return str(exc.response.get("Error", {}).get("Code") or exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode") or "")


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path: str, timeout: float = 10.0) -> None:
        super().__init__("localhost", timeout=timeout)
        self._socket_path = socket_path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._socket_path)
        self.sock = sock


def resolve_pinned_image(ref: str, *, docker_socket: str = "/var/run/docker.sock") -> str:
    """Return an immutable `repo@sha256:<64hex>` reference required by TINA's ECSBackend.

    Accepts an already-pinned `@sha256:...` ref verbatim; otherwise inspects the local Docker
    Engine socket for the tag's `RepoDigests`.
    """
    if _DIGEST_RE.search(ref):
        return ref
    if not Path(docker_socket).exists():
        raise RuntimeError(
            f"Image {ref!r} has no @sha256 digest and Docker socket {docker_socket!r} is unavailable. "
            "Pass a pinned repo@sha256:... value via FLOCI_ECS_BOT_IMAGE / FLOCI_ECS_WORKER_IMAGE."
        )
    conn = _UnixHTTPConnection(docker_socket)
    try:
        conn.request("GET", f"/images/{quote(ref, safe='')}/json")
        resp = conn.getresponse()
        body = resp.read().decode("utf-8", errors="replace")
    finally:
        conn.close()
    if resp.status != 200:
        raise RuntimeError(
            f"Local Docker image {ref!r} not found (HTTP {resp.status}). "
            "Build/pull it first or set FLOCI_ECS_BOT_IMAGE / FLOCI_ECS_WORKER_IMAGE to a pinned @sha256:... image."
        )
    info = json.loads(body)
    repo_digests = [d for d in (info.get("RepoDigests") or []) if isinstance(d, str) and _DIGEST_RE.search(d)]
    if not repo_digests:
        raise RuntimeError(
            f"Local image {ref!r} has no RepoDigests (it was built locally without a registry digest). "
            "Set FLOCI_ECS_BOT_IMAGE / FLOCI_ECS_WORKER_IMAGE to an existing local image with a @sha256:... RepoDigest."
        )
    repo_name = ref.rsplit(":", 1)[0] if ":" in ref.rsplit("/", 1)[-1] else ref
    for candidate in repo_digests:
        if candidate.startswith(f"{repo_name}@"):
            return candidate
    return repo_digests[0]


def resolve_bot_image(ref: str, *, docker_socket: str = "/var/run/docker.sock", prefer_voice: bool = True) -> str:
    """Resolve the ECS Fargate bot image, auto-preferring a sibling `*-voice` baked image when present.

    AWS Fargate does not allow host bind mounts, so meeting-voice assets (`/models/meeting-voice`)
    must be baked into the Fargate bot image via `deploy/aws/bot-voice.Dockerfile` (tagged `<ref>-voice`).
    """
    if prefer_voice and not _DIGEST_RE.search(ref) and not ref.endswith("-voice") and ":" in ref.rsplit("/", 1)[-1]:
        voice_ref = f"{ref}-voice"
        try:
            resolved = resolve_pinned_image(voice_ref, docker_socket=docker_socket)
            say(f"using voice-baked Fargate bot image: {voice_ref}")
            return resolved
        except RuntimeError:
            pass
    return resolve_pinned_image(ref, docker_socket=docker_socket)


def make_client(service: str, *, endpoint: str, region: str, access: str, secret: str) -> Any:
    return boto3.client(
        service,
        endpoint_url=endpoint,
        region_name=region,
        aws_access_key_id=access,
        aws_secret_access_key=secret,
        config=Config(retries={"max_attempts": 3, "mode": "standard"}, connect_timeout=5, read_timeout=30),
    )


def resolve_kms_key_arn(kms: Any, key_or_alias: str) -> str:
    meta = kms.describe_key(KeyId=key_or_alias)["KeyMetadata"]
    return str(meta["Arn"])


def ensure_bucket(s3: Any, bucket: str, region: str) -> None:
    try:
        s3.head_bucket(Bucket=bucket)
        say(f"s3://{bucket}: present")
        return
    except ClientError as exc:
        if err_code(exc) not in ("404", "NoSuchBucket", "NotFound"):
            raise
    kwargs: dict[str, Any] = {"Bucket": bucket}
    if region != "us-east-1":
        kwargs["CreateBucketConfiguration"] = {"LocationConstraint": region}
    try:
        s3.create_bucket(**kwargs)
        say(f"s3://{bucket}: created")
    except ClientError as exc:
        if err_code(exc) not in ("BucketAlreadyOwnedByYou", "BucketAlreadyExists"):
            raise


def ensure_vpc_and_subnet(ec2: Any) -> tuple[str, str]:
    vpcs = ec2.describe_vpcs(Filters=[{"Name": "tag:Name", "Values": ["tina-local-vpc"]}]).get("Vpcs", [])
    if vpcs:
        vpc_id = str(vpcs[0]["VpcId"])
        say(f"vpc tina-local-vpc: present ({vpc_id})")
    else:
        vpc_id = str(ec2.create_vpc(CidrBlock="10.42.0.0/16")["Vpc"]["VpcId"])
        ec2.create_tags(Resources=[vpc_id], Tags=[{"Key": "Name", "Value": "tina-local-vpc"}])
        say(f"vpc tina-local-vpc: created ({vpc_id})")

    subnets = ec2.describe_subnets(
        Filters=[{"Name": "vpc-id", "Values": [vpc_id]}, {"Name": "tag:Name", "Values": ["tina-local-subnet"]}]
    ).get("Subnets", [])
    if subnets:
        subnet_id = str(subnets[0]["SubnetId"])
        say(f"subnet tina-local-subnet: present ({subnet_id})")
    else:
        subnet_id = str(ec2.create_subnet(VpcId=vpc_id, CidrBlock="10.42.1.0/24")["Subnet"]["SubnetId"])
        ec2.create_tags(Resources=[subnet_id], Tags=[{"Key": "Name", "Value": "tina-local-subnet"}])
        say(f"subnet tina-local-subnet: created ({subnet_id})")
    return vpc_id, subnet_id


def ensure_security_group(ec2: Any, vpc_id: str, name: str, description: str) -> str:
    groups = ec2.describe_security_groups(
        Filters=[{"Name": "vpc-id", "Values": [vpc_id]}, {"Name": "group-name", "Values": [name]}]
    ).get("SecurityGroups", [])
    if groups:
        sg_id = str(groups[0]["GroupId"])
        say(f"sg {name}: present ({sg_id})")
        return sg_id
    sg_id = str(ec2.create_security_group(GroupName=name, Description=description, VpcId=vpc_id)["GroupId"])
    say(f"sg {name}: created ({sg_id})")
    return sg_id


def ensure_efs(efs: Any, creation_token: str) -> str:
    try:
        existing = efs.describe_file_systems(CreationToken=creation_token).get("FileSystems", [])
    except ClientError as exc:
        if err_code(exc) != "FileSystemNotFound":
            raise
        existing = []
    if existing:
        fs_id = str(existing[0]["FileSystemId"])
        say(f"efs {creation_token}: present ({fs_id})")
        return fs_id
    created = efs.create_file_system(
        CreationToken=creation_token,
        Encrypted=True,
        Tags=[{"Key": "Name", "Value": creation_token}],
    )
    fs_id = str(created["FileSystemId"])
    say(f"efs {creation_token}: created ({fs_id})")
    return fs_id


def ensure_log_group(logs: Any, name: str) -> None:
    try:
        logs.create_log_group(logGroupName=name)
        say(f"log group {name}: created")
    except ClientError as exc:
        if err_code(exc) != "ResourceAlreadyExistsException":
            raise
        say(f"log group {name}: present")


def ensure_ecs_role(iam: Any, role_name: str, policy_name: str, policy_doc: dict[str, Any]) -> str:
    trust = {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Effect": "Allow",
                "Principal": {"Service": "ecs-tasks.amazonaws.com"},
                "Action": "sts:AssumeRole",
            }
        ],
    }
    try:
        role_arn = str(iam.get_role(RoleName=role_name)["Role"]["Arn"])
        say(f"iam role {role_name}: present ({role_arn})")
    except ClientError as exc:
        if err_code(exc) != "NoSuchEntity":
            raise
        role_arn = str(
            iam.create_role(
                RoleName=role_name,
                AssumeRolePolicyDocument=json.dumps(trust),
                Description=f"Local Floci ECS role {role_name}",
            )["Role"]["Arn"]
        )
        say(f"iam role {role_name}: created ({role_arn})")
    iam.put_role_policy(RoleName=role_name, PolicyName=policy_name, PolicyDocument=json.dumps(policy_doc))
    return role_arn


def ensure_secret(sm: Any, name: str, value: str, description: str) -> str:
    try:
        arn = str(sm.describe_secret(SecretId=name)["ARN"])
        say(f"secret {name}: present ({arn})")
        return arn
    except ClientError as exc:
        if err_code(exc) != "ResourceNotFoundException":
            raise
    arn = str(sm.create_secret(Name=name, Description=description, SecretString=value)["ARN"])
    say(f"secret {name}: created ({arn})")
    return arn


def ensure_cluster(ecs: Any, cluster_name: str) -> None:
    resp = ecs.describe_clusters(clusters=[cluster_name])
    active = [c for c in resp.get("clusters", []) if c.get("status") == "ACTIVE"]
    if active:
        say(f"ecs cluster {cluster_name}: present")
        return
    ecs.create_cluster(clusterName=cluster_name)
    say(f"ecs cluster {cluster_name}: created")


def ensure_task_definition(ecs: Any, family: str, spec: dict[str, Any]) -> str:
    spec_hash = hashlib.sha256(json.dumps(spec, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()[:32]
    try:
        resp = ecs.describe_task_definition(taskDefinition=family, include=["TAGS"])
        td = resp["taskDefinition"]
        tags = {t["key"]: t["value"] for t in resp.get("tags", [])}
        if td.get("status") == "ACTIVE" and tags.get("tina:spec-sha256") == spec_hash:
            arn = str(td["taskDefinitionArn"])
            say(f"task-def {family}: present ({arn})")
            return arn
    except ClientError:
        pass
    arn = str(
        ecs.register_task_definition(
            family=family,
            tags=[{"key": "tina:spec-sha256", "value": spec_hash}],
            **spec,
        )["taskDefinition"]["taskDefinitionArn"]
    )
    say(f"task-def {family}: registered ({arn})")
    return arn


def main() -> int:
    endpoint = env_str("AWS_ENDPOINT_URL", "http://127.0.0.1:4566")
    container_endpoint = env_str("FLOCI_CONTAINER_ENDPOINT_URL", "http://floci:4566")
    region = env_str("AWS_REGION", env_str("AWS_DEFAULT_REGION", "us-east-1"))
    access = env_str("AWS_ACCESS_KEY_ID", "test")
    secret = env_str("AWS_SECRET_ACCESS_KEY", "test")
    docker_socket = env_str("TINA_DOCKER_SOCKET_PATH", "/var/run/docker.sock")

    cluster = env_str("RUNTIME_ECS_CLUSTER", "tina-local")
    inv_bucket = env_str("RUNTIME_ECS_INVOCATION_BUCKET", "tina-local-invocations")
    ws_bucket = env_str("TINA_S3_WORKSPACE_BUCKET", "tina-local-workspaces")
    kms_alias = env_str("TINA_S3_WORKSPACE_KMS_KEY_ID", "alias/tina-local-workspace-data")
    broker_role_name = env_str("TINA_WORKSPACE_BROKER_ROLE_NAME", "tina-local-workspace-s3-broker")
    prefer_voice = env_str("FLOCI_ECS_PREFER_VOICE_IMAGE", "1").lower() not in {"0", "false", "no"}
    bot_image = resolve_bot_image(
        env_str("FLOCI_ECS_BOT_IMAGE", "tina/tina-bot:dev"),
        docker_socket=docker_socket,
        prefer_voice=prefer_voice,
    )
    worker_image = resolve_pinned_image(
        env_str("FLOCI_ECS_WORKER_IMAGE", "tina/v012-agent-worker:dev"), docker_socket=docker_socket
    )
    say(f"resolved bot image: {bot_image}")
    say(f"resolved worker image: {worker_image}")

    valkey_host = env_str("RUNTIME_ECS_WORKSPACE_VALKEY_HOST", "redis")
    env_out = Path(env_str("FLOCI_ECS_ENV_OUT", "/run/tina-floci-ecs/ecs.env"))

    kw = dict(endpoint=endpoint, region=region, access=access, secret=secret)
    sts = make_client("sts", **kw)
    ec2 = make_client("ec2", **kw)
    efs = make_client("efs", **kw)
    ecs = make_client("ecs", **kw)
    s3 = make_client("s3", **kw)
    kms = make_client("kms", **kw)
    iam = make_client("iam", **kw)
    sm = make_client("secretsmanager", **kw)
    logs = make_client("logs", **kw)

    account = str(sts.get_caller_identity()["Account"])
    data_key_arn = resolve_kms_key_arn(kms, kms_alias)
    broker_role_arn = str(iam.get_role(RoleName=broker_role_name)["Role"]["Arn"])

    ensure_bucket(s3, inv_bucket, region)
    vpc_id, subnet_id = ensure_vpc_and_subnet(ec2)
    bot_sg = ensure_security_group(ec2, vpc_id, "tina-local-bot-sg", "TINA local ECS bot security group")
    draft_sg = ensure_security_group(ec2, vpc_id, "tina-local-draft-sg", "TINA local ECS draft security group")
    ws_sg = ensure_security_group(ec2, vpc_id, "tina-local-workspace-sg", "TINA local ECS workspace security group")

    efs_id = ensure_efs(efs, "tina-local-workspaces-efs")
    for lg in ("/tina/local/bot", "/tina/local/draft", "/tina/local/workspaces"):
        ensure_log_group(logs, lg)

    valkey_secret_arn = ensure_secret(
        sm,
        "tina/local/valkey-password",
        "tina-local-valkey-dev",
        "Local Floci Valkey secret for ECS workspace stream sidecar",
    )

    exec_role_arn = ensure_ecs_role(
        iam,
        "tina-local-ecs-execution",
        "LocalEcsExecutionPolicy",
        {
            "Version": "2012-10-17",
            "Statement": [
                {"Effect": "Allow", "Action": ["logs:CreateLogStream", "logs:PutLogEvents"], "Resource": "*"},
                {"Effect": "Allow", "Action": "secretsmanager:GetSecretValue", "Resource": valkey_secret_arn},
                {"Effect": "Allow", "Action": ["s3:GetBucketLocation", "s3:GetObject"], "Resource": [
                    f"arn:aws:s3:::{inv_bucket}",
                    f"arn:aws:s3:::{inv_bucket}/*",
                ]},
            ],
        },
    )
    task_role_arn = ensure_ecs_role(
        iam,
        "tina-local-workspace-task",
        "LocalWorkspaceBedrockOnly",
        {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Effect": "Allow",
                    "Action": [
                        "bedrock:InvokeModel",
                        "bedrock:InvokeModelWithResponseStream",
                        "bedrock:Converse",
                        "bedrock:ConverseStream",
                        "bedrock:ListInferenceProfiles",
                    ],
                    "Resource": "*",
                }
            ],
        },
    )

    ensure_cluster(ecs, cluster)

    bot_td = ensure_task_definition(
        ecs,
        "tina-local-bot",
        {
            "networkMode": "awsvpc",
            "requiresCompatibilities": ["FARGATE"],
            "cpu": "2048",
            "memory": "4096",
            "runtimePlatform": {"cpuArchitecture": "ARM64", "operatingSystemFamily": "LINUX"},
            "executionRoleArn": exec_role_arn,
            "containerDefinitions": [
                {
                    "name": "bot",
                    "image": bot_image,
                    "essential": True,
                    "environment": [
                        {"name": "AWS_ENDPOINT_URL", "value": container_endpoint},
                        {"name": "AWS_REGION", "value": region},
                    ],
                    "logConfiguration": {
                        "logDriver": "awslogs",
                        "options": {
                            "awslogs-group": "/tina/local/bot",
                            "awslogs-region": region,
                            "awslogs-stream-prefix": "bot",
                        },
                    },
                }
            ],
        },
    )

    draft_td = ensure_task_definition(
        ecs,
        "tina-local-draft",
        {
            "networkMode": "awsvpc",
            "requiresCompatibilities": ["FARGATE"],
            "cpu": "1024",
            "memory": "2048",
            "runtimePlatform": {"cpuArchitecture": "ARM64", "operatingSystemFamily": "LINUX"},
            "executionRoleArn": exec_role_arn,
            "taskRoleArn": task_role_arn,
            "containerDefinitions": [
                {
                    "name": "draft",
                    "image": worker_image,
                    "essential": True,
                    "user": "1000:1000",
                    "readonlyRootFilesystem": True,
                    "entryPoint": ["python", "-m", "worker.post_meeting_draft"],
                    "environment": [
                        {"name": "VALKEY_HOST", "value": valkey_host},
                        {"name": "TINA_WORKSPACE_STREAM_INSECURE_LOCAL", "value": "1"},
                        {"name": "AWS_ENDPOINT_URL", "value": container_endpoint},
                        {"name": "AWS_REGION", "value": region},
                    ],
                    "secrets": [{"name": "VALKEY_PASSWORD", "valueFrom": valkey_secret_arn}],
                    "logConfiguration": {
                        "logDriver": "awslogs",
                        "options": {
                            "awslogs-group": "/tina/local/draft",
                            "awslogs-region": region,
                            "awslogs-stream-prefix": "draft",
                        },
                    },
                }
            ],
        },
    )

    ws_log = {
        "logDriver": "awslogs",
        "options": {
            "awslogs-group": "/tina/local/workspaces",
            "awslogs-region": region,
            "awslogs-stream-prefix": "ecs",
        },
    }
    ephemeral_spec = {
        "networkMode": "awsvpc",
        "requiresCompatibilities": ["FARGATE"],
        "cpu": "1024",
        "memory": "2048",
        "runtimePlatform": {"cpuArchitecture": "ARM64", "operatingSystemFamily": "LINUX"},
        "executionRoleArn": exec_role_arn,
        "taskRoleArn": task_role_arn,
        "volumes": [{"name": "workspaces"}, {"name": "sync-tmp"}, {"name": "worker-tmp"}],
        "containerDefinitions": [
                {
                    "name": "init-perms",
                    "image": worker_image,
                    "essential": False,
                    "entryPoint": ["sh", "-c"],
                    "command": ["chown 1000:1000 /workspaces /sync-tmp /worker-tmp && chmod 0755 /workspaces && chmod 1777 /sync-tmp /worker-tmp"],
                    "mountPoints": [
                        {"sourceVolume": "workspaces", "containerPath": "/workspaces", "readOnly": False},
                        {"sourceVolume": "sync-tmp", "containerPath": "/sync-tmp", "readOnly": False},
                        {"sourceVolume": "worker-tmp", "containerPath": "/worker-tmp", "readOnly": False},
                    ],
                    "logConfiguration": ws_log,
                },
                {
                    "name": "stream",
                    "image": worker_image,
                    "essential": True,
                    "user": "1000:1000",
                    "readonlyRootFilesystem": True,
                    "entryPoint": ["python", "-m", "worker.workspace_stream"],
                    "environment": [
                        {"name": "VALKEY_HOST", "value": valkey_host},
                        {"name": "TINA_WORKSPACE_STREAM_INSECURE_LOCAL", "value": "1"},
                        {"name": "AWS_ENDPOINT_URL", "value": container_endpoint},
                    ],
                    "secrets": [{"name": "VALKEY_PASSWORD", "valueFrom": valkey_secret_arn}],
                    "healthCheck": {
                        "command": ["CMD", "python", "-c", "import socket; socket.create_connection(('127.0.0.1',8721),2).close()"],
                        "interval": 5, "timeout": 3, "retries": 5, "startPeriod": 5,
                    },
                    "logConfiguration": ws_log,
                },
                {
                    "name": "sync",
                    "image": worker_image,
                    "essential": True,
                    "user": "1000:1000",
                    "readonlyRootFilesystem": True,
                    "entryPoint": ["python", "-m", "worker.workspace_sync"],
                    "dependsOn": [{"containerName": "init-perms", "condition": "SUCCESS"}],
                    "environment": [
                        {"name": "TMPDIR", "value": "/tmp"},
                        {"name": "AWS_ENDPOINT_URL", "value": container_endpoint},
                        {"name": "AWS_REGION", "value": region},
                    ],
                    "mountPoints": [
                        {"sourceVolume": "workspaces", "containerPath": "/workspaces", "readOnly": False},
                        {"sourceVolume": "sync-tmp", "containerPath": "/tmp", "readOnly": False},
                    ],
                    "healthCheck": {
                        "command": ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8722/health', timeout=2).close()"],
                        "interval": 5, "timeout": 3, "retries": 10, "startPeriod": 10,
                    },
                    "logConfiguration": ws_log,
                },
                {
                    "name": "worker",
                    "image": worker_image,
                    "essential": True,
                    "user": "1000:1000",
                    "readonlyRootFilesystem": True,
                    "linuxParameters": {"initProcessEnabled": True},
                    # Floci 2.6.0 does not yet wire ECS container healthCheck into Docker containers,
                    # so wait for stream (:8721) and sync (:8722/health) on shared task localhost
                    # before exec'ing `python -m worker` (same barrier as AWS dependsOn HEALTHY).
                    "entryPoint": [
                        "python",
                        "-c",
                        (
                            "import os, socket, sys, time, urllib.request\n"
                            "deadline = time.monotonic() + 90\n"
                            "while time.monotonic() < deadline:\n"
                            "    try:\n"
                            "        socket.create_connection(('127.0.0.1', 8721), 1).close()\n"
                            "        urllib.request.urlopen('http://127.0.0.1:8722/health', timeout=1).close()\n"
                            "        os.execvp('python', ['python', '-m', 'worker'])\n"
                            "    except Exception:\n"
                            "        time.sleep(0.2)\n"
                            "sys.exit('ECS sidecars (stream:8721 / sync:8722) did not become ready within 90s')\n"
                        ),
                    ],
                    "dependsOn": [
                        {"containerName": "stream", "condition": "START"},
                        {"containerName": "sync", "condition": "START"},
                    ],
                    "environment": [
                        {"name": "TMPDIR", "value": "/tmp"},
                        {"name": "XDG_CACHE_HOME", "value": "/tmp/.cache"},
                        {"name": "XDG_CONFIG_HOME", "value": "/tmp/.config"},
                        {"name": "XDG_DATA_HOME", "value": "/tmp/.local/share"},
                        {"name": "npm_config_cache", "value": "/tmp/.npm"},
                        {"name": "UV_CACHE_DIR", "value": "/tmp/.uv"},
                        {"name": "AWS_ENDPOINT_URL", "value": container_endpoint},
                        {"name": "ANTHROPIC_BEDROCK_BASE_URL", "value": container_endpoint},
                        {"name": "AWS_REGION", "value": region},
                    ],
                    "mountPoints": [
                        {"sourceVolume": "workspaces", "containerPath": "/workspaces", "readOnly": False},
                        {"sourceVolume": "worker-tmp", "containerPath": "/tmp", "readOnly": False},
                    ],
                    "logConfiguration": ws_log,
                },
            ],
        }
    ephemeral_td = ensure_task_definition(ecs, "tina-local-ws-ephemeral", ephemeral_spec)
    nova_td = ensure_task_definition(ecs, "tina-local-ws-nova", ephemeral_spec)
    nova_owners = env_str("RUNTIME_ECS_NOVA_WORKSPACE_OWNERS", "*")

    generated = {
        "RUNTIME_ECS_CLUSTER": cluster,
        "RUNTIME_ECS_SUBNETS": subnet_id,
        "RUNTIME_ECS_SECURITY_GROUPS": bot_sg,
        "RUNTIME_ECS_INVOCATION_BUCKET": inv_bucket,
        "RUNTIME_ECS_BOT_TASK_DEFINITION": bot_td,
        "RUNTIME_ECS_DRAFT_TASK_DEFINITION": draft_td,
        "RUNTIME_ECS_DRAFT_SECURITY_GROUP": draft_sg,
        "RUNTIME_ECS_EPHEMERAL_TASK_DEFINITION": ephemeral_td,
        "RUNTIME_ECS_EPHEMERAL_SECURITY_GROUP": ws_sg,
        "RUNTIME_ECS_NOVA_WORKSPACE_TASK_DEFINITION": nova_td,
        "RUNTIME_ECS_NOVA_WORKSPACE_OWNERS": nova_owners,
        "RUNTIME_ECS_WORKSPACE_S3_BROKER_ROLE_ARN": broker_role_arn,
        "RUNTIME_ECS_WORKSPACE_S3_BUCKET": ws_bucket,
        "RUNTIME_ECS_WORKSPACE_S3_KMS_KEY_ARN": data_key_arn,
        "RUNTIME_ECS_WORKSPACE_EFS_ID": efs_id,
        "RUNTIME_ECS_WORKSPACE_IMAGE": worker_image,
        "RUNTIME_ECS_WORKSPACE_TASK_ROLE_ARN": task_role_arn,
        "RUNTIME_ECS_WORKSPACE_EXEC_ROLE_ARN": exec_role_arn,
        "RUNTIME_ECS_WORKSPACE_SECURITY_GROUP": ws_sg,
        "RUNTIME_ECS_WORKSPACE_LOG_GROUP": "/tina/local/workspaces",
        "RUNTIME_ECS_WORKSPACE_VALKEY_HOST": valkey_host,
        "RUNTIME_ECS_WORKSPACE_VALKEY_SECRET_ARN": valkey_secret_arn,
        "RUNTIME_ECS_WORKSPACE_FAMILY_PREFIX": "tina-local-ws",
        "BROWSER_IMAGE": bot_image,
        "AGENT_WORKER_IMAGE": worker_image,
    }
    env_out.parent.mkdir(parents=True, exist_ok=True)
    env_out.write_text("".join(f"{k}={shlex.quote(v)}\n" for k, v in generated.items()), encoding="utf-8")
    say(f"wrote {len(generated)} shell-quoted vars to {env_out} (account={account})")
    say("ECS/EFS bootstrap complete")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
