# `llm/strands_harness/multiagent` — Strands Multi-Agent Topologies (Phase 2)

In-process multi-agent orchestration built on the AWS Strands Agents SDK (`strands.multiagent`) running inside TINA's existing ECS Fargate / Docker worker container (zero Bedrock AgentCore dependency).

## Topologies

1. **`delegation.py` (`Agents-as-Tools`)** — Ask Tina multi-source orchestration. Exposes up to 3 read-only specialist tools (`consult_wiki_researcher`, `consult_meeting_analyst`, `consult_web_researcher`) to the primary Orchestrator while keeping write/navigation tools solely on the Orchestrator.
2. **`research_graph.py` (`GraphBuilder` DAG)** — Deterministic 5-node pipeline for `/research` (`planner → [internal_gatherer ∥ public_gatherer] → citation_verifier → note_writer`). Enforces a structural privacy boundary via `_IsolatedPublicGathererNode(MultiAgentBase)` so `public_gatherer` only ever sees anonymized `public_queries` (never workspace content, meeting transcripts, or raw user prompts), and pins `note_writer` to the single whitelisted destination path.
3. **`swarm.py` (`Swarm`)** — Opt-in read-only multi-perspective critique for `/council` (`architect_agent ↔ product_agent ↔ critic_agent`) with strict `max_handoffs=4`, `max_iterations=6`, repetitive-handoff detection, and zero write tools.
4. **`router.py`** — Topology selector (`single` | `delegation` | `research_graph` | `swarm`), optional `TINA_SUBAGENT_MODEL` config helper, and `TINA_MULTIAGENT_MAX_TOKENS` budget resolver.
5. **`decider.py`** — Two-stage Hybrid Topology Decider (`TINA_STRANDS_DECIDER`: `heuristic` default | `hybrid` | `llm` | `off`). Enforces hard security invariants in code, catches trivial `single` and natural-language `swarm` cues at zero latency, and delegates ambiguous prompts to `strands.decisions.LLMDecisionModel` with `Uncertain` fail-safe fallback.
6. **`post_meeting_graph.py` (`GraphBuilder` DAG + Structured Output + `strands.memory`)** — Deterministic 3-node post-meeting synthesis pipeline (`meeting_extractor` → `wiki_cross_checker` → `memory_ingestor`) triggered on `session_end` in `meeting_doc_turn` when `TINA_RUNNER=strands`. Extracts Pydantic `MeetingDistillation` (decisions, action items, team conventions, project updates), cross-checks against read-only workspace wiki/tasks (`WikiCrossCheckReport`, zero write/web tools, validated real workspace paths), and when `TINA_STRANDS_MEMORY=full` on a writable `system`/`private` root ingests deduplicated, secret-redacted, prompt-injection-filtered durable facts (excluding `user-preferences`) into `TinaFileMemoryStore` (`0o600`, cross-process locked) so subsequent chat sessions recall meeting outcomes immediately. Live meeting beats (`meeting_card_turn` / `live_assist.py`) stay direct low-latency `CompletionPort`.

## Security & Isolation

- Every sub-agent, Graph node, and Swarm member shares ONE `SharedTurnGovernance` instance (shared `external_taint`, write quotas, 140 KB cumulative tool output budget, wall-clock deadline + approval timer pause, token cap, and secret redaction).
- Imports only Python stdlib, `strands`, and sibling `llm/` modules — never `control_plane`, `worker`, or `contracts`.
