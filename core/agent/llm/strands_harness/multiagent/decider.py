"""Two-stage Hybrid Topology Decider powered by ``strands.decisions.LLMDecisionModel``.

Upgrades TINA's multi-agent routing from mechanical source counting to intent-aware classification
while strictly preserving every security and contract invariant:

1. **Stage A — Hard Invariants (100% deterministic code, never delegated to an LLM):**
   - ``voice_sandbox``, ``output_schema``, ``not trusted_trigger``, kill-switch ``TINA_STRANDS_MULTIAGENT=0`` -> ``single``.
   - Explicit ``TINA_STRANDS_MULTIAGENT=graph|swarm|delegation`` -> honored verbatim.
   - Authenticated server-injected ``/research`` header strictly before ``CONTEXT_SENTINEL`` -> ``research_graph``.
   - Explicit ``/council`` slash command -> ``swarm``.
   - Single-source workspace (``< 2`` distinct read sources) -> ``single``.
2. **Stage B — Zero-Latency Semantic Fast-Path (``<0.1ms``, ``0`` tokens):**
   - Catches unambiguous trivial single-intent turns (greetings, pure arithmetic, current date/time,
     direct single-meeting UI open, exact single-file read, single task creation, short translation)
     -> ``single`` (avoiding unnecessary delegation overhead).
   - Catches unambiguous natural-language multi-perspective council/debate prompts (VI + EN) without
     requiring the ``/council`` prefix -> ``swarm``.
   - Catches explicit cross-domain synthesis across >=2 domains (meetings + wiki/tasks/web) -> ``delegation``.
3. **Stage C — Ambiguous Intent -> ``strands.decisions.LLMDecisionModel`` + ``Uncertain`` fail-safe:**
   - Enabled when ``TINA_STRANDS_DECIDER=hybrid`` (only for prompts unresolved by Stage B) or
     ``TINA_STRANDS_DECIDER=llm`` (for all non-invariant prompts).
   - ``research_graph`` is NEVER exposed in the LLM choice enum, preventing prompt-injection escalation
     into wiki-write research workflows.
   - Any ``Uncertain`` answer, timeout, or provider error fails safe cleanly back to ``delegation``.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import logging
import os
import re
import threading
import time
from typing import Any, Callable, Literal, Optional, Sequence

from strands.decisions import LLMDecisionModel, Question, Uncertain
from strands.models import Model

from llm.http_client import redact_secrets
from llm.unified.tools import ToolRouter

logger = logging.getLogger("tina.strands.decider")

MultiAgentMode = Literal["single", "delegation", "research_graph", "swarm"]
DeciderMode = Literal["off", "heuristic", "hybrid", "llm"]
DecisionSource = Literal[
    "invariant",
    "fast_path",
    "llm_decider",
    "uncertain_fallback",
    "error_fallback",
    "rule_based",
]

DEFAULT_DECIDER_TIMEOUT_SEC = 3.0

_DECIDER_SYSTEM_PROMPT = (
    "You are TINA's fast topology router. Classify the user's request into the single best execution mode:\n"
    "- 'single': simple greeting, quick chat, pure calculation, current date/time, opening one UI item, "
    "reading one specific file, creating one simple task, or short text translation.\n"
    "- 'delegation': requires searching, reading, or cross-checking across multiple information sources "
    "(e.g., meetings/transcripts + workspace wiki/notes/tasks + web docs) or deep multi-document audits.\n"
    "- 'swarm': asks for a multi-perspective debate, red-team vs blue-team critique, adversarial review, "
    "or multiple expert personas debating trade-offs to reach a consensus verdict.\n"
    "If genuinely unsure between modes, answer uncertain."
)

_TOPOLOGY_QUESTION: dict[str, Question] = {
    "topology": {
        "question": "Which execution topology best fits this user request?",
        "choices": ["single", "delegation", "swarm"],
        "uncertainty": True,
    }
}

# ---- Stage B deterministic semantic fast-path patterns (VI + EN) ----

# Prompts containing cross-source comparison/synthesis cues should NOT be downgraded to `single`.
_CROSS_SOURCE_CUES_RE = re.compile(
    r"(?:\b(?:compare|cross[- ]?check|contrast|contradict\w*|reconcile|audit|synthesiz\w*|gap analysis|"
    r"risks?|trade[- ]?offs?|investigat\w*|deep[- ]?dive|analy[sz]e|"
    r"all meetings|recent meetings|multiple meetings|across)\b|"
    r"đối chiếu|mâu thuẫn|so sánh|tổng hợp|rà soát|kiểm tra thêm|kiểm tra xem|rủi ro)",
    re.IGNORECASE,
)

# Multi-perspective council / debate cues without explicit `/council` prefix -> `swarm`.
_SWARM_NATURAL_RE = re.compile(
    r"(?:"
    r"tranh (?:luận|biện)\s+(?:đa góc nhìn|đa chiều|2 chiều|hai chiều|giữa)|"
    r"phản biện\s+(?:lẫn nhau|đa góc nhìn|đa chiều|2 chiều)|"
    r"đóng vai\s+(?:\d+\s+)?chuyên gia|"
    r"hội đồng\s+(?:chuyên gia|tranh biện|phản biện|đánh giá đa chiều)|"
    r"\bred[- ]?team\b.*\bblue[- ]?team\b|"
    r"\bmulti[- ]?(?:perspective|role|persona)\s+(?:debate|critique|review|council)\b|"
    r"\bdebate\b.*\b(?:consensus|verdict|trade[- ]?offs?)\b|"
    r"\b(?:architect|engineer|product|finance)\b.*\b(?:skeptic|critic)\b.*\bdebate\b"
    r")",
    re.IGNORECASE,
)

# Explicit domain mentions for detecting genuine >=2 domain cross-source queries -> `delegation`.
_DOMAIN_MEETING_RE = re.compile(
    r"(?:\b(?:meetings?|transcripts?|recordings?|calls?|syncs?)\b|cuộc họp|buổi họp|biên bản)",
    re.IGNORECASE,
)
_DOMAIN_WIKI_TASK_RE = re.compile(
    r"(?:\b(?:wikis?|roadmaps?|notes?|tasks?|backlinks?|workspace|docs?)\b|tài liệu|ghi chú|đầu việc|công việc|nhiệm vụ)",
    re.IGNORECASE,
)
_DOMAIN_WEB_RE = re.compile(
    r"(?:\b(?:search\s+online|web|internet|latest\s+\w+\s+docs?|public\s+docs?|docs?\s+online|github)\b|trên mạng|tìm trên web)",
    re.IGNORECASE,
)

# Trivial single-intent patterns (only fire when NO cross-source cues and NO swarm cues exist).
_GREETING_RE = re.compile(
    r"^\s*(?:chào|xin chào|hello|hi|hey|yo|good\s+(?:morning|afternoon|evening)|cảm ơn|thanks|thank you)\b",
    re.IGNORECASE,
)
_MATH_PREFIX_RE = re.compile(
    r"^\s*(?:tính(?:\s+nhanh)?|calculate|compute|what\s+is|[\d(])",
    re.IGNORECASE,
)
# Require a genuine arithmetic operator or percentage calculation — never a stray digit like "Q4" or "2026".
_MATH_EXPR_RE = re.compile(
    r"(?:\d+(?:[.,]\d+)?\s*[+\-*/%^×÷=]\s*\d+(?:[.,]\d+)?|"
    r"\d+(?:[.,]\d+)?\s*%\s*(?:of|của|vat)\b|"
    r"\d+(?:[.,]\d+)?\s*bằng\s+mấy)",
    re.IGNORECASE,
)
_DATETIME_RE = re.compile(
    r"(?:hôm nay\s+(?:là\s+)?(?:thứ mấy|ngày mấy|ngày bao nhiêu)|mấy giờ rồi|"
    r"\b(?:today'?s?\s+date|current\s+(?:date|time)|what\s+(?:time|day|date)\s+is\s+it)\b)",
    re.IGNORECASE,
)
_COMPOUND_CLAUSE_RE = re.compile(
    r"(?:\b(?:and|then|plus|also|analyze|analyse|summarize|summarise|extract|explain|check)\b|"
    r"\bvà\b|\brồi\b|\bsau đó\b|phân tích|tóm tắt|trích dẫn|giải thích)",
    re.IGNORECASE,
)
_FAST_SINGLE_DISQUALIFIER_RE = re.compile(
    r"(?:\b(?:analyze|analyse|summarize|summarise|extract|explain|investigat\w*|audit|compare|risks?|trade[- ]?offs?)\b|"
    r"\brồi\b|\bsau đó\b|phân tích|tóm tắt|trích dẫn|giải thích|rủi ro)",
    re.IGNORECASE,
)
_FILE_REF_RE = re.compile(
    r"(?:@file:\s*\S+|\b[\w./-]+\.(?:md|txt|json|ya?ml)\b)",
    re.IGNORECASE,
)
_OPEN_UI_SINGLE_RE = re.compile(
    r"^\s*(?:mở(?:\s+chi tiết)?|open|show|go to)\s+(?:cuộc họp|meeting|task|note|trang)\s+#?\d+"
    r"(?:\s+(?:giúp\s+tôi|giúp\s+mình|nhé|nha|please|for\s+me))?\s*[.!?]*\s*$",
    re.IGNORECASE,
)
_SINGLE_FILE_READ_RE = re.compile(
    r"^\s*(?:đọc|xem|mở|show me|read|display|print)\b",
    re.IGNORECASE,
)
_SINGLE_TASK_CREATE_RE = re.compile(
    r"^\s*(?:tạo(?:\s+giúp\s+tôi)?|thêm|create|add)\s+(?:1\s+|một\s+|a\s+|new\s+)?(?:task|nhiệm vụ|đầu việc)\b",
    re.IGNORECASE,
)
_SHORT_TRANSLATE_RE = re.compile(
    r"^\s*(?:dịch|translate)\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class RoutingDecision:
    """Structured routing verdict carrying provenance for OTEL telemetry and Eval reporting."""

    topology: MultiAgentMode
    source: DecisionSource
    latency_ms: float = 0.0
    uncertain: bool = False


def resolve_decider_mode() -> DeciderMode:
    """Resolve ``TINA_STRANDS_DECIDER`` mode.

    - ``""`` (default): ``"heuristic"`` (Stage A hard invariants + Stage B zero-latency semantic fast-path).
    - ``"0"`` / ``"false"`` / ``"off"`` / ``"none"`` / ``"disabled"`` / ``"rules"``: ``"off"`` (legacy rule router).
    - ``"hybrid"`` / ``"1"`` / ``"true"`` / ``"on"`` / ``"auto"``: Stage A + Stage B + Stage C ``LLMDecisionModel``.
    - ``"llm"``: Stage A + direct Stage C ``LLMDecisionModel`` (skips Stage B; useful for LLM-only benchmarks).
    """
    raw = (os.environ.get("TINA_STRANDS_DECIDER") or "").strip().lower()
    if raw in ("", "heuristic", "fast"):
        return "heuristic"
    if raw in ("0", "false", "no", "off", "none", "disabled", "rules", "legacy"):
        return "off"
    if raw in ("hybrid", "1", "true", "yes", "on", "auto"):
        return "hybrid"
    if raw in ("llm", "model", "decider"):
        return "llm"
    return "heuristic"


def classify_fast_path(effective_user: str) -> Optional[MultiAgentMode]:
    """Zero-latency deterministic semantic classifier for crystal-clear VI + EN user intents.

    Returns ``None`` when the prompt is genuinely ambiguous so Stage C ``LLMDecisionModel`` (in
    ``hybrid`` mode) or safe fallback (in ``heuristic`` mode) can decide.
    """
    text = (effective_user or "").strip()
    if not text:
        return "single"

    # 1. Explicit multi-perspective council/debate cues -> swarm
    if _SWARM_NATURAL_RE.search(text):
        return "swarm"

    # 2. Count distinct domain mentions; explicit >=2 domain cross-reference -> delegation
    domains = 0
    if _DOMAIN_MEETING_RE.search(text):
        domains += 1
    if _DOMAIN_WIKI_TASK_RE.search(text):
        domains += 1
    if _DOMAIN_WEB_RE.search(text):
        domains += 1
    if domains >= 2:
        return "delegation"

    # 3. Any cross-source comparison/audit/synthesis cue -> let delegation/LLM handle it (never downgrade to single)
    if _CROSS_SOURCE_CUES_RE.search(text):
        return None

    # 4. Unambiguous single-intent fast-paths (strictly bounded length so long multi-part requests aren't misrouted)
    if len(text) <= 240:
        if _GREETING_RE.search(text) and domains == 0 and not _FAST_SINGLE_DISQUALIFIER_RE.search(text):
            return "single"
        if _MATH_PREFIX_RE.search(text) and _MATH_EXPR_RE.search(text) and domains == 0 and not _FAST_SINGLE_DISQUALIFIER_RE.search(text):
            return "single"
        if _DATETIME_RE.search(text) and domains == 0 and not _FAST_SINGLE_DISQUALIFIER_RE.search(text):
            return "single"
        if _OPEN_UI_SINGLE_RE.search(text) and not _COMPOUND_CLAUSE_RE.search(text):
            return "single"
        if (
            _SINGLE_FILE_READ_RE.search(text)
            and len(_FILE_REF_RE.findall(text)) == 1
            and not _COMPOUND_CLAUSE_RE.search(text)
        ):
            return "single"
        if _SINGLE_TASK_CREATE_RE.search(text) and not _COMPOUND_CLAUSE_RE.search(text):
            return "single"
        if _SHORT_TRANSLATE_RE.search(text) and domains == 0 and not _FAST_SINGLE_DISQUALIFIER_RE.search(text):
            return "single"

    return None


async def _ask_llm_decider(
    *,
    effective_user: str,
    decision_model: Model,
    timeout_sec: float,
    secrets: Sequence[str] = (),
) -> tuple[Optional[MultiAgentMode], bool, Optional[str]]:
    """Invoke Strands ``LLMDecisionModel`` with bounded timeout and ``Uncertain`` handling.

    Returns ``(topology_or_none, was_uncertain, error_str_or_none)``.
    ``research_graph`` is intentionally excluded from choices so LLM output can never escalate writes.
    """
    decider = LLMDecisionModel(model=decision_model, system_prompt=_DECIDER_SYSTEM_PROMPT)
    raw_text = (effective_user or "").strip()
    redacted_text = redact_secrets(raw_text, secrets) if secrets else raw_text
    prompt_slice = redacted_text[:1200]
    try:
        result = await asyncio.wait_for(
            decider.ask(prompt_slice, _TOPOLOGY_QUESTION),
            timeout=max(0.25, float(timeout_sec)),
        )
    except asyncio.TimeoutError:
        return None, False, f"decider timeout after {timeout_sec:.1f}s"
    except Exception as exc:  # noqa: BLE001 — router must never fail a user turn
        err_clean = redact_secrets(f"{type(exc).__name__}: {exc}", secrets) if secrets else f"{type(exc).__name__}: {exc}"
        return None, False, err_clean[:240]

    ans = result.answers.get("topology")
    if isinstance(ans, Uncertain):
        return None, True, None
    if ans in ("single", "delegation", "swarm"):
        return ans, False, None
    return None, True, f"unexpected choice: {ans!r}"


def _run_coro_sync(coro: Any, *, timeout_sec: float = DEFAULT_DECIDER_TIMEOUT_SEC) -> Any:
    """Execute an async coroutine safely whether or not an event loop is already running."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)

    box: dict[str, Any] = {}

    def _runner() -> None:
        try:
            box["val"] = asyncio.run(coro)
        except BaseException as exc:  # noqa: BLE001
            box["err"] = exc

    t = threading.Thread(target=_runner, daemon=True)
    t.start()
    t.join(timeout=max(1.0, float(timeout_sec) + 2.0))
    if t.is_alive():
        raise TimeoutError(f"decider thread exceeded {timeout_sec:.1f}s timeout")
    if "err" in box:
        raise box["err"]
    return box.get("val")


async def decide_topology_async(
    *,
    raw_prompt: str,
    effective_user: str,
    router: ToolRouter,
    voice_sandbox: bool,
    output_schema: Optional[dict],
    parse_research_fn: Callable[[str, Optional[dict[str, dict]]], Any],
    is_council_fn: Callable[[str], bool],
    multiagent_setting_fn: Callable[[], str],
    count_sources_fn: Callable[[ToolRouter], int],
    decision_model: Optional[Model] = None,
    decision_model_factory: Optional[Callable[[], Optional[Model]]] = None,
    mode: Optional[DeciderMode] = None,
    timeout_sec: float = DEFAULT_DECIDER_TIMEOUT_SEC,
    secrets: Sequence[str] = (),
) -> RoutingDecision:
    """Resolve TINA's Strands topology asynchronously through Stage A -> Stage B -> Stage C."""
    t0 = time.perf_counter()

    def _done(
        topo: MultiAgentMode,
        source: DecisionSource,
        *,
        uncertain: bool = False,
    ) -> RoutingDecision:
        return RoutingDecision(
            topology=topo,
            source=source,
            latency_ms=round((time.perf_counter() - t0) * 1000.0, 4),
            uncertain=uncertain,
        )

    # ---- Stage A: Hard Security & Contract Invariants (100% deterministic code) ----
    if voice_sandbox or output_schema is not None:
        return _done("single", "invariant")

    setting = multiagent_setting_fn()
    if not setting:
        return _done("single", "invariant")

    if not router.trusted_trigger:
        return _done("single", "invariant")

    research_spec = parse_research_fn(raw_prompt, router.mounts)
    if setting == "graph":
        return _done("research_graph" if research_spec is not None else "single", "invariant")
    from llm.openui_prompt import is_explicit_widget_prompt

    # Intentional contract: explicit `/widget` stays single-agent (local interactive widget) even when
    # `TINA_STRANDS_MULTIAGENT=swarm|delegation` so widget prompts never stall in multi-agent debate.
    if research_spec is None and is_explicit_widget_prompt(effective_user):
        return _done("single", "invariant")
    if setting == "swarm":
        return _done("swarm", "invariant")
    if setting == "delegation":
        return _done("delegation" if count_sources_fn(router) >= 1 else "single", "invariant")

    # Auto mode invariants: authenticated `/research`, explicit `/council`, or <2 sources
    if research_spec is not None:
        return _done("research_graph", "invariant")
    if is_council_fn(effective_user):
        return _done("swarm", "invariant")
    if count_sources_fn(router) < 2:
        return _done("single", "invariant")

    # Legacy rule-based kill-switch (`TINA_STRANDS_DECIDER=0|off|rules`)
    active_mode = resolve_decider_mode() if mode is None else mode
    if active_mode == "off":
        return _done("delegation", "rule_based")

    # ---- Stage B: Zero-Latency Semantic Fast-Path ----
    if active_mode in ("heuristic", "hybrid"):
        fast = classify_fast_path(effective_user)
        if fast is not None:
            return _done(fast, "fast_path")
        if active_mode == "heuristic":
            return _done("delegation", "rule_based")

    # ---- Stage C: Strands `LLMDecisionModel` + `Uncertain` Fail-Safe ----
    model_obj = decision_model
    if model_obj is None and decision_model_factory is not None:
        try:
            model_obj = decision_model_factory()
        except Exception as exc:  # noqa: BLE001
            err_s = redact_secrets(str(exc), secrets) if secrets else str(exc)
            logger.warning("Strands Decider model initialization failed; falling back to delegation: %s", err_s[:240])
            return _done("delegation", "error_fallback")

    if model_obj is None:
        return _done("delegation", "rule_based")

    chosen, was_uncertain, err_msg = await _ask_llm_decider(
        effective_user=effective_user,
        decision_model=model_obj,
        timeout_sec=timeout_sec,
        secrets=secrets,
    )
    if chosen is not None:
        return _done(chosen, "llm_decider")
    if was_uncertain:
        return _done("delegation", "uncertain_fallback", uncertain=True)
    if err_msg:
        logger.warning("Strands Decider fell back to delegation (%s)", err_msg)
    return _done("delegation", "error_fallback")


def decide_topology_sync(
    *,
    raw_prompt: str,
    effective_user: str,
    router: ToolRouter,
    voice_sandbox: bool,
    output_schema: Optional[dict],
    parse_research_fn: Callable[[str, Optional[dict[str, dict]]], Any],
    is_council_fn: Callable[[str], bool],
    multiagent_setting_fn: Callable[[], str],
    count_sources_fn: Callable[[ToolRouter], int],
    decision_model: Optional[Model] = None,
    decision_model_factory: Optional[Callable[[], Optional[Model]]] = None,
    mode: Optional[DeciderMode] = None,
    timeout_sec: float = DEFAULT_DECIDER_TIMEOUT_SEC,
    secrets: Sequence[str] = (),
) -> RoutingDecision:
    """Synchronous wrapper around ``decide_topology_async`` for harness turn setup."""
    return _run_coro_sync(
        decide_topology_async(
            raw_prompt=raw_prompt,
            effective_user=effective_user,
            router=router,
            voice_sandbox=voice_sandbox,
            output_schema=output_schema,
            parse_research_fn=parse_research_fn,
            is_council_fn=is_council_fn,
            multiagent_setting_fn=multiagent_setting_fn,
            count_sources_fn=count_sources_fn,
            decision_model=decision_model,
            decision_model_factory=decision_model_factory,
            mode=mode,
            timeout_sec=timeout_sec,
            secrets=secrets,
        )
    )
