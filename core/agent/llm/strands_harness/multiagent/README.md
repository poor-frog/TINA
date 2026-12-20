# `llm/strands_harness/multiagent` — Strands Multi-Agent Topologies (Phase 2)

In-process multi-agent orchestration built on the AWS Strands Agents SDK (`strands.multiagent`) running inside TINA's existing ECS Fargate / Docker worker container (zero Bedrock AgentCore dependency).

## Topologies

1. **`delegation.py` (`Agents-as-Tools`)** — Ask Tina multi-source orchestration. Exposes up to 3 read-only specialist tools (`consult_wiki_researcher`, `consult_meeting_analyst`, `consult_web_researcher`) to the primary Orchestrator while keeping write/navigation tools solely on the Orchestrator.
2. **`research_graph.py` (`GraphBuilder` DAG)** — Deterministic 5-node pipeline for `/research` (`planner → [internal_gatherer ∥ public_gatherer] → citation_verifier → note_writer`). Enforces a structural privacy boundary via `_IsolatedPublicGathererNode(MultiAgentBase)` so `public_gatherer` only ever sees anonymized `public_queries` (never workspace content, meeting transcripts, or raw user prompts), and pins `note_writer` to the single whitelisted destination path.
3. **`swarm.py` (`Swarm`)** — Opt-in read-only multi-perspective critique for `/council` (`architect_agent ↔ product_agent ↔ critic_agent`) with strict `max_handoffs=4`, `max_iterations=6`, repetitive-handoff detection, and zero write tools.
4. **`router.py`** — Topology selector (`single` | `delegation` | `research_graph` | `swarm`), optional `TINA_SUBAGENT_MODEL` config helper, and `TINA_MULTIAGENT_MAX_TOKENS` budget resolver.
5. **`decider.py`** — Two-stage Hybrid Topology Decider (`TINA_STRANDS_DECIDER`: `heuristic` default | `hybrid` | `llm` | `off`). Enforces hard security invariants in code, catches trivial `single` and natural-language `swarm` cues at zero latency, and delegates ambiguous prompts to `strands.decisions.LLMDecisionModel` with `Uncertain` fail-safe fallback.

## Security & Isolation

- Every sub-agent, Graph node, and Swarm member shares ONE `SharedTurnGovernance` instance (shared `external_taint`, write quotas, 140 KB cumulative tool output budget, wall-clock deadline + approval timer pause, token cap, and secret redaction).
- Imports only Python stdlib, `strands`, and sibling `llm/` modules — never `control_plane`, `worker`, or `contracts`.
