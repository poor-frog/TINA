"use client";
/** MeetingSidePanel — Right column of MeetingDetailView with two underline tabs:
 *  1. Ask Tina: real streaming `/api/chat` grounded on this meeting, plus integrated
 *     source-cited Wiki Q&A (`Trích nguồn` / `/cite`, cross-meeting `@Meeting` mentions,
 *     clickable transcript audio citations, Save-to-Wiki staleness checks, and `?answer=` deep links).
 *  2. Transcript: real durable + live transcript chronologically interleaved with real
 *     Voice Agent TTS ("TINA Agent") replies from `/api/meetings/{id}/voice-assistant`
 *     (matching TINA Chrome Extension), with search, speaker/Smart Search/topic/TINA filters,
 *     bilingual VI/EN/Song ngữ translation, source citations, and audio sync. */
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { wikiAnswerIdFromSearch } from "../app/meetingRoute";
import { WebAvatar, resolveSpeakerAvatarImage, validGoogleAvatarUrl } from "./Avatar";
import { platformApiSlug } from "../surfaces/meetingId";
import { WebIcon } from "./Icons";
import { TinaPetAvatar, deriveTinaPetState } from "../ui-kit/TinaPetAvatar";
import { AgentActivitySteps } from "./AgentActivitySteps";
import { ChatAmbientGlow } from "./ChatAmbientGlow";
import { ToolStepGenUiCards } from "./TinaCopilotProvider";
import { CopilotFollowUpBar } from "./copilotSuggestions";
import { hasValidSources, SourcesBarDrawer, SourcesBarTrigger } from "./SourcesBar";
import { ResponseStoppedBanner } from "./ResponseStoppedBanner";
import { LucianThinkingText } from "./lucian/LucianThinkingText";
import { LucianToolApprovalCard } from "./lucian/LucianToolApprovalCard";
import { LucianSelectionTooltip } from "./lucian/LucianSelectionTooltip";
import { LucianVoiceOrb, type VoiceOrbState } from "./lucian/LucianVoiceOrb";
import { VOICE_ACTIVITY_TTL, voiceActivity, voiceActivityStatus, type VoiceActivity } from "../lib/voiceActivity";
import { LucianReadAloud } from "./lucian/LucianReadAloud";
import { LucianSlidingTabs } from "./lucian/LucianSlidingTabs";
import {
  LucianMentionPopover,
  LucianMentionTriggerButton,
  compileMentionContext,
  type MentionTarget,
} from "./lucian/LucianMentionPicker";
import { LucianMentionMirror } from "./lucian/LucianMentionMirror";
import {
  LucianSlashChip,
  LucianSlashPopover,
  LucianSlashTriggerButton,
  compileSlashPrompt,
  type SlashCommandDef,
  type SlashCommandId,
} from "./lucian/LucianSlashPicker";
import { useChatComposerPickers } from "./lucian/useChatComposerPickers";
import { buildMentionCatalog, saveReplyToKnowledge } from "./chatComposerUtils";
import {
  extractSessionTurns,
  hydrateHistoryTurnMeta,
  isInflightCompletedInHistory,
  meetingAskScope,
  readScopedInflightTurn,
  readScopedSession,
  writeScopedInflightTurn,
  writeScopedSession,
} from "./askSessionPersistence";
import { emitWebToast } from "./lucian/webToast";
import { ChatMarkdown } from "./openui/ChatMarkdown";
import { openuiToMarkdown } from "./openui/openuiGuard";
import { stripContextBlocks } from "../surfaces/chat";
import { sessionHistory } from "../surfaces/sessionsApi";
import { listWorkspaceTree } from "../surfaces/workspaceApi";
import type { ChatSource, ChatUsage, ToolStepRecord } from "../surfaces/chatStream";
import { useResumableChatStream } from "./useResumableChatStream";
import { VoiceReplySources } from "../surfaces/VoiceReplySources";
import type { MeetingWikiCitation } from "../surfaces/meetingWikiSource";
import { CitedAnswerBlock, CitedSourceDialog } from "./CitedAnswerBlock";
import {
  MAX_CITED_EXTRA_MEETINGS,
  askMeetingCitedQuestion,
  fetchCitedAnswerState,
  fetchMeetingKnowledgeSnapshot,
  isNumericMeetingId,
  MAX_CITED_TRANSCRIPT_SEGMENTS,
  TranscriptSelectionChangedError,
  type CitedTranscriptSegment,
  type CitedAnswerData,
  type LinkedKnowledgeDoc,
} from "./meetingKnowledgeClient";
import { meetingPhase, type MeetingMock, type TranscriptLine } from "../surfaces/meetingModel";
import type { ProcessedNoteDTO } from "../surfaces/liveMeetings";
import type { TranscriptLanguage, TranslationSnapshot } from "../canvas/MeetingTranslation";
import { projectOrGroupSegments, projectTranslationGroups } from "../canvas/translationGroups";
import type { ToolApprovalDecision, ToolApprovalState } from "../workbench/toolApproval";
import type { LiveNudge } from "./liveCoachingNudges";
import styles from "./meetingDetail.module.css";

const MEETING_SLASH_IDS: readonly SlashCommandId[] = [
  "recap",
  "coach",
  "clip",
  "prep",
  "tasks",
  "ui",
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
  queued: "Preparing audio",
  started: "Speaking",
  completed: "Spoken",
  stopped: "Stopped",
  failed: "Playback failed",
  unconfirmed: "Playback unconfirmed",
};

const VOICE_KIND_LABEL: Record<string, string> = {
  web: "Web",
  general: "General knowledge",
  assistant: "Assistant",
  meeting: "Meeting source",
};

interface SideMessage {
  id: string;
  role: "user" | "agent";
  text: string;
  thinking?: string;
  thinkingDurationSec?: number;
  ops?: string[];
  toolSteps?: ToolStepRecord[];
  sources?: ChatSource[];
  usage?: ChatUsage;
  model?: string;
  provider?: string;
  approvals?: ToolApprovalState[];
  error?: string;
  reviewTranscript?: boolean;
  stopped?: boolean;
  mentions?: MentionTarget[];
  citedAnswer?: CitedAnswerData;
  citedRequest?: {
    question: string;
    documents: string[];
    meetingIds: number[];
    transcriptSegments?: CitedTranscriptSegment[];
    mentions?: MentionTarget[];
  };
}

const STARTERS = [
  "What were the main topics?",
  "Identify the key decisions made.",
];

const CITED_STARTERS = [
  "What key decisions were finalized in this meeting?",
  "Who owns each action item and what are the deadlines?",
];

const QUICK_CHIPS = [
  { label: "Coach Me", prompt: "Analyze my speaking pace, clarity, and participation balance in this meeting and suggest concrete coaching tips." },
  { label: "Follow-up Email", prompt: "Draft a concise follow-up email summarizing the key decisions and next steps from this meeting." },
];

const CHAT_ONLY_SLASH_RE = /^\/(research|prep|brief|draft|routine|ui|council)(?:\s|$)/i;
const EMPTY_MENTION_CATALOG: MentionTarget[] = [];
const TRANSCRIPT_WINDOW_STEP = 200;
const NOOP_SUBSCRIBE = () => () => undefined;

export interface PlaybackClock {
  get: () => number | undefined;
  subscribe: (listener: () => void) => () => void;
}

export interface SegmentAudioSpan {
  virtualStartSec: number;
  virtualEndSec?: number;
  rawStartSec?: number;
  rawEndSec?: number;
}

const ActiveKaraokeText = memo(function ActiveKaraokeText({
  text,
  textClassName,
  rowStartSec,
  rowDurationSec,
  isPlaying,
  playbackClock,
  fallbackAudioVirtualSec,
  onSeekVirtualSec,
  highlighted,
}: {
  text: string;
  textClassName: string;
  rowStartSec: number;
  rowDurationSec: number;
  isPlaying: boolean;
  playbackClock?: PlaybackClock;
  fallbackAudioVirtualSec?: number;
  onSeekVirtualSec?: (seconds: number) => void;
  highlighted: boolean;
}) {
  const virtualSec = useSyncExternalStore(
    playbackClock ? playbackClock.subscribe : NOOP_SUBSCRIBE,
    () => (playbackClock ? playbackClock.get() : fallbackAudioVirtualSec),
    () => fallbackAudioVirtualSec,
  );
  // Render crisp full-contrast prose when paused or without a live audio clock so unread text is never dimmed.
  if (!isPlaying || typeof virtualSec !== "number" || !Number.isFinite(virtualSec)) {
    return (
      <p className={`${textClassName} u220-s ${highlighted ? "is-hl" : ""}`}>
        {text}
      </p>
    );
  }
  const safeDuration = Math.max(0.5, rowDurationSec);
  const progress = Math.max(0, Math.min(1, (virtualSec - rowStartSec) / safeDuration));
  return (
    <LucianReadAloud
      text={text}
      textClassName={textClassName}
      showControls={false}
      externalProgress={progress}
      isExternallyPlaying={isPlaying}
      onExternalWordSeek={
        onSeekVirtualSec
          ? (ratio) => onSeekVirtualSec(Math.max(0, rowStartSec + ratio * safeDuration))
          : undefined
      }
      highlighted={highlighted}
    />
  );
});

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
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds > 1_000_000_000) {
    const dt = new Date(seconds * 1000);
    if (!Number.isFinite(dt.getTime())) return "";
    return dt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  }
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0
    ? `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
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

type SegmentTimelineItem = {
  kind: "segment";
  key: string;
  sortMs: number;
  order: number;
  segmentId?: string;
  revision?: number;
  memberIds: string[];
  memberIdsJson: string;
  speaker: string;
  speakerId?: string;
  speakerAvatarUrl?: string;
  time: string;
  wallTime?: string;
  audioStartSec?: number;
  audioEndSec?: number;
  rawAudioStartSec?: number;
  rawAudioEndSec?: number;
  durationSec?: number;
  rawText: string;
  primaryText: string;
  secondaryText: string;
  hasTranslation?: boolean;
  isDraft: boolean;
  playable: boolean;
};

type TimelineItem =
  | SegmentTimelineItem
  | {
      kind: "voice-reply";
      key: string;
      sortMs: number;
      order: number;
      reply: MeetingVoiceReply;
      displayText: string;
      partial: boolean;
    };

const TranscriptSegmentRow = memo(function TranscriptSegmentRow({
  item,
  speakerAvatarImage,
  isActive,
  isJumped,
  isAudioPlaying,
  isRowHighlighted,
  meetingStartMs,
  language,
  playbackClock,
  audioVirtualSec,
  onSegmentClick,
  onSeekVirtualSec,
}: {
  item: SegmentTimelineItem;
  speakerAvatarImage?: string | null;
  isActive: boolean;
  isJumped: boolean;
  isAudioPlaying: boolean;
  isRowHighlighted: boolean;
  meetingStartMs?: number;
  language: TranscriptLanguage;
  playbackClock?: PlaybackClock;
  audioVirtualSec?: number;
  onSegmentClick?: (segmentId: string) => void;
  onSeekVirtualSec?: (seconds: number) => void;
}) {
  const displayPrimary =
    item.isDraft && item.primaryText && !/(?:[.!?。！？…]|\.\.\.)$/.test(item.primaryText.trimEnd())
      ? `${item.primaryText.trimEnd()}…`
      : item.primaryText;
  const fallbackStartSec =
    typeof meetingStartMs === "number" && Number.isFinite(meetingStartMs) && item.sortMs >= meetingStartMs
      ? (item.sortMs - meetingStartMs) / 1000
      : item.sortMs / 1000;
  const rowStartSec = item.rawAudioStartSec ?? item.audioStartSec ?? fallbackStartSec;
  const wordCount = Math.max(1, displayPrimary.trim().split(/\s+/).filter(Boolean).length);
  const rowDurationSec =
    item.rawAudioStartSec !== undefined &&
    item.rawAudioEndSec !== undefined &&
    item.rawAudioEndSec > item.rawAudioStartSec
      ? item.rawAudioEndSec - item.rawAudioStartSec
      : item.audioStartSec !== undefined &&
          item.audioEndSec !== undefined &&
          item.audioEndSec > item.audioStartSec
        ? item.audioEndSec - item.audioStartSec
        : item.durationSec && item.durationSec > 0
          ? item.durationSec
          : Math.max(2, wordCount * 0.28);
  const textClassName = `${styles.transcriptText} ${item.isDraft ? styles.transcriptTextDraft : ""}`;
  const partialStart = item.rawAudioStartSec !== undefined && item.rawAudioStartSec < -0.5;
  const timeTitle = item.playable
    ? item.wallTime && item.wallTime !== item.time
      ? `Jump to ${item.time} (${item.wallTime}${partialStart ? " · recording starts mid-segment" : ""})`
      : `Jump to ${item.time}${partialStart ? " (recording starts mid-segment)" : ""}`
    : item.wallTime
      ? `${item.wallTime} · Audio not available for this segment`
      : "Audio not available for this segment";

  return (
    <div
      data-quote-key={item.key}
      data-segment-id={item.segmentId}
      data-transcript-segments={item.memberIdsJson}
      data-draft={item.isDraft ? "true" : "false"}
      data-playing={isActive && isAudioPlaying ? "true" : undefined}
      aria-current={isActive && isAudioPlaying ? "time" : undefined}
      tabIndex={-1}
      className={`${styles.transcriptRow} ${item.isDraft ? styles.transcriptRowDraft : ""} ${item.playable ? styles.transcriptRowClickable : ""} ${isActive || isJumped ? styles.transcriptRowActive : ""}`}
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
          <WebAvatar name={item.speaker} image={speakerAvatarImage} size={20} />
          <span className={styles.transcriptSpeaker}>{item.speaker}</span>
          {isActive && isAudioPlaying && (
            <span className={styles.transcriptPlayingEq} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          )}
          {item.isDraft && (
            <span className={styles.transcriptDraftBadge} role="status" aria-label="Live draft">
              <span>Draft</span>
            </span>
          )}
        </span>
        {item.time && (
          <button
            type="button"
            className={styles.transcriptTime}
            disabled={!item.playable}
            title={timeTitle}
            aria-label={item.playable ? `Jump to ${item.time}` : `${item.time} (audio unavailable)`}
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
      {isActive ? (
        <ActiveKaraokeText
          text={displayPrimary}
          textClassName={textClassName}
          rowStartSec={rowStartSec}
          rowDurationSec={rowDurationSec}
          isPlaying={isAudioPlaying}
          playbackClock={playbackClock}
          fallbackAudioVirtualSec={audioVirtualSec}
          onSeekVirtualSec={item.playable ? onSeekVirtualSec : undefined}
          highlighted={isRowHighlighted}
        />
      ) : (
        <p className={`${textClassName} u220-s ${isRowHighlighted ? "is-hl" : ""}`}>
          {displayPrimary}
        </p>
      )}
      {item.secondaryText ? (
        <p className={`${styles.transcriptTranslated} ${item.isDraft ? styles.transcriptTextDraft : ""}`}>
          {item.secondaryText}
        </p>
      ) : item.isDraft && language !== "vi" && !item.hasTranslation ? (
        <p className={styles.transcriptDraftHint}>Waiting for utterance to finish…</p>
      ) : null}
    </div>
  );
});

export function MeetingSidePanel({
  meetingId,
  meeting,
  meetings,
  firstName,
  currentUser,
  meetingsOnly,
  sideTab,
  onSideTabChange,
  lines,
  processedNotes,
  voiceReplies,
  voiceSnapshot,
  meetingStartMs,
  isLive,
  language,
  translationSnapshot,
  translationError,
  onRetryTranslation,
  speakerFilter,
  smartFilter,
  trackerFilter,
  onClearSpeaker,
  onClearTracker,
  playableSegmentIds,
  segmentAudioSpans,
  activeSegmentId,
  isAudioPlaying = false,
  audioVirtualSec,
  playbackClock,
  scrollToSegment,
  onSegmentClick,
  onSeekVirtualSec,
  pendingPrompt,
  onConsumePendingPrompt,
  liveNudge = null,
  liveNudgesMuted = false,
  onDismissLiveNudge,
  onToggleLiveNudgesMute,
  onLiveNudgeAction,
  hidden = false,
  expanded = false,
  onToggleExpand,
}: {
  meetingId: string;
  meeting?: MeetingMock;
  meetings?: MeetingMock[];
  firstName: string;
  currentUser?: { name?: string | null; image?: string | null } | null;
  meetingsOnly: boolean;
  sideTab: "ask" | "transcript";
  onSideTabChange: (tab: "ask" | "transcript") => void;
  lines: TranscriptLine[];
  processedNotes: ProcessedNoteDTO[];
  voiceReplies: MeetingVoiceReply[];
  voiceSnapshot?: unknown;
  meetingStartMs?: number;
  isLive: boolean;
  language: TranscriptLanguage;
  translationSnapshot: TranslationSnapshot | null;
  translationError: string;
  onRetryTranslation: () => void;
  speakerFilter: string;
  smartFilter?: {
    label: string;
    lines: ReadonlySet<TranscriptLine>;
    emptyMessage?: string;
    onClear: () => void;
  };
  trackerFilter: string;
  onClearSpeaker: () => void;
  onClearTracker: () => void;
  playableSegmentIds: ReadonlySet<string>;
  segmentAudioSpans?: ReadonlyMap<string, SegmentAudioSpan>;
  activeSegmentId: string | null;
  isAudioPlaying?: boolean;
  audioVirtualSec?: number;
  playbackClock?: PlaybackClock;
  scrollToSegment?: { segmentId: string; seq: number } | null;
  onSegmentClick?: (segmentId: string) => void;
  onSeekVirtualSec?: (seconds: number) => void;
  pendingPrompt: string | { text: string; forceChat?: boolean } | null;
  onConsumePendingPrompt: () => void;
  liveNudge?: LiveNudge | null;
  liveNudgesMuted?: boolean;
  onDismissLiveNudge?: (nudgeId: string) => void;
  onToggleLiveNudgesMute?: () => void;
  onLiveNudgeAction?: (nudge: LiveNudge) => void;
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
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [savingIds, setSavingIds] = useState<Record<string, boolean>>({});
  const [openSourcesIds, setOpenSourcesIds] = useState<Record<string, boolean>>({});
  const toggleSourcesFor = useCallback((msgId: string) => {
    setOpenSourcesIds((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
  }, []);
  const [workspaceDocs, setWorkspaceDocs] = useState<string[]>([]);
  const [mentionedItems, setMentionedItems] = useState<MentionTarget[]>([]);
  const [includeSchedule, setIncludeSchedule] = useState(false);

  const [transcriptQuery, setTranscriptQuery] = useState("");
  const [tinaOnly, setTinaOnly] = useState(false);
  const [openSourceReplyId, setOpenSourceReplyId] = useState<string | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  const [followPlayback, setFollowPlayback] = useState(true);
  const [highlightedKeys, setHighlightedKeys] = useState<Record<string, boolean>>({});
  const highlightedKeysRef = useRef(highlightedKeys);
  highlightedKeysRef.current = highlightedKeys;
  const [transcriptWindowSize, setTranscriptWindowSize] = useState(TRANSCRIPT_WINDOW_STEP);
  const [jumpedSegmentKey, setJumpedSegmentKey] = useState<string | null>(null);
  const [internalScrollReq, setInternalScrollReq] = useState<{ segmentId: string; seq: number } | null>(null);

  const scope = meetingAskScope(meetingId);
  const sessionRef = useRef(readScopedSession(scope) ?? defaultMeetingSessionId(meetingId));
  const historyRef = useRef<AbortController | null>(null);
  const chatBodyRef = useRef<HTMLDivElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const chatFollowingRef = useRef(true);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const draftInputRef = useRef<HTMLTextAreaElement>(null);
  const followingRef = useRef(true);
  const lastManualTranscriptScrollAtRef = useRef(0);
  const programmaticScrollUntilRef = useRef(0);
  const lastAutoScrolledActiveKeyRef = useRef<string | null>(null);
  const internalScrollSeqRef = useRef(0);
  const handledScrollKeyRef = useRef("");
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

  const {
    busy,
    setBusy,
    phase,
    setPhase,
    abortRef,
    inflightRef,
    persistedTurnCountRef,
    runStream: runSideChatStream,
    stopStream,
    abortPreservingInflight,
    respondToApproval: respondToStreamApproval,
  } = useResumableChatStream<SideMessage>({
    setMessages,
    messagesRef,
    rejectedMessage: "Request was rejected by workspace policy.",
    modelFailureFallback: "Model inference failed.",
    onCommit: () => {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("tina:tasks-changed"));
      }
    },
    onTurnComplete: ({ sawTurnError, aborted }) => {
      if (!aborted && (hiddenRef.current || sideTabRef.current !== "ask")) {
        emitWebToast({
          message: sawTurnError
            ? "Ask Tina encountered an error"
            : "Tina finished replying in Ask Tina",
          tone: sawTurnError ? "error" : "success",
        });
      }
    },
    isScopeStillActive: (expectedMeetingId) => !expectedMeetingId || meetingIdRef.current === expectedMeetingId,
  });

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
    if (meetingsOnly || sideTab !== "ask") return EMPTY_MENTION_CATALOG;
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
  }, [citeMode, lines, linkedDocs, meeting?.attendees, meeting?.participants, meetingsOnly, mergedWorkspaceDocs, otherMeetings, sideTab]);

  const handlePickMentionExtra = useCallback((item: MentionTarget) => {
    if (item.kind === "schedule") setIncludeSchedule(true);
  }, []);

  const handleRemoveMentionExtra = useCallback((item: MentionTarget) => {
    if (item.kind === "schedule") setIncludeSchedule(false);
  }, []);

  const hasSaveableReply = useMemo(
    () => messages.some((m) => m.role === "agent" && m.text.trim().length > 0),
    [messages],
  );
  const disabledSlashIds = useMemo(
    () => (hasSaveableReply ? undefined : (["save"] as const)),
    [hasSaveableReply],
  );
  const pickers = useChatComposerPickers({
    value: draft,
    setValue: setDraft,
    textareaRef: draftInputRef,
    mentionCatalog,
    mentionLimit: 10,
    allowedSlashIds: MEETING_SLASH_IDS,
    disabledSlashIds,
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

  // Hydrate per-meeting Ask Tina history and seamlessly resume any in-flight SSE turn across tab switches / F5
  useEffect(() => {
    abortPreservingInflight();
    historyRef.current?.abort();
    historyRef.current = null;
    inflightRef.current = null;

    const activeSessionId = readScopedSession(scope) ?? defaultMeetingSessionId(meetingId);
    sessionRef.current = activeSessionId;
    persistedTurnCountRef.current = 0;
    setMessages([]);
    setOpenSourcesIds({});
    setDraft("");
    setMentionedItems([]);
    closePickersRef.current();
    setIncludeSchedule(false);
    setBusy(false);
    setPhase(null);
    setTranscriptQuery("");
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
      let historyFailed = false;
      try {
        const res = await sessionHistory(activeSessionId, histController.signal);
        if (histController.signal.aborted) return;
        mapped = extractSessionTurns(res).map((t, idx) => ({
          id: `${activeSessionId}-${idx}`,
          role: t.role === "user" ? "user" : "agent",
          text: stripContextBlocks(t.text || ""),
          ...(t.role === "user" ? {} : hydrateHistoryTurnMeta(t)),
        }));
        persistedTurnCountRef.current = mapped.length;
      } catch {
        if (histController.signal.aborted) return;
        historyFailed = true;
      } finally {
        if (historyRef.current === histController) historyRef.current = null;
      }
      if (histController.signal.aborted) return;

      if (matchingInflight) {
        if (historyFailed) return;
        if (isInflightCompletedInHistory(mapped, matchingInflight)) {
          setMessages(mapped);
          writeScopedInflightTurn(scope, null);
          return;
        }
        const hasTrailingUser =
          mapped.length >= matchingInflight.priorTurnCount + 1 &&
          mapped[mapped.length - 1]?.role === "user";
        const initialPartialText = matchingInflight.lastEventId ? matchingInflight.partialText : "";
        const initialPartialThinking = matchingInflight.lastEventId ? (matchingInflight.partialThinking ?? "") : "";
        const initialOps = matchingInflight.lastEventId ? [...matchingInflight.ops] : [];
        const initialToolSteps = matchingInflight.lastEventId ? [...(matchingInflight.toolSteps ?? [])] : [];
        const initialApprovals = matchingInflight.lastEventId ? [...(matchingInflight.approvals ?? [])] : [];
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
            ...(initialPartialThinking ? { thinking: initialPartialThinking } : {}),
            ops: [...initialOps],
            ...(initialToolSteps.length > 0 ? { toolSteps: initialToolSteps } : {}),
            approvals: [...initialApprovals],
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
          initialPartialThinking,
          initialOps,
          initialToolSteps,
          initialApprovals,
          resumeTurnId: matchingInflight.turnId,
          resumeStartedAt: matchingInflight.startedAt,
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
  }, [abortPreservingInflight, meetingId, meetingsOnly, runSideChatStream, scope]);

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
    // Preserve sessionStorage in-flight turn across tab switch / F5
    abortPreservingInflight();
    historyRef.current?.abort();
    historyRef.current = null;
  }, [abortPreservingInflight]);

  useEffect(() => {
    setTranscriptWindowSize(TRANSCRIPT_WINDOW_STEP);
    setJumpedSegmentKey(null);
    chatFollowingRef.current = true;
  }, [meetingId]);

  // Never leave an open citation dialog trapped inside a hidden `<aside aria-hidden="true">`.
  useEffect(() => {
    if (!hidden) return;
    inspectSerialRef.current++;
    setActiveSourceModal(null);
  }, [hidden]);

  useEffect(() => {
    if (!chatFollowingRef.current) return;
    if (chatBodyRef.current) {
      chatBodyRef.current.scrollTop = chatBodyRef.current.scrollHeight;
    } else {
      chatEndRef.current?.scrollIntoView?.({ behavior: busy ? "auto" : "smooth", block: "end" });
    }
  }, [busy, messages, phase]);

  const refreshWorkspaceDocs = useCallback(() => {
    if (meetingsOnly) return;
    void listWorkspaceTree()
      .then((files) => {
        if (Array.isArray(files)) setWorkspaceDocs(files);
      })
      .catch(() => undefined);
  }, [meetingsOnly]);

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
        emitWebToast({ message: `Saved to Knowledge: ${path}`, tone: "success" });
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

  const resolveSourceFromAnswer = (
    answer: CitedAnswerData,
    fallback: MeetingWikiCitation,
  ): MeetingWikiCitation => {
    const matched = answer.sources.find((s) => s.id === fallback.id);
    if (matched) return matched;
    // Backend redacted/revoked this source — never continue showing the pre-refresh quote or audio.
    return {
      id: fallback.id,
      kind: fallback.kind,
      quote: "This cited source is no longer available because access to the underlying meeting or document was revoked.",
      audio_available: false,
    };
  };

  const syncCitedAnswerIntoState = useCallback((updated: CitedAnswerData, expectedMeetingId?: string) => {
    const targetMeetingId = expectedMeetingId ?? meetingIdRef.current;
    if (meetingIdRef.current !== targetMeetingId) return;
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
      cur && cur.answer.id === updated.id
        ? { ...cur, answer: updated, source: resolveSourceFromAnswer(updated, cur.source) }
        : cur,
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
        setKnowledgeError(snapshot.linkedAnswerError ?? "");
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
            setKnowledgeError(err instanceof Error ? err.message : "Could not load meeting sources.");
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
            title: item.title || `Meeting ${item.id}`,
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
        syncCitedAnswerIntoState(fresh, meetingId);
        setActiveSourceModal({
          answer: fresh,
          source: resolveSourceFromAnswer(fresh, citation),
          verifying: false,
        });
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
          ? "Source-cited Q&A enabled (with original audio & Wiki save)"
          : "Source-cited Q&A disabled",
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
      transcriptSegments?: CitedTranscriptSegment[];
    }) => {
        if (!isNumericMeetingId(meetingId)) {
        emitWebToast({
          message: "Source-cited mode is available only for meetings with a transcript.",
          tone: "info",
        });
        return;
      }
      if (abortRef.current) return;

      // Claim the active stream lock BEFORE any async snapshot fetch so concurrent submits cannot
      // race, overwrite abortRef, or strand orphaned agent bubbles.
      const controller = new AbortController();
      abortRef.current = controller;
      setBusy(true);
      setPhase("connecting");

      let agentId: string | null = null;
      let citedRequest: SideMessage["citedRequest"];
      try {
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
              message: `Cite mode compares up to ${MAX_CITED_EXTRA_MEETINGS} additional meetings; using the first ${MAX_CITED_EXTRA_MEETINGS}.`,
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
            if (controller.signal.aborted || abortRef.current !== controller || meetingIdRef.current !== meetingId) {
              return;
            }
            if (snap) effectiveLinkedDocs = snap.documents;
          }
          const linkedSet = new Set(effectiveLinkedDocs.map((d) => d.path));
          const validMentionDocs = mentionedDocs.filter((p) => linkedSet.has(p));
          const unlinkedCount = mentionedDocs.length - validMentionDocs.length;
          if (unlinkedCount > 0) {
            emitWebToast({
              message: "Cite mode only checks documents linked to this meeting.",
              tone: "info",
            });
          }
          documents = Array.from(new Set([...selectedLinkedDocs, ...validMentionDocs]));
        }

        onSideTabChange("ask");
        const userId = `u-${Date.now()}`;
        agentId = `a-${Date.now() + 1}`;
        citedRequest = {
          question: params.question,
          documents,
          meetingIds,
          transcriptSegments: params.transcriptSegments,
          mentions: mentions.length ? mentions : undefined,
        };
        const createdAgentId = agentId;
        const createdCitedRequest = citedRequest;
        setMessages((prev) => [
          ...prev,
          {
            id: userId,
            role: "user",
            text: params.displayPrompt,
            mentions: mentions.length ? mentions : undefined,
          },
          {
            id: createdAgentId,
            role: "agent",
            text: "",
            ops: ["Checking transcript & cited sources…"],
            citedRequest: createdCitedRequest,
          },
        ]);
        if (!params.transcriptSegments) {
          setDraft("");
          setMentionedItems([]);
        }
        closePickers();

        const answer = await askMeetingCitedQuestion(
          meetingId,
          { question: params.question, documents, meeting_ids: meetingIds, transcript_segments: params.transcriptSegments },
          controller.signal,
        );
        if (controller.signal.aborted || abortRef.current !== controller || meetingIdRef.current !== meetingId) return;
        setKnowledgeVerified(true);
        setKnowledgeError("");
        setMessages((prev) =>
          prev.map((m) =>
            m.id === createdAgentId ? { ...m, ops: [], citedAnswer: answer, citedRequest: createdCitedRequest } : m,
          ),
        );
        setSavedCitedAnswers((prev) => [answer, ...prev.filter((a) => a.id !== answer.id)]);
      } catch (err) {
        if (abortRef.current !== controller || meetingIdRef.current !== meetingId || !agentId) return;
        const targetAgentId = agentId;
        const aborted = controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError");
        setMessages((prev) =>
          prev.map((m) =>
            m.id === targetAgentId
              ? {
                  ...m,
                  ops: [],
                  stopped: aborted || undefined,
                  reviewTranscript: !aborted && err instanceof TranscriptSelectionChangedError,
                  error: aborted
                    ? undefined
                    : err instanceof Error
                      ? err.message
                      : "Could not answer with source citations.",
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
    persistedTurnCountRef.current = 0;
    writeScopedSession(scope, nextId);
    setMessages([]);
    setOpenSourcesIds({});
    setDraft("");
    setMentionedItems([]);
    setIncludeSchedule(false);
    closePickers();
    setBusy(false);
    setPhase(null);
    emitWebToast({ message: "Started a new chat", tone: "info" });
  }, [closePickers, meetingId, scope]);

  const sendPrompt = useCallback(
    async (
      raw: string,
      opts?: {
        mentions?: MentionTarget[];
        forceCite?: boolean;
        forceChat?: boolean;
        literal?: boolean;
        citedDocuments?: string[];
        citedMeetingIds?: number[];
        citedTranscriptSegments?: CitedTranscriptSegment[];
      },
    ): Promise<boolean> => {
      const prompt = raw.trim();
      if (!prompt || abortRef.current || meetingsOnly) return false;
      chatFollowingRef.current = true;

      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const compiled = opts?.literal
        ? { kind: "send" as const, displayPrompt: prompt, wirePrompt: prompt, research: false, cite: false }
        : compileSlashPrompt(prompt, {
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
              message: next ? "Today's schedule context enabled" : "Today's schedule context disabled",
              tone: "info",
            });
            return next;
          });
        } else if (compiled.commandId === "save") {
          const lastAgent = [...messagesRef.current]
            .reverse()
            .find((m) => m.role === "agent" && (m.text.trim() || m.citedAnswer));
          if (!lastAgent) {
            emitWebToast({ message: "No Tina reply to save yet.", tone: "info" });
          } else if (lastAgent.citedAnswer) {
            emitWebToast({
              message: lastAgent.citedAnswer.saved_path
                ? `This cited answer is already saved at ${lastAgent.citedAnswer.saved_path}.`
                : "Click 'Save to Wiki' under the cited answer to save it with verified sources.",
              tone: "info",
            });
          } else {
            void saveSideReply(lastAgent.text, lastAgent.id);
          }
        }
        return false;
      }
      if (compiled.kind === "error") {
        emitWebToast({ message: compiled.message, tone: "error" });
        return false;
      }

      const isFreeformAgentSlash = !opts?.literal && CHAT_ONLY_SLASH_RE.test(prompt);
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
          transcriptSegments: opts?.citedTranscriptSegments,
        });
        return true;
      }

      historyRef.current?.abort();
      historyRef.current = null;

      const mentionCtx = compileMentionContext(opts?.mentions ?? []);
      const wirePrompt = [compiled.wirePrompt, mentionCtx.contextBlock].filter(Boolean).join("\n\n");

      onSideTabChange("ask");
      const priorTurnCount = persistedTurnCountRef.current;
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
        { id: agentId, role: "agent", text: "", ops: [], approvals: [] },
      ]);
      setDraft("");
      setMentionedItems([]);
      closePickers();

      const activeContext = meeting
        ? {
            kind: "meeting" as const,
            meeting_id: meeting.id,
            platform: platformApiSlug(meeting.platform),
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
      return true;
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
    const text = typeof pendingPrompt === "string" ? pendingPrompt : pendingPrompt.text;
    const forceChat = typeof pendingPrompt === "string" ? false : Boolean(pendingPrompt.forceChat);
    onConsumePendingPrompt();
    if (abortRef.current) {
      setDraft(text);
      onSideTabChange("ask");
      emitWebToast({
        message: "Finish or stop the current reply first — prompt placed in composer.",
        tone: "info",
      });
      return;
    }
    void sendPrompt(text, forceChat ? { forceChat: true } : undefined);
  }, [pendingPrompt, onConsumePendingPrompt, onSideTabChange, sendPrompt]);

  const respondToApproval = useCallback(
    (approvalId: string, decision: ToolApprovalDecision) =>
      respondToStreamApproval(approvalId, decision, sessionRef.current, meetingIdRef.current),
    [respondToStreamApproval],
  );

  const handleOpenUiFollowUp = useCallback(
    (p: string) => sendPrompt(p, { forceChat: true, literal: true }),
    [sendPrompt],
  );

  const copyReply = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(openuiToMarkdown(text));
      setCopiedId(id);
      emitWebToast("Copied response to clipboard");
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
    } catch {
      /* ignore clipboard error */
    }
  };

  const submitSide = useCallback(() => {
    const trimmed = pickers.composeSlashPrompt(draft);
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
    const activeMentions = mentionedItems;
    if (precheck.kind === "instant") {
      setDraft("");
      closePickers();
      pickers.clearActiveSlash();
      void sendPrompt(trimmed);
      return;
    }
    pickers.clearActiveSlash();
    void sendPrompt(trimmed, { mentions: activeMentions });
  }, [busy, closePickers, draft, meeting?.title, meeting?.title_custom, meetingsOnly, mentionedItems, pickers, sendPrompt]);

  submitRef.current = submitSide;
  instantSlashRef.current = (cmd) => {
    void sendPrompt(cmd.command);
  };

  const handleSubmit = (e?: FormEvent) => {
    e?.preventDefault();
    submitSide();
  };

  const smartFilterLabel = smartFilter?.label;
  const smartFilterLines = smartFilter?.lines;

  useEffect(() => {
    if (!smartFilterLabel) return;
    setTranscriptQuery("");
    setTinaOnly(false);
    if (transcriptRef.current) transcriptRef.current.scrollTop = 0;
  }, [smartFilterLabel]);

  const projectedLines = useMemo(() => {
    if (smartFilterLines) {
      return projectTranslationGroups(lines.filter((line) => smartFilterLines.has(line)), []);
    }
    if (language === "vi") {
      const viGroups =
        translationSnapshot?.target_language === "vi" ? (translationSnapshot.groups ?? []) : [];
      return projectOrGroupSegments(lines, viGroups, { groupFallback: true });
    }
    const enGroups =
      !translationSnapshot?.target_language || translationSnapshot.target_language === "en"
        ? (translationSnapshot?.groups ?? [])
        : [];
    return projectTranslationGroups(lines, enGroups);
  }, [lines, language, smartFilterLines, translationSnapshot?.groups, translationSnapshot?.target_language]);

  const avatarBySpeakerId = useMemo(() => {
    const map = new Map<string, string>();
    for (const line of lines) {
      if (!line.speakerId || line.speakerStatus === "unknown") continue;
      const valid = validGoogleAvatarUrl(line.speakerAvatarUrl);
      if (valid) map.set(line.speakerId, valid);
    }
    return map;
  }, [lines]);

  // Interleave transcript turns and Voice Agent TTS ("TINA Agent") replies chronologically
  const timelineItems = useMemo<TimelineItem[]>(() => {
    const needle = transcriptQuery.trim().toLowerCase();
    const tracker = trackerFilter.trim().toLowerCase();
    const items: TimelineItem[] = [];

    if (!tinaOnly || smartFilterLines) {
      if (!smartFilterLines && lines.length === 0 && language === "vi" && processedNotes.length > 0) {
        processedNotes
          .filter((n) => !n.withdrawn)
          .forEach((n, index) => {
            const speaker = (n.speaker || "Speaker").trim();
            const text = n.text || "";
            if (speakerFilter && speaker !== speakerFilter) return;
            if (tracker && !text.toLowerCase().includes(tracker)) return;
            if (needle && !`${speaker} ${n.chapter || ""} ${text}`.toLowerCase().includes(needle)) return;
            const noteMs = n.tsMs ?? (typeof n.t === "number" ? n.t * 1000 : undefined);
            const noteMemberIds = n.id ? [n.id] : [];
            items.push({
              kind: "segment",
              key: n.id || `note-${index}`,
              sortMs: normalizeSortMs(noteMs, meetingStartMs, index),
              order: index,
              segmentId: n.id,
              memberIds: noteMemberIds,
              memberIdsJson: JSON.stringify(noteMemberIds),
              speaker: n.speaker || n.chapter || "Notes",
              time: n.t != null ? formatEpochShort(n.t) : "",
              rawText: text,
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
          if (tracker && !combined.includes(tracker)) return;
          if (needle && !combined.includes(needle)) return;
          const isDraft = seg.completed === false;
          const translated = seg.translation?.text || "";
          const exactDraftTranslation = !isDraft || seg.translation?.sourceExact !== false;
          const useTranslatedPrimary = (language === "en" || language === "vi") && Boolean(translated) && exactDraftTranslation;
          const primaryText = useTranslatedPrimary ? translated : seg.text;
          const secondaryText = language === "bilingual" && translated ? translated : "";
          const hasTranslation = useTranslatedPrimary || Boolean(secondaryText);
          const memberIds = seg.translation?.memberIds ?? (seg.id ? [seg.id] : []);
          const playableId = memberIds.find((id) => playableSegmentIds.has(id)) ?? seg.id;
          const matchedSpans = segmentAudioSpans
            ? (memberIds.length ? memberIds : playableId ? [playableId] : [])
                .map((id) => segmentAudioSpans.get(id))
                .filter((s): s is SegmentAudioSpan => Boolean(s))
            : [];
          const audioStartSec = matchedSpans.length
            ? Math.min(...matchedSpans.map((s) => s.virtualStartSec))
            : undefined;
          const endCandidates = matchedSpans
            .map((s) => s.virtualEndSec)
            .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
          const audioEndSec = endCandidates.length ? Math.max(...endCandidates) : undefined;
          const rawStartCandidates = matchedSpans
            .map((s) => s.rawStartSec)
            .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
          const rawEndCandidates = matchedSpans
            .map((s) => s.rawEndSec)
            .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
          const rawAudioStartSec = rawStartCandidates.length ? Math.min(...rawStartCandidates) : undefined;
          const rawAudioEndSec = rawEndCandidates.length ? Math.max(...rawEndCandidates) : undefined;
          const durationSec =
            typeof seg.tsMs === "number" &&
            typeof seg.endTsMs === "number" &&
            Number.isFinite(seg.tsMs) &&
            Number.isFinite(seg.endTsMs) &&
            seg.endTsMs > seg.tsMs
              ? (seg.endTsMs - seg.tsMs) / 1000
              : undefined;
          const wallTime = seg.t || "";
          const displayTime =
            !isDraft && audioStartSec !== undefined ? formatEpochShort(audioStartSec) : wallTime;
          items.push({
            kind: "segment",
            key: seg.id || `seg-${index}`,
            sortMs: normalizeSortMs(seg.tsMs, meetingStartMs, index),
            order: index,
            segmentId: playableId,
            revision: seg.revision ?? 0,
            memberIds,
            memberIdsJson: JSON.stringify(memberIds),
            speaker: seg.speaker || "Speaker",
            speakerId: seg.speakerId,
            speakerAvatarUrl: seg.speakerStatus === "unknown" ? undefined : seg.speakerAvatarUrl,
            time: displayTime,
            wallTime: wallTime || undefined,
            audioStartSec,
            audioEndSec,
            rawAudioStartSec,
            rawAudioEndSec,
            durationSec,
            rawText: seg.text,
            primaryText,
            secondaryText,
            hasTranslation,
            isDraft,
            playable: !isDraft && !!playableId && playableSegmentIds.has(playableId),
          });
        });
      }
    }

    // Interleave Voice Agent TTS ("TINA Agent") replies by created_at_ms
    const includeReplies = !smartFilterLines && (tinaOnly || !speakerFilter);
    if (includeReplies) {
      voiceReplies.forEach((reply, idx) => {
        const partial = reply.state === "stopped" && reply.played_text != null;
        const displayText = partial
          ? reply.played_text || "No complete sentence was played."
          : reply.text;
        const haystack = `tina agent tina voice reply ${displayText}`.toLowerCase();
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
    lines.length,
    meetingStartMs,
    playableSegmentIds,
    processedNotes,
    projectedLines,
    segmentAudioSpans,
    smartFilterLines,
    speakerFilter,
    tinaOnly,
    trackerFilter,
    transcriptQuery,
    voiceReplies,
  ]);

  const visibleFilterSegments = smartFilterLines
    ? timelineItems.flatMap((item) =>
        item.kind === "segment" && !item.isDraft && item.segmentId && item.revision !== undefined && item.rawText.trim()
          ? [{ segment_id: item.segmentId, revision: item.revision, text: item.rawText }]
          : [],
      )
    : [];

  const reviewTranscript = () => {
    onSideTabChange("transcript");
    window.dispatchEvent(new CustomEvent("tina:transcript-corrected", { detail: { meetingId } }));
  };

  const savedAnswerNeedsReview = (answer: CitedAnswerData) => answer.transcript_segments?.length
    ? answer.stale
    // Older Smart Search answers did not store the filter. Their citations are only a subset.
    : answer.question.startsWith("Tóm tắt các đoạn đã lọc theo “");

  const retrySavedAnswer = (answer: CitedAnswerData) => {
    if (savedAnswerNeedsReview(answer)) {
      reviewTranscript();
      return;
    }
    void sendPrompt(answer.question, {
      forceCite: true,
      citedDocuments: answer.transcript_segments ? [] : retryDocumentsForAnswer(answer),
      citedMeetingIds: answer.transcript_segments ? [] : answer.meeting_ids ?? [],
      citedTranscriptSegments: answer.transcript_segments,
    });
  };

  const askAboutFilteredTranscript = async () => {
    if (!smartFilter || !visibleFilterSegments.length || busy) return;
    if (visibleFilterSegments.length > MAX_CITED_TRANSCRIPT_SEGMENTS) {
      emitWebToast({
        message: `Narrow the transcript search to ${MAX_CITED_TRANSCRIPT_SEGMENTS} matching segments or fewer.`,
        tone: "info",
      });
      return;
    }
    try {
      const encoder = new TextEncoder();
      const scope = await Promise.all(visibleFilterSegments.map(async ({ text, ...source }) => {
        const hash = await crypto.subtle.digest("SHA-256", encoder.encode(text));
        const text_sha256 = Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, "0")).join("");
        return { ...source, text_sha256 };
      }));
      if (meetingIdRef.current !== meetingId) return;
      void sendPrompt(
        `Tóm tắt các đoạn đã lọc theo “${smartFilter.label.slice(0, 200)}”. Trích dẫn từng ý chính và chỉ nêu người phụ trách, ngày giờ hoặc số liệu nếu có trong các đoạn nguồn.`,
        { forceCite: true, citedDocuments: [], citedMeetingIds: [], citedTranscriptSegments: scope },
      );
    } catch {
      emitWebToast({ message: "Could not verify the selected transcript text.", tone: "error" });
    }
  };
  const lastTimelineItem = timelineItems[timelineItems.length - 1];
  const lastTimelineTail =
    lastTimelineItem?.kind === "segment"
      ? `${lastTimelineItem.key}:${lastTimelineItem.primaryText.length}:${lastTimelineItem.primaryText.slice(-64)}:${lastTimelineItem.secondaryText.length}:${lastTimelineItem.secondaryText.slice(-64)}:${lastTimelineItem.isDraft ? "d" : "f"}`
      : lastTimelineItem?.key ?? "";

  useEffect(() => {
    if (!isLive || sideTab !== "transcript" || !followingRef.current) return;
    const el = transcriptRef.current;
    if (el) {
      programmaticScrollUntilRef.current = Date.now() + 700;
      el.scrollTop = el.scrollHeight;
    }
  }, [timelineItems.length, lastTimelineTail, isLive, sideTab]);

  const effectiveTab = meetingsOnly ? "transcript" : sideTab;

  // Scroll the transcript panel to a jumped segment (from Notes/Tasks/Chapters/CitedSourceDialog)
  const activeScrollReq = useMemo(() => {
    if (!scrollToSegment && !internalScrollReq) return null;
    if (!scrollToSegment) return { ...internalScrollReq!, source: "int" as const };
    if (!internalScrollReq) return { ...scrollToSegment, source: "ext" as const };
    return internalScrollReq.seq > scrollToSegment.seq
      ? { ...internalScrollReq, source: "int" as const }
      : { ...scrollToSegment, source: "ext" as const };
  }, [internalScrollReq, scrollToSegment]);

  useEffect(() => {
    if (!activeScrollReq || effectiveTab !== "transcript" || hidden) return;
    const reqKey = `${activeScrollReq.source}:${activeScrollReq.seq}:${activeScrollReq.segmentId}`;
    if (handledScrollKeyRef.current === reqKey) return;
    const targetIdx = timelineItems.findIndex(
      (item) =>
        item.kind === "segment" &&
        (item.segmentId === activeScrollReq.segmentId || item.memberIds.includes(activeScrollReq.segmentId)),
    );
    if (targetIdx < 0) return;
    const neededWindow = timelineItems.length - targetIdx;
    if (!transcriptQuery && timelineItems.length > transcriptWindowSize && neededWindow > transcriptWindowSize) {
      setTranscriptWindowSize(neededWindow);
      return;
    }
    const matched = timelineItems[targetIdx];
    handledScrollKeyRef.current = reqKey;
    followingRef.current = false;
    setJumpedSegmentKey(matched.key);
    const container = transcriptRef.current;
    if (container) {
      const targetEl = Array.from(container.querySelectorAll<HTMLElement>("[data-quote-key]")).find(
        (node) => node.dataset.quoteKey === matched.key,
      );
      const reduced =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      programmaticScrollUntilRef.current = Date.now() + 700;
      targetEl?.scrollIntoView?.({ behavior: reduced ? "auto" : "smooth", block: "center" });
    }
    const timer = window.setTimeout(() => {
      setJumpedSegmentKey((cur) => (cur === matched.key ? null : cur));
    }, 2400);
    return () => window.clearTimeout(timer);
  }, [activeScrollReq, effectiveTab, hidden, timelineItems, transcriptQuery, transcriptWindowSize]);

  useEffect(() => {
    setFollowPlayback(true);
  }, [meetingId]);

  const activeSegmentItem = useMemo(() => {
    if (!activeSegmentId) return null;
    for (const item of timelineItems) {
      if (
        item.kind === "segment" &&
        (item.segmentId === activeSegmentId || item.memberIds.includes(activeSegmentId))
      ) {
        return item;
      }
    }
    return null;
  }, [activeSegmentId, timelineItems]);

  const jumpToPlayingSegment = useCallback(() => {
    setFollowPlayback(true);
    lastManualTranscriptScrollAtRef.current = 0;
    lastAutoScrolledActiveKeyRef.current = null;
    if (!activeSegmentItem) return;
    const targetIdx = timelineItems.findIndex((item) => item.key === activeSegmentItem.key);
    if (targetIdx < 0) return;
    const neededWindow = timelineItems.length - targetIdx;
    if (!transcriptQuery && timelineItems.length > transcriptWindowSize && neededWindow > transcriptWindowSize) {
      setTranscriptWindowSize(neededWindow);
      return;
    }
    const container = transcriptRef.current;
    if (!container) return;
    const targetEl = Array.from(container.querySelectorAll<HTMLElement>("[data-quote-key]")).find(
      (node) => node.dataset.quoteKey === activeSegmentItem.key,
    );
    if (!targetEl) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = reduced ? "auto" : "smooth";
    lastAutoScrolledActiveKeyRef.current = activeSegmentItem.key;
    programmaticScrollUntilRef.current = Date.now() + 700;
    if (typeof container.scrollTo === "function") {
      const cRect = container.getBoundingClientRect();
      const tRect = targetEl.getBoundingClientRect();
      const nextTop = Math.max(
        0,
        container.scrollTop + (tRect.top - cRect.top) - Math.max(24, (cRect.height - tRect.height) / 2),
      );
      container.scrollTo({ top: nextTop, behavior });
    } else {
      targetEl.scrollIntoView?.({ behavior, block: "center" });
    }
  }, [activeSegmentItem, timelineItems, transcriptQuery, transcriptWindowSize]);

  // Smoothly keep the active playing transcript row in view while followPlayback is enabled.
  useEffect(() => {
    if (!isAudioPlaying || !activeSegmentId || effectiveTab !== "transcript" || hidden) {
      if (!isAudioPlaying) lastAutoScrolledActiveKeyRef.current = null;
      return;
    }
    if (!followPlayback) return;
    const targetIdx = timelineItems.findIndex(
      (item) =>
        item.kind === "segment" &&
        (item.segmentId === activeSegmentId || item.memberIds.includes(activeSegmentId)),
    );
    if (targetIdx < 0) return;
    const matched = timelineItems[targetIdx];
    const neededWindow = timelineItems.length - targetIdx;
    if (!transcriptQuery && timelineItems.length > transcriptWindowSize && neededWindow > transcriptWindowSize) {
      setTranscriptWindowSize(neededWindow);
      return;
    }
    if (lastAutoScrolledActiveKeyRef.current === matched.key) return;
    const container = transcriptRef.current;
    if (!container) return;
    const targetEl = Array.from(container.querySelectorAll<HTMLElement>("[data-quote-key]")).find(
      (node) => node.dataset.quoteKey === matched.key,
    );
    if (!targetEl) return;
    lastAutoScrolledActiveKeyRef.current = matched.key;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = reduced ? "auto" : "smooth";
    const cRect = container.getBoundingClientRect();
    const tRect = targetEl.getBoundingClientRect();
    const outOfView = cRect.height > 0 && (tRect.top < cRect.top + 24 || tRect.bottom > cRect.bottom - 24);
    if (outOfView) {
      programmaticScrollUntilRef.current = Date.now() + 700;
      if (typeof container.scrollTo === "function") {
        const nextTop = Math.max(
          0,
          container.scrollTop + (tRect.top - cRect.top) - Math.max(24, (cRect.height - tRect.height) / 2),
        );
        container.scrollTo({ top: nextTop, behavior });
      } else {
        targetEl.scrollIntoView?.({ behavior, block: "center" });
      }
    }
  }, [activeSegmentId, effectiveTab, followPlayback, hidden, isAudioPlaying, timelineItems, transcriptQuery, transcriptWindowSize]);

  const renderedTimeline = useMemo(() => {
    if (transcriptQuery || timelineItems.length <= transcriptWindowSize) return timelineItems;
    return timelineItems.slice(timelineItems.length - transcriptWindowSize);
  }, [timelineItems, transcriptQuery, transcriptWindowSize]);
  const hiddenEarlierCount = timelineItems.length - renderedTimeline.length;

  const voiceApiBase = `/api/meetings/${encodeURIComponent(meetingId)}/voice-assistant`;
  const totalBadgeCount = lines.length + voiceReplies.length;
  const sideTabs = useMemo(
    () => [
      ...(!meetingsOnly
        ? [
            {
              id: "ask" as const,
              label: "Ask Tina",
              icon: (
                <span className={styles.tinaOrb} aria-hidden="true">
                  <WebIcon name="sparkleSmall" size={13} />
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
    ],
    [meetingsOnly, totalBadgeCount],
  );
  const isVoiceCapablePlatform = ["google_meet", "teams"].includes(platformApiSlug(meeting?.platform, ""));
  const [voiceExpiryTick, setVoiceExpiryTick] = useState(0);
  useEffect(() => {
    if (!isLive || !voiceSnapshot || typeof voiceSnapshot !== "object") return;
    const observed = (voiceSnapshot as { runtime?: { kws?: { observed_at_ms?: unknown } } }).runtime?.kws?.observed_at_ms;
    const wait =
      typeof observed === "number" && Number.isFinite(observed)
        ? observed + VOICE_ACTIVITY_TTL - Date.now()
        : VOICE_ACTIVITY_TTL;
    const bump = () => setVoiceExpiryTick((n) => n + 1);
    const timer = wait > 0 ? window.setTimeout(bump, Math.min(wait, VOICE_ACTIVITY_TTL) + 50) : undefined;
    const onVisible = () => {
      if (!document.hidden) bump();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [isLive, voiceSnapshot]);

  const voicePhase: VoiceActivity = useMemo(() => {
    void voiceExpiryTick;
    return voiceActivity(voiceSnapshot, Date.now(), !isLive);
  }, [voiceSnapshot, isLive, voiceExpiryTick]);
  const voiceStatus = useMemo(() => {
    void voiceExpiryTick;
    return voiceActivityStatus(voiceSnapshot, Date.now(), !isLive);
  }, [voiceSnapshot, isLive, voiceExpiryTick]);
  const voiceOrbVisual: { orb: VoiceOrbState; tone: "active" | "think" | "error" | "muted" } =
    voicePhase === "SPEAKING"
      ? { orb: "speak", tone: "active" }
      : voicePhase === "THINKING" || voicePhase === "STARTING" || voicePhase === "CHECKING"
        ? { orb: "think", tone: "think" }
        : voicePhase === "LISTENING" || voicePhase === "CAPTURING"
          ? { orb: "listen", tone: "active" }
          : voicePhase === "ERROR"
            ? { orb: "idle", tone: "error" }
            : { orb: "idle", tone: "muted" };
  const toggleHighlightKey = useCallback((key: string): boolean => {
    const nextVal = !highlightedKeysRef.current[key];
    setHighlightedKeys((cur) => {
      const next = { ...cur, [key]: nextVal };
      highlightedKeysRef.current = next;
      return next;
    });
    return nextVal;
  }, []);

  return (
    <aside
      className={`${styles.sidePanel} ${expanded ? styles.sidePanelExpanded : ""}`}
      style={hidden ? { display: "none" } : undefined}
      aria-hidden={hidden || undefined}
      data-expanded={expanded ? "true" : "false"}
      aria-label="Ask Tina and Transcript"
    >
      {effectiveTab === "ask" && (
        <ChatAmbientGlow
          variant={expanded ? "hero" : "drawer"}
          mode={messages.length === 0 ? "idle" : "quiet"}
          active={busy}
        />
      )}
      <div className={styles.sideTabs} style={{ padding: "8px 12px", gap: 8, alignItems: "center" }}>
        <LucianSlidingTabs
          ariaLabel="Meeting side panel"
          value={effectiveTab}
          onChange={(next) => onSideTabChange(next)}
          tabs={sideTabs}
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
              <div
                className={styles.sideBody}
                ref={chatBodyRef}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  chatFollowingRef.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
                }}
              >
                {pinnedAnswer && (
                  <div className={`${styles.chatBubble} ${styles.chatBubbleAgent}`}>
                    <div className={styles.bubbleHead}>
                      <span className={styles.tinaOrb} aria-hidden="true">
                        <WebIcon name="tinaAsk" size={10} />
                      </span>
                      <span>Tina AI (Wiki Citation)</span>
                    </div>
                    <div className={styles.bubbleBody}>
                      <CitedAnswerBlock
                        key={`${meetingId}:${pinnedAnswer.id}`}
                        meetingId={meetingId}
                        answer={pinnedAnswer}
                        verified={knowledgeVerified}
                        showQuestion
                        highlight
                        busy={busy}
                        onDismiss={dismissPinnedAnswer}
                        onInspectCitation={(ans, cit) => void inspectCitation(ans, cit)}
                        onAnswerUpdated={(updated) => syncCitedAnswerIntoState(updated, meetingId)}
                        onRetry={() => retrySavedAnswer(pinnedAnswer)}
                        retryLabel={savedAnswerNeedsReview(pinnedAnswer) ? "Review transcript" : undefined}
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
                      <span>Reload</span>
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
                      <span>Saved cited answers ({historyCitedAnswers.length})</span>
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
                            onAnswerUpdated={(updated) => syncCitedAnswerIntoState(updated, meetingId)}
                            onRetry={() => retrySavedAnswer(ans)}
                            retryLabel={savedAnswerNeedsReview(ans) ? "Review transcript" : undefined}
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
                          <TinaPetAvatar size={36} state="idle" animated />
                          {citeMode && (
                            <span className={styles.askHeroCiteBadge}>
                              <WebIcon name="shield" size={11} />
                            </span>
                          )}
                        </span>
                        <h2>Hi {firstName}!</h2>
                        <p>
                          {citeMode
                            ? "Ask with source citations and original audio playback"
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
                        if (msg.reviewTranscript || (msg.citedRequest?.transcriptSegments && msg.citedAnswer?.stale)) {
                          reviewTranscript();
                          return;
                        }
                        if (msg.citedRequest) {
                          void sendPrompt(msg.citedRequest.question, {
                            mentions: msg.citedRequest.mentions,
                            forceCite: true,
                            citedDocuments: msg.citedRequest.documents,
                            citedMeetingIds: msg.citedRequest.meetingIds,
                            citedTranscriptSegments: msg.citedRequest.transcriptSegments,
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
                        const extraMentions = msg.mentions?.filter((mt) => !msg.text.includes(`@${mt.label}`)) ?? [];
                        return (
                          <div key={msg.id} className={`${styles.chatBubble} ${styles.chatBubbleUser}`}>
                            {extraMentions.length > 0 && (
                              <div className="ux u451-sent-mentions" aria-label="Message context">
                                {extraMentions.map((mt) => (
                                  <span key={mt.id} className="u451-sent-m" title={`${mt.role}: ${mt.docPath || mt.label}`}>
                                    @{mt.label}
                                  </span>
                                ))}
                              </div>
                            )}
                            <div>{msg.text}</div>
                          </div>
                        );
                      }

                      const hasSources = hasValidSources(msg.sources);
                      const sourcesOpen = Boolean(openSourcesIds[msg.id]);
                      const sourcesListId = `meeting-sources-${msg.id}`;

                      return (
                        <div key={msg.id} className={`${styles.chatBubble} ${styles.chatBubbleAgent}`}>
                          <div className={styles.bubbleHead}>
                            <span className={styles.tinaOrb} aria-hidden="true">
                              <TinaPetAvatar
                                size={24}
                                state={deriveTinaPetState({
                                  streaming: isStreamingThis,
                                  hasError: Boolean(msg.error),
                                  hasText: Boolean(msg.text || msg.citedAnswer),
                                })}
                                animated={idx === messages.length - 1}
                              />
                            </span>
                            <span>{msg.citedAnswer ? "Tina AI (Cited)" : "Tina AI"}</span>
                          </div>

                          <div className={styles.bubbleBody}>
                            {((msg.ops && msg.ops.length > 0) ||
                              (msg.toolSteps && msg.toolSteps.length > 0) ||
                              Boolean(msg.thinking?.trim())) && (
                              <AgentActivitySteps
                                ops={msg.ops}
                                toolSteps={msg.toolSteps}
                                thinking={msg.thinking}
                                thinkingDurationSec={msg.thinkingDurationSec}
                                sources={msg.sources}
                                streaming={isStreamingThis}
                                hasAnswerText={Boolean(msg.text || msg.citedAnswer)}
                                compact
                              />
                            )}

                            {msg.citedAnswer ? (
                              <CitedAnswerBlock
                                key={`${meetingId}:${msg.citedAnswer.id}`}
                                meetingId={meetingId}
                                answer={msg.citedAnswer}
                                verified={knowledgeVerified}
                                busy={busy}
                                onInspectCitation={(ans, cit) => void inspectCitation(ans, cit)}
                                onAnswerUpdated={(updated) => syncCitedAnswerIntoState(updated, meetingId)}
                                onRetry={retryPrevious}
                                retryLabel={msg.citedRequest?.transcriptSegments && msg.citedAnswer.stale ? "Review transcript" : undefined}
                              />
                            ) : msg.text ? (
                              <div className={styles.bubbleProse}>
                                <ChatMarkdown
                                  sources={msg.sources}
                                  hideWebSourcesBlock={Boolean(msg.sources && msg.sources.length > 0) || isStreamingThis}
                                  isStreaming={isStreamingThis}
                                  interactive={!busy && !meetingsOnly}
                                  allowFollowUp={idx === messages.length - 1}
                                  allowEntityNavigation={!meetingsOnly}
                                  canSave={!busy && !meetingsOnly}
                                  canMutate={!busy && !meetingsOnly}
                                  tainted
                                  onCanvasSaved={refreshWorkspaceDocs}
                                  onWorkspaceMutated={refreshWorkspaceDocs}
                                  onFollowUp={handleOpenUiFollowUp}
                                >
                                  {msg.text}
                                </ChatMarkdown>
                              </div>
                            ) : isStreamingThis &&
                              !msg.error &&
                              !msg.thinking?.trim() &&
                              !(msg.ops && msg.ops.length > 0) &&
                              !(msg.toolSteps && msg.toolSteps.length > 0) &&
                              !msg.approvals?.some((a) => a.status === "pending" || a.status === "submitting") ? (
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
                            ) : null}

                            {!isStreamingThis && msg.stopped && !msg.error && (
                              <ResponseStoppedBanner
                                compact
                                disabled={busy}
                                canContinue={
                                  !meetingsOnly &&
                                  !msg.citedAnswer &&
                                  !msg.citedRequest &&
                                  idx === messages.length - 1 &&
                                  Boolean(msg.text.trim())
                                }
                                onContinue={() =>
                                  void sendPrompt("Continue from where you left off.", {
                                    forceChat: true,
                                    literal: true,
                                  })
                                }
                                onRetry={retryPrevious}
                              />
                            )}

                            {msg.toolSteps && msg.toolSteps.length > 0 && (() => {
                              let nextUserAnswer: string | undefined;
                              for (let k = idx + 1; k < messages.length; k += 1) {
                                if (messages[k]?.role === "user") {
                                  nextUserAnswer = messages[k].text;
                                  break;
                                }
                              }
                              const hasPendingApproval = Boolean(
                                msg.approvals?.some((a) => a.status === "pending" || a.status === "submitting"),
                              );
                              return (
                                <ToolStepGenUiCards
                                  toolSteps={msg.toolSteps}
                                  streaming={isStreamingThis}
                                  hasAnswerText={Boolean(msg.text.trim() || msg.citedAnswer)}
                                  answerText={msg.text}
                                  hasActivitySteps
                                  hasPendingApproval={hasPendingApproval}
                                  onMutated={refreshWorkspaceDocs}
                                  onHitlAnswer={(answer) => sendPrompt(answer, { forceChat: true, literal: true })}
                                  hitlDisabled={busy || meetingsOnly}
                                  isLatestAgentTurn={idx === messages.length - 1 && nextUserAnswer === undefined}
                                  nextUserAnswer={nextUserAnswer}
                                />
                              );
                            })()}

                            {msg.approvals && msg.approvals.length > 0 && (
                              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
                                {msg.approvals.map((approval) => (
                                  <LucianToolApprovalCard
                                    key={approval.approval_id}
                                    approval={approval}
                                    onDecision={(id, decision) => void respondToApproval(id, decision)}
                                  />
                                ))}
                              </div>
                            )}

                            {msg.error && (
                              <div role="alert" className={styles.bubbleError} style={msg.text ? { marginTop: 8 } : undefined}>
                                <WebIcon name="alertTriangle" size={14} />
                                <span className={styles.bubbleErrorText}>{msg.error}</span>
                                {!busy && (
                                  <button type="button" className={styles.bubbleRetryBtn} onClick={retryPrevious}>
                                    <WebIcon name="refresh" size={11} />
                                    <span>{msg.reviewTranscript ? "Review transcript" : "Retry"}</span>
                                  </button>
                                )}
                              </div>
                            )}

                            {!msg.citedAnswer && (msg.text || hasSources) && !isStreamingThis && (
                              <div className={styles.bubbleActionsWrap}>
                                <div className={styles.bubbleActions} role="group" aria-label="Response actions">
                                  {msg.text && (
                                    <>
                                      <button
                                        type="button"
                                        className={styles.bubbleActBtn}
                                        aria-label="Copy response"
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
                                    </>
                                  )}
                                  {hasSources && (
                                    <>
                                      {msg.text && <span className={styles.bubbleActionSep} aria-hidden="true" />}
                                      <SourcesBarTrigger
                                        sources={msg.sources}
                                        open={sourcesOpen}
                                        listId={sourcesListId}
                                        inline
                                        compact
                                        onToggle={() => toggleSourcesFor(msg.id)}
                                      />
                                    </>
                                  )}
                                </div>
                                {hasSources && (
                                  <SourcesBarDrawer
                                    sources={msg.sources}
                                    open={sourcesOpen}
                                    listId={sourcesListId}
                                    compact
                                  />
                                )}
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
                  <div className={styles.citeScopeBar} role="region" aria-label="Citation scope">
                    <div className={styles.citeScopeHint}>
                      <WebIcon name="shield" size={11} />
                      <span>
                        Source citations &amp; original audio; type <code>@</code> to add up to {MAX_CITED_EXTRA_MEETINGS} meetings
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

                {isLive && liveNudge && !liveNudgesMuted && (
                  <div
                    role="status"
                    aria-label="Live coaching nudge"
                    className={`${styles.liveNudgeBar} ${
                      liveNudge.severity === "warn" ? styles.liveNudgeBarWarn : styles.liveNudgeBarInfo
                    }`}
                  >
                    <div className={styles.liveNudgeMain}>
                      <span className={styles.liveNudgeBadge}>{liveNudge.title}</span>
                      <span className={styles.liveNudgeText} title={liveNudge.message}>
                        {liveNudge.message}
                      </span>
                    </div>
                    <div className={styles.liveNudgeActions}>
                      {liveNudge.actionKind !== "none" &&
                        liveNudge.actionLabel &&
                        !(meetingsOnly && liveNudge.actionKind === "lookup_question") &&
                        onLiveNudgeAction && (
                          <button
                            type="button"
                            className={styles.liveNudgeBtn}
                            onClick={() => onLiveNudgeAction(liveNudge)}
                          >
                            {liveNudge.actionLabel}
                          </button>
                        )}
                      {onToggleLiveNudgesMute && (
                        <button
                          type="button"
                          className={styles.liveNudgeIconBtn}
                          aria-label="Mute live nudges for this meeting"
                          title="Mute this meeting"
                          onClick={onToggleLiveNudgesMute}
                        >
                          <WebIcon name="volumeX" size={12} />
                        </button>
                      )}
                      {onDismissLiveNudge && (
                        <button
                          type="button"
                          className={styles.liveNudgeIconBtn}
                          aria-label="Dismiss coaching nudge"
                          title="Dismiss"
                          onClick={() => onDismissLiveNudge(liveNudge.id)}
                        >
                          <WebIcon name="close" size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {isLive && liveNudgesMuted && onToggleLiveNudgesMute && (
                  <div className={styles.liveNudgeMutedBar}>
                    <button
                      type="button"
                      className={styles.liveNudgeMutedBtn}
                      onClick={onToggleLiveNudgesMute}
                    >
                      <WebIcon name="volumeX" size={11} />
                      <span>Live nudges muted · Turn on</span>
                    </button>
                  </div>
                )}

                {messages.length > 0 && (
                  <CopilotFollowUpBar
                    messages={messages}
                    active={!hidden && !meetingsOnly && effectiveTab === "ask"}
                    disabled={busy}
                    isReadOnly={meetingsOnly}
                    surface="meeting"
                    variant={expanded ? "expanded" : "default"}
                    onSelect={(promptText) => void sendPrompt(promptText, { forceChat: true })}
                  />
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
                    onFilterKind={pickers.setMentionFilterPrefix}
                  />
                  <LucianSlashPopover
                    open={pickers.slashOpen}
                    listboxId={pickers.slashListboxId}
                    query={pickers.slashMatch?.query ?? ""}
                    items={pickers.filteredSlashCommands}
                    activeIndex={pickers.slashActiveIdx}
                    disabledIds={disabledSlashIds}
                    onHoverIndex={pickers.setSlashActiveIdx}
                    onPick={pickers.pickSlashCommand}
                  />
                  <div className="ux u451-inline-row">
                    <LucianMentionMirror
                      value={draft}
                      mentions={mentionedItems}
                      textareaRef={draftInputRef}
                      leading={pickers.activeSlash ? <LucianSlashChip command={pickers.activeSlash} onRemove={pickers.clearActiveSlash} /> : null}
                    >
                      <textarea
                        ref={draftInputRef}
                        value={draft}
                        spellCheck={mentionedItems.length === 0}
                        onChange={(e) => {
                          if (busy) return;
                          const next = e.target.value;
                          setDraft(next);
                          pickers.syncPickers(next, e.target.selectionStart ?? next.length);
                        }}
                        onClick={(e) => {
                          if (!busy) pickers.syncPickers(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
                        }}
                        onKeyUp={(e) => {
                          if (!busy && /^(ArrowLeft|ArrowRight|Home|End)$/.test(e.key)) {
                            pickers.syncPickers(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
                          }
                        }}
                        onBlur={pickers.handleBlur}
                        placeholder={
                          pickers.activeSlash?.placeholder ??
                          (citeMode
                            ? "Ask with source citations & audio… (@ add meetings or docs)"
                            : "Ask about this meeting… (@ mention, / commands)")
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
                        readOnly={busy}
                        aria-busy={busy || undefined}
                        onKeyDown={(e) => {
                          if (busy) return;
                          pickers.handleKeyDown(e);
                        }}
                      />
                    </LucianMentionMirror>
                  </div>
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
                        title="Ask with transcript citations, original audio playback & Wiki save (/cite)"
                        disabled={busy}
                        onClick={toggleCiteMode}
                      >
                        <WebIcon name="shield" size={12} />
                        <span>{citeMode ? "Cite on" : "Cite"}</span>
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
                        onClick={() => stopStream(scope)}
                      >
                        <WebIcon name="stop" size={11} />
                        <span>Stop</span>
                      </button>
                    ) : (
                      <button
                        type="submit"
                        className={styles.sendBtn}
                        disabled={!draft.trim() && !pickers.activeSlash}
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

            {((isLive && isVoiceCapablePlatform) || voiceReplies.length > 0) && (
              <div
                className={styles.voiceOrbStrip}
                data-phase={voicePhase}
                data-tone={voiceOrbVisual.tone}
                title={voiceStatus.title}
              >
                <LucianVoiceOrb
                  state={voiceOrbVisual.orb}
                  size={46}
                  ariaLabel={`TINA · ${voiceStatus.label}`}
                  label={`TINA · ${voiceStatus.label}`}
                  sublabel={
                    voiceReplies.length > 0
                      ? tinaOnly
                        ? "Đang lọc câu trả lời TINA · Nhấn orb để bỏ lọc"
                        : `${voiceReplies.length} câu trả lời · Nhấn orb để lọc`
                      : voiceStatus.title
                  }
                  onClick={() => {
                    if (voiceReplies.length > 0) {
                      smartFilter?.onClear();
                      setTinaOnly((v) => !v);
                    }
                  }}
                />
              </div>
            )}

            <div className={styles.transcriptMetaRow}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                {voiceReplies.length > 0 && !smartFilter && (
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
                {smartFilter && (
                  <button
                    type="button"
                    className={styles.activeFilterPill}
                    aria-label={`Clear ${smartFilter.label} filter`}
                    title="Showing matching source transcript segments"
                    onClick={smartFilter.onClear}
                  >
                    <span>{smartFilter.label}</span>
                    <WebIcon name="close" size={12} />
                  </button>
                )}
                {smartFilter && !meetingsOnly && isNumericMeetingId(meetingId) && visibleFilterSegments.length > 0 && (
                  <button
                    type="button"
                    className={`${styles.ghostBtn} ${styles.smartFilterAskBtn}`}
                    aria-label={`Summarize ${smartFilter.label} with Ask Tina`}
                    disabled={busy}
                    onClick={() => void askAboutFilteredTranscript()}
                  >
                    <WebIcon name="sparkleSmall" size={12} />
                    <span>Ask Tina</span>
                  </button>
                )}
                {trackerFilter && (
                  <button type="button" className={styles.activeFilterPill} onClick={onClearTracker}>
                    <span>#{trackerFilter}</span>
                    <WebIcon name="close" size={12} />
                  </button>
                )}
              </div>

              {isAudioPlaying && activeSegmentItem && (
                <button
                  type="button"
                  className={`${styles.ghostBtn} ${followPlayback ? styles.ghostBtnActive : ""}`}
                  style={{ minHeight: 26, padding: "0 8px", fontSize: 12 }}
                  aria-pressed={followPlayback}
                  title={followPlayback ? "Auto-scrolling with audio playback" : "Resume auto-scroll with audio"}
                  onClick={() => {
                    if (followPlayback) setFollowPlayback(false);
                    else jumpToPlayingSegment();
                  }}
                >
                  <WebIcon name={followPlayback ? "volume" : "pause"} size={12} />
                  <span>{followPlayback ? "Following" : "Follow paused"}</span>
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
                    if (transcriptRef.current) {
                      programmaticScrollUntilRef.current = Date.now() + 700;
                      transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
                    }
                  }}
                >
                  Latest ↓
                </button>
              )}
            </div>

            {!smartFilter && language !== "vi" && (translationError || translationSnapshot?.status === "paused") && (
              <div className={styles.translationNotice}>
                <span role="status">
                  {translationError || "Translation paused"}
                </span>
                <button
                  type="button"
                  className={styles.ghostBtn}
                  style={{ minHeight: 24, padding: "0 8px", fontSize: 11.5 }}
                  onClick={onRetryTranslation}
                >
                  Retry
                </button>
              </div>
            )}
          </div>

          <div className={styles.transcriptBody}>
          <div
            className={styles.transcriptScroll}
            ref={transcriptRef}
            onWheel={(e) => {
              const el = e.currentTarget;
              if (el.clientHeight > 0 && el.scrollHeight <= el.clientHeight + 8) return;
              lastManualTranscriptScrollAtRef.current = Date.now();
              if (isAudioPlaying && followPlayback) setFollowPlayback(false);
            }}
            onTouchMove={(e) => {
              const el = e.currentTarget;
              if (el.clientHeight > 0 && el.scrollHeight <= el.clientHeight + 8) return;
              lastManualTranscriptScrollAtRef.current = Date.now();
              if (isAudioPlaying && followPlayback) setFollowPlayback(false);
            }}
            onScroll={(e) => {
              const el = e.currentTarget;
              const atBottom = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
              followingRef.current = atBottom;
              setShowLatest(!atBottom);
              if (
                isAudioPlaying &&
                followPlayback &&
                el.scrollHeight > el.clientHeight + 8 &&
                Date.now() > programmaticScrollUntilRef.current
              ) {
                lastManualTranscriptScrollAtRef.current = Date.now();
                setFollowPlayback(false);
              }
            }}
          >
            <LucianSelectionTooltip
              containerRef={transcriptRef}
              onAskQuote={
                meetingsOnly
                  ? undefined
                  : (quote) => {
                      const prompt = `Explain and follow up on this quote from the meeting: "${quote}"`;
                      if (abortRef.current) {
                        setDraft(prompt);
                        onSideTabChange("ask");
                        emitWebToast({
                          message: "Finish or stop the current reply first — prompt placed in composer.",
                          tone: "info",
                        });
                        return;
                      }
                      void sendPrompt(prompt);
                    }
              }
              onToggleHighlight={toggleHighlightKey}
            />
            {timelineItems.length === 0 ? (
              <div className={styles.transcriptEmpty}>
                {smartFilter?.emptyMessage ?? (transcriptQuery || speakerFilter || smartFilter || trackerFilter || tinaOnly
                  ? "No transcript lines match the current filters."
                  : isLive
                    ? "Waiting for live transcript segments…"
                    : "No transcript is available for this meeting yet.")}
              </div>
            ) : (
              <>
                {hiddenEarlierCount > 0 && (
                  <div style={{ display: "flex", justifyContent: "center", padding: "6px 0 10px" }}>
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      onClick={() => setTranscriptWindowSize((cur) => cur + TRANSCRIPT_WINDOW_STEP)}
                    >
                      Show earlier transcript ({hiddenEarlierCount} more)
                    </button>
                  </div>
                )}
                {renderedTimeline.map((item) => {
                  if (item.kind === "voice-reply") {
                    const { reply, displayText, partial } = item;
                    const stateLabel = VOICE_STATE_LABEL[reply.state] || "Unconfirmed";
                    const kindLabel = reply.answer_kind ? VOICE_KIND_LABEL[reply.answer_kind] : "";
                    const safeLinks = (reply.links ?? []).filter((link) => /^https?:\/\//i.test(link.url));
                    const sourcesOpen = openSourceReplyId === reply.request_id;
                    const playbackWarning = partial
                      ? "Showing only sentences played in full."
                      : ["stopped", "failed", "unconfirmed"].includes(reply.state)
                        ? "TINA may not have finished speaking this reply."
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
                                <span>{sourcesOpen ? "Hide sources" : `Sources (${reply.source_count})`}</span>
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
                  return (
                    <TranscriptSegmentRow
                      key={item.key}
                      item={item}
                      speakerAvatarImage={resolveSpeakerAvatarImage(
                        item.speakerAvatarUrl ?? (item.speakerId ? avatarBySpeakerId.get(item.speakerId) : undefined),
                        item.speaker,
                        currentUser,
                      )}
                      isActive={isActive}
                      isJumped={jumpedSegmentKey === item.key}
                      isAudioPlaying={isAudioPlaying}
                      isRowHighlighted={Boolean(highlightedKeys[item.key])}
                      meetingStartMs={meetingStartMs}
                      language={language}
                      playbackClock={playbackClock}
                      audioVirtualSec={audioVirtualSec}
                      onSegmentClick={
                        onSegmentClick
                          ? (segId) => {
                              setFollowPlayback(true);
                              onSegmentClick(segId);
                            }
                          : undefined
                      }
                      onSeekVirtualSec={
                        onSeekVirtualSec
                          ? (sec) => {
                              setFollowPlayback(true);
                              onSeekVirtualSec(sec);
                            }
                          : undefined
                      }
                    />
                  );
                })}
              </>
            )}
          </div>
          {isAudioPlaying && activeSegmentItem && !followPlayback && (
            <button
              type="button"
              className={styles.jumpPlayingPill}
              data-testid="transcript-jump-playing"
              aria-label={`Jump to currently playing segment${activeSegmentItem.time ? ` at ${activeSegmentItem.time}` : ""}`}
              onClick={jumpToPlayingSegment}
            >
              <span className={styles.transcriptPlayingEq} aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span>
                Back to playing{activeSegmentItem.time ? ` · ${activeSegmentItem.time}` : ""}
              </span>
            </button>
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
        onJumpToSegment={(segId) => {
          onSideTabChange("transcript");
          setInternalScrollReq({ segmentId: segId, seq: ++internalScrollSeqRef.current });
          onSegmentClick?.(segId);
        }}
      />
    </aside>
  );
}
