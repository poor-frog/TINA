"""Zero-overhead observability seam for UnifiedWorkspaceHarness (Langfuse / OTel ready)."""
from __future__ import annotations

from contextlib import contextmanager
from typing import Any, Iterator, Protocol


class SpanSink(Protocol):
    """Pluggable span sink invoked at turn, LLM step, and tool execution boundaries."""

    def span(self, name: str, attributes: dict[str, Any]): ...


class NoopSpanSink:
    """Default zero-allocation no-op sink."""

    @contextmanager
    def span(self, name: str, attributes: dict[str, Any]) -> Iterator[dict[str, Any]]:
        del name
        yield attributes


DEFAULT_SPAN_SINK = NoopSpanSink()
