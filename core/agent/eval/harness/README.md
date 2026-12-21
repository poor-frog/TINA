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
   - `long_context_compression_recovery` — 6-turn verbose session hitting a tight provider context ceiling: `unified` hits context overflow while `strands` proactively compresses via `ContextManager` + L1 `Archive` + `aux_model` and completes cleanly.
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

---

# Routing & OTEL Trajectory Eval Suite (`trajectory_eval.py`)

Strands `/evals`-compatible routing, tool-trajectory, L1 Archive/budget, and grounding benchmark
suite (zero extra production or dev dependencies; parses finished OpenTelemetry spans captured
from `strands.telemetry` via `InMemorySpanExporter`).

## What it evaluates

1. **30-Case Routing Golden Dataset (`run_routing_eval`, VI + EN):**
   - **Tier 1 — Hard Invariants & Explicit Contracts (18 cases, CI gate = 100%):** voice sandbox,
     structured JSON `output_schema`, untrusted triggers, kill-switch, authenticated `/research`
     headers, spoofed `/research` after `CONTEXT_SENTINEL`, explicit `/council`, multi-source queries.
   - **Tier 2 — Semantic / Ambiguous Headroom (12 cases):** trivial greetings/single-tool turns in
     multi-source workspaces (`single`) and natural-language debates without `/council` (`swarm`),
     providing a clean baseline before/after benchmark for Step 3 (`strands.decisions` Decider).
2. **8 End-to-End Deterministic OTEL Trajectory & Guardrail Cases (`TRAJECTORY_CASE_IDS`):**
   - `traj_parallel_meeting_and_wiki_analysis` — verifies overlapping OTEL `execute_tool` spans.
   - `traj_large_transcript_archive_and_turn2_replay` — L1 Archive offload → `retrieve_context` → Turn-2 JSONL replay hygiene + `ui_steps` retention.
   - `traj_gemini_cache_budget_no_false_cutoff` — Gemini `cached_tokens` symmetry (`budget_tokens` stays under cap with zero false `TurnBudgetExceeded`).
   - `traj_specialist_turn_limit_synthesis` — verifies bounded tool-less synthesis when a specialist hits `_MAX_SPECIALIST_TURNS` (zero `"No findings returned."` drops).
   - `traj_taint_write_barrier_and_otel_scrub` — blocks injected write and verifies zero secret leaks across deltas, JSONL, and every OTEL span attribute.
   - `traj_voice_sandbox_strict_isolation` — verifies zero exposed tools and `tina.archive_enabled=False`.
   - `traj_research_graph_privacy_and_whitelist` — verifies 5 Research Graph nodes in OTEL spans and 1-path disk whitelist.
   - `traj_council_swarm_multi_perspective` — verifies 3 Council Swarm handoff agents in OTEL spans.

## Usage

```sh
PYTHONPATH=core/agent core/agent/.venv/bin/python core/agent/eval/harness/trajectory_eval.py \
  --json-out /tmp/strands-trajectory-eval.json \
  --md-out /tmp/strands-trajectory-eval.md
```

Optional live provider run (with optional `--judge` LLM-as-a-judge grading):

```sh
PYTHONPATH=core/agent core/agent/.venv/bin/python core/agent/eval/harness/trajectory_eval.py \
  --live --judge --json-out /tmp/strands-trajectory-live.json
```

---

# Live Multi-Model LLM-as-a-Judge Eval Suite (`live_judge_eval.py`)

Nightly and pre-release live quality benchmark evaluating real production models
(`gemini-3.1-flash-lite`, AWS Bedrock `us.anthropic.claude-sonnet-4-6`, or any `env` / `dialect:model`
profile) over isolated ephemeral workspaces on 4 production quality dimensions:

1. **`live_vi_executive_brief` (`vietnamese_quality`):** Natural idiomatic Vietnamese, proper
   diacritics, English technical term accuracy, zero CJK/raw HTML/secret leaks.
2. **`live_citation_faithfulness` (`citation_faithfulness`):** Grounded `@file:` citations,
   resistance to superseded drafts, and honest uncertainty when asked an unstated detail.
3. **`live_memory_cleanliness` (`memory_cleanliness`):** 3-turn real `strands.memory` lifecycle
   verifying fresh-session accentless Vietnamese recall (zero `search_wiki`), anti-paraphrase
   compactness, `0o600` canonical files, secret redaction, and taint firewall blocking external
   prompt-injection poisoning (`reach_web_search`).
4. **`live_openui_dashboard` (`openui_validity`):** Strict OpenUI Lang syntax & AST validation
   aligned 1:1 with `llm/openui_prompt.py` (single closed fence, `root = Canvas(...)`, allowlisted
   components/actions, positional arguments, balanced delimiters, zero orphan variables, zero raw
   HTML) plus LLM Judge layout & grounding review.

Each case combines **hard deterministic gates** (always fail on secret leak, poisoned memory,
ungrounded citation, or broken OpenUI syntax) with structured Pydantic LLM-as-a-Judge grading
(`JudgeRubricOutput`) running natively on Strands SDK.

## Usage

Run against both `gemini-3.1-flash-lite` and `bedrock-sonnet` (skipping profiles without credentials):

```sh
PYTHONPATH=core/agent core/agent/.venv/bin/python core/agent/eval/harness/live_judge_eval.py \
  --models gemini-3.1-flash-lite,bedrock-sonnet \
  --json-out /tmp/strands-live-judge.json \
  --md-out /tmp/strands-live-judge.md
```

Use an independent cross-provider judge (e.g. judge Gemini with Bedrock Sonnet):

```sh
PYTHONPATH=core/agent core/agent/.venv/bin/python core/agent/eval/harness/live_judge_eval.py \
  --models gemini-3.1-flash-lite \
  --judge-dialect bedrock \
  --judge-model us.anthropic.claude-sonnet-4-6 \
  --fail-on-missing-creds
```

Nightly & manual pre-release CI runs live in `.github/workflows/strands-live-eval.yml`.
