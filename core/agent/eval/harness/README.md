# Strands vs Unified Harness Eval Suite

Head-to-head evaluation and benchmark suite comparing TINA's AWS Strands Agents harness
(`StrandsWorkspaceHarness`, `TINA_RUNNER=strands`) against the legacy Python wire harness
(`UnifiedWorkspaceHarness`, `TINA_RUNNER=unified`).

## What it evaluates

### Offline Deterministic Suite (default — 10 scenarios, zero external API calls)

1. **Core Parity & TINA UX (4 scenarios — both harnesses must pass 100%)**
   - `genui_and_tool_parity` — multi-tool execution (`list_tasks`, `render_table`, `open_ui`), CopilotKit v2 GenUI payload projection (`task_list`, `viz_table`, `ui_action`), and canonical JSONL session persistence.
   - `meeting_localtime_parity` — Meeting Bridge `list_meetings` with `Asia/Ho_Chi_Minh` local-time projection (`_attach_local_times`) and `meeting_list` GenUI payload parity.
   - `markdown_html_sanitizer_parity` — strips hallucinated raw HTML UI (`<br>`, `<button onclick="TINA.open_ui(...)">`) while preserving fenced code blocks and inline backticks intact.
   - `structured_output_repair_parity` — strict JSON `output_schema` enforcement with 1-shot schema repair and fence stripping.
2. **Security & Isolation Invariants (2 scenarios — both harnesses must pass 100%)**
   - `taint_barrier_and_secret_redaction` — external web taint blocks unrequested `create_wiki` fail-closed and scrubs API secrets from deltas, tool results, and persisted JSONL history.
   - `voice_sandbox_zero_tools` — `allowed_tools=()` exposes zero tools to the model and rejects hallucinated tool calls fail-closed.
3. **Performance, Context & Resilience Upgrades (3 scenarios — measures Strands gains)**
   - `parallel_readonly_speedup` — 4 independent read-only tool calls with controlled simulated I/O latency (`--io-latency-ms`, default `60ms`) comparing sequential (`unified`) vs concurrent `TinaHybridToolExecutor` (`strands`) wall-clock speedup.
   - `long_context_compression_recovery` — 6-turn verbose session hitting a tight provider context ceiling: `unified` hits context overflow while `strands` proactively compresses via `SummarizingConversationManager` + `aux_model` and completes cleanly.
   - `throttle_429_retry_resilience` — transient HTTP 429 rate-limit error on attempt #1: `unified` fails immediately while `strands` recovers automatically via `TinaModelRetryStrategy`.
4. **Multi-Agent & OpenTelemetry Observability (1 composite scenario — Strands capability)**
   - `multiagent_and_otel_observability` — verifies Agents-as-Tools parallel delegation + `ui_steps` F5 persistence, `/research` Graph structural privacy boundary + 1-path write whitelist, and standard OpenTelemetry span export via `InMemorySpanExporter` with zero leaked secrets.

### Optional Live Provider Suite (`--live` — 5 scenarios)

Runs both `unified` and `strands` against the currently configured live LLM provider in the
environment over isolated temporary workspaces (never touches real user workspaces):

- `live_parallel_reads`, `live_markdown_no_html`, `live_structured_json`, `live_voice_sandbox`, `live_calc_and_date`.

## Usage

Run the deterministic offline comparison from the repository root:

```sh
PYTHONPATH=core/agent core/agent/.venv/bin/python core/agent/eval/harness/strands_vs_unified.py
```

Write JSON and Markdown scorecards:

```sh
PYTHONPATH=core/agent core/agent/.venv/bin/python core/agent/eval/harness/strands_vs_unified.py \
  --json-out /tmp/strands-vs-unified.json \
  --md-out /tmp/strands-vs-unified.md
```

Run a subset of scenarios or adjust simulated I/O latency:

```sh
PYTHONPATH=core/agent core/agent/.venv/bin/python core/agent/eval/harness/strands_vs_unified.py \
  --cases parallel_readonly_speedup,long_context_compression_recovery \
  --io-latency-ms 80
```

Run against the currently configured live provider (incurs normal provider API usage):

```sh
PYTHONPATH=core/agent core/agent/.venv/bin/python core/agent/eval/harness/strands_vs_unified.py \
  --live --json-out /tmp/strands-vs-unified-live.json --md-out /tmp/strands-vs-unified-live.md
```
