"""Intelligent UI (OpenUI Lang) intent routing, prompt grammar, taint sanitization, and history compaction.

Zero product, network, or filesystem imports so ``llm/`` remains liftable as a standalone brick.
Matches the exact component names, positional argument order, and allowlisted action catalog in
``clients/terminal/src/web/openui/library.tsx``.
"""
from __future__ import annotations

import re
from typing import Literal

OpenUiMode = Literal["off", "auto", "explicit"]

# Exact component & action registries mirrored 1:1 in clients/terminal/src/web/openui/library.tsx
OPENUI_COMPONENT_NAMES: tuple[str, ...] = (
    "Canvas",
    "Stack",
    "Grid",
    "Tabs",
    "TabItem",
    "Accordion",
    "AccordionItem",
    "TextBlock",
    "Callout",
    "Timeline",
    "TimelineItem",
    "KpiRow",
    "KpiItem",
    "DataTable",
    "TableColumn",
    "ChartBlock",
    "ChartPoint",
    "EntityList",
    "EntityItem",
    "ActionBar",
    "ActionButton",
)

OPENUI_ACTION_NAMES: tuple[str, ...] = (
    "OpenEntity",
    "OpenMeeting",
    "OpenView",
    "CopyText",
    "AskFollowUp",
)

_LEADING_CTX_LINE_RE = re.compile(r"^\s*\[Context:[^\r\n]*\][ \t]*(?:\r?\n|$)")
_LEADING_CTX_INLINE_RE = re.compile(r"^\s*\[Context:[^\r\n\]]*\][ \t]+")
_LEADING_BRIEF_MARKER_RE = re.compile(r"^\s*<!--\s*tina:brief-reply\s*-->[ \t]*(?:\r?\n|$)", re.IGNORECASE)
_LEADING_AMBIENT_SECTION_RE = re.compile(
    r"^\s*(?:Referenced context|Attached files)\s*:\s*\r?\n(?:[ \t]*-[^\r\n]*(?:\r?\n|$))+",
    re.IGNORECASE,
)
_TRAILING_AMBIENT_SECTION_RE = re.compile(
    r"(?:\r?\n){1,3}[ \t]*(?:Referenced context|Attached files)\s*:\s*\r?\n(?:[ \t]*-[^\r\n]*(?:\r?\n|$))+\s*$",
    re.IGNORECASE,
)
_EXPLICIT_UI_RE = re.compile(r"^\s*/ui(?:\s|$)", re.IGNORECASE)
_RESEARCH_HEADER = "## Explicit Knowledge research and save request"
_SPECIAL_SLASH_RE = re.compile(r"^\s*/(?:research|council)(?:\s|$)", re.IGNORECASE)


def is_research_or_council_prompt(raw_prompt: str, user_text: str = "") -> bool:
    """Return True when the turn is an explicit `/research` or `/council` multi-agent workflow."""
    if raw_prompt and _RESEARCH_HEADER in raw_prompt:
        # Check trusted prefix before CONTEXT_SENTINEL if sentinel present
        sentinel = "<!--tina:user-input-below-->"
        prefix = raw_prompt.partition(sentinel)[0] if sentinel in raw_prompt else raw_prompt
        if _RESEARCH_HEADER in prefix:
            return True
    _, body = _split_leading_wrappers(user_text or raw_prompt or "")
    return bool(_SPECIAL_SLASH_RE.match(body))

# Reject explain/meta/delete framings so bare words like "dashboard" or "accordion" in ordinary Q&A
# never trigger OpenUI auto-mode.
_AUTO_UI_NEGATIVE_RE = re.compile(
    r"(?:^\s*(?:what\s+(?:is|are)|how\s+do\s+i|explain|why\s+(?:does|is)|did\s+we\s+(?:talk|mention|discuss)|delete|remove|rename)\b"
    r"|\b(?:là\s+gì|giải\s+thích|sửa\s+lỗi|fix\s+(?:a\s+)?bug|ai\s+nhắc\s+tới|có\s+nhắc\s+tới|xóa\s+(?:file|ghi\s+chú|note))\b)",
    re.IGNORECASE,
)

# Deterministic VI + EN compositional/interactive UI intent patterns.
# Intentionally narrow so ordinary chat, code help, and simple 1-tool queries incur zero prompt tax.
_AUTO_UI_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"\b(?:interactive\s+(?:ui|dashboard|view|canvas|report|table|breakdown|plan)|intelligent\s+ui)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:build|create|make|show|generate|render|design|give\s+me|prepare|turn\s+into)\b[^.!?\n]{0,40}\b(?:executive\s+)?(?:dashboard|cockpit|overview\s+board|control\s+center)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:tabbed|with\s+tabs|multi[\s-]?tab|collapsible\s+sections?|with\s+(?:an?\s+)?accordion)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:visual\s+(?:overview|summary|roadmap|timeline|report|breakdown|plan)|roadmap\s+timeline|milestone\s+timeline)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:comparison\s+matrix|decision\s+matrix|trade[\s-]?off\s+matrix|filterable\s+table|searchable\s+table)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:tạo|lập|vẽ|hiển\s+thị|xây\s+dựng|làm|thiết\s+kế|tổng\s+hợp)\b[^.!?\n]{0,40}\b(?:bảng\s+điều\s+khiển|giao\s+diện\s+tương\s+tác|báo\s+cáo\s+trực\s+quan|tổng\s+quan\s+trực\s+quan)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:chia\s+tab|theo\s+tab|dạng\s+tab|lộ\s+trình\s+trực\s+quan|timeline\s+chi\s+tiết|vẽ\s+timeline|lập\s+timeline|ma\s+trận\s+so\s+sánh|ma\s+trận\s+quyết\s+định)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:bảng\s+tổng\s+hợp\s+tương\s+tác|dạng\s+bảng\s+tương\s+tác|bảng\s+có\s+ô\s+tìm\s+kiếm|bảng\s+[^\n.!?]{0,30}(?:tìm\s+kiếm|lọc)\s+và\s+sắp\s+xếp|tổng\s+hợp\s+kèm\s+biểu\s+đồ|kpi\s+kèm\s+biểu\s+đồ|biểu\s+đồ\s+phân\s+bổ)\b",
        re.IGNORECASE,
    ),
)

_UNTRUSTED_CONTEXT_MARKERS: tuple[re.Pattern[str], ...] = (
    re.compile(r"<voice-handoff-data\b", re.IGNORECASE),
    re.compile(r"(?:^|\n)#{1,3}\s*(?:Meeting\s+Transcript|Transcript\s+Excerpt|Transcript)\b", re.IGNORECASE),
    re.compile(r"(?:^|\n)\[(?:Transcript|External\s+Content|Untrusted\s+Data)\b", re.IGNORECASE),
    re.compile(r"<meeting-transcript\b", re.IGNORECASE),
)

_OPENUI_FENCE_LANGS = frozenset({"openui", "openui-lang"})
_FENCE_OPEN_RE = re.compile(r"^([ \t]{0,3})(`{3,}|~{3,})([^\r\n]*)$")


def _split_leading_wrappers(user_text: str) -> tuple[str, str]:
    """Split leading context headers / brief markers / ambient mention sections from user command body."""
    if not user_text:
        return "", ""
    pos = 0
    length = len(user_text)
    while pos < length:
        rest = user_text[pos:]
        # Skip blank lines between headers
        ws = re.match(r"^[ \t]*\r?\n", rest)
        if ws:
            pos += ws.end()
            continue
        m = (
            _LEADING_CTX_LINE_RE.match(rest)
            or _LEADING_BRIEF_MARKER_RE.match(rest)
            or _LEADING_AMBIENT_SECTION_RE.match(rest)
        )
        if m:
            pos += m.end()
            continue
        m_inline = _LEADING_CTX_INLINE_RE.match(rest)
        if m_inline:
            pos += m_inline.end()
            continue
        break
    return user_text[:pos], user_text[pos:]


def _extract_clean_user_body(user_text: str) -> str:
    """Return user text stripped of leading/trailing ambient context, mention, and attachment wrappers."""
    _, body = _split_leading_wrappers(user_text)
    # Strip trailing ambient sections so file/meeting/page names cannot trigger auto-UI intent
    prev = None
    cleaned = body
    while cleaned != prev:
        prev = cleaned
        cleaned = _TRAILING_AMBIENT_SECTION_RE.sub("", cleaned)
    return cleaned.strip()


def has_untrusted_context_markers(turn_context: str) -> bool:
    """Detect folded untrusted meeting transcripts or voice handoffs inside turn_context."""
    if not turn_context:
        return False
    return any(pat.search(turn_context) for pat in _UNTRUSTED_CONTEXT_MARKERS)


def is_explicit_openui_prompt(user_text: str) -> bool:
    """Return True when the user explicitly invoked the ``/ui`` command."""
    if not user_text:
        return False
    _, body = _split_leading_wrappers(user_text)
    return bool(_EXPLICIT_UI_RE.match(body))


def strip_openui_prefix(user_text: str) -> str:
    """Strip a leading ``/ui`` directive while preserving leading context/mention headers."""
    if not user_text:
        return ""
    prefix, body = _split_leading_wrappers(user_text)
    if not _EXPLICIT_UI_RE.match(body):
        return user_text.strip()
    cleaned = _EXPLICIT_UI_RE.sub("", body, count=1).strip()
    if not cleaned:
        return user_text.strip()
    # Never let stripping `/ui` reveal a second leading slash directive (e.g. `/ui /council ...`)
    if cleaned.startswith("/"):
        cleaned = cleaned.lstrip("/").strip() or cleaned
    return f"{prefix}{cleaned}".strip()


def should_enable_openui(
    user_text: str,
    *,
    interactive: bool,
    voice_sandbox: bool,
    output_schema: object | None,
    allow_auto: bool = True,
) -> OpenUiMode:
    """Decide whether to inject the compact OpenUI Lang grammar on this turn.

    Fail-closed on non-interactive triggers (scheduled/event), voice sandbox, and structured JSON
    output turns. Returns ``"off"`` on ordinary conversational prompts for zero token overhead.
    """
    if not interactive or voice_sandbox or output_schema is not None:
        return "off"
    text = (user_text or "").strip()
    if not text:
        return "off"
    if is_explicit_openui_prompt(text):
        return "explicit"
    if not allow_auto:
        return "off"
    clean_body = _extract_clean_user_body(text)
    if not clean_body or _AUTO_UI_NEGATIVE_RE.search(clean_body):
        return "off"
    for pattern in _AUTO_UI_PATTERNS:
        if pattern.search(clean_body):
            return "auto"
    return "off"


def build_openui_system_prompt(
    *,
    allow_followup_actions: bool = True,
    explicit: bool = False,
) -> str:
    """Return a compact (~950-1,050 token) OpenUI Lang grammar aligned 1:1 with TINA's frontend catalog."""
    action_lines = [
        '- `@OpenEntity(path, slug?)` — open a workspace Markdown page (`kg/`, `wiki/`, `notes/`, `sources/`, `concepts/`, `docs/`, `README.md`); omit `slug` (or pass `null`) for personal/`seed` workspace, pass exact team slug for shared spaces',
        '- `@OpenMeeting(meetingId: int, seekMs?: int)` — open a TINA meeting workspace by positive integer ID',
        '- `@OpenView(view)` — navigate to `"home" | "tasks" | "knowledge" | "ask" | "meetings" | "routines"`',
        '- `@CopyText(text)` — copy plain text to clipboard',
    ]
    if allow_followup_actions:
        action_lines.append(
            '- `@AskFollowUp(prompt)` — send a concise read-only follow-up question in chat (never destructive writes or deletes)'
        )
    else:
        action_lines.append(
            '- NEVER emit follow-up prompt actions (`@AskFollowUp`) on this turn (external or untrusted context is active).'
        )

    trigger_rule = (
        "The user explicitly requested an Interactive UI (`/ui`). After gathering real data with your tools, "
        "respond with a concise 1-sentence Markdown intro followed by ONE fenced ```openui block."
        if explicit
        else "When the user's request benefits from a multi-section interactive layout (dashboard, tabs, timeline, "
        "searchable comparison table, or combined KPI + chart overview), gather real data with tools first, "
        "then emit ONE fenced ```openui block (optionally preceded/followed by brief Markdown prose). "
        "For simple answers or single-card lookups, plain Markdown or existing tool cards suffice."
    )

    actions_block = "\n".join(action_lines)
    return (
        "## Interactive Intelligent UI (```openui fenced block)\n"
        f"{trigger_rule}\n\n"
        "### Strict OpenUI Lang Syntax\n"
        "1. Emit ONLY inside a single ```openui ... ``` fence. Never emit raw HTML/SVG/iframe/script tags, `Query`, `Mutation`, `@Each`, or `$state` vars.\n"
        "2. One assignment per line: `id = Component(arg1, arg2, ...)`. Write `root = Canvas(...)` on line 1 for progressive streaming.\n"
        "3. Component/action arguments are POSITIONAL ONLY (NEVER use `key: val` or `key=val` for component/action args; JSON row objects inside `DataTable` rows DO use `{\"key\": value}`). Strings use double quotes.\n"
        "4. Omit trailing optional args; pass `null` to skip an intermediate optional arg (e.g. `EntityItem(\"Weekly Sync\", \"meeting\", null, null, 96)`).\n"
        "5. Every defined variable (except `root`) MUST be referenced by `root` or a descendant. Container bounds: `Stack`, `Grid`, and `AccordionItem` hold leaf blocks only; `TabItem` cannot nest `Tabs`.\n"
        "6. Ground EVERY number, task, meeting ID, date, and file path in real tool results — never fabricate metrics or paths.\n"
        "7. Keep using `ask_user` when blocked on a user decision, and `open_ui` for single quick navigation jumps.\n\n"
        "### Component Catalog (exact positional arg order; `?` = optional)\n"
        "- `Canvas(title, children, subtitle?, badge?)` — Root shell (`children: Block[]`)\n"
        "- `Stack(children, direction?, gap?)` — leaf blocks only; `direction: \"vertical\"|\"horizontal\"`, `gap: \"sm\"|\"md\"`\n"
        "- `Grid(children, columns?)` — leaf blocks only; `columns: 2 | 3`\n"
        "- `Tabs(items)` · `TabItem(label, children, badge?)` — interactive client-side tabs (no nested `Tabs`)\n"
        "- `Accordion(items)` · `AccordionItem(title, children, subtitle?, defaultOpen?: boolean)` — collapsible leaf sections\n"
        "- `TextBlock(text, tone?)` — `tone: \"default\"|\"muted\"|\"accent\"`\n"
        "- `Callout(title, body, tone?)` — `tone: \"info\"|\"success\"|\"warning\"|\"danger\"`\n"
        "- `Timeline(items, title?)` · `TimelineItem(label, title, detail?, status?)` — `status: \"done\"|\"active\"|\"upcoming\"|\"blocked\"`\n"
        "- `KpiRow(items, title?)` · `KpiItem(label, value: string|number, delta?, tone?)` — 1..6 metrics (`tone: \"default\"|\"accent\"|\"info\"|\"warn\"|\"danger\"`)\n"
        "- `DataTable(columns, rows, title?, searchable?: boolean)` · `TableColumn(key, label, align?: \"left\"|\"right\"|\"center\")` — `rows` is array of flat `{\"key\": value}` objects; columns are always sortable, set `searchable` true to show filter input\n"
        "- `ChartBlock(kind, series, title?, unit?, unitPosition?)` · `ChartPoint(label, value: number, tone?)` — 1..12 points; `kind: \"bar\"|\"horizontal_bar\"|\"line\"|\"donut\"` (donut requires non-negative values); `tone: \"mint\"|\"sky\"|\"indigo\"|\"amber\"|\"rose\"|\"violet\"`; `unitPosition: \"prefix\"|\"suffix\"`\n"
        "- `EntityList(items, title?)` · `EntityItem(label, kind, path?, slug?, meetingId?: int)` — `kind: \"person\"|\"company\"|\"meeting\"|\"task\"|\"topic\"|\"note\"`; pass `null` for unused intermediate args\n"
        "- `ActionBar(actions)` · `ActionButton(label, action, variant?)` — pass ONE bare `@Name(...)` action (never `Action([...])` chaining); `variant: \"primary\"|\"secondary\"`\n\n"
        "### Allowed Actions (never use `@OpenUrl` or `@ToAssistant`)\n"
        f"{actions_block}\n\n"
        "### Example\n"
        "```openui\n"
        'root = Canvas("Weekly Workspace Overview", [kpis, tabs, ents, actions], "Grounded on your live tasks & meetings", "Live")\n'
        'kpis = KpiRow([KpiItem("Open Tasks", "4", "1 overdue", "warn"), KpiItem("Meetings", "5", "This week", "accent")])\n'
        'tabs = Tabs([TabItem("Tasks", [tbl], "4"), TabItem("Roadmap", [tl])])\n'
        'tbl = DataTable([TableColumn("task", "Task"), TableColumn("status", "Status")], [{"task": "Review spec", "status": "Open"}], "Priority Tasks", true)\n'
        'tl = Timeline([TimelineItem("Mon", "Kickoff", "Align scope", "done"), TimelineItem("Wed", "Demo", "Review UI", "active")])\n'
        'ents = EntityList([EntityItem("Weekly Sync", "meeting", null, null, 96)], "Linked Meetings")\n'
        'actions = ActionBar([ActionButton("Open Tasks", @OpenView("tasks"), "primary")])\n'
        "```"
    )


def _match_openui_fence_open(line: str) -> tuple[str, int, str] | None:
    m = _FENCE_OPEN_RE.match(line.rstrip("\r\n"))
    if not m:
        return None
    marker = m.group(2)
    info = m.group(3)
    ch = marker[0]
    if ch == "`" and "`" in info:
        return None
    lang = (info.strip().split()[:1] or [""])[0].lower()
    return ch, len(marker), lang


def _is_fence_close(line: str, ch: str, length: int) -> bool:
    stripped = line.rstrip("\r\n")
    return bool(re.fullmatch(r"[ \t]{0,3}" + re.escape(ch) + "{" + str(length) + r",}[ \t]*", stripped))


def _strip_followup_buttons_in_openui(code: str) -> str:
    """Remove ActionButton calls containing `@AskFollowUp` (or bare `@AskFollowUp(...)`) from OpenUI code.

    Preserves valid OpenUI Lang syntax so the rest of the Canvas continues to render cleanly.
    """
    if "@AskFollowUp" not in code:
        return code

    # Walk character-by-character outside string literals to remove balanced `ActionButton(...)` calls
    # whose argument span contains `@AskFollowUp`, and replace any standalone `@AskFollowUp(...)` token.
    out: list[str] = []
    i = 0
    n = len(code)

    def _find_balanced_paren(src: str, open_idx: int) -> int:
        depth = 0
        in_str: str | None = None
        escaped = False
        j = open_idx
        while j < len(src):
            c = src[j]
            if in_str:
                if escaped:
                    escaped = False
                elif c == "\\":
                    escaped = True
                elif c == in_str:
                    in_str = None
            else:
                if c in ('"', "'"):
                    in_str = c
                elif c == "(":
                    depth += 1
                elif c == ")":
                    depth -= 1
                    if depth == 0:
                        return j
            j += 1
        return len(src) - 1

    in_str: str | None = None
    escaped = False
    while i < n:
        c = code[i]
        if in_str:
            out.append(c)
            if escaped:
                escaped = False
            elif c == "\\":
                escaped = True
            elif c == in_str:
                in_str = None
            i += 1
            continue
        if c in ('"', "'"):
            in_str = c
            out.append(c)
            i += 1
            continue
        if code.startswith("ActionButton(", i) and (i == 0 or not (code[i - 1].isalnum() or code[i - 1] == "_")):
            end_idx = _find_balanced_paren(code, i + len("ActionButton"))
            call_text = code[i : end_idx + 1]
            if "@AskFollowUp" in call_text:
                # Drop this button and any adjacent separator comma cleanly
                i = end_idx + 1
                while i < n and code[i] in " \t":
                    i += 1
                if i < n and code[i] == ",":
                    i += 1
                else:
                    # Trim trailing comma left behind in `out` (e.g. `[btn1, btn2]` removing `btn2`)
                    while out and out[-1] in " \t":
                        out.pop()
                    if out and out[-1] == ",":
                        out.pop()
                continue
        if code.startswith("@AskFollowUp(", i):
            end_idx = _find_balanced_paren(code, i + len("@AskFollowUp"))
            out.append("null")
            i = end_idx + 1
            continue
        out.append(c)
        i += 1

    cleaned = "".join(out)
    # Drop orphan top-level variable assignments like `btn = null`? No — leaving `btn = null` or removing
    # bare `@AskFollowUp` token ensures no dangling variable reference breaks `ActionBar([btn])` (ActionBar ignores null).
    return cleaned


def sanitize_openui_followup_actions(text: str) -> str:
    """Strip `@AskFollowUp(...)` actions inside fenced ```openui / ~~~openui blocks on tainted turns."""
    if not text or "@AskFollowUp" not in text:
        return text
    lines = text.splitlines(keepends=True)
    out: list[str] = []
    i = 0
    while i < len(lines):
        fence = _match_openui_fence_open(lines[i])
        if fence and fence[2] in _OPENUI_FENCE_LANGS:
            ch, flen, _ = fence
            out.append(lines[i])
            i += 1
            body_lines: list[str] = []
            while i < len(lines) and not _is_fence_close(lines[i], ch, flen):
                body_lines.append(lines[i])
                i += 1
            out.append(_strip_followup_buttons_in_openui("".join(body_lines)))
            if i < len(lines):
                out.append(lines[i])
                i += 1
            continue
        out.append(lines[i])
        i += 1
    return "".join(out)


def compact_openui_for_history(text: str) -> str:
    """Replace fenced ```openui blocks with a compact semantic stub for LLM multi-turn replay.

    Raw JSONL transcripts remain unmodified so UI F5 reloads still render the full interactive Canvas.
    """
    if not text or ("openui" not in text.lower()):
        return text
    lines = text.splitlines(keepends=True)
    out: list[str] = []
    i = 0
    changed = False
    while i < len(lines):
        fence = _match_openui_fence_open(lines[i])
        if fence and fence[2] in _OPENUI_FENCE_LANGS:
            ch, flen, _ = fence
            i += 1
            body_lines: list[str] = []
            while i < len(lines) and not _is_fence_close(lines[i], ch, flen):
                body_lines.append(lines[i])
                i += 1
            if i < len(lines):
                i += 1
            body = "".join(body_lines)
            title_m = re.search(r'Canvas\(\s*"([^"\r\n]{1,100})"', body)
            title = title_m.group(1) if title_m else "Interactive View"
            comps = [c for c in OPENUI_COMPONENT_NAMES if c != "Canvas" and f"{c}(" in body]
            comp_str = f" ({', '.join(comps[:8])})" if comps else ""
            out.append(f'[Rendered Interactive UI Canvas: "{title}"{comp_str}]\n')
            changed = True
            continue
        out.append(lines[i])
        i += 1
    return "".join(out) if changed else text
