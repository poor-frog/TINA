# TINA Terminal Playwright E2E Suite

Browser-level smoke tests for the TINA Web UI (`clients/terminal`) using `@playwright/test`.

## What is covered (`smoke.spec.ts`)

1. Unauthenticated Landing & OAuth gate (VI default, EN toggle, no workspace shell leak).
2. Home surface (greeting, assistant cards, Recent/Upcoming tabs, navigation to `/meetings/60`).
3. Meeting Detail (AI Executive Summary, Smart Search rail, Sentiment, Questions AI filter hiding non-matching segments, auto-switched Transcript pane, and Action Items tab).
4. Tasks (default all-workspace aggregation across personal + shared spaces, inline task creation, completion toggle persisted via `PUT /api/workspace/document`).
5. Knowledge (space library, Markdown page viewing, Activity & Settings git history + space description).
6. Global Search (`Ctrl/Cmd+K` jump to meeting) + Ask Tina SSE streaming (`POST /api/chat`).

## How to run

Against an already-running terminal server (fastest, ~5s):

```bash
PLAYWRIGHT_BASE_URL=http://127.0.0.1:23000 npm --prefix clients/terminal run test:e2e
```

Standalone mode (auto-starts `server.mjs` on `127.0.0.1:3100`; uses production `.next` when built or falls back to dev server locally):

```bash
npm --prefix clients/terminal run test:e2e
```

Type-check the E2E suite without touching `next build`:

```bash
npm --prefix clients/terminal run typecheck:e2e
```
