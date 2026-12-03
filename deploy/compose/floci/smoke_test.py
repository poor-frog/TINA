#!/usr/bin/env python3
"""Live Level-1 AWS smoke test for TINA against Floci.

Exercises the exact boto3 operations TINA uses in Level 1:
  1. S3 recordings & storage_init (Range, Delimiter, HeadObject, DeleteObject)
  2. S3 workspace KMS + conditional writes (IfNoneMatch=*, IfMatch CAS, IfNoneMatch -> 304)
  3. STS AssumeRole with inline session policy + real IAM/S3 boundary enforcement
  4. Secrets Manager staged rotation (PutSecretValue VersionStages + UpdateSecretVersionStage)
  5. Bedrock control plane (ListFoundationModels, ListInferenceProfiles) + Bedrock Runtime Converse
"""
from __future__ import annotations

import json
import os
import sys
from typing import Any, Callable
from uuid import uuid4

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError


def env_str(name: str, default: str) -> str:
    return (os.getenv(name) or "").strip() or default


def err_code(exc: ClientError) -> str:
    return str(exc.response.get("Error", {}).get("Code") or exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode") or "")


def http_status(exc: ClientError) -> int:
    return int(exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode") or 0)


def make_client(
    service: str,
    *,
    endpoint: str,
    region: str,
    access: str,
    secret: str,
    session_token: str | None = None,
) -> Any:
    kwargs: dict[str, Any] = {
        "endpoint_url": endpoint,
        "region_name": region,
        "aws_access_key_id": access,
        "aws_secret_access_key": secret,
        "config": Config(retries={"max_attempts": 1}, connect_timeout=5, read_timeout=15),
    }
    if session_token:
        kwargs["aws_session_token"] = session_token
    return boto3.client(service, **kwargs)


def expect_client_error(fn: Callable[[], Any], *, codes: set[str] | None = None, statuses: set[int] | None = None) -> str:
    try:
        fn()
    except ClientError as exc:
        code = err_code(exc)
        status = http_status(exc)
        if codes and code in codes:
            return f"{status}/{code}"
        if statuses and status in statuses:
            return f"{status}/{code}"
        raise AssertionError(f"unexpected ClientError: status={status} code={code} msg={exc}") from exc
    raise AssertionError("expected ClientError, but call succeeded")


def main() -> int:
    endpoint = env_str("AWS_ENDPOINT_URL", "http://127.0.0.1:4566")
    region = env_str("AWS_REGION", env_str("AWS_DEFAULT_REGION", "us-east-1"))
    access = env_str("AWS_ACCESS_KEY_ID", "test")
    secret = env_str("AWS_SECRET_ACCESS_KEY", "test")

    rec_bucket = env_str("MINIO_BUCKET", "tina")
    ws_bucket = env_str("TINA_S3_WORKSPACE_BUCKET", "tina-local-workspaces")
    kms_alias = env_str("TINA_S3_WORKSPACE_KMS_KEY_ID", "alias/tina-local-workspace-data")
    broker_role = env_str("TINA_WORKSPACE_BROKER_ROLE_NAME", "tina-local-workspace-s3-broker")
    ws_secret = env_str("TINA_CHATGPT_WORKSPACE_SECRET_ARN", "tina/local/chatgpt-workspace")

    s3 = make_client("s3", endpoint=endpoint, region=region, access=access, secret=secret)
    sts = make_client("sts", endpoint=endpoint, region=region, access=access, secret=secret)
    sm = make_client("secretsmanager", endpoint=endpoint, region=region, access=access, secret=secret)
    bedrock = make_client("bedrock", endpoint=endpoint, region=region, access=access, secret=secret)
    bedrock_rt = make_client("bedrock-runtime", endpoint=endpoint, region=region, access=access, secret=secret)

    run_id = uuid4().hex[:8]
    results: list[tuple[str, bool, str]] = []
    cleanup_keys: list[tuple[str, str]] = []

    def check(name: str, fn: Callable[[], str]) -> None:
        try:
            detail = fn()
            results.append((name, True, detail))
            print(f"[PASS] {name}: {detail}", flush=True)
        except Exception as exc:  # noqa: BLE001
            results.append((name, False, str(exc)))
            print(f"[FAIL] {name}: {exc}", flush=True)

    # 1. S3 recordings & Range / Delimiter / Delete
    def test_s3_recordings() -> str:
        k1 = f"_floci-smoke/{run_id}/a/chunk.bin"
        k2 = f"_floci-smoke/{run_id}/b/chunk.bin"
        cleanup_keys.extend([(rec_bucket, k1), (rec_bucket, k2)])
        payload = b"0123456789abcdef"
        s3.put_object(Bucket=rec_bucket, Key=k1, Body=payload, ContentType="application/octet-stream")
        s3.put_object(Bucket=rec_bucket, Key=k2, Body=b"hi", ContentType="application/octet-stream")
        head = s3.head_object(Bucket=rec_bucket, Key=k1)
        assert head["ContentLength"] == len(payload), head
        partial = s3.get_object(Bucket=rec_bucket, Key=k1, Range="bytes=4-7")["Body"].read()
        assert partial == b"4567", f"range mismatch: {partial!r}"
        listed = s3.list_objects_v2(Bucket=rec_bucket, Prefix=f"_floci-smoke/{run_id}/", Delimiter="/")
        prefixes = {p["Prefix"] for p in listed.get("CommonPrefixes", [])}
        assert prefixes == {f"_floci-smoke/{run_id}/a/", f"_floci-smoke/{run_id}/b/"}, prefixes
        s3.delete_object(Bucket=rec_bucket, Key=k2)
        miss = expect_client_error(
            lambda: s3.head_object(Bucket=rec_bucket, Key=k2),
            codes={"404", "NotFound", "NoSuchKey"},
            statuses={404},
        )
        return f"range={partial.decode()} prefixes={len(prefixes)} deleted={miss}"

    check("s3.recordings_io_range_delimiter", test_s3_recordings)

    # 2. S3 workspace KMS + conditional writes (IfNoneMatch=*, IfMatch CAS, IfNoneMatch -> 304)
    def test_s3_workspace_cas() -> str:
        key = f"users/u_smoke_{run_id}/head.json"
        cleanup_keys.append((ws_bucket, key))
        r1 = s3.put_object(
            Bucket=ws_bucket,
            Key=key,
            Body=b'{"rev":1}',
            ContentType="application/json",
            ServerSideEncryption="aws:kms",
            SSEKMSKeyId=kms_alias,
            IfNoneMatch="*",
        )
        etag1 = r1["ETag"]
        dup = expect_client_error(
            lambda: s3.put_object(
                Bucket=ws_bucket,
                Key=key,
                Body=b'{"rev":1}',
                ServerSideEncryption="aws:kms",
                SSEKMSKeyId=kms_alias,
                IfNoneMatch="*",
            ),
            codes={"PreconditionFailed", "412"},
            statuses={412},
        )
        r2 = s3.put_object(
            Bucket=ws_bucket,
            Key=key,
            Body=b'{"rev":2}',
            ContentType="application/json",
            ServerSideEncryption="aws:kms",
            SSEKMSKeyId=kms_alias,
            IfMatch=etag1,
        )
        etag2 = r2["ETag"]
        assert etag2 != etag1, "ETag did not advance on CAS update"
        stale = expect_client_error(
            lambda: s3.put_object(
                Bucket=ws_bucket,
                Key=key,
                Body=b'{"rev":3}',
                IfMatch=etag1,
            ),
            codes={"PreconditionFailed", "412"},
            statuses={412},
        )
        not_mod = expect_client_error(
            lambda: s3.get_object(Bucket=ws_bucket, Key=key, IfNoneMatch=etag2),
            codes={"304", "NotModified"},
            statuses={304},
        )
        return f"create_conflict={dup} cas_conflict={stale} cache_304={not_mod}"

    check("s3.workspace_kms_conditional_cas", test_s3_workspace_cas)

    # 3. STS AssumeRole + inline session policy + real S3 prefix enforcement
    def test_sts_session_policy() -> str:
        account = sts.get_caller_identity()["Account"]
        role_arn = f"arn:aws:iam::{account}:role/{broker_role}"
        user_prefix = f"users/u_smoke_{run_id}"
        other_prefix = f"users/u_other_{run_id}"
        shared_prefix = f"shared/team_smoke_{run_id}"
        secret_key = f"secrets/u_smoke_{run_id}/github.json"
        shared_key = f"{shared_prefix}/doc.md"
        other_key = f"{other_prefix}/head.json"
        user_key = f"{user_prefix}/turn.json"
        cleanup_keys.extend([
            (ws_bucket, shared_key),
            (ws_bucket, other_key),
            (ws_bucket, secret_key),
            (ws_bucket, user_key),
        ])
        s3.put_object(Bucket=ws_bucket, Key=shared_key, Body=b"shared-ro")
        s3.put_object(Bucket=ws_bucket, Key=other_key, Body=b"other-private")
        s3.put_object(Bucket=ws_bucket, Key=secret_key, Body=b'{"tok":"x"}')

        session_policy = {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Effect": "Allow",
                    "Action": ["s3:GetObject", "s3:PutObject"],
                    "Resource": f"arn:aws:s3:::{ws_bucket}/{user_prefix}/*",
                },
                {
                    "Effect": "Allow",
                    "Action": "s3:GetObject",
                    "Resource": f"arn:aws:s3:::{ws_bucket}/{shared_prefix}/*",
                },
                {
                    "Effect": "Allow",
                    "Action": ["kms:Decrypt", "kms:GenerateDataKey"],
                    "Resource": "*",
                },
            ],
        }
        creds = sts.assume_role(
            RoleArn=role_arn,
            RoleSessionName=f"tina-smoke-{run_id}",
            DurationSeconds=900,
            Policy=json.dumps(session_policy),
        )["Credentials"]
        scoped_s3 = make_client(
            "s3",
            endpoint=endpoint,
            region=region,
            access=creds["AccessKeyId"],
            secret=creds["SecretAccessKey"],
            session_token=creds["SessionToken"],
        )

        # Allowed reads & writes
        scoped_s3.put_object(Bucket=ws_bucket, Key=user_key, Body=b'{"ok":true}')
        assert scoped_s3.get_object(Bucket=ws_bucket, Key=user_key)["Body"].read() == b'{"ok":true}'
        assert scoped_s3.get_object(Bucket=ws_bucket, Key=shared_key)["Body"].read() == b"shared-ro"

        # Denied boundaries
        d_ro = expect_client_error(
            lambda: scoped_s3.put_object(Bucket=ws_bucket, Key=shared_key, Body=b"tamper"),
            codes={"AccessDenied", "403"},
            statuses={403},
        )
        d_other = expect_client_error(
            lambda: scoped_s3.get_object(Bucket=ws_bucket, Key=other_key),
            codes={"AccessDenied", "403"},
            statuses={403},
        )
        d_secret = expect_client_error(
            lambda: scoped_s3.get_object(Bucket=ws_bucket, Key=secret_key),
            codes={"AccessDenied", "403"},
            statuses={403},
        )
        d_del = expect_client_error(
            lambda: scoped_s3.delete_object(Bucket=ws_bucket, Key=user_key),
            codes={"AccessDenied", "403"},
            statuses={403},
        )
        return f"rw_own=ok ro_shared=ok denies=(ro:{d_ro}, other:{d_other}, secret:{d_secret}, del:{d_del})"

    check("sts.assume_role_session_policy_isolation", test_sts_session_policy)

    # 4. Secrets Manager staged rotation (aws_voice_chatgpt.py)
    def test_secretsmanager_staging() -> str:
        cur = sm.get_secret_value(SecretId=ws_secret, VersionStage="AWSCURRENT")
        old_ver = cur["VersionId"]
        candidate = str(uuid4())
        stage = f"tina-{candidate}"
        new_payload = json.dumps({"tina_smoke": run_id}, separators=(",", ":"))
        sm.put_secret_value(
            SecretId=ws_secret,
            SecretString=new_payload,
            ClientRequestToken=candidate,
            VersionStages=[stage],
        )
        try:
            sm.update_secret_version_stage(
                SecretId=ws_secret,
                VersionStage="AWSCURRENT",
                MoveToVersionId=candidate,
                RemoveFromVersionId=old_ver,
            )
        finally:
            sm.update_secret_version_stage(
                SecretId=ws_secret,
                VersionStage=stage,
                RemoveFromVersionId=candidate,
            )
        after = sm.get_secret_value(SecretId=ws_secret, VersionStage="AWSCURRENT")
        assert after["VersionId"] == candidate, after
        assert json.loads(after["SecretString"]).get("tina_smoke") == run_id
        return f"promoted {old_ver[:8]} -> {candidate[:8]}"

    check("secretsmanager.staged_version_promotion", test_secretsmanager_staging)

    # 5. Bedrock control plane + Converse
    def test_bedrock() -> str:
        models = bedrock.list_foundation_models(byProvider="Anthropic").get("modelSummaries", [])
        profiles = bedrock.list_inference_profiles(typeEquals="SYSTEM_DEFINED").get("inferenceProfileSummaries", [])
        resp = bedrock_rt.converse(
            modelId="us.anthropic.claude-sonnet-4-6",
            system=[{"text": "Reply briefly."}],
            messages=[{"role": "user", "content": [{"text": "ping"}]}],
            inferenceConfig={"temperature": 0.0, "maxTokens": 64},
            toolConfig={
                "tools": [
                    {
                        "toolSpec": {
                            "name": "emit",
                            "description": "emit result",
                            "inputSchema": {"json": {"type": "object", "properties": {"ok": {"type": "boolean"}}}},
                        }
                    }
                ],
                "toolChoice": {"tool": {"name": "emit"}},
            },
        )
        assert "output" in resp and "message" in resp["output"], resp
        return f"anthropic_models={len(models)} system_profiles={len(profiles)} converse_stop={resp.get('stopReason')}"

    check("bedrock.catalog_and_converse", test_bedrock)

    # Best-effort cleanup of test objects
    for bucket, key in cleanup_keys:
        try:
            s3.delete_object(Bucket=bucket, Key=key)
        except Exception:  # noqa: BLE001
            pass

    failed = [r for r in results if not r[1]]
    print(f"\nSummary: {len(results) - len(failed)}/{len(results)} passed", flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
