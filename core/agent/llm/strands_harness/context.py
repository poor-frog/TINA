"""Strategy-driven context management, L2 Session Archive & Specialist Offload for ``StrandsWorkspaceHarness``.

Uses Strands' first-class ``ContextManager`` + ``Offload`` pipeline backed by:
1. **Primary Agent L2 Session Archive (``LocalFileStorage`` with write-time secret redaction + TTL pruning):**
   When ``chat_root`` and ``session_id`` are available, offloaded tool outputs and summarized turn
   blocks persist under ``<chat_root>/.claude/tina-unified/archives/<safe_session_id>/`` so Turn 2+
   (even across ephemeral ECS container restarts) can retrieve Turn 1 ``[ref: <id>]`` entries on
   demand via ``retrieve_context`` without re-reading large transcripts or hitting Meeting API again.
   Falls back seamlessly to ephemeral L1 ``InMemoryStorage`` when disk storage is unavailable.
2. **Specialist Offload (``build_specialist_context_manager``):**
   Gives read-only multi-agent specialists (``delegation.py`` and ``research_graph.py`` gatherers)
   an isolated ephemeral L1 ``InMemoryStorage`` + ``Offload.truncate`` so oversized transcripts/docs
   never blow sub-agent prompts while keeping ``public_gatherer`` strictly isolated from private disk archives.
3. **Strict Isolation:**
   Voice sandbox (``allowed_tools=()``), strict JSON ``output_schema`` turns, and explicit kill-switch
   (``TINA_STRANDS_CONTEXT_COMPRESSION=0``) return ``context_manager=False`` with zero disk dirs and
   zero ``retrieve_context`` tool registered.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
from pathlib import Path
import re
import shutil
import threading
import time
from typing import TYPE_CHECKING, Any, Callable, Literal, Optional, Sequence, Union

from strands.context_manager import ArchiveConfig, ContextManager, Offload
from strands.storage import InMemoryStorage, LocalFileStorage
from strands.storage.storage import _NAMESPACED, StorageSearchResult
from strands.types.exceptions import StorageError

from llm.http_client import redact_secrets

if TYPE_CHECKING:
    from strands.models import Model
    from strands.types.content import Message

logger = logging.getLogger("tina.strands.context")

DEFAULT_COMPRESSION_THRESHOLD = 0.70
DEFAULT_PRESERVE_RECENT_MESSAGES = 8
DEFAULT_TOOL_OFFLOAD_TOKENS = 2_500
DEFAULT_TOOL_PREVIEW_TOKENS = 900
DEFAULT_ARCHIVE_TTL_HOURS = 72
MAX_ARCHIVE_SESSIONS = 50
MAX_SESSION_ARCHIVE_BYTES = 10 * 1024 * 1024  # 10 MiB hard cap per session
RETRIEVAL_TOOL_NAME = "retrieve_context"
_SAFE_SID_RE = re.compile(r"[^A-Za-z0-9._-]+")

TINA_SUMMARIZATION_SYSTEM_PROMPT = (
    "You are TINA's conversation context compressor.\n"
    "Summarize the earlier turns concisely and factually so the assistant can continue seamlessly.\n"
    "MUST preserve:\n"
    "1. User goals, constraints, language preference, and explicit instructions.\n"
    "2. Exact workspace slugs, `@file:` Markdown paths, `meeting_id`s, task/routine IDs and statuses, "
    "verified HTTP(S) URLs, dates, numbers, and finalized decisions.\n"
    "3. Unresolved open questions or pending follow-ups.\n"
    "Rules:\n"
    "- Never invent facts, IDs, or URLs not present in the messages.\n"
    "- Never include raw secrets, tokens, or API keys.\n"
    "- Omit verbose tool boilerplate and redundant excerpts; keep dense, high-signal bullets."
)


def resolve_context_compression_enabled() -> bool:
    """Return True unless ``TINA_STRANDS_CONTEXT_COMPRESSION`` explicitly disables compression."""
    raw = (os.environ.get("TINA_STRANDS_CONTEXT_COMPRESSION") or "").strip().lower()
    if raw in ("0", "false", "no", "off", "disabled"):
        return False
    return True


def resolve_compression_threshold() -> float:
    """Return proactive context-utilization ratio in ``[0.15, 0.95]`` (default ``0.70``)."""
    raw = (os.environ.get("TINA_STRANDS_COMPRESSION_THRESHOLD") or "").strip()
    if not raw:
        return DEFAULT_COMPRESSION_THRESHOLD
    try:
        val = float(raw)
    except ValueError:
        return DEFAULT_COMPRESSION_THRESHOLD
    if not (val == val):  # NaN check
        return DEFAULT_COMPRESSION_THRESHOLD
    return max(0.15, min(0.95, val))


def resolve_preserve_recent_messages() -> int:
    """Return minimum number of recent messages always kept intact (default ``8``, range ``2..40``)."""
    raw = (os.environ.get("TINA_STRANDS_PRESERVE_RECENT_MESSAGES") or "").strip()
    if not raw:
        return DEFAULT_PRESERVE_RECENT_MESSAGES
    try:
        val = int(raw)
    except ValueError:
        return DEFAULT_PRESERVE_RECENT_MESSAGES
    return max(2, min(40, val))


def resolve_tool_offload_tokens() -> int:
    """Return token threshold above which large tool results offload to L1 Archive (default ``2500``).

    Setting ``0`` / ``off`` / ``false`` / ``none`` / ``disabled`` returns ``0`` and disables tool-result
    truncation while keeping summarization and L1 Archive enabled.
    """
    raw = (os.environ.get("TINA_STRANDS_TOOL_OFFLOAD_TOKENS") or "").strip().lower()
    if not raw:
        return DEFAULT_TOOL_OFFLOAD_TOKENS
    if raw in ("0", "false", "no", "off", "none", "disabled"):
        return 0
    try:
        val = int(raw)
    except ValueError:
        return DEFAULT_TOOL_OFFLOAD_TOKENS
    if val <= 0:
        return 0
    return max(500, min(32_000, val))


def sanitize_archive_session_id(session_id: Optional[str]) -> Optional[str]:
    """Return a filesystem-safe, collision-resistant session directory name, or ``None`` if invalid."""
    raw = (session_id or "").strip()
    if not raw or raw in (".", ".."):
        return None
    cleaned = _SAFE_SID_RE.sub("_", raw).strip("._-")
    if not cleaned or cleaned in (".", "..") or ".." in cleaned:
        return None
    if cleaned != raw or len(cleaned) > 96:
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:8]
        return f"{cleaned[:87]}_{digest}"
    return cleaned


def session_archive_dir(chat_root: Path, session_id: str) -> Optional[Path]:
    """Return the L2 archive directory ``<chat_root>/.claude/tina-unified/archives/<safe_sid>``."""
    safe = sanitize_archive_session_id(session_id)
    if not safe:
        return None
    return Path(chat_root) / ".claude" / "tina-unified" / "archives" / safe


def _prune_stale_archives(
    archives_root: Path,
    *,
    active_sid: str,
    ttl_sec: float = DEFAULT_ARCHIVE_TTL_HOURS * 3600.0,
    max_sessions: int = MAX_ARCHIVE_SESSIONS,
) -> None:
    """Best-effort cleanup of expired or excess session archive directories (never following symlinks)."""
    try:
        entries = [p for p in archives_root.iterdir() if not p.is_symlink() and p.is_dir()]
    except OSError:
        return
    now = time.time()
    kept: list[tuple[float, Path]] = []
    for entry in entries:
        if entry.name == active_sid:
            continue
        try:
            mtime = entry.stat().st_mtime
        except OSError:
            continue
        if ttl_sec > 0 and (now - mtime) > ttl_sec:
            shutil.rmtree(entry, ignore_errors=True)
        else:
            kept.append((mtime, entry))
    # Cap total retained session archive dirs (reserving 1 slot for active_sid).
    limit = max(1, int(max_sessions) - 1)
    if len(kept) > limit:
        kept.sort(key=lambda pair: pair[0])
        for _, stale_dir in kept[: len(kept) - limit]:
            shutil.rmtree(stale_dir, ignore_errors=True)


def _dir_size_bytes(path: Path) -> int:
    total = 0
    try:
        for child in path.rglob("*"):
            if child.is_file():
                try:
                    total += child.stat().st_size
                except OSError:
                    pass
    except OSError:
        pass
    return total


class _RedactingSessionStorage:
    """Session-scoped durable Strands ``Storage`` wrapper enforcing write/read secret scrubbing and byte cap.

    Marked with ``_namespaced = _NAMESPACED`` so Strands ``Archive`` uses the exact session directory
    deterministically across Turn 1, Turn 2, and container restarts instead of random agent UUIDs.
    """

    _namespaced = _NAMESPACED

    def __init__(
        self,
        *,
        session_dir: Path,
        secrets: Sequence[str] = (),
        secrets_provider: Optional[Callable[[], Sequence[str]]] = None,
        max_bytes: int = MAX_SESSION_ARCHIVE_BYTES,
    ) -> None:
        self._session_dir = session_dir
        self._inner = LocalFileStorage(str(session_dir))
        self._static_secrets: tuple[str, ...] = tuple(dict.fromkeys(s for s in secrets if isinstance(s, str) and s))
        self._secrets_provider = secrets_provider
        self._max_bytes = max(64 * 1024, int(max_bytes))
        self._approx_bytes: Optional[int] = None
        self._size_lock = threading.Lock()

    def _current_secrets(self) -> tuple[str, ...]:
        if self._secrets_provider is None:
            return self._static_secrets
        try:
            dyn = self._secrets_provider()
        except Exception:  # noqa: BLE001
            dyn = ()
        if not dyn:
            return self._static_secrets
        return tuple(dict.fromkeys(s for s in (*self._static_secrets, *dyn) if isinstance(s, str) and s))

    def _scrub_bytes(self, data: bytes) -> bytes:
        active_secrets = self._current_secrets()
        if not active_secrets or not data:
            return data
        expanded: list[str] = []
        for sec in active_secrets:
            expanded.append(sec)
            escaped = json.dumps(sec, ensure_ascii=False)[1:-1]
            if escaped != sec:
                expanded.append(escaped)
            ascii_escaped = json.dumps(sec, ensure_ascii=True)[1:-1]
            if ascii_escaped not in expanded:
                expanded.append(ascii_escaped)
        all_forms = tuple(dict.fromkeys(expanded))
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            scrubbed_bin = data
            for form in all_forms:
                fb = form.encode("utf-8", errors="ignore")
                if len(fb) >= 4 and fb in scrubbed_bin:
                    scrubbed_bin = scrubbed_bin.replace(fb, b"[REDACTED]")
            return scrubbed_bin
        scrubbed = redact_secrets(text, all_forms)
        return scrubbed.encode("utf-8") if scrubbed != text else data

    def _resolve_safe_key_path(self, key: str) -> Optional[Path]:
        """Resolve an archive key strictly inside ``self._session_dir`` without following symlinks."""
        if not isinstance(key, str) or "\\" in key:
            return None
        rel = re.sub(r"/+", "/", key).strip("/")
        parts = rel.split("/")
        if not rel or any(part in ("", ".", "..") for part in parts):
            return None
        try:
            root_resolved = self._session_dir.resolve()
            cur = self._session_dir
            if cur.is_symlink():
                return None
            for part in parts:
                cur = cur / part
                if cur.is_symlink():
                    return None
            if not cur.resolve().is_relative_to(root_resolved):
                return None
            return cur
        except OSError:
            return None

    def _key_file_size(self, key: str) -> int:
        target = self._resolve_safe_key_path(key)
        if target is None:
            return 0
        try:
            if target.is_file() and not target.is_symlink():
                return target.stat().st_size
        except OSError:
            pass
        return 0

    async def write(self, key: str, data: bytes) -> None:
        target = self._resolve_safe_key_path(key)
        if target is None:
            raise StorageError("Refusing unsafe or symlinked L2 session archive key.")
        payload = self._scrub_bytes(data)
        with self._size_lock:
            if self._approx_bytes is None:
                self._approx_bytes = _dir_size_bytes(self._session_dir)
            old_size = self._key_file_size(key)
            projected = max(0, self._approx_bytes - old_size) + len(payload)
            if projected > self._max_bytes:
                raise StorageError(
                    f"Session archive size limit ({self._max_bytes} bytes) exceeded; skipping offload write."
                )
        await self._inner.write(key, payload)
        with self._size_lock:
            self._approx_bytes = _dir_size_bytes(self._session_dir)
        try:
            safe_after = self._resolve_safe_key_path(key)
            if safe_after is not None and not safe_after.is_symlink():
                os.chmod(safe_after, 0o600)
        except OSError:
            pass

    async def read(self, key: str) -> Optional[bytes]:
        if self._resolve_safe_key_path(key) is None:
            return None
        raw = await self._inner.read(key)
        if raw is None:
            return None
        return self._scrub_bytes(raw)

    async def delete(self, key: str) -> None:
        if self._resolve_safe_key_path(key) is None:
            return
        old_size = self._key_file_size(key)
        await self._inner.delete(key)
        with self._size_lock:
            if self._approx_bytes is not None and old_size > 0:
                self._approx_bytes = max(0, self._approx_bytes - old_size)

    async def list(self, query: str = "") -> list[str]:
        keys = await self._inner.list(query)
        return [k for k in keys if self._resolve_safe_key_path(k) is not None]

    async def search(self, query: str) -> list[Any]:
        raw_results = await self._inner.search(query)
        scrubbed_results: list[Any] = []
        for item in raw_results:
            if isinstance(item, StorageSearchResult):
                if self._resolve_safe_key_path(item.key) is None:
                    continue
                if item.data is not None:
                    scrubbed_results.append(
                        StorageSearchResult(
                            key=item.key,
                            score=item.score,
                            data=self._scrub_bytes(item.data),
                        )
                    )
                else:
                    scrubbed_results.append(item)
            else:
                scrubbed_results.append(item)
        return scrubbed_results


def _build_session_archive_storage(
    *,
    chat_root: Optional[Path],
    session_id: Optional[str],
    secrets: Sequence[str],
    secrets_provider: Optional[Callable[[], Sequence[str]]],
    persist_archive: bool,
) -> tuple[Any, str]:
    """Return ``(storage_backend, tier_label)`` where tier is ``'session_disk'`` or ``'memory'``."""
    if not persist_archive or chat_root is None or not session_id:
        return InMemoryStorage(), "memory"
    safe_sid = sanitize_archive_session_id(session_id)
    if not safe_sid:
        return InMemoryStorage(), "memory"
    base = Path(chat_root)
    claude_dir = base / ".claude"
    unified_dir = claude_dir / "tina-unified"
    archives_root = unified_dir / "archives"
    session_dir = archives_root / safe_sid
    try:
        base_resolved = base.resolve()
        for ancestor in (claude_dir, unified_dir, archives_root, session_dir):
            if ancestor.is_symlink():
                logger.warning("Refusing symlinked L2 archive path at %s; falling back to L1 memory.", ancestor)
                return InMemoryStorage(), "memory"
        archives_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        session_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        for ancestor in (claude_dir, unified_dir, archives_root, session_dir):
            if ancestor.is_symlink():
                logger.warning("Refusing symlinked L2 archive path at %s; falling back to L1 memory.", ancestor)
                return InMemoryStorage(), "memory"
        expected = base_resolved / ".claude" / "tina-unified" / "archives" / safe_sid
        if session_dir.resolve() != expected or not session_dir.resolve().is_relative_to(base_resolved):
            logger.warning("Refusing escaped L2 archive path %s; falling back to L1 memory.", session_dir)
            return InMemoryStorage(), "memory"
        for target_dir in (archives_root, session_dir):
            try:
                os.chmod(target_dir, 0o700)
            except OSError:
                pass
        try:
            os.utime(session_dir, None)
        except OSError:
            pass
        _prune_stale_archives(archives_root, active_sid=safe_sid)
        return (
            _RedactingSessionStorage(
                session_dir=session_dir,
                secrets=secrets,
                secrets_provider=secrets_provider,
            ),
            "session_disk",
        )
    except OSError as exc:
        logger.warning("L2 session archive unavailable at %s (%s); falling back to L1 memory.", session_dir, exc)
        return InMemoryStorage(), "memory"


def build_context_manager(
    *,
    aux_model: Optional[Model] = None,
    voice_sandbox: bool = False,
    structured_output: bool = False,
    enabled: Optional[bool] = None,
    compression_threshold: Optional[float] = None,
    preserve_recent_messages: Optional[int] = None,
    tool_offload_tokens: Optional[int] = None,
    tool_preview_tokens: Optional[int] = None,
    enable_archive: bool = True,
    chat_root: Optional[Path] = None,
    session_id: Optional[str] = None,
    secrets: Sequence[str] = (),
    secrets_provider: Optional[Callable[[], Sequence[str]]] = None,
    persist_archive: bool = True,
) -> tuple[Union[ContextManager, Literal[False]], bool]:
    """Construct TINA's Strands ``ContextManager`` + L2 Session Archive (or L1 in-memory fallback).

    Voice sandbox, strict JSON ``output_schema`` turns, and explicit opt-out
    (``TINA_STRANDS_CONTEXT_COMPRESSION=0``) always return ``(False, False)`` so neither
    extra latency, summary prose, disk dirs, nor ``retrieve_context`` ever leaks into isolated turns.
    """
    active = resolve_context_compression_enabled() if enabled is None else bool(enabled)
    if voice_sandbox or structured_output or not active:
        return False, False

    threshold = (
        resolve_compression_threshold()
        if compression_threshold is None
        else max(0.15, min(0.95, float(compression_threshold)))
    )
    preserve = (
        resolve_preserve_recent_messages()
        if preserve_recent_messages is None
        else max(2, min(40, int(preserve_recent_messages)))
    )
    offload_thresh = (
        resolve_tool_offload_tokens()
        if tool_offload_tokens is None
        else (0 if int(tool_offload_tokens) <= 0 else max(500, min(32_000, int(tool_offload_tokens))))
    )

    summarize_cfg: dict[str, object] = {
        "system_prompt": TINA_SUMMARIZATION_SYSTEM_PROMPT,
    }
    if aux_model is not None:
        summarize_cfg["model"] = aux_model

    strategies = []
    if offload_thresh > 0:
        default_preview = min(DEFAULT_TOOL_PREVIEW_TOKENS, max(200, offload_thresh // 3))
        preview = (
            default_preview
            if tool_preview_tokens is None
            else max(100, min(offload_thresh - 100, int(tool_preview_tokens)))
        )
        strategies.append(
            Offload.truncate("tool_results", {"preview_tokens": preview}).when(
                block_threshold=offload_thresh,
            )
        )
    strategies.append(
        Offload.summarize("*", summarize_cfg).when(
            context_utilization=threshold,
            preserve_recent=preserve,
        )
    )

    archive_cfg: Union[ArchiveConfig, Literal[False]]
    if enable_archive:
        storage_backend, _tier = _build_session_archive_storage(
            chat_root=chat_root,
            session_id=session_id,
            secrets=secrets,
            secrets_provider=secrets_provider,
            persist_archive=persist_archive,
        )
        archive_cfg = ArchiveConfig(storage=storage_backend, retrieval_tool=True)
    else:
        archive_cfg = False

    mgr = ContextManager(strategies=strategies, archive=archive_cfg)
    return mgr, True


def build_specialist_context_manager(
    *,
    enabled: Optional[bool] = None,
    tool_offload_tokens: Optional[int] = None,
    tool_preview_tokens: Optional[int] = None,
) -> tuple[Union[ContextManager, Literal[False]], bool]:
    """Construct an isolated ephemeral L1 ``Offload.truncate`` ContextManager for read-only sub-agents.

    Each specialist (``delegation.py`` and ``research_graph.py`` gatherers) receives its own fresh
    ``InMemoryStorage`` — never sharing private L2 disk archives — so ``public_gatherer`` stays
    structurally isolated from private workspace data while oversized transcripts/docs still offload cleanly.
    """
    active = resolve_context_compression_enabled() if enabled is None else bool(enabled)
    if not active:
        return False, False

    offload_thresh = (
        resolve_tool_offload_tokens()
        if tool_offload_tokens is None
        else (0 if int(tool_offload_tokens) <= 0 else max(500, min(32_000, int(tool_offload_tokens))))
    )
    if offload_thresh <= 0:
        return False, False

    default_preview = min(DEFAULT_TOOL_PREVIEW_TOKENS, max(200, offload_thresh // 3))
    preview = (
        default_preview
        if tool_preview_tokens is None
        else max(100, min(offload_thresh - 100, int(tool_preview_tokens)))
    )
    strategies = [
        Offload.truncate("tool_results", {"preview_tokens": preview}).when(
            block_threshold=offload_thresh,
        )
    ]
    mgr = ContextManager(
        strategies=strategies,
        archive=ArchiveConfig(storage=InMemoryStorage(), retrieval_tool=True),
    )
    return mgr, True


def archive_storage_tier(ctx_manager: Union[ContextManager, Literal[False], None]) -> str:
    """Return ``'session_disk'`` (L2), ``'memory'`` (L1), or ``'off'`` for OTEL trace attributes."""
    if not isinstance(ctx_manager, ContextManager):
        return "off"
    explicit = getattr(ctx_manager, "_archive_explicit_storage", None)
    if isinstance(explicit, _RedactingSessionStorage):
        return "session_disk"
    return "memory"


def flatten_messages_for_toolless_pass(
    messages: list[Message],
    run_prompt: str,
) -> tuple[list[Message], str]:
    """Flatten toolUse/toolResult blocks into strictly alternating plain-text messages for ``tools=[]`` passes.

    Bedrock Converse rejects ``toolUse``/``toolResult`` blocks when ``toolConfig`` is absent, and
    Anthropic/Bedrock reject consecutive ``role='user'`` turns. Flattening guarantees every
    synthesis/repair/recovery call succeeds across all 5 dialects.
    """
    flattened: list[tuple[str, str]] = []
    for msg in messages:
        role = "assistant" if msg.get("role") == "assistant" else "user"
        parts: list[str] = []
        for block in msg.get("content") or []:
            if not isinstance(block, dict):
                continue
            if isinstance(block.get("text"), str) and block["text"].strip():
                parts.append(block["text"].strip())
            elif isinstance(block.get("toolUse"), dict):
                tu = block["toolUse"]
                tname = str(tu.get("name") or "tool")
                inp = tu.get("input")
                try:
                    args_str = json.dumps(inp, ensure_ascii=False)[:400]
                except (TypeError, ValueError):
                    args_str = str(inp)[:400]
                parts.append(f"[Called tool {tname}({args_str})]")
            elif isinstance(block.get("toolResult"), dict):
                tr = block["toolResult"]
                status = str(tr.get("status") or "success")
                tr_texts: list[str] = []
                for tb in tr.get("content") or []:
                    if not isinstance(tb, dict):
                        continue
                    if isinstance(tb.get("text"), str):
                        tr_texts.append(tb["text"])
                    elif "json" in tb:
                        try:
                            tr_texts.append(json.dumps(tb["json"], ensure_ascii=False))
                        except (TypeError, ValueError):
                            tr_texts.append(str(tb["json"]))
                body = "\n".join(t for t in tr_texts if t).strip()[:4000]
                parts.append(f"[Tool result ({status}): {body}]")
        combined = "\n".join(parts).strip()
        if not combined:
            continue
        if flattened and flattened[-1][0] == role:
            prev_role, prev_text = flattened[-1]
            flattened[-1] = (prev_role, f"{prev_text}\n\n{combined}")
        else:
            flattened.append((role, combined))

    while flattened and flattened[0][0] != "user":
        flattened.pop(0)

    effective_prompt = run_prompt
    if flattened and flattened[-1][0] == "user":
        _, trailing_user = flattened.pop()
        effective_prompt = f"{trailing_user}\n\n{run_prompt}".strip()

    out: list[Message] = [
        {"role": role, "content": [{"text": text}]}  # type: ignore[typeddict-item]
        for role, text in flattened
    ]
    return out, effective_prompt
