# web — TINA Production User UI Shell

End-user production interface mounted at `/` and `/meetings/[meetingId]` alongside the developer
TINA Terminal workbench at `/terminal`.

## Architecture
- **Pre-Login Landing & OAuth Gate (`TinaLanding.tsx` + `HeroMeetingScene.tsx` + `LandingKnowledgeGraphCard.tsx` + `tinaLanding.module.css` mounted by `src/app/AuthGate.tsx`)**:
  Editorial neo-brutalist warm-paper pre-login showcase tailored to TINA (Google/Microsoft OAuth,
  first-run admin claim, dev `@example.test` debug login, interactive multi-layer animated Hero
  meeting scene with clickable teammates & rolling TINA bot, bilingual VI+EN live transcript & Voice
  TTS preview, interactive draggable/pannable cosmic Knowledge Graph paired alongside the `#201`
  meeting automation flow, self-hosted architecture overview, platforms/models matrix, and FAQ),
  strictly isolated via CSS Modules with self-contained artwork in `public/landing/`.
- **Scoped CSS (`tina-web.css`)**: All layout, dark/light theme tokens, and Terminal-to-Web CSS
  variable bridges live under `.tina-web` and `.tina-login-shell` so Tailwind and Dockview styles
  in `/terminal` remain completely isolated.
- **Zero duplicate backend logic**: Reuses `server.mjs` (`/ws`), `/api/*` proxies, `AppGates`
  (auth/invites/setup/onboarding), `useLiveMeetings`, `MeetingCanvasView` (live transcript +
  bilingual translation + audio), `LiveAssistRunningView` + `liveMeetingStateApi`, `MeetingKnowledge`,
  `computeSpeakerStats` (computed from `fetchDurableTranscript`), `streamChatTurn` + `/api/chat/approval`,
  `RoutinesBoard`, `SharedWorkspacesPanel` (`workspaceApi`), and the real Settings panels
  (`CalendarConnectionsPanel`, `ModelsSection`, `VoiceSettings`, `TokensPanel`, `GitHubTokenCard`, `AsrStatusPanel`).
- **Meetings Notebook (`MeetingsView.tsx` + `meetingsFilter.ts` + `useOwnBriefIndex.ts`)**: Date-grouped list (Live Now,
  Upcoming by day with single-fetch `No brief yet` / `Brief ready` indicators, Recorded by day),
  multi-dimensional Filter popover (date range, platform, participants, duration, recording), row
  `•••` action menu (Rename via `POST /api/meetings/{id}/annotate`, Share session, Copy link, Ask TINA,
  Delete, bot actions); global Split-Button `Capture ▾` lives in `TopBar.tsx` (with `Save & draft brief`
  shortcut in Plan/Schedule mode).
- **Meeting Workspace (`MeetingDetailView.tsx` + `MeetingExecutiveSummary.tsx` + `MeetingPrepWorkspace.tsx` + `meetingPrepWorkspace.module.css` + `MeetingSmartSearch.tsx` + `MeetingSidePanel.tsx` + `CitedAnswerBlock.tsx` + `MeetingReviewCards.tsx` + `meetingKnowledgeClient.ts` + `MeetingBottomPlayer.tsx` + `meetingDetail.module.css`)**:
  For upcoming/planned meetings (`phase === "prep"`), mounts the 2-column **Pre-meeting Brief Studio**
  (`MeetingPrepWorkspace.tsx`): editable meeting setup, attendees, workspace binding & invite sharing,
  live-updating Private or Shared per-meeting (`kg/entities/meeting/brief-*.md` via `briefNote.ts`, with legacy `README.md` fallback)
  Brief hero stage with `Open in Knowledge`, `PlannedLiveAssistGoal`/`PlannedLiveAssistAgenda`, and an
  inline persisted **Brief Assistant** SSE chat (`brief-${meetingId}`) wired with `meetingPrep` grounding
  and instant post-commit S3-settled brief refresh. For live and recorded meetings, mounts the
  3-column + bottom-player detail workspace: dedicated breadcrumb top bar (`#My Meetings / <code> •••`,
  inline Rename, Share session, BotControls, Enable live assist), left **Smart Search** rail (real AI
  Filters, Discussion Review / transcript metrics, interactive Speaker Talk Time with WPM & share rings,
  Key Topics from transcript-grounded chapters and Topic Trackers), center **Notes / AI Skills / Action Items / Live Assist** document (AI Executive
  Summary, checklist, auto-hiding `MeetingVoiceDraftsCard` & `MeetingFactReviewsCard` owner/fact review
  cards, Chapters & Outline timeline from real processed notes, one-click grounded AI Skills, and mounted
  TINA power tools), right **Ask Tina / Transcript** panel (streaming meeting-scoped chat with integrated
  `Trích nguồn` / `/cite` source-cited Wiki Q&A, cross-meeting `@Meeting` mentions, audio citation dialog,
  Save-to-Wiki staleness checks & `?answer=` deep links via `CitedAnswerBlock`, and filtered summaries
  bound to visible segment IDs, revisions and content hashes, with the original scope retained for Retry
  and stale selections returned to the transcript for review. Long selections are sampled across the timeline
  and coverage shown on the cited answer, bilingual VI/EN translation,
  chronologically interleaved `TINA Agent` Voice TTS replies from `/api/meetings/{id}/voice-assistant` with
  expandable `VoiceReplySources` citations, search & audio-synced rows), and docked bottom studio audio scrubber.
- **Ask Tina (`AskTinaView.tsx` + `chatComposerUtils.ts`)**: Full-page SSE assistant with real MCP
  Tool Approval cards (`/api/chat/approval`), Copy, Share & Save-to-Knowledge actions, searchable
  `/api/sessions` history, real backend-grounded `@`-mention picker (`#451` supporting meetings,
  pages, non-`.md` files, spaces, tasks, people, `@Today` schedule, Vietnamese diacritic-insensitive
  search & `kind:` prefixes), full keyboard `/` slash command popover (`/research`, `/routine`,
  `/recap`, `/prep`, `/tasks`, `/draft`, `/schedule`, `/save`, `/new`), file & image attachment
  uploads (button, paste, drag-and-drop via `POST /api/workspace/upload`), shimmering thinking state
  (`#453`), connected agent task-step timeline (`#454`), morphing tool approval card (`#455`), and
  morphing voice dictation pill (`#457`). Shared `@` mentions and `/` commands also power the inline
  `KnowledgeCopilotDrawer` and `MeetingSidePanel` composers.
  Full-page Ask Tina and the Routines page open the same confirmation form with schedule
  presets and a custom cron option. The form saves a routine in the first active private workspace.
- **Lucian micro-interaction layer (`lucian/`)**: Ported MIT primitives from Lucian UX/UI Prompt
  bridged onto TINA's dark/light/landing palettes (`lucianTokens.css`), including the global stacked
  toast deck (`#435`), circular-reveal dark/light toggle (`#219`), live-meeting Dynamic Island
  (`#459`), 3D `⌘K` button (`#471`), unfolding command palette (`#046`), sliding pill tabs (`#039`),
  task checklist with completion confetti celebration (`#014`, `#093`), shimmering skeleton lists
  (`#439`), selection quote-share tooltip (`#220`), AI voice orb (`#458`), word-by-word read aloud
  (`#476`), chapter rail (`#195`), audio loop region (`#194`), re-splitting speaker donut (`#097`),
  unsaved-changes bar (`#250`), selection formatting (`#140`), and pre-login Landing scenes
  (`#201` automation flow, `#214` living bento grid, `#228` cursor-lit borders, `#211` glow CTA).
- **Knowledge Hub (`KnowledgeView.tsx` + `knowledgeFriendly.ts` + `constellationGraph.ts` + `KnowledgeDocEditor.tsx` + `KnowledgeCopilotDrawer.tsx` + `KnowledgeGraphCanvas.tsx` + `knowledgeView.module.css`)**:
  Notion-style, non-tech-friendly Knowledge library mounted directly at `/?nav=knowledge` (with URL
  deep-linking `?nav=knowledge&ws=&doc=&tab=` and Back/Forward reading history), uniting Private
  spaces (`My Space`), Team Spaces (owner/contributor direct editing, uploads, AI access switch &
  share invite links), and the read-only `Templates & Guides` (`_global`) library. Opens to a clean
  **Library Overview** dashboard with compact Space Picker dropdown, single unified smart Search,
  topic-based sidebar (`Pages & Notes`, `Meeting Notes`, `Projects`, `People`, `Tasks`, `Uploaded
  Files`), single-bar reading view (with TOC Outline, `Mentioned in` backlinks, Meeting Source
  Provenance, and Uploaded File summary cards), YAML-free clean Page Editor (lossless frontmatter
  patching + Vietnamese-safe slugging + visual `Link page` picker + `[[` autocomplete), inline Ask
  Tina drawer, 60fps HTML5 Canvas **Constellation Knowledge Graph** (force-directed glowing star-map
  default covering entities, regular pages, Markdown/`[[wikilinks]]`, `#tags`, and All Spaces, plus
  a `Display` settings popover and optional **Columns** layout switcher), and **Activity & Settings**
  with collapsible `Advanced · GitHub Sync`. Includes a subtle `Developer view` toggle (OFF by default)
  to expose raw file trees, Markdown/YAML, and Git diffs.
- **Personal / Team Settings (`SettingsView.tsx` + `WebModelsPanel.tsx` + `webModelsPanel.module.css`)**:
  Two-column hub with URL query sync (`?nav=settings&settingsWorkspace=personal|team&settingsSection=<id>`),
  ordered for everyday workflows first (Meetings, AI & Voice, Preferences/Account, then Developer &
  Connections). Includes a 3-card live **Active AI Overview** strip (Chat & Knowledge AI, Meeting &
  Voice AI, Speech to Text), 3-step elevated cards with tactile rounded provider tiles using official
  `/provider-logos/*.svg` marks, stale-model reset on provider switch, inline OAuth/API-key/Bedrock/Custom
  authentication, secret reveal toggle, paired `ModelPicker`/`ChatGPTModelInput` fields, sticky unsaved
  Save & Test bar, Dark/Light appearance switching (`useTheme`), Team workspace/member/invite management,
  and admin-only Deployment sections. Set `NEXT_PUBLIC_HIDE_MODEL_SETTINGS=1` (build-time and/or runtime
  container env surfaced by `/api/auth/me`) to hide both **AI Models & Transcription** (Personal) and
  **Global Defaults** (Team) on `/` while keeping model controls available in `/terminal`. The Web
  **Voice Assistant** section mounts `<VoiceSettings voiceOnly />` so everyday users get a clean tactile
  voice-preset picker + preview without operator tabs (full Voice/Behavior/Meeting controls remain in `/terminal`).
- **Dev/Admin bridge**: Shows an "Open TINA Terminal" shortcut and permits `/terminal` routes only
  when `/api/admin/me` (`requireAdmin()`) confirms administrator access (or `NEXT_PUBLIC_SHOW_TERMINAL_SWITCH=1`
  / local dev override), independently of `WorkspacePilotUserIds` so non-admin users get full Web Chat,
  Knowledge, Tasks, and Routines without exposing `/terminal`.
