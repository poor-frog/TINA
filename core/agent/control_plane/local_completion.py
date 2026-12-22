"""Isolated local subprocess pool for stateless non-voice CompletionPort tasks on staging."""
from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import threading
import uuid
from pathlib import Path
from threading import BoundedSemaphore
from typing import Any, Callable

from fastapi import HTTPException

from control_plane.meeting_voice_completion import (
    _PROVIDER_SECRET_ENV_KEYS,
    _VOICE_MODEL_ENV_KEYS,
    can_fallback_to_bedrock,
    fallback_reason_from_stderr,
)
from shared.llm_priority_gate import (
    PRIORITY_NOTES,
    PRIORITY_TRANSLATE,
    default_provider_gate,
    local_pool_gate,
    provider_scope_from_env,
)

log = logging.getLogger(__name__)
_pool_slots = BoundedSemaphore(2)
_background_slots = BoundedSemaphore(2)
_SUPPORTED_TASKS = frozenset({"polish", "translate", "knowledge", "discussion"})
_BACKGROUND_TASKS = frozenset({"canonical_notes", "meeting_state"})
_MAX_OUTPUT_CHARS = 50_000


def _stderr_tail(raw: str | None) -> str:
    if not raw:
        return ""
    return raw.strip().splitlines()[-1][:240]


def _build_subprocess_env(model_env: dict[str, str] | None, *, extra: dict[str, str]) -> dict[str, str]:
    base_keys = [
        "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_DEFAULT_REGION", "AWS_REGION",
        "PATH", "PYTHONPATH", "TINA_LLM_PROVIDER", "TINA_LLM_MODEL",
        "TINA_STATE_FAST_MODEL", "TINA_STATE_REASON_MODEL",
    ]
    if (os.environ.get("TINA_LLM_PROVIDER") or "").strip() != "bedrock-converse":
        base_keys.extend(("TINA_LLM_BASE_URL", "TINA_LLM_API_KEY"))
    env = {key: os.environ[key] for key in base_keys if key in os.environ}
    env.update(HOME="/tmp", TINA_LOCAL_COMPLETION_POOL="1", **extra)
    if model_env:
        for secret_key in _PROVIDER_SECRET_ENV_KEYS:
            env.pop(secret_key, None)
        env.pop("GEMINI_API_KEY", None)
        for key, value in model_env.items():
            if key in _VOICE_MODEL_ENV_KEYS and value:
                env[key] = value
        if env.get("TINA_LLM_PROVIDER") != "bedrock-converse":
            env.pop("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", None)
    return env


def dispatch_background_post_meeting_memory_job(
    *,
    owner: str,
    meeting_id: int | str,
    meeting_title: str,
    meeting_date: str,
    platform: str,
    cards: list[dict[str, Any]],
    transcript_notes: list[dict[str, Any]],
    workspace_path: str | Path,
    mounts: list[dict[str, Any]],
    model_env: dict[str, str] | None = None,
    s3_pre_sync: Callable[[], None] | None = None,
    s3_post_push: Callable[[], None] | None = None,
    timeout_seconds: float = 90.0,
) -> str | None:
    """Run the hardened 3-node Post-Meeting Strands Graph asynchronously in an isolated subprocess.

    Active ONLY when ``TINA_STRANDS_MEMORY`` resolves to ``"full"`` (zero background threads/calls
    in ``"inject"`` or ``"off"`` modes). Uses owner-scoped provider credentials and explicit mounts
    (read-only workspace + writable ``_system``) so private memories never leak across tenants or
    into shared workspace repositories.
    """
    from llm.strands_harness.memory import resolve_memory_mode

    if resolve_memory_mode() != "full":
        return None
    if not owner or (not cards and not transcript_notes):
        return None

    job_id = f"pm-mem-{meeting_id}-{uuid.uuid4().hex[:8]}"
    extra_env = {
        "TINA_OWNER": str(owner),
        "TINA_RUNNER": "strands",
        "TINA_STRANDS_MEMORY": "full",
        "TINA_UNIT_TRIGGER": "transcription",
        "TINA_WORKSPACE_PATH": str(workspace_path),
        "TINA_MOUNTS": json.dumps(mounts, ensure_ascii=False),
    }
    if not model_env and (os.environ.get("GEMINI_API_KEY") or "").strip():
        extra_env["GEMINI_API_KEY"] = os.environ["GEMINI_API_KEY"]

    fallback_eligible = can_fallback_to_bedrock(model_env)
    env = _build_subprocess_env(model_env, extra=extra_env)
    payload_inline = json.dumps(
        {
            "meeting_id": str(meeting_id),
            "meeting_title": str(meeting_title or f"Meeting {meeting_id}"),
            "meeting_date": str(meeting_date or ""),
            "platform": str(platform or "google_meet"),
            "cards": cards[:40],
            "transcript_notes": transcript_notes[:200],
            "timeout_sec": max(15.0, float(timeout_seconds) - 10.0),
        },
        ensure_ascii=False,
    )

    def _run() -> None:
        if not _background_slots.acquire(timeout=30.0):
            log.warning("background post-meeting memory busy; dropping job=%s meeting_id=%s", job_id, meeting_id)
            return
        try:
            if s3_pre_sync is not None:
                try:
                    s3_pre_sync()
                except Exception:  # noqa: BLE001 — fall soft to local workspace copy
                    log.warning("post-meeting memory S3 pre-sync skipped for owner=%s meeting_id=%s", owner, meeting_id)
            provider_gate = default_provider_gate()
            provider_scope = provider_scope_from_env(env)
            with provider_gate.slot(provider_scope, PRIORITY_NOTES, timeout=15.0) as got_host:
                if not got_host:
                    log.warning("post-meeting memory yielded to higher-priority traffic job=%s", job_id)
                    return
                result = subprocess.run(
                    [sys.executable, "-m", "worker.local_completion"],
                    input=json.dumps({"task": "post_meeting_memory", "inline": payload_inline}, ensure_ascii=False),
                    text=True, encoding="utf-8",
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    cwd="/tmp", env=env,
                    timeout=max(15.0, float(timeout_seconds)),
                )
            reason = fallback_reason_from_stderr(getattr(result, "stderr", None))
            if fallback_eligible and reason is not None:
                if reason == "rate_limit":
                    provider_gate.note_rate_limit(provider_scope, 3.0)
                log.warning(
                    "post-meeting memory external provider failed job=%s reason=%s; falling back to Amazon Bedrock",
                    job_id, reason,
                )
                fallback_extra = {k: v for k, v in extra_env.items() if k != "GEMINI_API_KEY"}
                fallback_env = _build_subprocess_env(None, extra=fallback_extra)
                result = subprocess.run(
                    [sys.executable, "-m", "worker.local_completion"],
                    input=json.dumps({"task": "post_meeting_memory", "inline": payload_inline}, ensure_ascii=False),
                    text=True, encoding="utf-8",
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    cwd="/tmp", env=fallback_env,
                    timeout=max(15.0, float(timeout_seconds)),
                )
            if result.returncode:
                log.warning(
                    "post-meeting memory subprocess failed job=%s meeting_id=%s rc=%s err=%s",
                    job_id, meeting_id, result.returncode, _stderr_tail(getattr(result, "stderr", None)),
                )
                return
            try:
                envelope = json.loads(result.stdout or "{}")
            except ValueError:
                envelope = {}
            written = int(envelope.get("memories_written") or 0) if isinstance(envelope, dict) else 0
            keys = list(envelope.get("memory_keys") or []) if isinstance(envelope, dict) else []
            ok = bool(envelope.get("ok")) if isinstance(envelope, dict) else False
            log.info(
                "post_meeting_memory finished owner=%s meeting_id=%s ok=%s memories_written=%d keys=%s err=%s",
                owner, meeting_id, ok, written, keys,
                (envelope.get("error") if isinstance(envelope, dict) else None),
            )
            if written > 0 and s3_post_push is not None:
                try:
                    s3_post_push()
                except Exception:  # noqa: BLE001
                    log.exception("post-meeting memory S3 push failed for owner=%s meeting_id=%s", owner, meeting_id)
        except subprocess.TimeoutExpired:
            log.warning("post-meeting memory timed out job=%s meeting_id=%s", job_id, meeting_id)
        except Exception:  # noqa: BLE001
            log.exception("post-meeting memory crashed job=%s meeting_id=%s", job_id, meeting_id)
        finally:
            _background_slots.release()

    threading.Thread(target=_run, daemon=True, name=f"bg-{job_id[:28]}").start()
    return job_id


def dispatch_background_meeting_job(
    *,
    task: str,
    unit_id: str,
    owner: str,
    inline: str,
    redis_url: str,
    workspace_path: str,
    out_topic: str,
    model_env: dict[str, str] | None = None,
    s3_sync_owner: Callable[[], None] | None = None,
    timeout_seconds: float = 120.0,
) -> str:
    """Run a trusted tool-less background meeting job (canonical_notes / meeting_state) asynchronously."""
    if task not in _BACKGROUND_TASKS:
        raise ValueError(f"Unsupported background meeting task: {task}")
    extra_env = {
        "REDIS_URL": redis_url,
        "TINA_OWNER": owner,
        "TINA_WORKSPACE_PATH": workspace_path,
        "TINA_UNIT_OUT_TOPIC": out_topic,
    }
    fallback_eligible = can_fallback_to_bedrock(model_env)
    env = _build_subprocess_env(
        model_env,
        extra={**extra_env, **({"TINA_ALLOW_FALLBACK_RETRY": "1"} if fallback_eligible else {})},
    )

    def _run() -> None:
        if not _background_slots.acquire(timeout=30.0):
            log.warning("background meeting completion busy; dropping task=%s unit=%s", task, unit_id)
            return
        try:
            if s3_sync_owner is not None:
                try:
                    s3_sync_owner()
                except Exception:  # noqa: BLE001 — fall soft to default meeting config
                    log.warning("background S3 workspace hydration skipped for owner=%s", owner)
            provider_gate = default_provider_gate()
            provider_scope = provider_scope_from_env(env)
            with provider_gate.slot(provider_scope, PRIORITY_NOTES, timeout=15.0) as got_host:
                if not got_host:
                    log.warning("background meeting job yielded to higher-priority host traffic task=%s unit=%s", task, unit_id)
                    return
                result = subprocess.run(
                    [sys.executable, "-m", "worker.local_completion"],
                    input=json.dumps({"task": task, "inline": inline}, ensure_ascii=False),
                    text=True, encoding="utf-8",
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    cwd="/tmp", env=env,
                    timeout=max(5.0, float(timeout_seconds)),
                )
            if result.returncode and fallback_eligible:
                reason = fallback_reason_from_stderr(getattr(result, "stderr", None))
                if reason == "rate_limit":
                    provider_gate.note_rate_limit(provider_scope, 3.0)
                if reason is not None:
                    log.warning(
                        "background meeting job external provider failed task=%s unit=%s reason=%s; falling back to Amazon Bedrock",
                        task, unit_id, reason,
                    )
                    fallback_extra = dict(extra_env)
                    if task == "meeting_state":
                        default_state_model = (
                            os.environ.get("TINA_STATE_FAST_MODEL")
                            or os.environ.get("TINA_LLM_MODEL")
                            or ""
                        ).strip()
                        if default_state_model:
                            fallback_extra["TINA_FALLBACK_MODEL"] = default_state_model
                    fallback_env = _build_subprocess_env(None, extra=fallback_extra)
                    result = subprocess.run(
                        [sys.executable, "-m", "worker.local_completion"],
                        input=json.dumps({"task": task, "inline": inline}, ensure_ascii=False),
                        text=True, encoding="utf-8",
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                        cwd="/tmp", env=fallback_env,
                        timeout=max(5.0, float(timeout_seconds)),
                    )
            if result.returncode:
                log.warning("background meeting job failed task=%s unit=%s rc=%s err=%s",
                            task, unit_id, result.returncode, _stderr_tail(getattr(result, "stderr", None)))
        except subprocess.TimeoutExpired:
            log.warning("background meeting job timed out task=%s unit=%s", task, unit_id)
        except Exception:  # noqa: BLE001
            log.exception("background meeting job crashed task=%s unit=%s", task, unit_id)
        finally:
            _background_slots.release()

    threading.Thread(target=_run, daemon=True, name=f"bg-{task}-{unit_id[:24]}").start()
    return unit_id


def complete(
    *,
    task: str,
    inline: str,
    session_id: str,
    label: str,
    timeout_seconds: float = 60.0,
    model_env: dict[str, str] | None = None,
) -> str:
    if task not in _SUPPORTED_TASKS:
        raise HTTPException(400, f"Unsupported completion task: {task}")
    # Cicada-inspired priority gate: live translate/polish wait briefly and jump ahead of queued
    # background notes/recap/discussion tasks; lower-priority jobs fail fast if the pool is full.
    gate = local_pool_gate()
    priority = PRIORITY_TRANSLATE if task in ("translate", "polish") else PRIORITY_NOTES
    wait_timeout = 8.0 if priority == PRIORITY_TRANSLATE else 0.0
    if not gate.acquire("local-pool", priority, timeout=wait_timeout):
        raise HTTPException(429, f"{label} is busy; retry shortly")
    env = _build_subprocess_env(model_env, extra={"TINA_CHAT_SESSION": session_id})
    provider_gate = default_provider_gate()
    provider_scope = provider_scope_from_env(env)
    fallback_eligible = can_fallback_to_bedrock(model_env)
    payload_json = json.dumps({"task": task, "inline": inline}, ensure_ascii=False)
    try:
        with provider_gate.slot(provider_scope, priority, timeout=10.0) as got_host:
            if not got_host:
                raise HTTPException(429, f"{label} is busy; retry shortly")
            result = subprocess.run(
                [sys.executable, "-m", "worker.local_completion"],
                input=payload_json,
                text=True, encoding="utf-8",
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                cwd="/tmp", env=env,
                timeout=max(1.0, float(timeout_seconds)),
            )
        if fallback_eligible:
            reason = fallback_reason_from_stderr(getattr(result, "stderr", None))
            envelope_err = None
            has_text = False
            if result.returncode == 0 and result.stdout:
                try:
                    parsed = json.loads(result.stdout)
                    if isinstance(parsed, dict):
                        if parsed.get("translation_error") in ("auth", "rate_limit"):
                            envelope_err = parsed["translation_error"]
                        has_text = isinstance(parsed.get("text"), str) and bool(parsed["text"].strip())
                except ValueError:
                    pass
            fallback_reason = reason or envelope_err
            if fallback_reason == "rate_limit":
                provider_gate.note_rate_limit(provider_scope, 3.0)
            if fallback_reason is not None and (
                result.returncode
                or not result.stdout
                or envelope_err is not None
                or not has_text
            ):
                log.warning(
                    "local completion external provider failed task=%s reason=%s; falling back to Amazon Bedrock",
                    task, fallback_reason,
                )
                fallback_env = _build_subprocess_env(None, extra={"TINA_CHAT_SESSION": session_id})
                result = subprocess.run(
                    [sys.executable, "-m", "worker.local_completion"],
                    input=payload_json,
                    text=True, encoding="utf-8",
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    cwd="/tmp", env=fallback_env,
                    timeout=max(1.0, float(timeout_seconds)),
                )
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(504, f"{label} timed out") from exc
    finally:
        gate.release("local-pool")
    if result.returncode or not result.stdout:
        log.warning("local completion failed task=%s returncode=%s err=%s",
                    task, result.returncode, _stderr_tail(getattr(result, "stderr", None)))
        raise HTTPException(502, f"{label} is unavailable")
    try:
        envelope = json.loads(result.stdout)
    except ValueError as exc:
        log.warning("local completion emitted invalid envelope task=%s", task)
        raise HTTPException(502, f"{label} is unavailable") from exc
    if not isinstance(envelope, dict):
        raise HTTPException(502, f"{label} is unavailable")
    if task == "translate" and envelope.get("translation_error"):
        from shared.translation_text import TRANSLATION_FAILURE_STATUS
        code = envelope["translation_error"]
        status = TRANSLATION_FAILURE_STATUS.get(code, 503) if isinstance(code, str) else 503
        raise HTTPException(status_code=status, detail="Live translation could not complete")
    text = envelope.get("text")
    if not isinstance(text, str):
        raise HTTPException(502, f"{label} is unavailable")
    if len(text) > _MAX_OUTPUT_CHARS:
        raise HTTPException(502, f"{label} returned too much text")
    if task == "translate" and not envelope.get("complete"):
        raise HTTPException(502, "Live translation could not complete")
    if not text.strip():
        raise HTTPException(502, f"{label} returned no usable text")
    return text
