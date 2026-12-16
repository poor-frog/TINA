"""Shared, symlink-safe Markdown workspace tools and bilingual taint guards.

Consumed in-process by ``UnifiedWorkspaceHarness`` and ``BedrockWorkspaceHarness``, and exposed over
stdio JSON-RPC by ``workspace_mcp.py`` for legacy Fargate CLI harnesses. Keeps zero product imports
so ``llm/`` remains liftable as a standalone brick.
"""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import stat
from typing import Iterable
from uuid import uuid4

MAX_BYTES = 32_000
MAX_LIST_FILES = 100
MAX_SEARCH_FILES = 200
MAX_SEARCH_MATCHES = 12
MAX_PATH_LEN = 240
MAX_TOOL_RESULT_TOTAL_CHARS = 140_000

READ_TOOLS: tuple[str, ...] = ("list_wiki", "search_wiki", "read_wiki")
WRITE_TOOLS: tuple[str, ...] = ("create_wiki", "update_wiki", "move_wiki", "delete_wiki")
WRITE_TOOLS_SET = frozenset(WRITE_TOOLS)

KNOWLEDGE_ROOTS = ("kg", "wiki", "notes", "sources", "concepts", "docs")
GLOBAL_ROOTS = ("kg", "docs", "mail")
ENTITY_RE = re.compile(r"^kg/entities/(?!(?:.*/)?(?:index|log)\.md$).+\.md$")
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

_VI_DIACRITIC_WORD_RE = re.compile(
    r"\b\w*[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]\w*\b",
    re.IGNORECASE,
)
_VI_FUNCTION_WORDS_RE = re.compile(
    r"(?<!\w)(?:tôi|bạn|của|không|được|trong|này|những|các|cho|với|là|và|có|đã|đang|sẽ|hãy|giúp|xem|tìm|tóm\s+tắt|cuộc\s+họp)(?!\w)",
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
_NOUN_READ_PREFIX_RE = re.compile(
    r"(?<!\w)(?:latest|recent|new|release|build|change|audit|error|the|this|that|a|an|its|their|"
    r"xem|đọc|tóm\s+tắt|tìm\s+hiểu|bản|cấu|đào|chế|nhân)\s*$",
    re.IGNORECASE,
)
_WIKI_TARGET_SRC = (
    r"(?:wiki|knowledge|workspace|notes?|(?<!web\s)pages?|docs?|documents?|files?|briefs?|entit(?:y|ies)|"
    r"entr(?:y|ies)|readme(?:\.md)?|"
    r"(?:kg|wiki|notes|docs|sources|concepts)/|"
    r"ghi\s+chú|trang(?!\s+web\b)|tài\s+liệu|tệp|hồ\s+sơ|mục|dòng)"
)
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
    r"draft|rename|move|delete|remove)(?!\w)"
    + r"(?:" + _GAP_WORDS + r"(?P<target>" + _WIKI_TARGET_SRC + r")"
    + r"|\s+(?:it|this|that)\s+(?:to|into|in)(?:\s+(?:my|the|our))?\s+(?P<target2>" + _WIKI_TARGET_SRC + r"))",
    re.IGNORECASE,
)
_EN_LOG_TARGET_RE = re.compile(
    r"(?<!\w)(?P<verb>log)(?!\w)\s+(?:it|this|that|the\b[^.!?\n;]{0,40})\s+(?:to|into|in)\s+"
    + r"(?:my\s+|the\s+)?" + _WIKI_TARGET_SRC,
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
    r"x[oó]a|g[oỡ]\s+b[oỏ]|lo[aạ]i\s+b[oỏ]|d[oọ]n\s+d[eẹ]p|đổi\s+tên|doi\s+ten|di\s+chuyển|di\s+chuyen)(?!\w)"
    + _GAP_WORDS + r"(?P<target>" + _WIKI_TARGET_SRC + r")",
    re.IGNORECASE,
)
_DELETE_TARGET_RE = re.compile(
    r"(?<!\w)(?P<verb>delete|remove|x[oó]a|g[oỡ]\s+b[oỏ]|lo[aạ]i\s+b[oỏ]|d[oọ]n\s+d[eẹ]p)(?!\w)"
    + _GAP_WORDS + _WIKI_TARGET_SRC,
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
            "the full page (call read_wiki first before replace). Never use update_wiki to delete."
        ),
        "required": ("workspace", "path", "mode", "text"),
        "optional": (),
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
}


def tool_input_schema(name: str) -> dict:
    """Return the JSON Schema for a built-in wiki tool."""
    spec = WIKI_TOOLS[name]
    properties: dict[str, dict] = {}
    for key in (*spec["required"], *spec["optional"]):
        if key == "mode":
            properties[key] = {"type": "string", "enum": ["append", "replace"]}
        else:
            properties[key] = {"type": "string"}
    return {
        "type": "object",
        "properties": properties,
        "required": list(spec["required"]),
        "additionalProperties": False,
    }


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
    """Return True when the user's message is clearly Vietnamese (not an English prompt with 1 name)."""
    if not text or _EXPLICIT_ENGLISH_REQ_RE.search(text):
        return False
    if _VI_FUNCTION_WORDS_RE.search(text):
        return True
    return len(_VI_DIACRITIC_WORD_RE.findall(text)) >= 2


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
        (_VI_PERSIST_IDIOM_RE, _EN_WRITE_TARGET_RE, _EN_LOG_TARGET_RE, _VI_WRITE_TARGET_RE),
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
    if not normalized.startswith("---\n"):
        raise ValueError(
            f"Invalid entity frontmatter for '{relative}': files under kg/entities/ must start with YAML "
            "frontmatter ('---') containing non-empty string fields 'type', 'id', and 'title'."
        )
    end = normalized.find("\n---", 4)
    if end == -1:
        raise ValueError(
            f"Invalid entity frontmatter for '{relative}': closing '---' delimiter is missing."
        )
    import yaml

    try:
        frontmatter = yaml.safe_load(normalized[4:end])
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
            if item.is_file():
                rel = item.relative_to(root).as_posix()
                if matches_prefix(rel) and is_allowed_wiki_path(rel, is_global=is_global, writing=False):
                    found.append((rel, item))
            elif item.is_dir():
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


def read_regular_file(directory: int, filename: str, *, max_bytes: int = MAX_BYTES) -> str:
    fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Not a regular Wiki file.")
        data = stream.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError("Wiki file is too large.")
    return data.decode("utf-8", errors="replace")


def execute_wiki_tool(
    mounts: dict[str, dict],
    name: str,
    args: dict,
    user_input: str,
    *,
    external_taint: bool = False,
) -> dict:
    """Execute one of the 7 bounded Knowledge Wiki tools over authorized mounts."""
    spec = WIKI_TOOLS.get(name)
    if spec is None or not isinstance(args, dict):
        raise ValueError("Unknown workspace tool or invalid arguments.")
    allowed_keys = set(spec["required"]) | set(spec["optional"])
    if not set(args).issubset(allowed_keys):
        raise ValueError("Unexpected workspace tool argument.")
    if not set(spec["required"]).issubset(args):
        missing = ", ".join(sorted(set(spec["required"]) - set(args)))
        raise ValueError(f"Missing required argument(s): {missing}.")
    if any(not isinstance(val, str) for val in args.values()):
        raise ValueError("Workspace tool arguments must be strings.")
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
                raise ValueError(f"Wiki file already exists: {relative}. Use update_wiki to edit it.") from exc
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
                tmp_name = f".tina-tmp-{uuid4().hex}"
                fd = os.open(tmp_name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
                try:
                    with os.fdopen(fd, "wb") as stream:
                        stream.write(data)
                    os.replace(tmp_name, file, src_dir_fd=directory, dst_dir_fd=directory)
                except BaseException:
                    try:
                        os.unlink(tmp_name, dir_fd=directory)
                    except OSError:
                        pass
                    raise
                return {"updated": relative, "workspace": mount["slug"], "mode": mode, "bytes": len(data)}
        except FileNotFoundError as exc:
            raise ValueError(f"Wiki file not found: {relative}") from exc

    if name == "delete_wiki":
        assert relative is not None
        try:
            with wiki_parent(mount["path"], relative, create_dirs=False) as (directory, file):
                st = os.lstat(file, dir_fd=directory)
                if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                    raise ValueError("Not a regular Wiki file.")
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
            trimmed = {
                "text": raw[:allowance] + "\n...[truncated due to turn context budget]",
                "truncated": True,
            }
    final_raw = json.dumps(trimmed, ensure_ascii=False)
    if len(final_raw) <= remaining_chars:
        return trimmed, len(final_raw), False
    notice = {
        "error": "Tool output budget reached for this turn. Answer using the evidence already gathered.",
        "truncated": True,
    }
    return notice, len(json.dumps(notice, ensure_ascii=False)), True
