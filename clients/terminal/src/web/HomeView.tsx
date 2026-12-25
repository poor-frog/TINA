"use client";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { WebAvatar } from "./Avatar";
import { WebIcon } from "./Icons";
import { MeetingPlatformIcon, resolvePlatformVisual } from "./MeetingPlatformIcon";
import { buildMentionCatalog } from "./chatComposerUtils";
import { LucianMentionPopover, LucianMentionTriggerButton, type MentionTarget } from "./lucian/LucianMentionPicker";
import { LucianMentionMirror } from "./lucian/LucianMentionMirror";
import { LucianPromptAction, LucianPromptBox } from "./lucian/LucianPromptBox";
import { compileSlashPrompt, LucianSlashChip, LucianSlashPopover, LucianSlashTriggerButton, type SlashCommandId } from "./lucian/LucianSlashPicker";
import { LucianVoiceInputButton } from "./lucian/LucianVoiceInputButton";
import { LucianSlidingTabs } from "./lucian/LucianSlidingTabs";
import { LucianSkeletonList } from "./lucian/LucianSkeletonCard";
import { LucianSpotlightCard, LucianSpotlightGrid } from "./lucian/LucianCursorGlowGrid";
import { LucianRollingNumber } from "./lucian/LucianRollingStat";
import { LucianEmptyState } from "./lucian/LucianEmptyState";
import { LucianGlidingTooltipGroup, type GlidingTipContent } from "./lucian/LucianGlidingTooltip";
import {
  LucianPromptChips,
  LucianPromptGlowFrame,
  LucianRotatingPlaceholder,
  useLucianChipTyper,
  type PromptSuggestionChip,
} from "./lucian/LucianPromptRotator";
import { useChatComposerPickers } from "./lucian/useChatComposerPickers";
import type { WebNavView } from "./Sidebar";
import { meetingPhase, type MeetingMock } from "../surfaces/meetingModel";
import {
  listSharedMemberships,
  listWorkspaceTree,
  readActiveSet,
  readAttachedWorkspaces,
  readWorkspaceFile,
} from "../surfaces/workspaceApi";
import { startStreamingDictation, type StreamingDictation } from "../ui-kit/micDictation";
import { buildWorkspaceCatalog, isTaskDone, parseWorkspaceTaskFile, TASK_FILE_RE } from "./tasksViewHelpers";
import { useOwnBriefIndex } from "./useOwnBriefIndex";
import { TetGreetingBadge, TetHeroDecor } from "./tet/TetDecorations";
import "./home-composer.css";

const HOME_SLASH_COMMANDS: readonly SlashCommandId[] = ["recap", "prep", "tasks", "research", "draft", "widget"];
const MAX_TASK_READ_CONCURRENCY = 6;

function truncateLabel(raw: string, max = 34): string {
  const clean = raw.trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function resolveComposerButtonTip(button: HTMLElement): GlidingTipContent | null {
  const aria = button.getAttribute("aria-label") ?? "";
  if (button.classList.contains("u451-at")) {
    if (/slash/i.test(aria)) return { label: "Slash commands", keys: ["/"] };
    return { label: "Attach meeting or doc", keys: ["@"] };
  }
  if (button.classList.contains("u457-b")) {
    const stopping = /stop/i.test(aria);
    return { label: stopping ? "Stop dictation" : "Voice dictation", keys: stopping ? ["Esc"] : undefined };
  }
  if (button.classList.contains("u452-send")) {
    return { label: aria || "Send to Ask Tina", keys: ["↵"] };
  }
  return null;
}
const mentionDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function greetingByHour(): string {
  const hour = new Date().getHours();
  if (hour < 12) return "Good Morning";
  if (hour < 18) return "Good Afternoon";
  return "Good Evening";
}

function formatMeetingDuration(start?: string, end?: string): string | null {
  if (!start || !end) return null;
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 30_000) return null;
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

async function mapWithLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await fn(items[idx]);
      }
    }),
  );
  return results;
}

export function HomeView({
  firstName,
  userName,
  meetings,
  listLoaded = true,
  meetingsOnly,
  onOpenMeeting,
  onAskTina,
  onSubmitPrompt = (prompt) => onAskTina(prompt),
  hideComposer = false,
  resumeChat = false,
  onNavigate,
  onOpenCapture,
  onOpenSchedule,
}: {
  firstName: string;
  userName: string;
  meetings: MeetingMock[];
  listLoaded?: boolean;
  meetingsOnly: boolean;
  onOpenMeeting: (meetingId: string) => void;
  onAskTina: (prompt?: string) => void;
  onSubmitPrompt?: (prompt?: string, mentions?: MentionTarget[]) => void;
  hideComposer?: boolean;
  resumeChat?: boolean;
  onNavigate: (view: Exclude<WebNavView, "meeting">) => void;
  onOpenCapture: () => void;
  onOpenSchedule?: () => void;
}) {
  const [tab, setTab] = useState<"recent" | "upcoming" | "live">(() =>
    meetings.some((m) => meetingPhase(m) === "live") ? "live" : "recent",
  );
  const userPickedTabRef = useRef(false);
  const [tabDir, setTabDir] = useState<"right" | "left">("right");
  const [greeting, setGreeting] = useState<string>("Welcome back");
  const [draft, setDraft] = useState("");
  const [taskSummary, setTaskSummary] = useState<{ open: number; draft: number } | null>(null);
  const [workspaceDocs, setWorkspaceDocs] = useState<string[]>([]);
  const [activeSpaces, setActiveSpaces] = useState<Array<{ slug: string; name?: string | null }>>([]);
  const [mentionedTargets, setMentionedTargets] = useState<MentionTarget[]>([]);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [micPhase, setMicPhase] = useState<"idle" | "starting" | "recording" | "finishing">("idle");
  const [micError, setMicError] = useState<string | null>(null);
  const dictRef = useRef<{ base: string; recorder?: StreamingDictation; finishing?: boolean } | null>(null);
  const taskLoadSerial = useRef(0);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const micErrorId = useId();
  const promptErrorId = useId();
  const micBusy = micPhase !== "idle";
  const mentionCatalog = useMemo(() => {
    const catalog = buildMentionCatalog({ meetings, spaces: activeSpaces, workspaceDocs,
      includeScheduleOption: false, includeTasksShortcut: false });
    const meetingsById = new Map(meetings.map((meeting) => [meeting.id, meeting]));
    const labelCounts = new Map<string, number>();
    for (const target of catalog) {
      if (target.kind === "meeting") labelCounts.set(target.label, (labelCounts.get(target.label) ?? 0) + 1);
    }
    return catalog.map((target) => {
      if (target.kind !== "meeting" || !target.meetingId || (labelCounts.get(target.label) ?? 0) < 2) return target;
      const meeting = meetingsById.get(target.meetingId);
      const start = Date.parse(meeting?.start_time ?? meeting?.scheduled_at ?? "");
      return { ...target, role: Number.isFinite(start) ? mentionDate.format(start) : `Meeting #${target.meetingId}` };
    });
  }, [activeSpaces, meetings, workspaceDocs]);

  const updatePickerDraft = useCallback((value: SetStateAction<string>) => {
    setDraft(value);
    setPromptError(null);
  }, []);
  const pickers = useChatComposerPickers({
    value: draft, setValue: updatePickerDraft, textareaRef: composerRef, mentionCatalog,
    allowedSlashIds: HOME_SLASH_COMMANDS, mentionedTargets, setMentionedTargets,
    onInstantSlash: () => undefined,
    onSubmit: () => composerRef.current?.form?.requestSubmit(),
  });
  const resizeComposer = useCallback(() => {
    const field = composerRef.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, []);

  useLayoutEffect(resizeComposer, [draft, micPhase, hideComposer, resizeComposer]);
  useEffect(() => {
    if (resumeChat) composerRef.current?.focus({ preventScroll: true });
  }, [resumeChat]);
  useEffect(() => {
    window.addEventListener("resize", resizeComposer);
    return () => window.removeEventListener("resize", resizeComposer);
  }, [resizeComposer]);

  useEffect(() => {
    setGreeting(greetingByHour());
  }, []);

  useEffect(() => {
    if (meetingsOnly) return;
    let active = true;
    const loadTasksAndSpaces = async () => {
      const ticket = ++taskLoadSerial.current;
      try {
        const [membersRes, attachedRes, activeRes] = await Promise.allSettled([
          listSharedMemberships(),
          readAttachedWorkspaces(),
          readActiveSet(),
        ]);
        if (!active || ticket !== taskLoadSerial.current) return;
        const memberships = membersRes.status === "fulfilled" && Array.isArray(membersRes.value) ? membersRes.value : [];
        const attached = attachedRes.status === "fulfilled" ? attachedRes.value : null;
        const activeMounts = activeRes.status === "fulfilled" && Array.isArray(activeRes.value?.active)
          ? activeRes.value.active
          : [];
        setActiveSpaces(activeMounts);

        const catalog = buildWorkspaceCatalog({ attached, activeSet: activeMounts, memberships });
        const perWsTrees = await Promise.all(
          catalog.map(async (entry) => {
            try {
              const tree = entry.slug ? await listWorkspaceTree({ slug: entry.slug }) : await listWorkspaceTree();
              return { entry, tree: Array.isArray(tree) ? tree : [] };
            } catch {
              return { entry, tree: [] as string[] };
            }
          }),
        );
        if (!active || ticket !== taskLoadSerial.current) return;

        const personalTree = perWsTrees.find((r) => !r.entry.slug)?.tree ?? [];
        setWorkspaceDocs(personalTree);

        const taskTargets = perWsTrees.flatMap(({ entry, tree }) =>
          tree.filter((p) => TASK_FILE_RE.test(p)).map((path) => ({ entry, path })),
        );

        const statuses = await mapWithLimit(taskTargets, MAX_TASK_READ_CONCURRENCY, async ({ entry, path }) => {
          try {
            const content = entry.slug
              ? await readWorkspaceFile(path, { slug: entry.slug })
              : await readWorkspaceFile(path);
            if (typeof content !== "string") return { open: true, draft: false };
            const parsed = parseWorkspaceTaskFile(path, content);
            const done = isTaskDone(parsed.state);
            return { open: !done, draft: parsed.state === "draft" };
          } catch {
            return { open: true, draft: false };
          }
        });
        if (!active || ticket !== taskLoadSerial.current) return;

        let open = 0;
        let draftCount = 0;
        for (const item of statuses) {
          if (item.open) open += 1;
          if (item.draft) draftCount += 1;
        }
        setTaskSummary({ open, draft: draftCount });
      } catch {
        if (active && ticket === taskLoadSerial.current) {
          setTaskSummary({ open: 0, draft: 0 });
        }
      }
    };
    void loadTasksAndSpaces();
    const onChanged = () => {
      void loadTasksAndSpaces();
    };
    window.addEventListener("tina:tasks-changed", onChanged);
    return () => {
      active = false;
      window.removeEventListener("tina:tasks-changed", onChanged);
    };
  }, [meetingsOnly]);

  useEffect(() => {
    return () => {
      const session = dictRef.current;
      dictRef.current = null;
      session?.recorder?.cancel();
    };
  }, []);

  const liveMeetings = useMemo(() => meetings.filter((m) => meetingPhase(m) === "live"), [meetings]);
  const upcomingMeetings = useMemo(() => meetings.filter((m) => meetingPhase(m) === "prep"), [meetings]);
  const recentMeetings = useMemo(() => meetings.filter((m) => meetingPhase(m) === "post"), [meetings]);

  useEffect(() => {
    if (userPickedTabRef.current) return;
    if (liveMeetings.length > 0 && tab !== "live") {
      setTab("live");
    } else if (liveMeetings.length === 0 && tab === "live" && recentMeetings.length > 0) {
      setTab("recent");
    }
  }, [liveMeetings.length, recentMeetings.length, tab]);

  const briefIndex = useOwnBriefIndex(!meetingsOnly && upcomingMeetings.length > 0);
  const missingBriefCount = useMemo(
    () =>
      !meetingsOnly && briefIndex.loaded
        ? upcomingMeetings.filter((m) => !m.shared && !briefIndex.hasBrief(m)).length
        : 0,
    [briefIndex, meetingsOnly, upcomingMeetings],
  );

  const visibleFeed = tab === "live" ? liveMeetings : tab === "upcoming" ? upcomingMeetings : recentMeetings.slice(0, 6);
  const hiddenRecentCount = tab === "recent" ? Math.max(0, recentMeetings.length - visibleFeed.length) : 0;
  const tabPanelLabel = tab === "live" ? "Live meetings" : tab === "upcoming" ? "Upcoming meetings" : "Recent meetings";

  const latestRecentFullTitle = recentMeetings[0]
    ? (recentMeetings[0].title_custom || recentMeetings[0].title).trim()
    : null;
  const latestRecentTitle = latestRecentFullTitle ? truncateLabel(latestRecentFullTitle) : null;
  const nextUpcomingTitle = upcomingMeetings[0]
    ? truncateLabel(upcomingMeetings[0].title_custom || upcomingMeetings[0].title)
    : null;

  const rotatingExamples = useMemo(
    () => [
      latestRecentTitle
        ? `Summarize key decisions from "${latestRecentTitle}"`
        : "Summarize key decisions from my recent meetings",
      "Which open action items need follow-up this week?",
      nextUpcomingTitle
        ? `Prepare talking points for "${nextUpcomingTitle}"`
        : "Prepare an agenda for my next meeting",
      "/recap what did we agree on yesterday?",
    ],
    [latestRecentTitle, nextUpcomingTitle],
  );

  const promptChips = useMemo<PromptSuggestionChip[]>(
    () => [
      {
        id: "key-decisions",
        label: "Key decisions",
        prompt: "Summarize key decisions and owners from recent meetings",
      },
      {
        id: "open-tasks",
        label: "Open tasks",
        prompt: "List my open action items and drafts across all workspaces",
      },
      {
        id: "follow-up-email",
        label: "Follow-up email",
        prompt: latestRecentFullTitle
          ? `Draft a concise follow-up email for "${latestRecentFullTitle}"`
          : "Draft a concise follow-up email from my latest meeting",
      },
      {
        id: "recap-last",
        label: "Recap last call",
        prompt: latestRecentFullTitle
          ? `/recap ${latestRecentFullTitle}`
          : "/recap my latest meeting",
      },
    ],
    [latestRecentFullTitle],
  );

  const { typePrompt, cancelTyping, flushTyping } = useLucianChipTyper({
    onUpdate: (next) => {
      setDraft(next);
      setPromptError(null);
    },
  });

  const handleSelectPromptChip = useCallback(
    (chip: PromptSuggestionChip) => {
      if (micBusy) return;
      pickers.closePickers();
      setMentionedTargets([]);
      setPromptError(null);
      typePrompt(chip.prompt);
      composerRef.current?.focus({ preventScroll: true });
    },
    [micBusy, pickers, typePrompt],
  );

  const showRotatingPlaceholder = !draft && !micBusy && !pickers.mentionOpen && !pickers.slashOpen && !pickers.activeSlash;

  const cancelMic = useCallback(() => {
    const session = dictRef.current;
    if (!session) return;
    dictRef.current = null;
    session.recorder?.cancel();
    if (!session.finishing) {
      setDraft(session.base);
      setMicError(null);
    }
    setMicPhase("idle");
    composerRef.current?.focus({ preventScroll: true });
  }, []);

  const waitingForMic = micPhase === "starting" || micPhase === "finishing";
  useEffect(() => {
    if (!waitingForMic) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const focus = document.activeElement;
      if (focus !== document.body && !composerRef.current?.closest(".tina-web-composer-wrap")?.contains(focus)) return;
      event.preventDefault();
      cancelMic();
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [cancelMic, waitingForMic]);

  const toggleMic = useCallback(async () => {
    setMicError(null);
    const active = dictRef.current;
    if (active) {
      const recorder = active.recorder;
      if (!recorder || active.finishing) return;
      const stopFocus = document.activeElement;
      active.finishing = true;
      setMicPhase("finishing");
      try {
        const finalText = (await recorder.stop()).trim();
        if (dictRef.current === active && finalText) {
          setDraft([active.base.trimEnd(), finalText].filter(Boolean).join(" "));
        }
      } catch {
        if (dictRef.current === active) setMicError("Couldn’t finish dictation. Try the microphone again.");
      } finally {
        if (dictRef.current === active) {
          dictRef.current = null;
          setMicPhase("idle");
          const field = composerRef.current;
          const focus = document.activeElement;
          if (focus === document.body || (focus === stopFocus && field?.form?.contains(focus))) {
            field?.focus({ preventScroll: true });
          }
        }
      }
      return;
    }

    const session: NonNullable<typeof dictRef.current> = { base: composerRef.current?.value ?? "" };
    dictRef.current = session;
    setMicPhase("starting");
    try {
      const recorder = await startStreamingDictation({
        onUpdate: (confirmed, pending) => {
          if (dictRef.current !== session) return;
          const transcript = [confirmed, pending].filter(Boolean).join(" ").trim();
          if (transcript) setDraft([session.base.trimEnd(), transcript].filter(Boolean).join(" "));
        },
        onError: (msg) => { if (dictRef.current === session) setMicError(msg); },
      });
      if (dictRef.current !== session) {
        recorder.cancel();
        return;
      }
      session.recorder = recorder;
      setMicPhase("recording");
    } catch (err) {
      if (dictRef.current !== session) return;
      dictRef.current = null;
      setMicPhase("idle");
      setMicError(err instanceof Error ? err.message : "Microphone dictation is unavailable.");
    }
  }, []);

  const closePickers = pickers.closePickers;
  const handleMic = useCallback(() => {
    cancelTyping();
    closePickers();
    void toggleMic();
  }, [cancelTyping, closePickers, toggleMic]);

  const getMicLevels = useCallback((barCount: number) => {
    return dictRef.current?.recorder?.getLevels?.(barCount) ?? null;
  }, []);

  return (
    <div className="tina-web-home">
      <TetHeroDecor variant="home" />
      <div className="tina-web-home-scroll">
        <div className="tina-web-home-inner">
          <TetGreetingBadge lang="vi" />
          <div className="tina-web-greeting-row">
            <h1 className="tina-web-greeting">
              {greeting}, {firstName}
            </h1>
            <LucianGlidingTooltipGroup
              className="tina-web-greeting-actions"
              placement="bottom"
              testId="home-header-tooltips"
            >
              {!meetingsOnly && (
                <button
                  type="button"
                  className="tina-web-section-action"
                  data-u437-tip="Browse Knowledge Base"
                  onClick={() => onNavigate("knowledge")}
                >
                  <WebIcon name="bookOpen" size={15} />
                  <span>Knowledge</span>
                </button>
              )}
              <button
                type="button"
                className="tina-web-section-action"
                data-u437-tip="Capture or schedule a call"
                onClick={onOpenCapture}
              >
                <WebIcon name="plus" size={15} />
                <span>New meeting</span>
              </button>
            </LucianGlidingTooltipGroup>
          </div>

          <div className="tina-web-section-head">
            <WebIcon name="sparkleSmall" size={16} />
            <h2>Personal Assistant</h2>
            <button
              type="button"
              className="tina-web-section-action"
              title="Workspace & assistant settings"
              onClick={() => onNavigate("settings")}
            >
              <WebIcon name="settings" size={15} />
              <span>Preferences</span>
            </button>
          </div>

          <LucianSpotlightGrid
            className="tina-web-pa-grid"
            ariaLabel="Personal Assistant shortcuts"
            testId="lucian-home-spotlight-grid"
          >
            <LucianSpotlightCard
              onClick={() => {
                if (liveMeetings[0]) onOpenMeeting(liveMeetings[0].id);
                else if (!meetingsOnly && recentMeetings.length > 0) {
                  onSubmitPrompt(
                    "Give me a concise Daily Brief summarizing key decisions, open action items, and follow-ups from my recent meetings.",
                  );
                } else if (recentMeetings[0]) {
                  onOpenMeeting(recentMeetings[0].id);
                } else {
                  onNavigate("meetings");
                }
              }}
            >
              <span className="tina-web-pa-top">
                <span className="tina-web-pa-icon teal">
                  <WebIcon name="broadcast" size={19} />
                </span>
                <LucianRollingNumber
                  value={liveMeetings.length > 0 ? liveMeetings.length : recentMeetings.length}
                  caption={liveMeetings.length > 0 ? "live" : "recent"}
                  liveAccent={liveMeetings.length > 0}
                  testId="home-stat-brief"
                />
              </span>
              <span className="tina-web-pa-title">Daily Brief</span>
              <span className="tina-web-pa-sub">
                {liveMeetings.length > 0
                  ? "Jump into active call now"
                  : recentMeetings.length > 0
                    ? "Synthesize decisions & follow-ups"
                    : "No recorded meetings yet"}
              </span>
            </LucianSpotlightCard>

            <LucianSpotlightCard
              onClick={() => {
                if (upcomingMeetings[0]) onOpenMeeting(upcomingMeetings[0].id);
                else (onOpenSchedule ?? onOpenCapture)();
              }}
            >
              <span className="tina-web-pa-top">
                <span className="tina-web-pa-icon rose">
                  <WebIcon name="calendarCheck" size={19} />
                </span>
                <LucianRollingNumber
                  value={upcomingMeetings.length}
                  caption="upcoming"
                  testId="home-stat-prep"
                />
              </span>
              <span className="tina-web-pa-title">Meeting Prep</span>
              <span className="tina-web-pa-sub">
                {upcomingMeetings.length > 0
                  ? missingBriefCount > 0
                    ? `${missingBriefCount} needs brief`
                    : "All briefs ready"
                  : "Schedule a meeting"}
              </span>
            </LucianSpotlightCard>

            <LucianSpotlightCard
              onClick={() => onNavigate(meetingsOnly ? "meetings" : "tasks")}
            >
              <span className="tina-web-pa-top">
                <span className="tina-web-pa-icon sage">
                  <WebIcon name="listChecks" size={19} />
                </span>
                {meetingsOnly ? (
                  <LucianRollingNumber
                    value={meetings.length}
                    caption="total"
                    testId="home-stat-tasks"
                  />
                ) : taskSummary !== null ? (
                  <LucianRollingNumber
                    value={taskSummary.open}
                    caption="open"
                    testId="home-stat-tasks"
                  />
                ) : (
                  <span className="tina-web-pa-stat-loading" aria-hidden="true">—</span>
                )}
              </span>
              <span className="tina-web-pa-title">{meetingsOnly ? "Meetings" : "Tasks"}</span>
              <span className="tina-web-pa-sub">
                {meetingsOnly
                  ? meetings.length > 0
                    ? "Browse all recordings"
                    : "No meetings recorded yet"
                  : taskSummary === null
                    ? "Loading action items…"
                    : taskSummary.open === 0
                      ? "No open action items"
                      : taskSummary.draft > 0
                        ? `${taskSummary.draft} ${taskSummary.draft === 1 ? "draft" : "drafts"} awaiting review`
                        : "All open items confirmed"}
              </span>
            </LucianSpotlightCard>
          </LucianSpotlightGrid>

          <div className="tina-web-tabs-row">
            <LucianSlidingTabs
              ariaLabel="Meeting feed filter"
              value={tab}
              onChange={(next) => {
                userPickedTabRef.current = true;
                const order = { recent: 0, upcoming: 1, live: 2 };
                setTabDir(order[next] >= order[tab] ? "right" : "left");
                setTab(next);
              }}
              tabs={[
                { id: "recent", label: "Recent", count: recentMeetings.length },
                { id: "upcoming", label: "Upcoming", count: upcomingMeetings.length },
                { id: "live", label: "Live", count: liveMeetings.length },
              ]}
            />

            <button type="button" className="tina-web-section-action" onClick={() => onNavigate("meetings")}>
              <span>View all</span>
            </button>
          </div>

          <div
            key={tab}
            className={`tina-web-feed u039-panel-anim ${tabDir === "left" ? "dir-left" : ""}`}
            role="tabpanel"
            aria-label={tabPanelLabel}
          >
            {!listLoaded && meetings.length === 0 ? (
              <LucianSkeletonList count={4} variant="row" label="Loading meetings…" />
            ) : (
              <>
                {visibleFeed.map((meeting) => {
                  const phase = meetingPhase(meeting);
                  const hasPlatformLogo = Boolean(resolvePlatformVisual(meeting.platform).logoSrc);
                  const label = meeting.title_custom || meeting.title;
                  const participantName = meeting.participants[0]?.name?.trim();
                  const titleHasPlatform = Boolean(
                    meeting.platform && label.toLowerCase().startsWith(meeting.platform.toLowerCase()),
                  );
                  const duration = formatMeetingDuration(meeting.start_time, meeting.end_time);
                  const actionCount = meeting.action_items?.length || meeting.actions?.length || 0;
                  const metaParts = [
                    !titleHasPlatform ? meeting.platform : "",
                    meeting.when,
                    duration ?? "",
                    actionCount > 0 ? `${actionCount} ${actionCount === 1 ? "task" : "tasks"}` : "",
                    meeting.workspace_id ?? "",
                  ].filter(Boolean);
                  return (
                    <button
                      key={meeting.id}
                      type="button"
                      className="tina-web-feed-row"
                      onClick={() => onOpenMeeting(meeting.id)}
                    >
                      {participantName && !hasPlatformLogo ? (
                        <WebAvatar name={participantName} size={32} />
                      ) : (
                        <MeetingPlatformIcon
                          platform={meeting.platform}
                          phase={phase}
                          size={32}
                          live={phase === "live"}
                        />
                      )}
                      <span className="tina-web-feed-main">
                        <span className="tina-web-feed-title">
                          <span className="tina-web-feed-title-text">{label}</span>
                          {phase === "live" && <span className="tina-web-status-pill live">Live</span>}
                          {phase === "prep" && <span className="tina-web-status-pill scheduled">Upcoming</span>}
                          {phase === "prep" && !meetingsOnly && briefIndex.loaded && !meeting.shared && (
                            <span
                              className={`tina-web-status-pill ${
                                briefIndex.hasBrief(meeting) ? "brief-ready" : "brief-missing"
                              }`}
                            >
                              {briefIndex.hasBrief(meeting) ? "Brief ready" : "No brief yet"}
                            </span>
                          )}
                          {meeting.shared && <span className="tina-web-status-pill completed">Shared</span>}
                        </span>
                        <span className="tina-web-feed-meta">
                          {metaParts.map((part, idx) => (
                            <span key={idx}>{part}</span>
                          ))}
                        </span>
                      </span>
                    </button>
                  );
                })}

                {visibleFeed.length === 0 && (
                  <LucianEmptyState
                    title={
                      tab === "live"
                        ? "No live meetings right now"
                        : tab === "upcoming"
                          ? "No upcoming meetings scheduled"
                          : "No recent meetings yet"
                    }
                    doneTitle={
                      tab === "live"
                        ? "Opening live capture…"
                        : tab === "upcoming"
                          ? "Opening scheduler…"
                          : "Ready to capture…"
                    }
                    description={
                      tab === "live"
                        ? "Send TINA into an active Google Meet, Zoom, or Teams call for live transcription and notes."
                        : tab === "upcoming"
                          ? "Schedule a call for TINA to auto-join, or connect your calendar in Preferences."
                          : "Start your first capture to see transcripts, summaries, and action items here."
                    }
                    actionLabel={
                      tab === "live"
                        ? "Capture live"
                        : tab === "upcoming"
                          ? "Schedule a meeting"
                          : "Start first capture"
                    }
                    onAction={tab === "upcoming" ? (onOpenSchedule ?? onOpenCapture) : onOpenCapture}
                    secondaryLabel={tab === "upcoming" ? "Connect calendar" : undefined}
                    onSecondaryAction={tab === "upcoming" ? () => onNavigate("settings") : undefined}
                  />
                )}

                {hiddenRecentCount > 0 ? (
                  <div className="tina-web-caught-up">
                    <button
                      type="button"
                      className="tina-web-view-more-btn"
                      onClick={() => onNavigate("meetings")}
                    >
                      <span>View all {recentMeetings.length} meetings</span>
                      <WebIcon name="chevronRight" size={14} />
                    </button>
                  </div>
                ) : visibleFeed.length > 0 ? (
                  <div className="tina-web-caught-up">
                    <span>All caught up!</span>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>

      {!meetingsOnly && !hideComposer && (
        <div className="tina-web-composer-wrap">
          {resumeChat && (
            <button type="button" className="tina-web-home-resume-ask" onClick={() => onSubmitPrompt()} disabled={micBusy}>
              <WebIcon name="tinaAsk" size={15} /> Resume chat
            </button>
          )}
          <div className="u233-wrap">
            <LucianPromptChips
              chips={promptChips}
              hidden={Boolean(draft.trim()) || micBusy || pickers.mentionOpen || pickers.slashOpen}
              disabled={micBusy}
              onSelect={handleSelectPromptChip}
            />
            <LucianPromptGlowFrame>
              <LucianPromptBox
                className="tina-web-composer"
                busy={false}
                data-filled={Boolean(draft.trim() || pickers.activeSlash || mentionedTargets.length > 0)}
                aria-label="Ask Tina"
                onSubmit={(event) => {
                  event.preventDefault();
                  const flushed = flushTyping();
                  if (dictRef.current) return;
                  const text = pickers.composeSlashPrompt((flushed ?? draft).trim());
                  if (text === "@" || text === "/") {
                    setPromptError(text === "@" ? "Choose a source or finish typing your question." : "Choose a command or type a question.");
                    return;
                  }
                  if (text.startsWith("/")) {
                    const command = compileSlashPrompt(text, { tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" });
                    if (command.kind === "error" || command.kind === "instant") {
                      setPromptError(command.kind === "error" ? command.message : "Use this command in the Ask Tina panel.");
                      return;
                    }
                  }
                  onSubmitPrompt(text || undefined, mentionedTargets);
                  setDraft("");
                  setMentionedTargets([]);
                  setPromptError(null);
                  pickers.closePickers();
                  pickers.clearActiveSlash();
                }}
              >
                <LucianMentionPopover
                  open={pickers.mentionOpen} listboxId={pickers.mentionListboxId}
                  query={pickers.mentionMatch?.query ?? ""} items={pickers.filteredMentions}
                  activeIndex={pickers.mentionActiveIdx} onHoverIndex={pickers.setMentionActiveIdx}
                  onPick={pickers.pickMention} onFilterKind={pickers.setMentionFilterPrefix}
                />
                <LucianSlashPopover
                  open={pickers.slashOpen} listboxId={pickers.slashListboxId}
                  query={pickers.slashMatch?.query ?? ""} items={pickers.filteredSlashCommands}
                  activeIndex={pickers.slashActiveIdx} onHoverIndex={pickers.setSlashActiveIdx}
                  onPick={pickers.pickSlashCommand}
                />
                <div className="ux u451-inline-row">
                  <div className="u233-field">
                    <LucianMentionMirror
                      value={draft}
                      mentions={mentionedTargets}
                      textareaRef={composerRef}
                      leading={pickers.activeSlash ? <LucianSlashChip command={pickers.activeSlash} onRemove={pickers.clearActiveSlash} /> : null}
                      leadingInert={micBusy}
                    >
                      <textarea
                        ref={composerRef}
                        className="u452-ta"
                        rows={1}
                        value={draft}
                        spellCheck={mentionedTargets.length === 0}
                        role="combobox"
                        aria-autocomplete="list"
                        aria-expanded={pickers.mentionOpen || pickers.slashOpen}
                        aria-controls={pickers.slashOpen ? pickers.slashListboxId : pickers.mentionListboxId}
                        aria-activedescendant={pickers.activeDescendantId}
                        onChange={(event) => {
                          cancelTyping();
                          const { value, selectionStart } = event.target;
                          setDraft(value);
                          setPromptError(null);
                          pickers.syncPickers(value, selectionStart);
                        }}
                        onClick={(event) => {
                          if (!micBusy) pickers.syncPickers(event.currentTarget.value, event.currentTarget.selectionStart);
                        }}
                        onKeyUp={(event) => {
                          if (!micBusy && /^(ArrowLeft|ArrowRight|Home|End)$/.test(event.key)) {
                            pickers.syncPickers(event.currentTarget.value, event.currentTarget.selectionStart);
                          }
                        }}
                        onBlur={pickers.handleBlur}
                        onKeyDown={micBusy ? undefined : pickers.handleKeyDown}
                        placeholder={
                          pickers.activeSlash?.placeholder ??
                          (showRotatingPlaceholder ? "" : "Ask about your meetings…")
                        }
                        aria-label="Ask Tina"
                        aria-describedby={[micError && micErrorId, promptError && promptErrorId].filter(Boolean).join(" ") || undefined}
                        aria-invalid={Boolean(promptError) || undefined}
                        readOnly={micBusy}
                      />
                    </LucianMentionMirror>
                    <LucianRotatingPlaceholder examples={rotatingExamples} active={showRotatingPlaceholder} />
                  </div>
                </div>
                <LucianGlidingTooltipGroup
                  className="tina-web-composer-actions"
                  placement="top"
                  resolveTip={resolveComposerButtonTip}
                  testId="home-composer-tooltips"
                >
                  <LucianMentionTriggerButton onClick={pickers.triggerMention} disabled={micBusy} expanded={pickers.mentionOpen} />
                  <LucianSlashTriggerButton onClick={pickers.triggerSlash} disabled={micBusy} expanded={pickers.slashOpen} />
                  <LucianVoiceInputButton
                    recording={micPhase === "recording"}
                    disabled={waitingForMic}
                    getLevels={getMicLevels}
                    onToggle={handleMic}
                    onCancel={cancelMic}
                  />
                  <LucianPromptAction
                    busy={false}
                    disabled={micBusy}
                    submitLabel={draft.trim() ? "Send to Ask Tina" : "Open Ask Tina"}
                  />
                </LucianGlidingTooltipGroup>
              </LucianPromptBox>
            </LucianPromptGlowFrame>
          </div>
          {promptError && <p id={promptErrorId} className="tina-web-composer-feedback" role="alert">{promptError}</p>}
          {micError && <p id={micErrorId} className="tina-web-composer-feedback" role="alert">{micError}</p>}
          {waitingForMic && (
            <div className="tina-web-composer-feedback tina-web-composer-mic-status">
              <span role="status">{micPhase === "starting" ? "Opening microphone…" : "Finishing dictation…"}</span>
              <button type="button" onClick={cancelMic}>{micPhase === "starting" ? "Cancel" : "Keep draft"}</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
