"""dispatch.py — the unit dispatcher: turn a ``unit.v1`` DISPATCH into a runtime.v1 agent container.

Every trigger source (chat *now*, scheduled, event, transcription) funnels through ONE
``Dispatcher.dispatch``. It mints the per-dispatch identity token (``IdentityPort``), derives the
workload id + the output Stream, builds the worker ``env``, and asks the **Runtime** to spawn an
ISOLATED container. Agents **never** run in the control plane — isolation is the enforcement of the
governance, so there is no in-process path. Quota keys on the PERSON (``TINA_OWNER`` = subject).

The runtime kernel runs ``profile`` + ``env`` opaquely; the worker reads its env (mounted workspaces,
the minted token, ``REDIS_URL`` + the ``unit:<id>:in/out`` topics, the ``start``) and runs the turn.
"""
from __future__ import annotations

import json
import hashlib
import hmac
import logging
import os
import threading
import time
import uuid
from contextlib import contextmanager, nullcontext
from typing import Any, Callable, Optional

import contracts
from control_plane.workspace_attach import active_workspaces, shared_active_mounts
from control_plane.workspace_purpose import read_purpose
from control_plane.system_mounts import GLOBAL_SLUG, SYSTEM_SLUG, global_mount, pilot_allows, system_mount
from shared.config import Settings
from shared.ports import IdentityPort, RuntimePort
from shared.units import (
    CANONICAL_NOTES_PREFIX, chat_session, dispatch_id, input_topic, is_dictation_polish,
    is_dictation_translate, is_live_lookup_internal, is_live_lookup_web,
    is_meeting_knowledge, is_discussion_review, is_private_transcript_job, output_topic,
)
from pathlib import Path


class ModelConfigRefreshError(RuntimeError):
    def __init__(self, message: str, status: int = 503):
        super().__init__(message)
        self.status = status

logger = logging.getLogger("agent_api.dispatch")


def build_active_set(settings: Settings, subject: str, memberships: Optional[list[dict]] = None) -> list[dict]:
    """The subject's NORMAL active workspaces (the MIDDLE tier of the stack — WP-A1.1/A2.1): one entry
    per ACTIVE workspace in the additive set. Each entry: ``{slug, path, role, write, primary}`` with
    ``path`` the ABSOLUTE container path under the bound store root (the private baseline at the legacy
    ``<root>/<subject>``; every other active member in its store slot ``<root>/.attached/<subject>/<slug>``).

    Deterministic (primary first), generalizes to N mounts. A subject with no activated extras yields
    exactly the private baseline — identical to today's single-workspace behavior.

    ``memberships`` (Lane A) = the subject's ``users.data.memberships[]`` index (the dispatcher resolves it
    once and passes the data in). When present, the SHARED workspaces the subject is a member of are
    appended after their private set, WRITABLE per the member's role (contributor/owner → rw, viewer → ro).
    NOTE: concurrent shared writes are not yet serialized (Lane W) — sequential attributed writes work
    (author = principal, via the per-mount commit path); true concurrency-safety lands with the writer.

    Fails SOFT: any error resolving the on-disk set (a never-seeded subject, a store hiccup) falls back to
    the lone private-baseline mount so a dispatch never dies on mount resolution."""
    root = settings.workspaces_dir
    try:
        mounts = active_workspaces(root, subject)
    except Exception:  # noqa: BLE001 — mount resolution must never break a dispatch; fall back to the baseline
        logger.warning("active-set resolution failed for subject=%s — mounting the private baseline only", subject)
        mounts = None
    if mounts is None:
        # Resolution ERROR → safe fallback to the lone baseline (a dispatch never dies with no home on a hiccup).
        private = [{"slug": subject, "path": f"{root}/{subject}", "role": "private", "write": True, "primary": True}]
    else:
        # A resolved-but-EMPTY set is intentional (the subject switched their baseline OFF and has no other
        # private workspace active) — respect it; the turn simply carries no private mount. NOT the error path.
        private = [
            {"slug": m.slug, "path": m.path, "role": m.role, "write": m.write, "primary": m.primary,
             "purpose": read_purpose(m.path)}
            for m in mounts
        ]
    if not memberships:
        return private
    # Lane A: append the shared workspaces the subject is a member of — WRITABLE per role (contributor/owner
    # write; viewer read-only). A shared-mount hiccup must never break the dispatch → fall soft.
    try:
        shared = shared_active_mounts(root, subject, memberships)
    except Exception:  # noqa: BLE001
        logger.warning("shared-mount resolution failed for subject=%s — mounting private workspaces only", subject)
        shared = []
    return private + [
        {"slug": s.slug, "path": s.path, "role": s.role, "write": s.write, "primary": False,
         "purpose": read_purpose(s.path)}
        for s in shared
    ]


def build_mount_set(settings: Settings, subject: str, memberships: Optional[list[dict]] = None) -> list[dict]:
    """The full THREE-TIER mount STACK (AMENDMENT 4) the worker materializes — an ORDERED LIST, never
    special-cased slots, so it generalizes uniformly across all three runtime backends:

      1. ``_global``  GLOBAL SYSTEM  — platform-owned, READ-ONLY, ALWAYS mounted (when configured +
                      present; absent → skipped + logged). Behaviour/skills/tools. Agents never write it.
      2. active set   NORMAL private + shared workspaces — READ-WRITE (the additive set, WP-A2.1).
      3. ``_system``  PRIVATE SYSTEM — per-user, READ-WRITE, ALWAYS mounted. Create-if-absent (thin
                      template). Chats migrate here in a later WP.

    Order: ``[_global?, *active, _system]``. ``_global`` (RO) and ``_system`` (RW) are ALWAYS present
    (barring an unconfigured/absent _global); the normal active workspaces sit between them. Both system
    tiers fail SOFT into the active set so a dispatch never dies on system-mount resolution — but a
    system-tier failure is LOGGED loudly (it degrades the model's base behaviour / private memory)."""
    active = build_active_set(settings, subject, memberships)
    stack: list[dict] = []

    # Tier 1 — GLOBAL SYSTEM (read-only), when configured + present. Absent → skip (the stack still runs).
    try:
        g = global_mount(settings, settings.workspaces_dir)
        if g is not None:
            stack.append(g)
    except Exception:  # noqa: BLE001 — a bad _global must never break a dispatch; run without it
        logger.warning("global-system (_global) mount resolution failed — running the turn without it")

    # Tier 2 — the NORMAL active set (private baseline + activated extras).
    stack.extend(active)

    # Tier 3 — PRIVATE SYSTEM (read-write), always present (create-if-absent). A failure here degrades the
    # user's durable private-system memory — log loudly but never abort the dispatch.
    try:
        stack.append(system_mount(settings.workspaces_dir, subject))
    except Exception:  # noqa: BLE001
        logger.warning("private-system (_system) mount resolution failed for subject=%s — running without it", subject)

    return stack

# ── model-auth passthrough (the k8s/helm credential seam) ────────────────────
# The worker needs a MODEL credential, and delivery used to differ by substrate: the docker backend
# brokers creds itself (the HOST_CLAUDE_CREDENTIALS bind-mount + copying ANTHROPIC_*/TINA_LLM_* from
# the runtime service env), but the k8s and process backends deliver ONLY this spec env — so a helm
# worker booted with no credential at all (claude CLI: "Not logged in" → chat "Model inference
# error"). agent-api therefore stamps an EXPLICIT allowlist from its own environment into every
# dispatch, making credential delivery uniform across backends. Never blanket-forward env (P14/P15):
# each entry is a var a core/agent/llm adapter (or the claude CLI itself) actually reads.
MODEL_AUTH_ENV_ALLOWLIST = (
    "CLAUDE_CODE_OAUTH_TOKEN",  # claude CLI subscription OAuth — the env twin of the docker credentials mount
    "ANTHROPIC_API_KEY",        # claude CLI + the llm/ completion adapters (last-resort fallback)
    "ANTHROPIC_AUTH_TOKEN",     # claude CLI gateway/OpenRouter token; llm/ adapters fall back to it
    "ANTHROPIC_BASE_URL",       # claude CLI gateway endpoint; openai_compat base-url fallback
    "TINA_LLM_API_KEY",         # llm/ completion adapters' first-class credential (deliberately no Settings field)
    "TINA_LLM_BASE_URL",        # llm/ completion adapters' first-class endpoint (pairs with the key above)
    "OPENAI_API_KEY",           # OpenAI Responses API (provider-specific)
    "ACCESS_TOKEN",             # short-lived Sign in with ChatGPT access token for OpenAI Responses
    "TINA_CODEX_AUTH_MODE",     # OpenAI API key, Groq, or ChatGPT plan auth discriminator
    "GEMINI_API_KEY",           # Google Gemini API key (forwarded only to unified/gemini workers)
    "LANGFUSE_PUBLIC_KEY",      # Optional Langfuse public key for unified metadata-only spans
    "LANGFUSE_SECRET_KEY",      # Optional Langfuse secret key for unified metadata-only spans
    "LANGFUSE_BASE_URL",        # Optional Langfuse HTTPS base URL
    "LANGFUSE_HOST",            # Optional Langfuse HTTPS host alias
    "TINA_TELEMETRY_LOG",       # Optional structured span logging toggle (1/true)
    "OTEL_EXPORTER_OTLP_ENDPOINT",         # Optional standard OTLP trace endpoint (HTTPS or local ADOT sidecar)
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",  # Optional standard OTLP traces endpoint override
    "OTEL_EXPORTER_OTLP_HEADERS",          # Optional OTLP auth headers (scrubbed from subprocesses & spans)
    "OTEL_SERVICE_NAME",                   # Optional OTel service name override
    "TINA_STRANDS_MULTIAGENT",             # Phase 2 Strands multi-agent toggle (0/1)
    "TINA_STRANDS_DECIDER",                # Step 3 Strands topology decider mode (heuristic|hybrid|llm|off)
    "TINA_SUBAGENT_MODEL",                 # Optional lighter model ID for Phase 2 Strands sub-agents
    "TINA_MULTIAGENT_MAX_TOKENS",          # Optional per-turn token cap for Phase 2 Strands multi-agent runs
    "TINA_STRANDS_PARALLEL_TOOLS",         # Optional kill-switch (0) for concurrent read-only tool batches
    "TINA_STRANDS_MAX_TOOL_CONCURRENCY",   # Optional max concurrent read-only tool calls per batch (1..8)
    "TINA_STRANDS_CONTEXT_COMPRESSION",    # Optional kill-switch (0) for ContextManager + L1 Archive
    "TINA_STRANDS_COMPRESSION_THRESHOLD",  # Optional proactive context-window compression trigger ratio
    "TINA_STRANDS_CONTEXT_WINDOW",         # Optional model context-window token override for compression
    "TINA_STRANDS_MEMORY",                 # Long-term user/workspace memory mode (inject|on|full|off)
    "TINA_STRANDS_BACKGROUND_TASKS",       # Strands background_tasks mode (in_turn|cross_turn|off)
    "TINA_STRANDS_TODOS",                  # Opt-in hardened Strands Todos checklist plugin (on|off)
    "TINA_STRANDS_SKILLS",                 # Opt-in static Strands AgentSkills playbooks (on|off)
)


def _has_workspace_byo_model(cfg: dict, *, subject: str = "") -> bool:
    mode = (cfg.get("mode") or "").strip()
    if mode == "custom":
        return bool((cfg.get("base_url") or "").strip())
    if mode in {"openai-api", "groq", "deepseek", "gemini", "antigravity", "anthropic"}:
        return bool((cfg.get("api_key") or "").strip())
    if mode == "openai-subscription":
        if not subject:
            return True
        from control_plane.openai_auth import profile_status
        return bool(profile_status(subject).get("connected"))
    if mode == "bedrock":
        # Keyless Nova is handled solely by the dedicated Nova chat lane (workspace_uses_nova);
        # scheduled/live-meeting turns and non-Nova owners fall back to built-in Bedrock Sonnet.
        if not (cfg.get("api_key") or "").strip() and (cfg.get("model") or "").strip() == WORKSPACE_NOVA_MODEL:
            return False
        return True
    if mode == "subscription" and bool((os.environ.get("CLAUDE_CODE_OAUTH_TOKEN") or "").strip()):
        return True
    return False


def _s3_workspace_enabled(subject: str) -> bool:
    if (os.getenv("TINA_WORKSPACE_STORAGE") or "").strip().lower() != "s3":
        return False
    users = (os.getenv("TINA_S3_WORKSPACE_USERS") or "*").strip()
    return pilot_allows(subject, users)


WORKSPACE_NOVA_MODEL = "amazon.nova-lite-v1:0"
WORKSPACE_BEDROCK_SONNET_MODEL = "us.anthropic.claude-sonnet-4-6"
BUILTIN_BEDROCK_MODELS = frozenset({WORKSPACE_NOVA_MODEL, WORKSPACE_BEDROCK_SONNET_MODEL})


def builtin_bedrock_model(config: dict | None) -> str:
    """Return the selected built-in Bedrock model when mode is deployment default ('')."""
    if not isinstance(config, dict) or (config.get("mode") or "").strip():
        return ""
    chosen = (config.get("model") or "").strip()
    return chosen if chosen in BUILTIN_BEDROCK_MODELS else ""


def workspace_uses_nova(subject: str, config: dict) -> bool:
    owner_env = os.getenv("TINA_WORKSPACE_BEDROCK_OWNER", "")
    if not pilot_allows(subject, owner_env) or not pilot_allows(subject) or not _s3_workspace_enabled(subject):
        return False
    mode = (config.get("mode") or "").strip()
    chosen_model = (config.get("model") or "").strip()
    if mode == "bedrock" and chosen_model == WORKSPACE_NOVA_MODEL and not config.get("api_key"):
        return True
    if not mode:
        if chosen_model == WORKSPACE_NOVA_MODEL:
            return True
        if chosen_model == WORKSPACE_BEDROCK_SONNET_MODEL:
            return False
    from control_plane.aws_voice_chatgpt import workspace_connected
    return not mode and not workspace_connected(subject)


def _apply_workspace_bedrock_defaults(env: dict[str, str], *, region: str = "", model: str = "",
                                      meeting_model: str = "", allowlist: str = "") -> None:
    resolved_region = (region or os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1").strip()
    default_model = (os.environ.get("TINA_WORKSPACE_BEDROCK_MODEL") or "us.anthropic.claude-sonnet-4-6").strip()
    target = (model if model and _allowlisted(model, allowlist) else "") or default_model
    env["TINA_RUNNER"] = "strands" if _strands_enabled_for_mode("bedrock") else "unified"
    env["TINA_UNIFIED_DIALECT"] = "bedrock"
    env["CLAUDE_CODE_USE_BEDROCK"] = "1"
    env["TINA_CODEX_AUTH_MODE"] = ""
    env["TINA_LLM_PROVIDER"] = "bedrock-converse"
    env["AWS_REGION"] = resolved_region
    env["AWS_DEFAULT_REGION"] = resolved_region
    env["TINA_AGENT_MODEL"] = target
    env["TINA_LLM_MODEL"] = target
    env["TINA_MEETING_MODEL"] = meeting_model if meeting_model and _allowlisted(meeting_model, allowlist) else target
    for alias in ("ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL",
                  "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"):
        env[alias] = target
    for key_name in ("AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY",
                     "AWS_SESSION_TOKEN", "AWS_PROFILE", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY",
                     "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "ACCESS_TOKEN"):
        env[key_name] = ""


def _allowlisted(model: str, allowlist: str) -> bool:
    """The operator's model gate (``TINA_MODEL_ALLOWLIST``, comma-separated): empty = anything goes."""
    allowed = {m.strip() for m in allowlist.split(",") if m.strip()}
    return not allowed or model in allowed


_UNIFIED_DIALECT_BY_MODE: dict[str, str] = {
    "groq": "openai-compat",
    "custom": "openai-compat",
    "gemini": "gemini",
    "antigravity": "gemini",
    "deepseek": "anthropic",
    "bedrock": "bedrock",
    "anthropic": "anthropic",
    "openai-api": "openai-responses",
    "openai-subscription": "openai-responses",
}


_STRANDS_DISABLE_VALUES = frozenset({"0", "false", "no", "off", "none", "disabled", "unified"})


def _strands_enabled_for_mode(mode: str) -> bool:
    """Default-on rollout gate & instant kill-switch ``TINA_STRANDS_PROVIDERS``.

    - Empty/unset, ``*``, ``all``, ``1``, ``true``, ``yes``, ``on`` -> route onto ``TINA_RUNNER=strands`` (default).
    - ``none``, ``0``, ``false``, ``off``, ``disabled``, ``unified`` -> instant kill-switch back to ``unified``.
    - Comma-separated allowlist (e.g. ``bedrock,gemini``) -> ``strands`` only for listed modes/dialects.
    """
    raw = (os.environ.get("TINA_STRANDS_PROVIDERS") or "").strip().lower()
    if not raw or raw in ("*", "all", "1", "true", "yes", "on"):
        return True
    if raw in _STRANDS_DISABLE_VALUES:
        return False
    tokens = {tok.strip() for tok in raw.split(",") if tok.strip()}
    if "*" in tokens or "all" in tokens:
        return True
    if tokens.issubset(_STRANDS_DISABLE_VALUES):
        return False
    norm = mode.strip().lower()
    dialect = _UNIFIED_DIALECT_BY_MODE.get(norm, "")
    return norm in tokens or (bool(dialect) and dialect in tokens)


def _enable_unified(env: dict[str, str], mode: str) -> None:
    """Route ``mode`` onto ``TINA_RUNNER=strands`` (default) or ``unified`` when disabled via kill-switch."""
    env["TINA_RUNNER"] = "strands" if _strands_enabled_for_mode(mode) else "unified"
    env["TINA_UNIFIED_DIALECT"] = _UNIFIED_DIALECT_BY_MODE[mode.strip().lower()]


def overlay_model_config(env: dict[str, str], config: dict, *, allowlist: str = "",
                         subject: str = "") -> None:
    """Overlay the subject's effective model config (Settings → Models: user pref > platform
    setting, resolved by admin-api) onto the dispatch env — field-by-field over the deployment
    env defaults, which stay the bottom fallback for anything unset.

    ``mode: custom`` points BOTH call shapes at the supplied OpenAI-compatible gateway
    (e.g. LiteLLM/OpenRouter/Ollama): the unified harness (``openai-compat`` dialect) and the
    completion adapters via ``TINA_LLM_PROVIDER=openai-compat`` + ``TINA_LLM_BASE_URL``/``TINA_LLM_API_KEY``.
    ``mode: subscription`` keeps the deployment's mounted Claude Code subscription credentials on
    ``claude-code``.

    Dispatch-stamped values WIN downstream (the runtime copies its own env only for keys absent
    here — docker_backend's ``key not in spawn_env``). Models are gated by the operator's
    allowlist: a non-allowlisted model is DROPPED (deployment default applies), never an error —
    a stale pref must not brick a turn."""
    mode = (config.get("mode") or "").strip()
    prev_bedrock = (
        env.get("CLAUDE_CODE_USE_BEDROCK") == "1"
        or (env.get("TINA_LLM_PROVIDER") or "").strip() == "bedrock-converse"
    )
    env["TINA_AGENT_EFFORT"] = ""  # Auto for every provider, including legacy stored pins.
    if mode:
        env["TINA_UNIFIED_DIALECT"] = ""
    # Vendor routing must never survive switching back from Bedrock.
    if mode:
        env["CLAUDE_CODE_USE_BEDROCK"] = "1" if mode == "bedrock" else ""
    model = (config.get("model") or "").strip()
    if model and _allowlisted(model, allowlist):
        env["TINA_AGENT_MODEL"] = model     # harness turns (chat/docs/routines)
        if mode != "antigravity":
            env["TINA_LLM_MODEL"] = model   # completion beats' default (meeting_model beats it)
    elif model:
        logger.warning("model %r not in TINA_MODEL_ALLOWLIST — using deployment default", model)
    meeting_model = (config.get("meeting_model") or "").strip()
    if mode != "antigravity" and meeting_model and _allowlisted(meeting_model, allowlist):
        env["TINA_MEETING_MODEL"] = meeting_model
    elif mode != "antigravity" and meeting_model:
        logger.warning("meeting model %r not in TINA_MODEL_ALLOWLIST — using deployment default",
                       meeting_model)
    if mode and mode != "antigravity":
        env["GEMINI_API_KEY"] = ""
    if mode in ("groq", "deepseek", "gemini"):
        # Each API provider owns its endpoint/key/model defaults. Explicit empty values stop
        # Runtime from restoring another provider's secrets or a deployment model.
        key = (config.get("api_key") or "").strip()
        default_model = {"groq": "openai/gpt-oss-20b", "deepseek": "deepseek-flash",
                         "gemini": "gemini-3.8-flash"}[mode]
        _enable_unified(env, mode)
        env["TINA_CODEX_AUTH_MODE"] = "groq" if mode == "groq" else ""
        env["TINA_LLM_PROVIDER"] = "openai-compat"
        env["TINA_LLM_BASE_URL"] = {
            "groq": "https://api.groq.com/openai/v1", "deepseek": "https://api.deepseek.com",
            "gemini": "https://generativelanguage.googleapis.com/v1beta/openai",
        }[mode]
        env["TINA_LLM_API_KEY"] = key
        for other_key in (
            "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "ACCESS_TOKEN",
            "AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY",
            "AWS_SESSION_TOKEN", "AWS_PROFILE",
        ):
            env[other_key] = ""
        target = model or default_model
        target = target if _allowlisted(target, allowlist) else ""
        env["TINA_AGENT_MODEL"] = target
        env["TINA_LLM_MODEL"] = target
        # Do not let an unrelated deployment's meeting model leak across the provider boundary.
        env["TINA_MEETING_MODEL"] = (
            meeting_model if meeting_model and _allowlisted(meeting_model, allowlist) else target
        )
        if mode == "deepseek":
            env["ANTHROPIC_BASE_URL"] = "https://api.deepseek.com/anthropic"
            env["ANTHROPIC_AUTH_TOKEN"] = key
            for alias in ("ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL",
                          "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"):
                env[alias] = target
        elif mode == "gemini":
            if not key:
                key = (os.environ.get("GEMINI_API_KEY") or "").strip()
                env["TINA_LLM_API_KEY"] = key
            env["GEMINI_API_KEY"] = key
        return
    if mode == "antigravity":
        # Legacy saved antigravity configs transparently route through unified/gemini (agy CLI retired).
        _enable_unified(env, "antigravity")
        env["TINA_CODEX_AUTH_MODE"] = ""
        key = (config.get("api_key") or os.environ.get("GEMINI_API_KEY") or "").strip()
        env["GEMINI_API_KEY"] = key
        target = (model if model and _allowlisted(model, allowlist) else "") or (
            "gemini-3.8-flash" if _allowlisted("gemini-3.8-flash", allowlist) else ""
        )
        env["TINA_AGENT_MODEL"] = target
        for key_name in (
            "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "ACCESS_TOKEN",
            "AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY",
            "AWS_SESSION_TOKEN", "AWS_PROFILE",
        ):
            env[key_name] = ""
        return
    if mode == "bedrock":
        region = (config.get("region") or os.environ.get("AWS_REGION") or "").strip()
        key = (config.get("api_key") or "").strip()
        if not key:
            key = os.environ.get("AWS_BEARER_TOKEN_BEDROCK", "").strip()
        if region and key:
            base = f"https://bedrock-runtime.{region}.amazonaws.com/anthropic"
            _enable_unified(env, "bedrock")
            env["TINA_CODEX_AUTH_MODE"] = ""
            env["AWS_REGION"] = region
            env["AWS_DEFAULT_REGION"] = region
            env["AWS_BEARER_TOKEN_BEDROCK"] = key
            env["ANTHROPIC_BASE_URL"] = ""
            env["ANTHROPIC_API_KEY"] = ""
            # Native Bedrock uses its own bearer credential; suppress deployment provider auth.
            env["ANTHROPIC_AUTH_TOKEN"] = ""
            for key_name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
                             "AWS_PROFILE", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "ACCESS_TOKEN"):
                env[key_name] = ""
            target = model if model and _allowlisted(model, allowlist) else ""
            env["TINA_AGENT_MODEL"] = target
            env["TINA_LLM_MODEL"] = target
            env["TINA_MEETING_MODEL"] = meeting_model if meeting_model and _allowlisted(meeting_model, allowlist) else target
            for alias in ("ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL",
                          "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"):
                env[alias] = target
            env["TINA_LLM_PROVIDER"] = "anthropic"
            env["TINA_LLM_BASE_URL"] = base
            env["TINA_LLM_API_KEY"] = key
        elif os.getenv("TINA_WORKSPACE_PILOT_USER_IDS"):
            _apply_workspace_bedrock_defaults(
                env, region=region, model=model, meeting_model=meeting_model, allowlist=allowlist,
            )
        return
    if mode in ("openai-api", "openai-subscription"):
        _enable_unified(env, mode)
        env["TINA_CODEX_AUTH_MODE"] = "api-key" if mode == "openai-api" else "chatgpt-plan"
        env["TINA_LLM_PROVIDER"] = "openai-responses"
        env["TINA_LLM_BASE_URL"] = "https://api.openai.com/v1"
        if mode == "openai-api":
            key = (config.get("api_key") or os.environ.get("OPENAI_API_KEY") or "").strip()
            env["OPENAI_API_KEY"] = key
            env["TINA_LLM_API_KEY"] = key
            env["ACCESS_TOKEN"] = ""
            target = model or "gpt-5"
            target = target if _allowlisted(target, allowlist) else ""
            env["TINA_AGENT_MODEL"] = target
            env["TINA_LLM_MODEL"] = target
            default_meeting = meeting_model or ("gpt-5-mini" if (not model or model == "gpt-5") else target)
            env["TINA_MEETING_MODEL"] = (
                default_meeting if default_meeting and _allowlisted(default_meeting, allowlist) else target
            )
        else:
            from control_plane.openai_auth import ChatGPTAuthError, access_token
            try:
                token = access_token(subject)
                env["ACCESS_TOKEN"] = token
                env["TINA_LLM_API_KEY"] = token
            except ChatGPTAuthError:
                env["ACCESS_TOKEN"] = ""
                env["TINA_LLM_API_KEY"] = ""
            env["OPENAI_API_KEY"] = ""
            target = model or "gpt-6-luna"
            target = target if _allowlisted(target, allowlist) else ""
            env["TINA_AGENT_MODEL"] = target
            env["TINA_LLM_MODEL"] = target
            env["TINA_MEETING_MODEL"] = (
                meeting_model if meeting_model and _allowlisted(meeting_model, allowlist) else target
            )
        # Do not carry another provider's credentials into the OpenAI worker.
        for key in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
                    "CLAUDE_CODE_OAUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK",
                    "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE"):
            env[key] = ""
        return
    if mode == "anthropic":
        key = (config.get("api_key") or "").strip()
        if not key:
            return
        _enable_unified(env, "anthropic")
        env["TINA_CODEX_AUTH_MODE"] = ""
        env["ANTHROPIC_API_KEY"] = key
        env["TINA_LLM_PROVIDER"] = "anthropic"
        env["TINA_LLM_BASE_URL"] = ""
        env["TINA_LLM_API_KEY"] = key
        target = model or "claude-sonnet-4-6"
        target = target if _allowlisted(target, allowlist) else ""
        env["TINA_AGENT_MODEL"] = target
        env["TINA_LLM_MODEL"] = target
        env["TINA_MEETING_MODEL"] = (
            meeting_model if meeting_model and _allowlisted(meeting_model, allowlist) else target
        )
        for other_key in ("ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN",
                          "OPENAI_API_KEY", "ACCESS_TOKEN", "AWS_BEARER_TOKEN_BEDROCK",
                          "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE"):
            env[other_key] = ""
        return
    if mode == "subscription":
        env["TINA_RUNNER"] = "claude-code"
        env["TINA_UNIFIED_DIALECT"] = ""
        return
    if mode != "custom":
        return
    base_url = (config.get("base_url") or "").strip()
    api_key = (config.get("api_key") or "").strip()
    if not base_url:
        return  # custom mode without an endpoint is inert — deployment credentials still apply
    _enable_unified(env, "custom")
    env["TINA_CODEX_AUTH_MODE"] = ""
    env["ANTHROPIC_BASE_URL"] = base_url
    env["ANTHROPIC_AUTH_TOKEN"] = api_key
    env["TINA_LLM_PROVIDER"] = "openai-compat"
    env["TINA_LLM_BASE_URL"] = base_url
    env["TINA_LLM_API_KEY"] = api_key
    for other_key in (
        "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "ACCESS_TOKEN",
        "AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN", "AWS_PROFILE",
    ):
        env[other_key] = ""
    target = model if model and _allowlisted(model, allowlist) else ""
    if target:
        env["TINA_AGENT_MODEL"] = target
        env["TINA_LLM_MODEL"] = target
        env["TINA_MEETING_MODEL"] = (
            meeting_model if meeting_model and _allowlisted(meeting_model, allowlist) else target
        )
        for alias in (
            "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL",
            "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        ):
            env[alias] = target
    else:
        # Never leak any platform Bedrock model ID (Nova, cross-region Claude, etc.) into a
        # custom OpenAI-compatible gateway, while preserving non-Bedrock deployment defaults
        # when a stale model pref is allowlist-gated.
        for model_key in ("TINA_AGENT_MODEL", "TINA_LLM_MODEL"):
            if prev_bedrock or (env.get(model_key) or "").strip() in BUILTIN_BEDROCK_MODELS or not model:
                env[model_key] = ""
        if not (meeting_model and _allowlisted(meeting_model, allowlist)):
            if prev_bedrock or (env.get("TINA_MEETING_MODEL") or "").strip() in BUILTIN_BEDROCK_MODELS or not model:
                env["TINA_MEETING_MODEL"] = ""


def worker_cwd(root: str, subject: str, mounts: list[dict]) -> str:
    """The worker's CWD — the workspace it 'lives in', whose ``CLAUDE.md`` auto-loads as project memory.

    Normally the private baseline (the primary mount). But the baseline can be switched OFF, in which case
    it is absent from the mount set — the cwd must then FOLLOW the active set, not stay pinned to the
    disconnected baseline home. Prefer the first writable normal workspace, then a read-only normal
    workspace, then a mounted system tier. Never point at an unmounted baseline."""
    primary = next((m for m in mounts if m.get("primary") and m.get("path")), None)
    if primary:
        return primary["path"]
    normal = next((m for m in mounts if m.get("write") is True
                   and m.get("role") not in ("global", "system") and m.get("path")), None)
    if normal:
        return normal["path"]
    normal = next((m for m in mounts
                   if m.get("role") not in ("global", "system") and m.get("path")), None)
    if normal:
        return normal["path"]
    system = next((m for m in mounts if m.get("role") == "system" and m.get("path")), None)
    if system:
        return system["path"]
    if mounts:
        return mounts[0]["path"]
    raise ValueError(f"no workspace mount for subject {subject} under {root}")


def _meeting_bridge_allowed(invocation: dict) -> bool:
    """Only trusted interactive chat and scheduled workspace turns receive Meeting Bridge access."""
    if invocation.get("trigger") not in ("message", "scheduled"):
        return False
    if is_private_transcript_job(invocation) or is_live_lookup_web(invocation):
        return False
    launcher = str((invocation.get("identity") or {}).get("launcher") or "")
    return launcher.startswith(("user:", "schedule:"))


def build_unit_env(settings: Settings, invocation: dict, *, unit_id: str, token: str,
                   memberships: Optional[list[dict]] = None,
                   model_config: Optional[dict] = None,
                   trusted_live_meeting: bool = False,
                   trusted_canonical_notes: bool = False, trusted_meeting_state: bool = False) -> dict[str, str]:
    """Map a ``unit.v1`` dispatch to the worker's ``runtime.v1`` env (12-factor, P7). The minted token +
    the workspace LIST + the per-dispatch Stream topics travel here; the runtime injects them opaquely."""
    identity = invocation["identity"]
    subject = identity["subject"]
    # The dispatch's personal (rw) workspace folder is mounted at <root>/<subject>; the Runtime binds the
    # backing store (a host path / named volume) at <root>, and the worker works in the subject subdir.
    root = settings.workspaces_dir
    # The ORDERED mount set (WP-A1.1 + WP-A2.1): the private baseline first, then every activated extra.
    # The whole store root is already bound by the runtime, so this is a WORKER-FACING contract (the paths
    # + roles the turn respects), not a per-mount bind — it generalizes uniformly across all three backends.
    mounts = build_mount_set(settings, subject, memberships)
    if not any(grant.get("mode") == "rw" for grant in invocation.get("workspaces", [])):
        mounts = [{**mount, "write": False} for mount in mounts]
    routine_workspace = ((invocation.get('context') or {}).get('ref') or {}).get('uri', '')
    routine_cwd = None
    if invocation.get('trigger') == 'scheduled' and routine_workspace.startswith('workspace://'):
        from urllib.parse import unquote
        slug = unquote(routine_workspace[len('workspace://'):])
        source = next((m for m in mounts if m.get('role') == 'private' and m.get('write')
                       and (m.get('slug') == slug if slug else m.get('path') == str(Path(root) / subject))), None)
        if source is None:
            raise ValueError('Scheduled routine workspace is no longer active')
        routine_cwd = source['path']
    env = {
        "TINA_OWNER": subject,                                    # quota + cred-brokerage axis = the person
        "TINA_LAUNCHER": identity["launcher"],
        "TINA_AGENT_IDENTITY_TOKEN": token,                      # the per-dispatch SIGNED token (minted now; boundary verification lands in Stage 2)
        "TINA_AGENT_EFFORT": "",                                # Auto, never inherit an old manual pin
        "TINA_UNIT_ID": unit_id,
        "TINA_UNIT_TRIGGER": invocation["trigger"],
        "TINA_UNIT_OUT_TOPIC": output_topic(unit_id),
        "TINA_UNIT_IN_TOPIC": input_topic(unit_id),
        "TINA_WORKSPACES": json.dumps(invocation["workspaces"]),  # the granted [{id,mode}] list to mount
        "TINA_UNIT_TOOLS": json.dumps(invocation.get("tools", [])),  # the validated tool.v1 capability names
        "TINA_START": json.dumps(invocation["start"]),            # entrypoint(inline|path) | session(ref)
        "TINA_WORKSPACE_MOUNT_SOURCE": settings.workspace_mount_source,  # host path / named volume (the store backing)
        "TINA_WORKSPACE_MOUNT_TARGET": root,                      # where the Runtime binds it in the container
        "TINA_WORKSPACE_PATH": routine_cwd or worker_cwd(root, subject, mounts),  # always one of the declared mounts
        "TINA_MOUNTS": json.dumps(mounts),                       # the ordered active mount set [{slug,path,role,write,primary}]
        "TINA_WORKSPACE_STORE_URL": settings.workspace_store_url,
        "REDIS_URL": settings.redis_url,
    }
    inv_runner = (invocation.get("runner") or "").strip()
    if inv_runner and inv_runner != "claude-code":
        env["TINA_RUNNER"] = inv_runner
    if trusted_meeting_state:
        from shared.units import MEETING_STATE_PREFIX
        inline = ((invocation.get('start') or {}).get('entrypoint') or {}).get('inline') or ''
        if invocation.get('trigger') != 'transcription' or not inline.startswith(MEETING_STATE_PREFIX):
            raise ValueError('Invalid meeting-state dispatch')
        env['TINA_MEETING_STATE_TRUSTED'] = '1'
    if trusted_canonical_notes:
        inline = ((invocation.get("start") or {}).get("entrypoint") or {}).get("inline")
        if (invocation.get("trigger") != "transcription"
                or not isinstance(inline, str)
                or not inline.startswith(CANONICAL_NOTES_PREFIX)):
            raise ValueError("trusted canonical notes dispatch requires a canonical transcription payload")
        env["TINA_CANONICAL_NOTES_TRUSTED"] = "1"
    if is_dictation_polish(invocation):
        env["TINA_DICTATION_POLISH"] = "1"
    if is_dictation_translate(invocation):
        env["TINA_DICTATION_TRANSLATE"] = "1"
    if is_meeting_knowledge(invocation):
        env['TINA_MEETING_KNOWLEDGE'] = '1'
        # Knowledge jobs receive authorized snapshots; a harness must never see chat workspace mounts.
        env.update(TINA_MOUNTS='[]', TINA_WORKSPACES='[]', TINA_UNIT_TOOLS='[]',
                   TINA_WORKSPACE_PATH='/tmp/tina-meeting-knowledge')
    if is_discussion_review(invocation):
        env['TINA_DISCUSSION_REVIEW'] = '1'
    if is_live_lookup_internal(invocation):
        env["TINA_LIVE_LOOKUP_MODE"] = "internal"
        env["TINA_UNIT_TOOLS"] = "[]"
        env["TINA_MOUNTS"] = json.dumps([{**mount, "write": False} for mount in mounts])
    elif is_live_lookup_web(invocation):
        web_tools = [t for t in invocation.get("tools", []) if t in ("reach.web.search", "reach.web.read")]
        env["TINA_LIVE_LOOKUP_MODE"] = "web"
        env["TINA_MOUNTS"] = "[]"
        env["TINA_WORKSPACES"] = "[]"
        env["TINA_UNIT_TOOLS"] = json.dumps(web_tools)
    # Attribution (D4 / WP-A1.2): the per-mount turn commit is authored by the dispatch PRINCIPAL (the
    # authenticated human whose input drives the turn), committer stays the platform. Until membership/
    # sharing lands (later WPs) the principal IS the subject; a caller that already resolved a distinct
    # principal (TINA_PRINCIPAL_NAME/EMAIL in agent-api's env, or on the invocation identity) wins.
    principal = invocation["identity"].get("principal") or {}
    env["TINA_PRINCIPAL_NAME"] = (
        os.environ.get("TINA_PRINCIPAL_NAME") or principal.get("name") or subject
    )
    env["TINA_PRINCIPAL_EMAIL"] = (
        os.environ.get("TINA_PRINCIPAL_EMAIL") or principal.get("email") or f"{subject}@tina.local"
    )
    if settings.agent_model:
        env["TINA_AGENT_MODEL"] = settings.agent_model
    if settings.meeting_model:
        env["TINA_MEETING_MODEL"] = settings.meeting_model
    # llm-module dials (non-secret): completion provider + deployment-default model + the optional
    # operator model gate. The SECRETS (TINA_LLM_API_KEY/BASE_URL) are brokered by the runtime.
    if settings.llm_provider:
        env["TINA_LLM_PROVIDER"] = settings.llm_provider
    if settings.llm_model:
        env["TINA_LLM_MODEL"] = settings.llm_model
    if settings.model_allowlist:
        env["TINA_MODEL_ALLOWLIST"] = settings.model_allowlist
    # Settings → Models (per-user/platform config from admin-api) beats the deployment env
    # defaults stamped above, field-by-field; anything it leaves unset falls through unchanged.
    if model_config:
        overlay_model_config(env, model_config, allowlist=settings.model_allowlist, subject=subject)
    # The chat conversation thread (default "main") — the worker namespaces its continuity session file
    # by this so multiple threads coexist in the one user workspace. Meeting/digest paths ignore it.
    if invocation["trigger"] == "message":
        env["TINA_CHAT_SESSION"] = chat_session(invocation)
        # The warm-serve window: how long the worker keeps serving unit:<id>:in after its last turn.
        # The engine's own default is a tight 120s; chat stamps the (longer) configured window so a
        # follow-up message lands on the WARM worker (no container/CLI cold start).
        env["TINA_IDLE_TIMEOUT_SEC"] = str(settings.chat_idle_timeout_sec)
    # A live meeting dispatch consumes the meeting's transcript.v1 Stream (the meetings⊥agent seam).
    ctx = invocation.get("context") or {}
    meeting = ctx.get("meeting") if ctx.get("kind") == "meeting" else None
    if (trusted_live_meeting and invocation["trigger"] == "transcription"
            and meeting and meeting.get("meeting_id")):
        # P0 (cross-tenant leak fix): the transcript carrier keys on the meetings-domain ROW id
        # (``numeric_meeting_id`` — unique per meeting run), NOT the native meeting id. The native id
        # is NOT unique: it collides across DIFFERENT users of the same meeting link (a shared
        # ``tc:meeting:{native}`` LEAKED one tenant's transcript to another) AND across ONE user's
        # repeated rows (wrong-row hydration). ``meeting['meeting_id']`` is the routing key the watcher
        # froze (the native id today); the row id rides SEPARATELY as ``numeric_meeting_id``. Key the
        # carrier by the row id when known, falling back to the routing key only for a meeting that
        # never resolved a row id (surfaced under its own key, still isolated per that key).
        row_id = meeting.get("numeric_meeting_id") or meeting["meeting_id"]
        env["TINA_TRANSCRIPT_STREAM"] = f"tc:meeting:{row_id}"
        env["TINA_IDLE_TIMEOUT_SEC"] = str(settings.meeting_idle_timeout_sec)
        # Carry the meeting facts the post-meeting WRITE turn stamps into the kg entity frontmatter.
        # TINA_MEETING_ID is the human-readable NATIVE id (nuance #1: the readable kg doc name
        # ``kg/entities/meeting/{native}.md`` must survive even though the carriers key by row id).
        # The watcher now routes by the ROW id (``meeting_id`` == row id) and carries the native
        # SEPARATELY as ``native_id`` for display; older callers (``/api/meeting/start|process``) still
        # pass the native as ``meeting_id``. Prefer the explicit ``native_id`` hint, falling back to
        # ``meeting_id`` (native there) — never the numeric row id, which is unreadable.
        display_native = meeting.get("native_id") or meeting["meeting_id"]
        env["TINA_MEETING_ID"] = str(display_native)
        if meeting.get("session_uid"):
            env["TINA_MEETING_SESSION_UID"] = str(meeting["session_uid"])
        if meeting.get("platform"):
            env["TINA_MEETING_PLATFORM"] = str(meeting["platform"])
        if meeting.get("transcript_start_id"):
            env["TINA_TRANSCRIPT_START_ID"] = str(meeting["transcript_start_id"])
        if meeting.get("numeric_meeting_id"):
            # The meetings-domain ROW id (unique per meeting run). The worker keys its
            # processed-notes stream AND its transcript-consume stream by it
            # (tc:/proc:meeting:{numeric}) so a re-sent bot on the same native link — or a DIFFERENT
            # tenant on the same link — can never mix/clobber/read another meeting's data. The
            # meeting-api db-writer (which knows its own row ids) drains proc:meeting:{numeric} into the
            # meeting row's data JSONB for durability.
            env["TINA_MEETING_NUMERIC_ID"] = str(meeting["numeric_meeting_id"])
    elif trusted_live_meeting and meeting and meeting.get("native_id"):
        # Chat GROUNDED in a live meeting (cookbook #1): no numeric meeting_id, but the meeting-scoped
        # tool needs the native id + platform to target meetings' published /transcripts. (The
        # serve_meeting path keys on meeting_id above; this is the chat-grounding seam.)
        env["TINA_MEETING_NATIVE_ID"] = str(meeting["native_id"])
        if meeting.get("platform"):
            env["TINA_MEETING_PLATFORM"] = str(meeting["platform"])
    # Model-auth passthrough (see MODEL_AUTH_ENV_ALLOWLIST above): stamp the explicit allowlist from
    # agent-api's own env. Set-and-nonblank only — an unset var stays ABSENT so the worker's
    # preflight/auth taxonomy (llm/errors.py) still reports the actionable missing-credential error
    # and a creds-less CI boot is unaffected. Backends that also broker creds keep the
    # dispatch-stamped value (docker_backend copies a key only when it is NOT already in the spec env).
    for key in MODEL_AUTH_ENV_ALLOWLIST:
        if key == "GEMINI_API_KEY" and not (
            env.get("TINA_RUNNER") in ("unified", "strands") and env.get("TINA_UNIFIED_DIALECT") == "gemini"
        ):
            continue
        value = (os.environ.get(key) or "").strip()
        if value and key not in env:
            env[key] = value
    if value := os.environ.get('TINA_AGENT_REACH_URL', '').strip():
        env['TINA_AGENT_REACH_URL'] = value
    if _meeting_bridge_allowed(invocation) and (self_url := (settings.agent_api_self_url or "").strip()):
        env["TINA_MEETING_BRIDGE_URL"] = self_url.rstrip("/")
    return env


# Internal routing hints that ride on context.meeting but are NOT part of the sealed MeetingRef
# (additionalProperties: false) — stripped before the unit.v1 contract check, like ctx.session.
# ``numeric_meeting_id`` is the meetings-domain ROW id (unique per meeting run, unlike the native
# id a re-sent bot reuses) — the worker keys its transcript/processed streams by it so re-sends (or a
# DIFFERENT tenant on the same link) can never clobber/read another meeting's data. ``native_id`` is
# the human-readable Meet code carried for DISPLAY only (the kg doc name / title); the routing
# ``meeting_id`` is the row id. Both are agent-api internal — the sealed MeetingRef forbids them.
_INTERNAL_MEETING_HINTS = frozenset({"transcript_start_id", "numeric_meeting_id", "native_id"})


def _without_chat_session(invocation: dict) -> dict:
    """A shallow copy with internal routing hints removed for the unit.v1 contract check. Also strips
    ``identity.principal`` — an internal attribution hint (the human editor's display id/email) that
    ``build_unit_env`` reads off the in-memory dispatch, but which the sealed identity schema
    (additionalProperties: false) forbids on the wire."""
    ctx = invocation.get("context")
    identity = invocation.get("identity")
    has_principal = isinstance(identity, dict) and "principal" in identity
    ctx_dict = ctx if isinstance(ctx, dict) else None
    meeting = ctx_dict.get("meeting") if ctx_dict and ctx_dict.get("kind") == "meeting" else None
    needs_clean = has_principal or (ctx_dict is not None and (
        "session" in ctx_dict or (isinstance(meeting, dict) and bool(_INTERNAL_MEETING_HINTS & meeting.keys()))
    ))
    if not needs_clean:
        return invocation
    clean = dict(invocation)
    if has_principal:
        clean["identity"] = {k: v for k, v in identity.items() if k != "principal"}
    if ctx_dict is not None:
        clean_ctx = {k: v for k, v in ctx_dict.items() if k != "session"}
        if isinstance(meeting, dict) and (_INTERNAL_MEETING_HINTS & meeting.keys()):
            clean_ctx["meeting"] = {k: v for k, v in meeting.items() if k not in _INTERNAL_MEETING_HINTS}
        clean["context"] = clean_ctx
    return clean


class Dispatcher:
    """Turns a ``unit.v1`` dispatch into a runtime.v1 agent workload — the one path every trigger funnels
    through. Validates the envelope at the seam (fail loud, P18), mints the token, and spawns."""

    def __init__(self, settings: Settings, runtime: RuntimePort, identity: IdentityPort,
                 membership_index=None, model_config=None, warm_stream=None) -> None:
        self._settings = settings
        self._runtime = runtime
        self._identity = identity
        # Warm delivery (the lost-turn fix): the redis client used to pre-deliver message-trigger
        # prompts to unit:<id>:in and to watch for the worker's turn-accepted ack. Injectable for
        # tests; None → built lazily from settings.redis_url (unreachable redis fails soft into the
        # legacy spawn-only path — a dispatch never dies on the warm seam; retried after 60s).
        self._warm_stream = warm_stream
        self._warm_retry_at = 0.0
        # Lane A: the derived memberships index (users.data.memberships[]). Used to resolve, per dispatch,
        # the SHARED workspaces the subject is a member of so they enter the mount set. None → no shared
        # mounts (the private stack still dispatches exactly as before).
        self._membership_index = membership_index
        # Settings → Models: the subject's effective model config resolver (shared.adapters.
        # AdminApiModelConfig — user pref > platform setting over the admin-api internal edge).
        # None → deployment env defaults only, exactly as before.
        self._model_config = model_config
        self.dispatched: list[dict] = []  # observability — the dispatches that fired
        self._watch_lock = threading.Lock()
        self._retry_armed: dict[str, set[str]] = {}
        self._stopped_units: dict[str, float] = {}

    @property
    def settings(self) -> Settings:
        return self._settings

    def stop_workload(self, workload_id: str) -> None:
        """Stop one isolated dispatch workload after its live voice lease is revoked."""
        self._runtime.stop(workload_id)

    def destroy_workload(self, workload_id: str) -> None:
        """Best-effort reclaim of a finished ephemeral one-shot worker container/pod."""
        destroy_fn = getattr(self._runtime, "destroy", None)
        if not callable(destroy_fn):
            return
        try:
            destroy_fn(workload_id)
        except Exception:  # noqa: BLE001 — cleanup must never mask a completed turn
            logger.debug("ephemeral workload destroy failed workload=%s", workload_id)

    def resolve_model_config(self, subject: str) -> Optional[dict]:
        """The subject's effective Settings → Models config (user pref > platform setting).
        ``{}`` = resolved empty / no resolver wired; ``None`` = the lookup FAILED — callers fail
        OPEN (a down identity service must never block a turn, same contract as dispatch)."""
        if self._model_config is None:
            return {}
        try:
            return self._model_config.resolve(subject) or {}
        except Exception:  # noqa: BLE001
            logger.warning("model-config lookup failed for subject=%s — treating as env defaults", subject)
            return None

    def dispatch(
        self, invocation: dict, *, trusted_live_meeting: bool = False,
        trusted_canonical_notes: bool = False, trusted_meeting_state: bool = False,
        trusted_post_meeting_draft: bool = False, turn_nonce: Optional[str] = None,
    ) -> str:
        """Validate + spawn. Returns the workload id. Raises on a non-conformant envelope (P18).

        ``context.session`` (the chat conversation thread) is an agent-api routing hint, not part of the
        published unit.v1 wire contract — it is stripped before the schema check so the envelope stays
        conformant, while ``dispatch_id`` / ``build_unit_env`` still read it off the in-memory dispatch."""
        return self._dispatch_impl(
            invocation,
            trusted_live_meeting=trusted_live_meeting,
            trusted_canonical_notes=trusted_canonical_notes,
            trusted_meeting_state=trusted_meeting_state,
            trusted_post_meeting_draft=trusted_post_meeting_draft,
            turn_nonce=turn_nonce,
            _ecs_retry=False,
        )

    def _dispatch_impl(
        self, invocation: dict, *, trusted_live_meeting: bool = False,
        trusted_canonical_notes: bool = False, trusted_meeting_state: bool = False,
        trusted_post_meeting_draft: bool = False, turn_nonce: Optional[str] = None,
        _ecs_retry: bool = False,
    ) -> str:
        contracts.validate_unit_invocation(_without_chat_session(invocation))  # fail loud at the seam
        if trusted_post_meeting_draft:
            if not is_meeting_knowledge(invocation):
                raise ValueError("Expected an authorized meeting knowledge draft")
            uid = dispatch_id(invocation)
            draft_env = {
                "TINA_POST_MEETING_DRAFT": "1",
                "TINA_START": json.dumps(invocation["start"]),
                "TINA_CHAT_SESSION": chat_session(invocation),
                "TINA_UNIT_OUT_TOPIC": output_topic(uid),
            }
            draft_cfg = self.resolve_model_config(invocation["identity"]["subject"])
            if builtin_bedrock_model(draft_cfg) == WORKSPACE_BEDROCK_SONNET_MODEL:
                draft_env["TINA_LLM_MODEL"] = WORKSPACE_BEDROCK_SONNET_MODEL
            return self._runtime.spawn(uid, self._settings.agent_profile, draft_env)
        if not _ecs_retry:
            if is_private_transcript_job(invocation):
                observed = dict(invocation)
                observed["start"] = {"entrypoint": {"inline": "[dictation text redacted]"}}
                self.dispatched.append(observed)
            else:
                self.dispatched.append(invocation)
        identity = invocation["identity"]
        uid = dispatch_id(invocation)
        if (os.environ.get("TINA_LOCAL_COMPLETION_POOL") == "1"
                and (trusted_canonical_notes or trusted_meeting_state)):
            from control_plane.local_completion import dispatch_background_meeting_job
            from control_plane.meeting_voice_completion import resolve_voice_model_env
            inline = ((invocation.get("start") or {}).get("entrypoint") or {}).get("inline") or ""
            subject = identity["subject"]
            model_env = resolve_voice_model_env(
                self.resolve_model_config(subject),
                allowlist=self._settings.model_allowlist,
                subject=subject,
            ) or None
            ws_root = Path(self._settings.workspaces_dir)
            ws_path = str(ws_root / subject)
            s3_sync = None
            if (trusted_canonical_notes and _s3_workspace_enabled(subject)
                    and (os.getenv("TINA_S3_WORKSPACE_BUCKET") or "").strip()):
                def _hydrate_owner(root=ws_root, subj=subject, rurl=self._settings.redis_url) -> None:
                    from control_plane.workspace_store import S3WorkspaceStore
                    store = S3WorkspaceStore.from_env(root, redis_url=rurl)
                    if store is not None:
                        store.sync_subject_workspaces(subj, include_system=False, force=False)
                s3_sync = _hydrate_owner
            return dispatch_background_meeting_job(
                task="canonical_notes" if trusted_canonical_notes else "meeting_state",
                unit_id=uid,
                owner=subject,
                inline=inline,
                redis_url=self._settings.redis_url,
                workspace_path=ws_path,
                out_topic=output_topic(uid),
                model_env=model_env,
                s3_sync_owner=s3_sync,
            )
        is_chat = invocation["trigger"] == "message" and not is_private_transcript_job(invocation)
        is_live_meeting = trusted_live_meeting and invocation["trigger"] == "transcription"
        pilot = os.getenv("TINA_WORKSPACE_PILOT_USER_IDS")
        workspace_turn = bool(pilot) and (
            is_chat or invocation["trigger"] == "scheduled"
            or (is_live_meeting and _s3_workspace_enabled(identity["subject"]))
        )
        workspace_auth_mode: Optional[str] = None
        workspace_token: Optional[str] = None
        if workspace_turn and not pilot_allows(identity["subject"], pilot):
            raise ModelConfigRefreshError("Workspace pilot unavailable for this account", 403)
        minted_tools = list(invocation.get("tools", []))
        if _meeting_bridge_allowed(invocation) and "meetings.bridge" not in minted_tools:
            minted_tools.append("meetings.bridge")
        token = self._identity.mint(
            identity["subject"], identity["launcher"], invocation["workspaces"], minted_tools,
        )
        # Lane A: resolve the subject's shared memberships once (fail soft — a membership-index hiccup must
        # never break a dispatch; the private stack still mounts). Passed as data into the mount builder.
        memberships = None
        if self._membership_index is not None:
            try:
                memberships = self._membership_index.list(identity["subject"])
            except Exception:  # noqa: BLE001
                logger.warning("membership-index lookup failed for subject=%s — dispatching private mounts only",
                               identity["subject"])
        multi_provider_pilot = bool((os.getenv("TINA_WORKSPACE_BEDROCK_MODEL") or "").strip())
        model_config = self.resolve_model_config(identity["subject"]) if (not workspace_turn or multi_provider_pilot) else {}
        if (model_config is None and invocation["trigger"] == "message"
                and not is_private_transcript_job(invocation)
                and callable(getattr(self._runtime, "stop", None))):
            raise ModelConfigRefreshError("Could not load your saved model configuration. Retry shortly.")
        if workspace_turn:
            from control_plane.aws_voice_chatgpt import workspace_access_token, workspace_connected
            from control_plane.openai_auth import ChatGPTAuthError

            meeting_use_default = (
                is_live_meeting
                and str((model_config or {}).get("meeting_use_default") or "").strip().lower() == "true"
            )
            chosen_builtin_bedrock = builtin_bedrock_model(model_config)
            if is_chat and workspace_uses_nova(identity["subject"], model_config or {}):
                workspace_auth_mode = "bedrock-workspace"
            elif multi_provider_pilot and chosen_builtin_bedrock == WORKSPACE_BEDROCK_SONNET_MODEL:
                workspace_auth_mode = "bedrock"
            elif multi_provider_pilot and not meeting_use_default and _has_workspace_byo_model(model_config or {}, subject=identity["subject"]):
                workspace_auth_mode = "byo"
            elif not meeting_use_default and workspace_connected(identity["subject"]):
                try:
                    workspace_token = workspace_access_token(identity["subject"], self._settings.redis_url)
                except ChatGPTAuthError as exc:
                    raise ModelConfigRefreshError("Connect ChatGPT for this workspace", 409) from exc
                workspace_auth_mode = "chatgpt-plan"
            elif multi_provider_pilot:
                workspace_auth_mode = "bedrock"
            else:
                raise ModelConfigRefreshError("Connect ChatGPT for this workspace", 409)
        env = build_unit_env(self._settings, invocation, unit_id=uid, token=token, memberships=memberships,
                             model_config=model_config if workspace_auth_mode in (None, "byo") else {},
                             trusted_live_meeting=trusted_live_meeting,
                             trusted_canonical_notes=trusted_canonical_notes, trusted_meeting_state=trusted_meeting_state)
        profile = self._settings.agent_profile
        if workspace_turn:
            if workspace_auth_mode == "chatgpt-plan":
                for stale_key in (
                    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
                    "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "GEMINI_API_KEY",
                    "TINA_LLM_API_KEY", "TINA_LLM_BASE_URL",
                    "AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY",
                    "AWS_SESSION_TOKEN", "AWS_PROFILE",
                ):
                    env[stale_key] = ""
                env.update(TINA_CODEX_AUTH_MODE="chatgpt-plan",
                           TINA_RUNNER="strands" if _strands_enabled_for_mode("openai-subscription") else "unified",
                           TINA_UNIFIED_DIALECT="openai-responses",
                           TINA_LLM_PROVIDER="chatgpt-plan", TINA_LLM_MODEL="gpt-6-luna",
                           TINA_AGENT_MODEL="gpt-6-luna", ACCESS_TOKEN=workspace_token or "")
            elif workspace_auth_mode == "bedrock-workspace":
                for stale_key in (
                    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
                    "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "ACCESS_TOKEN",
                    "GEMINI_API_KEY", "TINA_LLM_API_KEY", "TINA_LLM_BASE_URL",
                    "AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY",
                    "AWS_SESSION_TOKEN", "AWS_PROFILE",
                ):
                    env[stale_key] = ""
                env.update(TINA_RUNNER="strands" if _strands_enabled_for_mode("bedrock") else "unified",
                           TINA_UNIFIED_DIALECT="bedrock",
                           TINA_LLM_PROVIDER="bedrock-converse",
                           TINA_LLM_MODEL=WORKSPACE_NOVA_MODEL, TINA_AGENT_MODEL=WORKSPACE_NOVA_MODEL)
            elif workspace_auth_mode == "bedrock":
                preferred_bedrock = (
                    WORKSPACE_BEDROCK_SONNET_MODEL
                    if builtin_bedrock_model(model_config) == WORKSPACE_BEDROCK_SONNET_MODEL
                    else ""
                )
                _apply_workspace_bedrock_defaults(
                    env, model=preferred_bedrock, allowlist=self._settings.model_allowlist,
                )
            if _s3_workspace_enabled(identity["subject"]):
                env["TINA_WORKSPACE_STORAGE"] = "s3"
                env["HOME"] = f"{self._settings.workspaces_dir}/_system/{identity['subject']}"
            env["TINA_WORKSPACE_ATTEMPT"] = uuid.uuid4().hex
            profile = "workspace-agent"
        chat_nonce = (turn_nonce or f"{uid}:{time.time_ns()}") if is_chat else None
        if chat_nonce:
            env["TINA_TURN_NONCE"] = chat_nonce
        if is_chat and not _ecs_retry:
            self._clear_stopped_mark(uid)
        guard = self._chat_config_guard(uid, env) if is_chat else nullcontext()
        with guard:
            delivery = self._predeliver(uid, invocation, nonce=chat_nonce, identity_token=token) if is_chat else None
            acked = self._runtime.spawn(uid, profile, env)
        if delivery is not None and not _ecs_retry:
            retry_cb = None
            if workspace_turn and env.get("TINA_WORKSPACE_ATTEMPT"):
                def _retry_ecs_dispatch(
                    inv=invocation,
                    live=trusted_live_meeting,
                    canon=trusted_canonical_notes,
                    mstate=trusted_meeting_state,
                    nonce_val=chat_nonce,
                ) -> str:
                    return self._dispatch_impl(
                        inv,
                        trusted_live_meeting=live,
                        trusted_canonical_notes=canon,
                        trusted_meeting_state=mstate,
                        turn_nonce=nonce_val,
                        _ecs_retry=True,
                    )
                retry_cb = _retry_ecs_dispatch
            self._watch_delivery(uid, env, tail=delivery, nonce=chat_nonce, retry_dispatch=retry_cb)
        logger.info(
            "dispatch SPAWN workload=%s trigger=%s subject=%s launcher=%s warm_delivery=%s ecs_retry=%s",
            acked, invocation["trigger"], identity["subject"], identity["launcher"],
            delivery is not None, _ecs_retry,
        )
        return acked

    # ── warm delivery (message triggers) ─────────────────────────────────────

    _ACK_DEADLINE_SEC = 10.0   # local docker worker boot is ~1-2s; warm pickup acks in ms
    _ECS_ACK_DEADLINE_SEC = 45.0  # Fargate cold-boot + image/S3 bootstrap window (~12-25s)
    _ACK_POLL_SEC = 0.5
    _CONFIG_WAIT_SEC = 8.0
    _STOP_WAIT_SEC = 3.0
    _ECS_STOP_WAIT_SEC = 10.0
    _CHAT_STREAM_MAXLEN = 5000
    _CHAT_STREAM_TTL_SEC = 86400

    @classmethod
    def _xadd_chat(cls, client, topic: str, fields: dict, *, set_ttl: bool = True):
        try:
            res = client.xadd(topic, fields, maxlen=cls._CHAT_STREAM_MAXLEN, approximate=True)
        except TypeError:
            res = client.xadd(topic, fields)
        if set_ttl:
            expire = getattr(client, "expire", None)
            if callable(expire):
                try:
                    expire(topic, cls._CHAT_STREAM_TTL_SEC)
                except Exception:  # noqa: BLE001
                    pass
        return res

    def _model_fingerprint(self, env: dict[str, str]) -> str:
        from llm.model_capabilities import model_runtime_revision
        selected = {key: value for key, value in env.items() if (
            key.startswith(("ANTHROPIC_", "AWS_", "GEMINI_", "OPENAI_", "CLAUDE_CODE_", "TINA_LLM_", "TINA_UNIFIED_", "TINA_STRANDS_"))
            or key in {"TINA_RUNNER", "TINA_AGENT_MODEL", "TINA_AGENT_EFFORT", "TINA_MEETING_MODEL", "TINA_CODEX_AUTH_MODE", "TINA_SUBAGENT_MODEL", "TINA_MULTIAGENT_MAX_TOKENS", "ACCESS_TOKEN"}
        )}
        # The running container retains its original filesystem mounts and tool grants.
        for key in ("TINA_MOUNTS", "TINA_WORKSPACES", "TINA_WORKSPACE_PATH", "TINA_UNIT_TOOLS"):
            selected[key] = env.get(key, "")
        selected["__runtime_policy__"] = model_runtime_revision()
        secret = self._settings.dispatch_signing_key.get_secret_value().encode()
        return hmac.new(secret, json.dumps(selected, sort_keys=True).encode(), hashlib.sha256).hexdigest()

    def _chat_idle(self, client, uid: str) -> bool:
        # turn-complete follows both inference AND governed commits. A done frame alone is too early.
        for _entry_id, fields in client.xrevrange(output_topic(uid), count=100):
            event = json.loads(fields.get("event") or fields.get(b"event") or "{}")
            if event.get("type") == "turn-complete":
                return True
            if event.get("type") == "turn-accepted":
                return False
        return False

    @contextmanager
    def _chat_config_guard(self, uid: str, env: dict[str, str]):
        # Older injected runtimes expose only spawn/await; the production HTTP runtime supports stop.
        if not callable(getattr(self._runtime, "stop", None)):
            yield
            return
        client = self._redis()
        if client is None:
            raise ModelConfigRefreshError("Could not verify this chat's model configuration. Retry shortly.")
        key, lock = f"agent:chat-config:{uid}", f"agent:chat-config-lock:{uid}"
        nonce, fingerprint = uuid.uuid4().hex, self._model_fingerprint(env)
        acquired = False
        try:
            deadline = time.monotonic() + self._CONFIG_WAIT_SEC
            while not client.set(lock, nonce, nx=True, ex=60):
                if time.monotonic() >= deadline:
                    raise ModelConfigRefreshError("Another message is updating this chat. Retry shortly.", 409)
                time.sleep(0.05)
            acquired = True
            stored = client.get(key)
            if isinstance(stored, bytes):
                stored = stored.decode()
            if stored != fingerprint:
                state = self._runtime.await_done(uid, timeout_sec=0.0)
                if state in ("starting", "running"):
                    while not self._chat_idle(client, uid):
                        if self._runtime.await_done(uid, timeout_sec=0.0) not in ("starting", "running"):
                            break
                        if time.monotonic() >= deadline:
                            raise ModelConfigRefreshError("The previous response is still finishing. Retry after it completes to use your new model.", 409)
                        time.sleep(0.1)
                    # Chat workers already support a cooperative stop input. Avoid Docker's
                    # meeting-bot SIGTERM grace (30s), and let any earlier queued turn drain.
                    self._xadd_chat(client, input_topic(uid), {"turn": json.dumps({"type": "stop"})})
                    stop_wait = (
                        max(self._STOP_WAIT_SEC, self._ECS_STOP_WAIT_SEC)
                        if (env.get("TINA_WORKSPACE_ATTEMPT") and self._STOP_WAIT_SEC > 0)
                        else self._STOP_WAIT_SEC
                    )
                    stop_deadline = time.monotonic() + stop_wait
                    while self._runtime.await_done(uid, timeout_sec=0.0) in ("starting", "running", "stopping"):
                        if time.monotonic() >= stop_deadline:
                            raise ModelConfigRefreshError("The previous chat worker is finishing its queued messages. Retry shortly to use your new model.", 409)
                        time.sleep(0.05)
                    self._runtime.stop(uid)  # terminal already: reconcile state without a grace wait
                # Only a keyed digest is stored; credentials never enter this Redis metadata.
                client.set(key, fingerprint, ex=86400)
        except ModelConfigRefreshError:
            raise
        except Exception:
            raise ModelConfigRefreshError("Could not refresh this chat's model configuration. Retry shortly.") from None
        else:
            yield
        finally:
            if acquired:
                # Compare-and-delete so an expired lock cannot delete another dispatch's lock.
                try:
                    with client.pipeline() as pipe:
                        pipe.watch(lock)
                        if pipe.get(lock) in (nonce, nonce.encode()):
                            pipe.multi()
                            pipe.delete(lock)
                            pipe.execute()
                except Exception:
                    pass  # the bounded lock TTL still releases it

    def _redis(self):
        """The warm-delivery redis client — lazy, fail-soft (None = warm path off this dispatch),
        retried a minute after a failure so a transient redis blip doesn't disable warm delivery
        until restart."""
        if self._warm_stream is not None:
            return self._warm_stream
        if time.monotonic() < self._warm_retry_at:
            return None
        try:
            import redis

            self._warm_stream = redis.from_url(
                self._settings.redis_url, decode_responses=True,
                socket_connect_timeout=0.5, socket_timeout=2,
            )
        except Exception:  # noqa: BLE001
            logger.warning("warm-delivery redis client unavailable — dispatching spawn-only")
            self._warm_retry_at = time.monotonic() + 60.0
            return None
        return self._warm_stream

    def _warm_fail(self) -> None:
        """An op on the warm client failed — drop it and back off (the spawn path still dispatched)."""
        self._warm_stream = None
        self._warm_retry_at = time.monotonic() + 60.0

    def _predeliver(
        self,
        uid: str,
        invocation: dict,
        *,
        nonce: Optional[str] = None,
        identity_token: Optional[str] = None,
    ) -> Optional[str]:
        """XADD the message's prompt to ``unit:<uid>:in`` with a matching nonce; returns the
        out-stream TAIL id the watchdog reads the ack from (None = warm path unavailable)."""
        prompt = ((invocation.get("start") or {}).get("entrypoint") or {}).get("inline")
        if not prompt:
            return None  # session-only starts have no inline prompt to deliver
        r = self._redis()
        if r is None:
            return None
        nonce = nonce or f"{uid}:{time.time_ns()}"
        try:
            entries = r.xrevrange(output_topic(uid), count=1)
            tail = entries[0][0] if entries else "0-0"
            payload: dict[str, Any] = {"type": "message", "prompt": prompt, "nonce": nonce}
            if identity_token:
                payload["identity_token"] = identity_token
            self._xadd_chat(r, input_topic(uid), {"turn": json.dumps(payload)})
        except Exception:  # noqa: BLE001 — warm delivery must never break a dispatch
            logger.warning("warm pre-delivery failed for unit=%s — relying on the spawn path", uid)
            self._warm_fail()
            return None
        return tail

    def respond_mcp_approval(self, uid: str, response: dict) -> bool:
        """Deliver an owner-approved MCP decision to the unit's live turn."""
        r = self._redis()
        if r is None:
            return False
        try:
            self._xadd_chat(r, input_topic(uid), {"turn": json.dumps(response)})
        except Exception:  # noqa: BLE001 — approval delivery must fail closed
            logger.warning("MCP approval delivery failed for unit=%s", uid)
            self._warm_fail()
            return False
        return True

    def stop_chat_unit(self, uid: str) -> None:
        """Best-effort cooperative stop + config fingerprint clear when a chat session is reset."""
        self._mark_stopped(uid)
        r = self._redis()
        if r is not None:
            try:
                self._xadd_chat(r, input_topic(uid), {"turn": json.dumps({"type": "stop"})})
                r.delete(f"agent:chat-config:{uid}")
            except Exception:  # noqa: BLE001 — reset stays resilient if Redis is unreachable
                logger.warning("chat reset stop signal failed for unit=%s", uid)
                self._warm_fail()
        if callable(getattr(self._runtime, "stop", None)):
            try:
                if self._runtime.await_done(uid, timeout_sec=0.0) in ("starting", "running", "stopping"):
                    self._runtime.stop(uid)
            except Exception:  # noqa: BLE001
                logger.warning("chat reset runtime stop failed for unit=%s", uid)

    def _mark_stopped(self, uid: str) -> None:
        now = time.monotonic()
        cutoff = now - max(self._ACK_DEADLINE_SEC, self._ECS_ACK_DEADLINE_SEC) * 4
        with self._watch_lock:
            self._stopped_units[uid] = now
            if len(self._stopped_units) > 128:
                self._stopped_units = {k: ts for k, ts in self._stopped_units.items() if ts >= cutoff}

    def _clear_stopped_mark(self, uid: str) -> None:
        with self._watch_lock:
            self._stopped_units.pop(uid, None)

    def _was_stopped_since(self, uid: str, since: float) -> bool:
        with self._watch_lock:
            return self._stopped_units.get(uid, 0.0) >= since

    def _arm_watch_retry(self, uid: str, watch_id: str) -> None:
        with self._watch_lock:
            self._retry_armed.setdefault(uid, set()).add(watch_id)

    def _disarm_watch_retry(self, uid: str, watch_id: str) -> None:
        with self._watch_lock:
            tokens = self._retry_armed.get(uid)
            if tokens is not None:
                tokens.discard(watch_id)
                if not tokens:
                    self._retry_armed.pop(uid, None)

    def _has_armed_retry(self, uid: str) -> bool:
        with self._watch_lock:
            return bool(self._retry_armed.get(uid))

    def _probe_workload(self, uid: str) -> Optional[dict[str, Any]]:
        """Query runtime status for ``uid``; returns ``None`` on transient lookup failure."""
        status_fn = getattr(self._runtime, "status", None)
        try:
            if callable(status_fn):
                info = status_fn(uid)
                if isinstance(info, dict):
                    return info
            state = self._runtime.await_done(uid, timeout_sec=0.0)
            return {"state": state}
        except Exception:  # noqa: BLE001
            logger.debug("workload status probe failed transiently for unit=%s", uid)
            return None

    @staticmethod
    def _is_workload_crash(probe: dict[str, Any]) -> bool:
        stop_reason = str(probe.get("stopReason") or "").strip().lower()
        exit_code = probe.get("exitCode")
        if stop_reason in ("failed", "oom", "start_failed"):
            return True
        if isinstance(exit_code, int) and not isinstance(exit_code, bool) and exit_code != 0:
            return True
        return False

    @staticmethod
    def _crash_message(probe: dict[str, Any]) -> str:
        stop_reason = str(probe.get("stopReason") or "").strip().lower()
        exit_code = probe.get("exitCode")
        if stop_reason == "oom":
            return "The workspace worker ran out of memory while starting. Please resend your message."
        if stop_reason == "start_failed":
            return "The workspace worker failed to start. Please try again shortly."
        if isinstance(exit_code, int) and not isinstance(exit_code, bool) and exit_code != 0:
            return f"The workspace worker exited unexpectedly while starting (exit code {exit_code}). Please try again shortly."
        return "The workspace worker stopped unexpectedly while starting. Please try again shortly."

    def _workload_gone(self, uid: str) -> bool:
        """True ONLY when runtime confirms ``uid`` is in a terminal state and no auto-retry is
        armed/in-flight. Transient lookup errors return False so a brief runtime hiccup cannot
        prematurely kill an active SSE stream."""
        if self._has_armed_retry(uid):
            return False
        probe = self._probe_workload(uid)
        if probe is None:
            return False
        return probe.get("state") not in ("starting", "running", "stopping")

    def _watch_delivery(
        self,
        uid: str,
        env: dict[str, str],
        *,
        tail: str,
        nonce: Optional[str] = None,
        retry_dispatch: Optional[Callable[[], str]] = None,
    ) -> None:
        """Background ack watchdog: a ``turn-accepted`` event after ``tail`` proves the unit took a
        turn (ours warm, or the cold entrypoint running the same prompt).

        - Transient runtime lookup failures are skipped rather than treated as worker exit.
        - Clean exit before ``turn-accepted`` (idle-exit / drain race):
          * Non-ECS: respawn ONCE with the existing env.
          * ECS with ``retry_dispatch``: re-dispatch ONCE through the full pilot dispatch path
            (fresh membership resolution, fresh ``TINA_WORKSPACE_ATTEMPT``, same ``nonce``) so the
            open SSE stream recovers seamlessly without forcing the user to resend.
          * ECS without ``retry_dispatch`` (or if retry fails / exits again): emit an honest error
            + ``turn-complete`` so the SSE stream terminates cleanly.
        - Cold-start crash (``exitCode != 0`` or ``failed``/``oom``/``start_failed``): emit an
          accurate startup-failure error instead of retrying blindly or blaming the previous session."""
        is_ecs = bool(env.get("TINA_WORKSPACE_ATTEMPT"))
        watch_started_at = time.monotonic()
        watch_id = uuid.uuid4().hex
        retry_armed = (not is_ecs) or (retry_dispatch is not None)
        if retry_armed:
            self._arm_watch_retry(uid, watch_id)

        def watch() -> None:
            ack_window = (
                max(self._ACK_DEADLINE_SEC, self._ECS_ACK_DEADLINE_SEC)
                if (is_ecs and self._ACK_DEADLINE_SEC == Dispatcher._ACK_DEADLINE_SEC)
                else self._ACK_DEADLINE_SEC
            )
            deadline = time.monotonic() + ack_window
            cursor = tail
            respawned = False

            def _poll_turn_accepted(r_client) -> Optional[bool]:
                nonlocal cursor
                try:
                    entries = r_client.xrange(output_topic(uid), f"({cursor}", "+", count=200)
                except Exception:  # noqa: BLE001
                    self._warm_fail()
                    return None
                for entry_id, fields in entries:
                    cursor = entry_id
                    try:
                        ev = json.loads(fields.get("event", "{}"))
                    except (TypeError, ValueError):
                        continue
                    if ev.get("type") == "turn-accepted":
                        ev_nonce = ev.get("nonce")
                        if not nonce or not ev_nonce or ev_nonce == nonce:
                            return True
                return False

            def _emit_error(r_client, message: str) -> None:
                try:
                    nonce_field = {"nonce": nonce} if nonce else {}
                    self._xadd_chat(r_client, output_topic(uid), {"event": json.dumps({
                        "type": "error",
                        "message": message,
                        **nonce_field,
                    })}, set_ttl=False)
                    self._xadd_chat(r_client, output_topic(uid), {"event": json.dumps({
                        "type": "turn-complete",
                        **nonce_field,
                    })})
                except Exception:  # noqa: BLE001
                    self._warm_fail()

            try:
                while time.monotonic() < deadline:
                    time.sleep(self._ACK_POLL_SEC)
                    r = self._redis()
                    if r is None:
                        return
                    accepted = _poll_turn_accepted(r)
                    if accepted is None or accepted:
                        return  # Redis failed or the turn is running

                    probe = self._probe_workload(uid)
                    if probe is None:
                        continue  # transient runtime lookup error — retry on next poll tick
                    state = probe.get("state")
                    if state in ("starting", "running", "stopping"):
                        continue

                    # Re-check the output stream once after observing a stopped worker to eliminate
                    # the TOCTOU window where turn-accepted landed between xrange and status probe.
                    accepted = _poll_turn_accepted(r)
                    if accepted is None or accepted:
                        return

                    if self._is_workload_crash(probe):
                        logger.warning(
                            "worker crashed before turn-accepted for unit=%s state=%s exit=%s reason=%s",
                            uid, state, probe.get("exitCode"), probe.get("stopReason"),
                        )
                        _emit_error(r, self._crash_message(probe))
                        return

                    if not respawned and not self._was_stopped_since(uid, watch_started_at):
                        if is_ecs:
                            if retry_dispatch is None:
                                logger.warning(
                                    "warm delivery missed for ECS workspace unit=%s (worker exited) — ending stream cleanly",
                                    uid,
                                )
                                _emit_error(r, "The previous workspace session just ended. Please resend your message.")
                                return
                            logger.warning(
                                "warm delivery missed for ECS workspace unit=%s (clean exit) — retrying pilot dispatch once",
                                uid,
                            )
                            try:
                                retry_dispatch()
                            except ModelConfigRefreshError as exc:
                                logger.warning("ECS delivery-watchdog retry refused for unit=%s: %s", uid, exc)
                                _emit_error(r, str(exc))
                                return
                            except Exception:  # noqa: BLE001
                                logger.exception("ECS delivery-watchdog retry failed for unit=%s", uid)
                                _emit_error(r, "The previous workspace session just ended. Please resend your message.")
                                return
                            respawned = True
                            self._disarm_watch_retry(uid, watch_id)
                            deadline = time.monotonic() + ack_window
                            continue

                        logger.warning("warm delivery missed for unit=%s (worker exited) — respawning", uid)
                        try:
                            self._runtime.spawn(uid, self._settings.agent_profile, env)
                        except Exception:  # noqa: BLE001
                            logger.exception("delivery-watchdog respawn failed for unit=%s", uid)
                            _emit_error(r, "The assistant worker could not be restarted. Please resend your message.")
                            return
                        respawned = True
                        self._disarm_watch_retry(uid, watch_id)
                        deadline = time.monotonic() + ack_window
                        continue

                    logger.warning(
                        "worker exited before turn-accepted for unit=%s (respawned=%s)",
                        uid, respawned,
                    )
                    _emit_error(
                        r,
                        "The previous workspace session just ended. Please resend your message."
                        if is_ecs
                        else "The assistant worker stopped before accepting your message. Please resend your message.",
                    )
                    return

                if not respawned:
                    logger.warning("no turn-accepted within %.0fs for unit=%s — turn queued behind a long "
                                   "turn, or lost to a concurrent boot", ack_window, uid)
            finally:
                if retry_armed:
                    self._disarm_watch_retry(uid, watch_id)

        threading.Thread(target=watch, daemon=True, name=f"warm-watch-{uid}").start()
