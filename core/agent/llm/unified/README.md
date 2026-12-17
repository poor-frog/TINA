# llm/unified — Provider-Agnostic Python Agent Harness (`TINA_RUNNER=unified`)

Single pure-Python `HarnessPort` implementation shared across OpenAI API, ChatGPT Plan, Groq,
Google Gemini, AWS Bedrock (Nova Lite & Claude Sonnet), Anthropic API, DeepSeek, and Custom
OpenAI/Anthropic endpoints.

## Responsibilities

- **`harness.py` (`UnifiedWorkspaceHarness`)** — implements `HarnessPort` (`prepare`, `transcript_bytes`,
  `preflight`, `run_turn`), streaming frozen `UnitEvent`s (`message-delta`, `tool-call`, `tool-result`,
  `done`), enforcing wall-clock turn timeout, structured `output_schema` + 1-shot validation repair,
  and zero-tool `voice_sandbox` isolation.
- **`tools.py` (`ToolRouter`)** — executes the 13 Knowledge Wiki & Task tools
  (`llm/workspace_tools.py`, `llm/task_tools.py`),
  5 authenticated Live Meeting tools (`llm/meeting_tools.py`: `list_meetings`, `get_meeting_summary`,
  `search_transcript`, `get_transcript_window`, `sync_meeting_tasks`),
  2 pure deterministic utility tools (`llm/utility_tools.py`: `calculate`, `current_datetime`), and
  4 public retrieval tools (`llm/agent_reach.py`) in-process, enforces fail-closed `taint_guard`
  across read-only and writable turns, write quotas, output character budgets, and secret redaction.
- **`mcp_client.py` (`McpClientPool`)** — minimal stdio + HTTP JSON-RPC 2.0 MCP client for external
  and gated MCP servers, enforcing `approval_handler` (`tool-approval.v1`) universally on every provider.
- **`history.py` (`UnifiedHistoryStore`)** — canonical JSONL transcript store at
  `<chat_root>/.claude/tina-unified/unified-<32hex>.jsonl`, preserving cross-provider continuity,
  `external_taint`, tool ops, and citations.
- **`prompt.py`** — consistent prompt builder loading `<work>/CLAUDE.md`, `<work>/skills/`,
  grounding split (`<!--tina:user-input-below-->`), and bilingual EN/VI rules.
- **`telemetry.py`** — zero-overhead `SpanSink` hook for drop-in OpenTelemetry / Langfuse tracing.
- **`transports/`** — 5 thin streaming wire adapters (`openai-responses`, `openai-compat`, `anthropic`,
  `gemini`, `bedrock`) over `httpx` and `boto3`.

## Isolation

Imports only Python stdlib, base `core/agent` dependencies (`httpx`, `boto3`, `jsonschema`, `PyYAML`),
and sibling `llm/` modules. Never imports `control_plane`, `worker`, `contracts`, or other domains.
