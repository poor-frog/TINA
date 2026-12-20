# `web/openui` — TINA Hybrid Intelligent UI (`@openuidev/react-lang`)

Chat-only progressive streaming Intelligent UI runtime built on the MIT-licensed
`@openuidev/react-lang` parser & `<Renderer />` (React 19 + Zod 4), paired with
TINA's Strands Agents (`TINA_RUNNER=strands`) and Unified harnesses.

## Contents

- `library.tsx` — `tinaOpenUiLibrary` (`Canvas`, `Stack`, `Grid`, `Tabs`, `Accordion`,
  `TextBlock`, `Callout`, `Timeline`, `KpiRow`, `DataTable`, `ChartBlock`, `EntityList`,
  `ActionBar`) and strictly allowlisted actions (`OpenEntity`, `OpenMeeting`, `OpenView`,
  `CopyText`, `AskFollowUp`). Matches `core/agent/llm/openui_prompt.py` 1:1.
- `OpenUiBlockRenderer.tsx` — ErrorBoundary-guarded `<Renderer publishObservability={false} />`
  with progressive streaming shimmer, 2-block / 24 KB caps, safe fallback toggle, and
  `sanitizeToolUiPayload`-backed navigation/action dispatch.
- `ChatMarkdown.tsx` — Opt-in wrapper around `ui-kit/Markdown` used strictly by TINA's
  4 chat surfaces (`AskTinaView`, `MeetingSidePanel`, `BriefAssistantRail`,
  `KnowledgeCopilotDrawer`) so static note/wiki views never execute `openui` blocks.
- `openui.module.css` — Theme-token-only Dark/Light responsive styles (`@container`).
