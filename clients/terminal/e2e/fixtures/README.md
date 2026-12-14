# Playwright E2E Fixtures

Deterministic Playwright browser fixtures for `clients/terminal/e2e/`.

- `mockApi.ts`: Intercepts client-side `**/api/**` requests and `/ws` gateway sockets so E2E tests run completely offline without touching live Postgres, S3, Redis, or LLM providers. Captures `pageErrors`, `consoleErrors`, `failedRequests`, and `unhandledRequests` so broken endpoints or silent client errors fail fast.
