# `src/web/lucian/`

Ported micro-interaction primitives from the [Lucian UX/UI Prompt](https://lucianlabs.dev/uxui-prompt/) library (MIT License), mapped onto MeetTina's Obsidian Teal (dark) and Porcelain Teal (light) theme tokens.

## Contents

### Theme Bridge
- `lucianTokens.css` — Bridges `--ux-*` tokens and `.ux` base rules (box-sizing, focus-visible, `prefers-reduced-motion` clamp) to TINA's dark/light palette.

### Package 1 — Chat AI, Toasts & Theme
- `webToast.ts` + `LucianToastStack.tsx` + `lucian-435.css` — `#435` Stacked toast notification deck with auto-dismiss progress bar, hover fan-out/pause, swipe-to-dismiss, and optional Undo.
- `LucianThemeToggle.tsx` + `lucian-219.css` — `#219` Circular-reveal dark/light mode switch synced with `src/app/theme.ts`.
- `LucianThinkingText.tsx` + `lucian-453.css` — `#453` Shimmering AI thinking status indicator with rotating star and expandable live progress trace.
- `lucian-454.css` — `#454` Connected vertical agent task-step timeline styling used by `src/web/AgentActivitySteps.tsx`.
- `LucianToolApprovalCard.tsx` + `lucian-455.css` — `#455` Morphing MCP tool-call approval card (pending card → spinning pill → check or denied strikethrough).
- `LucianVoiceInputButton.tsx` + `lucian-457.css` — `#457` Morphing voice dictation pill with live waveform, blinking recording indicator, and elapsed timer.
- `LucianMentionPicker.tsx` + `lucian-451.css` — `#451` `@`-mention floating autocomplete picker with Vietnamese diacritic-insensitive search, `kind:query` filters, sliding selection pill, keyboard navigation, and backend context compilation for Meetings, Knowledge pages/files, Spaces, Tasks, People, and Schedule.
- `LucianSlashPicker.tsx` — `/` slash command floating picker & prompt compiler (`/research`, `/routine`, `/recap`, `/prep`, `/tasks`, `/draft`, `/schedule`, `/save`, `/new`) shared across `AskTinaView`, `KnowledgeCopilotDrawer`, and `MeetingSidePanel`.
- `useChatComposerPickers.ts` — Unified `@` & `/` composer controller hook (keyboard nav, Vietnamese IME composition guard, blur dismissal, atomic Backspace, chip ↔ textarea sync, non-destructive slash insertion).

### Package 2 — Meeting Workspace, Live Bot & Knowledge Hub
- `LucianDynamicIsland.tsx` + `lucian-459.css` — `#459` Live Activity Dynamic Island pill on `TopBar` for active bot meetings with live elapsed timer, dancing equalizer, swipe-to-cycle, and spring expand drawer.
- `LucianSelectionTooltip.tsx` + `lucian-220.css` — `#220` Selection quote-share floating tooltip for Meeting Transcript and Meeting Notes (`Ask Tina`, `Highlight`, `Copy quote`).
- `LucianVoiceOrb.tsx` + `lucian-458.css` — `#458` Multi-blob reactive AI voice orb displaying live TINA Voice Agent states (`idle`, `listen`, `think`, `speak`).
- `LucianReadAloud.tsx` + `lucian-476.css` — `#476` Word-by-word read-aloud karaoke highlight with morphing play/pause button and progress ring for Voice Agent replies and active playing transcript rows.
- `LucianChapterRail.tsx` + `lucian-195.css` — `#195` Segmented chapter timeline and clickable chapter rail drawer inside `MeetingBottomPlayer`.
- `LucianAudioLoopRegion.tsx` + `lucian-194.css` — `#194` Waveform loop region editor with draggable start/end handles wired to real `<audio>` looping in `MeetingBottomPlayer`.
- `LucianSpeakerDonut.tsx` + `lucian-097.css` — `#097` Interactive SVG speaker talk-time donut chart that pops slices on hover and smoothly re-splits remaining shares when speakers are excluded/included.
- `LucianUnsavedBar.tsx` + `lucian-250.css` — `#250` Sticky sliding unsaved-changes bar (`Unsaved changes: N`, Discard, Save with spinner & Saved confirmation) used in `KnowledgeDocEditor` and `WebModelsPanel`.
- `LucianSelectionFormatting.tsx` + `lucian-140.css` — `#140` Contextual Markdown selection formatting bar (`B`, `I`, `</>`, `[[ ]]`) with live `aria-pressed` indicators in `KnowledgeDocEditor`.
- `LucianPrepStepper.tsx` + `lucian-444.css` — `#444` Connected horizontal 3-step readiness stepper with animated track fill, spring checkmark pop, and arrow-key navigation in `MeetingPrepWorkspace`.
- `LucianFormControls.tsx` + `lucian-433.css` — `#433` Stretchy toggle switch (Auto-join) and bouncing SVG-check checkboxes (Sync from brief preview) in `MeetingPrepWorkspace`.
- `LucianCopyInvite.tsx` + `lucian-008.css` — `#008` Inline invite-link copy bar with gleam sweep and copy-to-check morph animation in `MeetingPrepWorkspace`.

### Package 3 — App Shell, Navigation, Tasks & Pre-Login Landing
- `LucianCommandKButton.tsx` + `lucian-471.css` — `#471` 3D keycap `⌘K` / `Ctrl+K` trigger button on `TopBar` with sequential sink/spring animation, ripple, and modifier breathing prompt.
- `LucianCommandPalette.tsx` + `lucian-046.css` — `#046` Unfolding command palette in `GlobalSearch` with gliding highlight bar, query match `<mark>`, keyboard navigation, and theme toggle command.
- `LucianSlidingTabs.tsx` + `lucian-039.css` — `#039` Spring-gliding pill tabs with directional panel motion and arrow-key roving focus across `HomeView`, `MeetingsView`, `MeetingSidePanel`, and `TasksView`.
- `LucianTaskChecklist.tsx` + `lucian-014.css` + `lucian-093.css` — `#014` Progress-ring checklist with stroke-drawn check & strikethrough sweep paired with `#093` 8-dot burst, gradient progress bar, and canvas confetti completion celebration in `TasksView`.
- `LucianSkeletonCard.tsx` + `lucian-439.css` — `#439` Shimmering skeleton card lists (`row` and `chat` variants) for initial loading states across `HomeView`, `MeetingsView`, `TasksView`, and `AskTinaView`.
- `LucianAutomationFlow.tsx` + `lucian-201.css` — `#201` Interactive bilingual 4-node TINA meeting pipeline flow on `TinaLanding` with animated SVG connector dots and step timers.
- `LucianBentoGrid.tsx` + `lucian-214.css` — `#214` 5-tile living bento feature grid on `TinaLanding` with hover/focus mini-scenes (live typing, search bars, talk-time bars, security shield pulse, platform marquee).
- `LucianCursorGlowGrid.tsx` + `lucian-228.css` — `#228` Cursor-lit cross-gap spotlight card borders for the enterprise use cases grid on `TinaLanding` (`LucianCursorGlowGrid`) and the 3 theme-aware Personal Assistant cards on `HomeView` (`LucianSpotlightGrid` / `LucianSpotlightCard`).
- `LucianGlowCta.tsx` + `lucian-211.css` — `#211` Rotating conic-beam & glow-border sign-up CTA section at the bottom of `TinaLanding`.

### Package 4 — Ask Tina Chat Sessions Sidebar
- `LucianExpandingSearchBar.tsx` + `lucian-027.css` — `#027` Compact top bar pairing New conversation with a spring-expanding search field and match `<mark>` highlights in `AskTinaView`.
- `LucianSessionHighlight.tsx` + `lucian-417.css` — `#417` Spring-gliding active row highlight bar tracking the selected chat session across time-bucket groups in `AskTinaView`.
- `LucianUndoDeletePill.tsx` + `lucian-470.css` — `#470` Smooth row collapse + floating Undo pill with 5-second SVG countdown ring and hover/focus pause before committing conversation deletion.
- `LucianHoldToDelete.tsx` + `lucian-003.css` — `#003` Hold-to-confirm rising danger fill with tactile micro-shake for clearing all Ask Tina conversations without accidental clicks.
- `LucianSessionContextMenu.tsx` + `lucian-038.css` — `#038` Cursor/trigger-originating context menu (`⋯`, right-click, long-press, `Shift+F10`) with sliding Share submenu (`Copy link`, `Copy title`) and Delete action.

### Package 5 — Home Polish (Gói A)
- `LucianPromptRotator.tsx` + `lucian-233.css` — `#233` Rotating typing/erasing example placeholder, rotating conic-gradient composer border, and clickable typewriter suggestion chips for the `HomeView` Ask Tina bar.
- `LucianRollingStat.tsx` + `lucian-426.css` — `#426` Odometer rolling-digit stat counters on the 3 `HomeView` Personal Assistant cards (rolls on enter-view, live count updates, and card hover).
- `LucianEmptyState.tsx` + `lucian-440.css` — `#440` Floating animated folder empty state with sparkle burst and contextual primary/secondary CTAs for empty `Recent`, `Upcoming`, and `Live` tabs in `HomeView`.
- `LucianGlidingTooltip.tsx` + `lucian-437.css` — `#437` Gliding zero-second-delay tooltip group with shortcut keycaps and `Esc` dismissal across `HomeView` header actions (`Knowledge`, `New meeting`, `Preferences`) and composer action buttons (`@`, `/`, `Mic`, `Send`).

### Package 6 — Knowledge Hub (Gói A + Gói B + Gói C2)
- `LucianScrollToc.tsx` + `lucian-275.css` — `#275` Scroll-following "On this page" table of contents in `KnowledgeView`'s right context rail with a live spanning vertical track marker covering visible heading sections.
- `LucianBreadcrumb.tsx` + `lucian-415.css` — `#415` Inline location breadcrumb in `KnowledgeView`'s top bar that folds deep paths (≥ 4 segments, e.g. Developer view folder trails) behind `…` and springs open sideways on click.
- `LucianSpaceSwitcher.tsx` + `lucian-037.css` — `#037` Spring-opening Space Switcher menu in `KnowledgeView`'s left rail with staggered item reveal, gliding highlight bar, badge bounce on space switch, and keyboard navigation.
- `LucianMorphingNewMenu.tsx` + `lucian-475.css` — `#475` Continuous shape-morphing `New page` pill button in `KnowledgeView` (Overview hero + left rail) expanding into quick-create actions (`Wiki note`, `Project`, `Person`, `Task`, `Upload file`) with `+ → ×` rotation, gliding highlight, and done check swap.
- `LucianUploadDropOverlay.tsx` + `lucian-032.css` — `#032` Marching-ants SVG dashed drop zone overlay with lifted gradient upload orb when dragging files into an editable space in `KnowledgeView`.
- `LucianUploadProgressPanel.tsx` + `lucian-075.css` — `#075` Collapsible floating upload progress panel with overall SVG progress ring, per-file extension badges & progress bars, stroke-drawn checkmarks on completion, and per-file Retry on upload failure.
- `LucianFindReplaceBar.tsx` + `lucian-128.css` — `#128` Inline Find & Replace bar (`⌘F` / `Ctrl+F` or toolbar button) in `KnowledgeDocEditor` with `<mark>` match excerpt preview, case-sensitivity toggle, `↑`/`↓` match jump, single Replace, and Replace all.
- `LucianTypeNameConfirm.tsx` + `lucian-269.css` — `#269` Type-the-name danger confirmation in `KnowledgeView`'s Space deletion dialog: progressively highlights matching prefix characters in danger red, shakes on mismatch, and unlocks permanent deletion on full match.
- `LucianActivityChangelog.tsx` + `lucian-271.css` — `#271` Filterable vertical activity timeline (`All / You / Tina AI / Team`) with sliding radio pill, pulsing Latest beacon dot, animated row folding, and expandable file/diff details in `KnowledgeView`'s Recent Activity card.
- Reused in `KnowledgeView`, `KnowledgeDocEditor` & `KnowledgeGraphCanvas`: `#220` (`LucianSelectionTooltip` on reader prose → Ask Tina / Copy quote), `#439` (`LucianSkeletonList` for library, page & Recent Activity loading), `#440` (`LucianEmptyState` for empty editable spaces & empty Recent Activity timeline), `#437` (`LucianGlidingTooltipGroup` on reading history & page actions), `#039` (`LucianSlidingTabs` for editor modes & context rail `Outline / Sources`), `#008` (`LucianCopyInvite` for Share invite link), and `#433` (`LucianSwitch` for Developer view & Tina access toggle + `LucianCheckbox` for Connections Map display settings & GitHub Sync `Private repository`).

### Package 7 — Settings Hub (Gói A + Gói B + Calendar Redesign)
- `LucianDayNightSwitch.tsx` + `lucian-447.css` — `#447` Illustrated Day–Night dark mode toggle switch (rolling sun-to-cratered-moon thumb, shifting sky/starry navy canvas, sinking clouds, twinkling stars) mounted in `SettingsView`'s Appearance card header and synced two-way with the Obsidian Dark / Paper Light cards.
- `LucianTagInput.tsx` + `lucian-029.css` — `#029` Colored tag input with deterministic hash-colored pop-in chips, Enter/comma commit, double-Backspace arm-then-remove, and error/limit shake feedback wired into `WordListCard` (`/api/translation-glossary/terms` & `PUT /api/translation-glossary`).
- `LucianAudioPreviewPlayer.tsx` + `lucian-007.css` — `#007` Morphing Play–Pause audio preview player (two-polygon triangle-to-pause morph, radial progress ring, pulse aura, and interactive seekable waveform) bound to the real `<audio>` preview in `VoiceSettings`.
- `LucianSelectListbox.tsx` + `lucian-031.css` — `#031` Custom select listbox with spring-unfolding panel, gliding highlight bar, checkmark pop, arrow-key navigation, and typeahead jump for API token expiration in `TokensPanel`.
- `LucianInviteCard.tsx` + `lucian-473.css` — `#473` Team invite card turning typed emails into initial-avatar chips, choosing Contributor/Owner role & open/restricted mode, and arcing sent avatars into the live workspace member stack in `SharedWorkspacesPanel`.
- `LucianStatusBars.tsx` + `lucian-238.css` — `#238` Live status header with pulsing health dot, animated telemetry bars (recent ASR request outcomes & queue capacity slots), hover/focus tooltips, and expandable incident details in `AsrStatusPanel`.
- `LucianGoogleButton.tsx` + `lucian-401.css` — `#401` Official-styled Google OAuth button adapting to Dark/Light stages and morphing the four-color G mark into a spinning four-color ring in `CalendarConnectionsPanel`.
- `LucianLoadingButton.tsx` + `lucian-438.css` — `#438` Loading-to-done action button with spinner and self-drawing mint check + ring pulse for `Sync now` and `Add to TINA` in `CalendarConnectionsPanel`.
- `LucianSyncStatus.tsx` + `lucian-355.css` — `#355` Cloud sync status pill with spinning sync arrow, stroke-drawn mint check, or error slash in `CalendarConnectionsPanel`.
- `lucian-023.css` — `#023` Expanding notification/policy disclosure + icon grayscale dimming when a calendar connection is paused in `CalendarConnectionsPanel`.
- `LucianInlineAlert.tsx` + `lucian-072.css` — `#072` Collapsing inline alerts with status rail, icon badge, dismiss button, and two-step Disconnect consequence confirmation in `CalendarConnectionsPanel`.
- Reused across Settings Hub: `#039` (`LucianSlidingTabs` Personal / Team workspace switcher), `#417` (`LucianSessionHighlight` Settings left rail gliding highlight + arrow keys), `#027` (`highlightSearchMatch` search match `<mark>` + clear `×`), `#433` (`LucianSwitch` `size="default"` in `EmailNotificationsCard`, `LucianSwitch` per-calendar `Enabled` / `Auto-join` in `CalendarConnectionsPanel`, + `LucianCheckbox` inline scopes in `TokensPanel`), `#008` (`LucianCopyInvite` one-time minted API token copy bar + generated workspace invite link copy bar), `#003` (`LucianHoldToDelete` hold-to-revoke API tokens & hold-to-clear GitHub PAT), `#439` (`LucianSkeletonList` for loading calendars), and `#440` (`LucianEmptyState` for empty calendars).

### Package 8 — Capture Meeting Modal (Gói 2)
- `LucianCaptureModal.tsx` + `lucian-295.css` — `#295` Adaptive Capture Meeting modal in `TopBar` with a 5-platform live-detection strip (`Google Meet`, `Zoom`, `Teams`, `Jitsi`, `Discord`), 2-slot sliding pill mode switcher (`Join live now` | `Plan / Schedule`) with arrow-key roving focus, and lazy-mounted `grid-template-rows` fold/unfold regions for schedule fields.
- `LucianLinkInput.tsx` + `lucian-434.css` — `#434` Live-validated meeting link input with focus glow, live platform icon badge, one-click clipboard Paste & clear controls, horizontal error shake + sliding red hint on unrecognized links, and self-drawing mint check + parsed code pill on valid links.
- `LucianPaperPlaneButton.tsx` + `lucian-005.css` — `#005` Paper-plane `Send TINA bot` CTA pill paired with a modal-wide SVG flight sky overlay (`offset-path` cubic Bézier loop, dotted masked trail, progress ring → mint check on dispatch, glide-back reset on error).
- Reused inside `LucianCaptureModal`: `#438` (`LucianLoadingButton` for `Save meeting plan`), `#433` (`LucianSwitch` for `Let TINA join automatically`), `#072` (`LucianInlineAlert` for API/validation errors), and `#431` (`DateTimePicker` for `Scheduled time`).
