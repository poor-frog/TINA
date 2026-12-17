"""Pure deterministic utility tools (calculate, current_datetime) for TINA harnesses.

Zero filesystem, network, or product imports so ``llm/`` remains liftable as a standalone brick.
No ``eval()`` or shell execution is ever used.
"""
from __future__ import annotations

import ast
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
import math
import os
import re
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

UTILITY_TOOLS: tuple[str, ...] = ("calculate", "current_datetime")
UTILITY_TOOLS_SET = frozenset(UTILITY_TOOLS)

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
}


def utility_tool_input_schema(name: str) -> dict[str, Any]:
    """Return the JSON Schema for a pure utility tool."""
    spec = UTILITY_TOOL_SPECS[name]
    properties: dict[str, dict[str, Any]] = {}
    for key in (*spec["required"], *spec["optional"]):
        prop = dict(spec["properties"][key])
        properties[key] = prop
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
    if isinstance(val, str) and _INT_STR_RE.fullmatch(val.strip()):
        return int(val.strip())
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
    return normalized


def execute_utility_tool(name: str, args: Any, *, now: datetime | None = None) -> dict[str, Any]:
    """Execute ``calculate`` or ``current_datetime`` deterministically without I/O."""
    cleaned = _validate_and_normalize_utility_args(name, args)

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
