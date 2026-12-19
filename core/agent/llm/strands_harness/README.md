# `llm/strands_harness` — AWS Strands Agents Harness (`TINA_RUNNER=strands`)

In-process Python `HarnessPort` implementation built on the Apache-2.0 **AWS Strands Agents SDK** (`strands-agents`), running directly inside TINA's isolated AWS ECS Fargate / Docker worker container with **zero Bedrock AgentCore dependency**.

## Contents

- `governance.py` (`SharedTurnGovernance`) — thread-safe per-turn governance state shared across Phase 1 single-agent turns and Phase 2 multi-agent topologies (`external_taint`, write quotas, 140 KB cumulative tool output budget, wall-clock deadline + approval timer pause, citations, ops, mutations, and GenUI projection tracking).
- `models.py` (`build_strands_model`, `TransportBridgeModel`) — native Strands model provider factory (`BedrockModel`, `AnthropicModel`, `GeminiModel`, `OpenAIModel`) plus `TransportBridgeModel` wrapping TINA's `StreamingToolTransport` for `chatgpt-plan` OAuth and offline wire-level conformance tests.
- `tools.py` (`TinaBuiltinAgentTool`) — adapts TINA's 24+ built-in tools from `ToolRouter` (Knowledge Wiki, Task, Live Meeting, Utility, `open_ui`, `tina-reach`) into Strands `AgentTool` instances without duplicating business logic.
- `mcp_bridge.py` (`StrandsMcpBridge`) — official MCP SDK transport layer built on `strands.tools.mcp.MCPClient` (`stdio`, `SSE`, and `Streamable HTTP`) with fail-closed server/tool allowlisting (`tool_filters`), SSRF metadata protection, and minimal scrubbed stdio env.
- `hooks.py` (`TinaGovernanceHookProvider`) — Strands `HookProvider` enforcing `BeforeModelCallEvent` step/deadline/token budgets, `BeforeToolCallEvent` voice-sandbox/taint/approval/quota gates, and `AfterToolCallEvent` secret redaction, cumulative output budgeting, and CopilotKit v2 GenUI payload projection.
- `telemetry.py` (`configure_strands_telemetry`, `TinaSanitizingSpanExporter`) — standard OpenTelemetry setup via `StrandsTelemetry` with automatic Langfuse OTLP / ADOT Fargate routing and defense-in-depth span scrubbing (zero raw prompts, tool outputs, or credentials exported).
- `harness.py` (`StrandsWorkspaceHarness`) — implements `HarnessPort` (`prepare`, `transcript_bytes`, `preflight`, `run_turn`), bridging Strands `stream_async` to TINA's frozen `UnitEvent` sync iterator and sharing `.claude/tina-unified/` JSONL session persistence with `UnifiedWorkspaceHarness`.
- `multiagent/` — Phase 2 in-process Strands Multi-Agent topologies (`delegation.py` Agents-as-Tools, `research_graph.py` 5-node `/research` Graph with structural privacy boundary, `swarm.py` read-only `/council` Swarm, and `router.py` topology/model/budget selection), all sharing one `SharedTurnGovernance`.

## Isolation

Imports only Python stdlib, base `core/agent` dependencies (`strands-agents`, `mcp`, `opentelemetry-*`, `httpx`, `boto3`, `jsonschema`, `PyYAML`), and sibling `llm/` modules. Never imports `control_plane`, `worker`, `contracts`, or other domains.
