"""Pure deterministic utility tools (calculate, current_datetime) for TINA harnesses.

Zero filesystem, network, or product imports so ``llm/`` remains liftable as a standalone brick.
No ``eval()`` or shell execution is ever used.
"""
from __future__ import annotations

import ast
import copy
from datetime import date, datetime, timedelta, timezone as dt_timezone, tzinfo
from decimal import (
    Decimal,
    InvalidOperation,
    Overflow,
    ROUND_CEILING,
    ROUND_FLOOR,
    ROUND_HALF_UP,
    Underflow,
    localcontext,
)
import json
import math
import os
import re
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

UTILITY_TOOLS: tuple[str, ...] = ("calculate", "current_datetime")
UTILITY_TOOLS_SET = frozenset(UTILITY_TOOLS)
# Interactive click-to-open UI navigation tool (exposed only on trusted triggers, never untrusted event turns).
UI_NAVIGATION_TOOLS: tuple[str, ...] = ("open_ui",)
UI_NAVIGATION_TOOLS_SET = frozenset(UI_NAVIGATION_TOOLS)
# Catalog-driven GenUI Level 2 visual component tools (pure deterministic, zero I/O, trusted triggers only).
VIZ_TOOLS: tuple[str, ...] = ("render_kpi", "render_table", "render_chart")
VIZ_TOOLS_SET = frozenset(VIZ_TOOLS)
# Interactive Human-in-the-Loop clarification tool (pure display-only, zero I/O, interactive message turns only).
HITL_TOOLS: tuple[str, ...] = ("ask_user",)
HITL_TOOLS_SET = frozenset(HITL_TOOLS)
UI_TRUSTED_TOOLS: tuple[str, ...] = (*UI_NAVIGATION_TOOLS, *VIZ_TOOLS)
UI_TRUSTED_TOOLS_SET = frozenset(UI_TRUSTED_TOOLS)

_DEFAULT_TIMEZONE = "Asia/Ho_Chi_Minh"
_MAX_EXPRESSION_LEN = 200
_MAX_AST_NODES = 80
_MAX_AST_DEPTH = 20
_MAX_NUMBER_LEN = 24
_MAX_ABS_VALUE = Decimal("1e24")
_MIN_ADJUSTED_EXP = -40
_MAX_ADJUSTED_EXP = 24
_MAX_FRACTION_DIGITS = 60
_MAX_EXPONENT = 100
_MAX_EXPONENT_BASE = Decimal("1e12")
_MAX_ADD_DAYS = 36_500
_MAX_ADD_BUSINESS_DAYS = 10_000
_MAX_TIMEZONE_LEN = 64
_EXPR_CHAR_RE = re.compile(r"^[0-9a-zA-Z_., +*/%()\-]+$")
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_SAFE_TZ_RE = re.compile(r"^[A-Za-z0-9_+\-/]+$")
_INT_STR_RE = re.compile(r"^[+-]?\d+$")
_UI_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0085\u2028\u2029]+")
_UI_NAV_TARGETS = frozenset({"meeting", "entity", "view"})
_UI_NAV_VIEWS = frozenset({"home", "tasks", "knowledge", "ask", "meetings", "routines"})
_UI_NAV_VIEW_LABELS = {
    "home": "Home",
    "tasks": "Tasks",
    "knowledge": "Knowledge Hub",
    "ask": "Ask Tina",
    "meetings": "Meetings",
    "routines": "Routines",
}
_UI_NAV_RESERVED_SLUGS = frozenset({
    "personal", "sys", "system", "global", "seed", "seed-prev",
    "meetings", "tasks", "shared", "new", "tree", "file", "search",
    "document", "git", "git-token", "git-remote-status", "init",
    "active", "attached", "purpose", "upload", "activate", "deactivate",
    "rename", "swap", "publish", "push", "pull", "members", "invites",
    "meeting-knowledge",
})
_UI_NAV_ALLOWED_ROOT_FILES = frozenset({"README.md", "onboarding.md", "CLAUDE.md"})
_UI_NAV_ALLOWED_ROOT_DIRS = frozenset({"kg", "wiki", "notes", "sources", "concepts", "docs", "mail"})
_UI_SAFE_SLUG_RE = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9_-]{0,119}\Z")
_UI_MAX_SAFE_INT = (1 << 53) - 1
_UI_MAX_SEEK_MS = 86_400_000

_VIZ_MAX_ABS = 1e12
_VIZ_KPI_TRENDS = frozenset({"up", "down", "flat"})
_VIZ_KPI_TONES = frozenset({"positive", "negative", "neutral", "warn"})
_VIZ_TABLE_ALIGNS = frozenset({"left", "right", "center"})
_VIZ_TABLE_KINDS = frozenset({"text", "number", "badge"})
_VIZ_CELL_TONES = frozenset({"default", "accent", "info", "warn", "danger", "muted"})
_VIZ_CHART_TYPES = frozenset({"bar", "horizontal_bar", "stacked_bar", "line", "donut", "progress_ring"})
_VIZ_CHART_TONES = frozenset({"mint", "sky", "indigo", "amber", "rose", "violet"})
_VIZ_UNIT_POSITIONS = frozenset({"prefix", "suffix"})
_VIZ_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$")
_HITL_MODES = frozenset({"single", "multi"})

_ALLOWED_FUNCS = frozenset({"abs", "round", "min", "max", "sqrt", "ceil", "floor"})
_FALLBACK_ZONES: dict[str, tzinfo] = {
    "UTC": dt_timezone.utc,
    "Etc/UTC": dt_timezone.utc,
    "Asia/Ho_Chi_Minh": dt_timezone(timedelta(hours=7)),
    "Asia/Saigon": dt_timezone(timedelta(hours=7)),
}

UTILITY_TOOL_SPECS: dict[str, dict[str, Any]] = {
    "calculate": {
        "description": (
            "Run exact deterministic arithmetic or calendar/business-day date math (no shell). "
            "Either pass 'expression' (supports +, -, *, /, //, %, **, parentheses, abs, round, min, max, sqrt, ceil, floor) "
            "OR pass 'start_date' ('YYYY-MM-DD' or 'today') together with exactly one of 'end_date', 'add_days', or 'add_business_days'."
        ),
        "properties": {
            "expression": {
                "type": "string",
                "description": "Arithmetic expression, e.g. '(1250000 * 1.1) / 4' or 'round(37 / 120 * 100, 2)'.",
            },
            "start_date": {
                "type": "string",
                "description": "Start ISO date ('YYYY-MM-DD') or 'today' for date calculations.",
            },
            "end_date": {
                "type": "string",
                "description": "End ISO date ('YYYY-MM-DD') or 'today' to compute calendar & business days between start_date and end_date.",
            },
            "add_days": {
                "type": "integer",
                "description": "Signed calendar days to add to start_date (e.g. 14 or -7).",
            },
            "add_business_days": {
                "type": "integer",
                "description": "Signed Mon-Fri business days to add to start_date (e.g. 5 or -3).",
            },
            "timezone": {
                "type": "string",
                "description": "Optional IANA timezone for resolving 'today' (default: workspace timezone / Asia/Ho_Chi_Minh).",
            },
        },
        "required": (),
        "optional": ("expression", "start_date", "end_date", "add_days", "add_business_days", "timezone"),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "current_datetime": {
        "description": (
            "Return the current date, time, day of week, ISO week, and UTC timestamp in the requested IANA timezone "
            "(defaults to TINA_TIMEZONE or Asia/Ho_Chi_Minh)."
        ),
        "properties": {
            "timezone": {
                "type": "string",
                "description": "Optional IANA timezone name such as 'Asia/Ho_Chi_Minh', 'UTC', or 'America/New_York'.",
            },
        },
        "required": (),
        "optional": ("timezone",),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "open_ui": {
        "description": (
            "Display a click-to-open navigation button in the TINA UI for a meeting (optionally at a segment/timestamp), "
            "a workspace Markdown document/entity, or a top-level view. Never navigates automatically — the user must click the button. "
            "Use only when the user explicitly asks to open or jump to a destination."
        ),
        "properties": {
            "target": {
                "type": "string",
                "enum": ["meeting", "entity", "view"],
                "description": "Destination kind: 'meeting', 'entity' (workspace .md file), or 'view'.",
            },
            "meeting_id": {
                "type": "integer",
                "description": "Positive numeric meeting ID (required when target='meeting').",
            },
            "segment_id": {
                "type": "string",
                "description": "Optional transcript segment_id to highlight (only when target='meeting').",
            },
            "seek_ms": {
                "type": "integer",
                "description": "Optional relative audio timestamp in milliseconds, 0..86400000 (only when target='meeting').",
            },
            "path": {
                "type": "string",
                "description": "Workspace-relative Markdown file path ending in .md, e.g. 'kg/entities/task/ship.md' (required when target='entity').",
            },
            "slug": {
                "type": "string",
                "description": "Optional shared/secondary workspace slug (only when target='entity'; omit for personal).",
            },
            "view": {
                "type": "string",
                "enum": ["home", "tasks", "knowledge", "ask", "meetings", "routines"],
                "description": "Top-level view to open (required when target='view').",
            },
            "label": {
                "type": "string",
                "description": "Optional concise button label (<= 80 chars).",
            },
            "reason": {
                "type": "string",
                "description": "Optional brief context shown beside the button (<= 160 chars).",
            },
        },
        "required": ("target",),
        "optional": ("meeting_id", "segment_id", "seek_ms", "path", "slug", "view", "label", "reason"),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "render_kpi": {
        "description": (
            "Render a structured KPI metrics grid card (1-6 metric tiles with optional delta, trend, tone, and mini sparkline). "
            "Use for executive summaries, workspace/task/meeting counts, or dashboard snapshots grounded in real data."
        ),
        "properties": {
            "title": {"type": "string", "description": "Card title (1-120 chars)."},
            "subtitle": {"type": "string", "description": "Optional scope or period subtitle (<= 160 chars)."},
            "items": {
                "type": "array",
                "description": "1 to 6 KPI tiles.",
                "items": {
                    "type": "object",
                    "properties": {
                        "label": {"type": "string", "description": "Short metric label (<= 48 chars)."},
                        "value": {"type": "string", "description": "Formatted display value, e.g. '12', '84%', '$4.2k' (<= 32 chars)."},
                        "delta": {"type": "string", "description": "Optional delta text, e.g. '+3 this week' or '-12%' (<= 24 chars)."},
                        "trend": {"type": "string", "enum": ["up", "down", "flat"]},
                        "tone": {"type": "string", "enum": ["positive", "negative", "neutral", "warn"]},
                        "note": {"type": "string", "description": "Optional short footnote inside the tile (<= 80 chars)."},
                        "sparkline": {
                            "type": "array",
                            "description": "Optional 2..12 finite numbers for a mini trend sparkline.",
                            "items": {"type": "number"},
                        },
                    },
                    "required": ["label", "value"],
                },
            },
        },
        "required": ("title", "items"),
        "optional": ("subtitle",),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "render_table": {
        "description": (
            "Render an interactive sortable & filterable comparison or data table card (2-6 columns, 1-20 rows) "
            "with Markdown copy support. Use when comparing options, meetings, projects, or structured datasets."
        ),
        "properties": {
            "title": {"type": "string", "description": "Table title (1-120 chars)."},
            "subtitle": {"type": "string", "description": "Optional subtitle (<= 160 chars)."},
            "columns": {
                "type": "array",
                "description": "2 to 6 column descriptors.",
                "items": {
                    "type": "object",
                    "properties": {
                        "key": {"type": "string", "description": "Optional short column key (<= 32 chars)."},
                        "label": {"type": "string", "description": "Column header label (<= 40 chars)."},
                        "align": {"type": "string", "enum": ["left", "right", "center"]},
                        "kind": {"type": "string", "enum": ["text", "number", "badge"]},
                    },
                    "required": ["label"],
                },
            },
            "rows": {
                "type": "array",
                "description": (
                    "1 to 20 rows. Each row is an array matching columns length; each cell is an object "
                    "{ text, tone?: 'default'|'accent'|'info'|'warn'|'danger'|'muted' } (plain strings also accepted)."
                ),
                "items": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "text": {"type": "string", "description": "Cell display text (<= 160 chars)."},
                            "tone": {
                                "type": "string",
                                "enum": ["default", "accent", "info", "warn", "danger", "muted"],
                            },
                        },
                        "required": ["text"],
                    },
                },
            },
            "highlight_row": {
                "type": "integer",
                "description": "Optional 0-based row index to highlight (e.g. recommended option).",
            },
            "footnote": {"type": "string", "description": "Optional concise source/footnote (<= 180 chars)."},
        },
        "required": ("title", "columns", "rows"),
        "optional": ("subtitle", "highlight_row", "footnote"),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "render_chart": {
        "description": (
            "Render a responsive pure-SVG chart card (bar, horizontal_bar, stacked_bar, line, donut, or progress_ring) "
            "with interactive tooltips, legend toggling, and a Chart/Data toggle. Use proactively for counts, "
            "distributions, multi-status breakdowns (stacked_bar), percentage completion/goal rings (progress_ring, "
            "0..100+ with unit='%'; use horizontal_bar or bar for raw value/max counts), comparisons, or trends grounded in real data."
        ),
        "properties": {
            "title": {"type": "string", "description": "Chart title (1-120 chars)."},
            "subtitle": {"type": "string", "description": "Optional subtitle or time range (<= 160 chars)."},
            "chart_type": {
                "type": "string",
                "enum": ["bar", "horizontal_bar", "stacked_bar", "line", "donut", "progress_ring"],
                "description": "Visualization style.",
            },
            "categories": {
                "type": "array",
                "description": "2 to 12 category labels (or 1 to 5 ring labels for progress_ring; <= 32 chars each).",
                "items": {"type": "string"},
            },
            "series": {
                "type": "array",
                "description": (
                    "1 to 3 numeric data series (donut requires 1 non-negative series with positive sum; "
                    "progress_ring requires 1 non-negative 0..100+ percentage series with unit='%'; "
                    "stacked_bar requires non-negative values)."
                ),
                "items": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string", "description": "Series label (<= 32 chars)."},
                        "values": {
                            "type": "array",
                            "description": "Finite numbers matching categories length.",
                            "items": {"type": "number"},
                        },
                        "tone": {
                            "type": "string",
                            "enum": ["mint", "sky", "indigo", "amber", "rose", "violet"],
                        },
                    },
                    "required": ["name", "values"],
                },
            },
            "unit": {"type": "string", "description": "Optional unit string, e.g. 'tasks', '%', 'h', '$' (<= 16 chars)."},
            "unit_position": {"type": "string", "enum": ["prefix", "suffix"]},
        },
        "required": ("title", "chart_type", "categories", "series"),
        "optional": ("subtitle", "unit", "unit_position"),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "ask_user": {
        "description": (
            "Display an interactive Human-in-the-Loop clarification card with 2-5 clickable options "
            "(single or multi-select, optional custom input) and pause for the user's selection. "
            "Use ONLY when genuinely blocked by an ambiguous decision (target workspace, output format, "
            "scope, or competing approaches). After calling ask_user, stop and wait for the user's reply."
        ),
        "properties": {
            "question": {"type": "string", "description": "Concise question for the user (1-240 chars)."},
            "context": {"type": "string", "description": "Optional brief context or trade-off note (<= 240 chars)."},
            "mode": {
                "type": "string",
                "enum": ["single", "multi"],
                "description": "Selection mode: 'single' (default, 1-click submit) or 'multi' (checkboxes + Submit).",
            },
            "options": {
                "type": "array",
                "description": "2 to 5 structured choices.",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string", "description": "Optional short option key (<= 32 chars)."},
                        "label": {"type": "string", "description": "Short button label (<= 64 chars)."},
                        "description": {"type": "string", "description": "Optional 1-line helper description (<= 120 chars)."},
                        "recommended": {"type": "boolean", "description": "Mark at most one option as recommended."},
                    },
                    "required": ["label"],
                },
            },
            "allow_custom": {
                "type": "boolean",
                "description": "Allow the user to type a short custom answer (default true).",
            },
            "submit_label": {
                "type": "string",
                "description": "Optional submit button label for multi-select (<= 32 chars).",
            },
        },
        "required": ("question", "options"),
        "optional": ("context", "mode", "allow_custom", "submit_label"),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
}


def utility_tool_input_schema(name: str) -> dict[str, Any]:
    """Return the JSON Schema for a pure utility tool."""
    spec = UTILITY_TOOL_SPECS[name]
    properties: dict[str, dict[str, Any]] = {}
    for key in (*spec["required"], *spec["optional"]):
        properties[key] = copy.deepcopy(spec["properties"][key])
    return {
        "type": "object",
        "properties": properties,
        "required": list(spec["required"]),
        "additionalProperties": False,
    }


def _resolve_zone(raw_tz: object) -> tuple[str, tzinfo]:
    tz_name = str(raw_tz or "").strip() if raw_tz is not None else ""
    if not tz_name or tz_name.lower() in ("null", "none"):
        tz_name = (os.environ.get("TINA_TIMEZONE") or _DEFAULT_TIMEZONE).strip() or _DEFAULT_TIMEZONE
    if (
        len(tz_name) > _MAX_TIMEZONE_LEN
        or not _SAFE_TZ_RE.fullmatch(tz_name)
        or ".." in tz_name
        or tz_name.startswith("/")
    ):
        raise ValueError(f"Invalid IANA timezone '{tz_name[:40]}'. Use e.g. 'Asia/Ho_Chi_Minh' or 'UTC'.")
    try:
        return tz_name, ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, ValueError, KeyError) as exc:
        if tz_name in _FALLBACK_ZONES:
            return tz_name, _FALLBACK_ZONES[tz_name]
        raise ValueError(f"Unknown IANA timezone '{tz_name}'. Use e.g. 'Asia/Ho_Chi_Minh' or 'UTC'.") from exc


def _format_decimal(value: Decimal) -> str:
    if not value.is_finite():
        raise ValueError("Calculation result exceeds safe bound (1e24).")
    if value == 0:
        return "0"
    # Guard BEFORE format(value, "f") so extreme exponents can never allocate multi-GB zero strings.
    adj = value.adjusted()
    exp = value.as_tuple().exponent
    if not isinstance(exp, int):
        raise ValueError("Calculation result exceeds safe bound (1e24).")
    if adj > _MAX_ADJUSTED_EXP or adj < _MIN_ADJUSTED_EXP:
        raise ValueError("Calculation result exceeds output length bound.")
    if exp < 0 and -exp > _MAX_FRACTION_DIGITS:
        # Strip trailing fractional zeros safely in scientific space before rejecting.
        trimmed = value.normalize()
        trimmed_exp = trimmed.as_tuple().exponent
        if not isinstance(trimmed_exp, int) or (trimmed_exp < 0 and -trimmed_exp > _MAX_FRACTION_DIGITS):
            raise ValueError("Calculation result exceeds output length bound.")
        value = trimmed
    rendered = format(value, "f")
    if "." in rendered:
        rendered = rendered.rstrip("0").rstrip(".")
    if rendered in ("", "-0"):
        return "0"
    if len(rendered) > 64:
        raise ValueError("Calculation result exceeds output length bound.")
    return rendered


def _check_bound(value: Decimal) -> Decimal:
    if not value.is_finite() or abs(value) > _MAX_ABS_VALUE:
        raise ValueError("Calculation result exceeds safe bound (1e24).")
    if value != 0 and value.adjusted() < _MIN_ADJUSTED_EXP - 20:
        raise ValueError("Calculation result underflows safe precision bound.")
    return value


def _floored_divmod(left: Decimal, right: Decimal) -> tuple[Decimal, Decimal]:
    if right == 0:
        raise ValueError("Division by zero.")
    q, r = divmod(left, right)
    if r != 0 and (r < 0) != (right < 0):
        q -= 1
        r += right
    if r != 0 and (abs(r) >= abs(right) or (r < 0) != (right < 0)):
        raise ValueError("Modulo precision exceeded.")
    return _check_bound(q), _check_bound(r)


def _eval_arithmetic(expression: str) -> str:
    expr = expression.strip()
    if not expr or len(expr) > _MAX_EXPRESSION_LEN:
        raise ValueError(f"Arithmetic expression must be 1..{_MAX_EXPRESSION_LEN} characters.")
    if not _EXPR_CHAR_RE.fullmatch(expr):
        raise ValueError("Expression contains unsupported characters.")
    try:
        tree = ast.parse(expr, mode="eval")
    except SyntaxError as exc:
        raise ValueError("Invalid arithmetic syntax.") from exc

    if len(list(ast.walk(tree))) > _MAX_AST_NODES:
        raise ValueError("Arithmetic expression is too complex.")

    try:
        with localcontext() as ctx:
            ctx.prec = 28
            ctx.Emin = -100
            ctx.Emax = 100
            ctx.traps[Underflow] = True
            ctx.traps[Overflow] = True

            def _eval(node: ast.AST, depth: int) -> Decimal:
                if depth > _MAX_AST_DEPTH:
                    raise ValueError("Arithmetic nesting exceeds limit.")
                if isinstance(node, ast.Expression):
                    return _eval(node.body, depth + 1)
                if isinstance(node, ast.Constant) and type(node.value) in (int, float):
                    raw = ast.get_source_segment(expr, node)
                    if raw is None:
                        raw = str(node.value)
                    cleaned = raw.replace("_", "").strip()
                    if len(cleaned) > _MAX_NUMBER_LEN:
                        raise ValueError("Numeric literal exceeds length limit.")
                    try:
                        lit = Decimal(cleaned)
                    except InvalidOperation as exc:
                        raise ValueError("Invalid numeric literal.") from exc
                    if not lit.is_finite():
                        raise ValueError("Numeric literal exceeds safe bound.")
                    if lit != 0 and (lit.adjusted() > _MAX_ADJUSTED_EXP or lit.adjusted() < _MIN_ADJUSTED_EXP):
                        raise ValueError("Numeric literal exponent exceeds safe bound.")
                    return _check_bound(ctx.create_decimal(cleaned))
                if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
                    operand = _eval(node.operand, depth + 1)
                    return _check_bound(-operand if isinstance(node.op, ast.USub) else operand)
                if isinstance(node, ast.BinOp):
                    left = _eval(node.left, depth + 1)
                    right = _eval(node.right, depth + 1)
                    if isinstance(node.op, ast.Add):
                        return _check_bound(left + right)
                    if isinstance(node.op, ast.Sub):
                        return _check_bound(left - right)
                    if isinstance(node.op, ast.Mult):
                        return _check_bound(left * right)
                    if isinstance(node.op, ast.Div):
                        if right == 0:
                            raise ValueError("Division by zero.")
                        return _check_bound(left / right)
                    if isinstance(node.op, ast.FloorDiv):
                        q, _r = _floored_divmod(left, right)
                        return q
                    if isinstance(node.op, ast.Mod):
                        _q, r = _floored_divmod(left, right)
                        return r
                    if isinstance(node.op, ast.Pow):
                        if right != right.to_integral_value():
                            raise ValueError("Exponent must be an integer (use sqrt() for square roots).")
                        exp_int = int(right)
                        if abs(exp_int) > _MAX_EXPONENT:
                            raise ValueError(f"Exponent must be between -{_MAX_EXPONENT} and {_MAX_EXPONENT}.")
                        if left == 0 and exp_int < 0:
                            raise ValueError("Division by zero (0 raised to negative power).")
                        if abs(left) > _MAX_EXPONENT_BASE and abs(exp_int) > 1:
                            raise ValueError("Exponentiation base exceeds safe bound.")
                        return _check_bound(left ** exp_int)
                    raise ValueError("Unsupported arithmetic operator.")
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and not node.keywords:
                    fn = node.func.id
                    if fn not in _ALLOWED_FUNCS:
                        raise ValueError(f"Unsupported function '{fn}'.")
                    evaluated = [_eval(arg, depth + 1) for arg in node.args]
                    if fn == "abs":
                        if len(evaluated) != 1:
                            raise ValueError("abs() takes exactly 1 argument.")
                        return _check_bound(abs(evaluated[0]))
                    if fn == "sqrt":
                        if len(evaluated) != 1:
                            raise ValueError("sqrt() takes exactly 1 argument.")
                        if evaluated[0] < 0:
                            raise ValueError("sqrt() requires a non-negative number.")
                        return _check_bound(evaluated[0].sqrt())
                    if fn == "ceil":
                        if len(evaluated) != 1:
                            raise ValueError("ceil() takes exactly 1 argument.")
                        return _check_bound(evaluated[0].to_integral_value(rounding=ROUND_CEILING))
                    if fn == "floor":
                        if len(evaluated) != 1:
                            raise ValueError("floor() takes exactly 1 argument.")
                        return _check_bound(evaluated[0].to_integral_value(rounding=ROUND_FLOOR))
                    if fn == "round":
                        if len(evaluated) not in (1, 2):
                            raise ValueError("round() takes 1 or 2 arguments.")
                        ndigits = 0
                        if len(evaluated) == 2:
                            if evaluated[1] != evaluated[1].to_integral_value():
                                raise ValueError("round() digits must be an integer.")
                            ndigits = int(evaluated[1])
                            if ndigits < -12 or ndigits > 12:
                                raise ValueError("round() digits must be between -12 and 12.")
                        val = evaluated[0]
                        exp = val.as_tuple().exponent
                        if ndigits >= 0 and isinstance(exp, int) and exp >= -ndigits:
                            return _check_bound(val)
                        quant = Decimal("1").scaleb(-ndigits)
                        with localcontext() as round_ctx:
                            round_ctx.prec = 40
                            round_ctx.Emin = -100
                            round_ctx.Emax = 100
                            return _check_bound(val.quantize(quant, rounding=ROUND_HALF_UP))
                    if fn in ("min", "max"):
                        if not 1 <= len(evaluated) <= 16:
                            raise ValueError(f"{fn}() takes 1 to 16 arguments.")
                        return min(evaluated) if fn == "min" else max(evaluated)
                raise ValueError("Unsupported arithmetic expression.")

            result = _eval(tree, 0)
            return _format_decimal(result)
    except (InvalidOperation, ArithmeticError, OverflowError) as exc:
        raise ValueError("Invalid arithmetic operation.") from exc


def _parse_iso_or_today(raw: object, reference: date, label: str) -> date:
    if not isinstance(raw, str):
        raise ValueError(f"{label} must be 'YYYY-MM-DD' or 'today'.")
    cleaned = raw.strip()
    if cleaned.lower() == "today":
        return reference
    if not _ISO_DATE_RE.fullmatch(cleaned):
        raise ValueError(f"{label} must be 'YYYY-MM-DD' or 'today'.")
    try:
        return date.fromisoformat(cleaned)
    except ValueError as exc:
        raise ValueError(f"Invalid calendar date for {label}: '{cleaned}'.") from exc


def _business_days_between(start: date, end: date) -> int:
    """Count signed Mon-Fri weekday transitions from start (exclusive) to end (inclusive)."""
    if start == end:
        return 0
    step = 1 if end > start else -1
    total_days = abs((end - start).days)
    full_weeks, remainder = divmod(total_days, 7)
    weekdays = full_weeks * 5
    for offset in range(1, remainder + 1):
        if (start + timedelta(days=offset * step)).weekday() < 5:
            weekdays += 1
    return weekdays * step


def _shift_business_days(start: date, business_days: int) -> date:
    if business_days == 0:
        return start
    step = 1 if business_days > 0 else -1
    remaining = abs(business_days)
    current = start
    if current.weekday() >= 5:
        while current.weekday() >= 5:
            current += timedelta(days=step)
        remaining -= 1
    full_weeks, remaining = divmod(remaining, 5)
    if full_weeks:
        current += timedelta(days=full_weeks * 7 * step)
    while remaining > 0:
        current += timedelta(days=step)
        if current.weekday() < 5:
            remaining -= 1
    return current


def _format_utc_offset(dt: datetime) -> str:
    offset = dt.utcoffset()
    if offset is None:
        return "+00:00"
    total_minutes = int(offset.total_seconds() // 60)
    sign = "+" if total_minutes >= 0 else "-"
    hours, minutes = divmod(abs(total_minutes), 60)
    return f"{sign}{hours:02d}:{minutes:02d}"


def _coerce_int(val: Any, key: str) -> int:
    if isinstance(val, bool):
        raise ValueError(f"Argument '{key}' must be an integer.")
    if isinstance(val, int):
        return val
    if isinstance(val, float) and math.isfinite(val) and val.is_integer():
        return int(val)
    if isinstance(val, str):
        s = val.strip()
        if len(s) <= 20 and _INT_STR_RE.fullmatch(s):
            return int(s)
    raise ValueError(f"Argument '{key}' must be an integer.")


def _validate_and_normalize_utility_args(name: str, args: object) -> dict[str, Any]:
    spec = UTILITY_TOOL_SPECS.get(name)
    if spec is None or (args is not None and not isinstance(args, dict)):
        raise ValueError("Unknown utility tool or invalid arguments.")
    raw = args or {}
    allowed_keys = set(spec["required"]) | set(spec["optional"])
    if not set(raw).issubset(allowed_keys):
        unexpected = ", ".join(sorted(set(raw) - allowed_keys))
        raise ValueError(f"Unexpected argument(s): {unexpected}.")
    normalized: dict[str, Any] = {}
    for key, val in raw.items():
        if val is None:
            continue
        expected_type = spec["properties"][key]["type"]
        if expected_type == "string":
            if not isinstance(val, str):
                raise ValueError(f"Argument '{key}' must be a string.")
            stripped = val.strip()
            # Drop empty optional strings (and 'null'/'none' timezone placeholders emitted by weaker LLMs).
            if not stripped or (key == "timezone" and stripped.lower() in ("null", "none")):
                continue
            normalized[key] = stripped
        elif expected_type == "integer":
            if isinstance(val, str) and not val.strip():
                continue
            normalized[key] = _coerce_int(val, key)
        elif expected_type == "boolean":
            if isinstance(val, bool):
                normalized[key] = val
            elif isinstance(val, str):
                s = val.strip().lower()
                if s in ("", "null", "none"):
                    continue
                if s in ("true", "false"):
                    normalized[key] = s == "true"
                else:
                    raise ValueError(f"Argument '{key}' must be a boolean.")
            else:
                raise ValueError(f"Argument '{key}' must be a boolean.")
        elif expected_type == "array":
            if isinstance(val, str):
                s = val.strip()
                if s.startswith("[") and len(s) <= 65_536:
                    try:
                        parsed_list = json.loads(s)
                    except (ValueError, TypeError, RecursionError) as exc:
                        raise ValueError(f"Argument '{key}' must be a list.") from exc
                    if isinstance(parsed_list, list):
                        val = parsed_list
            if not isinstance(val, list):
                raise ValueError(f"Argument '{key}' must be a list.")
            normalized[key] = val
    return normalized


def _clean_ui_text(raw: Any, max_len: int) -> str:
    if not isinstance(raw, str):
        return ""
    text = _UI_CTRL_RE.sub(" ", raw).replace("\r", " ").replace("\n", " ")
    return " ".join(text.split()).strip()[:max_len]


def _validate_nav_entity_path(raw: str) -> str:
    if not raw or len(raw) > 240 or raw.startswith("/") or raw.endswith("/") or "\\" in raw:
        raise ValueError("Invalid workspace document 'path'.")
    if _UI_CTRL_RE.search(raw) or "\r" in raw or "\n" in raw or "\t" in raw:
        raise ValueError("Invalid workspace document 'path'.")
    parts = raw.split("/")
    if len(parts) > 10:
        raise ValueError("Invalid workspace document 'path'.")
    if any(not p or p != p.strip() or p in (".", "..") or p.startswith(".") for p in parts):
        raise ValueError("Invalid workspace document 'path'.")
    if parts[0].lower() in ("_system", "_attached"):
        raise ValueError("Workspace document 'path' cannot target internal system folders.")
    if not parts[-1].lower().endswith(".md") or parts[-1].lower() == ".md":
        raise ValueError("Workspace document 'path' must be a relative .md file.")
    if raw not in _UI_NAV_ALLOWED_ROOT_FILES and not (len(parts) >= 2 and parts[0] in _UI_NAV_ALLOWED_ROOT_DIRS):
        raise ValueError("Workspace document 'path' must be inside an allowed Knowledge root.")
    return raw


def _validate_nav_slug(raw: str) -> str | None:
    s = raw.strip()
    if not s or s.lower() == "personal":
        return None
    if not _UI_SAFE_SLUG_RE.fullmatch(s) or s.lower() in _UI_NAV_RESERVED_SLUGS or s.isdecimal():
        raise ValueError("Invalid workspace 'slug'.")
    return s


def _execute_open_ui(cleaned: dict[str, Any]) -> dict[str, Any]:
    raw_target = cleaned.get("target")
    target = raw_target.lower() if isinstance(raw_target, str) else ""
    if target not in _UI_NAV_TARGETS:
        raise ValueError("'target' must be one of: meeting, entity, view.")

    allowed_by_target = {
        "meeting": {"target", "meeting_id", "segment_id", "seek_ms", "label", "reason"},
        "entity": {"target", "path", "slug", "label", "reason"},
        "view": {"target", "view", "label", "reason"},
    }
    extra = set(cleaned) - allowed_by_target[target]
    if extra:
        raise ValueError(f"Argument(s) {', '.join(sorted(extra))} are not valid for target='{target}'.")

    label = _clean_ui_text(cleaned.get("label"), 80)
    reason = _clean_ui_text(cleaned.get("reason"), 160)
    out: dict[str, Any] = {
        "presented": True,
        "requires_user_click": True,
        "target": target,
    }

    if target == "meeting":
        mid = cleaned.get("meeting_id")
        if not isinstance(mid, int) or mid <= 0 or mid > _UI_MAX_SAFE_INT:
            raise ValueError("'meeting_id' must be a positive integer when target='meeting'.")
        out["meeting_id"] = mid
        seg_id = _clean_ui_text(cleaned.get("segment_id"), 120)
        if seg_id:
            out["segment_id"] = seg_id
        if "seek_ms" in cleaned:
            seek_ms = cleaned["seek_ms"]
            if not isinstance(seek_ms, int) or seek_ms < 0 or seek_ms > _UI_MAX_SEEK_MS:
                raise ValueError(f"'seek_ms' must be between 0 and {_UI_MAX_SEEK_MS}.")
            out["seek_ms"] = seek_ms
        out["label"] = label or f"Open Meeting #{mid}"
    elif target == "entity":
        raw_path = cleaned.get("path")
        if not isinstance(raw_path, str):
            raise ValueError("'path' is required when target='entity'.")
        path = _validate_nav_entity_path(raw_path)
        out["path"] = path
        if "slug" in cleaned:
            slug = _validate_nav_slug(cleaned["slug"])
            if slug:
                out["slug"] = slug
        stem = path.rsplit("/", 1)[-1][:-3].replace("-", " ").strip()
        out["label"] = label or f"Open {stem[:60] or path}"
    else:
        raw_view = cleaned.get("view")
        view = raw_view.lower() if isinstance(raw_view, str) else ""
        if view not in _UI_NAV_VIEWS:
            raise ValueError("'view' must be one of: home, tasks, knowledge, ask, meetings.")
        out["view"] = view
        out["label"] = label or f"Open {_UI_NAV_VIEW_LABELS[view]}"

    if reason:
        out["reason"] = reason
    out["note"] = "Displayed a click-to-open button in the UI. It does not navigate automatically until the user clicks it."
    return out


def _safe_finite_float(val: Any) -> float | None:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    try:
        num = float(val)
    except OverflowError:
        return None
    return num if math.isfinite(num) else None


def _coerce_finite_number(val: Any, label: str) -> float:
    if isinstance(val, bool):
        raise ValueError(f"{label} must be a finite number.")
    num: float | None = None
    if isinstance(val, (int, float)):
        num = _safe_finite_float(val)
    elif isinstance(val, str):
        s = val.strip()
        if 0 < len(s) <= 32:
            try:
                num = float(s)
            except (ValueError, OverflowError):
                num = None
    if num is None or not math.isfinite(num) or abs(num) > _VIZ_MAX_ABS:
        raise ValueError(f"{label} must be a finite number within [-1e12, 1e12].")
    if num == 0:
        return 0.0
    if num.is_integer():
        return float(int(num))
    rounded = round(num, 6)
    return 0.0 if rounded == 0 else rounded


def _unique_viz_col_key(raw_key: Any, idx: int, seen_keys: set[str], *, prefix: str = "col") -> str:
    candidate = raw_key.strip() if isinstance(raw_key, str) and _VIZ_KEY_RE.fullmatch(raw_key.strip()) else f"{prefix}_{idx}"
    if candidate not in seen_keys:
        seen_keys.add(candidate)
        return candidate
    fallback = f"{prefix}_{idx}"
    suffix = 1
    while fallback in seen_keys:
        suffix += 1
        fallback = f"{prefix}_{idx}_{suffix}"
    seen_keys.add(fallback)
    return fallback


def _execute_render_kpi(cleaned: dict[str, Any]) -> dict[str, Any]:
    title = _clean_ui_text(cleaned.get("title"), 120)
    if not title:
        raise ValueError("'title' is required for render_kpi.")
    subtitle = _clean_ui_text(cleaned.get("subtitle"), 160)
    raw_items = cleaned.get("items")
    if not isinstance(raw_items, list) or not (1 <= len(raw_items) <= 6):
        raise ValueError("'items' must contain between 1 and 6 KPI tiles.")

    items: list[dict[str, Any]] = []
    for idx, row in enumerate(raw_items):
        if not isinstance(row, dict):
            raise ValueError(f"items[{idx}] must be an object.")
        label = _clean_ui_text(row.get("label"), 48)
        raw_val = row.get("value")
        if _safe_finite_float(raw_val) is not None:
            val_str = _clean_ui_text(str(raw_val), 32)
        else:
            val_str = _clean_ui_text(raw_val, 32)
        if not label or not val_str:
            raise ValueError(f"items[{idx}] requires non-empty 'label' and 'value'.")
        tile: dict[str, Any] = {"label": label, "value": val_str}
        delta = _clean_ui_text(row.get("delta"), 24)
        if delta:
            tile["delta"] = delta
        raw_trend = row.get("trend")
        if isinstance(raw_trend, str) and raw_trend.strip():
            tr = raw_trend.strip().lower()
            if tr not in _VIZ_KPI_TRENDS:
                raise ValueError(f"items[{idx}].trend must be one of: up, down, flat.")
            tile["trend"] = tr
        raw_tone = row.get("tone")
        if isinstance(raw_tone, str) and raw_tone.strip():
            tn = raw_tone.strip().lower()
            if tn not in _VIZ_KPI_TONES:
                raise ValueError(f"items[{idx}].tone must be one of: positive, negative, neutral, warn.")
            tile["tone"] = tn
        note = _clean_ui_text(row.get("note"), 80)
        if note:
            tile["note"] = note
        raw_spark = row.get("sparkline")
        if raw_spark is not None:
            if not isinstance(raw_spark, list) or not (2 <= len(raw_spark) <= 12):
                raise ValueError(f"items[{idx}].sparkline must contain 2..12 numbers.")
            tile["sparkline"] = [_coerce_finite_number(n, f"items[{idx}].sparkline[{j}]") for j, n in enumerate(raw_spark)]
        items.append(tile)

    out: dict[str, Any] = {
        "rendered": True,
        "kind": "viz_kpi",
        "title": title,
        "items": items,
        "note": "Rendered interactive KPI card in the UI. Keep your prose summary to 1-2 concise sentences.",
    }
    if subtitle:
        out["subtitle"] = subtitle
    return out


def _execute_render_table(cleaned: dict[str, Any]) -> dict[str, Any]:
    title = _clean_ui_text(cleaned.get("title"), 120)
    if not title:
        raise ValueError("'title' is required for render_table.")
    subtitle = _clean_ui_text(cleaned.get("subtitle"), 160)
    footnote = _clean_ui_text(cleaned.get("footnote"), 180)
    raw_cols = cleaned.get("columns")
    raw_rows = cleaned.get("rows")
    if not isinstance(raw_cols, list) or not (2 <= len(raw_cols) <= 6):
        raise ValueError("'columns' must contain between 2 and 6 columns.")
    if not isinstance(raw_rows, list) or not (1 <= len(raw_rows) <= 20):
        raise ValueError("'rows' must contain between 1 and 20 rows.")

    columns: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    for idx, col in enumerate(raw_cols):
        if isinstance(col, str):
            label = _clean_ui_text(col, 40)
            col_dict: dict[str, Any] = {}
        elif isinstance(col, dict):
            label = _clean_ui_text(col.get("label"), 40)
            col_dict = col
        else:
            raise ValueError(f"columns[{idx}] must be an object.")
        if not label:
            raise ValueError(f"columns[{idx}] requires a non-empty 'label'.")
        key = _unique_viz_col_key(col_dict.get("key"), idx, seen_keys)
        entry: dict[str, Any] = {"key": key, "label": label}
        raw_align = col_dict.get("align")
        if isinstance(raw_align, str) and raw_align.strip():
            al = raw_align.strip().lower()
            if al not in _VIZ_TABLE_ALIGNS:
                raise ValueError(f"columns[{idx}].align must be one of: left, right, center.")
            entry["align"] = al
        raw_kind = col_dict.get("kind")
        if isinstance(raw_kind, str) and raw_kind.strip():
            kd = raw_kind.strip().lower()
            if kd not in _VIZ_TABLE_KINDS:
                raise ValueError(f"columns[{idx}].kind must be one of: text, number, badge.")
            entry["kind"] = kd
        columns.append(entry)

    col_count = len(columns)
    rows: list[list[dict[str, Any]]] = []
    for r_idx, raw_row in enumerate(raw_rows):
        if not isinstance(raw_row, list) or len(raw_row) != col_count:
            raise ValueError(f"rows[{r_idx}] must be a list of length {col_count}.")
        cells: list[dict[str, Any]] = []
        for c_idx, cell in enumerate(raw_row):
            if isinstance(cell, dict):
                raw_text = cell.get("text")
                text = (
                    _clean_ui_text(str(raw_text), 160)
                    if _safe_finite_float(raw_text) is not None
                    else _clean_ui_text(raw_text, 160)
                )
                cell_out: dict[str, Any] = {"text": text}
                raw_tone = cell.get("tone")
                if isinstance(raw_tone, str) and raw_tone.strip():
                    tn = raw_tone.strip().lower()
                    if tn not in _VIZ_CELL_TONES:
                        raise ValueError(f"rows[{r_idx}][{c_idx}].tone is invalid.")
                    if tn != "default":
                        cell_out["tone"] = tn
                cells.append(cell_out)
            elif _safe_finite_float(cell) is not None:
                cells.append({"text": _clean_ui_text(str(cell), 160)})
            elif isinstance(cell, str):
                cells.append({"text": _clean_ui_text(cell, 160)})
            elif cell is None:
                cells.append({"text": ""})
            else:
                raise ValueError(f"rows[{r_idx}][{c_idx}] must be a string, number, or {{text, tone}} object.")
        rows.append(cells)

    out: dict[str, Any] = {
        "rendered": True,
        "kind": "viz_table",
        "title": title,
        "columns": columns,
        "rows": rows,
        "note": "Rendered interactive comparison table in the UI. Keep your prose summary to 1-2 concise sentences.",
    }
    if subtitle:
        out["subtitle"] = subtitle
    if "highlight_row" in cleaned:
        hr = cleaned["highlight_row"]
        if not isinstance(hr, int) or hr < 0 or hr >= len(rows):
            raise ValueError(f"'highlight_row' must be between 0 and {len(rows) - 1}.")
        out["highlight_row"] = hr
    if footnote:
        out["footnote"] = footnote
    return out


def _execute_render_chart(cleaned: dict[str, Any]) -> dict[str, Any]:
    title = _clean_ui_text(cleaned.get("title"), 120)
    if not title:
        raise ValueError("'title' is required for render_chart.")
    subtitle = _clean_ui_text(cleaned.get("subtitle"), 160)
    raw_type = cleaned.get("chart_type")
    chart_type = raw_type.strip().lower() if isinstance(raw_type, str) else ""
    if chart_type not in _VIZ_CHART_TYPES:
        raise ValueError(
            "'chart_type' must be one of: bar, horizontal_bar, stacked_bar, line, donut, progress_ring."
        )

    raw_cats = cleaned.get("categories")
    if chart_type == "progress_ring":
        if not isinstance(raw_cats, list) or not (1 <= len(raw_cats) <= 5):
            raise ValueError("chart_type='progress_ring' requires between 1 and 5 categories.")
    elif not isinstance(raw_cats, list) or not (2 <= len(raw_cats) <= 12):
        raise ValueError("'categories' must contain between 2 and 12 labels.")
    categories: list[str] = []
    for idx, c in enumerate(raw_cats):
        cat_label = (
            _clean_ui_text(str(c), 32)
            if _safe_finite_float(c) is not None
            else _clean_ui_text(c, 32)
        )
        if not cat_label:
            raise ValueError(f"categories[{idx}] must be a non-empty string.")
        categories.append(cat_label)

    raw_series = cleaned.get("series")
    if not isinstance(raw_series, list) or not (1 <= len(raw_series) <= 3):
        raise ValueError("'series' must contain between 1 and 3 series.")
    if chart_type in ("donut", "progress_ring") and len(raw_series) != 1:
        raise ValueError(f"chart_type='{chart_type}' supports exactly 1 series.")

    series: list[dict[str, Any]] = []
    for s_idx, s in enumerate(raw_series):
        if not isinstance(s, dict):
            raise ValueError(f"series[{s_idx}] must be an object.")
        s_name = _clean_ui_text(s.get("name"), 32)
        if not s_name:
            raise ValueError(f"series[{s_idx}].name must be non-empty.")
        raw_vals = s.get("values")
        if not isinstance(raw_vals, list) or len(raw_vals) != len(categories):
            raise ValueError(f"series[{s_idx}].values must match categories length ({len(categories)}).")
        vals = [_coerce_finite_number(v, f"series[{s_idx}].values[{v_idx}]") for v_idx, v in enumerate(raw_vals)]
        if chart_type == "donut":
            if any(v < 0 for v in vals) or sum(vals) <= 0:
                raise ValueError("chart_type='donut' requires non-negative values with a positive total.")
        elif chart_type in ("stacked_bar", "progress_ring"):
            if any(v < 0 for v in vals):
                raise ValueError(f"chart_type='{chart_type}' requires non-negative values.")
        s_out: dict[str, Any] = {"name": s_name, "values": vals}
        raw_tone = s.get("tone")
        if isinstance(raw_tone, str) and raw_tone.strip():
            tn = raw_tone.strip().lower()
            if tn not in _VIZ_CHART_TONES:
                raise ValueError(f"series[{s_idx}].tone must be one of: mint, sky, indigo, amber, rose, violet.")
            s_out["tone"] = tn
        series.append(s_out)

    out: dict[str, Any] = {
        "rendered": True,
        "kind": "viz_chart",
        "title": title,
        "chart_type": chart_type,
        "categories": categories,
        "series": series,
        "note": "Rendered interactive chart in the UI. Keep your prose summary to 1-2 concise sentences.",
    }
    if subtitle:
        out["subtitle"] = subtitle
    unit = _clean_ui_text(cleaned.get("unit"), 16)
    if unit:
        out["unit"] = unit
    raw_upos = cleaned.get("unit_position")
    if isinstance(raw_upos, str) and raw_upos.strip():
        upos = raw_upos.strip().lower()
        if upos not in _VIZ_UNIT_POSITIONS:
            raise ValueError("'unit_position' must be 'prefix' or 'suffix'.")
        out["unit_position"] = upos
    return out


def _execute_ask_user(cleaned: dict[str, Any]) -> dict[str, Any]:
    question = _clean_ui_text(cleaned.get("question"), 240)
    if not question:
        raise ValueError("'question' is required for ask_user.")
    context = _clean_ui_text(cleaned.get("context"), 240)
    raw_mode = cleaned.get("mode")
    mode = raw_mode.strip().lower() if isinstance(raw_mode, str) and raw_mode.strip() else "single"
    if mode not in _HITL_MODES:
        raise ValueError("'mode' must be 'single' or 'multi'.")

    raw_options = cleaned.get("options")
    if not isinstance(raw_options, list) or not (2 <= len(raw_options) <= 5):
        raise ValueError("'options' must contain between 2 and 5 choices.")

    options: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    seen_labels: set[str] = set()
    has_recommended = False
    for idx, entry in enumerate(raw_options):
        if isinstance(entry, str):
            label = _clean_ui_text(entry, 64)
            opt_dict: dict[str, Any] = {}
        elif isinstance(entry, dict):
            label = _clean_ui_text(entry.get("label"), 64)
            opt_dict = entry
        else:
            raise ValueError(f"options[{idx}] must be an object.")
        if not label:
            raise ValueError(f"options[{idx}] requires a non-empty 'label'.")
        norm_label = label.casefold()
        if norm_label in seen_labels:
            continue
        seen_labels.add(norm_label)
        opt_id = _unique_viz_col_key(opt_dict.get("id"), idx, seen_ids, prefix="opt")
        opt_out: dict[str, Any] = {"id": opt_id, "label": label}
        desc = _clean_ui_text(opt_dict.get("description"), 120)
        if desc:
            opt_out["description"] = desc
        if opt_dict.get("recommended") is True and not has_recommended:
            opt_out["recommended"] = True
            has_recommended = True
        options.append(opt_out)

    if len(options) < 2:
        raise ValueError("'options' must contain at least 2 distinct choices.")

    allow_custom = cleaned.get("allow_custom")
    if allow_custom is None:
        allow_custom = True

    out: dict[str, Any] = {
        "rendered": True,
        "kind": "hitl_question",
        "question": question,
        "mode": mode,
        "options": options,
        "allow_custom": bool(allow_custom),
        "note": (
            "Displayed an interactive question card and paused for the user's selection. "
            "Write at most 1 concise sentence and stop here without calling more tools until the user replies."
        ),
    }
    if context:
        out["context"] = context
    submit_label = _clean_ui_text(cleaned.get("submit_label"), 32)
    if submit_label:
        out["submit_label"] = submit_label
    return out


def execute_utility_tool(name: str, args: Any, *, now: datetime | None = None) -> dict[str, Any]:
    """Execute ``calculate``, ``current_datetime``, ``open_ui``, ``render_*``, or ``ask_user`` without I/O."""
    cleaned = _validate_and_normalize_utility_args(name, args)

    if name == "open_ui":
        return _execute_open_ui(cleaned)
    if name == "render_kpi":
        return _execute_render_kpi(cleaned)
    if name == "render_table":
        return _execute_render_table(cleaned)
    if name == "render_chart":
        return _execute_render_chart(cleaned)
    if name == "ask_user":
        return _execute_ask_user(cleaned)

    if name == "current_datetime":
        tz_name, tz = _resolve_zone(cleaned.get("timezone"))
        current_dt = (now or datetime.now(dt_timezone.utc)).astimezone(tz)
        iso_year, iso_week, iso_weekday = current_dt.isocalendar()
        return {
            "timezone": tz_name,
            "iso": current_dt.isoformat(timespec="seconds"),
            "date": current_dt.date().isoformat(),
            "time": current_dt.strftime("%H:%M:%S"),
            "utc_offset": _format_utc_offset(current_dt),
            "weekday": current_dt.strftime("%A"),
            "iso_weekday": iso_weekday,
            "iso_week": f"{iso_year}-W{iso_week:02d}",
            "utc_iso": current_dt.astimezone(dt_timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }

    # calculate
    has_expr = "expression" in cleaned
    date_keys = [k for k in ("start_date", "end_date", "add_days", "add_business_days") if k in cleaned]
    if has_expr and date_keys:
        raise ValueError("Provide either 'expression' OR date arguments, not both.")
    if not has_expr and not date_keys:
        raise ValueError("Provide 'expression' or 'start_date' with one of 'end_date', 'add_days', or 'add_business_days'.")

    if has_expr:
        expr = cleaned["expression"]
        answer = _eval_arithmetic(expr)
        return {
            "mode": "arithmetic",
            "expression": expr,
            "result": answer,
        }

    if "start_date" not in cleaned:
        raise ValueError("'start_date' is required for date calculations.")
    ops = [k for k in ("end_date", "add_days", "add_business_days") if k in cleaned]
    if len(ops) != 1:
        raise ValueError("Provide exactly one of 'end_date', 'add_days', or 'add_business_days' with 'start_date'.")

    tz_name, tz = _resolve_zone(cleaned.get("timezone"))
    reference = (now or datetime.now(dt_timezone.utc)).astimezone(tz).date()
    start = _parse_iso_or_today(cleaned["start_date"], reference, "start_date")

    if "end_date" in cleaned:
        end = _parse_iso_or_today(cleaned["end_date"], reference, "end_date")
        calendar_days = (end - start).days
        business_days = _business_days_between(start, end)
        weeks, rem_days = divmod(abs(calendar_days), 7)
        return {
            "mode": "date_diff",
            "timezone": tz_name,
            "reference_today": reference.isoformat(),
            "start_date": start.isoformat(),
            "start_weekday": start.strftime("%A"),
            "end_date": end.isoformat(),
            "end_weekday": end.strftime("%A"),
            "calendar_days": calendar_days,
            "business_days": business_days,
            "weeks": -weeks if calendar_days < 0 else weeks,
            "remaining_days": -rem_days if calendar_days < 0 else rem_days,
        }

    if "add_days" in cleaned:
        delta = int(cleaned["add_days"])
        if abs(delta) > _MAX_ADD_DAYS:
            raise ValueError(f"'add_days' must be between -{_MAX_ADD_DAYS} and {_MAX_ADD_DAYS}.")
        try:
            target = start + timedelta(days=delta)
        except OverflowError as exc:
            raise ValueError("Resulting date is out of calendar range.") from exc
        return {
            "mode": "date_add",
            "timezone": tz_name,
            "reference_today": reference.isoformat(),
            "start_date": start.isoformat(),
            "add_days": delta,
            "result_date": target.isoformat(),
            "result_weekday": target.strftime("%A"),
            "iso_week": f"{target.isocalendar()[0]}-W{target.isocalendar()[1]:02d}",
        }

    biz_delta = int(cleaned["add_business_days"])
    if abs(biz_delta) > _MAX_ADD_BUSINESS_DAYS:
        raise ValueError(f"'add_business_days' must be between -{_MAX_ADD_BUSINESS_DAYS} and {_MAX_ADD_BUSINESS_DAYS}.")
    try:
        target = _shift_business_days(start, biz_delta)
    except OverflowError as exc:
        raise ValueError("Resulting date is out of calendar range.") from exc
    return {
        "mode": "business_days_add",
        "timezone": tz_name,
        "reference_today": reference.isoformat(),
        "start_date": start.isoformat(),
        "add_business_days": biz_delta,
        "result_date": target.isoformat(),
        "result_weekday": target.strftime("%A"),
        "calendar_days_elapsed": (target - start).days,
        "iso_week": f"{target.isocalendar()[0]}-W{target.isocalendar()[1]:02d}",
    }
