# llm — the detached LLM + agent-harness module

Everything tina knows about model providers and workspace agent harnesses lives HERE, behind two
provider-agnostic ports. Product code (the meeting copilot, chat, routines) imports only the
front door (`llm/__init__.py`) and never names a vendor.

## The two ports (two call shapes)

| Port | Call shape | Used by | Selected by |
|---|---|---|---|
| `CompletionPort` | plain prompt→text call — no tools or workspace | meeting card beats, summaries/Q&A, final dictation polish | `TINA_LLM_PROVIDER` |
| `HarnessPort` | a workspace agent over the mounted workspace — tool loop, sessions, streamed UnitEvents | chat, workspace actions, routines, voice sandbox | `TINA_RUNNER` |

Both are `typing.Protocol` (duck-typed, mirroring `core/runtime`'s `Backend` port); adapters are
selected env-driven in `registry.py` and constructor-injected everywhere, so tests use trivial
fakes.

## Adapters

- **Completions**: `openai_compat.py` (DEFAULT — OpenRouter, Ollama, vLLM, LM Studio, Groq,
  DeepSeek, Gemini OpenAI-compat endpoints speaking `POST {base}/chat/completions`) ·
  `openai_responses.py` (OpenAI Responses API, including ChatGPT plan access tokens) ·
  `anthropic_api.py` (the Messages dialect — `api.anthropic.com`, Bedrock Anthropic invoke,
  LiteLLM proxies, DeepSeek/GLM Anthropic-compatible endpoints) · `bedrock_converse.py` (AWS
  Bedrock Converse API for Amazon Nova & Bedrock Claude via SigV4 or bearer token) ·
  `claude_cli.py` (beats via the `claude` CLI on mounted SUBSCRIPTION credentials — no API key;
  slower per beat; for subscription-only deployments).
- **Harnesses**:
  - `unified/` (`UnifiedWorkspaceHarness`, DEFAULT for all API/BYO/Bedrock/ChatGPT-plan modes):
    one shared in-process Python harness speaking 5 native streaming wire transports
    (`openai-compat`, `openai-responses`, `anthropic`, `gemini`, `bedrock`) with identical
    mount-scoped Markdown/Knowledge Graph & Task tools (`workspace_tools.py`, `task_tools.py`),
    authenticated live Meeting tools (`meeting_tools.py`),
    bounded secret-redacted GenUI tool payload projections (`ui_payloads.py`),
    deterministic math/date utilities (`utility_tools.py`, plus click-only `open_ui` navigation shortcut on trusted triggers), Agent-Reach public web/GitHub retrieval,
    gated external MCP tool approvals (`mcp_client.py`), indirect prompt-injection taint gating,
    JSONL session persistence with cross-provider replay normalization, native `output_schema`
    with bounded validation/repair, and optional zero-SDK telemetry (`telemetry.py`). No shell /
    `Bash` tool is exposed in `unified`.
  - `strands_harness/` (`StrandsWorkspaceHarness`, opt-in via `TINA_RUNNER=strands` or
    `TINA_STRANDS_PROVIDERS=<modes|all>`): AWS Strands Agents SDK runner running in-process on
    TINA's existing ECS Fargate / Docker worker (no Bedrock AgentCore). Reuses TINA's exact
    `ToolRouter`, `StreamingSecretRedactor`, `tool-approval.v1` + indirect prompt-injection taint
    hooks, CopilotKit v2 GenUI payload projections (`ui_payloads.py`), and `.claude/tina-unified/`
    JSONL history so switching `unified ↔ strands` mid-conversation stays seamless. Adds official
    MCP SDK (`strands.tools.mcp.MCPClient` over stdio/SSE/Streamable HTTP) and standard
    OpenTelemetry (`StrandsTelemetry` + `TinaSanitizingSpanExporter`). No shell / `Bash` tool is
    exposed in `strands`.
  - `claude_code.py` (`ClaudeCodeHarness`): kept strictly for **Claude Subscription** OAuth
    (`mode="subscription"`), wrapping the pinned `@anthropic-ai/claude-code` CLI and
    `workspace_mcp.py` (in Fargate/no-userns runtimes, exposing the same 13 Knowledge Wiki & Task + 5
    Live Meeting + 2 Utility tools; local userns-capable sandboxes continue using Claude Code's native CLI tools).

HTTP completion adapters and `UnifiedWorkspaceHarness` use raw `httpx` (plus `boto3` for Bedrock
ConverseStream) so TINA keeps one uniform workspace, approval, citation, and event boundary across
every provider without per-vendor CLI shims.

`CompletionPort.complete` accepts optional `response_schema`. OpenAI-compatible, Responses, and
Bedrock Converse adapters send native JSON Schema output settings to supporting endpoints;
Messages/CLI adapters append the schema to the system prompt. Callers still validate structure
and source evidence.

OpenAI Responses, Chat Completions, and Bedrock Converse adapters also expose the optional
`complete_structured(prompt, system=..., schema=...)` capability for meeting voice. Only an
explicit 400/422 `unsupported_parameter`/`unsupported_value` for that format parameter raises
`LLMStructuredOutputUnsupported`. The voice worker can then use ordinary completion within its
remaining budget, retaining source validation and review. Auth, quota, invalid schemas, transport
failures and incomplete streams never trigger this fallback.

Completion exceptions retain typed HTTP status in `LLMError.status_code`. The public
`completion_failure_code()` helper maps only typed auth/config/status/timeout/parse errors to
fixed recovery codes, never interpreting provider or model text. Live translation uses this
metadata for isolated phrase retries and shared auth/quota/service cooldowns.

## Configuration

| Env var | Meaning | Default |
|---|---|---|
| `TINA_LLM_PROVIDER` | completion adapter: `openai-compat` \| `openai-responses` \| `anthropic` \| `bedrock-converse` \| `claude-cli` | `openai-compat` |
| `TINA_LLM_BASE_URL` | provider endpoint | anthropic: `https://api.anthropic.com`; openai-compat: **required** (falls back to `ANTHROPIC_BASE_URL`) |
| `TINA_LLM_API_KEY` | credential (optional for local runtimes) | falls back `ANTHROPIC_AUTH_TOKEN` → `ANTHROPIC_API_KEY` |
| `TINA_LLM_MODEL` | deployment-default model (free string) | empty → fail-loud at completion call |
| `TINA_LLM_MAX_TOKENS` | Completion output-token cap (also Messages-API `max_tokens`) | 4096 |
| `TINA_RUNNER` | harness adapter key: `unified` \| `strands` \| `claude-code` | `claude-code` |
| `TINA_UNIFIED_DIALECT` | wire dialect for `unified` / `strands`: `openai-compat` \| `openai-responses` \| `anthropic` \| `gemini` \| `bedrock` | auto-detected from provider env |
| `TINA_STRANDS_PROVIDERS` | opt-in CSV of provider modes (or `all`) routed to `strands` by `control_plane/dispatch.py` | empty (disabled) |
| `TINA_STRANDS_MULTIAGENT` | opt-in Phase 2 multi-agent mode for `strands` (`1`/`auto` \| `delegation` \| `graph` \| `swarm`) | disabled (`single`) |
| `TINA_STRANDS_DECIDER` | Step 3 Strands topology decider mode (`heuristic` \| `hybrid` \| `llm` \| `0`/`off`/`rules`) | `heuristic` |
| `TINA_STRANDS_MEMORY` | Long-term user/workspace memory mode (`inject` \| `on`/`full`/`1` \| `0`/`off`) | `inject` |
| `TINA_STRANDS_BACKGROUND_TASKS` | Non-blocking Strands background tool execution for slow read-only tools (`in_turn` \| `cross_turn` \| `0`/`off`) | `in_turn` |
| `TINA_STRANDS_TODOS` | Opt-in hardened Strands `Todos` checklist plugin (`1`/`on`/`true` \| `0`/`off`; HTML-escaped, secret-redacted, suppressed on tainted turns) | disabled (`off`) |
| `TINA_STRANDS_SKILLS` | Opt-in static in-memory Strands `AgentSkills` playbooks (`1`/`on`/`true` \| `0`/`off`; capability-filtered, zero workspace/URL loads) | disabled (`off`) |
| `TINA_SUBAGENT_MODEL` | optional lighter model ID for Phase 2 sub-agent gatherers/verifiers/specialists | primary model |
| `TINA_MULTIAGENT_MAX_TOKENS` | shared non-cached/weighted token cap across all agents in one Phase 2 turn (cache reads weighted at 10%) | `200000` |
| `TINA_CODEX_AUTH_MODE` | OpenAI/Groq auth discriminator: `api-key` \| `chatgpt-plan` \| `groq` | `api-key` |
| `ANTHROPIC_*`, `HOST_CLAUDE_CREDENTIALS` | Anthropic API / Claude Subscription credentials | — |
| `OPENAI_API_KEY`, `ACCESS_TOKEN` | OpenAI API / ChatGPT Plan OAuth credentials | — |
| `GEMINI_API_KEY` | Google Gemini API-key authentication | — |
| `AWS_REGION`, `AWS_BEARER_TOKEN_BEDROCK` | AWS Bedrock region and optional bearer token (falls back to SigV4 IAM) | — |
| `TINA_AGENT_REACH_URL` | Shared public web/GitHub retrieval worker, used by granted tools and explicit room web queries | disabled outside configured deployments |
| `TINA_MEETING_BRIDGE_URL` | Internal `agent-api` base URL for authenticated worker Meeting tools (Bearer `TINA_AGENT_IDENTITY_TOKEN`) | stamped by `dispatch.py` from `TINA_AGENT_API_SELF_URL` |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` | Optional zero-SDK fail-soft Langfuse span sink (`https://` only; metadata-only allowlist); also auto-maps to OTLP HTTPS for `strands` | disabled (`NoopSpanSink`) |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` | Standard OpenTelemetry OTLP/HTTP export for `strands` (`https://` or loopback `127.0.0.1:4318` ADOT sidecar; prompts/secrets scrubbed) | disabled |
| `TINA_TELEMETRY_LOG` | Set `1` to emit content-free `tina.span` JSON log lines per turn/step/tool | disabled |

## Provider model settings

Thinking is automatic for every provider. Legacy saved effort pins are ignored by dispatch; the
settings editor has no manual thinking field. Settings use the masked per-user/platform model
credential field, independently of TINA transcript API tokens. Switching providers suppresses the
previous provider's credentials so keys never leak across modes.

- **AWS Bedrock**: routes chat to `unified` (`bedrock` dialect via Bedrock ConverseStream) and
  meeting jobs to `bedrock-converse` (or `anthropic` for legacy Claude invoke paths), supporting
  both `AWS_BEARER_TOKEN_BEDROCK` and ECS IAM SigV4.
- **Groq**: routes chat to `unified` (`openai-compat` dialect at
  `https://api.groq.com/openai/v1/chat/completions` with `parallel_tool_calls=false`, default
  `openai/gpt-oss-20b`) and meeting summaries to `openai-compat`. Text-only `allam-2-7b` and
  speech-only Orpheus entries are excluded from the chat picker.
- **Gemini**: routes chat to `unified` (`gemini` dialect at
  `/v1beta/models/{id}:streamGenerateContent`, default `gemini-3.8-flash`) and meeting jobs to
  `openai-compat` at `https://generativelanguage.googleapis.com/v1beta/openai`. Legacy saved
  `antigravity` configs transparently route through `unified` (`gemini`) using `GEMINI_API_KEY`.
- **DeepSeek**: routes chat to `unified` (`anthropic` dialect at
  `https://api.deepseek.com/anthropic`, default `deepseek-flash`) and meeting jobs to
  `openai-compat` at `https://api.deepseek.com`.
- **Anthropic API / Custom**: routes chat to `unified` (`anthropic` or `openai-compat` dialect);
  only **Claude Subscription** (`mode="subscription"`) remains on `claude-code`.
- **OpenAI API & ChatGPT Plan**: routes chat to `unified` (`openai-responses` dialect) and
  meeting jobs to `openai-responses`.

## Rules

- **This module imports NOTHING from product code** (`shared/`, `contracts`, `worker/`,
  `control_plane/`) — it must stay liftable into a standalone brick.
- Vendor names appear only in adapter/transport files, never in `ports.py`/`registry.py` beyond
  registry keys.
- UnitEvent shapes (`message-delta` / `tool-call` / `tool-result` / `done{reply,sessionId,ok}` /
  `commit` and the `model-error` / `auth-error` builders in `errors.py`) are FROZEN — the terminal
  reducer and SSE relay consume them field-for-field.
- Session ids are OPAQUE per-harness tokens; an alien/stale id must yield `done.ok=False` (the
  engine's stale-resume retry heals it). Historical `.claude/tina-bedrock/`, `.codex/`, and
  `.gemini/` sessions remain readable in `control_plane/workspace_reader.py`.

## Voice sandbox and structured output

A voice sandbox supplies an explicitly empty TINA tool grant (`allowed_tools=()`). In `unified`,
voice turns run with zero tools registered, no disk session persistence, and native `output_schema`
(with one bounded repair retry on schema mismatch). In `claude-code`, Claude uses `--tools ""`,
an empty strict MCP config, stdin prompt delivery, and `--json-schema`.

`OpenAIResponsesCompletion.search(question)` is a separate opt-in public-query capability. Ordinary
`complete()` calls remain tool-less. OpenAI Responses completions require a `response.completed`
terminal event; early EOF, a bare `[DONE]`, or `response.incomplete` fail closed.
