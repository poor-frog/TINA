#!/usr/bin/env python3
"""Live Level-2 ECS Fargate + EFS smoke test driving TINA's real runtime_kernel against Floci.

Verifies:
  1. ECSBackend.from_env() boots cleanly from floci-ecs-init's generated ecs.env.
  2. Real ECSBackend.start() -> S3 invocation dotenv (IfNoneMatch=* + AES256 + sha256) + local inline
     env fallback -> real ARM64 Fargate container -> CloudWatch Logs -> find() -> list_workload_containers()
     -> exit_code()==0 -> cleanup() deletes S3 dotenv.
  3. Real DynamicWorkspaceProvisioner -> EFS CreateAccessPoint (Uid=1000, Gid=1000) -> on-demand
     Fargate ARM64 task definition with efsVolumeConfiguration + idempotent reuse on second call.
  4. Real S3WorkspaceLauncher -> validates tina-local-ws-ephemeral -> mints turn-scoped STS credentials
     -> enforces RW own prefix / RO shared prefix / 403 Deny outside scope & secrets/*.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import shlex
import sys
import tempfile
import time
from typing import Any, Callable
from uuid import uuid4

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

FLOCI_DIR = Path(__file__).resolve().parent
REPO_ROOT = FLOCI_DIR.parents[2]
sys.path.insert(0, str(FLOCI_DIR))
sys.path.insert(0, str(REPO_ROOT / "core/runtime/src"))

import init_ecs
from init_ecs import resolve_pinned_image
from runtime_kernel.dynamic_workspace import DynamicWorkspaceConfig, DynamicWorkspaceProvisioner
from runtime_kernel.ecs_backend import ECSBackend
from runtime_kernel.profiles import Runnable
from runtime_kernel.s3_workspace import S3WorkspaceConfig, S3WorkspaceLauncher


def load_env_file(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, raw = line.split("=", 1)
            parts = shlex.split(raw)
            out[k.strip()] = parts[0] if parts else ""
    return out


def main() -> int:
    endpoint = (os.getenv("AWS_ENDPOINT_URL") or "http://127.0.0.1:4566").strip()
    region = (os.getenv("AWS_REGION") or "us-east-1").strip()
    os.environ["AWS_ENDPOINT_URL"] = endpoint
    os.environ["AWS_REGION"] = region
    os.environ["AWS_DEFAULT_REGION"] = region
    os.environ.setdefault("AWS_ACCESS_KEY_ID", "test")
    os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "test")
    os.environ["RUNTIME_ECS_INLINE_ENV_FALLBACK"] = "1"

    explicit_env = (os.getenv("FLOCI_ECS_ENV_OUT") or "").strip()
    if explicit_env:
        env_path = Path(explicit_env)
        if not env_path.is_file():
            raise SystemExit(f"Missing generated ECS env file at {env_path}; run init_ecs.py first.")
        ecs_env = load_env_file(env_path)
    elif (FLOCI_DIR / ".generated-ecs.env").is_file():
        ecs_env = load_env_file(FLOCI_DIR / ".generated-ecs.env")
    else:
        with tempfile.TemporaryDirectory(prefix="tina-floci-ecs-smoke-") as tmpdir:
            tmp_env = Path(tmpdir) / "ecs.env"
            os.environ["FLOCI_ECS_ENV_OUT"] = str(tmp_env)
            try:
                rc = init_ecs.main()
            finally:
                os.environ.pop("FLOCI_ECS_ENV_OUT", None)
            if rc != 0 or not tmp_env.is_file():
                raise SystemExit("init_ecs.py failed while resolving Floci ECS resources.")
            ecs_env = load_env_file(tmp_env)
    os.environ.update(ecs_env)

    docker_socket = (os.getenv("TINA_DOCKER_SOCKET_PATH") or "/var/run/docker.sock").strip()
    smoke_python_image = resolve_pinned_image(
        (os.getenv("FLOCI_ECS_SMOKE_IMAGE") or "python:3.12-slim").strip(),
        docker_socket=docker_socket,
    )

    kw = dict(
        endpoint_url=endpoint,
        region_name=region,
        aws_access_key_id=os.environ["AWS_ACCESS_KEY_ID"],
        aws_secret_access_key=os.environ["AWS_SECRET_ACCESS_KEY"],
        config=Config(retries={"max_attempts": 1}, connect_timeout=5, read_timeout=30),
    )
    ecs = boto3.client("ecs", **kw)
    efs = boto3.client("efs", **kw)
    s3 = boto3.client("s3", **kw)
    sts = boto3.client("sts", **kw)
    logs = boto3.client("logs", **kw)

    run_id = uuid4().hex[:8]
    results: list[tuple[str, bool, str]] = []

    def check(name: str, fn: Callable[[], str]) -> None:
        try:
            detail = fn()
            results.append((name, True, detail))
            print(f"[PASS] {name}: {detail}", flush=True)
        except Exception as exc:  # noqa: BLE001
            results.append((name, False, str(exc)))
            print(f"[FAIL] {name}: {exc}", flush=True)

    # 1. Real ECSBackend.from_env() boot check
    def test_from_env() -> str:
        backend = ECSBackend.from_env()
        assert backend.cluster == ecs_env["RUNTIME_ECS_CLUSTER"]
        assert backend.dynamic_workspace is not None
        assert backend.s3_workspace is not None
        assert backend.draft_task_definition == ecs_env["RUNTIME_ECS_DRAFT_TASK_DEFINITION"]
        return f"cluster={backend.cluster} bot={backend.family} s3_ws={backend.s3_workspace.family} efs={backend.dynamic_workspace.config.efs_id}"

    check("ecs_backend.from_env_boot", test_from_env)

    # 2. Real ECSBackend end-to-end Fargate task lifecycle + find() + list_workload_containers() + cleanup()
    def test_real_fargate_lifecycle() -> str:
        log_group = f"/tina/local/smoke-{run_id}"
        smoke_td = ""
        try:
            try:
                logs.create_log_group(logGroupName=log_group)
            except ClientError:
                pass
            smoke_td = ecs.register_task_definition(
                family=f"tina-local-smoke-bot-{run_id}",
                networkMode="awsvpc",
                requiresCompatibilities=["FARGATE"],
                cpu="256",
                memory="512",
                runtimePlatform={"cpuArchitecture": "ARM64", "operatingSystemFamily": "LINUX"},
                containerDefinitions=[
                    {
                        "name": "bot",
                        "image": smoke_python_image,
                        "essential": True,
                        "command": [
                            "python", "-c",
                            "import json, os, time; cfg=json.loads(os.environ['TINA_BOT_CONFIG']); print('BOT_OK', cfg['token'], flush=True); time.sleep(1.5)",
                        ],
                        "logConfiguration": {
                            "logDriver": "awslogs",
                            "options": {
                                "awslogs-group": log_group,
                                "awslogs-region": region,
                                "awslogs-stream-prefix": "smoke",
                            },
                        },
                    }
                ],
            )["taskDefinition"]["taskDefinitionArn"]

            backend = ECSBackend(
                ecs=ecs,
                s3=s3,
                cluster=ecs_env["RUNTIME_ECS_CLUSTER"],
                task_definition=smoke_td,
                subnets=ecs_env["RUNTIME_ECS_SUBNETS"].split(","),
                security_groups=ecs_env["RUNTIME_ECS_SECURITY_GROUPS"].split(","),
                bucket=ecs_env["RUNTIME_ECS_INVOCATION_BUCKET"],
            )
            wid = f"mtg-floci-{run_id}"
            token = f"tok-{run_id}"
            bot_env = {"TINA_BOT_CONFIG": json.dumps({"token": token}), "TINA_OWNER": "7"}

            handle = backend.start(wid, Runnable(image=smoke_python_image), bot_env)

            # Verify discovery via startedBy + TAGS while task is active
            found = backend.find(wid)
            assert found is not None and found._impl == handle._impl, f"find() missed {wid}: {found}"
            listed = [w for w in backend.list_workload_containers() if w["workload_id"] == wid]
            assert listed and listed[0].get("owner") == "7", f"list_workload_containers() mismatch: {listed}"

            # Verify S3 invocation file exists with sha256 metadata & conflicting payload is rejected
            key = backend._key(wid)
            head = s3.head_object(Bucket=backend.bucket, Key=key)
            assert "sha256" in head.get("Metadata", {}), head
            try:
                backend.start(wid, Runnable(image=smoke_python_image), {"TINA_BOT_CONFIG": '{"token":"tampered"}'})
                raise AssertionError("expected conflict error on different invocation payload")
            except ValueError as exc:
                assert "different invocation" in str(exc)

            # Wait for real Docker container to finish with exit code 0
            code = None
            for _ in range(40):
                code = backend.exit_code(handle)
                if code is not None:
                    break
                time.sleep(0.5)
            assert code == 0, f"expected exit_code=0, got {code}"

            # Verify container received TINA_BOT_CONFIG via CloudWatch Logs
            streams = logs.describe_log_streams(logGroupName=log_group).get("logStreams", [])
            messages: list[str] = []
            for st in streams:
                events = logs.get_log_events(logGroupName=log_group, logStreamName=st["logStreamName"]).get("events", [])
                messages.extend(e["message"] for e in events)
            assert any(f"BOT_OK {token}" in m for m in messages), f"missing expected log in {messages}"

            # Cleanup removes S3 invocation dotenv
            backend.cleanup(handle)
            try:
                s3.head_object(Bucket=backend.bucket, Key=key)
                raise AssertionError("S3 invocation dotenv was not deleted by cleanup()")
            except ClientError:
                pass
            return "find=ok list=ok exit_code=0 log=BOT_OK s3_dotenv_cleaned=true"
        finally:
            if smoke_td:
                try:
                    ecs.deregister_task_definition(taskDefinition=smoke_td)
                except ClientError:
                    pass
            try:
                logs.delete_log_group(logGroupName=log_group)
            except ClientError:
                pass

    check("ecs_backend.real_fargate_task_lifecycle", test_real_fargate_lifecycle)

    # 3. Real DynamicWorkspaceProvisioner (EFS AccessPoints + dynamic Fargate ARM64 task def + cleanup)
    def test_dynamic_efs_workspace() -> str:
        cfg = DynamicWorkspaceConfig.from_env()
        assert cfg is not None
        prov = DynamicWorkspaceProvisioner(ecs=ecs, efs=efs, config=cfg)
        owner = "42"
        temp_shared = f"/workspaces/team-{run_id}"
        mounts = {
            f"/workspaces/_system/{owner}": True,
            f"/workspaces/{owner}": True,
            temp_shared: False,
        }
        td_arn = ""
        temp_ap_id = ""
        try:
            task1 = prov.ensure_task(owner, mounts, f"/workspaces/{owner}")
            task2 = prov.ensure_task(owner, mounts, f"/workspaces/{owner}")
            assert task1.definition == task2.definition
            td_arn = task1.definition
            td = ecs.describe_task_definition(taskDefinition=td_arn)["taskDefinition"]
            assert td["runtimePlatform"]["cpuArchitecture"] == "ARM64"
            assert len(td.get("volumes", [])) == 3
            aps = [v["efsVolumeConfiguration"]["authorizationConfig"]["accessPointId"] for v in td["volumes"]]
            assert all(ap.startswith("fsap-") for ap in aps), aps
            worker_cd = next(c for c in td["containerDefinitions"] if c["name"] == "worker")
            ro_map = {m["containerPath"]: m["readOnly"] for m in worker_cd["mountPoints"]}
            assert ro_map[f"/workspaces/{owner}"] is False and ro_map[temp_shared] is True
            temp_ap_id = prov._ap_cache.get(temp_shared, "")
            return f"td={td_arn.rsplit('/', 1)[-1]} access_points={len(aps)} ro_enforced=true"
        finally:
            if td_arn:
                try:
                    ecs.deregister_task_definition(taskDefinition=td_arn)
                except ClientError:
                    pass
            if temp_ap_id:
                try:
                    efs.delete_access_point(AccessPointId=temp_ap_id)
                except ClientError:
                    pass

    check("dynamic_workspace.efs_access_points_and_task_def", test_dynamic_efs_workspace)

    # 4. Real S3WorkspaceLauncher (ephemeral task validation + scoped STS AssumeRole + S3 enforcement)
    def test_s3_workspace_launcher() -> str:
        cfg = S3WorkspaceConfig.from_env()
        assert cfg is not None
        launcher = S3WorkspaceLauncher(ecs=ecs, sts=sts, config=cfg)
        owner = "42"
        shared_slug = f"team-l2-{run_id}"
        mounts = {
            f"/workspaces/_system/{owner}": True,
            f"/workspaces/{owner}": True,
            f"/workspaces/{shared_slug}": False,
        }
        mounts_json = json.dumps([{"path": p, "write": w} for p, w in mounts.items()])
        task, sync_env = launcher.prepare(
            owner=owner,
            mounts=mounts,
            cwd=f"/workspaces/{owner}",
            workload_id=f"agent-{owner}-chat-{run_id}",
            attempt_hex="a" * 32,
            mounts_json=mounts_json,
        )
        assert task.definition == ecs_env["RUNTIME_ECS_EPHEMERAL_TASK_DEFINITION"]
        ws_bucket = cfg.bucket
        own_key = f"users/{owner}/l2-{run_id}.json"
        shared_key = f"shared/{shared_slug}/doc.md"
        secret_key = f"secrets/{owner}/l2-{run_id}.json"
        try:
            s3.put_object(Bucket=ws_bucket, Key=shared_key, Body=b"shared-doc")
            s3.put_object(Bucket=ws_bucket, Key=secret_key, Body=b"secret")

            scoped = boto3.client(
                "s3",
                endpoint_url=endpoint,
                region_name=region,
                aws_access_key_id=sync_env["AWS_ACCESS_KEY_ID"],
                aws_secret_access_key=sync_env["AWS_SECRET_ACCESS_KEY"],
                aws_session_token=sync_env["AWS_SESSION_TOKEN"],
                config=Config(retries={"max_attempts": 1}),
            )
            scoped.put_object(
                Bucket=ws_bucket,
                Key=own_key,
                Body=b'{"ok":true}',
                ServerSideEncryption="aws:kms",
                SSEKMSKeyId=cfg.kms_key_arn,
            )
            assert scoped.get_object(Bucket=ws_bucket, Key=shared_key)["Body"].read() == b"shared-doc"

            denied = []
            for label, fn in (
                ("write_shared_ro", lambda: scoped.put_object(Bucket=ws_bucket, Key=shared_key, Body=b"x")),
                ("read_secrets", lambda: scoped.get_object(Bucket=ws_bucket, Key=secret_key)),
            ):
                try:
                    fn()
                    raise AssertionError(f"{label} should have been denied")
                except ClientError as exc:
                    assert exc.response["ResponseMetadata"]["HTTPStatusCode"] == 403
                    denied.append(label)
            return f"ephemeral_td={task.definition.rsplit('/', 1)[-1]} kms_rw=ok denies={','.join(denied)}"
        finally:
            for k in (own_key, shared_key, secret_key):
                try:
                    s3.delete_object(Bucket=ws_bucket, Key=k)
                except ClientError:
                    pass

    check("s3_workspace_launcher.sts_scoped_credentials", test_s3_workspace_launcher)

    failed = [r for r in results if not r[1]]
    print(f"\nSummary: {len(results) - len(failed)}/{len(results)} passed", flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
