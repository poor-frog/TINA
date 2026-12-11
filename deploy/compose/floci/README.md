# Floci Local AWS Emulator for TINA

Local AWS emulation overlays using [Floci](https://github.com/floci-io/floci) (MIT, `http://127.0.0.1:4566`, Web UI at `http://127.0.0.1:4566/_floci/ui`).

## Modes

- **Level 1 (`../docker-compose.floci.yml`):** Emulates S3 (recordings + KMS-encrypted workspace CAS), KMS, IAM/STS inline session policy enforcement, Secrets Manager, and Bedrock/Bedrock Runtime (`stub` default or OpenAI-compatible `proxy`), while keeping `RUNTIME_BACKEND=docker`.
- **Level 2 (`../docker-compose.floci-ecs.yml`):** Stacks on top of Level 1 to enable Docker-backed ARM64 ECS Fargate (`RUNTIME_BACKEND=ecs`), EFS Access Points, CloudWatch Logs, shared task `localhost` networking, and the fail-closed local inline env fallback (`RUNTIME_ECS_INLINE_ENV_FALLBACK=1`).

## Files

- `init.py` — Idempotent Level-1 bootstrap (KMS keys/aliases, `tina` and `tina-local-workspaces` buckets, `tina-local-workspace-s3-broker` IAM role, Secrets Manager placeholders).
- `init_ecs.py` — Idempotent Level-2 bootstrap (VPC/Subnet/SGs, EFS file system, log groups, ECS roles, invocation bucket, `tina-local` cluster, pinned Fargate task definitions, shell-quoted `ecs.env`).
- `smoke_test.py` — End-to-end verification of Level-1 S3/KMS/STS/Secrets Manager/Bedrock contracts.
- `smoke_test_ecs.py` — End-to-end verification of Level-2 `ECSBackend`, `DynamicWorkspaceProvisioner`, and `S3WorkspaceLauncher` against Floci.

## Usage

From `deploy/compose` (always via `make` or `bin/stack.py` so Dotenvx-encrypted `.env` is decrypted automatically):

```bash
# Level 1 (S3/KMS/STS/Secrets/Bedrock)
COMPOSE_FILE=docker-compose.yml:docker-compose.floci.yml make all
../../core/agent/.venv/bin/python ./floci/smoke_test.py

# Level 2 (+ ECS Fargate + EFS + workspace chat)
COMPOSE_FILE=docker-compose.yml:docker-compose.floci.yml:docker-compose.floci-ecs.yml make all
../../core/runtime/.venv/bin/python ./floci/smoke_test_ecs.py
```

## Notes

- **SES email:** TINA sends mail over raw SMTPS (port 465), not the SES HTTP API; use Mailpit (`TINA_MAILPIT_URL`) locally.
- **Workspace stream sidecar:** `worker.workspace_stream` and `worker.post_meeting_draft` default fail-closed to TLS `rediss://` (matching staging ElastiCache), and opt into plaintext `redis://` only when `TINA_WORKSPACE_STREAM_INSECURE_LOCAL=1`, `VALKEY_HOST` is local (`redis`/`localhost`/`127.0.0.1`), and `AWS_ENDPOINT_URL` points to an `http://` local emulator host.
