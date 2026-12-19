"""Recurring Routine tools (Stage 2C) for TINA harnesses (Strands, Unified, Claude Code MCP).

Implements 4 tools over TINA's authenticated worker -> agent-api Routine Bridge:
- Read-only: ``list_routines``
- Write (interactive user turns only; blocked on recursive ``scheduled`` triggers and gated
  by bilingual intent + taint guards): ``create_routine``, ``update_routine``, ``delete_routine``

Zero product imports so ``llm/`` remains liftable as a standalone brick.
"""
from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import quote, urlencode

from llm.http_client import (
    is_blocked_metadata_url,
    make_http_client,
    redact_secrets,
    runtime_env_secrets,
)
from llm.utility_tools import _resolve_zone

ROUTINE_READ_TOOLS: tuple[str, ...] = ("list_routines",)
ROUTINE_WRITE_TOOLS: tuple[str, ...] = ("create_routine", "update_routine", "delete_routine")
ROUTINE_TOOLS_SET = frozenset((*ROUTINE_READ_TOOLS, *ROUTINE_WRITE_TOOLS))

_MAX_HTTP_RESPONSE_BYTES = 256 * 1024
_NULL_SENTINELS = frozenset({"null", "none"})
_SAFE_ROUTINE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$")

_MONTHS = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}
_DAYS = {"sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6}

_CLAUSE_SPLIT_RE = re.compile(
    r"[.!?\n;]+"
    r"|\b(?:and\s+then|then)\b"
    r"|\b(?:and|và)\s+(?=(?:please|also|hãy|giúp|create|add|set\s+up|setup|configure|schedule|automate|"
    r"update|edit|change|modify|pause|resume|enable|disable|toggle|turn\s+(?:on|off)|"
    r"delete|remove|cancel|drop|tạo|thêm|thiết\s+lập|cài\s+đặt|lên\s+lịch|đặt\s+lịch|"
    r"cập\s+nhật|chỉnh\s+sửa|sửa|tạm\s+dừng|dừng|tiếp\s+tục|bật|tắt|xóa|gỡ\s+bỏ|hủy)\b)",
    re.IGNORECASE,
)
_COORDINATOR_SPLIT_RE = re.compile(r"\b(?:and|và)\b|,", re.IGNORECASE)
_IMPERATIVE_LEADIN_RE = re.compile(r"(?:please|also|hãy|giúp(?:\s+tôi)?|cũng)", re.IGNORECASE)
_NEGATION_PREFIX_RE = re.compile(
    r"(?<!\w)(?:not|don['’]t|do\s+not|never|without|avoid|no\s+need\s+to|"
    r"không(?:\s+(?:được|nên|cần|tự\s+động))?|đừng|chớ|tránh)"
    r"(?:\s+(?:ever|really|auto|automatically|please|hãy))?\s*$",
    re.IGNORECASE,
)
_EXPLAIN_FRAMING_RE = re.compile(
    r"(?<!\w)(?:how\s+to|ways?\s+to|guide\s+to|explain\s+how\s+to|"
    r"cách|hướng\s+dẫn|giải\s+thích\s+cách)(?!\w)",
    re.IGNORECASE,
)
_READ_ONLY_FRAMING_RE = re.compile(
    r"(?<!\w)(?:what\s+(?:is|are|does|do)|check|show|list|view|inspect|review|read|explain|"
    r"find(?:\s+out)?|summarize|xem|kiểm\s+tra|liệt\s+kê|cho\s+(?:tôi\s+)?xem|tóm\s+tắt)(?!\w)",
    re.IGNORECASE,
)

_GAP_WORDS = r"(?:\s+[^\s,!?;.\n]+){0,6}\s+"
_ROUTINE_TARGET_SRC = (
    r"(?:routines?|cron(?:\s+jobs?)?|automations?|"
    r"(?:recurring|scheduled)\s+(?:tasks?|jobs?|agents?|briefs?|digests?|reports?|checks?|summaries|runs?)|"
    r"l[iị]ch\s+(?:ch[aạ]y|đ[iị]nh\s+k[yỳ]|t[uự]\s+đ[oộ]ng)|"
    r"t[aá]c\s+v[uụ]\s+(?:đ[iị]nh\s+k[yỳ]|t[uự]\s+đ[oộ]ng)|"
    r"c[oô]ng\s+vi[eệ]c\s+đ[iị]nh\s+k[yỳ])(?!\w)"
)
_ROUTINE_FREQ_SRC = (
    r"(?:every\s+(?:day|morning|evening|night|week|weekday|weekend|hour|"
    r"monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d+\s+(?:minutes?|hours?|days?))|"
    r"daily|weekly|monthly|"
    r"h[aà]ng\s+(?:ng[aà]y|tu[aầ]n|th[aá]ng)|"
    r"m[oỗ]i\s+(?:ng[aà]y|s[aá]ng|t[oố]i|tu[aầ]n|th[uứ](?:\s+[2-7]|(?:\s+hai|\s+ba|\s+t[uư]|\s+n[aă]m|\s+s[aá]u|\s+b[aả]y))?|ch[uủ]\s+nh[aậ]t))(?!\w)"
)
_ROUTINE_WRITE_TARGET_RE = re.compile(
    r"(?<!\w)(?:create|add|set\s+up|setup|configure|schedule|automate|update|edit|change|modify|"
    r"pause|resume|enable|disable|toggle|turn\s+(?:on|off)|"
    r"t[aạ]o|th[eê]m|thi[eế]t\s+l[aậ]p|c[aà]i\s+đ[aặ]t|l[eê]n\s+l[iị]ch|đ[aặ]t\s+l[iị]ch|"
    r"c[aậ]p\s+nh[aậ]t|ch[iỉ]nh\s+s[uử]a|s[uử]a|t[aạ]m\s+d[uừ]ng|d[uừ]ng|ti[eế]p\s+t[uụ]c|"
    r"b[aậ]t(?:\s+l[aạ]i)?|t[aắ]t)(?!\w)"
    + _GAP_WORDS
    + _ROUTINE_TARGET_SRC,
    re.IGNORECASE,
)
_ROUTINE_CREATE_RECURRING_RE = re.compile(
    r"(?<!\w)(?:schedule|automate|set\s+up|setup|create|add|run|send|generate|remind|"
    r"l[eê]n\s+l[iị]ch|đ[aặ]t\s+l[iị]ch|t[aạ]o|thi[eế]t\s+l[aậ]p|t[uự]\s+đ[oộ]ng\s+(?:ch[aạ]y|g[uử]i|t[oó]m\s+t[aắ]t|nh[aắ]c|ki[eể]m\s+tra)|ch[aạ]y\s+t[uự]\s+đ[oộ]ng)(?!\w)"
    + r"(?:\s+[^\s,!?;.\n]+){0,10}\s+"
    + _ROUTINE_FREQ_SRC,
    re.IGNORECASE,
)
_ROUTINE_DELETE_TARGET_RE = re.compile(
    r"(?<!\w)(?:delete|remove|cancel|drop|x[oó]a|g[oỡ]\s+b[oỏ]|h[uủ]y|b[oỏ])(?!\w)"
    + _GAP_WORDS
    + _ROUTINE_TARGET_SRC,
    re.IGNORECASE,
)

ROUTINE_TOOL_SPECS: dict[str, dict[str, Any]] = {
    "list_routines": {
        "description": (
            "List the user's recurring scheduled agent routines (id, name, 5-field cron schedule, timezone, "
            "enabled state, prompt summary, and next_run timestamp). Filter by status ('all', 'enabled', 'disabled')."
        ),
        "required": (),
        "optional": ("status",),
        "param_enums": {"status": ["all", "enabled", "disabled"]},
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    },
    "create_routine": {
        "description": (
            "Create a recurring scheduled agent routine persisted under routines/<id>.md and registered on "
            "TINA's durable cron scheduler. Requires name, a 5-field cron expression (min hour dom month dow, "
            "e.g. '0 9 * * 1-5'), and prompt instructions. Defaults timezone to 'Asia/Ho_Chi_Minh'."
        ),
        "required": ("name", "cron", "prompt"),
        "optional": ("timezone",),
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
    },
    "update_routine": {
        "description": (
            "Update an existing recurring routine by routine_id (or unique routine_name): pause/resume via "
            "enabled=false/true, change cron schedule, timezone, name, or prompt instructions."
        ),
        "required": ("routine_id",),
        "optional": ("name", "cron", "timezone", "prompt", "enabled"),
        "param_types": {"enabled": "boolean"},
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False},
    },
    "delete_routine": {
        "description": (
            "Permanently delete a recurring routine by routine_id (or unique routine_name) and cancel its "
            "scheduled cron job. Only call when the user explicitly requests removing a routine."
        ),
        "required": ("routine_id",),
        "optional": (),
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False},
    },
}


def select_routine_tools(allowed: Any, *, read_only: bool, interactive: bool = True) -> list[str]:
    """Select routine tools matching the turn's read/write policy and interactive launcher guard."""
    granted = set(allowed)
    selected: list[str] = []
    if {"Read", "Glob", "Grep", "Bash"}.intersection(granted):
        selected.extend(ROUTINE_READ_TOOLS)
    if interactive and not read_only and {"Write", "Edit"}.intersection(granted):
        selected.extend(ROUTINE_WRITE_TOOLS)
    return selected


def routine_tool_input_schema(name: str) -> dict[str, Any]:
    """Return the JSON Schema for a built-in Stage 2C routine tool."""
    spec = ROUTINE_TOOL_SPECS[name]
    param_types = spec.get("param_types") or {}
    param_enums = spec.get("param_enums") or {}
    properties: dict[str, dict[str, Any]] = {}
    for key in (*spec["required"], *spec["optional"]):
        prop: dict[str, Any] = {"type": param_types.get(key, "string")}
        if key in param_enums:
            prop["enum"] = list(param_enums[key])
        properties[key] = prop
    return {
        "type": "object",
        "properties": properties,
        "required": list(spec["required"]),
        "additionalProperties": False,
    }


def _cron_value(value: str, names: dict[str, int], minimum: int, maximum: int) -> int | None:
    candidate = value.lower()
    if candidate in names:
        return names[candidate]
    try:
        parsed = int(candidate)
    except ValueError:
        return None
    return parsed if minimum <= parsed <= maximum else None


def _valid_cron_atom(atom: str, names: dict[str, int], minimum: int, maximum: int) -> bool:
    if atom == "*":
        return True
    if "-" in atom:
        start, end = atom.split("-", 1)
        start_v = _cron_value(start, names, minimum, maximum)
        end_v = _cron_value(end, names, minimum, maximum)
        return start_v is not None and end_v is not None and start_v <= end_v
    return _cron_value(atom, names, minimum, maximum) is not None


def _valid_cron_field(field: str, names: dict[str, int], minimum: int, maximum: int) -> bool:
    for part in field.split(","):
        if not part:
            return False
        base, sep, step = part.partition("/")
        if sep:
            try:
                if int(step) < 1:
                    return False
            except ValueError:
                return False
        if not _valid_cron_atom(base, names, minimum, maximum):
            return False
    return True


def is_valid_cron_expr(expr: str) -> bool:
    """Validate standard 5-field cron syntax (minute hour dom month dow)."""
    fields = (expr or "").strip().split()
    if len(fields) != 5:
        return False
    checks = (
        ({}, 0, 59),
        ({}, 0, 23),
        ({}, 1, 31),
        (_MONTHS, 1, 12),
        (_DAYS, 0, 7),
    )
    return all(_valid_cron_field(field, *check) for field, check in zip(fields, checks))


_NOUN_PREFIX_RE = re.compile(
    r"(?<!\w)(?:my|the|this|that|our|your|its|their|a|an|upcoming|today['’]s|weekly|daily|monthly|"
    r"xem|kiểm\s+tra|liệt\s+kê)\s*$",
    re.IGNORECASE,
)


def _match_routine_clause(user_input: str, patterns: tuple[re.Pattern[str], ...]) -> bool:
    for clause in _CLAUSE_SPLIT_RE.split(user_input):
        clause = clause.strip()
        if not clause:
            continue
        for pat in patterns:
            pos = 0
            while pos < len(clause):
                m = pat.search(clause, pos)
                if not m:
                    break
                pos = m.start() + 1
                before = clause[: m.start()]
                if _NEGATION_PREFIX_RE.search(before):
                    continue
                if _EXPLAIN_FRAMING_RE.search(before):
                    continue
                if _NOUN_PREFIX_RE.search(before):
                    continue
                before_sub = _COORDINATOR_SPLIT_RE.split(before)[-1].strip()
                if _READ_ONLY_FRAMING_RE.search(before_sub):
                    continue
                if (
                    _READ_ONLY_FRAMING_RE.search(before)
                    and before_sub
                    and not _IMPERATIVE_LEADIN_RE.fullmatch(before_sub)
                ):
                    continue
                return True
    return False


def user_requested_routine_write(text: str) -> bool:
    """Return True only when user text explicitly asks to create, edit, pause, resume, or schedule a routine."""
    if not text:
        return False
    return _match_routine_clause(text, (_ROUTINE_WRITE_TARGET_RE, _ROUTINE_CREATE_RECURRING_RE))


def user_requested_routine_delete(text: str) -> bool:
    """Return True only when user text explicitly asks to delete/remove/cancel a routine or scheduled job."""
    if not text:
        return False
    return _match_routine_clause(text, (_ROUTINE_DELETE_TARGET_RE,))


def validate_routine_tool_args(name: str, args: object) -> dict[str, Any]:
    """Validate and normalize arguments for a Stage 2C routine tool call."""
    spec = ROUTINE_TOOL_SPECS.get(name)
    if spec is None or not isinstance(args, dict):
        raise ValueError("Unknown routine tool or invalid arguments.")
    required_keys = set(spec["required"])
    allowed_keys = required_keys | set(spec["optional"])
    if not set(args).issubset(allowed_keys):
        raise ValueError("Unexpected routine tool argument.")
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
                raise ValueError(f"Routine tool argument '{key}' must be a string.")
            if key not in required_keys and val.strip().lower() in _NULL_SENTINELS:
                continue
            normalized[key] = val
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
                    raise ValueError(f"Routine tool argument '{key}' must be a boolean.")
            else:
                raise ValueError(f"Routine tool argument '{key}' must be a boolean.")
    return normalized


def _bridge_request(
    method: str,
    bridge_url: str,
    token: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    json_body: dict[str, Any] | None = None,
    timeout: float = 15.0,
    http_transport: Any = None,
) -> dict[str, Any]:
    base = (bridge_url or "").strip().rstrip("/")
    tok = (token or "").strip()
    if not base or not tok:
        raise ValueError("Routine bridge is not configured for this session.")
    if not base.startswith(("http://", "https://")) or is_blocked_metadata_url(base):
        raise ValueError("Routine bridge URL is not allowed.")
    qs = f"?{urlencode({k: v for k, v in (params or {}).items() if v is not None and v != ''})}" if params else ""
    url = f"{base}{path}{qs}"
    secrets = (*runtime_env_secrets(), tok)
    eff_timeout = min(15.0, max(0.5, float(timeout)))
    headers = {"Authorization": f"Bearer {tok}", "Accept": "application/json"}
    if json_body is not None:
        headers["Content-Type"] = "application/json"
    try:
        with make_http_client(timeout=eff_timeout, transport=http_transport, target_url=url) as client:
            with client.stream(method, url, headers=headers, json=json_body) as resp:
                chunks: list[bytes] = []
                total = 0
                for chunk in resp.iter_bytes():
                    total += len(chunk)
                    if total > _MAX_HTTP_RESPONSE_BYTES:
                        raise ValueError("Routine bridge response exceeded size limit.")
                    chunks.append(chunk)
                raw_body = b"".join(chunks).decode("utf-8", errors="replace")
                status_code = resp.status_code
    except ValueError:
        raise
    except Exception as exc:
        detail = redact_secrets(f"{type(exc).__name__}: {exc}", secrets)[:240]
        raise ValueError(f"Could not reach routine bridge ({detail}).") from exc

    if status_code >= 300:
        detail = ""
        try:
            err_obj = json.loads(raw_body)
            if isinstance(err_obj, dict) and isinstance(err_obj.get("detail"), str):
                detail = err_obj["detail"].strip()
        except ValueError:
            pass
        safe_detail = redact_secrets(detail or f"HTTP {status_code}", secrets)[:240]
        if status_code == 404:
            raise ValueError(f"Routine not found ({safe_detail}).")
        if status_code == 409:
            raise ValueError(f"Routine conflict: {safe_detail}")
        if status_code in (401, 403):
            raise ValueError(f"Routine action unauthorized: {safe_detail}")
        if status_code == 503:
            raise ValueError(f"Routine scheduler unavailable: {safe_detail}")
        raise ValueError(f"Routine service error ({status_code}): {safe_detail}")

    try:
        parsed = json.loads(raw_body)
    except ValueError as exc:
        raise ValueError("Routine bridge returned invalid JSON.") from exc
    if not isinstance(parsed, dict):
        raise ValueError("Routine bridge returned unexpected payload.")
    return parsed


def execute_routine_tool(
    name: str,
    args: dict[str, Any],
    user_input: str,
    *,
    bridge_url: str,
    token: str,
    external_taint: bool = False,
    timeout: float = 15.0,
    http_transport: Any = None,
) -> dict[str, Any]:
    """Execute one Stage 2C routine tool via the authenticated agent-api Routine Bridge."""
    args = validate_routine_tool_args(name, args)

    if name == "list_routines":
        status = str(args.get("status") or "all").strip().lower() or "all"
        if status not in ("all", "enabled", "disabled"):
            raise ValueError("status must be one of: all, enabled, disabled.")
        return _bridge_request(
            "GET",
            bridge_url,
            token,
            "/internal/worker/routines",
            params={"status": status},
            timeout=timeout,
            http_transport=http_transport,
        )

    if name == "create_routine":
        if external_taint and not user_requested_routine_write(user_input):
            raise ValueError("Write denied: external content cannot create a routine without an explicit user request.")
        rname = " ".join(str(args["name"]).split()).strip()
        cron = " ".join(str(args["cron"]).split()).strip()
        prompt = str(args["prompt"]).strip()
        if not rname or len(rname) > 120:
            raise ValueError("Routine name must be 1..120 characters.")
        if not is_valid_cron_expr(cron):
            raise ValueError("cron must be a valid 5-field cron expression (e.g. '0 9 * * 1-5').")
        if not prompt or len(prompt) > 8000:
            raise ValueError("Routine prompt must be 1..8000 characters.")
        tz_name, _ = _resolve_zone(args.get("timezone"))
        return _bridge_request(
            "POST",
            bridge_url,
            token,
            "/internal/worker/routines",
            json_body={"name": rname, "cron": cron, "prompt": prompt, "timezone": tz_name},
            timeout=timeout,
            http_transport=http_transport,
        )

    if name == "update_routine":
        if external_taint and not user_requested_routine_write(user_input):
            raise ValueError("Write denied: external content cannot update a routine without an explicit user request.")
        rid = str(args["routine_id"]).strip()
        if not _SAFE_ROUTINE_ID_RE.fullmatch(rid):
            raise ValueError("Invalid routine_id.")
        payload: dict[str, Any] = {}
        if "name" in args:
            rname = " ".join(str(args["name"]).split()).strip()
            if not rname or len(rname) > 120:
                raise ValueError("Routine name must be 1..120 characters.")
            payload["name"] = rname
        if "cron" in args:
            cron = " ".join(str(args["cron"]).split()).strip()
            if not is_valid_cron_expr(cron):
                raise ValueError("cron must be a valid 5-field cron expression (e.g. '0 9 * * 1-5').")
            payload["cron"] = cron
        if "timezone" in args:
            tz_name, _ = _resolve_zone(args.get("timezone"))
            payload["timezone"] = tz_name
        if "prompt" in args:
            prompt = str(args["prompt"]).strip()
            if not prompt or len(prompt) > 8000:
                raise ValueError("Routine prompt must be 1..8000 characters.")
            payload["prompt"] = prompt
        if "enabled" in args:
            payload["enabled"] = bool(args["enabled"])
        if not payload:
            raise ValueError("Provide at least one field to update (name, cron, timezone, prompt, or enabled).")
        return _bridge_request(
            "PATCH",
            bridge_url,
            token,
            f"/internal/worker/routines/{quote(rid, safe='')}",
            json_body=payload,
            timeout=timeout,
            http_transport=http_transport,
        )

    # delete_routine
    if not user_requested_routine_delete(user_input):
        raise ValueError("Delete denied: deleting a routine requires an explicit user request.")
    rid = str(args["routine_id"]).strip()
    if not _SAFE_ROUTINE_ID_RE.fullmatch(rid):
        raise ValueError("Invalid routine_id.")
    return _bridge_request(
        "DELETE",
        bridge_url,
        token,
        f"/internal/worker/routines/{quote(rid, safe='')}",
        timeout=timeout,
        http_transport=http_transport,
    )
