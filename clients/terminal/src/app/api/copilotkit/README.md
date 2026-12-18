# `/api/copilotkit`

Self-hosted CopilotKit v2 single-route AG-UI runtime endpoint bridging Next.js requests to TINA's
gateway `/agent/chat` via `TinaAgUiAgent` (`AbstractAgent`).

- Enforces the same `meetingsOnly()` / `canUseWorkspacePilot()` 404 gate as `/api/chat`.
- Resolves per-user `X-API-Key` server-side inside `AsyncLocalStorage`, requires auth for
  `agent/run` / `agent/stop` (unless `TINA_ALLOW_KEYLESS_COPILOT=1`), strictly allowlists
  `info` / `agent/run` / `agent/stop`, and scopes the bounded superseding runner with a
  process-local HMAC-SHA-256 owner id (`identifyUser`).
- Disables telemetry (`disableTelemetry.ts` + `COPILOTKIT_TELEMETRY_DISABLED=true`), `a2ui`,
  `generativeUI`, debug feeds, memory proxy routes, and inbound `authorization` / `cookie` / `x-*`
  forwarding; wraps SSE responses with `X-Accel-Buffering: no` and cancel-to-abort propagation.
