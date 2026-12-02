"use client";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { WebAvatar } from "./Avatar";
import { WebIcon } from "./Icons";
import { buildMentionCatalog } from "./chatComposerUtils";
import { LucianMentionChips, LucianMentionPopover, LucianMentionTriggerButton, type MentionTarget } from "./lucian/LucianMentionPicker";
import { LucianPromptAction, LucianPromptBox } from "./lucian/LucianPromptBox";
import { compileSlashPrompt, LucianSlashPopover, LucianSlashTriggerButton, type SlashCommandId } from "./lucian/LucianSlashPicker";
import { LucianVoiceInputButton } from "./lucian/LucianVoiceInputButton";
import { LucianSlidingTabs } from "./lucian/LucianSlidingTabs";
import { LucianSkeletonList } from "./lucian/LucianSkeletonCard";
import { useChatComposerPickers } from "./lucian/useChatComposerPickers";
import type { WebNavView } from "./Sidebar";
import { meetingPhase, type MeetingMock } from "../surfaces/meetingModel";
import { listWorkspaceTree, readActiveSet } from "../surfaces/workspaceApi";
import { startStreamingDictation, type StreamingDictation } from "../ui-kit/micDictation";
import { useOwnBriefIndex } from "./useOwnBriefIndex";
import "./home-composer.css";

const HOME_SLASH_COMMANDS: readonly SlashCommandId[] = ["recap", "prep", "tasks", "research", "draft"];
const mentionDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const mentionIsInDraft = (target: MentionTarget, draft: string) => {
  const label = target.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)@${label}(?=[\\s,.;!?…:)]|$)`).test(draft);
};

function greetingByHour(): { text: string; emoji: string } {
  const hour = new Date().getHours();
  if (hour < 12) return { text: "Good Morning", emoji: "🌤️" };
  if (hour < 18) return { text: "Good Afternoon", emoji: "☀️" };
  return { text: "Good Evening", emoji: "🌙" };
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
}) {
  const [tab, setTab] = useState<"recent" | "upcoming" | "live">("recent");
  const [tabDir, setTabDir] = useState<"right" | "left">("right");
  const [draft, setDraft] = useState("");
  const [taskCount, setTaskCount] = useState<number | null>(null);
  const [workspaceDocs, setWorkspaceDocs] = useState<string[]>([]);
  const [activeSpaces, setActiveSpaces] = useState<Array<{ slug: string; name?: string | null }>>([]);
  const [mentionedTargets, setMentionedTargets] = useState<MentionTarget[]>([]);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [micPhase, setMicPhase] = useState<"idle" | "starting" | "recording" | "finishing">("idle");
  const [micError, setMicError] = useState<string | null>(null);
  const dictRef = useRef<{ base: string; recorder?: StreamingDictation; finishing?: boolean } | null>(null);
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
    if (meetingsOnly) return;
    let active = true;
    const loadTasks = () => {
      void listWorkspaceTree()
        .then((tree) => {
          if (!active) return;
          setTaskCount(tree.filter((p) => p.startsWith("kg/entities/task/")).length);
          setWorkspaceDocs(tree);
        })
        .catch(() => {
          if (active) setTaskCount(0);
        });
    };
    loadTasks();
    void readActiveSet().then((result) => {
      if (active && Array.isArray(result.active)) setActiveSpaces(result.active);
    }).catch(() => undefined);
    window.addEventListener("tina:tasks-changed", loadTasks);
    return () => {
      active = false;
      window.removeEventListener("tina:tasks-changed", loadTasks);
      const session = dictRef.current;
      dictRef.current = null;
      session?.recorder?.cancel();
    };
  }, [meetingsOnly]);

  const liveMeetings = useMemo(() => meetings.filter((m) => meetingPhase(m) === "live"), [meetings]);
  const upcomingMeetings = useMemo(() => meetings.filter((m) => meetingPhase(m) === "prep"), [meetings]);
  const recentMeetings = useMemo(() => meetings.filter((m) => meetingPhase(m) === "post"), [meetings]);
  const briefIndex = useOwnBriefIndex(!meetingsOnly && upcomingMeetings.length > 0);
  const missingBriefCount = useMemo(
    () =>
      !meetingsOnly && briefIndex.loaded
        ? upcomingMeetings.filter((m) => !m.shared && !briefIndex.hasBrief(m)).length
        : 0,
    [briefIndex, meetingsOnly, upcomingMeetings],
  );

  const greeting = greetingByHour();
  const visibleFeed = tab === "live" ? liveMeetings : tab === "upcoming" ? upcomingMeetings : recentMeetings.slice(0, 6);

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
    closePickers();
    void toggleMic();
  }, [closePickers, toggleMic]);

  return (
    <div className="tina-web-home">
      <div className="tina-web-home-scroll">
        <div className="tina-web-home-inner">
          <div className="tina-web-greeting-row">
            <h1 className="tina-web-greeting">
              {greeting.text}, {firstName} <span aria-hidden="true">{greeting.emoji}</span>
            </h1>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {!meetingsOnly && (
                <button type="button" className="tina-web-section-action" onClick={() => onNavigate("knowledge")}>
                  <WebIcon name="bookOpen" size={15} />
                  <span>Knowledge</span>
                </button>
              )}
              <button type="button" className="tina-web-section-action" onClick={onOpenCapture}>
                <WebIcon name="plus" size={15} />
                <span>New meeting</span>
              </button>
            </div>
          </div>

          <div className="tina-web-section-head">
            <WebIcon name="sparkleSmall" size={16} />
            <h3>Personal Assistant</h3>
            <button type="button" className="tina-web-section-action" onClick={() => onNavigate("settings")}>
              <WebIcon name="settings" size={15} />
              <span>Manage</span>
            </button>
          </div>

          <div className="tina-web-pa-grid">
            <button
              type="button"
              className="tina-web-pa-card"
              onClick={() => {
                if (liveMeetings[0]) onOpenMeeting(liveMeetings[0].id);
                else if (recentMeetings[0]) onOpenMeeting(recentMeetings[0].id);
                else if (!meetingsOnly) onAskTina("Give me a brief of my recent meetings and open follow-ups.");
                else onNavigate("meetings");
              }}
            >
              <span className="tina-web-pa-icon teal">
                <WebIcon name="broadcast" size={19} />
              </span>
              <span className="tina-web-pa-title">Daily Brief</span>
              <span className="tina-web-pa-sub">
                {liveMeetings.length > 0
                  ? `${liveMeetings.length} live meeting right now`
                  : recentMeetings.length > 0
                    ? `From: ${recentMeetings.length} recent ${recentMeetings.length === 1 ? "meeting" : "meetings"}`
                    : "No recorded meetings yet"}
              </span>
            </button>

            <button
              type="button"
              className="tina-web-pa-card"
              onClick={() => {
                if (upcomingMeetings[0]) onOpenMeeting(upcomingMeetings[0].id);
                else onOpenCapture();
              }}
            >
              <span className="tina-web-pa-icon rose">
                <WebIcon name="calendarCheck" size={19} />
              </span>
              <span className="tina-web-pa-title">Meeting Prep</span>
              <span className="tina-web-pa-sub">
                {upcomingMeetings.length > 0
                  ? `${upcomingMeetings.length} upcoming ${upcomingMeetings.length === 1 ? "meeting" : "meetings"}${
                      missingBriefCount > 0 ? ` · ${missingBriefCount} needs brief` : ""
                    }`
                  : "No upcoming meetings"}
              </span>
            </button>

            <button
              type="button"
              className="tina-web-pa-card"
              onClick={() => onNavigate(meetingsOnly ? "meetings" : "tasks")}
            >
              <span className="tina-web-pa-icon sage">
                <WebIcon name="listChecks" size={19} />
              </span>
              <span className="tina-web-pa-title">{meetingsOnly ? "Meetings" : "Tasks"}</span>
              <span className="tina-web-pa-sub">
                {meetingsOnly
                  ? `${meetings.length} total meetings`
                  : taskCount === null
                    ? "Loading action items…"
                    : `${taskCount} ${taskCount === 1 ? "action item" : "action items"}`}
              </span>
            </button>
          </div>

          <div className="tina-web-tabs-row">
            <LucianSlidingTabs
              ariaLabel="Meeting feed filter"
              value={tab}
              onChange={(next) => {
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
          >
            {!listLoaded && meetings.length === 0 ? (
              <LucianSkeletonList count={4} variant="row" label="Loading meetings…" />
            ) : (
              <>
                {visibleFeed.map((meeting) => {
                  const phase = meetingPhase(meeting);
                  const label = meeting.title_custom || meeting.title;
                  return (
                    <button
                      key={meeting.id}
                      type="button"
                      className="tina-web-feed-row"
                      onClick={() => onOpenMeeting(meeting.id)}
                    >
                      <WebAvatar name={meeting.participants[0]?.name || userName} size={32} />
                      <span className="tina-web-feed-main">
                        <span className="tina-web-feed-title">
                          <span>{label}</span>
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
                          {meeting.platform} · {meeting.when}
                        </span>
                      </span>
                    </button>
                  );
                })}

                {visibleFeed.length === 0 && (
                  <div style={{ padding: "24px 8px", color: "var(--tw-text-4)", fontSize: 13.5 }}>
                    {tab === "live"
                      ? "No live meetings right now. Click Capture to send TINA into a call."
                      : tab === "upcoming"
                        ? "No upcoming meetings scheduled. Connect a calendar in Settings or click Capture."
                        : "No recent meetings yet. Start your first capture to see transcripts and notes here."}
                  </div>
                )}

                <div className="tina-web-caught-up">
                  <span>All caught up!</span>
                </div>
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
          <LucianPromptBox
            className="tina-web-composer"
            busy={false}
            data-filled={Boolean(draft.trim())}
            aria-label="Ask Tina"
            onSubmit={(event) => {
              event.preventDefault();
              if (dictRef.current) return;
              const text = draft.trim();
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
              const mentions = mentionedTargets.filter((target) => mentionIsInDraft(target, text));
              onSubmitPrompt(text || undefined, mentions);
              setDraft("");
              setMentionedTargets([]);
              setPromptError(null);
              pickers.closePickers();
            }}
          >
            <LucianMentionPopover
              open={pickers.mentionOpen} listboxId={pickers.mentionListboxId}
              query={pickers.mentionMatch?.query ?? ""} items={pickers.filteredMentions}
              activeIndex={pickers.mentionActiveIdx} onHoverIndex={pickers.setMentionActiveIdx}
              onPick={pickers.pickMention}
            />
            <LucianSlashPopover
              open={pickers.slashOpen} listboxId={pickers.slashListboxId} items={pickers.filteredSlashCommands}
              activeIndex={pickers.slashActiveIdx} onHoverIndex={pickers.setSlashActiveIdx}
              onPick={pickers.pickSlashCommand}
            />
            {mentionedTargets.length > 0 && (
              <div className="tina-web-composer-mentions" inert={micBusy}>
                <LucianMentionChips mentions={mentionedTargets} onRemove={pickers.removeMentionChip} />
              </div>
            )}
            <textarea
              ref={composerRef}
              className="u452-ta"
              rows={1}
              value={draft}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={pickers.mentionOpen || pickers.slashOpen}
              aria-controls={pickers.slashOpen ? pickers.slashListboxId : pickers.mentionListboxId}
              aria-activedescendant={pickers.activeDescendantId}
              onChange={(event) => {
                const { value, selectionStart } = event.target;
                setDraft(value);
                setPromptError(null);
                setMentionedTargets((prev) => prev.filter((target) => mentionIsInDraft(target, value)));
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
              placeholder="Ask about your meetings…"
              aria-label="Ask Tina"
              aria-describedby={[micError && micErrorId, promptError && promptErrorId].filter(Boolean).join(" ") || undefined}
              aria-invalid={Boolean(promptError) || undefined}
              readOnly={micBusy}
            />
            <div className="tina-web-composer-actions">
              <LucianMentionTriggerButton onClick={pickers.triggerMention} disabled={micBusy} expanded={pickers.mentionOpen} />
              <LucianSlashTriggerButton onClick={pickers.triggerSlash} disabled={micBusy} expanded={pickers.slashOpen} />
              <LucianVoiceInputButton
                recording={micPhase === "recording"}
                disabled={waitingForMic}
                onToggle={handleMic}
                onCancel={cancelMic}
              />
              <LucianPromptAction
                busy={false}
                disabled={micBusy}
                submitLabel={draft.trim() ? "Send to Ask Tina" : "Open Ask Tina"}
              />
            </div>
          </LucianPromptBox>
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
