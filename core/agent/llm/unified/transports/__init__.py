"""Transport factory for UnifiedWorkspaceHarness."""
from __future__ import annotations

from typing import Any, Callable, Optional

import httpx

from llm.errors import LLMConfigError
from llm.unified.transports.anthropic import AnthropicTransport
from llm.unified.transports.base import StreamingToolTransport, resolve_transport_config
from llm.unified.transports.bedrock import BedrockConverseTransport
from llm.unified.transports.gemini import GeminiTransport
from llm.unified.transports.openai_compat import OpenAICompatTransport
from llm.unified.transports.openai_responses import OpenAIResponsesTransport


def transport_for_dialect(
    dialect: str,
    *,
    http_transport: Optional[httpx.BaseTransport] = None,
    bedrock_client_factory: Optional[Callable[[float], Any]] = None,
) -> StreamingToolTransport:
    if dialect == "openai-responses":
        return OpenAIResponsesTransport(http_transport=http_transport)
    if dialect == "openai-compat":
        return OpenAICompatTransport(http_transport=http_transport)
    if dialect == "anthropic":
        return AnthropicTransport(http_transport=http_transport)
    if dialect == "gemini":
        return GeminiTransport(http_transport=http_transport)
    if dialect == "bedrock":
        return BedrockConverseTransport(client_factory=bedrock_client_factory)
    raise LLMConfigError(f"Unknown unified transport dialect: {dialect!r}")


__all__ = [
    "AnthropicTransport",
    "BedrockConverseTransport",
    "GeminiTransport",
    "OpenAICompatTransport",
    "OpenAIResponsesTransport",
    "StreamingToolTransport",
    "resolve_transport_config",
    "transport_for_dialect",
]
