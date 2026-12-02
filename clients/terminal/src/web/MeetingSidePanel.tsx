"use client";
/** MeetingSidePanel — Right column of MeetingDetailView with two underline tabs:
 *  1. Ask Tina: real streaming `/api/chat` grounded on this meeting, plus integrated
 *     source-cited Wiki Q&A (`Trích nguồn` / `/cite`, cross-meeting `@Meeting` mentions,
 *     clickable transcript audio citations, Save-to-Wiki staleness checks, and `?answer=` deep links).
 *  2. Transcript: real durable + live transcript chronologically interleaved with real
 *     Voice Agent TTS ("TINA Agent") replies from `/api/meetings/{id}/voice-assistant`
 *     (matching TINA Chrome Extension), with search, speaker/question/topic/TINA filters,
 *     bilingual VI/EN/Song ngữ translation, source citations, and audio sync. */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { wikiAnswerIdFromSearch } from "../app/meetingRoute";
import { WebIcon } from "./Icons";
import { AgentActivitySteps } from "./AgentActivitySteps";
import { LucianThinkingText } from "./lucian/LucianThinkingText";
import { LucianSelectionTooltip } from "./lucian/LucianSelectionTooltip";
import { LucianVoiceOrb, type VoiceOrbState } from "./lucian/LucianVoiceOrb";
import { LucianReadAloud } from "./lucian/LucianReadAloud";
import { LucianSlidingTabs } from "./lucian/LucianSlidingTabs";
import {
  LucianMentionChips,
  LucianMentionPopover,
  LucianMentionTriggerButton,
  compileMentionContext,
  type MentionTarget,
} from "./lucian/LucianMentionPicker";
import {
  LucianSlashPopover,
  LucianSlashTriggerButton,
  compileSlashPrompt,
  type SlashCommandDef,
  type SlashCommandId,
} from "./lucian/LucianSlashPicker";
import { useChatComposerPickers } from "./lucian/useChatComposerPickers";
import { buildMentionCatalog, chatStreamTimeoutMessage, saveReplyToKnowledge } from "./chatComposerUtils";
import {
  extractSessionTurns,
  isInflightCompletedInHistory,
  meetingAskScope,
  readScopedInflightTurn,
  readScopedSession,
  writeScopedInflightTurn,
  writeScopedSession,
  type InflightAskTurn,
} from "./askSessionPersistence";
import { emitWebToast } from "./lucian/webToast";
import { Markdown } from "../ui-kit/Markdown";
import { stripContextBlocks } from "../surfaces/chat";
import { streamChatTurn, type ChatPhase } from "../surfaces/chatStream";
import { sessionHistory } from "../surfaces/sessionsApi";
import { presentError } from "../surfaces/apiClient";
import { listWorkspaceTree } from "../surfaces/workspaceApi";
import { VoiceReplySources } from "../surfaces/VoiceReplySources";
import type { MeetingWikiCitation } from "../surfaces/meetingWikiSource";
import { CitedAnswerBlock, CitedSourceDialog } from "./CitedAnswerBlock";
import {
  MAX_CITED_EXTRA_MEETINGS,
  askMeetingCitedQuestion,
  fetchCitedAnswerState,
  fetchMeetingKnowledgeSnapshot,
  isNumericMeetingId,
  type CitedAnswerData,
  type LinkedKnowledgeDoc,
} from "./meetingKnowledgeClient";
import { meetingPhase, type MeetingMock, type TranscriptLine } from "../surfaces/meetingModel";
import type { ProcessedNoteDTO } from "../surfaces/liveMeetings";
import type { TranscriptLanguage, TranslationSnapshot } from "../canvas/MeetingTranslation";
import { projectTranslationGroups } from "../canvas/translationGroups";
import styles from "./meetingDetail.module.css";

const MEETING_SLASH_IDS: readonly SlashCommandId[] = [
  "recap",
  "prep",
  "tasks",
  "draft",
  "cite",
  "research",
  "schedule",
  "save",
  "new",
];

export interface MeetingVoiceReply {
  request_id: string;
  text: string;
  played_text?: string | null;
  state: string;
  created_at_ms: number;
  source_count?: number;
  answer_kind?: string;
  links?: Array<{ url: string; title: string }>;
}

const VOICE_STATE_LABEL: Record<string, string> = {
  queued: "Đang chuẩn bị đọc",
  started: "Đang đọc",
  completed: "Đã đọc",
  stopped: "Đã dừng",
  failed: "Phát thất bại",
  unconfirmed: "Chưa xác nhận phát xong",
};

const VOICE_KIND_LABEL: Record<string, string> = {
  web: "Web",
  general: "Kiến thức chung",
  assistant: "Trợ lý",
  meeting: "Nguồn meeting",
};

interface SideMessage {
  id: string;
  role: "user" | "agent";
  text: string;
  ops?: string[];
  error?: string;
  stopped?: boolean;
  mentions?: MentionTarget[];
  citedAnswer?: CitedAnswerData;
  citedRequest?: {
    question: string;
    documents: string[];
    meetingIds: number[];
    mentions?: MentionTarget[];
  };
}

const STARTERS = [
  "What were the main topics?",
  "Identify the key decisions made.",
];

const CITED_STARTERS = [
  "Các quyết định đã chốt trong cuộc họp này là gì?",
  "Ai phụ trách những đầu việc nào và hạn ra sao?",
];

const QUICK_CHIPS = [
  { label: "Coach Me", prompt: "Analyze my speaking pace, clarity, and participation balance in this meeting and suggest concrete coaching tips." },
  { label: "Follow-up Email", prompt: "Draft a concise follow-up email summarizing the key decisions and next steps from this meeting." },
];

const CHAT_ONLY_SLASH_RE = /^\/(research|prep|brief|draft|routine)(?:\s|$)/i;

function defaultMeetingSessionId(meetingId: string): string {
  return `meeting-${meetingId}`;
}

function freshMeetingSessionId(meetingId: string): string {
  return `meeting-${meetingId}-${Date.now().toString(36)}`;
}

function formatTimeMs(ms: number): string {
  const dt = new Date(ms);
  if (!Number.isFinite(dt.getTime())) return "";
  return dt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function formatEpochShort(seconds: number): string {
  if (!Number.isFinite(seconds)) return "";
  const dt = new Date(seconds > 1_000_000_000 ? seconds * 1000 : seconds * 1000);
  if (!Number.isFinite(dt.getTime())) return "";
  return dt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function normalizeSortMs(tsMs: number | undefined, meetingStartMs: number | undefined, fallbackOrder: number): number {
  if (typeof tsMs === "number" && Number.isFinite(tsMs)) {
    if (tsMs > 100_000_000_000) return tsMs;
    if (typeof meetingStartMs === "number" && Number.isFinite(meetingStartMs)) return meetingStartMs + tsMs;
    return tsMs;
  }
  if (typeof meetingStartMs === "number" && Number.isFinite(meetingStartMs)) {
    return meetingStartMs + fallbackOrder;
  }
  return fallbackOrder;
}

type TimelineItem =
  | {
      kind: "segment";
      key: string;
      sortMs: number;
      order: number;
      segmentId?: string;
      memberIds: string[];
      speaker: string;
      time: string;
      primaryText: string;
      secondaryText: string;
      isDraft: boolean;
      playable: boolean;
    }
  | {
      kind: "voice-reply";
      key: string;
      sortMs: number;
      order: number;
      reply: MeetingVoiceReply;
      displayText: string;
      partial: boolean;
    };

export function MeetingSidePanel({
  meetingId,
  meeting,
  meetings,
  firstName,
  meetingsOnly,
  sideTab,
  onSideTabChange,
  lines,
  processedNotes,
  voiceReplies,
  meetingStartMs,
  isLive,
  language,
  translationSnapshot,
  translationError,
  onRetryTranslation,
  speakerFilter,
  questionsOnly,
  trackerFilter,
  onClearSpeaker,
  onClearQuestions,
  onClearTracker,
  playableSegmentIds,
  activeSegmentId,
  audioVirtualSec,
  onSegmentClick,
  pendingPrompt,
  onConsumePendingPrompt,
  hidden = false,
  expanded = false,
  onToggleExpand,
}: {
  meetingId: string;
  meeting?: MeetingMock;
  meetings?: MeetingMock[];
  firstName: string;
  meetingsOnly: boolean;
  sideTab: "ask" | "transcript";
  onSideTabChange: (tab: "ask" | "transcript") => void;
  lines: TranscriptLine[];
  processedNotes: ProcessedNoteDTO[];
  voiceReplies: MeetingVoiceReply[];
  meetingStartMs?: number;
  isLive: boolean;
  language: TranscriptLanguage;
  translationSnapshot: TranslationSnapshot | null;
  translationError: string;
  onRetryTranslation: () => void;
  speakerFilter: string;
  questionsOnly: boolean;
  trackerFilter: string;
  onClearSpeaker: () => void;
  onClearQuestions: () => void;
  onClearTracker: () => void;
  playableSegmentIds: ReadonlySet<string>;
  activeSegmentId: string | null;
  audioVirtualSec?: number;
  onSegmentClick?: (segmentId: string) => void;
  pendingPrompt: string | null;
  onConsumePendingPrompt: () => void;
  hidden?: boolean;
  expanded?: boolean;
  onToggleExpand?: () => void;
}) {
  const [citeMode, setCiteMode] = useState(false);
  const [fetchedMeetings, setFetchedMeetings] = useState<MeetingMock[]>([]);
  const [linkedDocs, setLinkedDocs] = useState<LinkedKnowledgeDoc[]>([]);
  const [selectedLinkedDocs, setSelectedLinkedDocs] = useState<string[]>([]);
  const [savedCitedAnswers, setSavedCitedAnswers] = useState<CitedAnswerData[]>([]);
  const [knowledgeVerified, setKnowledgeVerified] = useState(false);
  const [knowledgeError, setKnowledgeError] = useState("");
  const [pinnedAnswerId, setPinnedAnswerId] = useState<string | null>(() =>
    typeof window !== "undefined" ? wikiAnswerIdFromSearch(window.location.search) : null,
  );
  const [showSavedCited, setShowSavedCited] = useState(false);
  const [activeSourceModal, setActiveSourceModal] = useState<{
    answer: CitedAnswerData;
    source: MeetingWikiCitation;
    verifying: boolean;
  } | null>(null);
  const [messages, setMessages] = useState<SideMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<ChatPhase | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [savingIds, setSavingIds] = useState<Record<string, boolean>>({});
  const [workspaceDocs, setWorkspaceDocs] = useState<string[]>([]);
  const [mentionedItems, setMentionedItems] = useState<MentionTarget[]>([]);
  const [includeSchedule, setIncludeSchedule] = useState(false);

  const [transcriptQuery, setTranscriptQuery] = useState("");
  const [showProcessed, setShowProcessed] = useState(false);
  const [tinaOnly, setTinaOnly] = useState(false);
  const [openSourceReplyId, setOpenSourceReplyId] = useState<string | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  const [highlightedKeys, setHighlightedKeys] = useState<Record<string, boolean>>({});

  const scope = meetingAskScope(meetingId);
  const sessionRef = useRef(readScopedSession(scope) ?? defaultMeetingSessionId(meetingId));
  const abortRef = useRef<AbortController | null>(null);
  const historyRef = useRef<AbortController | null>(null);
  const inflightRef = useRef<InflightAskTurn | null>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const draftInputRef = useRef<HTMLTextAreaElement>(null);
  const followingRef = useRef(true);
  const messagesRef = useRef<SideMessage[]>([]);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const knowledgeSerialRef = useRef(0);
  const knowledgeLoadedRef = useRef(false);
  const loadedSnapshotMeetingRef = useRef<string | null>(null);
  const inspectSerialRef = useRef(0);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const sideTabRef = useRef(sideTab);
  sideTabRef.current = sideTab;
  const savingIdsRef = useRef<Record<string, boolean>>({});
  const submitRef = useRef<() => void>(() => undefined);
  const instantSlashRef = useRef<(cmd: SlashCommandDef) => void>(() => undefined);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const otherMeetings = useMemo(() => {
    const source = meetings ?? fetchedMeetings;
    const seen = new Set<string>();
    return source.filter((item) => {
      const id = String(item.id);
      if (id === meetingId || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }, [fetchedMeetings, meetingId, meetings]);

  const mergedWorkspaceDocs = useMemo(() => {
    if (linkedDocs.length === 0) return workspaceDocs;
    const seen = new Set(workspaceDocs);
    const merged = [...workspaceDocs];
    for (const doc of linkedDocs) {
      if (doc.path && !seen.has(doc.path)) {
        seen.add(doc.path);
        merged.push(doc.path);
      }
    }
    return merged;
  }, [linkedDocs, workspaceDocs]);

  const mentionCatalog = useMemo(() => {
    const extraPeople: Array<{ name?: string | null; email?: string | null }> = [];
    for (const attendee of meeting?.attendees ?? []) {
      extraPeople.push({ name: attendee.name, email: attendee.email });
    }
    for (const p of meeting?.participants ?? []) {
      const clean = (p?.name || "").trim();
      if (!clean) continue;
      extraPeople.push(clean.includes("@") ? { email: clean } : { name: clean });
    }
    for (const line of lines) {
      const speaker = (line.speaker || "").trim();
      if (speaker && speaker.toLowerCase() !== "speaker") {
        extraPeople.push({ name: speaker });
      }
    }
    const base = buildMentionCatalog({
      meetings: otherMeetings,
      workspaceDocs: mergedWorkspaceDocs,
      extraPeople,
      includeScheduleOption: true,
      includeTasksShortcut: true,
    });
    const linkedPathSet = new Set(linkedDocs.map((d) => d.path));
    if (citeMode) {
      // In Cite mode, prioritize linked meeting docs and other meetings at the top of `@`.
      const linkedItems: MentionTarget[] = [];
      const meetingItems: MentionTarget[] = [];
      const rest: MentionTarget[] = [];
      for (const item of base) {
        if (item.docPath && linkedPathSet.has(item.docPath)) linkedItems.push(item);
        else if (item.kind === "meeting") meetingItems.push(item);
        else rest.push(item);
      }
      return [...linkedItems, ...meetingItems, ...rest];
    }
    // In regular meeting chat, surface speakers, Today, tasks & docs before older meetings (still searchable by `@`).
    const nonMeetings: MentionTarget[] = [];
    const meetingItems: MentionTarget[] = [];
    for (const item of base) {
      if (item.kind === "meeting") meetingItems.push(item);
      else nonMeetings.push(item);
    }
    return [...nonMeetings, ...meetingItems];
  }, [citeMode, lines, linkedDocs, meeting?.attendees, meeting?.participants, mergedWorkspaceDocs, otherMeetings]);

  const handlePickMentionExtra = useCallback((item: MentionTarget) => {
    if (item.kind === "schedule") setIncludeSchedule(true);
  }, []);

  const handleRemoveMentionExtra = useCallback((item: MentionTarget) => {
    if (item.kind === "schedule") setIncludeSchedule(false);
  }, []);

  const pickers = useChatComposerPickers({
    value: draft,
    setValue: setDraft,
    textareaRef: draftInputRef,
    mentionCatalog,
    mentionLimit: 10,
    allowedSlashIds: MEETING_SLASH_IDS,
    mentionedTargets: mentionedItems,
    setMentionedTargets: setMentionedItems,
    onPickMentionExtra: handlePickMentionExtra,
    onRemoveMentionExtra: handleRemoveMentionExtra,
    onInstantSlash: (cmd) => instantSlashRef.current(cmd),
    onSubmit: () => submitRef.current(),
  });
  const closePickers = pickers.closePickers;
  const closePickersRef = useRef(closePickers);
  closePickersRef.current = closePickers;

  const runSideChatStream = useCallback(
    async (params: {
      scopeKey: string;
      session: string;
      agentId: string;
      prompt: string;
      displayPrompt: string;
      active: unknown;
      context?: Parameters<typeof streamChatTurn>[0]["context"];
      research?: boolean;
      priorTurnCount: number;
      initialPartialText?: string;
      initialOps?: string[];
      resumeTurnId?: string;
      initialLastEventId?: string | null;
    }) => {
      const {
        scopeKey,
        session,
        agentId,
        prompt,
        displayPrompt,
        active,
        context,
        research,
        priorTurnCount,
        initialPartialText = "",
        initialOps = [],
        resumeTurnId,
        initialLastEventId = null,
      } = params;
      setBusy(true);
      setPhase(resumeTurnId ? "reconnecting" : "connecting");

      const controller = new AbortController();
      abortRef.current = controller;
      let sawTurnError = false;

      const persistInflight = (patch: Partial<InflightAskTurn>) => {
        if (controller.signal.aborted || abortRef.current !== controller) return;
        const base = inflightRef.current;
        if (!base) return;
        const next: InflightAskTurn = {
          ...base,
          ...patch,
          partialText: (patch.partialText ?? base.partialText).slice(0, 120_000),
          ops: (patch.ops ?? base.ops).slice(0, 64),
        };
        inflightRef.current = next;
        writeScopedInflightTurn(scopeKey, next);
      };

      try {
        const result = await streamChatTurn(
          {
            prompt,
            session,
            active,
            research,
            context,
          },
          {
            onTurnStart: (turnId) => {
              if (controller.signal.aborted || abortRef.current !== controller) return;
              const snapshot: InflightAskTurn = {
                session,
                turnId,
                lastEventId: initialLastEventId,
                prompt,
                displayPrompt,
                active,
                context,
                research,
                priorTurnCount,
                partialText: initialPartialText,
                ops: [...initialOps],
                startedAt: Date.now(),
              };
              inflightRef.current = snapshot;
              writeScopedInflightTurn(scopeKey, snapshot);
            },
            onCursor: (eventId) => {
              persistInflight({ lastEventId: eventId });
            },
            onStarting: () => {
              if (!controller.signal.aborted) setPhase("connecting");
            },
            onStatus: (nextPhase) => {
              if (!controller.signal.aborted) setPhase(nextPhase);
            },
            onDelta: (delta) => {
              if (controller.signal.aborted) return;
              setMessages((prev) =>
                prev.map((m) => (m.id === agentId ? { ...m, text: m.text + delta } : m)),
              );
              if (inflightRef.current) {
                persistInflight({ partialText: inflightRef.current.partialText + delta });
              }
            },
            onTool: (op) => {
              if (controller.signal.aborted) return;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId
                    ? { ...m, ops: [...(m.ops ?? []), op] }
                    : m,
                ),
              );
              if (inflightRef.current) {
                persistInflight({ ops: [...inflightRef.current.ops, op] });
              }
            },
            onCommit: () => undefined,
            onRejected: () => {
              if (!controller.signal.aborted) {
                sawTurnError = true;
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === agentId ? { ...m, error: "Request was rejected by workspace policy." } : m,
                  ),
                );
              }
            },
            onModelFailure: (reply) => {
              if (!controller.signal.aborted) {
                sawTurnError = true;
                setMessages((prev) =>
                  prev.map((m) => (m.id === agentId ? { ...m, error: reply || "Model inference failed." } : m)),
                );
              }
            },
            onReply: (reply) => {
              if (controller.signal.aborted) return;
              setMessages((prev) =>
                prev.map((m) => (m.id === agentId ? { ...m, text: reply || m.text } : m)),
              );
              if (reply) persistInflight({ partialText: reply });
            },
            onError: (message) => {
              if (controller.signal.aborted) return;
              sawTurnError = true;
              setMessages((prev) =>
                prev.map((m) => (m.id === agentId ? { ...m, error: message } : m)),
              );
            },
          },
          {
            signal: controller.signal,
            turnId: resumeTurnId,
            initialLastEventId,
          },
        );
        if (result && !result.aborted && !result.terminal && !controller.signal.aborted) {
          sawTurnError = true;
          const timeoutMsg = chatStreamTimeoutMessage(result.sawVisibleOutput, result.lastHttpStatus);
          setMessages((prev) =>
            prev.map((m) => (m.id === agentId && !m.error ? { ...m, error: timeoutMsg } : m)),
          );
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          sawTurnError = true;
          const msg = presentError(err).headline;
          setMessages((prev) =>
            prev.map((m) => (m.id === agentId ? { ...m, error: msg } : m)),
          );
        }
      } finally {
        if (abortRef.current === controller) {
          if (controller.signal.aborted) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === agentId && !m.text && !m.error && !(m.ops && m.ops.length > 0)
                  ? { ...m, stopped: true }
                  : m,
              ),
            );
          }
          abortRef.current = null;
          inflightRef.current = null;
          writeScopedInflightTurn(scopeKey, null);
          setBusy(false);
          setPhase(null);
          if (!controller.signal.aborted && (hiddenRef.current || sideTabRef.current !== "ask")) {
            emitWebToast({
              message: sawTurnError
                ? "Ask Tina encountered an error"
                : "Tina finished replying in Ask Tina",
              tone: sawTurnError ? "error" : "success",
            });
          }
        }
      }
    },
    [],
  );

  // Hydrate per-meeting Ask Tina history and seamlessly resume any in-flight SSE turn across tab switches / F5
  useEffect(() => {
    // Detach abortRef BEFORE aborting so finally keeps sessionStorage intact for the previous meeting
    const prevAbort = abortRef.current;
    abortRef.current = null;
    prevAbort?.abort();
    historyRef.current?.abort();
    historyRef.current = null;
    inflightRef.current = null;

    const activeSessionId = readScopedSession(scope) ?? defaultMeetingSessionId(meetingId);
    sessionRef.current = activeSessionId;
    setMessages([]);
    setDraft("");
    setMentionedItems([]);
    closePickersRef.current();
    setIncludeSchedule(false);
    setBusy(false);
    setPhase(null);
    setTranscriptQuery("");
    setShowProcessed(false);
    setTinaOnly(false);
    setOpenSourceReplyId(null);
    setHighlightedKeys({});
    setCiteMode(false);
    setLinkedDocs([]);
    setSelectedLinkedDocs([]);
    setSavedCitedAnswers([]);
    setKnowledgeVerified(false);
    setKnowledgeError("");
    setShowSavedCited(false);
    setActiveSourceModal(null);
    knowledgeLoadedRef.current = false;
    loadedSnapshotMeetingRef.current = null;
    inspectSerialRef.current++;
    setPinnedAnswerId(typeof window !== "undefined" ? wikiAnswerIdFromSearch(window.location.search) : null);

    if (meetingsOnly) return;

    const savedInflight = readScopedInflightTurn(scope);
    const matchingInflight = savedInflight && savedInflight.session === activeSessionId ? savedInflight : null;
    const histController = new AbortController();
    historyRef.current = histController;

    void (async () => {
      let mapped: SideMessage[] = [];
      try {
        const res = await sessionHistory(activeSessionId, histController.signal);
        if (histController.signal.aborted) return;
        mapped = extractSessionTurns(res).map((t, idx) => ({
          id: `${activeSessionId}-${idx}`,
          role: t.role === "user" ? "user" : "agent",
          text: stripContextBlocks(t.text || ""),
        }));
      } catch {
        if (histController.signal.aborted) return;
      } finally {
        if (historyRef.current === histController) historyRef.current = null;
      }
      if (histController.signal.aborted) return;

      if (matchingInflight) {
        if (isInflightCompletedInHistory(mapped, matchingInflight)) {
          setMessages(mapped);
          writeScopedInflightTurn(scope, null);
          return;
        }
        const hasTrailingUser =
          mapped.length >= matchingInflight.priorTurnCount + 1 &&
          mapped[mapped.length - 1]?.role === "user";
        const initialPartialText = matchingInflight.lastEventId ? matchingInflight.partialText : "";
        const initialOps = matchingInflight.lastEventId ? [...matchingInflight.ops] : [];
        const agentId = `a-resume-${Date.now()}`;
        setMessages([
          ...mapped,
          ...(hasTrailingUser
            ? []
            : [{ id: `u-resume-${Date.now()}`, role: "user" as const, text: matchingInflight.displayPrompt }]),
          {
            id: agentId,
            role: "agent",
            text: initialPartialText,
            ops: [...initialOps],
          },
        ]);
        void runSideChatStream({
          scopeKey: scope,
          session: activeSessionId,
          agentId,
          prompt: matchingInflight.prompt,
          displayPrompt: matchingInflight.displayPrompt,
          active: matchingInflight.active,
          context: matchingInflight.context,
          research: matchingInflight.research,
          priorTurnCount: matchingInflight.priorTurnCount,
          initialPartialText,
          initialOps,
          resumeTurnId: matchingInflight.turnId,
          initialLastEventId: matchingInflight.lastEventId,
        });
        return;
      }

      if (mapped.length > 0) {
        setMessages(mapped);
      }
    })();

    return () => {
      histController.abort();
      if (historyRef.current === histController) historyRef.current = null;
    };
  }, [meetingId, meetingsOnly, runSideChatStream, scope]);

  useEffect(() => {
    if (meetingsOnly || sideTab !== "ask") return;
    let alive = true;
    void listWorkspaceTree()
      .then((files) => {
        if (alive && Array.isArray(files)) setWorkspaceDocs(files);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [meetingsOnly, sideTab]);

  useEffect(() => () => {
    // Null abortRef before aborting so unmount preserves sessionStorage in-flight turn across tab switch / F5
    const active = abortRef.current;
    abortRef.current = null;
    active?.abort();
    historyRef.current?.abort();
    historyRef.current = null;
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" });
  }, [messages, phase]);

  const saveSideReply = useCallback(
    async (replyText: string, msgId?: string) => {
      const lockKey = msgId || "__slash_save__";
      if (savingIdsRef.current[lockKey]) return;
      savingIdsRef.current = { ...savingIdsRef.current, [lockKey]: true };
      setSavingIds(savingIdsRef.current);
      try {
        const { path } = await saveReplyToKnowledge({
          replyText,
          titleHint: meeting?.title_custom || meeting?.title || undefined,
        });
        if (msgId) {
          setSavedId(msgId);
          window.setTimeout(() => setSavedId((cur) => (cur === msgId ? null : cur)), 2000);
        }
        emitWebToast({ message: `Đã lưu vào Knowledge: ${path}`, tone: "success" });
      } catch (err) {
        emitWebToast({
          message: err instanceof Error ? err.message : "Could not save reply.",
          tone: "error",
        });
      } finally {
        const next = { ...savingIdsRef.current };
        delete next[lockKey];
        savingIdsRef.current = next;
        setSavingIds(next);
      }
    },
    [meeting?.title, meeting?.title_custom],
  );

  const syncCitedAnswerIntoState = useCallback((updated: CitedAnswerData) => {
    setSavedCitedAnswers((prev) => {
      const idx = prev.findIndex((a) => a.id === updated.id);
      if (idx < 0) return [updated, ...prev];
      const next = [...prev];
      next[idx] = updated;
      return next;
    });
    setMessages((prev) => {
      let changed = false;
      const next = prev.map((m) => {
        if (m.citedAnswer?.id === updated.id) {
          changed = true;
          return { ...m, citedAnswer: updated };
        }
        return m;
      });
      return changed ? next : prev;
    });
    setActiveSourceModal((cur) =>
      cur && cur.answer.id === updated.id ? { ...cur, answer: updated } : cur,
    );
  }, []);

  const loadKnowledgeSnapshot = useCallback(
    async (linkedId?: string | null, opts?: { reportError?: boolean }) => {
      if (meetingsOnly || !isNumericMeetingId(meetingId)) return null;
      const ticket = ++knowledgeSerialRef.current;
      try {
        const snapshot = await fetchMeetingKnowledgeSnapshot(meetingId, {
          linkedAnswerId: linkedId ?? undefined,
        });
        if (meetingIdRef.current !== meetingId || ticket !== knowledgeSerialRef.current) return null;
        knowledgeLoadedRef.current = true;
        setLinkedDocs(snapshot.documents);
        setSelectedLinkedDocs((cur) => cur.filter((p) => snapshot.documents.some((d) => d.path === p)));
        setSavedCitedAnswers(snapshot.answers);
        setKnowledgeVerified(true);
        setKnowledgeError("");
        const byId = new Map(snapshot.answers.map((a) => [a.id, a]));
        setMessages((prev) => {
          let changed = false;
          const next = prev.map((m) => {
            if (m.citedAnswer && byId.has(m.citedAnswer.id)) {
              changed = true;
              return { ...m, citedAnswer: byId.get(m.citedAnswer.id)! };
            }
            return m;
          });
          return changed ? next : prev;
        });
        return snapshot;
      } catch (err) {
        if (meetingIdRef.current === meetingId && ticket === knowledgeSerialRef.current) {
          setKnowledgeVerified(false);
          if (opts?.reportError || linkedId) {
            setKnowledgeError(err instanceof Error ? err.message : "Chưa đọc được nguồn cuộc họp.");
          }
        }
        return null;
      }
    },
    [meetingId, meetingsOnly],
  );

  useEffect(() => {
    if (meetingsOnly || sideTab !== "ask" || !isNumericMeetingId(meetingId)) return;
    if (loadedSnapshotMeetingRef.current === meetingId) return;
    loadedSnapshotMeetingRef.current = meetingId;
    const linked = typeof window !== "undefined" ? wikiAnswerIdFromSearch(window.location.search) : null;
    if (linked) setPinnedAnswerId(linked);
    void loadKnowledgeSnapshot(linked, { reportError: Boolean(linked) });
  }, [loadKnowledgeSnapshot, meetingId, meetingsOnly, sideTab]);

  const dismissPinnedAnswer = useCallback(() => {
    setPinnedAnswerId(null);
    if (typeof window === "undefined") return;
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has("answer")) {
        url.searchParams.delete("answer");
        window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
      }
    } catch {
      /* ignore sandboxed history */
    }
  }, []);

  useEffect(() => {
    if (!pinnedAnswerId) return;
    if (!savedCitedAnswers.some((a) => a.id === pinnedAnswerId)) return;
    document.getElementById(`meeting-answer-${pinnedAnswerId}`)?.scrollIntoView?.({ block: "nearest" });
  }, [pinnedAnswerId, savedCitedAnswers]);

  const hasCitedActivity = Boolean(
    pinnedAnswerId || citeMode || savedCitedAnswers.length > 0 || messages.some((m) => Boolean(m.citedAnswer)),
  );

  useEffect(() => {
    if (meetingsOnly || sideTab !== "ask" || !isNumericMeetingId(meetingId) || !hasCitedActivity) return;
    const refresh = () => {
      setKnowledgeVerified(false);
      void loadKnowledgeSnapshot(pinnedAnswerId);
    };
    const onRevision = (event: Event) => {
      const id = (event as CustomEvent).detail?.meetingId;
      if (id == null || String(id) === meetingId) refresh();
    };
    window.addEventListener("tina:transcript-corrected", onRevision);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("tina:transcript-corrected", onRevision);
      window.removeEventListener("focus", refresh);
    };
  }, [hasCitedActivity, loadKnowledgeSnapshot, meetingId, meetingsOnly, pinnedAnswerId, sideTab]);

  // Lazily fetch other meetings only when `meetings` prop wasn't passed and user enables Cite mode
  useEffect(() => {
    if (!citeMode || meetings || meetingsOnly || !isNumericMeetingId(meetingId) || fetchedMeetings.length > 0) return;
    const controller = new AbortController();
    void fetch("/api/meetings?limit=100", { cache: "no-store", signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((val: { meetings?: Array<Partial<MeetingMock> & { id: string | number }> } | null) => {
        if (controller.signal.aborted || !Array.isArray(val?.meetings)) return;
        setFetchedMeetings(
          val.meetings.map((item) => ({
            id: String(item.id),
            title: item.title || `Cuộc họp ${item.id}`,
            title_custom: item.title_custom,
            when: item.when || "",
            status: item.status || "past",
            platform: item.platform || "Google Meet",
            participants: item.participants || [],
            attendees: item.attendees,
            mentioned: item.mentioned || [],
            actions: item.actions || [],
            transcript: item.transcript || [],
            insights: item.insights || [],
          })),
        );
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [citeMode, fetchedMeetings.length, meetingId, meetings, meetingsOnly]);

  const inspectCitation = useCallback(
    async (answer: CitedAnswerData, citation: MeetingWikiCitation) => {
      const ticket = ++inspectSerialRef.current;
      const shouldVerify = isNumericMeetingId(meetingId);
      setActiveSourceModal({ answer, source: citation, verifying: shouldVerify });
      if (!shouldVerify) return;
      try {
        const fresh = await fetchCitedAnswerState(meetingId, answer.id);
        if (meetingIdRef.current !== meetingId || ticket !== inspectSerialRef.current) return;
        setKnowledgeVerified(true);
        syncCitedAnswerIntoState(fresh);
        setActiveSourceModal({ answer: fresh, source: citation, verifying: false });
      } catch {
        if (meetingIdRef.current !== meetingId || ticket !== inspectSerialRef.current) return;
        setKnowledgeVerified(false);
        setActiveSourceModal({ answer, source: citation, verifying: false });
      }
    },
    [meetingId, syncCitedAnswerIntoState],
  );

  const retryDocumentsForAnswer = useCallback(
    (ans: CitedAnswerData): string[] => {
      const docPaths = Array.from(
        new Set(
          ans.sources
            .filter((s) => s.kind === "document" && Boolean(s.path))
            .map((s) => s.path!),
        ),
      );
      if (docPaths.length === 0) return [];
      if (!knowledgeLoadedRef.current) return docPaths;
      const linkedSet = new Set(linkedDocs.map((d) => d.path));
      return docPaths.filter((p) => linkedSet.has(p));
    },
    [linkedDocs],
  );

  const toggleCiteMode = useCallback(() => {
    setCiteMode((cur) => {
      const next = !cur;
      emitWebToast({
        message: next
          ? "Đã bật chế độ hỏi đáp trích dẫn nguồn (kèm audio & lưu Wiki)"
          : "Đã tắt chế độ trích dẫn nguồn",
        tone: "info",
      });
      if (next && isNumericMeetingId(meetingId)) {
        void loadKnowledgeSnapshot(pinnedAnswerId);
      }
      return next;
    });
  }, [loadKnowledgeSnapshot, meetingId, pinnedAnswerId]);

  const runCitedAsk = useCallback(
    async (params: {
      question: string;
      displayPrompt: string;
      mentions?: MentionTarget[];
      explicitDocuments?: string[];
      explicitMeetingIds?: number[];
    }) => {
      if (!isNumericMeetingId(meetingId)) {
        emitWebToast({
          message: "Chế độ trích dẫn nguồn chỉ hỗ trợ cuộc họp đã có transcript.",
          tone: "info",
        });
        return;
      }

      const mentions = params.mentions ?? [];
      let documents: string[];
      let meetingIds: number[];

      if (params.explicitDocuments !== undefined && params.explicitMeetingIds !== undefined) {
        documents = params.explicitDocuments;
        meetingIds = params.explicitMeetingIds;
      } else {
        const rawMeetingIds = Array.from(
          new Set(
            mentions
              .filter(
                (m) =>
                  m.kind === "meeting" &&
                  m.meetingId &&
                  isNumericMeetingId(String(m.meetingId)) &&
                  String(m.meetingId) !== meetingId,
              )
              .map((m) => Number(m.meetingId)),
          ),
        );
        if (rawMeetingIds.length > MAX_CITED_EXTRA_MEETINGS) {
          emitWebToast({
            message: `Chế độ trích nguồn đối chiếu tối đa ${MAX_CITED_EXTRA_MEETINGS} cuộc họp khác — đang dùng ${MAX_CITED_EXTRA_MEETINGS} cuộc họp đầu tiên.`,
            tone: "info",
          });
        }
        meetingIds = rawMeetingIds.slice(0, MAX_CITED_EXTRA_MEETINGS);

        let effectiveLinkedDocs = linkedDocs;
        const mentionedDocs = mentions
          .filter((m) => Boolean(m.docPath))
          .map((m) => m.docPath!);
        if (mentionedDocs.length > 0 && !knowledgeLoadedRef.current) {
          const snap = await loadKnowledgeSnapshot(pinnedAnswerId);
          if (meetingIdRef.current !== meetingId) return;
          if (snap) effectiveLinkedDocs = snap.documents;
        }
        const linkedSet = new Set(effectiveLinkedDocs.map((d) => d.path));
        const validMentionDocs = mentionedDocs.filter((p) => linkedSet.has(p));
        const unlinkedCount = mentionedDocs.length - validMentionDocs.length;
        if (unlinkedCount > 0) {
          emitWebToast({
            message: "Chế độ trích nguồn chỉ đối chiếu tài liệu đã liên kết với cuộc họp này.",
            tone: "info",
          });
        }
        documents = Array.from(new Set([...selectedLinkedDocs, ...validMentionDocs]));
      }

      onSideTabChange("ask");
      const userId = `u-${Date.now()}`;
      const agentId = `a-${Date.now() + 1}`;
      const citedRequest = {
        question: params.question,
        documents,
        meetingIds,
        mentions: mentions.length ? mentions : undefined,
      };
      setMessages((prev) => [
        ...prev,
        {
          id: userId,
          role: "user",
          text: params.displayPrompt,
          mentions: mentions.length ? mentions : undefined,
        },
        {
          id: agentId,
          role: "agent",
          text: "",
          ops: ["Đang đối chiếu transcript & nguồn trích dẫn…"],
          citedRequest,
        },
      ]);
      setDraft("");
      setMentionedItems([]);
      closePickers();

      const controller = new AbortController();
      abortRef.current = controller;
      setBusy(true);
      setPhase("connecting");
      try {
        const answer = await askMeetingCitedQuestion(
          meetingId,
          { question: params.question, documents, meeting_ids: meetingIds },
          controller.signal,
        );
        if (abortRef.current !== controller || meetingIdRef.current !== meetingId) return;
        setKnowledgeVerified(true);
        setKnowledgeError("");
        setMessages((prev) =>
          prev.map((m) =>
            m.id === agentId ? { ...m, ops: [], citedAnswer: answer, citedRequest } : m,
          ),
        );
        setSavedCitedAnswers((prev) => [answer, ...prev.filter((a) => a.id !== answer.id)]);
      } catch (err) {
        if (abortRef.current !== controller || meetingIdRef.current !== meetingId) return;
        const aborted = err instanceof DOMException && err.name === "AbortError";
        setMessages((prev) =>
          prev.map((m) =>
            m.id === agentId
              ? {
                  ...m,
                  ops: [],
                  stopped: aborted || undefined,
                  error: aborted
                    ? undefined
                    : err instanceof Error
                      ? err.message
                      : "Không trả lời được với trích dẫn nguồn.",
                }
              : m,
          ),
        );
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setBusy(false);
          setPhase(null);
        }
      }
    },
    [closePickers, linkedDocs, loadKnowledgeSnapshot, meetingId, onSideTabChange, pinnedAnswerId, selectedLinkedDocs],
  );

  const startNewChat = useCallback(() => {
    historyRef.current?.abort();
    historyRef.current = null;
    inflightRef.current = null;
    writeScopedInflightTurn(scope, null);
    const active = abortRef.current;
    abortRef.current = null;
    active?.abort();
    const nextId = freshMeetingSessionId(meetingId);
    sessionRef.current = nextId;
    writeScopedSession(scope, nextId);
    setMessages([]);
    setDraft("");
    setMentionedItems([]);
    setIncludeSchedule(false);
    closePickers();
    setBusy(false);
    setPhase(null);
    emitWebToast({ message: "Đã mở cuộc trò chuyện mới", tone: "info" });
  }, [closePickers, meetingId, scope]);

  const sendPrompt = useCallback(
    async (
      raw: string,
      opts?: {
        mentions?: MentionTarget[];
        forceCite?: boolean;
        forceChat?: boolean;
        citedDocuments?: string[];
        citedMeetingIds?: number[];
      },
    ) => {
      const prompt = raw.trim();
      if (!prompt || abortRef.current || meetingsOnly) return;

      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const compiled = compileSlashPrompt(prompt, {
        tz,
        meetingTitle: meeting?.title_custom || meeting?.title,
      });
      if (compiled.kind === "instant") {
        if (compiled.commandId === "new") {
          startNewChat();
        } else if (compiled.commandId === "cite") {
          toggleCiteMode();
        } else if (compiled.commandId === "schedule") {
          setIncludeSchedule((cur) => {
            const next = !cur;
            if (!next) {
              setMentionedItems((prev) => prev.filter((m) => m.kind !== "schedule"));
            }
            emitWebToast({
              message: next ? "Đã bật ngữ cảnh lịch họp hôm nay" : "Đã tắt ngữ cảnh lịch họp hôm nay",
              tone: "info",
            });
            return next;
          });
        } else if (compiled.commandId === "save") {
          const lastAgent = [...messagesRef.current]
            .reverse()
            .find((m) => m.role === "agent" && (m.text.trim() || m.citedAnswer));
          if (!lastAgent) {
            emitWebToast({ message: "Chưa có câu trả lời nào của Tina để lưu.", tone: "info" });
          } else if (lastAgent.citedAnswer) {
            emitWebToast({
              message: lastAgent.citedAnswer.saved_path
                ? `Câu trả lời trích dẫn này đã được lưu tại ${lastAgent.citedAnswer.saved_path}.`
                : "Bấm nút 'Lưu vào Wiki' ngay dưới câu trả lời trích dẫn để lưu kèm nguồn xác thực.",
              tone: "info",
            });
          } else {
            void saveSideReply(lastAgent.text, lastAgent.id);
          }
        }
        return;
      }
      if (compiled.kind === "error") {
        emitWebToast({ message: compiled.message, tone: "error" });
        return;
      }

      const isFreeformAgentSlash = CHAT_ONLY_SLASH_RE.test(prompt);
      const wantsCite = Boolean(
        !opts?.forceChat &&
          (opts?.forceCite || compiled.cite || (citeMode && !compiled.research && !isFreeformAgentSlash)),
      );
      if (wantsCite) {
        historyRef.current?.abort();
        historyRef.current = null;
        await runCitedAsk({
          question: compiled.wirePrompt,
          displayPrompt: compiled.displayPrompt,
          mentions: opts?.mentions,
          explicitDocuments: opts?.citedDocuments,
          explicitMeetingIds: opts?.citedMeetingIds,
        });
        return;
      }

      historyRef.current?.abort();
      historyRef.current = null;

      const mentionCtx = compileMentionContext(opts?.mentions ?? []);
      const wirePrompt = [compiled.wirePrompt, mentionCtx.contextBlock].filter(Boolean).join("\n\n");

      onSideTabChange("ask");
      const priorTurnCount = messagesRef.current.length;
      const userId = `u-${Date.now()}`;
      const agentId = `a-${Date.now() + 1}`;
      writeScopedSession(scope, sessionRef.current);
      setMessages((prev) => [
        ...prev,
        {
          id: userId,
          role: "user",
          text: compiled.displayPrompt,
          mentions: opts?.mentions?.length ? opts.mentions : undefined,
        },
        { id: agentId, role: "agent", text: "", ops: [] },
      ]);
      setDraft("");
      setMentionedItems([]);
      closePickers();

      const activeContext = meeting
        ? {
            kind: "meeting" as const,
            meeting_id: meeting.id,
            platform: meeting.platform === "Google Meet" ? "google_meet" : meeting.platform.toLowerCase(),
            native_id: meeting.native_id || meeting.id,
            status: meeting.live_status,
            title: meeting.title_custom || meeting.title,
            ...(meeting.scheduled_at ? { scheduled_at: meeting.scheduled_at } : {}),
            ...(meeting.workspace_id ? { workspace_id: meeting.workspace_id } : {}),
          }
        : { kind: "meeting" as const, meeting_id: meetingId, native_id: meetingId };
      const tabKind = meeting && meetingPhase(meeting) === "prep" ? "meetingPrep" : "meeting";
      const effectiveIncludeSchedule = includeSchedule || mentionCtx.includeSchedule;

      await runSideChatStream({
        scopeKey: scope,
        session: sessionRef.current,
        agentId,
        prompt: wirePrompt,
        displayPrompt: compiled.displayPrompt,
        active: activeContext,
        research: compiled.research || undefined,
        priorTurnCount,
        context: {
          tz,
          surface: { list: "meetings", tab: { kind: tabKind } },
          focus: activeContext,
          ...(effectiveIncludeSchedule ? { include: { schedule: true } } : {}),
        },
      });
    },
    [
      citeMode,
      closePickers,
      includeSchedule,
      meeting,
      meetingId,
      meetingsOnly,
      onSideTabChange,
      runCitedAsk,
      runSideChatStream,
      saveSideReply,
      scope,
      startNewChat,
      toggleCiteMode,
    ],
  );

  useEffect(() => {
    if (!pendingPrompt) return;
    const text = pendingPrompt;
    onConsumePendingPrompt();
    void sendPrompt(text);
  }, [pendingPrompt, onConsumePendingPrompt, sendPrompt]);

  const copyReply = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      emitWebToast("Copied response to clipboard");
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
    } catch {
      /* ignore clipboard error */
    }
  };

  const submitSide = useCallback(() => {
    const trimmed = draft.trim();
    if (!trimmed || busy || meetingsOnly) return;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const precheck = compileSlashPrompt(trimmed, {
      tz,
      meetingTitle: meeting?.title_custom || meeting?.title,
    });
    if (precheck.kind === "error") {
      emitWebToast({ message: precheck.message, tone: "error" });
      return;
    }
    const text = draft;
    const activeMentions = mentionedItems;
    if (precheck.kind === "instant") {
      setDraft("");
      closePickers();
      void sendPrompt(text);
      return;
    }
    void sendPrompt(text, { mentions: activeMentions });
  }, [busy, closePickers, draft, meeting?.title, meeting?.title_custom, meetingsOnly, mentionedItems, sendPrompt]);

  submitRef.current = submitSide;
  instantSlashRef.current = (cmd) => {
    void sendPrompt(cmd.command);
  };

  const handleSubmit = (e?: FormEvent) => {
    e?.preventDefault();
    submitSide();
  };

  const projectedLines = useMemo(() => {
    const groups = language !== "vi" ? (translationSnapshot?.groups ?? []) : [];
    return projectTranslationGroups(lines, groups);
  }, [lines, language, translationSnapshot?.groups]);

  // Interleave transcript turns and Voice Agent TTS ("TINA Agent") replies chronologically
  const timelineItems = useMemo<TimelineItem[]>(() => {
    const needle = transcriptQuery.trim().toLowerCase();
    const tracker = trackerFilter.trim().toLowerCase();
    const items: TimelineItem[] = [];

    if (!tinaOnly) {
      if (showProcessed && language === "vi" && processedNotes.length > 0) {
        processedNotes
          .filter((n) => !n.withdrawn)
          .forEach((n, index) => {
            const speaker = (n.speaker || "Speaker").trim();
            const text = n.text || "";
            if (speakerFilter && speaker !== speakerFilter) return;
            if (questionsOnly && !text.includes("?")) return;
            if (tracker && !text.toLowerCase().includes(tracker)) return;
            if (needle && !`${speaker} ${n.chapter || ""} ${text}`.toLowerCase().includes(needle)) return;
            const noteMs = n.tsMs ?? (typeof n.t === "number" ? n.t * 1000 : undefined);
            items.push({
              kind: "segment",
              key: n.id || `note-${index}`,
              sortMs: normalizeSortMs(noteMs, meetingStartMs, index),
              order: index,
              segmentId: n.id,
              memberIds: n.id ? [n.id] : [],
              speaker: n.speaker || n.chapter || "Notes",
              time: n.t != null ? formatEpochShort(n.t) : "",
              primaryText: text,
              secondaryText: "",
              isDraft: false,
              playable: false,
            });
          });
      } else {
        projectedLines.forEach((seg, index) => {
          const speaker = (seg.speaker || "Speaker").trim();
          const combined = `${speaker} ${seg.text} ${seg.translation?.text || ""}`.toLowerCase();
          if (speakerFilter && speaker !== speakerFilter) return;
          if (questionsOnly && !seg.text.includes("?")) return;
          if (tracker && !combined.includes(tracker)) return;
          if (needle && !combined.includes(needle)) return;
          const isDraft = seg.completed === false;
          const translated = isDraft ? "" : (seg.translation?.text || "");
          const primaryText = language === "en" && translated ? translated : seg.text;
          const secondaryText = language === "bilingual" && translated ? translated : "";
          const memberIds = seg.translation?.memberIds ?? (seg.id ? [seg.id] : []);
          const playableId = memberIds.find((id) => playableSegmentIds.has(id)) ?? seg.id;
          items.push({
            kind: "segment",
            key: seg.id || `seg-${index}`,
            sortMs: normalizeSortMs(seg.tsMs, meetingStartMs, index),
            order: index,
            segmentId: playableId,
            memberIds,
            speaker: seg.speaker || "Speaker",
            time: seg.t || "",
            primaryText,
            secondaryText,
            isDraft,
            playable: !isDraft && !!playableId && playableSegmentIds.has(playableId),
          });
        });
      }
    }

    // Interleave Voice Agent TTS ("TINA Agent") replies by created_at_ms
    const includeReplies = tinaOnly || (!speakerFilter && !questionsOnly);
    if (includeReplies) {
      voiceReplies.forEach((reply, idx) => {
        const partial = reply.state === "stopped" && reply.played_text != null;
        const displayText = partial
          ? reply.played_text || "Chưa có câu nào được phát trọn vẹn."
          : reply.text;
        const haystack = `tina agent tina trả lời ${displayText}`.toLowerCase();
        if (tracker && !haystack.includes(tracker)) return;
        if (needle && !haystack.includes(needle)) return;
        items.push({
          kind: "voice-reply",
          key: `voice-${reply.request_id}`,
          sortMs: Number.isFinite(reply.created_at_ms) ? reply.created_at_ms : Number.MAX_SAFE_INTEGER,
          order: 100_000 + idx,
          reply,
          displayText,
          partial,
        });
      });
    }

    items.sort((a, b) => a.sortMs - b.sortMs || a.order - b.order);
    return items;
  }, [
    language,
    meetingStartMs,
    playableSegmentIds,
    processedNotes,
    projectedLines,
    questionsOnly,
    showProcessed,
    speakerFilter,
    tinaOnly,
    trackerFilter,
    transcriptQuery,
    voiceReplies,
  ]);

  const lastTimelineItem = timelineItems[timelineItems.length - 1];
  const lastTimelineTail =
    lastTimelineItem?.kind === "segment"
      ? `${lastTimelineItem.key}:${lastTimelineItem.primaryText.length}:${lastTimelineItem.isDraft ? "d" : "f"}`
      : lastTimelineItem?.key ?? "";

  useEffect(() => {
    if (!isLive || sideTab !== "transcript" || !followingRef.current) return;
    const el = transcriptRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [timelineItems.length, lastTimelineTail, isLive, sideTab]);

  const effectiveTab = meetingsOnly ? "transcript" : sideTab;
  const voiceApiBase = `/api/meetings/${encodeURIComponent(meetingId)}/voice-assistant`;
  const totalBadgeCount = lines.length + voiceReplies.length;
  const latestVoiceReply = voiceReplies[voiceReplies.length - 1];
  const voiceOrbState: VoiceOrbState =
    latestVoiceReply?.state === "started"
      ? "speak"
      : latestVoiceReply?.state === "queued"
        ? "think"
        : isLive
          ? "listen"
          : "idle";
  const toggleHighlightKey = useCallback((key: string) => {
    setHighlightedKeys((cur) => ({ ...cur, [key]: !cur[key] }));
  }, []);

  return (
    <aside
      className={`${styles.sidePanel} ${expanded ? styles.sidePanelExpanded : ""}`}
      style={hidden ? { display: "none" } : undefined}
      aria-hidden={hidden || undefined}
      data-expanded={expanded ? "true" : "false"}
      aria-label="Ask Tina and Transcript"
    >
      <div className={styles.sideTabs} style={{ padding: "8px 12px", gap: 8, alignItems: "center" }}>
        <LucianSlidingTabs
          ariaLabel="Meeting side panel"
          value={effectiveTab}
          onChange={(next) => onSideTabChange(next)}
          tabs={[
            ...(!meetingsOnly
              ? [
                  {
                    id: "ask" as const,
                    label: "Ask Tina",
                    icon: (
                      <span className={styles.tinaOrb} aria-hidden="true">
                        <WebIcon name="tinaAsk" size={11} />
                      </span>
                    ),
                  },
                ]
              : []),
            {
              id: "transcript" as const,
              label: "Transcript",
              count: totalBadgeCount,
            },
          ]}
        />

        <div className={styles.sideHeaderActions}>
          {!meetingsOnly && effectiveTab === "ask" && (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label="Start a new chat"
              title="Start a new chat"
              disabled={messages.length === 0 && !busy}
              onClick={startNewChat}
            >
              <WebIcon name="refresh" size={14} />
            </button>
          )}
          {onToggleExpand && (
            <button
              type="button"
              className={`${styles.iconBtn} ${expanded ? styles.iconBtnActive : ""}`}
              aria-label={expanded ? "Collapse Ask Tina and Transcript" : "Expand Ask Tina and Transcript"}
              aria-pressed={expanded}
              title={expanded ? "Restore split view (Esc)" : "Expand Ask Tina & Transcript"}
              onClick={onToggleExpand}
            >
              <WebIcon name={expanded ? "minimize" : "maximize"} size={15} />
            </button>
          )}
        </div>
      </div>

      {effectiveTab === "ask" && !meetingsOnly ? (
        (() => {
          const pinnedAnswer = pinnedAnswerId
            ? savedCitedAnswers.find((a) => a.id === pinnedAnswerId) ?? null
            : null;
          const historyCitedAnswers = savedCitedAnswers.filter(
            (a) => a.id !== pinnedAnswer?.id && !messages.some((m) => m.citedAnswer?.id === a.id),
          );
          const extraMeetingCount = mentionedItems.filter(
            (m) => m.kind === "meeting" && m.meetingId && String(m.meetingId) !== meetingId,
          ).length;

          return (
            <>
              <div className={styles.sideBody}>
                {pinnedAnswer && (
                  <div className={`${styles.chatBubble} ${styles.chatBubbleAgent}`}>
                    <div className={styles.bubbleHead}>
                      <span className={styles.tinaOrb} aria-hidden="true">
                        <WebIcon name="tinaAsk" size={10} />
                      </span>
                      <span>Tina AI · Wiki Citation</span>
                    </div>
                    <div className={styles.bubbleBody}>
                      <CitedAnswerBlock
                        meetingId={meetingId}
                        answer={pinnedAnswer}
                        verified={knowledgeVerified}
                        showQuestion
                        highlight
                        busy={busy}
                        onDismiss={dismissPinnedAnswer}
                        onInspectCitation={(ans, cit) => void inspectCitation(ans, cit)}
                        onAnswerUpdated={syncCitedAnswerIntoState}
                        onRetry={() =>
                          void sendPrompt(pinnedAnswer.question, {
                            forceCite: true,
                            citedDocuments: retryDocumentsForAnswer(pinnedAnswer),
                            citedMeetingIds: pinnedAnswer.meeting_ids ?? [],
                          })
                        }
                      />
                    </div>
                  </div>
                )}

                {pinnedAnswerId && !pinnedAnswer && knowledgeError && (
                  <div role="alert" className={styles.bubbleError}>
                    <WebIcon name="alertTriangle" size={14} />
                    <span className={styles.bubbleErrorText}>{knowledgeError}</span>
                    <button
                      type="button"
                      className={styles.bubbleRetryBtn}
                      onClick={() => void loadKnowledgeSnapshot(pinnedAnswerId, { reportError: true })}
                    >
                      <WebIcon name="refresh" size={11} />
                      <span>Tải lại</span>
                    </button>
                  </div>
                )}

                {historyCitedAnswers.length > 0 && (
                  <div className={styles.citedHistoryWrap}>
                    <button
                      type="button"
                      className={styles.citedHistoryToggle}
                      aria-expanded={showSavedCited}
                      onClick={() => setShowSavedCited((v) => !v)}
                    >
                      <WebIcon name="shield" size={12} />
                      <span>Nguồn trích dẫn đã lưu ({historyCitedAnswers.length})</span>
                      <WebIcon name={showSavedCited ? "chevronDown" : "chevronRight"} size={12} />
                    </button>
                    {showSavedCited && (
                      <div className={styles.citedHistoryList}>
                        {historyCitedAnswers.map((ans) => (
                          <CitedAnswerBlock
                            key={ans.id}
                            meetingId={meetingId}
                            answer={ans}
                            verified={knowledgeVerified}
                            showQuestion
                            busy={busy}
                            onInspectCitation={(target, cit) => void inspectCitation(target, cit)}
                            onAnswerUpdated={syncCitedAnswerIntoState}
                            onRetry={() =>
                              void sendPrompt(ans.question, {
                                forceCite: true,
                                citedDocuments: retryDocumentsForAnswer(ans),
                                citedMeetingIds: ans.meeting_ids ?? [],
                              })
                            }
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {messages.length === 0 ? (
                  !pinnedAnswer && (
                    <>
                      <div className={styles.askHero}>
                        <span className={styles.askHeroIcon} aria-hidden="true">
                          <WebIcon name={citeMode ? "shield" : "sparkleSmall"} size={22} />
                        </span>
                        <h2>Hi {firstName}!</h2>
                        <p>
                          {citeMode
                            ? "Hỏi đáp kèm trích dẫn nguồn & nghe lại audio gốc"
                            : "Ask anything about this meeting"}
                        </p>
                      </div>

                      <div className={styles.starterList}>
                        {(citeMode ? CITED_STARTERS : STARTERS).map((starter) => (
                          <button
                            key={starter}
                            type="button"
                            className={styles.starterBtn}
                            onClick={() => void sendPrompt(starter)}
                          >
                            {starter}
                          </button>
                        ))}
                      </div>

                      <div className={styles.skillChips}>
                        {QUICK_CHIPS.map((chip) => (
                          <button
                            key={chip.label}
                            type="button"
                            className={styles.skillChip}
                            onClick={() => void sendPrompt(chip.prompt, { forceChat: true })}
                          >
                            <WebIcon name="sparkleSmall" size={13} />
                            <span>{chip.label}</span>
                          </button>
                        ))}
                      </div>
                    </>
                  )
                ) : (
                  <div className={styles.chatList}>
                    {messages.map((msg, idx) => {
                      const isStreamingThis = busy && msg.role === "agent" && idx === messages.length - 1;
                      const retryPrevious = () => {
                        if (busy) return;
                        if (msg.citedRequest) {
                          void sendPrompt(msg.citedRequest.question, {
                            mentions: msg.citedRequest.mentions,
                            forceCite: true,
                            citedDocuments: msg.citedRequest.documents,
                            citedMeetingIds: msg.citedRequest.meetingIds,
                          });
                          return;
                        }
                        for (let i = idx - 1; i >= 0; i--) {
                          const userMsg = messages[i];
                          if (userMsg?.role === "user") {
                            void sendPrompt(userMsg.text, { mentions: userMsg.mentions });
                            return;
                          }
                        }
                      };

                      if (msg.role === "user") {
                        return (
                          <div key={msg.id} className={`${styles.chatBubble} ${styles.chatBubbleUser}`}>
                            <div>{msg.text}</div>
                          </div>
                        );
                      }

                      return (
                        <div key={msg.id} className={`${styles.chatBubble} ${styles.chatBubbleAgent}`}>
                          <div className={styles.bubbleHead}>
                            <span className={styles.tinaOrb} aria-hidden="true">
                              <WebIcon name="tinaAsk" size={10} />
                            </span>
                            <span>{msg.citedAnswer ? "Tina AI · Cited" : "Tina AI"}</span>
                          </div>

                          <div className={styles.bubbleBody}>
                            {msg.ops && msg.ops.length > 0 && (
                              <AgentActivitySteps
                                ops={msg.ops}
                                streaming={isStreamingThis && !msg.text && !msg.citedAnswer}
                                compact
                              />
                            )}

                            {msg.citedAnswer ? (
                              <CitedAnswerBlock
                                meetingId={meetingId}
                                answer={msg.citedAnswer}
                                verified={knowledgeVerified}
                                busy={busy}
                                onInspectCitation={(ans, cit) => void inspectCitation(ans, cit)}
                                onAnswerUpdated={syncCitedAnswerIntoState}
                                onRetry={retryPrevious}
                              />
                            ) : msg.text ? (
                              <div className={styles.bubbleProse}>
                                <Markdown>{msg.text}</Markdown>
                              </div>
                            ) : isStreamingThis && !msg.error && !(msg.ops && msg.ops.length > 0) ? (
                              <LucianThinkingText
                                compact
                                label={
                                  phase === "reconnecting"
                                    ? "Reconnecting…"
                                    : phase === "stalled"
                                      ? "Resuming stream…"
                                      : phase === "connecting"
                                        ? "Reading meeting context…"
                                        : "Thinking…"
                                }
                                lines={[
                                  meeting?.title_custom || meeting?.title
                                    ? `Grounded on ${meeting.title_custom || meeting.title}`
                                    : "Reviewing meeting transcript",
                                  "Checking decisions, speakers & linked notes",
                                ]}
                              />
                            ) : msg.stopped && !msg.error && !(msg.ops && msg.ops.length > 0) ? (
                              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: "var(--tw-text-3)" }}>
                                <span>Response stopped.</span>
                                {!busy && (
                                  <button type="button" className={styles.bubbleRetryBtn} onClick={retryPrevious}>
                                    <WebIcon name="refresh" size={11} />
                                    <span>Retry</span>
                                  </button>
                                )}
                              </div>
                            ) : null}

                            {msg.error && (
                              <div role="alert" className={styles.bubbleError} style={msg.text ? { marginTop: 8 } : undefined}>
                                <WebIcon name="alertTriangle" size={14} />
                                <span className={styles.bubbleErrorText}>{msg.error}</span>
                                {!busy && (
                                  <button type="button" className={styles.bubbleRetryBtn} onClick={retryPrevious}>
                                    <WebIcon name="refresh" size={11} />
                                    <span>Retry</span>
                                  </button>
                                )}
                              </div>
                            )}

                            {!msg.citedAnswer && msg.text && !isStreamingThis && (
                              <div className={styles.bubbleActions}>
                                <button
                                  type="button"
                                  className={styles.bubbleActBtn}
                                  onClick={() => void copyReply(msg.id, msg.text)}
                                >
                                  <WebIcon name={copiedId === msg.id ? "check" : "copy"} size={12} />
                                  <span>{copiedId === msg.id ? "Copied" : "Copy"}</span>
                                </button>
                                <button
                                  type="button"
                                  className={styles.bubbleActBtn}
                                  aria-label="Save response to Knowledge"
                                  title="Save response as a Knowledge page"
                                  disabled={Boolean(savingIds[msg.id])}
                                  onClick={() => void saveSideReply(msg.text, msg.id)}
                                >
                                  <WebIcon name={savedId === msg.id ? "check" : "fileText"} size={12} />
                                  <span>
                                    {savingIds[msg.id] ? "Saving…" : savedId === msg.id ? "Saved" : "Save"}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className={styles.bubbleActBtn}
                                  aria-label="Retry response"
                                  disabled={busy}
                                  onClick={retryPrevious}
                                >
                                  <WebIcon name="refresh" size={12} />
                                  <span>Retry</span>
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    <div ref={chatEndRef} />
                  </div>
                )}
              </div>

              <div className={styles.sideFoot}>
                {citeMode && (
                  <div className={styles.citeScopeBar} role="region" aria-label="Phạm vi trích dẫn nguồn">
                    <div className={styles.citeScopeHint}>
                      <WebIcon name="shield" size={11} />
                      <span>
                        Trích nguồn &amp; audio gốc · gõ <code>@</code> để chọn thêm tối đa {MAX_CITED_EXTRA_MEETINGS} cuộc họp
                        {extraMeetingCount > 0 ? ` (${Math.min(extraMeetingCount, MAX_CITED_EXTRA_MEETINGS)}/${MAX_CITED_EXTRA_MEETINGS})` : ""}
                      </span>
                    </div>
                    {linkedDocs.length > 0 && (
                      <div className={styles.citeScopeDocs}>
                        {linkedDocs.map((doc) => {
                          const active = selectedLinkedDocs.includes(doc.path);
                          return (
                            <button
                              key={doc.path}
                              type="button"
                              className={`${styles.citeScopeChip} ${active ? styles.citeScopeChipActive : ""}`}
                              aria-pressed={active}
                              onClick={() =>
                                setSelectedLinkedDocs((cur) =>
                                  cur.includes(doc.path) ? cur.filter((p) => p !== doc.path) : [...cur, doc.path],
                                )
                              }
                            >
                              <WebIcon name="fileText" size={10} />
                              <span>{doc.title || doc.path}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                <form className={styles.composer} onSubmit={handleSubmit}>
                  <LucianMentionPopover
                    open={pickers.mentionOpen}
                    listboxId={pickers.mentionListboxId}
                    query={pickers.mentionMatch?.query ?? ""}
                    items={pickers.filteredMentions}
                    activeIndex={pickers.mentionActiveIdx}
                    onHoverIndex={pickers.setMentionActiveIdx}
                    onPick={pickers.pickMention}
                  />
                  <LucianSlashPopover
                    open={pickers.slashOpen}
                    listboxId={pickers.slashListboxId}
                    items={pickers.filteredSlashCommands}
                    activeIndex={pickers.slashActiveIdx}
                    onHoverIndex={pickers.setSlashActiveIdx}
                    onPick={pickers.pickSlashCommand}
                  />
                  <LucianMentionChips
                    mentions={mentionedItems}
                    onRemove={pickers.removeMentionChip}
                  />
                  <textarea
                    ref={draftInputRef}
                    value={draft}
                    onChange={(e) => {
                      const next = e.target.value;
                      setDraft(next);
                      pickers.syncPickers(next, e.target.selectionStart ?? next.length);
                    }}
                    onClick={(e) => pickers.syncPickers(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
                    onKeyUp={(e) => {
                      if (/^(ArrowLeft|ArrowRight|Home|End)$/.test(e.key)) {
                        pickers.syncPickers(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
                      }
                    }}
                    onBlur={pickers.handleBlur}
                    placeholder={
                      citeMode
                        ? "Hỏi kèm trích dẫn nguồn & audio gốc… (@ thêm cuộc họp/tài liệu)"
                        : "Ask about this meeting… (@ mention, / commands)"
                    }
                    role="combobox"
                    aria-label="Ask Tina about this meeting"
                    aria-autocomplete="list"
                    aria-expanded={pickers.mentionOpen || pickers.slashOpen}
                    aria-controls={
                      pickers.mentionOpen
                        ? pickers.mentionListboxId
                        : pickers.slashOpen
                          ? pickers.slashListboxId
                          : undefined
                    }
                    aria-activedescendant={pickers.activeDescendantId}
                    disabled={busy}
                    onKeyDown={pickers.handleKeyDown}
                  />
                  <div className={styles.composerBar}>
                    <div className={styles.composerTools}>
                      <LucianMentionTriggerButton
                        onClick={pickers.triggerMention}
                        disabled={busy}
                        expanded={pickers.mentionOpen}
                      />
                      <LucianSlashTriggerButton
                        onClick={pickers.triggerSlash}
                        disabled={busy}
                        expanded={pickers.slashOpen}
                      />
                      <button
                        type="button"
                        className={`${styles.composerCiteBtn} ${citeMode ? styles.composerCiteBtnActive : ""}`}
                        aria-pressed={citeMode}
                        title="Hỏi đáp trích dẫn nguồn transcript, nghe audio gốc & lưu Wiki (/cite)"
                        disabled={busy}
                        onClick={toggleCiteMode}
                      >
                        <WebIcon name="shield" size={12} />
                        <span>{citeMode ? "Trích nguồn · Bật" : "Trích nguồn"}</span>
                      </button>
                      {includeSchedule && !mentionedItems.some((m) => m.kind === "schedule") && (
                        <button
                          type="button"
                          className={styles.composerSchedBadge}
                          title="Today's schedule attached (click to remove)"
                          onClick={() => {
                            setIncludeSchedule(false);
                            setMentionedItems((prev) => prev.filter((m) => m.kind !== "schedule"));
                          }}
                        >
                          <span>Today</span>
                          <span aria-hidden="true">×</span>
                        </button>
                      )}
                    </div>
                    {busy ? (
                      <button
                        type="button"
                        className={styles.stopBtn}
                        aria-label="Stop generating"
                        onClick={() => {
                          inflightRef.current = null;
                          writeScopedInflightTurn(scope, null);
                          abortRef.current?.abort();
                        }}
                      >
                        <WebIcon name="stop" size={11} />
                        <span>Stop</span>
                      </button>
                    ) : (
                      <button
                        type="submit"
                        className={styles.sendBtn}
                        disabled={!draft.trim()}
                        aria-label="Send question"
                      >
                        <WebIcon name="sendUp" size={14} />
                      </button>
                    )}
                  </div>
                </form>
              </div>
            </>
          );
        })()
      ) : (
        <>
          <div className={styles.transcriptControls}>
            <div className={styles.searchBox}>
              <WebIcon name="search" size={14} />
              <input
                type="search"
                aria-label="Search transcript"
                placeholder="Search transcript or TINA Agent…"
                value={transcriptQuery}
                onChange={(e) => setTranscriptQuery(e.target.value)}
              />
            </div>

            {(isLive || voiceReplies.length > 0) && (
              <div className={styles.voiceOrbStrip}>
                <LucianVoiceOrb
                  state={voiceOrbState}
                  size={34}
                  label={
                    voiceOrbState === "speak"
                      ? "TINA đang đọc câu trả lời…"
                      : voiceOrbState === "think"
                        ? "Đang chuẩn bị phản hồi thoại…"
                        : voiceOrbState === "listen"
                          ? "Đang lắng nghe “Tina ơi”"
                          : `Voice Agent · ${voiceReplies.length} replies`
                  }
                  sublabel={
                    voiceReplies.length > 0
                      ? tinaOnly
                        ? "Showing Voice Agent replies"
                        : "Tap orb to filter voice replies"
                      : "Say “Tina ơi” in the meeting"
                  }
                  onClick={() => {
                    if (voiceReplies.length > 0) setTinaOnly((v) => !v);
                  }}
                />
              </div>
            )}

            <div className={styles.transcriptMetaRow}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                {voiceReplies.length > 0 && (
                  <button
                    type="button"
                    className={`${styles.ghostBtn} ${tinaOnly ? styles.ghostBtnActive : ""}`}
                    style={{ minHeight: 26, padding: "0 8px", fontSize: 12 }}
                    aria-pressed={tinaOnly}
                    onClick={() => setTinaOnly((v) => !v)}
                  >
                    <WebIcon name="mic" size={12} />
                    <span>TINA Agent ({voiceReplies.length})</span>
                  </button>
                )}
                {speakerFilter && (
                  <button type="button" className={styles.activeFilterPill} onClick={onClearSpeaker}>
                    <span>{speakerFilter}</span>
                    <WebIcon name="close" size={12} />
                  </button>
                )}
                {questionsOnly && (
                  <button type="button" className={styles.activeFilterPill} onClick={onClearQuestions}>
                    <span>Questions</span>
                    <WebIcon name="close" size={12} />
                  </button>
                )}
                {trackerFilter && (
                  <button type="button" className={styles.activeFilterPill} onClick={onClearTracker}>
                    <span>#{trackerFilter}</span>
                    <WebIcon name="close" size={12} />
                  </button>
                )}
              </div>

              {processedNotes.length > 0 && language === "vi" && !tinaOnly && (
                <button
                  type="button"
                  className={`${styles.ghostBtn} ${showProcessed ? styles.ghostBtnActive : ""}`}
                  style={{ minHeight: 26, padding: "0 8px", fontSize: 12 }}
                  aria-pressed={showProcessed}
                  onClick={() => setShowProcessed((v) => !v)}
                >
                  {showProcessed ? "Processed view" : "Original ASR"}
                </button>
              )}

              {showLatest && isLive && (
                <button
                  type="button"
                  className={styles.ghostBtn}
                  style={{ minHeight: 26, padding: "0 8px", fontSize: 12 }}
                  onClick={() => {
                    followingRef.current = true;
                    setShowLatest(false);
                    if (transcriptRef.current) transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
                  }}
                >
                  Latest ↓
                </button>
              )}
            </div>

            {language !== "vi" && (translationError || translationSnapshot) && (
              <div className={styles.translationNotice}>
                <span role="status">
                  {translationError
                    ? translationError
                    : translationSnapshot
                      ? `VI to EN: ${translationSnapshot.completed}/${translationSnapshot.total}`
                      : "Loading translation…"}
                </span>
                {(translationError || translationSnapshot?.status === "paused") && (
                  <button
                    type="button"
                    className={styles.ghostBtn}
                    style={{ minHeight: 24, padding: "0 8px", fontSize: 11.5 }}
                    onClick={onRetryTranslation}
                  >
                    Retry
                  </button>
                )}
              </div>
            )}
          </div>

          <div
            className={styles.transcriptScroll}
            ref={transcriptRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              const atBottom = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
              followingRef.current = atBottom;
              setShowLatest(!atBottom);
            }}
          >
            <LucianSelectionTooltip
              containerRef={transcriptRef}
              onAskQuote={
                meetingsOnly
                  ? undefined
                  : (quote) => {
                      void sendPrompt(`Explain and follow up on this quote from the meeting: "${quote}"`);
                    }
              }
              onToggleHighlight={toggleHighlightKey}
            />
            {timelineItems.length === 0 ? (
              <div className={styles.transcriptEmpty}>
                {transcriptQuery || speakerFilter || questionsOnly || trackerFilter || tinaOnly
                  ? "No transcript lines match the current filters."
                  : isLive
                    ? "Waiting for live transcript segments…"
                    : "No transcript is available for this meeting yet."}
              </div>
            ) : (
              timelineItems.map((item) => {
                if (item.kind === "voice-reply") {
                  const { reply, displayText, partial } = item;
                  const stateLabel = VOICE_STATE_LABEL[reply.state] || "Chưa xác nhận";
                  const kindLabel = reply.answer_kind ? VOICE_KIND_LABEL[reply.answer_kind] : "";
                  const safeLinks = (reply.links ?? []).filter((link) => /^https?:\/\//i.test(link.url));
                  const sourcesOpen = openSourceReplyId === reply.request_id;
                  const playbackWarning = partial
                    ? "Chỉ hiển thị các câu đã phát trọn vẹn."
                    : ["stopped", "failed", "unconfirmed"].includes(reply.state)
                      ? "TINA có thể chưa đọc hết nội dung này."
                      : "";

                  return (
                    <article
                      key={item.key}
                      data-quote-key={item.key}
                      aria-label="TINA Agent"
                      className={styles.voiceReplyRow}
                    >
                      <header className={styles.voiceReplyHead}>
                        <span className={styles.voiceReplyName}>
                          <span className={styles.tinaOrb} aria-hidden="true">
                            <WebIcon name="mic" size={11} />
                          </span>
                          <span>TINA Agent</span>
                        </span>
                        <span role="status" className={styles.voiceReplyMeta}>
                          {stateLabel}
                        </span>
                        {kindLabel && <span className={styles.voiceReplyMeta}>{kindLabel}</span>}
                        {Number.isFinite(reply.created_at_ms) && (
                          <time
                            dateTime={new Date(reply.created_at_ms).toISOString()}
                            className={styles.voiceReplyTime}
                          >
                            {formatTimeMs(reply.created_at_ms)}
                          </time>
                        )}
                      </header>

                      <LucianReadAloud
                        text={displayText}
                        textClassName={styles.voiceReplyText}
                        showControls={!(partial && !reply.played_text?.trim())}
                        audioUrl={
                          partial && !reply.played_text?.trim()
                            ? undefined
                            : `${voiceApiBase}/audio/${encodeURIComponent(reply.request_id)}`
                        }
                        highlighted={Boolean(highlightedKeys[item.key])}
                      />

                      {safeLinks.length > 0 && (
                        <div className={styles.voiceReplyLinks}>
                          {safeLinks.map((link) => (
                            <a
                              key={link.url}
                              href={link.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={styles.voiceReplyLink}
                            >
                              {link.title}
                            </a>
                          ))}
                        </div>
                      )}

                      {(reply.source_count || playbackWarning) && (
                        <div className={styles.voiceReplyFooter}>
                          {!!reply.source_count && (
                            <button
                              type="button"
                              className={styles.voiceSourceBtn}
                              aria-expanded={sourcesOpen}
                              onClick={() =>
                                setOpenSourceReplyId((cur) => (cur === reply.request_id ? null : reply.request_id))
                              }
                            >
                              <span>{sourcesOpen ? "Ẩn nguồn" : `Nguồn (${reply.source_count})`}</span>
                            </button>
                          )}
                          {playbackWarning && <p className={styles.voiceReplyNote}>{playbackWarning}</p>}
                        </div>
                      )}

                      {sourcesOpen && (
                        <VoiceReplySources
                          key={`${meetingId}:${reply.request_id}`}
                          base={voiceApiBase}
                          requestId={reply.request_id}
                        />
                      )}
                    </article>
                  );
                }

                const isActive =
                  !!activeSegmentId &&
                  (item.segmentId === activeSegmentId || item.memberIds.includes(activeSegmentId));
                const displayPrimary =
                  item.isDraft && item.primaryText && !/(?:…|\.\.\.)$/.test(item.primaryText.trimEnd())
                    ? `${item.primaryText.trimEnd()}…`
                    : item.primaryText;
                const isRowHighlighted = Boolean(highlightedKeys[item.key]);
                const rowStartSec =
                  typeof meetingStartMs === "number" && Number.isFinite(meetingStartMs) && item.sortMs >= meetingStartMs
                    ? (item.sortMs - meetingStartMs) / 1000
                    : item.sortMs / 1000;
                const activeAudioProgress =
                  isActive && typeof audioVirtualSec === "number" && Number.isFinite(audioVirtualSec)
                    ? Math.max(0.05, Math.min(1, (audioVirtualSec - rowStartSec) / Math.max(2, displayPrimary.split(/\s+/).length * 0.42)))
                    : undefined;
                return (
                  <div
                    key={item.key}
                    data-quote-key={item.key}
                    data-segment-id={item.segmentId}
                    data-transcript-segments={JSON.stringify(item.memberIds)}
                    data-draft={item.isDraft ? "true" : "false"}
                    tabIndex={-1}
                    className={`${styles.transcriptRow} ${item.isDraft ? styles.transcriptRowDraft : ""} ${item.playable ? styles.transcriptRowClickable : ""} ${isActive ? styles.transcriptRowActive : ""}`}
                    onClick={() => {
                      const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
                      if (sel && !sel.isCollapsed) return;
                      if (item.playable && item.segmentId && onSegmentClick) {
                        onSegmentClick(item.segmentId);
                      }
                    }}
                  >
                    <div className={styles.transcriptRowHead}>
                      <span className={styles.transcriptSpeakerGroup}>
                        <span className={styles.transcriptSpeaker}>{item.speaker}</span>
                        {item.isDraft && (
                          <span className={styles.transcriptDraftBadge} role="status" aria-label="Live draft">
                            <span className={styles.transcriptDraftDot} aria-hidden="true" />
                            <span>Draft</span>
                          </span>
                        )}
                      </span>
                      {item.time && (
                        <button
                          type="button"
                          className={styles.transcriptTime}
                          disabled={!item.playable}
                          aria-label={`Jump to ${item.time}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (item.playable && item.segmentId && onSegmentClick) {
                              onSegmentClick(item.segmentId);
                            }
                          }}
                        >
                          {item.time}
                        </button>
                      )}
                    </div>
                    {activeAudioProgress !== undefined ? (
                      <LucianReadAloud
                        text={displayPrimary}
                        textClassName={`${styles.transcriptText} ${item.isDraft ? styles.transcriptTextDraft : ""}`}
                        showControls={false}
                        externalProgress={activeAudioProgress}
                        isExternallyPlaying={true}
                        highlighted={isRowHighlighted}
                      />
                    ) : (
                      <p
                        className={`${styles.transcriptText} ${item.isDraft ? styles.transcriptTextDraft : ""} u220-s ${isRowHighlighted ? "is-hl" : ""}`}
                      >
                        {displayPrimary}
                      </p>
                    )}
                    {item.secondaryText ? (
                      <p className={styles.transcriptTranslated}>{item.secondaryText}</p>
                    ) : item.isDraft && language !== "vi" ? (
                      <p className={styles.transcriptDraftHint}>Chờ đoạn nói hoàn tất…</p>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </>
      )}

      <CitedSourceDialog
        meetingId={meetingId}
        active={activeSourceModal}
        verified={knowledgeVerified}
        verifying={Boolean(activeSourceModal?.verifying)}
        onClose={() => {
          inspectSerialRef.current++;
          setActiveSourceModal(null);
        }}
        onJumpToSegment={
          onSegmentClick
            ? (segId) => {
                onSideTabChange("transcript");
                onSegmentClick(segId);
              }
            : undefined
        }
      />
    </aside>
  );
}
