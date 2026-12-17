"""Canonical internal types for UnifiedWorkspaceHarness and its streaming wire transports."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Optional


@dataclass(frozen=True)
class ToolSchema:
    """Provider-neutral function tool declaration."""

    name: str
    description: str
    parameters: dict[str, Any]


@dataclass(frozen=True)
class ToolCallPart:
    """One model-emitted function tool call."""

    call_id: str
    name: str
    arguments: dict[str, Any]
    provider_meta: dict[str, Any] = field(default_factory=dict)
    parse_error: str = ""


@dataclass(frozen=True)
class ThinkingPart:
    """Opaque model reasoning block preserved only when replaying to the matching dialect."""

    text: str = ""
    signature: str = ""
    redacted_data: str = ""
    dialect: str = ""
    truncated: bool = False


@dataclass(frozen=True)
class ToolResultPart:
    """Bounded tool execution output fed back to the model."""

    call_id: str
    name: str
    content: str
    is_error: bool = False


@dataclass(frozen=True)
class TurnStep:
    """One ordered model-step exchange (assistant output + paired tool results) within a turn."""

    text: str = ""
    thinking: tuple[ThinkingPart, ...] = ()
    tool_calls: tuple[ToolCallPart, ...] = ()
    tool_results: tuple[ToolResultPart, ...] = ()


@dataclass(frozen=True)
class CanonicalMessage:
    """Provider-neutral turn message used for both live loops and cross-provider history replay."""

    role: Literal["user", "assistant", "tool"]
    text: str = ""
    thinking: tuple[ThinkingPart, ...] = ()
    tool_calls: tuple[ToolCallPart, ...] = ()
    tool_results: tuple[ToolResultPart, ...] = ()
    dialect: str = ""
    external_taint: bool = False
    sources: tuple[dict[str, str], ...] = ()
    provider_meta: dict[str, Any] = field(default_factory=dict)
    from_history: bool = False


@dataclass(frozen=True)
class Usage:
    input_tokens: int = 0
    output_tokens: int = 0
    cached_tokens: int = 0
    cache_write_tokens: int = 0
    thinking_tokens: int = 0

    def as_dict(self) -> dict[str, int]:
        out = {
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
        }
        if self.cached_tokens:
            out["cached_tokens"] = self.cached_tokens
        if self.cache_write_tokens:
            out["cache_write_tokens"] = self.cache_write_tokens
        if self.thinking_tokens:
            out["thinking_tokens"] = self.thinking_tokens
        return out


@dataclass(frozen=True)
class TextDelta:
    text: str
    provider_meta: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ThinkingTextDelta:
    """Incremental visible reasoning text chunk streamed to the UI (does not alter replay state)."""

    text: str


@dataclass(frozen=True)
class ThinkingDelta:
    part: ThinkingPart


@dataclass(frozen=True)
class ToolCallComplete:
    call: ToolCallPart


@dataclass(frozen=True)
class StepComplete:
    stop_reason: str  # "end_turn" | "tool_use" | "max_tokens" | "error"
    usage: Usage = field(default_factory=Usage)
    sources: tuple[dict[str, str], ...] = ()


StreamEvent = TextDelta | ThinkingTextDelta | ThinkingDelta | ToolCallComplete | StepComplete


@dataclass(frozen=True)
class TransportConfig:
    """Resolved per-turn provider transport settings (credentials never logged)."""

    dialect: str  # "openai-responses" | "openai-compat" | "anthropic" | "gemini" | "bedrock"
    provider_label: str  # "openai" | "chatgpt-plan" | "groq" | "gemini" | "bedrock" | "anthropic" | "deepseek" | "custom"
    model: str
    api_key: str = ""
    base_url: str = ""
    region: str = ""
    max_tokens: int = 4096
    plan_usage: bool = False
    use_bearer_auth: bool = False
    is_groq: bool = False
    secrets: tuple[str, ...] = ()
