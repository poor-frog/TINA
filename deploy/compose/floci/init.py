#!/usr/bin/env python3
"""Idempotent Level-1 AWS bootstrap for TINA on Floci.

Creates the staging-shaped S3 buckets, KMS keys/aliases, scoped workspace STS broker role,
and Secrets Manager placeholders inside a local Floci emulator (http://localhost:4566 or
http://floci:4566 inside Compose). Safe to run repeatedly on every `docker compose up`.
"""
from __future__ import annotations

import json
import os
import sys
import time
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError


def say(msg: str) -> None:
    print(f"[floci-init] {msg}", flush=True)


def env_str(name: str, default: str) -> str:
    val = (os.getenv(name) or "").strip()
    return val or default


def make_client(service: str, *, endpoint: str, region: str, access: str, secret: str) -> Any:
    return boto3.client(
        service,
        endpoint_url=endpoint,
        region_name=region,
        aws_access_key_id=access,
        aws_secret_access_key=secret,
        config=Config(retries={"max_attempts": 3, "mode": "standard"}, connect_timeout=5, read_timeout=30),
    )


def error_code(exc: ClientError) -> str:
    return str(exc.response.get("Error", {}).get("Code") or exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode") or "")


def wait_ready(sts: Any, endpoint: str, timeout_s: int = 60) -> str:
    deadline = time.time() + timeout_s
    last_err = "timeout"
    while True:
        try:
            ident = sts.get_caller_identity()
            account = str(ident["Account"])
            say(f"ready at {endpoint} (account={account})")
            return account
        except (ClientError, BotoCoreError, KeyError) as exc:
            last_err = str(exc)
            if time.time() >= deadline:
                raise RuntimeError(f"Floci not ready at {endpoint} after {timeout_s}s: {last_err}") from exc
            time.sleep(1.5)


def ensure_kms_key(kms: Any, alias_name: str, description: str) -> str:
    paginator = kms.get_paginator("list_aliases")
    for page in paginator.paginate():
        for entry in page.get("Aliases", []):
            if entry.get("AliasName") == alias_name and entry.get("TargetKeyId"):
                meta = kms.describe_key(KeyId=entry["TargetKeyId"])["KeyMetadata"]
                say(f"kms {alias_name}: present ({meta['Arn']})")
                return str(meta["Arn"])

    created = kms.create_key(Description=description)["KeyMetadata"]
    key_id = str(created["KeyId"])
    key_arn = str(created["Arn"])
    kms.create_alias(AliasName=alias_name, TargetKeyId=key_id)
    say(f"kms {alias_name}: created ({key_arn})")
    return key_arn


def ensure_bucket(s3: Any, bucket: str, region: str) -> None:
    try:
        s3.head_bucket(Bucket=bucket)
        say(f"s3://{bucket}: present")
        return
    except ClientError as exc:
        if error_code(exc) not in ("404", "NoSuchBucket", "NotFound"):
            raise

    kwargs: dict[str, Any] = {"Bucket": bucket}
    if region != "us-east-1":
        kwargs["CreateBucketConfiguration"] = {"LocationConstraint": region}
    try:
        s3.create_bucket(**kwargs)
        say(f"s3://{bucket}: created (region={region})")
    except ClientError as exc:
        if error_code(exc) not in ("BucketAlreadyOwnedByYou", "BucketAlreadyExists"):
            raise
        say(f"s3://{bucket}: present")


def configure_workspace_bucket(s3: Any, bucket: str, data_key_arn: str) -> None:
    s3.put_bucket_versioning(Bucket=bucket, VersioningConfiguration={"Status": "Enabled"})
    s3.put_bucket_encryption(
        Bucket=bucket,
        ServerSideEncryptionConfiguration={
            "Rules": [
                {
                    "BucketKeyEnabled": True,
                    "ApplyServerSideEncryptionByDefault": {
                        "SSEAlgorithm": "aws:kms",
                        "KMSMasterKeyID": data_key_arn,
                    },
                }
            ]
        },
    )
    say(f"s3://{bucket}: versioning=Enabled, encryption=aws:kms")


def ensure_broker_role(iam: Any, account: str, role_name: str, ws_bucket: str, data_key_arn: str) -> str:
    trust_policy = {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Effect": "Allow",
                "Principal": {"AWS": f"arn:aws:iam::{account}:root"},
                "Action": "sts:AssumeRole",
            }
        ],
    }
    try:
        role = iam.get_role(RoleName=role_name)["Role"]
        role_arn = str(role["Arn"])
        say(f"iam role {role_name}: present ({role_arn})")
    except ClientError as exc:
        if error_code(exc) != "NoSuchEntity":
            raise
        role = iam.create_role(
            RoleName=role_name,
            MaxSessionDuration=3600,
            AssumeRolePolicyDocument=json.dumps(trust_policy),
            Description="Local Floci analog of TINA staging WorkspaceS3BrokerRole",
        )["Role"]
        role_arn = str(role["Arn"])
        say(f"iam role {role_name}: created ({role_arn})")

    # Mirror deploy/aws/staging-workspace-s3.yml WorkspaceS3BrokerRole ScopedWorkspaceS3Access.
    broker_policy = {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Effect": "Allow",
                "Action": "s3:ListBucket",
                "Resource": f"arn:aws:s3:::{ws_bucket}",
            },
            {
                "Effect": "Allow",
                "Action": ["s3:GetObject", "s3:PutObject"],
                "Resource": [
                    f"arn:aws:s3:::{ws_bucket}/users/*",
                    f"arn:aws:s3:::{ws_bucket}/shared/*",
                    f"arn:aws:s3:::{ws_bucket}/_global/*",
                ],
            },
            {
                "Effect": "Allow",
                "Action": ["kms:Decrypt", "kms:GenerateDataKey"],
                "Resource": data_key_arn,
            },
            {
                "Effect": "Deny",
                "Action": "s3:*",
                "Resource": f"arn:aws:s3:::{ws_bucket}/secrets/*",
            },
            {
                "Effect": "Deny",
                "Action": ["s3:DeleteObject", "s3:DeleteObjectVersion", "s3:PutBucketPolicy"],
                "Resource": "*",
            },
        ],
    }
    iam.put_role_policy(
        RoleName=role_name,
        PolicyName="ScopedWorkspaceS3Access",
        PolicyDocument=json.dumps(broker_policy),
    )
    say(f"iam role {role_name}: ScopedWorkspaceS3Access policy synced")
    return role_arn


def ensure_secret(sm: Any, secret_name: str, description: str) -> str:
    try:
        meta = sm.describe_secret(SecretId=secret_name)
        say(f"secret {secret_name}: present ({meta['ARN']})")
        return str(meta["ARN"])
    except ClientError as exc:
        if error_code(exc) != "ResourceNotFoundException":
            raise

    placeholder = json.dumps({"tina_local_placeholder": True}, separators=(",", ":"))
    created = sm.create_secret(Name=secret_name, Description=description, SecretString=placeholder)
    say(f"secret {secret_name}: created ({created['ARN']})")
    return str(created["ARN"])


def main() -> int:
    endpoint = env_str("AWS_ENDPOINT_URL", "http://127.0.0.1:4566")
    region = env_str("AWS_REGION", env_str("AWS_DEFAULT_REGION", "us-east-1"))
    access = env_str("AWS_ACCESS_KEY_ID", "test")
    secret = env_str("AWS_SECRET_ACCESS_KEY", "test")

    recordings_bucket = env_str("MINIO_BUCKET", "tina")
    ws_bucket = env_str("TINA_S3_WORKSPACE_BUCKET", "tina-local-workspaces")
    data_alias = env_str("TINA_S3_WORKSPACE_KMS_KEY_ID", "alias/tina-local-workspace-data")
    secrets_alias = env_str("TINA_S3_SECRETS_KMS_KEY_ID", "alias/tina-local-workspace-secrets")
    broker_role_name = env_str("TINA_WORKSPACE_BROKER_ROLE_NAME", "tina-local-workspace-s3-broker")
    voice_secret_name = env_str("TINA_CHATGPT_VOICE_SECRET_ARN", "tina/local/chatgpt-voice")
    ws_secret_name = env_str("TINA_CHATGPT_WORKSPACE_SECRET_ARN", "tina/local/chatgpt-workspace")

    sts = make_client("sts", endpoint=endpoint, region=region, access=access, secret=secret)
    s3 = make_client("s3", endpoint=endpoint, region=region, access=access, secret=secret)
    kms = make_client("kms", endpoint=endpoint, region=region, access=access, secret=secret)
    iam = make_client("iam", endpoint=endpoint, region=region, access=access, secret=secret)
    sm = make_client("secretsmanager", endpoint=endpoint, region=region, access=access, secret=secret)

    account = wait_ready(sts, endpoint)
    data_key_arn = ensure_kms_key(kms, data_alias, "TINA local workspace snapshots & manifests")
    ensure_kms_key(kms, secrets_alias, "TINA local workspace secrets")

    ensure_bucket(s3, recordings_bucket, region)
    ensure_bucket(s3, ws_bucket, region)
    configure_workspace_bucket(s3, ws_bucket, data_key_arn)

    ensure_broker_role(iam, account, broker_role_name, ws_bucket, data_key_arn)
    ensure_secret(sm, voice_secret_name, "Local Floci placeholder for TINA ChatGPT voice secret")
    ensure_secret(sm, ws_secret_name, "Local Floci placeholder for TINA ChatGPT workspace secret")

    say("bootstrap complete")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # noqa: BLE001
        say(f"ERROR: {exc}")
        raise SystemExit(1) from exc
