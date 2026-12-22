# tool-approval.v2

Owner-scoped HITL approval messages extending frozen [`tool-approval.v1`](../tool-approval.v1) with:

- **`transform` decisions:** Reviewer edits non-sensitive MCP arguments (`arguments` or `argument_patch`, strict JSON object <= 64 KiB) before execution. Credential-like keys are marked `redacted: true, editable: false` and cannot be leaked or overwritten by client edits.
- **`resume` decisions:** Resumes a durable Strands interrupt checkpoint (`interrupt_id`, `resumable: true`) after a worker restart without implicitly approving tool execution.
- **Outcomes:** Adds `transformed` and `resumed` alongside `approved`, `denied`, `expired`, and `cancelled`.

**Status: UNSEALED** (in development while Phase 2B UI completes integration). `tool-approval.v1` remains frozen in `contracts.seal.json` and continues to serve unchanged `approve`/`deny` clients.

Validate goldens with `node core/agent/contracts/tool-approval.v2/validate.mjs` from the repo root.
