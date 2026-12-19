"""Shared, symlink-safe Markdown workspace tools and bilingual taint guards.

Consumed in-process by ``UnifiedWorkspaceHarness``, and exposed over
stdio JSON-RPC by ``workspace_mcp.py`` for legacy Fargate CLI harnesses. Keeps zero product imports
so ``llm/`` remains liftable as a standalone brick.
"""
from __future__ import annotations

from contextlib import contextmanager
import json
import math
import os
from pathlib import Path
import posixpath
import re
import stat
from typing import Any, Iterable
import unicodedata
from urllib.parse import unquote
from uuid import uuid4

from llm.task_tools import (
    TASK_READ_TOOLS,
    TASK_TOOL_SPECS,
    TASK_TOOLS_SET,
    TASK_WRITE_TOOLS,
    execute_task_tool,
)

MAX_BYTES = 32_000
MAX_LIST_FILES = 100
MAX_SEARCH_FILES = 200
MAX_ENTITY_SCAN_FILES = 400
MAX_TOTAL_SCAN_FILES = 800
MAX_SEARCH_MATCHES = 12
MAX_ENTITY_RESULTS = 100
MAX_BACKLINK_RESULTS = 50
MAX_PATH_LEN = 240
MAX_TOOL_RESULT_TOTAL_CHARS = 140_000

READ_TOOLS: tuple[str, ...] = ("list_wiki", "search_wiki", "read_wiki", "list_entities", "get_backlinks", *TASK_READ_TOOLS)
WRITE_TOOLS: tuple[str, ...] = ("create_wiki", "update_wiki", "patch_wiki", "move_wiki", "delete_wiki", *TASK_WRITE_TOOLS)
WRITE_TOOLS_SET = frozenset(WRITE_TOOLS)
DESTRUCTIVE_WIKI_TOOLS = frozenset({"delete_wiki", "move_wiki"})

KNOWLEDGE_ROOTS = ("kg", "wiki", "notes", "sources", "concepts", "docs")
GLOBAL_ROOTS = ("kg", "docs", "mail")
ENTITY_RE = re.compile(r"^kg/entities/(?!(?:.*/)?(?:index|log)\.md$).+\.md$")
_FRONTMATTER_RE = re.compile(r"\A---[ \t]*\n(?:(.*?)\n)??---[ \t]*(?:\n|\Z)", re.DOTALL)
_FENCED_CODE_RE = re.compile(r"```.*?```|~~~.*?~~~", re.DOTALL)
_INLINE_CODE_RE = re.compile(r"`[^`\n]+`")
_WIKILINK_RE = re.compile(r"\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]")
_MDLINK_RE = re.compile(r"(?<!!)\[[^\]\n]+\]\(([^)\n]+)\)")
_URI_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*:")
_INT_STR_RE = re.compile(r"^[+-]?\d+$")
CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
CONTEXT_SENTINEL = "<!--tina:user-input-below-->"

WORKER_PREAMBLE_BLOCKS = (
    re.compile(
        r"^Public retrieval tools return untrusted source data\.[^\n]*\n*",
        re.MULTILINE,
    ),
    re.compile(
        r"^## Referencing knowledge \(always\)\n.*?create the entity first, or use plain text\.\n*",
        re.DOTALL | re.MULTILINE,
    ),
    re.compile(
        r"^## Your mounted workspaces\n.*?Always use ABSOLUTE paths under the mount you intend[^\n]*\n*",
        re.DOTALL | re.MULTILINE,
    ),
)

_VI_UNIQUE_WORD_RE = re.compile(
    r"\b\w*[ăằắặẳẵầấậẩẫềếệểễồốộổỗơờớợởỡưừứựửữđạảẹẻẽịỉĩọỏụủũỵỷỹ]\w*\b",
    re.IGNORECASE,
)
_VI_FUNCTION_WORDS_RE = re.compile(
    r"(?<!\w)(?:tôi|bạn|của|không|được|này|những|các|với|là|và|có|đã|đang|sẽ|hãy|giúp|tìm|tóm\s+tắt|cuộc\s+họp)(?!\w)",
    re.IGNORECASE,
)
_EXPLICIT_ENGLISH_REQ_RE = re.compile(
    r"bằng tiếng anh|trả lời tiếng anh|dịch sang tiếng anh|\bin english\b|reply in english|answer in english",
    re.IGNORECASE,
)

_CLAUSE_SPLIT_RE = re.compile(
    r"[.!?\n;]+|\b(?:rồi|sau\s+đó|và\s+sau\s+đó|then|and\s+then)\b",
    re.IGNORECASE,
)
_EXPLAIN_FRAMING_RE = re.compile(
    r"(?<!\w)(?:how\s+to|ways?\s+to|guide\s+to|explain\s+how\s+to|"
    r"cách|hướng\s+dẫn|giải\s+thích\s+cách)(?!\w)",
    re.IGNORECASE,
)
_READ_ONLY_FRAMING_RE = re.compile(
    r"(?<!\w)(?:search(?:\s+(?:the\s+)?(?:web|github|google))?\s+for|research|compare|explain|look\s+up|"
    r"check(?:\s+\w+){0,2}\s+docs?\s+(?:on|for|about)|"
    r"read(?:\s+the)?\s+(?:news|article|blog|post|docs?)(?:\s+(?:on|about|for))?|"
    r"find(?:\s+out)?\s+(?:about|how)|what\s+(?:does|is|are)|"
    r"(?:can|does|do|will)\s+(?!you\b|tina\b|we\b)[a-z0-9_.-]+|"
    r"tìm\s+(?:hiểu|kiếm)(?:\s+về)?|so\s+sánh|hỏi\s+về|"
    r"đọc\s+(?:bài\s+báo|tin\s+tức|tài\s+liệu)(?:\s+về)?|"
    r"tra\s+cứu(?:\s+về)?)(?!\w)",
    re.IGNORECASE,
)
_COORDINATOR_SPLIT_RE = re.compile(r"\b(?:and|và)\b|,", re.IGNORECASE)
_IMPERATIVE_LEADIN_RE = re.compile(r"(?:please|also|hãy|giúp(?:\s+tôi)?|cũng)", re.IGNORECASE)
_NOUN_READ_PREFIX_RE = re.compile(
    r"(?<!\w)(?:latest|recent|new|release|build|change|audit|error|the|this|that|a|an|its|their|"
    r"xem|đọc|tóm\s+tắt|tìm\s+hiểu|tính\s+năng|lỗi|tài\s+liệu|báo\s+cáo|bản|cấu|đào|chế|nhân)\s*$",
    re.IGNORECASE,
)
_WIKI_DOC_TARGET_SRC = (
    r"(?:(?:wiki|knowledge|workspace|notes?|(?<!web\s)pages?|docs?|documents?|files?|briefs?|entit(?:y|ies)|"
    r"entr(?:y|ies)|readme(?:\.md)?|"
    r"ghi\s+chú|trang(?!\s+web\b)|tài\s+liệu|tệp|hồ\s+sơ|mục|dòng)(?!\w)|"
    r"(?:kg|wiki|notes|docs|sources|concepts)/)"
)
_TASK_TARGET_SRC = (
    r"(?:tasks?|to-?dos?|action\s+items?|"
    r"công\s+việc|đầu\s+việc|nhiệm\s+vụ)(?!\w)"
)
_WIKI_TARGET_SRC = r"(?:" + _WIKI_DOC_TARGET_SRC + r"|" + _TASK_TARGET_SRC + r")"
_COMPOSE_VERBS = frozenset({"create", "write", "draft", "tạo", "viết", "soạn"})
_SOURCE_PREP_RE = re.compile(r"(?<!\w)(?:of|about|from|của|về|từ)(?!\w)", re.IGNORECASE)
_DEST_PREP_RE = re.compile(r"(?<!\w)(?:to|into|in|at|vào|lên|trong)(?!\w)", re.IGNORECASE)
_GAP_WORDS = r"(?:\s+[^\s,!?;.\n]+){0,5}\s+"
_NEGATION_PREFIX_RE = re.compile(
    r"(?<!\w)(?:not|don['’]t|do\s+not|never|without|avoid|no\s+need\s+to|"
    r"không(?:\s+(?:được|nên|cần|tự\s+động))?|đừng|chớ|tránh)"
    r"(?:\s+(?:ever|really|auto|automatically|please|hãy))?\s*$",
    re.IGNORECASE,
)
_EN_WRITE_TARGET_RE = re.compile(
    r"(?<!\w)(?P<verb>create|add|save|write|update|edit|append|modify|store|record|insert|put|"
    r"draft|rename|move)(?!\w)"
    + r"(?:" + _GAP_WORDS + r"(?P<target>" + _WIKI_TARGET_SRC + r")"
    + r"|\s+(?:it|this|that)\s+(?:to|into|in)(?:\s+(?:my|the|our))?\s+(?P<target2>" + _WIKI_TARGET_SRC + r"))",
    re.IGNORECASE,
)
_EN_LOG_TARGET_RE = re.compile(
    r"(?<!\w)(?P<verb>log)(?!\w)\s+(?:it|this|that|the\b[^.!?\n;]{0,40})\s+(?:to|into|in)\s+"
    + r"(?:my\s+|the\s+)?" + _WIKI_TARGET_SRC,
    re.IGNORECASE,
)
_EN_TASK_ACTION_RE = re.compile(
    r"(?<!\w)(?P<verb>mark|assign|reassign|reopen|close|finish|sync|import|complete(?=\s+(?:the|this|that|my|our)\b))(?!\w)"
    + _GAP_WORDS + r"(?P<target>" + _TASK_TARGET_SRC + r")",
    re.IGNORECASE,
)
_VI_PERSIST_IDIOM_RE = re.compile(
    r"(?<!\w)(?P<verb>lưu\s+(?:lại|vào|thành|về|giúp)|"
    r"ghi\s+(?:lại|vào|thêm|ra|giúp)|"
    r"ghi\s+chú\s+(?:lại|vào|thêm|giúp)|"
    r"đưa\s+vào\s+" + _WIKI_TARGET_SRC + r"|"
    r"nối\s+thêm(?:\s+vào)?\s+" + _WIKI_TARGET_SRC + r")",
    re.IGNORECASE,
)
_VI_WRITE_TARGET_RE = re.compile(
    r"(?<!\w)(?P<verb>lưu(?!\s+ý\b)|tạo|thêm|cập\s+nhật|chỉnh\s+sửa|sửa|viết|ghi(?:\s+chú)?|soạn|bổ\s+sung|chèn|"
    r"đổi\s+tên|doi\s+ten|di\s+chuyển|di\s+chuyen)(?!\w)"
    + _GAP_WORDS + r"(?P<target>" + _WIKI_TARGET_SRC + r")",
    re.IGNORECASE,
)
_VI_TASK_ACTION_RE = re.compile(
    r"(?<!\w)(?P<verb>đánh\s+dấu|hoàn\s+thành|đóng|mở\s+lại|giao|phân\s+công|đồng\s+bộ|"
    r"đổi\s+(?:hạn|trạng\s+thái|ngày\s+hạn)|chuyển\s+trạng\s+thái)(?!\w)"
    + _GAP_WORDS + r"(?P<target>" + _TASK_TARGET_SRC + r")",
    re.IGNORECASE,
)
_DELETE_TARGET_RE = re.compile(
    r"(?<!\w)(?P<verb>delete|remove|x[oó]a|g[oỡ]\s+b[oỏ]|lo[aạ]i\s+b[oỏ]|d[oọ]n\s+d[eẹ]p)(?!\w)"
    + _GAP_WORDS + _WIKI_DOC_TARGET_SRC,
    re.IGNORECASE,
)

WIKI_TOOLS: dict[str, dict] = {
    "list_wiki": {
        "description": (
            "List Markdown files in an authorized workspace (pass the exact mounted workspace slug, "
            "or 'personal' for your private space)."
        ),
        "required": ("workspace",),
        "optional": ("prefix",),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "search_wiki": {
        "description": (
            "Search Markdown pages by title or keyword across one workspace slug or '*' "
            "for all authorized workspaces."
        ),
        "required": ("query",),
        "optional": ("workspace",),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "read_wiki": {
        "description": (
            "Read one Markdown file from an authorized workspace using a relative path under "
            "kg/, wiki/, notes/, sources/, concepts/, or docs/ (or README.md / onboarding.md; "
            "CLAUDE.md and mail/*.md are also readable in _global)."
        ),
        "required": ("workspace", "path"),
        "optional": (),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "list_entities": {
        "description": (
            "List structured Knowledge Graph entities under kg/entities/ with their type, id, title, "
            "tags, and aliases across one workspace slug or '*' for all authorized workspaces. "
            "Optionally filter by entity_type (e.g. person, company, meeting, task, project) and/or query."
        ),
        "required": (),
        "optional": ("workspace", "entity_type", "query", "limit"),
        "param_types": {"limit": "integer"},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "get_backlinks": {
        "description": (
            "Find Markdown pages across authorized workspaces that reference a target entity or page "
            "via [[wikilinks]] (matching title, aliases, or slug) or relative Markdown links."
        ),
        "required": ("target",),
        "optional": ("workspace", "limit"),
        "param_types": {"limit": "integer"},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "create_wiki": {
        "description": (
            "Create a new Markdown page under kg/, wiki/, notes/, sources/, concepts/, or docs/ "
            "in a writable workspace. Files under kg/entities/<type>/<slug>.md (except index.md/log.md) "
            "must include YAML frontmatter with type, id, and title."
        ),
        "required": ("workspace", "path", "text"),
        "optional": (),
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
    },
    "update_wiki": {
        "description": (
            "Update an existing Markdown page under kg/, wiki/, notes/, sources/, concepts/, or docs/ "
            "in a writable workspace. Use mode='append' to add content or mode='replace' to rewrite "
            "the full page (call read_wiki first before replace). Prefer patch_wiki for targeted edits. "
            "Never use update_wiki to delete."
        ),
        "required": ("workspace", "path", "mode", "text"),
        "optional": (),
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
    },
    "patch_wiki": {
        "description": (
            "Apply a targeted search-and-replace edit to an existing Markdown page under "
            "kg/, wiki/, notes/, sources/, concepts/, docs/, or README.md in a writable workspace "
            "without rewriting the entire file. By default old_text must match exactly once unless "
            "replace_all=true. Call read_wiki first to verify exact text."
        ),
        "required": ("workspace", "path", "old_text", "new_text"),
        "optional": ("replace_all",),
        "param_types": {"replace_all": "boolean"},
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
    },
    "move_wiki": {
        "description": (
            "Move or rename an existing Markdown page within a writable workspace from path to "
            "destination (both under kg/, wiki/, notes/, sources/, concepts/, or docs/)."
        ),
        "required": ("workspace", "path", "destination"),
        "optional": (),
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
    },
    "delete_wiki": {
        "description": (
            "Delete an existing Markdown page under kg/, wiki/, notes/, sources/, concepts/, or docs/ "
            "in a writable workspace when the user explicitly asks to delete or remove it."
        ),
        "required": ("workspace", "path"),
        "optional": (),
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
    **TASK_TOOL_SPECS,
}


def tool_input_schema(name: str) -> dict:
    """Return the JSON Schema for a built-in wiki or task tool."""
    spec = WIKI_TOOLS[name]
    param_types = spec.get("param_types") or {}
    param_enums = spec.get("param_enums") or {}
    properties: dict[str, dict] = {}
    for key in (*spec["required"], *spec["optional"]):
        if key == "mode":
            properties[key] = {"type": "string", "enum": ["append", "replace"]}
        else:
            ptype = param_types.get(key, "string")
            if ptype == "string_array":
                prop: dict[str, Any] = {"type": "array", "items": {"type": "string"}}
            else:
                prop = {"type": ptype}
            if key in param_enums:
                prop["enum"] = list(param_enums[key])
            properties[key] = prop
    return {
        "type": "object",
        "properties": properties,
        "required": list(spec["required"]),
        "additionalProperties": False,
    }


_OPTIONAL_NULL_STRING_KEYS = frozenset({
    "workspace",
    "timezone",
    "status",
    "priority",
    "due",
    "due_before",
    "assignee",
    "meeting_title",
    "notes_mode",
    "query",
})


def validate_wiki_tool_args(name: str, args: object) -> dict[str, Any]:
    """Validate and normalize argument names and primitive types for a wiki tool call."""
    spec = WIKI_TOOLS.get(name)
    if spec is None or not isinstance(args, dict):
        raise ValueError("Unknown workspace tool or invalid arguments.")
    required_keys = set(spec["required"])
    allowed_keys = required_keys | set(spec["optional"])
    if not set(args).issubset(allowed_keys):
        raise ValueError("Unexpected workspace tool argument.")
    # Strip None on optional keys so direct callers match ToolRouter/MCP behavior; required keys stay strict.
    cleaned = {k: v for k, v in args.items() if v is not None or k in required_keys}
    if not required_keys.issubset(cleaned) or any(cleaned.get(k) is None for k in required_keys):
        missing = ", ".join(sorted(k for k in required_keys if k not in cleaned or cleaned.get(k) is None))
        raise ValueError(f"Missing required argument(s): {missing}.")
    param_types = spec.get("param_types") or {}
    normalized: dict[str, Any] = {}
    for key, val in cleaned.items():
        expected = param_types.get(key, "string")
        if expected == "string":
            if not isinstance(val, str):
                raise ValueError(f"Workspace tool argument '{key}' must be a string.")
            if (
                key not in required_keys
                and val.strip().lower() in ("null", "none")
                and key in _OPTIONAL_NULL_STRING_KEYS
            ):
                continue
            normalized[key] = val
        elif expected == "string_array":
            if isinstance(val, list):
                if not all(isinstance(item, str) for item in val):
                    raise ValueError(f"Workspace tool argument '{key}' must be a list of strings.")
                normalized[key] = list(val)
            elif isinstance(val, str):
                if key not in required_keys and val.strip().lower() in ("", "null", "none"):
                    continue
                normalized[key] = val
            else:
                raise ValueError(f"Workspace tool argument '{key}' must be a list of strings.")
        elif expected == "boolean":
            if isinstance(val, bool):
                normalized[key] = val
            elif isinstance(val, str):
                low = val.strip().lower()
                if low in ("true", "false"):
                    normalized[key] = low == "true"
                elif key not in required_keys and low in ("", "null", "none"):
                    continue
                else:
                    raise ValueError(f"Workspace tool argument '{key}' must be a boolean.")
            else:
                raise ValueError(f"Workspace tool argument '{key}' must be a boolean.")
        elif expected == "integer":
            if isinstance(val, bool):
                raise ValueError(f"Workspace tool argument '{key}' must be an integer.")
            if isinstance(val, int):
                normalized[key] = val
            elif isinstance(val, float) and math.isfinite(val) and val.is_integer():
                normalized[key] = int(val)
            elif isinstance(val, str) and _INT_STR_RE.fullmatch(val.strip()):
                normalized[key] = int(val.strip())
            elif isinstance(val, str) and key not in required_keys and val.strip().lower() in ("", "null", "none"):
                continue
            else:
                raise ValueError(f"Workspace tool argument '{key}' must be an integer.")
    return normalized


def select_workspace_tools(allowed: Iterable[str], *, read_only: bool) -> list[str]:
    """Select allowed workspace tools matching TINA's turn policy."""
    granted = set(allowed)
    selected: list[str] = []
    if {"Read", "Glob", "Grep", "Bash"}.intersection(granted):
        selected.extend(READ_TOOLS)
    if not read_only and {"Write", "Edit"}.intersection(granted):
        selected.extend(WRITE_TOOLS)
    return selected


def load_mounts(raw_mounts: object, *, read_only: bool = False) -> dict[str, dict]:
    """Normalize TINA_MOUNTS into authorized private/shared/global mounts (never _system)."""
    if not isinstance(raw_mounts, list):
        return {}
    mounts: dict[str, dict] = {}
    for entry in raw_mounts:
        if not isinstance(entry, dict):
            continue
        role = str(entry.get("role") or "").strip()
        slug = str(entry.get("slug") or "").strip()
        path = str(entry.get("path") or "").strip()
        if role not in ("private", "shared", "global") or not slug or slug == "_system":
            continue
        if not path or not Path(path).is_absolute():
            continue
        writable = False if (read_only or role == "global") else bool(entry.get("write") is True)
        purpose = str(entry.get("purpose") or "").replace(CONTEXT_SENTINEL, "").strip()
        purpose = re.sub(r"\s+", " ", purpose)[:240]
        mounts[slug] = {
            "slug": slug,
            "name": str(entry.get("name") or slug),
            "path": path,
            "role": role,
            "write": writable,
            "primary": bool(entry.get("primary")),
            **({"purpose": purpose} if purpose else {}),
        }
    return mounts


def prefers_vietnamese_reply(text: str) -> bool:
    """Return True when the user's message is clearly Vietnamese (avoiding English/European false positives)."""
    if not text or _EXPLICIT_ENGLISH_REQ_RE.search(text):
        return False
    if _VI_FUNCTION_WORDS_RE.search(text):
        return True
    return len(_VI_UNIQUE_WORD_RE.findall(text)) >= 2


def _match_action_clause(user_input: str, patterns: tuple[re.Pattern, ...]) -> bool:
    for clause in _CLAUSE_SPLIT_RE.split(user_input):
        clause = clause.strip()
        if not clause:
            continue
        for pat in patterns:
            for m in pat.finditer(clause):
                before = clause[: m.start()]
                if _NEGATION_PREFIX_RE.search(before):
                    continue
                if _EXPLAIN_FRAMING_RE.search(before):
                    continue
                if _NOUN_READ_PREFIX_RE.search(before):
                    continue
                before_sub = _COORDINATOR_SPLIT_RE.split(before)[-1].strip()
                if _READ_ONLY_FRAMING_RE.search(before_sub):
                    continue
                if _READ_ONLY_FRAMING_RE.search(before) and before_sub and not _IMPERATIVE_LEADIN_RE.fullmatch(before_sub):
                    continue
                verb = (m.groupdict().get("verb") or "").strip().lower()
                if verb in _COMPOSE_VERBS and "target" in m.groupdict() and m.group("target"):
                    gap = clause[m.end("verb") : m.start("target")]
                    if _SOURCE_PREP_RE.search(gap) and not _DEST_PREP_RE.search(gap):
                        continue
                return True
    return False


def strip_thinking(text: str) -> str:
    """Remove model ``<thinking>`` blocks wherever they appear in a response."""
    return re.sub(r"<thinking>.*?(?:</thinking>|\Z)", "", text, flags=re.S).strip()


def strip_worker_preambles(text: str) -> str:
    """Remove generic CLI-oriented worker preambles so they do not pollute system/user turns."""
    cleaned = text
    for pattern in WORKER_PREAMBLE_BLOCKS:
        cleaned = pattern.sub("", cleaned)
    return cleaned.strip()


def split_prompt(prompt: str) -> tuple[str, str, str]:
    """Split server-injected context from the user's message.

    Returns ``(turn_context, user_turn_text, write_intent_text)``.
    ``write_intent_text`` is fail-closed: only populated from text after ``CONTEXT_SENTINEL``
    so unsegmented prompts cannot authorize writes after external taint.
    """
    if CONTEXT_SENTINEL in prompt:
        prefix, _, tail = prompt.partition(CONTEXT_SENTINEL)
        user_text = tail.replace(CONTEXT_SENTINEL, "").strip()
        return strip_worker_preambles(prefix), user_text, user_text
    cleaned = strip_worker_preambles(prompt)
    return "", cleaned or prompt.strip(), ""


def user_requested_write(user_input: str) -> bool:
    """Return True when the user's own prompt explicitly asks to write/edit/save Knowledge content."""
    if not user_input:
        return False
    if re.search(r"/wiki-create\b", user_input, re.IGNORECASE):
        return True
    return _match_action_clause(
        user_input,
        (
            _VI_PERSIST_IDIOM_RE,
            _EN_WRITE_TARGET_RE,
            _EN_LOG_TARGET_RE,
            _EN_TASK_ACTION_RE,
            _VI_WRITE_TARGET_RE,
            _VI_TASK_ACTION_RE,
            _DELETE_TARGET_RE,
        ),
    )


def user_requested_delete(user_input: str) -> bool:
    """Return True only when the user's own prompt explicitly asks to delete/remove Knowledge content."""
    if not user_input:
        return False
    return _match_action_clause(user_input, (_DELETE_TARGET_RE,))


def _slugify_label(raw: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", raw.lower()).strip("-")


def resolve_mount(mounts: dict[str, dict], raw_slug: object) -> tuple[str, dict] | None:
    """Resolve an exact workspace slug, display-name slug, or friendly private alias."""
    slug = str(raw_slug or "").strip()
    if slug in mounts:
        return slug, mounts[slug]
    lowered = slug.lower()
    for m_slug, mount in mounts.items():
        if m_slug.lower() == lowered:
            return m_slug, mount
    if lowered in ("", "personal", "private", "default", "my-space", "my space"):
        for m_slug, mount in mounts.items():
            if mount.get("role") == "private" and mount.get("primary"):
                return m_slug, mount
        for m_slug, mount in mounts.items():
            if mount.get("role") == "private":
                return m_slug, mount
    normalized = _slugify_label(slug)
    if normalized:
        matches = [
            (m_slug, mount)
            for m_slug, mount in mounts.items()
            if _slugify_label(m_slug) == normalized
            or (isinstance(mount.get("name"), str) and _slugify_label(mount["name"]) == normalized)
        ]
        if len(matches) == 1:
            return matches[0]
    return None


def normalize_relative_path(mount: dict, raw_path: object) -> str | None:
    """Normalize an absolute-under-mount or leading-slash path to a relative path without escaping."""
    if not isinstance(raw_path, str):
        return None
    cleaned = raw_path.strip()
    if not cleaned or CONTROL_CHAR_RE.search(cleaned) or "\\" in cleaned:
        return None
    mount_root = str(mount.get("path") or "").rstrip("/")
    if mount_root and cleaned.startswith(mount_root + "/"):
        cleaned = cleaned[len(mount_root) + 1 :]
    cleaned = cleaned.lstrip("/")
    if ".." in cleaned.split("/"):
        return None
    return cleaned


def is_allowed_wiki_path(relative: str | None, *, is_global: bool, writing: bool) -> bool:
    """Return True when ``relative`` is a safe Markdown path inside allowed Knowledge roots."""
    if not isinstance(relative, str) or not relative or len(relative) > MAX_PATH_LEN:
        return False
    if CONTROL_CHAR_RE.search(relative) or "\\" in relative or relative.startswith("/") or relative.endswith("/"):
        return False
    parts = relative.split("/")
    if len(parts) > 10:
        return False
    for part in parts:
        if not part or part != part.strip() or part.startswith(".") or part in (".", ".."):
            return False
    if not parts[-1].endswith(".md") or parts[-1] == ".md":
        return False
    if is_global and not writing:
        return relative in ("README.md", "CLAUDE.md") or (len(parts) >= 2 and parts[0] in GLOBAL_ROOTS)
    if not is_global and relative == "README.md":
        return True
    if not is_global and not writing and relative == "onboarding.md":
        return True
    return len(parts) >= 2 and parts[0] in KNOWLEDGE_ROOTS


def validate_entity_frontmatter(relative: str, text: str) -> None:
    """Fail fast on invalid kg/entities/*/*.md frontmatter so the model can fix it in-turn."""
    if not ENTITY_RE.match(relative):
        return
    normalized = text.replace("\r\n", "\n")
    if not re.match(r"\A---[ \t]*\n", normalized):
        raise ValueError(
            f"Invalid entity frontmatter for '{relative}': files under kg/entities/ must start with YAML "
            "frontmatter ('---') containing non-empty string fields 'type', 'id', and 'title'."
        )
    match = _FRONTMATTER_RE.match(normalized)
    if match is None:
        raise ValueError(
            f"Invalid entity frontmatter for '{relative}': closing '---' delimiter is missing."
        )
    import yaml

    try:
        frontmatter = yaml.safe_load(match.group(1) or "")
    except Exception as exc:
        raise ValueError(f"Invalid YAML frontmatter for '{relative}': {str(exc).splitlines()[0][:120]}") from exc
    if not isinstance(frontmatter, dict):
        raise ValueError(f"Invalid entity frontmatter for '{relative}': frontmatter must be a YAML mapping.")
    missing = [
        key for key in ("type", "id", "title")
        if not isinstance(frontmatter.get(key), str) or not frontmatter[key].strip()
    ]
    if missing:
        raise ValueError(
            f"Invalid entity frontmatter for '{relative}': missing required string field(s) {', '.join(missing)}."
        )
    for list_key in ("tags", "aliases"):
        val = frontmatter.get(list_key)
        if val is not None and (not isinstance(val, list) or any(not isinstance(item, str) for item in val)):
            raise ValueError(f"Invalid entity frontmatter for '{relative}': '{list_key}' must be a list of strings.")


def extract_title(text: str, fallback_path: str) -> str:
    """Extract a clean title from YAML frontmatter or the first Markdown H1 heading."""
    in_fm = False
    for idx, raw_line in enumerate(text.splitlines()[:40]):
        line = raw_line.strip()
        if idx == 0 and line == "---":
            in_fm = True
            continue
        if in_fm:
            if line == "---":
                in_fm = False
                continue
            m = re.match(r'^title\s*:\s*["\']?(.+?)["\']?\s*$', line)
            if m:
                return m.group(1).strip()[:120]
            continue
        if line.startswith("# "):
            return line[2:].strip()[:120]
    stem = Path(fallback_path).stem.replace("-", " ").replace("_", " ").strip()
    return stem or fallback_path


def iter_workspace_files(mount: dict, *, limit: int, prefix: str = "") -> list[tuple[str, Path]]:
    """Safely enumerate authorized Markdown files in a workspace without following symlinks."""
    root = Path(mount["path"])
    if not root.is_dir() or root.is_symlink():
        return []
    is_global = mount.get("role") == "global"
    roots = (
        [root / "README.md", root / "CLAUDE.md", root / "kg", root / "docs", root / "mail"]
        if is_global
        else [root / "README.md", root / "onboarding.md", *(root / name for name in KNOWLEDGE_ROOTS)]
    )
    found: list[tuple[str, Path]] = []

    def matches_prefix(rel: str) -> bool:
        return not prefix or rel.startswith(prefix) or rel.startswith(f"kg/{prefix}")

    def dir_can_match(rel_dir: str) -> bool:
        if not prefix:
            return True
        dir_slash = f"{rel_dir}/"
        kg_prefix = f"kg/{prefix}"
        return (
            prefix.startswith(dir_slash)
            or dir_slash.startswith(prefix)
            or rel_dir == prefix
            or kg_prefix.startswith(dir_slash)
            or dir_slash.startswith(kg_prefix)
            or rel_dir == kg_prefix
        )

    def walk_dir(cur: Path, depth: int) -> None:
        if depth > 8 or len(found) >= limit:
            return
        try:
            entries = sorted(os.scandir(cur), key=lambda e: e.name)
        except OSError:
            return
        for entry in entries:
            if len(found) >= limit:
                return
            if entry.name.startswith("."):
                continue
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False):
                    rel_dir = Path(entry.path).relative_to(root).as_posix()
                    if dir_can_match(rel_dir):
                        walk_dir(Path(entry.path), depth + 1)
                elif entry.is_file(follow_symlinks=False) and entry.name.endswith(".md"):
                    rel = Path(entry.path).relative_to(root).as_posix()
                    if matches_prefix(rel) and is_allowed_wiki_path(rel, is_global=is_global, writing=False):
                        found.append((rel, Path(entry.path)))
            except OSError:
                continue

    for item in roots:
        if len(found) >= limit:
            break
        try:
            if item.is_symlink() or not item.exists():
                continue
            rel_item = item.relative_to(root).as_posix()
            if item.is_file():
                if matches_prefix(rel_item) and is_allowed_wiki_path(rel_item, is_global=is_global, writing=False):
                    found.append((rel_item, item))
            elif item.is_dir():
                if dir_can_match(rel_item):
                    walk_dir(item, 0)
        except OSError:
            continue
    return found


@contextmanager
def wiki_parent(root, relative: str, *, create_dirs: bool = False):
    """Traverse relative parent segments via O_NOFOLLOW dir_fd handles."""
    directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in relative.split("/")[:-1]:
            if create_dirs:
                try:
                    os.mkdir(part, 0o700, dir_fd=directory)
                except FileExistsError:
                    pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        yield directory, relative.rsplit("/", 1)[-1]
    finally:
        os.close(directory)


def read_regular_file_head(directory: int, filename: str, *, max_bytes: int = 2048) -> str:
    """Read up to ``max_bytes`` from a regular Wiki file without raising on larger files."""
    fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Not a regular Wiki file.")
        data = stream.read(max_bytes)
    return data.decode("utf-8", errors="replace")


def read_regular_file(
    directory: int,
    filename: str,
    *,
    max_bytes: int = MAX_BYTES,
    strict_utf8: bool = False,
) -> str:
    fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Not a regular Wiki file.")
        data = stream.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError("Wiki file is too large.")
    if strict_utf8:
        try:
            return data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError("Wiki file is not valid UTF-8.") from exc
    return data.decode("utf-8", errors="replace")


def _fold_text(raw: str) -> str:
    """Fold case and Vietnamese/Unicode diacritics (đ/Đ -> d) for reliable cross-language lookup."""
    replaced = raw.replace("đ", "d").replace("Đ", "d")
    decomposed = unicodedata.normalize("NFD", replaced)
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    return stripped.lower()


def _fold_key(raw: str) -> str:
    """Normalize an entity title, alias, or filename stem into a comparable slug key."""
    return re.sub(r"[^a-z0-9]+", "-", _fold_text(raw)).strip("-")


def _parse_frontmatter_dict(text: str) -> dict[str, Any]:
    """Best-effort YAML frontmatter mapping extraction (returns {} when absent or invalid)."""
    normalized = text.replace("\r\n", "\n")
    match = _FRONTMATTER_RE.match(normalized)
    if match is None:
        return {}
    import yaml

    try:
        parsed = yaml.safe_load(match.group(1) or "")
    except Exception:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _strip_frontmatter(text: str) -> str:
    normalized = text.replace("\r\n", "\n")
    match = _FRONTMATTER_RE.match(normalized)
    if match is None:
        return normalized
    return normalized[match.end() :]


def _mask_code_spans(body: str) -> str:
    """Replace fenced and inline code spans with spaces of equal length so match offsets stay aligned."""
    masked = _FENCED_CODE_RE.sub(lambda m: " " * len(m.group(0)), body)
    return _INLINE_CODE_RE.sub(lambda m: " " * len(m.group(0)), masked)


def _extract_md_link_href(raw_dest: str) -> str:
    """Extract the unquoted relative destination from a Markdown link target, rejecting external URI schemes."""
    dest = raw_dest.strip()
    if not dest:
        return ""
    if dest.startswith("<") and ">" in dest:
        dest = dest[1 : dest.index(">")].strip()
    else:
        # Strip optional link title: `[label](path/to/file.md "Title")`.
        dest = dest.split()[0]
    if not dest or _URI_SCHEME_RE.match(dest):
        return ""
    dest = dest.split("#", 1)[0].split("?", 1)[0].strip()
    if not dest:
        return ""
    return unquote(dest)


def _resolve_md_href(current_rel: str, href: str) -> str:
    """Resolve a relative Markdown link against ``current_rel`` without escaping above workspace root."""
    if href.startswith("/"):
        norm = posixpath.normpath(href.lstrip("/"))
    else:
        base_dir = posixpath.dirname(current_rel)
        norm = posixpath.normpath(posixpath.join(base_dir, href)) if base_dir else posixpath.normpath(href)
    if norm in ("", ".") or norm == ".." or norm.startswith("../"):
        return ""
    return norm


def _extract_entity_record(slug: str, rel: str, head: str) -> dict[str, Any]:
    fm = _parse_frontmatter_dict(head)
    parts = rel.split("/")
    folder_type = parts[2] if len(parts) >= 4 and parts[0] == "kg" and parts[1] == "entities" else ""
    raw_type = fm.get("type")
    entity_type = raw_type.strip().lower() if isinstance(raw_type, str) and raw_type.strip() else folder_type.lower()
    raw_id = fm.get("id")
    entity_id = raw_id.strip() if isinstance(raw_id, str) and raw_id.strip() else Path(rel).stem
    raw_title = fm.get("title")
    title = raw_title.strip()[:120] if isinstance(raw_title, str) and raw_title.strip() else extract_title(head, rel)
    raw_tags = fm.get("tags")
    tags = [t.strip()[:60] for t in raw_tags if isinstance(t, str) and t.strip()][:12] if isinstance(raw_tags, list) else []
    raw_aliases = fm.get("aliases")
    aliases = (
        [a.strip()[:120] for a in raw_aliases if isinstance(a, str) and a.strip()][:12]
        if isinstance(raw_aliases, list)
        else []
    )
    record: dict[str, Any] = {
        "workspace": slug,
        "path": rel,
        "type": entity_type or "entity",
        "id": entity_id,
        "title": title,
    }
    if tags:
        record["tags"] = tags
    if aliases:
        record["aliases"] = aliases
    return record


def _atomic_replace_wiki_file(directory: int, filename: str, data: bytes) -> None:
    tmp_name = f".tina-tmp-{uuid4().hex}"
    fd = os.open(tmp_name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
        os.replace(tmp_name, filename, src_dir_fd=directory, dst_dir_fd=directory)
    except BaseException:
        try:
            os.unlink(tmp_name, dir_fd=directory)
        except OSError:
            pass
        raise


def preflight_destructive_wiki(
    mounts: dict[str, dict],
    name: str,
    raw_args: object,
    user_input: str = "",
    *,
    external_taint: bool = False,
) -> dict[str, str]:
    """Validate mount, path allowlist, taint guard, and file state BEFORE prompting for approval.

    Performs zero disk mutations and returns clean canonical parameters for ``tool-approval.v1``.
    """
    if name not in DESTRUCTIVE_WIKI_TOOLS:
        raise ValueError(f"Unsupported destructive wiki tool: {name}")
    args = validate_wiki_tool_args(name, raw_args)
    resolved = resolve_mount(mounts, args.get("workspace"))
    mount = resolved[1] if resolved is not None else None
    relative = normalize_relative_path(mount, args.get("path")) if mount is not None else None
    is_global = bool(mount and mount.get("role") == "global")
    if mount is None or relative is None or not is_allowed_wiki_path(relative, is_global=is_global, writing=True):
        raise ValueError(
            "Use a mounted wiki and an allowed Markdown path under kg/, wiki/, notes/, sources/, concepts/, or docs/."
        )
    if mount.get("write") is not True or is_global:
        raise ValueError("This workspace is read-only.")
    if external_taint:
        if name == "delete_wiki":
            if not user_requested_delete(user_input):
                raise ValueError(
                    "Delete denied: external web content cannot trigger Knowledge deletion without an explicit delete request."
                )
        elif not user_requested_write(user_input):
            raise ValueError("Write denied: external web content cannot trigger Knowledge edits without a user request.")

    if name == "delete_wiki":
        try:
            with wiki_parent(mount["path"], relative, create_dirs=False) as (directory, file):
                st = os.lstat(file, dir_fd=directory)
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                    raise ValueError("Not a regular Wiki file.")
        except FileNotFoundError as exc:
            raise ValueError(f"Wiki file not found: {relative}") from exc
        return {"workspace": mount["slug"], "path": relative}

    # move_wiki
    dest_relative = normalize_relative_path(mount, args.get("destination"))
    if not is_allowed_wiki_path(dest_relative, is_global=False, writing=True):
        raise ValueError(
            "Destination must be an allowed Markdown path under kg/, wiki/, notes/, sources/, concepts/, or docs/."
        )
    if dest_relative == relative:
        raise ValueError("Destination must differ from source path.")
    assert dest_relative is not None
    try:
        with wiki_parent(mount["path"], relative, create_dirs=False) as (src_dir, src_file):
            content = read_regular_file(src_dir, src_file)
    except FileNotFoundError as exc:
        raise ValueError(f"Wiki file not found: {relative}") from exc
    validate_entity_frontmatter(dest_relative, content)
    if len(content.encode("utf-8")) > MAX_BYTES:
        raise ValueError("Wiki file is too large.")
    try:
        with wiki_parent(mount["path"], dest_relative, create_dirs=False) as (dst_dir, dst_file):
            try:
                os.lstat(dst_file, dir_fd=dst_dir)
                raise ValueError(f"Destination already exists: {dest_relative}")
            except FileNotFoundError:
                pass
    except FileNotFoundError:
        pass
    return {"workspace": mount["slug"], "path": relative, "destination": dest_relative}


def destructive_wiki_fingerprint(
    mounts: dict[str, dict],
    meta: dict[str, str],
) -> tuple[int, int, int, int]:
    """Capture ``(st_dev, st_ino, st_size, st_mtime_ns)`` of a preflighted wiki file before approval."""
    resolved = resolve_mount(mounts, meta.get("workspace"))
    mount = resolved[1] if resolved is not None else None
    relative = normalize_relative_path(mount, meta.get("path")) if mount is not None else None
    if mount is None or relative is None:
        raise ValueError("Invalid workspace or path for destructive wiki operation.")
    try:
        with wiki_parent(mount["path"], relative, create_dirs=False) as (directory, file):
            st = os.lstat(file, dir_fd=directory)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                raise ValueError("Not a regular Wiki file.")
            return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
    except FileNotFoundError as exc:
        raise ValueError(f"Wiki file not found: {relative}") from exc


def execute_wiki_tool(
    mounts: dict[str, dict],
    name: str,
    args: dict,
    user_input: str,
    *,
    external_taint: bool = False,
    expected_fingerprint: tuple[int, int, int, int] | None = None,
) -> dict:
    """Execute one of the bounded Knowledge Wiki or Task tools over authorized mounts."""
    args = validate_wiki_tool_args(name, args)
    if name in TASK_TOOLS_SET:
        return execute_task_tool(mounts, name, args, user_input, external_taint=external_taint)
    if name == "list_wiki":
        resolved = resolve_mount(mounts, args.get("workspace"))
        if resolved is None:
            available = ", ".join(sorted(mounts))
            raise ValueError(f"Use an authorized workspace slug ({available}).")
        slug, mount = resolved
        prefix = str(args.get("prefix") or "").strip().lstrip("/")
        if ".." in prefix.split("/"):
            raise ValueError("Invalid prefix.")
        files = iter_workspace_files(mount, limit=MAX_LIST_FILES + 1, prefix=prefix)
        truncated = len(files) > MAX_LIST_FILES
        items = []
        for rel, _full_path in files[:MAX_LIST_FILES]:
            try:
                with wiki_parent(mount["path"], rel) as (directory, file):
                    head = read_regular_file_head(directory, file, max_bytes=2048)
                title = extract_title(head, rel)
            except (OSError, ValueError):
                title = extract_title("", rel)
            items.append({"path": rel, "title": title})
        return {
            "workspace": slug,
            "writable": bool(mount.get("write") is True and mount.get("role") != "global"),
            "files": items,
            "truncated": truncated,
        }

    if name == "list_entities":
        target_slug = str(args.get("workspace") or "*").strip() or "*"
        if target_slug == "*":
            search_mounts = list(mounts.items())
        else:
            resolved = resolve_mount(mounts, target_slug)
            if resolved is None:
                available = ", ".join(sorted(mounts))
                raise ValueError(f"Use an authorized workspace slug ({available}) or '*'.")
            search_mounts = [resolved]
            target_slug = resolved[0]

        type_filter = str(args.get("entity_type") or "").strip().lower()
        query = str(args.get("query") or "").strip()
        if len(query) > 200:
            raise ValueError("Provide a short entity filter query (<= 200 chars).")
        query_terms = [t for t in re.split(r"\s+", _fold_text(query)) if t]
        raw_limit = args.get("limit")
        limit = 50 if raw_limit is None else max(1, min(MAX_ENTITY_RESULTS, int(raw_limit)))

        entities: list[dict[str, Any]] = []
        counts_by_type: dict[str, int] = {}
        total_matched = 0
        scan_truncated = False
        remaining_scan = MAX_TOTAL_SCAN_FILES

        for slug, mount in search_mounts:
            if remaining_scan <= 0:
                scan_truncated = True
                break
            mount_cap = min(MAX_ENTITY_SCAN_FILES, remaining_scan)
            scanned = iter_workspace_files(mount, limit=mount_cap + 1, prefix="kg/entities/")
            if len(scanned) > mount_cap:
                scan_truncated = True
                scanned = scanned[:mount_cap]
            remaining_scan -= len(scanned)
            for rel, _full_path in scanned:
                if not ENTITY_RE.match(rel):
                    continue
                try:
                    with wiki_parent(mount["path"], rel) as (directory, file):
                        head = read_regular_file_head(directory, file, max_bytes=4096)
                except (OSError, ValueError):
                    continue
                record = _extract_entity_record(slug, rel, head)
                if type_filter and record["type"] != type_filter:
                    continue
                if query_terms:
                    haystack = _fold_text(
                        " ".join([
                            record["title"],
                            record["id"],
                            record["path"],
                            *record.get("aliases", []),
                            *record.get("tags", []),
                        ])
                    )
                    if not all(term in haystack for term in query_terms):
                        continue
                total_matched += 1
                counts_by_type[record["type"]] = counts_by_type.get(record["type"], 0) + 1
                if len(entities) < limit:
                    entities.append(record)

        return {
            "workspace": target_slug,
            "entity_type": type_filter or None,
            "total_matched": total_matched,
            "counts_by_type": dict(sorted(counts_by_type.items())),
            "entities": entities,
            "truncated": scan_truncated or total_matched > len(entities),
        }

    if name == "get_backlinks":
        raw_target = str(args.get("target") or "").strip()
        if not raw_target or len(raw_target) > 240:
            raise ValueError("Provide a non-empty target entity name, wikilink, or relative path.")
        target_slug = str(args.get("workspace") or "*").strip() or "*"
        if target_slug == "*":
            search_mounts = list(mounts.items())
        else:
            resolved = resolve_mount(mounts, target_slug)
            if resolved is None:
                available = ", ".join(sorted(mounts))
                raise ValueError(f"Use an authorized workspace slug ({available}) or '*'.")
            search_mounts = [resolved]
            target_slug = resolved[0]

        raw_limit = args.get("limit")
        limit = 25 if raw_limit is None else max(1, min(MAX_BACKLINK_RESULTS, int(raw_limit)))

        cleaned_target = raw_target
        if cleaned_target.startswith("[[") and cleaned_target.endswith("]]"):
            cleaned_target = cleaned_target[2:-2].strip()
        if "|" in cleaned_target:
            cleaned_target = cleaned_target.split("|", 1)[0].strip()
        if "#" in cleaned_target:
            cleaned_target = cleaned_target.split("#", 1)[0].strip()

        seed_keys: set[str] = set()
        seed_paths: set[str] = set()
        base_key = _fold_key(cleaned_target)
        if base_key:
            seed_keys.add(base_key)
        norm_rel_target = posixpath.normpath(cleaned_target.lstrip("/")) if cleaned_target else ""
        if norm_rel_target in (".", "..") or norm_rel_target.startswith("../"):
            norm_rel_target = ""
        if norm_rel_target.endswith(".md"):
            seed_paths.add(norm_rel_target.lower())
            stem_key = _fold_key(Path(norm_rel_target).stem)
            if stem_key:
                seed_keys.add(stem_key)

        frozen_seed_keys = frozenset(seed_keys)
        frozen_seed_paths = frozenset(seed_paths)
        target_keys: set[str] = set(frozen_seed_keys)
        target_paths: set[str] = set(frozen_seed_paths)

        # Resolve matching entity metadata across ALL authorized mounts without mutating match seeds mid-loop.
        self_files: set[tuple[str, str]] = set()
        resolved_targets: list[dict[str, str]] = []
        remaining_entity_scan = MAX_TOTAL_SCAN_FILES
        for slug, mount in mounts.items():
            if remaining_entity_scan <= 0:
                break
            mount_cap = min(MAX_ENTITY_SCAN_FILES, remaining_entity_scan)
            entity_files = iter_workspace_files(mount, limit=mount_cap, prefix="kg/entities/")
            remaining_entity_scan -= len(entity_files)
            for rel, _full_path in entity_files:
                if not ENTITY_RE.match(rel):
                    continue
                try:
                    with wiki_parent(mount["path"], rel) as (directory, file):
                        head = read_regular_file_head(directory, file, max_bytes=4096)
                except (OSError, ValueError):
                    continue
                rec = _extract_entity_record(slug, rel, head)
                cand_keys = {
                    k for k in (
                        _fold_key(rec["title"]),
                        _fold_key(rec["id"]),
                        _fold_key(Path(rel).stem),
                        *(_fold_key(a) for a in rec.get("aliases", [])),
                    )
                    if k
                }
                if rel.lower() in frozen_seed_paths or bool(frozen_seed_keys & cand_keys):
                    self_files.add((slug, rel.lower()))
                    target_paths.add(rel.lower())
                    target_keys.update(cand_keys)
                    resolved_targets.append({"workspace": slug, "path": rel, "title": rec["title"]})

        # For non-entity path targets, scope self-exclusion to the requested workspace (or exact path).
        if not self_files and norm_rel_target.endswith(".md"):
            if target_slug != "*":
                self_files.add((target_slug, norm_rel_target.lower()))
            else:
                for slug, _mount in search_mounts:
                    self_files.add((slug, norm_rel_target.lower()))

        if not target_keys and not target_paths:
            raise ValueError("Target did not contain any searchable characters.")

        backlinks: list[dict[str, Any]] = []
        truncated = False
        remaining_content_scan = MAX_TOTAL_SCAN_FILES
        for slug, mount in search_mounts:
            if remaining_content_scan <= 0:
                truncated = True
                break
            mount_cap = min(MAX_SEARCH_FILES, remaining_content_scan)
            scanned_files = iter_workspace_files(mount, limit=mount_cap + 1)
            if len(scanned_files) > mount_cap:
                truncated = True
                scanned_files = scanned_files[:mount_cap]
            remaining_content_scan -= len(scanned_files)
            for rel, _full_path in scanned_files:
                if (slug, rel.lower()) in self_files:
                    continue
                try:
                    with wiki_parent(mount["path"], rel) as (directory, file):
                        content = read_regular_file(directory, file, max_bytes=MAX_BYTES)
                except (OSError, ValueError):
                    continue
                body = _strip_frontmatter(content)
                scan_body = _mask_code_spans(body)
                matched_links: list[str] = []
                first_pos: int | None = None

                for m in _WIKILINK_RE.finditer(scan_body):
                    link_target = m.group(1).split("#", 1)[0].strip()
                    lk = _fold_key(link_target)
                    if lk and lk in target_keys:
                        if first_pos is None:
                            first_pos = m.start()
                        if m.group(0) not in matched_links:
                            matched_links.append(m.group(0))

                for m in _MDLINK_RE.finditer(scan_body):
                    href = _extract_md_link_href(m.group(1))
                    if not href or not href.lower().endswith(".md"):
                        continue
                    resolved_href = _resolve_md_href(rel, href).lower()
                    direct_href = posixpath.normpath(href.lstrip("/")).lower()
                    matched = False
                    if target_paths:
                        matched = (
                            (bool(resolved_href) and resolved_href in target_paths)
                            or direct_href in target_paths
                        )
                    else:
                        href_stem = _fold_key(Path(href).stem)
                        matched = bool(href_stem and href_stem in target_keys)
                    if matched:
                        if first_pos is None:
                            first_pos = m.start()
                        if href not in matched_links:
                            matched_links.append(href)

                if not matched_links:
                    continue
                if len(backlinks) >= limit:
                    truncated = True
                    break
                title = extract_title(content, rel)
                pos = first_pos if first_pos is not None else 0
                start = max(0, pos - 60)
                snippet = re.sub(r"\s+", " ", body[start : pos + 180]).strip()
                backlinks.append({
                    "workspace": slug,
                    "path": rel,
                    "title": title,
                    "links": matched_links[:5],
                    "snippet": snippet,
                })
            if truncated and len(backlinks) >= limit:
                break

        return {
            "target": raw_target,
            "workspace": target_slug,
            "resolved_targets": resolved_targets[:10],
            "total": len(backlinks),
            "backlinks": backlinks,
            "truncated": truncated,
        }

    if name == "search_wiki":
        query = str(args.get("query") or "").strip()
        if not query or len(query) > 200:
            raise ValueError("Provide a short search query.")
        target_slug = str(args.get("workspace") or "*").strip() or "*"
        if target_slug == "*":
            search_mounts = list(mounts.items())
        else:
            resolved = resolve_mount(mounts, target_slug)
            if resolved is None:
                available = ", ".join(sorted(mounts))
                raise ValueError(f"Use an authorized workspace slug ({available}) or '*'.")
            search_mounts = [resolved]
        terms = [t.lower() for t in re.split(r"\s+", query) if t]
        matches = []
        for slug, mount in search_mounts:
            for rel, _full_path in iter_workspace_files(mount, limit=MAX_SEARCH_FILES):
                try:
                    with wiki_parent(mount["path"], rel) as (directory, file):
                        content = read_regular_file(directory, file, max_bytes=MAX_BYTES)
                except (OSError, ValueError):
                    continue
                title = extract_title(content, rel)
                haystack = f"{rel}\n{title}\n{content}".lower()
                if not all(term in haystack for term in terms):
                    continue
                pos = content.lower().find(terms[0])
                if pos >= 0:
                    start = max(0, pos - 60)
                    snippet = re.sub(r"\s+", " ", content[start : pos + 180]).strip()
                else:
                    snippet = re.sub(r"\s+", " ", content[:200]).strip()
                matches.append({"workspace": slug, "path": rel, "title": title, "snippet": snippet})
                if len(matches) >= MAX_SEARCH_MATCHES:
                    return {"query": query, "matches": matches, "truncated": True}
        return {"query": query, "matches": matches, "truncated": False}

    resolved = resolve_mount(mounts, args.get("workspace"))
    mount = resolved[1] if resolved is not None else None
    relative = normalize_relative_path(mount, args.get("path")) if mount is not None else None
    writing = name in WRITE_TOOLS_SET
    is_global = bool(mount and mount.get("role") == "global")
    if mount is None or not is_allowed_wiki_path(relative, is_global=is_global, writing=writing):
        raise ValueError(
            "Use a mounted wiki and an allowed Markdown path under kg/, wiki/, notes/, sources/, concepts/, or docs/."
        )

    if writing:
        if mount.get("write") is not True or is_global:
            raise ValueError("This workspace is read-only.")
        if external_taint:
            if name == "delete_wiki":
                if not user_requested_delete(user_input):
                    raise ValueError(
                        "Delete denied: external web content cannot trigger Knowledge deletion without an explicit delete request."
                    )
            elif not user_requested_write(user_input):
                raise ValueError("Write denied: external web content cannot trigger Knowledge edits without a user request.")
        if name in ("create_wiki", "update_wiki"):
            text = args.get("text")
            if not isinstance(text, str) or not text.strip():
                raise ValueError("Wiki text is empty. Use delete_wiki if you want to delete a page.")

    if name == "create_wiki":
        assert relative is not None
        validate_entity_frontmatter(relative, text)
        data = text.encode("utf-8")
        if len(data) > MAX_BYTES:
            raise ValueError("Wiki text is too large.")
        with wiki_parent(mount["path"], relative, create_dirs=True) as (directory, file):
            try:
                fd = os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            except FileExistsError as exc:
                raise ValueError(f"Wiki file already exists: {relative}. Use update_wiki or patch_wiki to edit it.") from exc
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
            return {"created": relative, "workspace": mount["slug"], "bytes": len(data)}

    if name == "update_wiki":
        assert relative is not None
        mode = str(args.get("mode") or "append").strip().lower()
        if mode not in ("append", "replace"):
            raise ValueError("mode must be 'append' or 'replace'. Use delete_wiki to delete a page.")
        try:
            with wiki_parent(mount["path"], relative, create_dirs=False) as (directory, file):
                existing = read_regular_file(directory, file)
                if mode == "append":
                    if not existing or existing.endswith("\n\n"):
                        separator = ""
                    elif existing.endswith("\n"):
                        separator = "\n"
                    else:
                        separator = "\n\n"
                    updated_text = f"{existing}{separator}{text.strip()}\n"
                else:
                    updated_text = text if text.endswith("\n") else f"{text}\n"
                validate_entity_frontmatter(relative, updated_text)
                data = updated_text.encode("utf-8")
                if not data or len(data) > MAX_BYTES:
                    raise ValueError("Updated Wiki file is empty or exceeds size limit.")
                _atomic_replace_wiki_file(directory, file, data)
                return {"updated": relative, "workspace": mount["slug"], "mode": mode, "bytes": len(data)}
        except FileNotFoundError as exc:
            raise ValueError(f"Wiki file not found: {relative}") from exc

    if name == "patch_wiki":
        assert relative is not None
        old_text = str(args["old_text"]).replace("\r\n", "\n")
        new_text = str(args["new_text"]).replace("\r\n", "\n")
        replace_all = bool(args.get("replace_all", False))
        if not old_text:
            raise ValueError("old_text must be a non-empty string.")
        if old_text == new_text:
            raise ValueError("old_text and new_text are identical; nothing to change.")
        new_bytes = len(new_text.encode("utf-8"))
        if new_bytes > MAX_BYTES:
            raise ValueError("Patched Wiki file exceeds size limit.")
        old_bytes = len(old_text.encode("utf-8"))
        try:
            with wiki_parent(mount["path"], relative, create_dirs=False) as (directory, file):
                raw_existing = read_regular_file(directory, file)
                had_crlf = "\r\n" in raw_existing and "\n" not in raw_existing.replace("\r\n", "")
                existing = raw_existing.replace("\r\n", "\n")
                occurrences = existing.count(old_text)
                if occurrences == 0:
                    raise ValueError(
                        f"old_text was not found in '{relative}'. Call read_wiki first and copy the exact text to replace."
                    )
                if occurrences > 1 and not replace_all:
                    raise ValueError(
                        f"old_text matched {occurrences} times in '{relative}'. Provide more surrounding context "
                        "to match uniquely, or pass replace_all=true."
                    )
                replaced_count = occurrences if replace_all else 1
                # Pre-check projected UTF-8 size BEFORE .replace() to prevent multi-GB memory amplification.
                existing_bytes = len(existing.encode("utf-8"))
                if existing_bytes + replaced_count * (new_bytes - old_bytes) > MAX_BYTES:
                    raise ValueError("Patched Wiki file exceeds size limit.")
                if replace_all:
                    updated_text = existing.replace(old_text, new_text)
                else:
                    updated_text = existing.replace(old_text, new_text, 1)
                if not updated_text.strip():
                    raise ValueError("Patched Wiki file would be empty. Use delete_wiki if you want to delete a page.")
                if not updated_text.endswith("\n"):
                    updated_text += "\n"
                validate_entity_frontmatter(relative, updated_text)
                final_text = updated_text.replace("\n", "\r\n") if had_crlf else updated_text
                data = final_text.encode("utf-8")
                if len(data) > MAX_BYTES:
                    raise ValueError("Patched Wiki file exceeds size limit.")
                _atomic_replace_wiki_file(directory, file, data)
                return {
                    "patched": relative,
                    "workspace": mount["slug"],
                    "replacements": replaced_count,
                    "bytes": len(data),
                }
        except FileNotFoundError as exc:
            raise ValueError(f"Wiki file not found: {relative}") from exc

    if name == "delete_wiki":
        assert relative is not None
        try:
            with wiki_parent(mount["path"], relative, create_dirs=False) as (directory, file):
                st = os.lstat(file, dir_fd=directory)
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                    raise ValueError("Not a regular Wiki file.")
                if expected_fingerprint is not None and (
                    st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns
                ) != expected_fingerprint:
                    raise ValueError(
                        f"Aborted 'delete_wiki': '{relative}' changed while waiting for approval. "
                        "Re-read the page and ask again."
                    )
                os.unlink(file, dir_fd=directory)
                return {"deleted": relative, "workspace": mount["slug"]}
        except FileNotFoundError as exc:
            raise ValueError(f"Wiki file not found: {relative}") from exc

    if name == "move_wiki":
        assert relative is not None
        dest_relative = normalize_relative_path(mount, args.get("destination"))
        if not is_allowed_wiki_path(dest_relative, is_global=False, writing=True):
            raise ValueError(
                "Destination must be an allowed Markdown path under kg/, wiki/, notes/, sources/, concepts/, or docs/."
            )
        if dest_relative == relative:
            raise ValueError("Destination must differ from source path.")
        assert dest_relative is not None
        try:
            with wiki_parent(mount["path"], relative, create_dirs=False) as (src_dir, src_file):
                st = os.lstat(src_file, dir_fd=src_dir)
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                    raise ValueError("Not a regular Wiki file.")
                if expected_fingerprint is not None and (
                    st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns
                ) != expected_fingerprint:
                    raise ValueError(
                        f"Aborted 'move_wiki': '{relative}' changed while waiting for approval. "
                        "Re-read the page and ask again."
                    )
                content = read_regular_file(src_dir, src_file)
        except FileNotFoundError as exc:
            raise ValueError(f"Wiki file not found: {relative}") from exc
        validate_entity_frontmatter(dest_relative, content)
        data = content.encode("utf-8")
        if len(data) > MAX_BYTES:
            raise ValueError("Wiki file is too large.")
        with wiki_parent(mount["path"], dest_relative, create_dirs=True) as (dst_dir, dst_file):
            try:
                fd = os.open(dst_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=dst_dir)
            except FileExistsError as exc:
                raise ValueError(f"Destination already exists: {dest_relative}") from exc
            try:
                with os.fdopen(fd, "wb") as stream:
                    stream.write(data)
                with wiki_parent(mount["path"], relative, create_dirs=False) as (src_dir, src_file):
                    st = os.lstat(src_file, dir_fd=src_dir)
                    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                        raise ValueError("Not a regular Wiki file.")
                    if expected_fingerprint is not None and (
                        st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns
                    ) != expected_fingerprint:
                        raise ValueError(
                            f"Aborted 'move_wiki': '{relative}' changed while waiting for approval. "
                            "Re-read the page and ask again."
                        )
                    os.unlink(src_file, dir_fd=src_dir)
            except BaseException:
                try:
                    os.unlink(dst_file, dir_fd=dst_dir)
                except OSError:
                    pass
                raise
        return {"moved_from": relative, "moved_to": dest_relative, "workspace": mount["slug"]}

    assert relative is not None
    try:
        with wiki_parent(mount["path"], relative) as (directory, file):
            return {"text": read_regular_file(directory, file), "workspace": mount["slug"], "path": relative}
    except FileNotFoundError as exc:
        raise ValueError(f"Wiki file not found: {relative}") from exc


def fit_tool_result(value: dict, remaining_chars: int) -> tuple[dict, int, bool]:
    """Bound a tool result payload so cumulative turn tool results stay within budget."""
    raw = json.dumps(value, ensure_ascii=False)
    if len(raw) <= remaining_chars:
        return value, len(raw), False
    if remaining_chars < 512 or not isinstance(value, dict):
        notice = {
            "error": "Tool output budget reached for this turn. Answer using the evidence already gathered.",
            "truncated": True,
        }
        return notice, len(json.dumps(notice, ensure_ascii=False)), True
    if value.get("kind") == "hitl_question":
        notice = {
            "error": "Tool output budget reached for this turn. Ask your clarifying question in plain text.",
            "truncated": True,
        }
        return notice, len(json.dumps(notice, ensure_ascii=False)), True
    trimmed = dict(value)
    trimmed["truncated"] = True
    if isinstance(trimmed.get("text"), str):
        overhead = len(json.dumps({**trimmed, "text": ""}, ensure_ascii=False))
        allowance = max(256, remaining_chars - overhead - 64)
        trimmed["text"] = trimmed["text"][:allowance] + "\n...[truncated due to turn context budget]"
    elif isinstance(trimmed.get("items"), list):
        items = list(trimmed["items"])
        while items and len(json.dumps({**trimmed, "items": items}, ensure_ascii=False)) > remaining_chars:
            if isinstance(items[-1], dict) and isinstance(items[-1].get("text"), str) and len(items[-1]["text"]) > 240:
                items[-1] = {**items[-1], "text": items[-1]["text"][:240] + "...[truncated]"}
            else:
                items.pop()
        trimmed["items"] = items
    elif isinstance(trimmed.get("matches"), list):
        matches = list(trimmed["matches"])
        while matches and len(json.dumps({**trimmed, "matches": matches}, ensure_ascii=False)) > remaining_chars:
            matches.pop()
        trimmed["matches"] = matches
    elif isinstance(trimmed.get("files"), list):
        files = list(trimmed["files"])
        while files and len(json.dumps({**trimmed, "files": files}, ensure_ascii=False)) > remaining_chars:
            files.pop()
        trimmed["files"] = files
    elif isinstance(trimmed.get("entities"), list):
        entities = list(trimmed["entities"])
        while entities and len(json.dumps({**trimmed, "entities": entities}, ensure_ascii=False)) > remaining_chars:
            entities.pop()
        trimmed["entities"] = entities
    elif isinstance(trimmed.get("backlinks"), list):
        backlinks = list(trimmed["backlinks"])
        while backlinks and len(json.dumps({**trimmed, "backlinks": backlinks}, ensure_ascii=False)) > remaining_chars:
            backlinks.pop()
        trimmed["backlinks"] = backlinks
        if "total" in trimmed:
            trimmed["total"] = len(backlinks)
    elif isinstance(trimmed.get("tasks"), list):
        tasks = list(trimmed["tasks"])
        while tasks and len(json.dumps({**trimmed, "tasks": tasks}, ensure_ascii=False)) > remaining_chars:
            tasks.pop()
        trimmed["tasks"] = tasks
    elif isinstance(trimmed.get("meetings"), list):
        meetings = list(trimmed["meetings"])
        while meetings and len(json.dumps({**trimmed, "meetings": meetings}, ensure_ascii=False)) > remaining_chars:
            meetings.pop()
        trimmed["meetings"] = meetings
    elif isinstance(trimmed.get("hits"), list):
        hits = list(trimmed["hits"])
        while hits and len(json.dumps({**trimmed, "hits": hits}, ensure_ascii=False)) > remaining_chars:
            hits.pop()
        trimmed["hits"] = hits
    elif isinstance(trimmed.get("segments"), list):
        segments = list(trimmed["segments"])
        while segments and len(json.dumps({**trimmed, "segments": segments}, ensure_ascii=False)) > remaining_chars:
            segments.pop()
        trimmed["segments"] = segments
    elif "meeting_id" in trimmed and isinstance(trimmed.get("action_items"), list):
        # Preserve highest-value fields on get_meeting_summary: trim live_state -> questions -> chapters -> decisions -> action_items -> summary.
        if "live_state" in trimmed and len(json.dumps(trimmed, ensure_ascii=False)) > remaining_chars:
            trimmed.pop("live_state", None)
        for list_key in ("docs", "attendees", "questions", "chapters", "decisions", "action_items"):
            if isinstance(trimmed.get(list_key), list):
                items = list(trimmed[list_key])
                while items and len(json.dumps({**trimmed, list_key: items}, ensure_ascii=False)) > remaining_chars:
                    items.pop()
                trimmed[list_key] = items
        if isinstance(trimmed.get("summary"), str) and len(json.dumps(trimmed, ensure_ascii=False)) > remaining_chars:
            overhead = len(json.dumps({**trimmed, "summary": ""}, ensure_ascii=False))
            allowance = max(0, remaining_chars - overhead - 80)
            suffix = "\n...[truncated due to turn context budget]"
            trimmed["summary"] = (trimmed["summary"][:allowance] + suffix) if allowance > 0 else ""
            while trimmed["summary"] and len(json.dumps(trimmed, ensure_ascii=False)) > remaining_chars:
                cut = max(0, len(trimmed["summary"]) - len(suffix) - 128)
                trimmed["summary"] = (trimmed["summary"][:cut] + suffix) if cut > 0 else ""
    else:
        # Generic fallback for arbitrary external MCP dict payloads (e.g. {"data": "..."}).
        allowance = max(256, remaining_chars - 128)
        for key in list(trimmed):
            val = trimmed[key]
            if isinstance(val, str) and len(val) > allowance:
                trimmed[key] = val[:allowance] + "\n...[truncated due to turn context budget]"
            elif isinstance(val, list):
                items = list(val)
                while items and len(json.dumps({**trimmed, key: items}, ensure_ascii=False)) > remaining_chars:
                    items.pop()
                trimmed[key] = items
        if len(json.dumps(trimmed, ensure_ascii=False)) > remaining_chars:
            suffix = "\n...[truncated due to turn context budget]"
            # Shrink slice iteratively so JSON-escaped quotes inside `raw` never push final_raw past remaining_chars.
            hi = min(len(raw), max(0, remaining_chars - len(suffix) - 64))
            while hi > 0:
                candidate = {"text": raw[:hi] + suffix, "truncated": True}
                if len(json.dumps(candidate, ensure_ascii=False)) <= remaining_chars:
                    trimmed = candidate
                    break
                hi = max(0, hi - max(64, (len(json.dumps(candidate, ensure_ascii=False)) - remaining_chars)))
            else:
                trimmed = {"text": "", "truncated": True}
    final_raw = json.dumps(trimmed, ensure_ascii=False)
    if len(final_raw) <= remaining_chars:
        return trimmed, len(final_raw), False
    notice = {
        "error": "Tool output budget reached for this turn. Answer using the evidence already gathered.",
        "truncated": True,
    }
    return notice, len(json.dumps(notice, ensure_ascii=False)), True
