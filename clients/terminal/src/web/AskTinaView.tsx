"use client";
/** AskTinaView — Full-page Production AI Assistant backed by TINA's resumable SSE `/api/chat`,
 *  MCP Tool Approval cards (`/api/chat/approval`), confirmed `/routine` creation, Copy/Share
 *  message actions, parsed context pills, and searchable `/api/sessions` history. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  ArrowUpRight,
  BookCheck,
  BookPlus,
  Bookmark,
  BookmarkCheck,
  CalendarClock,
  CircleStop,
  ClipboardList,
  Compass,
  CornerDownRight,
  Ellipsis,
  FileText,
  Globe,
  LayoutGrid,
  ListChecks,
  Mail,
  PanelRight,
  Paperclip,
  Scissors,
  SlidersHorizontal,
  Upload,
  Users,
  type LucideIcon,
} from "lucide-react";
import { OPEN_ENTITY_EVENT, dispatchOpenMeeting } from "../canvas/actions";
import { useUiTheme } from "../app/theme";
import { TetBrandLogo } from "./tet/TetIcons";
import { platformApiSlug } from "../surfaces/meetingId";
import { WebIcon } from "./Icons";
import { TinaPetAvatar, deriveTinaPetState } from "../ui-kit/TinaPetAvatar";
import { ScrollFade, useScrollFade } from "../ui-kit/ScrollFade";
import { AskGrainBackdrop } from "./AskGrainBackdrop";
import { RoutineCreateDialog } from "./RoutineCreateDialog";
import { SelectionActionsToolbar, formatSelectionQuote } from "./SelectionActionsToolbar";
import { AgentActivitySteps } from "./AgentActivitySteps";
import { ToolStepGenUiCards } from "./TinaCopilotProvider";
import { CopilotFollowUpBar } from "./copilotSuggestions";
import {
  ArtifactCard,
  ArtifactPane,
  buildArtifactRecord,
  extractMessageArtifact,
  type AskArtifact,
} from "./ArtifactPreview";
import { CheckpointDivider } from "./CheckpointDivider";
import { ComposerModelSelector } from "./ComposerModelSelector";
import { ComposerAttachmentsStrip } from "./ComposerAttachmentsStrip";
import { ExecutionPlanCard, deriveExecutionPlan } from "./ExecutionPlanCard";
import { MessageBranchNav } from "./MessageBranchNav";
import { PromptQueueBar, type QueuedAskPrompt } from "./PromptQueueBar";
import { SourcesBarDrawer, SourcesBarTrigger, hasValidSources } from "./SourcesBar";
import { ContextUsageMeter } from "./ContextUsageMeter";
import { WorkspaceCommitCard, extractCommittedFiles, isCommitCoveredByGenUiCards } from "./WorkspaceCommitCard";
import { LucianThinkingText } from "./lucian/LucianThinkingText";
import { LucianToolApprovalCard } from "./lucian/LucianToolApprovalCard";
import { LucianVoiceInputButton } from "./lucian/LucianVoiceInputButton";
import { animatePromptSend, LucianPromptAction, LucianPromptBox } from "./lucian/LucianPromptBox";
import { LucianSkeletonList } from "./lucian/LucianSkeletonCard";
import { LucianExpandingSearchBar, highlightSearchMatch } from "./lucian/LucianExpandingSearchBar";
import { LucianSessionHighlight } from "./lucian/LucianSessionHighlight";
import { LucianUndoDeletePill, type PendingUndoDelete } from "./lucian/LucianUndoDeletePill";
import { LucianHoldToDelete } from "./lucian/LucianHoldToDelete";
import { LucianSessionContextMenu, type SessionContextMenuTarget } from "./lucian/LucianSessionContextMenu";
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
  parseSessionTitle,
  type SessionTitleKind,
  type SlashCommandDef,
} from "./lucian/LucianSlashPicker";
import { useChatComposerPickers } from "./lucian/useChatComposerPickers";
import {
  COMPOSER_ATTACHMENT_ACCEPT,
  MAX_COMPOSER_FILES,
  MAX_COMPOSER_FILE_BYTES,
  buildMentionCatalog,
  chatStreamTimeoutMessage,
  formatAttachmentsPrompt,
  parsePromptContextBlocks,
  saveReplyToKnowledge,
  uploadComposerFiles,
  type PendingAttachment,
  type UploadedWorkspaceFile,
} from "./chatComposerUtils";
import {
  hydrateHistoryTurnMeta,
  readAskSessionFromUrl,
  readInflightAskTurn,
  readStoredAskSession,
  syncAskSessionUrl,
  writeInflightAskTurn,
  writeStoredAskSession,
} from "./askSessionPersistence";
import { emitWebToast } from "./lucian/webToast";
import { ChatMarkdown } from "./openui/ChatMarkdown";
import { isSessionExternalTainted, openuiToMarkdown } from "./openui/openuiGuard";
import { startStreamingDictation, type StreamingDictation } from "../ui-kit/micDictation";
import { deleteSession, listSessions, sessionHistory, type SessionSummary } from "../surfaces/sessionsApi";
import { listWorkspaceTree, readActiveSet } from "../surfaces/workspaceApi";
import type { MeetingGrounding } from "../surfaces/chatStream";
import { computeTurnTotalTokens, type ChatSource, type ChatUsage, type ToolStepRecord } from "../surfaces/chatMeta";
import { useResumableChatStream } from "./useResumableChatStream";
import { isRoutineCommand, routineDescription, stripContextBlocks } from "../surfaces/chat";
import { ApiError, presentError } from "../surfaces/apiClient";
import type { FocusPayload, MeetingFocus } from "../surfaces/chatContext";
import { meetingPhase, type MeetingMock } from "../surfaces/meetingModel";
import type { ToolApprovalDecision, ToolApprovalState } from "../workbench/toolApproval";

interface AgentBranchSnapshot {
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
  commit?: string;
  error?: string;
  stopped?: boolean;
  grounding?: MeetingGrounding;
}

interface ChatMessage {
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
  commit?: string;
  error?: string;
  stopped?: boolean;
  branches?: AgentBranchSnapshot[];
  activeBranchIdx?: number;
  checkpoint?: boolean;
  mentions?: MentionTarget[];
  uploadedFiles?: UploadedWorkspaceFile[];
  meetingFocus?: MeetingFocus;
  grounding?: MeetingGrounding;
}

function snapshotAgentBranch(msg: ChatMessage): AgentBranchSnapshot {
  return {
    text: msg.text,
    ...(msg.thinking !== undefined ? { thinking: msg.thinking } : {}),
    ...(msg.thinkingDurationSec !== undefined ? { thinkingDurationSec: msg.thinkingDurationSec } : {}),
    ...(msg.ops !== undefined ? { ops: msg.ops } : {}),
    ...(msg.toolSteps !== undefined ? { toolSteps: msg.toolSteps } : {}),
    ...(msg.sources !== undefined ? { sources: msg.sources } : {}),
    ...(msg.usage !== undefined ? { usage: msg.usage } : {}),
    ...(msg.model !== undefined ? { model: msg.model } : {}),
    ...(msg.provider !== undefined ? { provider: msg.provider } : {}),
    ...(msg.approvals !== undefined ? { approvals: msg.approvals } : {}),
    ...(msg.commit !== undefined ? { commit: msg.commit } : {}),
    ...(msg.error !== undefined ? { error: msg.error } : {}),
    ...(msg.stopped !== undefined ? { stopped: msg.stopped } : {}),
    ...(msg.grounding !== undefined ? { grounding: msg.grounding } : {}),
  };
}

function applyAgentBranch(
  msg: ChatMessage,
  snap: AgentBranchSnapshot,
  branches: AgentBranchSnapshot[],
  activeBranchIdx: number,
): ChatMessage {
  return {
    id: msg.id,
    role: "agent",
    text: snap.text,
    thinking: snap.thinking,
    thinkingDurationSec: snap.thinkingDurationSec,
    ops: snap.ops,
    toolSteps: snap.toolSteps,
    sources: snap.sources,
    usage: snap.usage,
    model: snap.model,
    provider: snap.provider,
    approvals: snap.approvals,
    commit: snap.commit,
    error: snap.error,
    stopped: snap.stopped,
    grounding: snap.grounding,
    checkpoint: msg.checkpoint,
    branches,
    activeBranchIdx,
  };
}

const MAX_QUEUED_PROMPTS = 5;

const scopeDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function meetingScopeDate(meeting: MeetingMock): string {
  const time = Date.parse(meeting.start_time ?? meeting.scheduled_at ?? meeting.end_time ?? "");
  return Number.isFinite(time) ? scopeDate.format(time) : `Session #${meeting.id}`;
}

export type AskTinaPrompt = {
  text: string;
  mode: "send" | "draft";
  startNew?: boolean;
  mentions?: MentionTarget[];
  meetingId?: string;
  focus?: MeetingFocus;
};

function newSessionId(): string {
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function parseSessionMs(stamp?: string | number | null): number {
  if (stamp == null || stamp === "") return 0;
  const ms =
    typeof stamp === "number"
      ? stamp > 1e12
        ? stamp
        : stamp * 1000
      : /^\d+(?:\.\d+)?$/.test(stamp.trim())
        ? Number(stamp) > 1e12
          ? Number(stamp)
          : Number(stamp) * 1000
        : Date.parse(stamp);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function formatSessionStamp(stamp?: string | number | null): string {
  const ms = parseSessionMs(stamp);
  if (!ms) return "";
  const diffMin = Math.floor((Date.now() - ms) / 60_000);
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHrs = Math.floor(diffMin / 60);
  if (diffHrs < 24) return `${diffHrs}h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

type SessionTimeBucket = "Today" | "Yesterday" | "Previous 7 days" | "Older";

function sessionTimeBucket(stamp?: string | number | null): SessionTimeBucket {
  const ms = parseSessionMs(stamp);
  if (!ms) return "Older";
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ms >= startToday) return "Today";
  if (ms >= startToday - 86_400_000) return "Yesterday";
  if (ms >= startToday - 7 * 86_400_000) return "Previous 7 days";
  return "Older";
}

const SESSION_KIND_META: Record<SessionTitleKind, { label: string; Icon: LucideIcon }> = {
  recap: { label: "Meeting recap", Icon: FileText },
  coach: { label: "Communication coaching", Icon: Compass },
  clip: { label: "Meeting highlights", Icon: Scissors },
  prep: { label: "Pre-meeting brief", Icon: ClipboardList },
  draft: { label: "Follow-up draft", Icon: Mail },
  tasks: { label: "Action items", Icon: ListChecks },
  research: { label: "Research", Icon: Globe },
  council: { label: "Council review", Icon: Users },
  ui: { label: "Interactive UI", Icon: LayoutGrid },
  widget: { label: "Mini-app widget", Icon: SlidersHorizontal },
  routine: { label: "Routine", Icon: CalendarClock },
};

function sessionPresentation(rawTitle?: string | null): { kind: SessionTitleKind | null; title: string } {
  if (!rawTitle) return { kind: null, title: "Untitled conversation" };
  let cleaned = rawTitle;
  // Older servers saved a flattened prefix, sometimes with the whole question truncated.
  const prefix = /^\s*\[Context: Space "/;
  if (prefix.test(cleaned)) {
    const body = parsePromptContextBlocks(cleaned).body;
    if (body !== cleaned) {
      cleaned = body;
    } else {
      const question = cleaned.match(/^\s*\[Context: Space ".*?\]\s+(.+)$/)?.[1];
      if (!question || question === "…") return { kind: null, title: "Untitled conversation" };
      cleaned = question;
    }
  }
  return parseSessionTitle(cleaned);
}

function conversationTitle(title?: string | null): string {
  return sessionPresentation(title).title;
}

export type AskActivityStatus = "idle" | "busy" | "approval";

function TinaBrandMark({ width = 22, height = 24 }: { width?: number; height?: number }) {
  const [uiTheme] = useUiTheme();
  if (uiTheme === "tet-2027") {
    return <TetBrandLogo size={Math.max(width, height)} className="tina-web-brand-mark" />;
  }
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={width}
      height={height}
      viewBox="0 0 104 112"
      aria-hidden="true"
      className="tina-web-brand-mark"
    >
      <g fill="#176B5B">
        <path d="M22 12h52c10 0 18 8 18 18v34c0 10-8 18-18 18H42L22 98V82C12 82 4 74 4 64V30c0-10 8-18 18-18Z" />
      </g>
      <g stroke="#FFFFFF">
        <path d="M29 35h38M48 35v30" fill="none" strokeWidth="9" strokeLinecap="round" />
      </g>
    </svg>
  );
}

export function AskTinaView({
  meetings,
  initialPrompt,
  onConsumeInitialPrompt,
  isActive = true,
  onActivityChange,
  hideModelSettings = false,
  onOpenModelSettings,
  onOpenKnowledgeDoc,
  homePanel,
}: {
  meetings: MeetingMock[];
  initialPrompt: AskTinaPrompt | null;
  onConsumeInitialPrompt: () => void;
  isActive?: boolean;
  onActivityChange?: (status: AskActivityStatus) => void;
  hideModelSettings?: boolean;
  onOpenModelSettings?: () => void;
  onOpenKnowledgeDoc?: (docPath: string, wsSlug?: string) => void;
  homePanel?: { docked: boolean; onToggleDock: () => void; onMinimize: () => void };
}) {
  const starterId = useId();
  const bootSessionRef = useRef<string | null>(
    initialPrompt?.startNew ? null : readAskSessionFromUrl() ?? readStoredAskSession(),
  );
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionQuery, setSessionQuery] = useState("");
  const [activeSession, setActiveSession] = useState<string>(() => bootSessionRef.current ?? newSessionId());
  const [sessionPersisted, setSessionPersisted] = useState<boolean>(() => Boolean(bootSessionRef.current));
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [selectedMeetingId, setSelectedMeetingId] = useState<string>("");
  const [includeSchedule, setIncludeSchedule] = useState(false);
  const includeScheduleRef = useRef(includeSchedule);
  includeScheduleRef.current = includeSchedule;
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [dictating, setDictating] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionHistoryFailed, setSessionHistoryFailed] = useState(false);
  const [sessionListError, setSessionListError] = useState<string | null>(null);
  const [sessionListLoading, setSessionListLoading] = useState(true);
  const [actionFeedback, setActionFeedback] = useState<Record<string, string>>({});
  const [savingMsgIds, setSavingMsgIds] = useState<Record<string, boolean>>({});
  const [openActionMenu, setOpenActionMenu] = useState<{
    msgId: string;
    openDown: boolean;
    alignRight: boolean;
  } | null>(null);
  const actionMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const actionMenuRef = useRef<HTMLDivElement | null>(null);
  const openActionMenuId = openActionMenu?.msgId ?? null;
  const [deletingSessions, setDeletingSessions] = useState<Record<string, boolean>>({});
  const [clearingAll, setClearingAll] = useState(false);
  const [pendingUndoDelete, setPendingUndoDelete] = useState<PendingUndoDelete | null>(null);
  const pendingUndoDeleteRef = useRef<PendingUndoDelete | null>(null);
  pendingUndoDeleteRef.current = pendingUndoDelete;
  const [restoredSessionId, setRestoredSessionId] = useState<string | null>(null);
  const [undoAnnouncement, setUndoAnnouncement] = useState<{ text: string; seq: number }>({
    text: "",
    seq: 0,
  });
  const [contextMenu, setContextMenu] = useState<SessionContextMenuTarget | null>(null);
  const undoTokenRef = useRef(0);
  const deletedWasActiveRef = useRef<string | null>(null);
  const restoredTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressResetTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTriggeredRef = useRef<{ sessionId: string; at: number } | null>(null);
  const feedbackTimersRef = useRef<Map<string, number>>(new Map());
  const [narrowHistoryViewport, setNarrowHistoryViewport] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 960px)").matches
      : false,
  );
  const [fullHistoryCollapsed, setFullHistoryCollapsed] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 960px)").matches
      : false,
  );
  const [homeHistoryOpen, setHomeHistoryOpen] = useState(false);
  const inHomePanel = Boolean(homePanel);
  const sidebarCollapsed = inHomePanel ? !homeHistoryOpen : fullHistoryCollapsed;
  const mobileHistoryDrawer = !inHomePanel && narrowHistoryViewport && !fullHistoryCollapsed;
  const historyOverlay = inHomePanel && homeHistoryOpen;
  const historyId = useId();
  const scopeMenuId = useId();
  const historyToggleRef = useRef<HTMLButtonElement>(null);
  const fullHistoryToggleRef = useRef<HTMLButtonElement>(null);
  const historySearchRef = useRef<HTMLInputElement>(null);
  const historyNewBtnRef = useRef<HTMLButtonElement>(null);
  const sessionListRef = useRef<HTMLDivElement>(null);
  const panelTitleRef = useRef<HTMLHeadingElement>(null);
  const scopeTriggerRef = useRef<HTMLButtonElement>(null);
  const scopeMenuRef = useRef<HTMLDivElement>(null);
  const sessionListSeqRef = useRef(0);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(max-width: 960px)");
    const onChange = (e: MediaQueryListEvent) => {
      setNarrowHistoryViewport(e.matches);
      if (e.matches) setFullHistoryCollapsed(true);
    };
    setNarrowHistoryViewport(mql.matches);
    if (mql.matches) setFullHistoryCollapsed(true);
    mql.addEventListener?.("change", onChange);
    return () => mql.removeEventListener?.("change", onChange);
  }, []);

  useEffect(() => {
    if (inHomePanel) panelTitleRef.current?.focus({ preventScroll: true });
    else setHomeHistoryOpen(false);
  }, [inHomePanel]);

  useEffect(() => {
    if (!historyOverlay) return;
    const target = sessionQuery.trim() ? historySearchRef.current : historyNewBtnRef.current;
    target?.focus({ preventScroll: true });
  }, [historyOverlay]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!mobileHistoryDrawer) return;
    const target = sessionQuery.trim() ? historySearchRef.current : historyNewBtnRef.current;
    target?.focus({ preventScroll: true });
  }, [mobileHistoryDrawer]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const feedbackTimers = feedbackTimersRef.current;
    return () => {
      if (restoredTimerRef.current !== null) window.clearTimeout(restoredTimerRef.current);
      if (longPressTimerRef.current !== null) window.clearTimeout(longPressTimerRef.current);
      if (longPressResetTimerRef.current !== null) window.clearTimeout(longPressResetTimerRef.current);
      feedbackTimers.forEach((timerId) => window.clearTimeout(timerId));
      feedbackTimers.clear();
      const pending = pendingUndoDeleteRef.current;
      if (pending) {
        pendingUndoDeleteRef.current = null;
        void deleteSession(pending.id).catch(() => {});
      }
    };
  }, []);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [canNativeShare, setCanNativeShare] = useState(false);
  const [openSourcesIds, setOpenSourcesIds] = useState<Record<string, boolean>>({});
  const [showScrollDown, setShowScrollDown] = useState(false);

  useEffect(() => {
    setCanNativeShare(typeof navigator !== "undefined" && typeof navigator.share === "function");
  }, []);

  const toggleSourcesFor = useCallback((msgId: string) => {
    setOpenSourcesIds((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
  }, []);
  const [unreadWhileScrolledUp, setUnreadWhileScrolledUp] = useState(false);
  const [streamingAgentId, setStreamingAgentId] = useState<string | null>(null);
  const [queuedPrompts, setQueuedPrompts] = useState<QueuedAskPrompt[]>([]);
  const queuedPromptsRef = useRef<QueuedAskPrompt[]>(queuedPrompts);
  queuedPromptsRef.current = queuedPrompts;
  const pendingDequeueRef = useRef(false);
  const [workspaceDocs, setWorkspaceDocs] = useState<string[]>([]);
  const [activeSpaces, setActiveSpaces] = useState<Array<{ slug: string; name?: string | null }>>([]);
  const [mentionedTargets, setMentionedTargets] = useState<MentionTarget[]>([]);
  const [routineRequest, setRoutineRequest] = useState<string | null>(null);
  const [activeArtifactMsgId, setActiveArtifactMsgId] = useState<string | null>(null);
  const artifactTriggerRef = useRef<HTMLButtonElement | null>(null);

  const historyRef = useRef<AbortController | null>(null);
  const initialPromptSessionRef = useRef<{ prompt: AskTinaPrompt; session: string } | null>(null);
  const dictRef = useRef<StreamingDictation | null>(null);
  const stoppingDictRef = useRef<StreamingDictation | null>(null);
  const micStartTokenRef = useRef(0);
  const micStartingRef = useRef(false);
  const micPrefixRef = useRef("");
  const endRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const scopeWrapRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachmentsRef = useRef<PendingAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;
  const isActiveRef = useRef<boolean>(isActive);
  isActiveRef.current = isActive;
  const activeSessionRef = useRef<string>(activeSession);
  activeSessionRef.current = activeSession;
  const savingMsgIdsRef = useRef<Record<string, boolean>>({});
  const submitComposerRef = useRef<() => void>(() => undefined);
  const sendInstantSlashRef = useRef<(cmd: SlashCommandDef) => void>(() => undefined);

  useEffect(() => {
    if (!openActionMenuId) return;
    const raf = window.requestAnimationFrame(() => {
      const firstItem = actionMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
      firstItem?.focus({ preventScroll: true });
    });
    const onPointerDown = (e: MouseEvent) => {
      if (actionMenuWrapRef.current?.contains(e.target as Node)) return;
      setOpenActionMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        const triggerEl = actionMenuWrapRef.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
        setOpenActionMenu(null);
        triggerEl?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openActionMenuId]);

  const toggleActionMenu = useCallback((msgId: string, triggerEl: HTMLButtonElement) => {
    setOpenActionMenu((cur) => {
      if (cur?.msgId === msgId) return null;
      const rect = triggerEl.getBoundingClientRect();
      const scrollRect = scrollRef.current?.getBoundingClientRect();
      const spaceAbove = scrollRect ? rect.top - scrollRect.top : rect.top;
      const rightEdge = scrollRect ? scrollRect.right : window.innerWidth;
      return {
        msgId,
        openDown: spaceAbove < 110,
        alignRight: rightEdge - rect.left < 192,
      };
    });
  }, []);

  const handleActionMenuKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      actionMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
    );
    if (items.length === 0) return;
    const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(currentIdx + 1) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(currentIdx - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      setOpenActionMenu(null);
    }
  }, []);

  const loadSessionList = useCallback(() => {
    const seq = ++sessionListSeqRef.current;
    setSessionListLoading(true);
    void listSessions()
      .then((rows) => {
        if (seq !== sessionListSeqRef.current) return;
        // Hide ephemeral single-shot Meeting AI Skill runs (`skill-*`) so they don't clutter Ask Tina history.
        setSessions(rows.filter((row) => !row.session.startsWith("skill-") && !row.session.startsWith("live-lookup-")));
        setSessionListError(null);
      })
      .catch((err: unknown) => {
        if (seq !== sessionListSeqRef.current) return;
        const { headline } = presentError(err);
        const unavailable = err instanceof ApiError && err.status === 404 &&
          err.detail === "agent endpoints are disabled in meetings mode";
        setSessionListError(unavailable ? "Chat history is unavailable for this account." : headline);
      })
      .finally(() => {
        if (seq === sessionListSeqRef.current) setSessionListLoading(false);
      });
  }, []);

  const {
    busy,
    setBusy,
    phase,
    setPhase,
    abortRef,
    inflightRef,
    persistedTurnCountRef,
    runStream: runChatStream,
    respondToApproval: respondToStreamApproval,
    stopStream,
    abortPreservingInflight,
  } = useResumableChatStream<ChatMessage>({
    setMessages,
    messagesRef,
    writeInflight: (_scopeKey, snapshot) => writeInflightAskTurn(snapshot),
    rejectedMessage: "Workspace governance rejected changes from this turn.",
    modelFailureFallback: "Model inference failed. Check Settings → Models.",
    isScopeStillActive: (expectedSession) => !expectedSession || activeSessionRef.current === expectedSession,
    onApprovalRequest: () => {
      if (!isActiveRef.current) {
        emitWebToast({ message: "Tina needs your approval in Ask Tina", tone: "info" });
      }
    },
    onApprovalResolved: (resolved) => {
      emitWebToast({
        message:
          resolved.outcome === "approved"
            ? "Tool action approved"
            : resolved.outcome === "denied"
              ? "Tool action denied"
              : `Tool approval ${resolved.outcome}`,
        tone: resolved.outcome === "approved" ? "success" : "info",
      });
    },
    onCommit: () => {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("tina:tasks-changed"));
      }
    },
    onTurnComplete: ({ sawTurnError, aborted }) => {
      setStreamingAgentId(null);
      if (!aborted && !sawTurnError && queuedPromptsRef.current.length > 0) {
        pendingDequeueRef.current = true;
      } else {
        pendingDequeueRef.current = false;
      }
      loadSessionList();
      if (!aborted && !isActiveRef.current) {
        emitWebToast({
          message: sawTurnError
            ? "Ask Tina encountered an error"
            : "Tina finished replying in Ask Tina",
          tone: sawTurnError ? "error" : "success",
        });
      }
    },
  });

  useEffect(() => {
    setOpenActionMenu(null);
  }, [activeSession, busy]);

  useEffect(() => {
    loadSessionList();
    let mounted = true;
    void listWorkspaceTree()
      .then((files) => {
        if (mounted && Array.isArray(files)) setWorkspaceDocs(files);
      })
      .catch(() => undefined);
    void readActiveSet()
      .then((res) => {
        if (mounted && Array.isArray(res?.active)) {
          setActiveSpaces(res.active.map((m) => ({ slug: m.slug, name: m.name })));
        }
      })
      .catch(() => undefined);
    return () => {
      mounted = false;
      micStartTokenRef.current += 1;
      micStartingRef.current = false;
      abortPreservingInflight();
      historyRef.current?.abort();
      historyRef.current = null;
      dictRef.current?.cancel();
      dictRef.current = null;
      stoppingDictRef.current?.cancel();
      stoppingDictRef.current = null;
      for (const att of attachmentsRef.current) {
        if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
      }
    };
  }, [abortPreservingInflight, loadSessionList]);

  useEffect(() => {
    if (!scopeMenuOpen) return;
    const focusTimer = window.setTimeout(() => {
      const selected =
        scopeMenuRef.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]') ??
        scopeMenuRef.current?.querySelector<HTMLButtonElement>('[role="option"]');
      selected?.focus({ preventScroll: true });
    }, 0);
    const onPointerDown = (e: PointerEvent) => {
      if (scopeWrapRef.current && !scopeWrapRef.current.contains(e.target as Node)) {
        setScopeMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setScopeMenuOpen(false);
        scopeTriggerRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [scopeMenuOpen]);

  const { progress: scrollFadeProgress, syncScrollFade } = useScrollFade(
    scrollRef,
    `${activeSession}:${messages.length === 0 ? "empty" : "filled"}`,
  );

  const handleThreadScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    syncScrollFade();
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 96;
    isNearBottomRef.current = nearBottom;
    if (nearBottom) setUnreadWhileScrolledUp(false);
    setShowScrollDown(!nearBottom && el.scrollHeight > el.clientHeight + 120);
  }, [syncScrollFade]);

  const prefersReducedMotion = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const scrollToBottom = useCallback(() => {
    isNearBottomRef.current = true;
    setShowScrollDown(false);
    setUnreadWhileScrolledUp(false);
    endRef.current?.scrollIntoView?.({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "end",
    });
  }, []);

  useEffect(() => {
    if (!isNearBottomRef.current) {
      if (busy && messages.length > 0) {
        setUnreadWhileScrolledUp(true);
      }
      return;
    }
    endRef.current?.scrollIntoView?.({
      behavior: busy || prefersReducedMotion() ? "auto" : "smooth",
      block: "end",
    });
  }, [busy, messages, phase]);

  useEffect(() => {
    const el = composerRef.current;
    if (!el || !isActive) return;
    const previousHeight = el.offsetHeight;
    el.style.transition = "none";
    el.style.height = "auto";
    const height = Math.min(el.scrollHeight, 180);
    if (height === previousHeight || previousHeight === 0) {
      el.style.height = height > 0 ? `${height}px` : "";
      el.style.transition = "";
      return;
    }
    el.style.height = `${previousHeight}px`;
    void el.offsetHeight;
    el.style.transition = "";
    el.style.height = `${height}px`;
  }, [draft, isActive]);

  const filteredSessions = useMemo(() => {
    const q = sessionQuery.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter((s) =>
      `${conversationTitle(s.title)} ${formatSessionStamp(s.last_active || s.created)}`
        .toLowerCase()
        .includes(q),
    );
  }, [sessions, sessionQuery]);

  const groupedSessions = useMemo(() => {
    const order: SessionTimeBucket[] = ["Today", "Yesterday", "Previous 7 days", "Older"];
    const map = new Map<SessionTimeBucket, SessionSummary[]>();
    for (const s of filteredSessions) {
      const bucket = sessionTimeBucket(s.last_active || s.created);
      const list = map.get(bucket) ?? [];
      list.push(s);
      map.set(bucket, list);
    }
    return order
      .map((bucket) => ({ bucket, items: map.get(bucket) ?? [] }))
      .filter((g) => g.items.length > 0);
  }, [filteredSessions]);

  const selectedMeeting = useMemo(
    () => meetings.find((m) => m.id === selectedMeetingId) ?? null,
    [meetings, selectedMeetingId],
  );

  const latestRecording = useMemo(
    () =>
      meetings.reduce<MeetingMock | undefined>((latest, meeting) => {
        if (meeting.status !== "past" || !meeting.has_recording) return latest;
        if (!latest) return meeting;
        const rawStamp = meeting.end_time ?? meeting.start_time ?? "";
        const rawLatest = latest.end_time ?? latest.start_time ?? "";
        const ts = Date.parse(rawStamp);
        const latestTs = Date.parse(rawLatest);
        if (Number.isFinite(ts) && Number.isFinite(latestTs)) {
          return ts > latestTs ? meeting : latest;
        }
        return rawStamp > rawLatest ? meeting : latest;
      }, undefined),
    [meetings],
  );

  const suggestedMeeting = selectedMeeting ?? latestRecording;

  const allMentionTargets = useMemo<MentionTarget[]>(
    () =>
      buildMentionCatalog({
        meetings,
        spaces: activeSpaces,
        workspaceDocs,
      }),
    [meetings, activeSpaces, workspaceDocs],
  );

  const handlePickMentionExtra = useCallback((target: MentionTarget) => {
    if (target.kind === "meeting" && target.meetingId) {
      setSelectedMeetingId(target.meetingId);
    } else if (target.kind === "schedule") {
      setIncludeSchedule(true);
    }
  }, []);

  const handleRemoveMentionExtra = useCallback(
    (target: MentionTarget) => {
      if (target.kind === "meeting" && target.meetingId && target.meetingId === selectedMeetingId) {
        setSelectedMeetingId("");
      } else if (target.kind === "schedule") {
        setIncludeSchedule(false);
      }
    },
    [selectedMeetingId],
  );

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
    textareaRef: composerRef,
    mentionCatalog: allMentionTargets,
    mentionLimit: 10,
    disabledSlashIds,
    mentionedTargets,
    setMentionedTargets,
    onPickMentionExtra: handlePickMentionExtra,
    onRemoveMentionExtra: handleRemoveMentionExtra,
    onInstantSlash: (cmd) => sendInstantSlashRef.current(cmd),
    onSubmit: () => submitComposerRef.current(),
  });
  const closePickersRef = useRef(pickers.closePickers);
  closePickersRef.current = pickers.closePickers;
  const clearActiveSlashRef = useRef(pickers.clearActiveSlash);
  clearActiveSlashRef.current = pickers.clearActiveSlash;

  const addPendingFiles = useCallback((incoming: File[]) => {
    if (incoming.length === 0) return;
    setSessionError(null);
    const next: PendingAttachment[] = [];
    for (const file of incoming) {
      if (file.size > MAX_COMPOSER_FILE_BYTES) {
        emitWebToast({ message: `File “${file.name}” exceeds the 25 MB limit.`, tone: "error" });
        continue;
      }
      const isImage = file.type.startsWith("image/");
      const previewUrl = isImage && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : undefined;
      next.push({
        id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        file,
        isImage,
        previewUrl,
        status: "ready",
      });
    }
    if (next.length === 0) return;
    const prev = attachmentsRef.current;
    const remaining = Math.max(0, MAX_COMPOSER_FILES - prev.length);
    if (remaining === 0) {
      for (const a of next) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      emitWebToast({ message: `Up to ${MAX_COMPOSER_FILES} attachments per message.`, tone: "info" });
      return;
    }
    const kept = next.slice(0, remaining);
    const dropped = next.slice(remaining);
    for (const extra of dropped) {
      if (extra.previewUrl) URL.revokeObjectURL(extra.previewUrl);
    }
    if (dropped.length > 0) {
      emitWebToast({
        message: `Up to ${MAX_COMPOSER_FILES} attachments per message. Added ${kept.length} of ${next.length}.`,
        tone: "info",
      });
    }
    const updated = [...prev, ...kept];
    attachmentsRef.current = updated;
    setAttachments(updated);
  }, []);

  const removeAttachment = useCallback((id: string) => {
    const prev = attachmentsRef.current;
    const found = prev.find((a) => a.id === id);
    if (!found) return;
    if (found.previewUrl) URL.revokeObjectURL(found.previewUrl);
    const updated = prev.filter((a) => a.id !== id);
    attachmentsRef.current = updated;
    setAttachments(updated);
  }, []);

  const clearAttachments = useCallback(() => {
    const prev = attachmentsRef.current;
    for (const a of prev) {
      if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
    }
    attachmentsRef.current = [];
    setAttachments([]);
  }, []);

  const switchSession = useCallback((sessionId: string, opts?: { persist?: boolean }) => {
    const persist = opts?.persist ?? false;
    inflightRef.current = null;
    persistedTurnCountRef.current = 0;
    writeInflightAskTurn(null);
    abortRef.current?.abort();
    abortRef.current = null;
    historyRef.current?.abort();
    historyRef.current = null;
    setActiveSession(sessionId);
    setSessionPersisted(persist);
    if (persist) {
      writeStoredAskSession(sessionId);
      if (isActiveRef.current) syncAskSessionUrl(sessionId);
    } else {
      writeStoredAskSession(null);
      if (isActiveRef.current) syncAskSessionUrl(null);
    }
    setMessages([]);
    setSessionError(null);
    setSessionHistoryFailed(false);
    setBusy(false);
    setPhase(null);
    setStreamingAgentId(null);
    setQueuedPrompts([]);
    pendingDequeueRef.current = false;
    setUnreadWhileScrolledUp(false);
    setHistoryLoading(false);
    setOpenSourcesIds({});
    setOpenActionMenu(null);
    setActiveArtifactMsgId(null);
    artifactTriggerRef.current = null;
  }, [abortRef, inflightRef, persistedTurnCountRef, setBusy, setPhase]);

  const startFreshConversation = useCallback(
    (opts?: { toast?: string }) => {
      const nextId = newSessionId();
      setContextMenu(null);
      switchSession(nextId);
      setDraft("");
      setSelectedMeetingId("");
      includeScheduleRef.current = false;
      setIncludeSchedule(false);
      setMentionedTargets([]);
      clearAttachments();
      closePickersRef.current();
      clearActiveSlashRef.current();
      if (opts?.toast) {
        emitWebToast({ message: opts.toast, tone: "info" });
      }
      return nextId;
    },
    [clearAttachments, switchSession],
  );

  const activeConversationTitle = useMemo(() => {
    const match = sessions.find((s) => s.session === activeSession);
    if (!match) return messages.length > 0 ? "Ask Tina" : "New conversation";
    const title = conversationTitle(match.title);
    if (title !== "Untitled conversation") return title;
    const question = messages.find((message) => message.role === "user");
    return question ? parsePromptContextBlocks(question.text).body.slice(0, 60) : "New conversation";
  }, [sessions, activeSession, messages]);

  const setTransientFeedback = useCallback((msgId: string, label: string) => {
    setActionFeedback((cur) => ({ ...cur, [msgId]: label }));
    const existing = feedbackTimersRef.current.get(msgId);
    if (existing !== undefined) window.clearTimeout(existing);
    const timerId = window.setTimeout(() => {
      feedbackTimersRef.current.delete(msgId);
      setActionFeedback((cur) => {
        if (cur[msgId] !== label) return cur;
        const next = { ...cur };
        delete next[msgId];
        return next;
      });
    }, 2200);
    feedbackTimersRef.current.set(msgId, timerId);
  }, []);

  const saveMessageToKnowledge = useCallback(
    async (replyText: string, msgId?: string, titleOverride?: string) => {
      const lockKey = msgId || "__slash_save__";
      if (savingMsgIdsRef.current[lockKey]) return;
      savingMsgIdsRef.current = { ...savingMsgIdsRef.current, [lockKey]: true };
      setSavingMsgIds(savingMsgIdsRef.current);
      try {
        const fallbackTitle =
          activeConversationTitle !== "New conversation" && activeConversationTitle !== "Ask Tina"
            ? activeConversationTitle
            : undefined;
        const titleHint = titleOverride?.trim() || fallbackTitle;
        const { path } = await saveReplyToKnowledge({ replyText, titleHint });
        if (msgId) setTransientFeedback(msgId, "Saved");
        emitWebToast({ message: `Saved to Knowledge: ${path}`, tone: "success" });
        void listWorkspaceTree()
          .then((files) => {
            if (Array.isArray(files)) setWorkspaceDocs(files);
          })
          .catch(() => undefined);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not save reply to Knowledge.";
        if (msgId) setTransientFeedback(msgId, "Save failed");
        emitWebToast({ message: msg, tone: "error" });
      } finally {
        const next = { ...savingMsgIdsRef.current };
        delete next[lockKey];
        savingMsgIdsRef.current = next;
        setSavingMsgIds(next);
      }
    },
    [activeConversationTitle, setTransientFeedback],
  );

  const sendMessage = useCallback(
    async (
      rawPrompt: string,
      meetingOverrideId?: string,
      focusOverride?: MeetingFocus,
      opts?: {
        mentions?: MentionTarget[];
        uploadedFiles?: UploadedWorkspaceFile[];
        reuseAgentId?: string;
        literal?: boolean;
      },
    ): Promise<boolean> => {
      const trimmed = rawPrompt.trim();
      const uploadedFiles = opts?.uploadedFiles ?? [];
      if ((!trimmed && uploadedFiles.length === 0) || abortRef.current || historyRef.current) return false;
      if (!opts?.literal && isRoutineCommand(trimmed)) {
        setRoutineRequest(routineDescription(trimmed));
        return false;
      }

      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const mentionCtx = compileMentionContext(opts?.mentions ?? []);
      const effectiveMeetingId =
        (meetingOverrideId ?? focusOverride?.meeting_id ?? selectedMeetingId) ||
        mentionCtx.primaryMeetingId ||
        "";
      const meeting = meetings.find((m) => m.id === effectiveMeetingId);

      const compiled = opts?.literal
        ? { kind: "send" as const, displayPrompt: trimmed, wirePrompt: trimmed, research: false, cite: false }
        : compileSlashPrompt(trimmed, {
            tz,
            meetingTitle: meeting ? meeting.title_custom || meeting.title : focusOverride?.title,
          });
      if (compiled.kind === "instant") {
        if (compiled.commandId === "new") {
          startFreshConversation({ toast: "Started a new conversation" });
        } else if (compiled.commandId === "schedule") {
          const next = !includeScheduleRef.current;
          includeScheduleRef.current = next;
          setIncludeSchedule(next);
          if (!next) {
            setMentionedTargets((prev) => prev.filter((m) => m.kind !== "schedule"));
          }
          emitWebToast({
            message: next ? "Today's schedule context enabled" : "Today's schedule context disabled",
            tone: "info",
          });
        } else if (compiled.commandId === "save") {
          const lastAgent = [...messagesRef.current].reverse().find((m) => m.role === "agent" && m.text.trim());
          if (!lastAgent) {
            emitWebToast({ message: "No Tina reply to save yet.", tone: "info" });
          } else {
            void saveMessageToKnowledge(lastAgent.text, lastAgent.id);
          }
        } else if (compiled.commandId === "cite") {
          emitWebToast({
            message: "Use /cite inside a meeting panel for transcript citations.",
            tone: "info",
          });
        }
        return false;
      }
      if (compiled.kind === "error") {
        setSessionError(compiled.message);
        emitWebToast({ message: compiled.message, tone: "error" });
        return false;
      }

      isNearBottomRef.current = true;
      setShowScrollDown(false);
      setSessionError(null);

      const attachBlock = formatAttachmentsPrompt(uploadedFiles);
      const wireParts = [compiled.wirePrompt, mentionCtx.contextBlock, attachBlock].filter(Boolean);
      const wirePrompt = wireParts.join("\n\n");
      const displayPrompt =
        compiled.displayPrompt ||
        `Attached files: ${uploadedFiles.map((f) => f.name).join(", ")}`;

      const meetingContext: MeetingFocus | undefined = effectiveMeetingId
        ? {
            ...(focusOverride?.meeting_id === effectiveMeetingId ? focusOverride : undefined),
            kind: "meeting",
            meeting_id: effectiveMeetingId,
            native_id: meeting?.native_id || effectiveMeetingId,
            title: meeting?.title_custom || meeting?.title || focusOverride?.title,
            ...(meeting ? {
              platform: platformApiSlug(meeting.platform),
              status: meeting.live_status,
              scheduled_at: meeting.scheduled_at,
              workspace_id: meeting.workspace_id,
            } : {}),
          }
        : focusOverride;
      const effectiveFocus: FocusPayload | null = meetingContext ?? mentionCtx.fallbackFocus ?? null;
      const priorTurnCount = persistedTurnCountRef.current;
      const reuseAgentId = opts?.reuseAgentId;
      const userId = `u-${Date.now()}`;
      const agentId = reuseAgentId ?? `a-${Date.now() + 1}`;
      setSessionPersisted(true);
      writeStoredAskSession(activeSession);
      if (isActiveRef.current) syncAskSessionUrl(activeSession);
      if (reuseAgentId) {
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== reuseAgentId || m.role !== "agent") return m;
            const curSnap = snapshotAgentBranch(m);
            const hasSubstantiveBranch = curSnap.text.trim().length > 0;
            const emptySnap: AgentBranchSnapshot = { text: "", ops: [], approvals: [] };
            if (!hasSubstantiveBranch) {
              if (m.branches && m.branches.length > 0) {
                const curBranches = [...m.branches];
                const curIdx = m.activeBranchIdx ?? curBranches.length - 1;
                curBranches[curIdx] = emptySnap;
                return applyAgentBranch(m, emptySnap, curBranches, curIdx);
              }
              return {
                ...m,
                text: "",
                thinking: undefined,
                thinkingDurationSec: undefined,
                ops: [],
                toolSteps: undefined,
                sources: undefined,
                usage: undefined,
                model: undefined,
                provider: undefined,
                commit: undefined,
                error: undefined,
                stopped: undefined,
                approvals: [],
                grounding: undefined,
              };
            }
            const curBranches = m.branches ? [...m.branches] : [curSnap];
            const curIdx = m.activeBranchIdx ?? curBranches.length - 1;
            curBranches[curIdx] = curSnap;
            const nextBranches = [...curBranches, emptySnap];
            return applyAgentBranch(m, emptySnap, nextBranches, nextBranches.length - 1);
          }),
        );
      } else {
        setMessages((prev) => [
          ...prev,
          {
            id: userId,
            role: "user",
            text: displayPrompt,
            mentions: opts?.mentions?.length ? opts.mentions : undefined,
            uploadedFiles: uploadedFiles.length ? uploadedFiles : undefined,
            meetingFocus: meetingContext,
          },
          { id: agentId, role: "agent", text: "", ops: [], approvals: [] },
        ]);
      }
      setStreamingAgentId(agentId);

      const effectiveIncludeSchedule = includeSchedule || mentionCtx.includeSchedule;
      const isPrep =
        (meeting ? meetingPhase(meeting) === "prep" : false) ||
        meetingContext?.status === "idle" ||
        meetingContext?.status === "scheduled";

      await runChatStream({
        scopeKey: "ask-tina",
        session: activeSession,
        agentId,
        prompt: wirePrompt,
        displayPrompt,
        active: effectiveFocus ?? undefined,
        research: compiled.research || undefined,
        priorTurnCount,
        context: {
          tz,
          surface: meetingContext
            ? { list: "meetings", tab: { kind: isPrep ? "meetingPrep" : "meeting" } }
            : effectiveFocus?.kind === "file"
              ? { list: "files", tab: { kind: "doc" } }
              : { list: "ask" },
          focus: effectiveFocus,
          ...(effectiveIncludeSchedule ? { include: { schedule: true } } : {}),
        },
      });
      return true;
    },
    [activeSession, includeSchedule, meetings, runChatStream, saveMessageToKnowledge, selectedMeetingId, startFreshConversation],
  );

  const respondToApproval = (approvalId: string, decision: ToolApprovalDecision) =>
    respondToStreamApproval(approvalId, decision, activeSession, activeSession);

  const openSession = useCallback(async (sessionId: string) => {
    if (pendingUndoDeleteRef.current?.id === sessionId) {
      pendingUndoDeleteRef.current = null;
      setPendingUndoDelete(null);
    }
    switchSession(sessionId, { persist: true });
    const controller = new AbortController();
    historyRef.current = controller;
    setHistoryLoading(true);
    try {
      const hist = await sessionHistory(sessionId, controller.signal);
      if (controller.signal.aborted) return;
      persistedTurnCountRef.current = hist.turns.length;
      setSessionHistoryFailed(false);
      setMessages(
        hist.turns.map((t, idx) => ({
          id: `${sessionId}-${idx}`,
          role: t.role === "user" ? "user" : "agent",
          text: stripContextBlocks(t.text || ""),
          ...(t.role === "user" ? {} : hydrateHistoryTurnMeta(t)),
        })),
      );
    } catch (err) {
      if (!controller.signal.aborted) {
        setSessionHistoryFailed(true);
        setSessionError(presentError(err).headline);
      }
    } finally {
      if (historyRef.current === controller) {
        historyRef.current = null;
        setHistoryLoading(false);
      }
    }
  }, [switchSession]);

  const handleDeleteSession = useCallback(async (sessionId: string) => {
    if (deletingSessions[sessionId] || clearingAll) return;
    setDeletingSessions((cur) => ({ ...cur, [sessionId]: true }));
    setSessionError(null);
    try {
      await deleteSession(sessionId);
      sessionListSeqRef.current += 1;
      setSessions((prev) => prev.filter((row) => row.session !== sessionId));
      if (activeSessionRef.current === sessionId) {
        switchSession(newSessionId());
      }
      emitWebToast({ message: "Conversation deleted", tone: "info" });
    } catch (err) {
      setSessionError(presentError(err).headline);
    } finally {
      setDeletingSessions((cur) => {
        const next = { ...cur };
        delete next[sessionId];
        return next;
      });
    }
  }, [clearingAll, deletingSessions, switchSession]);

  const commitPendingDelete = useCallback(
    (sessionId: string) => {
      if (pendingUndoDeleteRef.current?.id === sessionId) {
        pendingUndoDeleteRef.current = null;
        setPendingUndoDelete(null);
      }
      if (deletedWasActiveRef.current === sessionId) {
        deletedWasActiveRef.current = null;
      }
      void handleDeleteSession(sessionId);
    },
    [handleDeleteSession],
  );

  const stageDeleteSession = useCallback(
    (sessionId: string, title: string, viaKeyboard: boolean) => {
      if (deletingSessions[sessionId] || clearingAll) return;
      const previous = pendingUndoDeleteRef.current;
      if (previous && previous.id !== sessionId) {
        pendingUndoDeleteRef.current = null;
        void handleDeleteSession(previous.id);
      }
      setContextMenu(null);
      setRestoredSessionId((cur) => (cur === sessionId ? null : cur));
      deletedWasActiveRef.current = activeSession === sessionId ? sessionId : null;
      if (activeSession === sessionId) {
        switchSession(newSessionId());
      }
      const nextPending: PendingUndoDelete = {
        id: sessionId,
        title,
        token: ++undoTokenRef.current,
        keyboard: viaKeyboard,
      };
      pendingUndoDeleteRef.current = nextPending;
      setPendingUndoDelete(nextPending);
      setUndoAnnouncement((cur) => ({
        text: `${title} deleted. You can undo for 5 seconds`,
        seq: cur.seq + 1,
      }));
    },
    [activeSession, clearingAll, deletingSessions, handleDeleteSession, switchSession],
  );

  const handleUndoDelete = useCallback(
    (sessionId: string, viaKeyboard: boolean) => {
      const current = pendingUndoDeleteRef.current;
      if (!current || current.id !== sessionId) return;
      pendingUndoDeleteRef.current = null;
      setPendingUndoDelete(null);
      setRestoredSessionId(sessionId);
      setUndoAnnouncement((cur) => ({
        text: `${current.title} restored`,
        seq: cur.seq + 1,
      }));
      if (restoredTimerRef.current !== null) window.clearTimeout(restoredTimerRef.current);
      restoredTimerRef.current = window.setTimeout(() => {
        setRestoredSessionId((cur) => (cur === sessionId ? null : cur));
        restoredTimerRef.current = null;
      }, 800);

      if (deletedWasActiveRef.current === sessionId && messagesRef.current.length === 0) {
        deletedWasActiveRef.current = null;
        void openSession(sessionId);
      } else {
        deletedWasActiveRef.current = null;
      }

      if (viaKeyboard) {
        window.requestAnimationFrame(() => {
          const rows = sessionListRef.current?.querySelectorAll<HTMLButtonElement>(".tina-web-session-row");
          if (!rows) return;
          for (let i = 0; i < rows.length; i += 1) {
            if (rows[i]?.dataset.sessionId === sessionId) {
              rows[i]?.focus({ preventScroll: true });
              break;
            }
          }
        });
      }
    },
    [openSession],
  );

  const handleClearAllSessions = async () => {
    if (clearingAll || sessions.length === 0) return;
    pendingUndoDeleteRef.current = null;
    setPendingUndoDelete(null);
    setContextMenu(null);
    const targets = sessions.map((s) => s.session);
    setClearingAll(true);
    setSessionError(null);
    try {
      const deletedIds = new Set<string>();
      let firstError: unknown = null;
      let cursor = 0;
      const workerCount = Math.min(4, targets.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < targets.length) {
            const id = targets[cursor++];
            try {
              await deleteSession(id);
              deletedIds.add(id);
            } catch (err) {
              if (firstError === null) firstError = err;
            }
          }
        }),
      );
      if (deletedIds.size > 0) {
        sessionListSeqRef.current += 1;
        setSessions((prev) => prev.filter((row) => !deletedIds.has(row.session)));
        if (deletedIds.has(activeSessionRef.current)) {
          switchSession(newSessionId());
        }
        emitWebToast({
          message: `Cleared ${deletedIds.size} ${deletedIds.size === 1 ? "conversation" : "conversations"}`,
          tone: "info",
        });
      }
      if (firstError !== null) {
        setSessionError(presentError(firstError).headline);
        loadSessionList();
      }
    } finally {
      setClearingAll(false);
    }
  };

  const cancelMic = useCallback(() => {
    micStartTokenRef.current += 1;
    micStartingRef.current = false;
    micPrefixRef.current = "";
    if (stoppingDictRef.current) {
      const stopping = stoppingDictRef.current;
      stoppingDictRef.current = null;
      stopping.cancel();
    }
    if (!dictRef.current) {
      setDictating(false);
      return;
    }
    const active = dictRef.current;
    dictRef.current = null;
    setDictating(false);
    active.cancel();
  }, []);

  // Sync persisted session ID with URL (?nav=ask&session=...) & sessionStorage whenever active
  useEffect(() => {
    if (sessionPersisted) {
      writeStoredAskSession(activeSession);
      if (isActive) syncAskSessionUrl(activeSession);
    } else {
      writeStoredAskSession(null);
      if (isActive) syncAskSessionUrl(null);
    }
  }, [activeSession, sessionPersisted, isActive]);

  // Pause mic/popovers & commit pending undo delete when navigating away; restore scroll on return
  useEffect(() => {
    if (!isActive) {
      cancelMic();
      setScopeMenuOpen(false);
      setContextMenu(null);
      closePickersRef.current();
      const pending = pendingUndoDeleteRef.current;
      if (pending) {
        commitPendingDelete(pending.id);
      }
    } else if (isNearBottomRef.current) {
      endRef.current?.scrollIntoView?.({ block: "end" });
    }
  }, [isActive, cancelMic, commitPendingDelete]);

  // Report background reply / pending tool-approval status to WebSidebar
  const hasPendingApproval = useMemo(
    () =>
      messages.some(
        (m) =>
          m.role === "agent" &&
          m.approvals?.some((a) => a.status === "pending" || a.status === "submitting"),
      ),
    [messages],
  );
  const activityStatus: AskActivityStatus = hasPendingApproval ? "approval" : busy ? "busy" : "idle";
  useEffect(() => {
    onActivityChange?.(activityStatus);
  }, [activityStatus, onActivityChange]);

  const latestContextMeta = useMemo(() => {
    let latest: { usage: ChatUsage; model?: string; provider?: string } | null = null;
    let sessionTotalTokens = 0;
    for (const m of messages) {
      if (m.role !== "agent" || !m.usage) continue;
      latest = { usage: m.usage, model: m.model, provider: m.provider };
      sessionTotalTokens += computeTurnTotalTokens(m.usage, m.model, m.provider);
    }
    return latest ? { ...latest, sessionTotalTokens } : null;
  }, [messages]);

  // Restore saved session on mount (e.g. after F5 reload or ?nav=ask&session=...) and resume any in-flight turn
  useEffect(() => {
    const bootSession = bootSessionRef.current;
    if (!bootSession) return;
    const savedInflight = readInflightAskTurn();
    const matchingInflight = savedInflight && savedInflight.session === bootSession ? savedInflight : null;
    const cameFromUrl = readAskSessionFromUrl() === bootSession;

    const controller = new AbortController();
    historyRef.current = controller;
    setHistoryLoading(true);
    void (async () => {
      let mapped: ChatMessage[] = [];
      let historyFailed = false;
      let notFound = false;
      try {
        const hist = await sessionHistory(bootSession, controller.signal);
        if (controller.signal.aborted) return;
        persistedTurnCountRef.current = hist.turns.length;
        mapped = hist.turns.map((t, idx) => ({
          id: `${bootSession}-${idx}`,
          role: t.role === "user" ? "user" : "agent",
          text: stripContextBlocks(t.text || ""),
          ...(t.role === "user" ? {} : hydrateHistoryTurnMeta(t)),
        }));
      } catch (err) {
        if (controller.signal.aborted) return;
        historyFailed = true;
        notFound = err instanceof ApiError && err.status === 404;
      } finally {
        if (historyRef.current === controller) {
          historyRef.current = null;
          setHistoryLoading(false);
        }
      }
      if (controller.signal.aborted) return;

      if (matchingInflight) {
        const lastTurn = mapped[mapped.length - 1];
        const completedInHistory =
          !historyFailed &&
          mapped.length >= matchingInflight.priorTurnCount + 2 &&
          lastTurn?.role === "agent" &&
          Boolean(lastTurn.text.trim());
        if (completedInHistory) {
          setMessages(mapped);
          writeInflightAskTurn(null);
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
        const resumedMessages: ChatMessage[] = [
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
        ];
        setMessages(resumedMessages);
        void runChatStream({
          scopeKey: "ask-tina",
          session: bootSession,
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
      } else if (notFound || (!cameFromUrl && !historyFailed)) {
        writeStoredAskSession(null);
        if (isActiveRef.current) syncAskSessionUrl(null);
        setSessionPersisted(false);
        setActiveSession(newSessionId());
      } else if (historyFailed) {
        setSessionHistoryFailed(true);
        setSessionError("Could not load this conversation.");
      }
    })();
    return () => {
      controller.abort();
      if (historyRef.current === controller) {
        historyRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!initialPrompt || !isActive) return;
    if (initialPrompt.startNew) {
      const started = initialPromptSessionRef.current;
      if (started?.prompt !== initialPrompt) {
        // Send after the new session and cleared context have rendered.
        const session = startFreshConversation();
        initialPromptSessionRef.current = { prompt: initialPrompt, session };
        return;
      }
      if (started.session !== activeSession) return;
    }

    const { text, mode, meetingId, focus, mentions } = initialPrompt;
    const draftOnly = mode === "draft" || text.startsWith("/routine");
    if (!draftOnly && (busy || historyLoading || abortRef.current || historyRef.current)) return;
    initialPromptSessionRef.current = null;
    onConsumeInitialPrompt();
    const resolvedMeetingId = meetingId ?? focus?.meeting_id;
    if (resolvedMeetingId) setSelectedMeetingId(resolvedMeetingId);
    if (draftOnly) {
      setDraft(text);
      if (mentions?.length) setMentionedTargets(mentions);
    } else if (text.trim()) {
      void sendMessage(text, resolvedMeetingId, focus, { mentions });
    }
  }, [activeSession, busy, historyLoading, initialPrompt, isActive, onConsumeInitialPrompt, sendMessage, startFreshConversation]);

  // Follow browser Back/Forward navigation across ?nav=ask&session=...
  useEffect(() => {
    const onPopState = () => {
      const urlSession = readAskSessionFromUrl();
      if (urlSession && urlSession !== activeSessionRef.current) {
        void openSession(urlSession);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [openSession]);

  const mergeDictatedDraft = useCallback((spoken: string) => {
    const clean = spoken.trim();
    const prefix = micPrefixRef.current;
    if (!clean) return prefix;
    return prefix ? `${prefix} ${clean}` : clean;
  }, []);

  const toggleMic = useCallback(async () => {
    if (micStartingRef.current) {
      cancelMic();
      return;
    }
    if (dictRef.current) {
      const active = dictRef.current;
      dictRef.current = null;
      const stopToken = ++micStartTokenRef.current;
      stoppingDictRef.current = active;
      setDictating(false);
      try {
        const finalText = await active.stop().catch(() => "");
        if (micStartTokenRef.current === stopToken && finalText.trim()) {
          setDraft(mergeDictatedDraft(finalText));
        }
      } finally {
        micPrefixRef.current = "";
        if (stoppingDictRef.current === active) stoppingDictRef.current = null;
      }
      return;
    }
    const token = ++micStartTokenRef.current;
    micStartingRef.current = true;
    micPrefixRef.current = draftRef.current.trimEnd();
    setDictating(true);
    try {
      const handle = await startStreamingDictation({
        onUpdate: (confirmed, pending) => {
          if (micStartTokenRef.current !== token) return;
          const text = [confirmed, pending].filter(Boolean).join(" ").trim();
          if (text) setDraft(mergeDictatedDraft(text));
        },
        onError: (msg) => {
          if (micStartTokenRef.current !== token) return;
          setSessionError(msg);
          emitWebToast({ message: msg, tone: "error" });
        },
      });
      if (micStartTokenRef.current !== token) {
        handle.cancel();
        return;
      }
      dictRef.current = handle;
    } catch (err) {
      if (micStartTokenRef.current !== token) return;
      micPrefixRef.current = "";
      setDictating(false);
      const msg = err instanceof Error ? err.message : "Microphone dictation is unavailable.";
      setSessionError(msg);
      emitWebToast({ message: msg, tone: "error" });
    } finally {
      if (micStartTokenRef.current === token) {
        micStartingRef.current = false;
      }
    }
  }, [cancelMic, mergeDictatedDraft]);

  const handleToggleMic = useCallback(() => {
    void toggleMic();
  }, [toggleMic]);

  const getMicLevels = useCallback((barCount: number) => {
    return dictRef.current?.getLevels?.(barCount) ?? null;
  }, []);

  // Esc stops an active streaming turn when no dialog, menu, or popover is open
  useEffect(() => {
    if (!isActive || !busy) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (
        scopeMenuOpen ||
        openActionMenu ||
        contextMenu ||
        routineRequest !== null ||
        pickers.mentionOpen ||
        pickers.slashOpen
      ) {
        return;
      }
      const overlays = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]');
      for (const node of overlays) {
        if (node.getAttribute("aria-hidden") === "true") continue;
        if (node.tagName === "DIALOG" && !(node as HTMLDialogElement).open) continue;
        return;
      }
      e.preventDefault();
      stopStream("ask-tina");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    busy,
    contextMenu,
    isActive,
    openActionMenu,
    pickers.mentionOpen,
    pickers.slashOpen,
    routineRequest,
    scopeMenuOpen,
    stopStream,
  ]);

  const refreshWorkspaceDocsAfterSave = useCallback(() => {
    void listWorkspaceTree()
      .then((files) => {
        if (Array.isArray(files)) setWorkspaceDocs(files);
      })
      .catch(() => undefined);
  }, []);

  const handleOpenUiFollowUp = useCallback(
    (p: string) => sendMessage(p, undefined, undefined, { literal: true }),
    [sendMessage],
  );

  const copyMessage = async (msgId: string, text: string) => {
    try {
      await navigator.clipboard.writeText(openuiToMarkdown(text));
      setTransientFeedback(msgId, "Copied");
      emitWebToast("Copied response to clipboard");
    } catch {
      setTransientFeedback(msgId, "Copy unavailable");
      emitWebToast({ message: "Copy unavailable", tone: "error" });
    }
  };

  const copyUserPrompt = async (msgId: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setTransientFeedback(msgId, "Copied");
      emitWebToast("Copied message to clipboard");
    } catch {
      setTransientFeedback(msgId, "Copy unavailable");
      emitWebToast({ message: "Copy unavailable", tone: "error" });
    }
  };

  const shareMessage = async (msgId: string, text: string) => {
    const cleanText = openuiToMarkdown(text);
    try {
      if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
        await navigator.share({ title: "Ask Tina response", text: cleanText });
        setTransientFeedback(msgId, "Shared");
        emitWebToast("Shared response");
      } else {
        await navigator.clipboard.writeText(cleanText);
        setTransientFeedback(msgId, "Copied to share");
        emitWebToast("Copied response to share");
      }
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        setTransientFeedback(msgId, "Share unavailable");
        emitWebToast({ message: "Share unavailable", tone: "error" });
      }
    }
  };

  const retryFromMessage = useCallback(
    (agentIndex: number) => {
      if (busy || historyLoading) return;
      const targetAgent = messages[agentIndex];
      const isLatestAgent =
        targetAgent?.role === "agent" && targetAgent.id === messages[messages.length - 1]?.id;
      const reuseAgentId = isLatestAgent ? targetAgent.id : undefined;
      for (let i = agentIndex - 1; i >= 0; i--) {
        const userMsg = messages[i];
        if (userMsg?.role === "user") {
          void sendMessage(userMsg.text, userMsg.meetingFocus?.meeting_id, userMsg.meetingFocus, {
            mentions: userMsg.mentions,
            uploadedFiles: userMsg.uploadedFiles,
            reuseAgentId,
          });
          return;
        }
      }
    },
    [busy, historyLoading, messages, sendMessage],
  );

  const switchMessageBranch = useCallback((msgId: string, nextIndex: number) => {
    setMessages((prev) =>
      prev.map((m) => {
        if (m.id !== msgId || m.role !== "agent" || !m.branches || m.branches.length <= 1) return m;
        const curIdx = m.activeBranchIdx ?? m.branches.length - 1;
        const clamped = Math.max(0, Math.min(m.branches.length - 1, nextIndex));
        if (clamped === curIdx) return m;
        const nextBranches = [...m.branches];
        nextBranches[curIdx] = snapshotAgentBranch(m);
        return applyAgentBranch(m, nextBranches[clamped], nextBranches, clamped);
      }),
    );
  }, []);

  const toggleCheckpoint = useCallback((msgId: string) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === msgId ? { ...m, checkpoint: !m.checkpoint } : m)),
    );
  }, []);

  const branchFromCheckpoint = useCallback(
    (agentIndex: number) => {
      const target = messagesRef.current[agentIndex];
      if (!target || target.role !== "agent") return;
      let userPrompt = "";
      for (let i = agentIndex - 1; i >= 0; i -= 1) {
        if (messagesRef.current[i]?.role === "user") {
          userPrompt = parsePromptContextBlocks(messagesRef.current[i].text).body;
          break;
        }
      }
      const excerpt = openuiToMarkdown(target?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 260);
      const shaHint = target?.commit && /^[0-9a-f]{7,40}$/i.test(target.commit)
        ? ` (checkpoint ${target.commit.slice(0, 7)})`
        : "";
      startFreshConversation({ toast: "Started a new branch from checkpoint" });
      const seeded = [
        `Continuing from previous checkpoint${shaHint}:`,
        userPrompt ? `Original question: ${userPrompt.slice(0, 180)}` : "",
        excerpt ? `Prior conclusion: ${excerpt}` : "",
        "",
        "Next step: ",
      ]
        .filter((line, idx, arr) => line !== "" || arr[idx - 1] !== "")
        .join("\n");
      setDraft(seeded);
      window.requestAnimationFrame(() => composerRef.current?.focus());
    },
    [startFreshConversation],
  );

  const requestRevertCommit = useCallback((commitSha: string, toolSteps?: ToolStepRecord[]) => {
    const shortSha = commitSha.slice(0, 7);
    const files = extractCommittedFiles(toolSteps)
      .map((f) => f.path)
      .slice(0, 6);
    const fileNote = files.length > 0 ? ` affecting ${files.join(", ")}` : "";
    const revertPrompt = `Please review and revert the workspace changes from commit ${shortSha}${fileNote}, restoring the previous content safely.`;
    setDraft((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${revertPrompt}` : revertPrompt));
    emitWebToast({ message: `Revert prompt ready for ${shortSha} — press Send to confirm`, tone: "info" });
    window.requestAnimationFrame(() => composerRef.current?.focus());
  }, []);

  const enqueueFollowUp = useCallback(
    (rawText: string, mentions: MentionTarget[]) => {
      const trimmed = rawText.trim();
      if (!trimmed) return false;
      if (isRoutineCommand(trimmed)) {
        emitWebToast({ message: "Wait for the active reply before creating a routine.", tone: "info" });
        return false;
      }
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const precheck = compileSlashPrompt(trimmed, {
        tz,
        meetingTitle: selectedMeeting ? selectedMeeting.title_custom || selectedMeeting.title : undefined,
      });
      if (precheck.kind === "error") {
        setSessionError(precheck.message);
        emitWebToast({ message: precheck.message, tone: "error" });
        return false;
      }
      if (precheck.kind === "instant") {
        emitWebToast({ message: `Finish the current reply before running ${trimmed}.`, tone: "info" });
        return false;
      }
      if (queuedPromptsRef.current.length >= MAX_QUEUED_PROMPTS) {
        emitWebToast({ message: `Queue is full (up to ${MAX_QUEUED_PROMPTS} follow-ups).`, tone: "info" });
        return false;
      }
      const item: QueuedAskPrompt = {
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text: trimmed,
        mentions,
        meetingId: selectedMeetingId || undefined,
      };
      setQueuedPrompts((prev) => [...prev, item]);
      setDraft("");
      setMentionedTargets([]);
      pickers.closePickers();
      emitWebToast({ message: "Queued follow-up message", tone: "info" });
      return true;
    },
    [pickers, selectedMeeting, selectedMeetingId],
  );

  useEffect(() => {
    if (busy || historyLoading || uploading || !pendingDequeueRef.current) return;
    const [next, ...rest] = queuedPromptsRef.current;
    if (!next) {
      pendingDequeueRef.current = false;
      return;
    }
    pendingDequeueRef.current = false;
    setQueuedPrompts(rest);
    void sendMessage(next.text, next.meetingId, undefined, { mentions: next.mentions });
  }, [busy, historyLoading, sendMessage, uploading]);

  const editUserMessage = useCallback((rawText: string) => {
    const clean = parsePromptContextBlocks(rawText).body;
    setDraft(clean);
    composerRef.current?.focus();
  }, []);

  const handleAskSelection = useCallback((selectedText: string) => {
    const quoted = `${formatSelectionQuote(selectedText)}\n\n`;
    setDraft((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${quoted}` : quoted));
    window.requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, []);

  const handleCreateTaskFromSelection = useCallback((selectedText: string) => {
    const snippet = formatSelectionQuote(selectedText);
    const prompt = `Create a task from this note (include priority & due date if mentioned):\n${snippet}\n`;
    setDraft(prompt);
    window.requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, []);

  const onComposerPaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = Array.from(e.clipboardData?.items ?? [])
        .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
        .map((item) => item.getAsFile())
        .filter((f): f is File => Boolean(f));
      if (files.length === 0) return;
      e.preventDefault();
      addPendingFiles(files);
    },
    [addPendingFiles],
  );

  const onComposerDrop = useCallback(
    (e: DragEvent<HTMLFormElement>) => {
      e.preventDefault();
      setDragOver(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length > 0) addPendingFiles(files);
    },
    [addPendingFiles],
  );

  const submitComposer = useCallback(async () => {
    const trimmed = pickers.composeSlashPrompt(draft);
    const hasFiles = attachments.length > 0;
    if ((!trimmed && !hasFiles) || uploading || historyLoading) return;
    if (busy) {
      if (hasFiles) {
        emitWebToast({ message: "Wait for the current response before sending file attachments.", tone: "info" });
        return;
      }
      enqueueFollowUp(trimmed, mentionedTargets);
      pickers.clearActiveSlash();
      return;
    }
    if (isRoutineCommand(trimmed)) {
      pickers.closePickers();
      pickers.clearActiveSlash();
      void sendMessage(trimmed);
      return;
    }

    // Validate & handle slash commands BEFORE uploading files or clearing draft/attachments.
    if (trimmed) {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const precheck = compileSlashPrompt(trimmed, {
        tz,
        meetingTitle: selectedMeeting ? selectedMeeting.title_custom || selectedMeeting.title : undefined,
      });
      if (precheck.kind === "error") {
        setSessionError(precheck.message);
        emitWebToast({ message: precheck.message, tone: "error" });
        return;
      }
      if (precheck.kind === "instant") {
        animatePromptSend(composerRef.current, draft);
        setDraft("");
        pickers.closePickers();
        pickers.clearActiveSlash();
        void sendMessage(trimmed);
        return;
      }
    }

    const text = trimmed;
    const mentionsSnapshot = mentionedTargets;
    const pendingFiles = attachments.map((a) => a.file);
    const sessionAtSubmit = activeSessionRef.current;

    let uploadedFiles: UploadedWorkspaceFile[] = [];
    if (pendingFiles.length > 0) {
      const submittedIds = new Set(attachments.map((att) => att.id));
      setUploading(true);
      setSessionError(null);
      setAttachments((prev) =>
        prev.map((att) => (submittedIds.has(att.id) ? { ...att, status: "uploading", error: undefined } : att)),
      );
      try {
        uploadedFiles = await uploadComposerFiles(pendingFiles);
        if (activeSessionRef.current === sessionAtSubmit) {
          setAttachments((prev) =>
            prev.map((att) => (submittedIds.has(att.id) ? { ...att, status: "uploaded", error: undefined } : att)),
          );
        }
        void listWorkspaceTree()
          .then((files) => {
            if (Array.isArray(files)) setWorkspaceDocs(files);
          })
          .catch(() => undefined);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "File upload failed.";
        if (activeSessionRef.current === sessionAtSubmit) {
          setAttachments((prev) =>
            prev.map((att) => (submittedIds.has(att.id) ? { ...att, status: "error", error: msg } : att)),
          );
          setSessionError(msg);
          emitWebToast({ message: msg, tone: "error" });
        }
        setUploading(false);
        return;
      }
      setUploading(false);
      if (activeSessionRef.current !== sessionAtSubmit) {
        return;
      }
      clearAttachments();
    }

    animatePromptSend(composerRef.current, text);
    if (pickers.composeSlashPrompt(draftRef.current) === text) setDraft("");
    pickers.closePickers();
    pickers.clearActiveSlash();
    setMentionedTargets([]);
    setSessionHistoryFailed(false);
    void sendMessage(text, undefined, undefined, { mentions: mentionsSnapshot, uploadedFiles });
  }, [
    attachments,
    busy,
    clearAttachments,
    draft,
    enqueueFollowUp,
    historyLoading,
    mentionedTargets,
    pickers,
    selectedMeeting,
    sendMessage,
    uploading,
  ]);

  submitComposerRef.current = () => {
    void submitComposer();
  };
  sendInstantSlashRef.current = (cmd) => {
    void sendMessage(cmd.command);
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitComposer();
  };

  const emptyConversation = !historyLoading && messages.length === 0 && !sessionHistoryFailed;
  const draftStarter = (text: string) => {
    setDraft(text);
    pickers.closePickers();
    setMentionedTargets([]);
    composerRef.current?.focus();
  };
  const historyIssue = sessionListError && (
    <div className="tina-web-ask-history-issue">
      <span role="alert">{sessionListError}</span>
      <button type="button" onClick={loadSessionList} disabled={sessionListLoading}>
        {sessionListLoading ? "Checking…" : "Retry history"}
      </button>
    </div>
  );

  const lastMessageId = messages[messages.length - 1]?.id;

  const { artifactByMsgId, artifactList, latestResearchMsgId } = useMemo(() => {
    const byId = new Map<string, AskArtifact>();
    const list: AskArtifact[] = [];
    let latestResearchId: string | undefined;
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (!msg || msg.role !== "agent") continue;
      const isStreamingThis = busy && (streamingAgentId ? msg.id === streamingAgentId : msg.id === lastMessageId);
      const isPinnedOpen = activeArtifactMsgId === msg.id;
      if (!msg.text.trim() && !(isPinnedOpen && isStreamingThis)) continue;
      let prevUser = "";
      for (let j = i - 1; j >= 0; j -= 1) {
        if (messages[j]?.role === "user") {
          prevUser = parsePromptContextBlocks(messages[j].text).body;
          break;
        }
      }
      const branchTotal = msg.branches?.length ?? 1;
      const branchLabel = branchTotal > 1 ? `v${(msg.activeBranchIdx ?? 0) + 1}/${branchTotal}` : undefined;
      const auto = extractMessageArtifact({
        messageId: msg.id,
        text: msg.text,
        userPrompt: prevUser,
        sources: msg.sources,
        toolSteps: msg.toolSteps,
        branchLabel,
        streaming: isStreamingThis,
      });
      if (auto) {
        byId.set(msg.id, auto);
        list.push(auto);
        if (auto.kind === "research" && auto.sourcePath && !auto.streaming) {
          latestResearchId = msg.id;
        }
      } else if (isPinnedOpen) {
        const manual = buildArtifactRecord({
          messageId: msg.id,
          text: msg.text,
          userPrompt: prevUser,
          sources: msg.sources,
          toolSteps: msg.toolSteps,
          branchLabel,
          streaming: isStreamingThis,
        });
        list.push(manual);
      }
    }
    return { artifactByMsgId: byId, artifactList: list, latestResearchMsgId: latestResearchId };
  }, [activeArtifactMsgId, busy, lastMessageId, messages, streamingAgentId]);

  const activeArtifact = useMemo(
    () => (activeArtifactMsgId ? artifactList.find((a) => a.messageId === activeArtifactMsgId) ?? null : null),
    [activeArtifactMsgId, artifactList],
  );

  useEffect(() => {
    if (activeArtifactMsgId && !activeArtifact) {
      setActiveArtifactMsgId(null);
    }
  }, [activeArtifact, activeArtifactMsgId]);

  const activeArtifactMsgIdRef = useRef(activeArtifactMsgId);
  activeArtifactMsgIdRef.current = activeArtifactMsgId;

  const openArtifactFor = useCallback((msgId: string, triggerEl: HTMLButtonElement | null) => {
    if (triggerEl) artifactTriggerRef.current = triggerEl;
    if (activeArtifactMsgIdRef.current === msgId) {
      setActiveArtifactMsgId(null);
      return;
    }
    if (inHomePanel) {
      setHomeHistoryOpen(false);
    } else {
      setFullHistoryCollapsed(true);
    }
    setActiveArtifactMsgId(msgId);
  }, [inHomePanel]);

  useEffect(() => {
    if (!isActive || typeof window === "undefined") return;
    const onOpenEntity = (e: Event) => {
      if (e.defaultPrevented) return;
      if (inHomePanel) {
        setHomeHistoryOpen(false);
      } else {
        setFullHistoryCollapsed(true);
      }
    };
    window.addEventListener(OPEN_ENTITY_EVENT, onOpenEntity);
    return () => window.removeEventListener(OPEN_ENTITY_EVENT, onOpenEntity);
  }, [inHomePanel, isActive]);

  const closeArtifactPane = useCallback(() => {
    setActiveArtifactMsgId(null);
    const returnEl = artifactTriggerRef.current;
    artifactTriggerRef.current = null;
    if (returnEl && returnEl.isConnected && typeof window !== "undefined") {
      window.requestAnimationFrame(() => returnEl.focus({ preventScroll: true }));
    }
  }, []);

  const starterCards = (
    <div className="tina-web-ask-starter-grid" role="group" aria-label="Suggested prompts">
      <button
        type="button"
        className="tina-web-ask-starter-card"
        data-i="0"
        aria-labelledby={`${starterId}-summary`}
        aria-describedby={`${starterId}-summary-description`}
        onClick={() => {
          if (suggestedMeeting) {
            void sendMessage("What decisions and action items came out of this meeting?", suggestedMeeting.id);
          } else {
            draftStarter("Summarize my latest meeting with key decisions and next steps.");
          }
        }}
      >
        <img className="tina-web-ask-starter-art" src="/ask-cards/recap.jpg" alt="" draggable={false} />
        <span className="tina-web-ask-starter-scrim" aria-hidden="true" />
        <span className="tina-web-ask-starter-copy">
          <strong id={`${starterId}-summary`}>
            {suggestedMeeting
              ? selectedMeeting
                ? "Summarize this meeting"
                : `Summarize ${suggestedMeeting.title_custom || suggestedMeeting.title}`
              : "Recap latest meeting"}
          </strong>
          <span id={`${starterId}-summary-description`}>Key decisions &amp; next steps</span>
        </span>
      </button>
      <button
        type="button"
        className="tina-web-ask-starter-card"
        data-i="1"
        aria-labelledby={`${starterId}-follow-ups`}
        aria-describedby={`${starterId}-follow-ups-description`}
        onClick={() => draftStarter("What follow-up actions were agreed on, and who owns them?")}
      >
        <img className="tina-web-ask-starter-art" src="/ask-cards/actions.jpg" alt="" draggable={false} />
        <span className="tina-web-ask-starter-scrim" aria-hidden="true" />
        <span className="tina-web-ask-starter-copy">
          <strong id={`${starterId}-follow-ups`}>Find follow-up actions</strong>
          <span id={`${starterId}-follow-ups-description`}>Open tasks &amp; owners</span>
        </span>
      </button>
      <button
        type="button"
        className="tina-web-ask-starter-card"
        data-i="2"
        aria-labelledby={`${starterId}-wiki`}
        aria-describedby={`${starterId}-wiki-description`}
        onClick={() => draftStarter("Search our workspace wiki for recent decisions and cite the source pages.")}
      >
        <img className="tina-web-ask-starter-art" src="/ask-cards/wiki.jpg" alt="" draggable={false} />
        <span className="tina-web-ask-starter-scrim" aria-hidden="true" />
        <span className="tina-web-ask-starter-copy">
          <strong id={`${starterId}-wiki`}>Search workspace wiki</strong>
          <span id={`${starterId}-wiki-description`}>Decisions with citations</span>
        </span>
      </button>
      <button
        type="button"
        className="tina-web-ask-starter-card"
        data-i="3"
        aria-labelledby={`${starterId}-routine`}
        aria-describedby={`${starterId}-routine-description`}
        onClick={() => setRoutineRequest("")}
      >
        <img className="tina-web-ask-starter-art" src="/ask-cards/routine.jpg" alt="" draggable={false} />
        <span className="tina-web-ask-starter-scrim" aria-hidden="true" />
        <span className="tina-web-ask-starter-copy">
          <strong id={`${starterId}-routine`}>Schedule a routine</strong>
          <span id={`${starterId}-routine-description`}>Automated recurring digest</span>
        </span>
      </button>
    </div>
  );

  const showConversationTitle =
    !emptyConversation &&
    activeConversationTitle &&
    activeConversationTitle !== "New conversation" &&
    activeConversationTitle !== "Ask Tina";

  const isSessionHidden = useCallback(
    (sessionId: string) =>
      pendingUndoDelete?.id === sessionId || Boolean(deletingSessions[sessionId]),
    [deletingSessions, pendingUndoDelete],
  );

  const visibleSessionsCount = useMemo(
    () => sessions.filter((s) => !isSessionHidden(s.session)).length,
    [isSessionHidden, sessions],
  );

  const visibleFilteredCount = useMemo(
    () => filteredSessions.filter((s) => !isSessionHidden(s.session)).length,
    [filteredSessions, isSessionHidden],
  );

  const activeSessionInList = useMemo(() => {
    if (isSessionHidden(activeSession)) return null;
    return filteredSessions.some((s) => s.session === activeSession) ? activeSession : null;
  }, [activeSession, filteredSessions, isSessionHidden]);

  const highlightLayoutKey = `${filteredSessions.length}:${sessionQuery}:${pendingUndoDelete?.id ?? ""}:${Object.keys(deletingSessions).join(",")}:${restoredSessionId ?? ""}:${sidebarCollapsed ? "0" : "1"}`;

  const focusAdjacentSessionRow = useCallback((currentSessionId: string | null, delta: 1 | -1) => {
    const container = sessionListRef.current;
    if (!container) return;
    const rows = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".u470-r:not(.is-gone) .tina-web-session-row"),
    );
    if (rows.length === 0) return;
    if (!currentSessionId) {
      const target = delta > 0 ? rows[0] : rows[rows.length - 1];
      target?.focus();
      return;
    }
    const idx = rows.findIndex((r) => r.dataset.sessionId === currentSessionId);
    if (idx < 0) return;
    const next = rows[idx + delta];
    next?.focus();
  }, []);

  const handleOpenSessionFromSidebar = useCallback(
    (sessionId: string) => {
      setContextMenu(null);
      if (!homePanel || activeSession !== sessionId) void openSession(sessionId);
      if (homePanel) {
        setHomeHistoryOpen(false);
        historyToggleRef.current?.focus({ preventScroll: true });
      } else if (narrowHistoryViewport) {
        setFullHistoryCollapsed(true);
        fullHistoryToggleRef.current?.focus({ preventScroll: true });
      }
    },
    [activeSession, homePanel, narrowHistoryViewport, openSession],
  );

  const handleCopySessionLink = useCallback((sessionId: string) => {
    const url =
      typeof window !== "undefined"
        ? `${window.location.origin}/?nav=ask&session=${encodeURIComponent(sessionId)}`
        : `/?nav=ask&session=${encodeURIComponent(sessionId)}`;
    void navigator.clipboard?.writeText(url).then(
      () => emitWebToast({ message: "Conversation link copied", tone: "success" }),
      () => emitWebToast({ message: "Could not copy link", tone: "error" }),
    );
  }, []);

  const handleCopySessionTitle = useCallback((title: string) => {
    void navigator.clipboard?.writeText(title).then(
      () => emitWebToast({ message: "Title copied", tone: "success" }),
      () => emitWebToast({ message: "Could not copy title", tone: "error" }),
    );
  }, []);

  const renderSessionRow = (s: SessionSummary) => {
    const stamp = formatSessionStamp(s.last_active || s.created);
    const { kind: sessionKind, title: label } = sessionPresentation(s.title);
    const kindMeta = sessionKind ? SESSION_KIND_META[sessionKind] : null;
    const isDeleting = Boolean(deletingSessions[s.session]);
    const isGone = isSessionHidden(s.session);
    const isBack = restoredSessionId === s.session;
    const isActiveRow = activeSession === s.session && !isGone;
    const isMenuOpen = contextMenu?.sessionId === s.session;

    const openRowContextMenu = (
      x: number,
      y: number,
      viaKeyboard: boolean,
      returnFocusEl: HTMLElement | null,
    ) => {
      setContextMenu({
        sessionId: s.session,
        title: label,
        x,
        y,
        viaKeyboard,
        returnFocusEl,
      });
    };

    return (
      <div
        key={s.session}
        className={`u470-r ${isGone ? "is-gone" : ""} ${isBack ? "is-back" : ""}`}
        aria-hidden={isGone || undefined}
      >
        <div>
          <div
            data-session-row-id={s.session}
            className={`u470-in tina-web-session-item ${isActiveRow ? "active" : ""} ${isMenuOpen ? "is-ctx" : ""}`}
            onContextMenu={(e) => {
              if (isGone || isDeleting || clearingAll) return;
              e.preventDefault();
              openRowContextMenu(
                e.clientX,
                e.clientY,
                false,
                e.currentTarget.querySelector<HTMLElement>(".tina-web-session-row"),
              );
            }}
            onPointerDown={(e) => {
              if (e.pointerType !== "touch" || isGone || isDeleting || clearingAll) return;
              const cx = e.clientX;
              const cy = e.clientY;
              longPressOriginRef.current = { x: cx, y: cy };
              longPressTriggeredRef.current = null;
              if (longPressResetTimerRef.current !== null) {
                window.clearTimeout(longPressResetTimerRef.current);
                longPressResetTimerRef.current = null;
              }
              const rowEl = e.currentTarget.querySelector<HTMLElement>(".tina-web-session-row");
              if (longPressTimerRef.current !== null) window.clearTimeout(longPressTimerRef.current);
              longPressTimerRef.current = window.setTimeout(() => {
                longPressTriggeredRef.current = { sessionId: s.session, at: Date.now() };
                openRowContextMenu(cx, cy, false, rowEl);
                longPressTimerRef.current = null;
              }, 480);
            }}
            onPointerUp={() => {
              longPressOriginRef.current = null;
              if (longPressTimerRef.current !== null) {
                window.clearTimeout(longPressTimerRef.current);
                longPressTimerRef.current = null;
              }
              if (longPressTriggeredRef.current) {
                if (longPressResetTimerRef.current !== null) {
                  window.clearTimeout(longPressResetTimerRef.current);
                }
                longPressResetTimerRef.current = window.setTimeout(() => {
                  longPressTriggeredRef.current = null;
                  longPressResetTimerRef.current = null;
                }, 400);
              }
            }}
            onPointerCancel={() => {
              longPressOriginRef.current = null;
              longPressTriggeredRef.current = null;
              if (longPressTimerRef.current !== null) {
                window.clearTimeout(longPressTimerRef.current);
                longPressTimerRef.current = null;
              }
              if (longPressResetTimerRef.current !== null) {
                window.clearTimeout(longPressResetTimerRef.current);
                longPressResetTimerRef.current = null;
              }
            }}
            onPointerMove={(e) => {
              const origin = longPressOriginRef.current;
              if (!origin || longPressTimerRef.current === null) return;
              if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 10) {
                window.clearTimeout(longPressTimerRef.current);
                longPressTimerRef.current = null;
                longPressOriginRef.current = null;
              }
            }}
          >
            <button
              type="button"
              data-session-id={s.session}
              className={`tina-web-session-row ${isActiveRow ? "active" : ""}`}
              aria-current={isActiveRow ? "page" : undefined}
              tabIndex={isGone ? -1 : 0}
              disabled={isGone || isDeleting || clearingAll}
              title={stamp ? `${label} · ${stamp}` : label}
              onClick={(e) => {
                const triggered = longPressTriggeredRef.current;
                if (triggered) {
                  longPressTriggeredRef.current = null;
                  if (longPressResetTimerRef.current !== null) {
                    window.clearTimeout(longPressResetTimerRef.current);
                    longPressResetTimerRef.current = null;
                  }
                  if (triggered.sessionId === s.session && Date.now() - triggered.at < 1000) {
                    e.preventDefault();
                    return;
                  }
                }
                handleOpenSessionFromSidebar(s.session);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  focusAdjacentSessionRow(s.session, e.key === "ArrowDown" ? 1 : -1);
                  return;
                }
                if ((e.shiftKey && e.key === "F10") || e.key === "ContextMenu") {
                  e.preventDefault();
                  const rect = e.currentTarget.getBoundingClientRect();
                  openRowContextMenu(rect.right - 12, rect.bottom + 4, true, e.currentTarget);
                }
              }}
            >
              {kindMeta && sessionKind && (
                <span
                  className="tina-web-session-kind-icon"
                  data-kind={sessionKind}
                  title={kindMeta.label}
                  aria-hidden="true"
                >
                  <kindMeta.Icon size={12} strokeWidth={1.85} />
                </span>
              )}
              <span className="tina-web-session-title">
                {highlightSearchMatch(label, sessionQuery)}
              </span>
              {stamp && <small className="tina-web-session-stamp">{stamp}</small>}
            </button>

            <button
              type="button"
              className="u038-more tina-web-session-more-btn"
              aria-label={`More actions for ${label}`}
              aria-haspopup="menu"
              aria-expanded={isMenuOpen}
              title="Conversation actions"
              tabIndex={isGone ? -1 : 0}
              disabled={isGone || isDeleting || clearingAll}
              onClick={(e) => {
                e.stopPropagation();
                if (isMenuOpen) {
                  setContextMenu(null);
                  return;
                }
                const rect = e.currentTarget.getBoundingClientRect();
                openRowContextMenu(rect.right, rect.bottom + 4, e.detail === 0, e.currentTarget);
              }}
            >
              <Ellipsis size={15} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      className="tina-web-ask"
      data-home-panel={inHomePanel || undefined}
      data-sidebar-open={!sidebarCollapsed || undefined}
      data-artifact-open={Boolean(activeArtifact && isActive && !historyOverlay) || undefined}
    >
      {mobileHistoryDrawer && (
        <div
          className="tina-web-ask-sessions-backdrop"
          aria-hidden="true"
          onClick={() => {
            setFullHistoryCollapsed(true);
            fullHistoryToggleRef.current?.focus({ preventScroll: true });
          }}
        />
      )}
      <aside
        id={historyId}
        className={`tina-web-ask-sessions ${sidebarCollapsed ? "collapsed" : ""} ${mobileHistoryDrawer ? "is-mobile-drawer" : ""}`}
        aria-label="Chat sessions"
        aria-hidden={sidebarCollapsed || undefined}
        inert={sidebarCollapsed}
        onKeyDown={
          homePanel
            ? (event) => {
                if (event.key !== "Escape") return;
                event.stopPropagation();
                setHomeHistoryOpen(false);
                historyToggleRef.current?.focus({ preventScroll: true });
              }
            : mobileHistoryDrawer
              ? (event) => {
                  if (event.key !== "Escape") return;
                  event.stopPropagation();
                  setFullHistoryCollapsed(true);
                  fullHistoryToggleRef.current?.focus({ preventScroll: true });
                }
              : undefined
        }
      >
        <LucianExpandingSearchBar
          value={sessionQuery}
          onChange={setSessionQuery}
          inputRef={historySearchRef}
          newButtonRef={historyNewBtnRef}
          onNavigateList={(dir) => focusAdjacentSessionRow(null, dir)}
          onNewConversation={() => {
            startFreshConversation();
            if (homePanel) {
              setHomeHistoryOpen(false);
              historyToggleRef.current?.focus({ preventScroll: true });
            } else if (narrowHistoryViewport) {
              setFullHistoryCollapsed(true);
              fullHistoryToggleRef.current?.focus({ preventScroll: true });
            }
          }}
        />

        <div className="tina-web-ask-sessions-head">
          <div className="tina-web-channels-title">
            {sessionQuery.trim()
              ? `Matches (${visibleFilteredCount})`
              : `Recent (${visibleSessionsCount})`}
          </div>
          {!sessionQuery.trim() && visibleSessionsCount > 0 && (
            <LucianHoldToDelete
              label="Clear all"
              holdLabel="Hold to clear"
              busyLabel="Clearing…"
              ariaLabel="Hold to clear all conversations"
              title="Hold to clear all conversations"
              busy={clearingAll}
              onConfirm={handleClearAllSessions}
            />
          )}
        </div>

        <div
          ref={sessionListRef}
          className="tina-web-ask-session-list"
          onScroll={() => {
            if (contextMenu) setContextMenu(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setContextMenu(null);
            }
          }}
        >
          <LucianSessionHighlight
            containerRef={sessionListRef}
            activeId={activeSessionInList}
            layoutKey={highlightLayoutKey}
          />

          {sessionQuery.trim()
            ? filteredSessions.map(renderSessionRow)
            : groupedSessions.map((group) => {
                const allGone = group.items.every((item) => isSessionHidden(item.session));
                return (
                  <div
                    key={group.bucket}
                    className={`tina-web-ask-session-group ${allGone ? "is-empty" : ""}`}
                    role="group"
                    aria-label={group.bucket}
                    aria-hidden={allGone || undefined}
                  >
                    <div className="tina-web-ask-session-group-label">{group.bucket}</div>
                    {group.items.map(renderSessionRow)}
                  </div>
                );
              })}

          {!sidebarCollapsed && historyIssue}
          {!sessionListError && sessionListLoading && sessions.length === 0 && (
            <LucianSkeletonList count={5} variant="session" label="Loading conversations…" />
          )}
          {!sessionListError && !sessionListLoading && visibleFilteredCount === 0 && (
            <div className="tina-web-ask-sessions-empty">
              {visibleSessionsCount === 0
                ? "Conversations appear here after your first question."
                : "No conversations match that search."}
            </div>
          )}
        </div>
      </aside>

      <LucianUndoDeletePill
        pending={pendingUndoDelete}
        announcement={undoAnnouncement.text}
        announcementKey={undoAnnouncement.seq}
        onUndo={handleUndoDelete}
        onCommit={commitPendingDelete}
      />

      <LucianSessionContextMenu
        target={contextMenu}
        onClose={(refocus) => {
          const returnEl = contextMenu?.returnFocusEl ?? null;
          setContextMenu(null);
          if (refocus && returnEl) {
            returnEl.focus({ preventScroll: true });
          }
        }}
        onOpen={handleOpenSessionFromSidebar}
        onCopyLink={handleCopySessionLink}
        onCopyTitle={handleCopySessionTitle}
        onDelete={stageDeleteSession}
      />

      <section
        className="tina-web-ask-main"
        data-empty={emptyConversation || undefined}
        data-home-panel={inHomePanel || undefined}
      >
        {!inHomePanel && emptyConversation && (
          <AskGrainBackdrop
            mode="idle"
            active={busy || dictating}
          />
        )}
        <div className="tina-web-ask-topbar" role="toolbar" aria-label="Ask Tina conversation controls">
          <div className="tina-web-ask-topbar-left">
            {homePanel ? (
              <h2 ref={panelTitleRef} tabIndex={-1} className="tina-web-home-ask-title">
                <TinaBrandMark width={18} height={20} />
                <span>Ask Tina</span>
              </h2>
            ) : (
              <>
                <button
                  ref={fullHistoryToggleRef}
                  type="button"
                  className="tina-web-ask-topbar-btn"
                  aria-label="Toggle chat history"
                  aria-pressed={!sidebarCollapsed}
                  aria-controls={historyId}
                  title={sidebarCollapsed ? "Show chat history" : "Hide chat history"}
                  onClick={() => setFullHistoryCollapsed((v) => !v)}
                >
                  <WebIcon name="sidebar" size={16} />
                </button>
                {sidebarCollapsed && (
                  <button
                    type="button"
                    className="tina-web-ask-topbar-btn"
                    aria-label="Start new conversation"
                    title="New conversation"
                    onClick={() => startFreshConversation()}
                  >
                    <WebIcon name="plus" size={16} />
                  </button>
                )}
                <div className="tina-web-ask-topbar-brand">
                  <TinaBrandMark />
                  <span className="tina-web-ask-topbar-title">Ask Tina</span>
                  {showConversationTitle && (
                    <>
                      <span className="tina-web-ask-topbar-sep" aria-hidden="true">/</span>
                      <span className="tina-web-ask-topbar-conv">{activeConversationTitle}</span>
                    </>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="tina-web-ask-topbar-right">
            {!homePanel && selectedMeeting && (
              <span className="tina-web-ask-topbar-scope">
                <WebIcon name="video" size={12} />
                <span>{selectedMeeting.title_custom || selectedMeeting.title}</span>
                <button
                  type="button"
                  aria-label="Clear meeting focus"
                  title="Ask across all workspace & meetings"
                  onClick={() => setSelectedMeetingId("")}
                >
                  <WebIcon name="close" size={11} />
                </button>
              </span>
            )}
            {homePanel && (
              <>
                <button ref={historyToggleRef} type="button" className="tina-web-ask-topbar-btn"
                  aria-label="Chat history" aria-expanded={historyOverlay} aria-controls={historyId}
                  title="Chat history" onClick={() => setHomeHistoryOpen((open) => !open)}>
                  <WebIcon name="clock" size={17} />
                </button>
                <button type="button" className="tina-web-ask-topbar-btn tina-web-home-ask-dock"
                  aria-label={homePanel.docked ? "Move chat above composer" : "Dock chat on right"}
                  title={homePanel.docked ? "Move above composer" : "Dock on right"} onClick={homePanel.onToggleDock}>
                  <WebIcon name="sidebar" size={17} />
                </button>
                <button type="button" className="tina-web-ask-topbar-btn"
                  aria-label="Minimize Ask Tina" title="Minimize" onClick={homePanel.onMinimize}>
                  <WebIcon name="chevronDown" size={18} />
                </button>
              </>
            )}
          </div>
        </div>

        <div className="tina-web-ask-scroll-wrap">
          {!emptyConversation && <ScrollFade progress={scrollFadeProgress} />}
          <div ref={scrollRef} className="tina-web-ask-scroll" inert={historyOverlay} onScroll={handleThreadScroll}>
          <div className="tina-web-ask-thread">
            {sidebarCollapsed && historyIssue}
            {sessionError && (
              <div role="alert" className="tina-web-msg-error" data-testid="ask-session-error">
                <WebIcon name="alertTriangle" size={15} />
                <span className="tina-web-msg-error-text">{sessionError}</span>
                <button
                  type="button"
                  className="tina-web-msg-error-dismiss"
                  aria-label="Dismiss error"
                  title="Dismiss"
                  onClick={() => setSessionError(null)}
                >
                  <WebIcon name="close" size={13} />
                </button>
              </div>
            )}

            {historyLoading ? (
              <div className="tina-web-ask-loading" style={{ padding: "12px 0" }}>
                <LucianSkeletonList count={3} variant="chat" label="Loading conversation…" />
              </div>
            ) : sessionHistoryFailed && messages.length === 0 ? (
              <div className="tina-web-ask-history-issue">
                <span>Could not load conversation history.</span>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" onClick={() => void openSession(activeSession)}>
                    Retry loading
                  </button>
                  <button type="button" onClick={() => startFreshConversation()}>
                    Start new conversation
                  </button>
                </div>
              </div>
            ) : messages.length === 0 ? (
              <div className="tina-web-ask-hero">
                {(!homePanel || selectedMeeting) && (
                  <h1 className="tina-web-ask-hero-title">
                    {selectedMeeting ? (
                      <>Ask <em>Tina</em> about this meeting</>
                    ) : (
                      <>Ask <em>Tina</em> anything across your meetings</>
                    )}
                  </h1>
                )}
                <p className="tina-web-ask-hero-sub">
                  {selectedMeeting
                    ? "Ask about what was said, decided, or assigned in this meeting."
                    : "Distill decisions, review open tasks, search your workspace wiki, or schedule briefings."}
                </p>
                {homePanel && starterCards}
              </div>
            ) : (
              messages.map((msg, msgIndex) => {
                if (msg.role === "user") {
                  const parsed = parsePromptContextBlocks(msg.text);
                  return (
                    <div key={msg.id} className="tina-web-msg user">
                      {(parsed.badges.length > 0 || (msg.mentions && msg.mentions.length > 0)) && (
                        <div className="tina-web-msg-context-row" aria-label="Message context">
                          {parsed.badges.map((badge, idx) => (
                            <span key={`${badge}-${idx}`} className="tina-web-msg-context-pill">
                              <WebIcon name={badge.startsWith("Space") ? "layers" : "fileText"} size={11} />
                              <span>{badge}</span>
                            </span>
                          ))}
                          {msg.mentions
                            ?.filter((m) => !parsed.badges.some((b) => b.includes(m.label)) && !parsed.body.includes(`@${m.label}`))
                            .map((m) => (
                              <span key={m.id} className="tina-web-msg-context-pill" title={`${m.role}: ${m.docPath || m.label}`}>
                                <WebIcon name={m.kind === "meeting" ? "video" : m.kind === "schedule" ? "calendar" : "fileText"} size={11} />
                                <span>@{m.label}</span>
                              </span>
                            ))}
                        </div>
                      )}
                      <div className="tina-web-msg-user-row">
                        <div
                          className={`tina-web-msg-user-actions ${actionFeedback[msg.id] === "Copied" ? "is-confirmed" : ""}`}
                          role="group"
                          aria-label="Message actions"
                        >
                          <button
                            type="button"
                            className={`tina-web-msg-user-btn ${actionFeedback[msg.id] === "Copied" ? "is-confirmed" : ""}`}
                            aria-label={actionFeedback[msg.id] === "Copied" ? "Copied message" : "Copy message"}
                            title="Copy message"
                            onClick={() => void copyUserPrompt(msg.id, parsed.body)}
                          >
                            <WebIcon name={actionFeedback[msg.id] === "Copied" ? "check" : "copy"} size={13} />
                          </button>
                          <button
                            type="button"
                            className="tina-web-msg-user-btn tina-web-msg-user-edit"
                            aria-label="Edit message"
                            title="Edit and resend"
                            disabled={busy}
                            onClick={() => editUserMessage(msg.text)}
                          >
                            <WebIcon name="edit" size={13} />
                          </button>
                        </div>
                        <div className="tina-web-msg-bubble">{parsed.body}</div>
                      </div>
                    </div>
                  );
                }

                const isLatest = msg.id === lastMessageId;
                const isStreamingThis = busy && (streamingAgentId ? msg.id === streamingAgentId : isLatest);
                let precedingUserPrompt = "";
                for (let j = msgIndex - 1; j >= 0; j -= 1) {
                  if (messages[j]?.role === "user") {
                    precedingUserPrompt = parsePromptContextBlocks(messages[j].text).body;
                    break;
                  }
                }
                const branchCount = msg.branches?.length ?? 1;
                const activeBranchIdx = msg.activeBranchIdx ?? 0;
                const hasSources = hasValidSources(msg.sources);
                const sourcesOpen = Boolean(openSourcesIds[msg.id]);
                const sourcesListId = `ask-sources-${msg.id}`;
                const hasExecutionPlan = Boolean(
                  deriveExecutionPlan({
                    userPrompt: precedingUserPrompt,
                    toolSteps: msg.toolSteps,
                    ops: msg.ops,
                    hasThinking: Boolean(msg.thinking?.trim()),
                    hasAnswerText: Boolean(msg.text),
                    hasCommit: Boolean(msg.commit),
                    streaming: isStreamingThis,
                    hasError: Boolean(msg.error),
                    stopped: Boolean(msg.stopped),
                  }),
                );

                return (
                  <div key={msg.id} className={`tina-web-msg agent ${isLatest ? "latest" : ""}`}>
                    <div className="tina-web-agent-head">
                      <span className="tina-web-agent-avatar" aria-hidden="true">
                        <TinaPetAvatar
                          size={28}
                          state={deriveTinaPetState({
                            streaming: isStreamingThis,
                            hasError: Boolean(msg.error),
                            hasText: Boolean(msg.text),
                            isCommitted: Boolean(msg.commit),
                          })}
                          animated={isLatest}
                        />
                      </span>
                      <span className="tina-web-agent-name">Tina</span>
                    </div>

                    <div className="tina-web-agent-content">
                      {msg.grounding && (() => {
                        const groundingLabel = `${
                          msg.grounding.source === "prep"
                            ? "Meeting preparation"
                            : msg.grounding.source === "empty"
                              ? "No transcript available"
                              : "Grounded on meeting"
                        }: ${msg.grounding.title}`;
                        const canOpenMeeting = /^[1-9]\d*$/.test(String(msg.grounding.meetingId ?? "").trim());
                        return (
                          <div className="tina-web-msg-context-row" aria-label="Meeting evidence">
                            {canOpenMeeting ? (
                              <button
                                type="button"
                                className="tina-web-msg-context-pill tina-web-msg-context-link"
                                data-testid="grounding-meeting-btn"
                                title={`Open meeting: ${msg.grounding.title}`}
                                onClick={() =>
                                  dispatchOpenMeeting(
                                    { meetingId: msg.grounding!.meetingId },
                                    { userInitiated: true },
                                  )
                                }
                              >
                                <WebIcon name="video" size={11} />
                                <span>{groundingLabel}</span>
                                <ArrowUpRight size={11} strokeWidth={1.85} aria-hidden="true" />
                              </button>
                            ) : (
                              <span className="tina-web-msg-context-pill">
                                <WebIcon name="video" size={11} />
                                <span>{groundingLabel}</span>
                              </span>
                            )}
                          </div>
                        );
                      })()}
                      <div className="tina-web-msg-bubble">
                        {hasExecutionPlan ? (
                          <ExecutionPlanCard
                            userPrompt={precedingUserPrompt}
                            toolSteps={msg.toolSteps}
                            ops={msg.ops}
                            thinking={msg.thinking}
                            thinkingDurationSec={msg.thinkingDurationSec}
                            sources={msg.sources}
                            hasThinking={Boolean(msg.thinking?.trim())}
                            hasAnswerText={Boolean(msg.text)}
                            hasCommit={Boolean(msg.commit)}
                            streaming={isStreamingThis}
                            hasError={Boolean(msg.error)}
                            stopped={Boolean(msg.stopped)}
                          />
                        ) : (
                          ((msg.ops && msg.ops.length > 0) ||
                            (msg.toolSteps && msg.toolSteps.length > 0) ||
                            Boolean(msg.thinking?.trim())) && (
                            <AgentActivitySteps
                              ops={msg.ops}
                              toolSteps={msg.toolSteps}
                              thinking={msg.thinking}
                              thinkingDurationSec={msg.thinkingDurationSec}
                              sources={msg.sources}
                              streaming={isStreamingThis}
                              hasAnswerText={Boolean(msg.text)}
                            />
                          )
                        )}

                        {msg.text ? (
                          <div className="tina-web-agent-prose">
                            <ChatMarkdown
                              key={`${msg.id}:b${activeBranchIdx}`}
                              sources={msg.sources}
                              hideWebSourcesBlock={Boolean(msg.sources && msg.sources.length > 0) || isStreamingThis}
                              isStreaming={isStreamingThis}
                              interactive={!busy && !uploading && !historyLoading}
                              allowFollowUp={isLatest}
                              canSave={!busy && !uploading && !historyLoading}
                              canMutate={!busy && !uploading && !historyLoading}
                              tainted={Boolean(selectedMeeting) || isSessionExternalTainted(messages, msgIndex)}
                              onCanvasSaved={refreshWorkspaceDocsAfterSave}
                              onWorkspaceMutated={refreshWorkspaceDocsAfterSave}
                              onFollowUp={handleOpenUiFollowUp}
                            >
                              {msg.text}
                            </ChatMarkdown>
                          </div>
                        ) : isStreamingThis &&
                          !msg.approvals?.some((a) => a.status === "pending" || a.status === "submitting") &&
                          !msg.error &&
                          !msg.thinking?.trim() &&
                          !(msg.ops && msg.ops.length > 0) &&
                          !(msg.toolSteps && msg.toolSteps.length > 0) ? (
                          <LucianThinkingText
                            label={
                              phase === "reconnecting"
                                ? "Reconnecting to agent…"
                                : phase === "working"
                                  ? "Reading your workspace…"
                                  : "Thinking…"
                            }
                            lines={[
                              phase === "reconnecting"
                                ? "Restoring stream connection…"
                                : "Preparing response & verifying context",
                            ]}
                          />
                        ) : null}

                        {!isStreamingThis && msg.stopped && !msg.error && (
                          <div role="status" className="tina-web-msg-stopped" data-testid="response-stopped-banner">
                            <span className="tina-web-msg-stopped-label">
                              <CircleStop size={13} strokeWidth={1.7} aria-hidden="true" />
                              <span>Response stopped.</span>
                            </span>
                            {!busy && (
                              <span className="tina-web-msg-stopped-actions">
                                {isLatest && msg.text.trim() && (
                                  <button
                                    type="button"
                                    className="tina-web-msg-stopped-btn tina-web-msg-stopped-continue"
                                    onClick={() =>
                                      void sendMessage("Continue from where you left off.", undefined, undefined, { literal: true })
                                    }
                                  >
                                    <CornerDownRight size={12} strokeWidth={1.75} aria-hidden="true" />
                                    <span>Continue</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="tina-web-msg-stopped-btn"
                                  onClick={() => retryFromMessage(msgIndex)}
                                >
                                  <WebIcon name="refresh" size={12} />
                                  <span>Retry</span>
                                </button>
                              </span>
                            )}
                          </div>
                        )}

                        {msg.text && artifactByMsgId.has(msg.id) && (
                          <ArtifactCard
                            artifact={artifactByMsgId.get(msg.id)!}
                            active={activeArtifactMsgId === msg.id}
                            compact={Boolean(inHomePanel)}
                            defaultExpanded={msg.id === latestResearchMsgId && !inHomePanel}
                            copied={actionFeedback[msg.id] === "Copied"}
                            onOpen={(el) => openArtifactFor(msg.id, el)}
                            onCopy={(override) => void copyMessage(msg.id, override ?? msg.text)}
                          />
                        )}

                        {msg.toolSteps && msg.toolSteps.length > 0 && (() => {
                          let nextUserAnswer: string | undefined;
                          for (let k = msgIndex + 1; k < messages.length; k += 1) {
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
                              key={`${msg.id}:b${activeBranchIdx}`}
                              toolSteps={msg.toolSteps}
                              streaming={isStreamingThis}
                              hasAnswerText={Boolean(msg.text.trim())}
                              answerText={msg.text}
                              hasActivitySteps
                              hasPendingApproval={hasPendingApproval}
                              onMutated={refreshWorkspaceDocsAfterSave}
                              onHitlAnswer={(answer) => sendMessage(answer, undefined, undefined, { literal: true })}
                              hitlDisabled={busy || uploading || historyLoading}
                              isLatestAgentTurn={isLatest && nextUserAnswer === undefined}
                              nextUserAnswer={nextUserAnswer}
                            />
                          );
                        })()}

                        {msg.commit &&
                          !isCommitCoveredByGenUiCards(msg.toolSteps, {
                            streaming: isStreamingThis,
                            hasAnswerText: Boolean(msg.text.trim()),
                            answerText: msg.text,
                            hasPendingApproval: Boolean(
                              msg.approvals?.some((a) => a.status === "pending" || a.status === "submitting"),
                            ),
                          }) && (
                          <WorkspaceCommitCard
                            key={msg.commit}
                            commit={msg.commit}
                            toolSteps={msg.toolSteps}
                            onOpenDoc={onOpenKnowledgeDoc}
                          />
                        )}

                        {msg.approvals && msg.approvals.length > 0 && (
                          <div className="tina-web-approval-stack">
                            {msg.approvals.map((approval) => (
                              <LucianToolApprovalCard
                                key={approval.approval_id}
                                approval={approval}
                                onDecision={(id, decision) => void respondToApproval(id, decision)}
                                onRetry={() => retryFromMessage(msgIndex)}
                                retryDisabled={busy}
                              />
                            ))}
                          </div>
                        )}

                        {msg.error && (
                          <div role="alert" className="tina-web-msg-error">
                            <WebIcon name="alertTriangle" size={15} />
                            <span className="tina-web-msg-error-text">{msg.error}</span>
                            {!busy && (
                              <button
                                type="button"
                                className="tina-web-msg-retry-inline"
                                onClick={() => retryFromMessage(msgIndex)}
                              >
                                <WebIcon name="refresh" size={12} />
                                <span>Retry</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      {(msg.text || branchCount > 1 || hasSources) && !isStreamingThis && (() => {
                        const isCopied = actionFeedback[msg.id] === "Copied";
                        const isSaving = Boolean(savingMsgIds[msg.id]);
                        const isSaved = !isSaving && actionFeedback[msg.id] === "Saved";
                        const canPreview = Boolean(msg.text) && !artifactByMsgId.has(msg.id) && msg.text.trim().length >= 160;
                        const canCheckpoint = Boolean(msg.text) && !msg.commit;
                        const shareInMoreMenu = Boolean(msg.text) && !canNativeShare;
                        const hasMoreActions = canPreview || canCheckpoint || shareInMoreMenu;
                        const menuOpen = openActionMenu?.msgId === msg.id;
                        const menuPlacementClass =
                          menuOpen && openActionMenu
                            ? `${openActionMenu.openDown ? "is-down" : ""} ${openActionMenu.alignRight ? "is-right" : ""}`.trim()
                            : "";
                        const hasActiveSecondary =
                          (canPreview && activeArtifactMsgId === msg.id) || (canCheckpoint && Boolean(msg.checkpoint));

                        return (
                          <div className="tina-web-msg-actions-wrap">
                            <div
                              className={`tina-web-msg-actions ${branchCount > 1 ? "has-branches" : ""} ${hasSources ? "has-sources" : ""} ${sourcesOpen ? "sources-open" : ""} ${menuOpen ? "menu-open" : ""}`.trim()}
                              role="group"
                              aria-label="Response actions"
                            >
                              {branchCount > 1 && (
                                <MessageBranchNav
                                  index={activeBranchIdx}
                                  total={branchCount}
                                  disabled={busy}
                                  onChange={(nextIdx) => switchMessageBranch(msg.id, nextIdx)}
                                />
                              )}
                              {msg.text && (
                                <>
                                  <button
                                    type="button"
                                    className={`tina-web-msg-action-btn ${isCopied ? "is-confirmed" : "tina-web-msg-action-icon"}`}
                                    aria-label={isCopied ? "Copied" : "Copy response"}
                                    title="Copy response"
                                    onClick={() => void copyMessage(msg.id, msg.text)}
                                  >
                                    <WebIcon name={isCopied ? "check" : "copy"} size={14} />
                                    {isCopied && <span>Copied</span>}
                                  </button>
                                  <button
                                    type="button"
                                    className="tina-web-msg-action-btn tina-web-msg-action-icon"
                                    aria-label="Retry response"
                                    title="Regenerate response (keeps previous versions)"
                                    disabled={busy}
                                    onClick={() => retryFromMessage(msgIndex)}
                                  >
                                    <WebIcon name="refresh" size={14} />
                                  </button>
                                  <button
                                    type="button"
                                    className={`tina-web-msg-action-btn ${isSaving || isSaved ? "is-confirmed" : "tina-web-msg-action-icon"}`}
                                    aria-label="Save response to Knowledge"
                                    title="Save response to Knowledge (/save)"
                                    disabled={isSaving}
                                    onClick={() => void saveMessageToKnowledge(msg.text, msg.id)}
                                  >
                                    {isSaved ? (
                                      <BookCheck size={14} strokeWidth={1.65} aria-hidden="true" />
                                    ) : (
                                      <BookPlus size={14} strokeWidth={1.65} aria-hidden="true" />
                                    )}
                                    {(isSaving || isSaved) && <span>{isSaving ? "Saving…" : "Saved"}</span>}
                                  </button>
                                  {canNativeShare && (
                                    <button
                                      type="button"
                                      className="tina-web-msg-action-btn tina-web-msg-action-icon"
                                      aria-label="Share response"
                                      title="Share response"
                                      onClick={() => void shareMessage(msg.id, msg.text)}
                                    >
                                      <WebIcon name="share" size={14} />
                                    </button>
                                  )}
                                  {hasMoreActions && (
                                    <div
                                      ref={menuOpen ? actionMenuWrapRef : undefined}
                                      className="tina-web-msg-more-wrap"
                                    >
                                      <button
                                        type="button"
                                        className={`tina-web-msg-action-btn tina-web-msg-action-icon ${menuOpen ? "is-open" : ""}`}
                                        aria-label="More response actions"
                                        aria-haspopup="menu"
                                        aria-expanded={menuOpen}
                                        title="More actions"
                                        onClick={(e) => toggleActionMenu(msg.id, e.currentTarget)}
                                      >
                                        <Ellipsis size={14} strokeWidth={1.75} aria-hidden="true" />
                                        {hasActiveSecondary && <span className="tina-web-msg-more-dot" aria-hidden="true" />}
                                      </button>
                                      {menuOpen && (
                                        <div
                                          ref={actionMenuRef}
                                          className={`tina-web-msg-more-menu ${menuPlacementClass}`.trim()}
                                          role="menu"
                                          aria-label="More response actions"
                                          onKeyDown={handleActionMenuKeyDown}
                                        >
                                          {canPreview && (
                                            <button
                                              type="button"
                                              role="menuitem"
                                              className={`tina-web-msg-more-item ${activeArtifactMsgId === msg.id ? "is-active" : ""}`}
                                              onClick={(e) => {
                                                const triggerEl =
                                                  actionMenuWrapRef.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]') ??
                                                  e.currentTarget;
                                                setOpenActionMenu(null);
                                                openArtifactFor(msg.id, triggerEl);
                                              }}
                                            >
                                              <PanelRight size={13} strokeWidth={1.65} aria-hidden="true" />
                                              <span>{activeArtifactMsgId === msg.id ? "Close side preview" : "Open in side preview"}</span>
                                            </button>
                                          )}
                                          {canCheckpoint && (
                                            <button
                                              type="button"
                                              role="menuitem"
                                              className={`tina-web-msg-more-item ${msg.checkpoint ? "is-active" : ""}`}
                                              onClick={() => {
                                                const triggerEl = actionMenuWrapRef.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
                                                setOpenActionMenu(null);
                                                toggleCheckpoint(msg.id);
                                                triggerEl?.focus({ preventScroll: true });
                                              }}
                                            >
                                              {msg.checkpoint ? (
                                                <BookmarkCheck size={13} strokeWidth={1.65} aria-hidden="true" />
                                              ) : (
                                                <Bookmark size={13} strokeWidth={1.65} aria-hidden="true" />
                                              )}
                                              <span>{msg.checkpoint ? "Remove checkpoint" : "Mark checkpoint"}</span>
                                            </button>
                                          )}
                                          {shareInMoreMenu && (
                                            <button
                                              type="button"
                                              role="menuitem"
                                              className="tina-web-msg-more-item"
                                              onClick={() => {
                                                setOpenActionMenu(null);
                                                void shareMessage(msg.id, msg.text);
                                              }}
                                            >
                                              <WebIcon name="share" size={13} />
                                              <span>Share response</span>
                                            </button>
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </>
                              )}
                              {hasSources && (
                                <>
                                  {msg.text && <span className="tina-web-msg-action-sep" aria-hidden="true" />}
                                  <SourcesBarTrigger
                                    sources={msg.sources}
                                    open={sourcesOpen}
                                    listId={sourcesListId}
                                    inline
                                    onToggle={() => toggleSourcesFor(msg.id)}
                                  />
                                </>
                              )}
                              {actionFeedback[msg.id] && actionFeedback[msg.id] !== "Copied" && actionFeedback[msg.id] !== "Saved" && (
                                <span role="status" className="tina-web-msg-feedback">
                                  {actionFeedback[msg.id]}
                                </span>
                              )}
                            </div>
                            {hasSources && (
                              <SourcesBarDrawer
                                sources={msg.sources}
                                open={sourcesOpen}
                                listId={sourcesListId}
                              />
                            )}
                          </div>
                        );
                      })()}

                      {!isStreamingThis && (Boolean(msg.commit) || Boolean(msg.checkpoint)) && (
                        <CheckpointDivider
                          commit={msg.commit}
                          disabled={busy}
                          onBranchFromHere={() => branchFromCheckpoint(msgIndex)}
                          onRequestRevert={
                            msg.commit
                              ? (sha) => requestRevertCommit(sha, msg.toolSteps)
                              : undefined
                          }
                        />
                      )}

                      {isLatest && !isStreamingThis && (
                        <CopilotFollowUpBar
                          messages={messages}
                          active={Boolean(isActive)}
                          disabled={busy}
                          surface="ask"
                          variant="inline"
                          onSelect={(promptText) => void sendMessage(promptText)}
                        />
                      )}
                    </div>
                  </div>
                );
              })
            )}
            <div ref={endRef} />
          </div>
          <SelectionActionsToolbar
            containerRef={scrollRef}
            disabled={busy || historyLoading}
            onAskSelection={handleAskSelection}
            onCreateTaskFromSelection={handleCreateTaskFromSelection}
          />
          </div>
        </div>

        <div className="tina-web-ask-footer" inert={historyOverlay}>
          {showScrollDown && messages.length > 0 && !historyOverlay && (
            <button
              type="button"
              className={`tina-web-ask-scroll-down ${unreadWhileScrolledUp ? "has-unread" : ""}`}
              aria-label="Scroll to latest message"
              title="Scroll to latest message"
              onClick={scrollToBottom}
            >
              {unreadWhileScrolledUp && <span className="tina-web-ask-scroll-dot" aria-hidden="true" />}
              <WebIcon name="chevronDown" size={14} />
              <span aria-live="polite">
                {unreadWhileScrolledUp || busy ? "New response" : "Jump to latest"}
              </span>
            </button>
          )}
          <PromptQueueBar
            items={queuedPrompts}
            busy={busy}
            onSendNow={() => {
              if (busy || historyLoading || uploading) return;
              const [next, ...rest] = queuedPromptsRef.current;
              if (!next) return;
              pendingDequeueRef.current = false;
              setQueuedPrompts(rest);
              void sendMessage(next.text, next.meetingId, undefined, { mentions: next.mentions });
            }}
            onRemove={(id) => setQueuedPrompts((prev) => prev.filter((item) => item.id !== id))}
            onMoveUp={(id) =>
              setQueuedPrompts((prev) => {
                const idx = prev.findIndex((item) => item.id === id);
                if (idx <= 0) return prev;
                const next = [...prev];
                [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                return next;
              })
            }
            onClear={() => {
              setQueuedPrompts([]);
              pendingDequeueRef.current = false;
            }}
          />
          <LucianPromptBox
            busy={busy}
            className={`tina-web-ask-form ${dragOver ? "is-drag-over" : ""} ${dictating ? "is-dictating" : ""}`}
            onSubmit={onSubmit}
            onDragOver={(e) => {
              e.preventDefault();
              if (!dragOver) setDragOver(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
            }}
            onDrop={onComposerDrop}
          >
            {dragOver && (
              <div className="tina-web-ask-drop-overlay" aria-hidden="true" data-testid="composer-drop-overlay">
                <span className="tina-web-ask-drop-badge">
                  <Upload size={15} strokeWidth={1.75} aria-hidden="true" />
                  <span>Drop files to attach</span>
                </span>
                <span className="tina-web-ask-drop-hint">PDF, Markdown, Office, or images</span>
              </div>
            )}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={COMPOSER_ATTACHMENT_ACCEPT}
              aria-label="Attach files to chat"
              style={{ display: "none" }}
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                if (files.length > 0) addPendingFiles(files);
                e.target.value = "";
              }}
            />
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
            <ComposerAttachmentsStrip
              attachments={attachments}
              uploading={uploading}
              onRemove={removeAttachment}
            />
            <div className="ux u451-inline-row">
              <LucianMentionMirror
                value={draft}
                mentions={mentionedTargets}
                textareaRef={composerRef}
                leading={pickers.activeSlash ? <LucianSlashChip command={pickers.activeSlash} onRemove={pickers.clearActiveSlash} /> : null}
              >
                <textarea
                  className="u452-ta"
                  ref={composerRef}
                  rows={1}
                  value={draft}
                  spellCheck={mentionedTargets.length === 0}
                  role="combobox"
                  aria-autocomplete="list"
                  aria-expanded={pickers.mentionOpen || pickers.slashOpen}
                  aria-controls={pickers.slashOpen ? pickers.slashListboxId : pickers.mentionListboxId}
                  aria-activedescendant={pickers.activeDescendantId}
                  onPaste={onComposerPaste}
                  onChange={(e) => {
                    const next = e.target.value;
                    setDraft(next);
                    pickers.syncPickers(next, e.target.selectionStart ?? next.length);
                  }}
                  onClick={(e) => {
                    const target = e.currentTarget;
                    pickers.syncPickers(target.value, target.selectionStart ?? target.value.length);
                  }}
                  onKeyUp={(e) => {
                    if (/^(ArrowLeft|ArrowRight|Home|End)$/.test(e.key)) {
                      const target = e.currentTarget;
                      pickers.syncPickers(target.value, target.selectionStart ?? target.value.length);
                    }
                  }}
                  onBlur={pickers.handleBlur}
                  onKeyDown={(e) => {
                    if (
                      e.key === "ArrowUp" &&
                      !e.altKey &&
                      !e.ctrlKey &&
                      !e.metaKey &&
                      !e.shiftKey &&
                      !draft &&
                      !pickers.mentionOpen &&
                      !pickers.slashOpen &&
                      !busy
                    ) {
                      for (let i = messagesRef.current.length - 1; i >= 0; i -= 1) {
                        const prevMsg = messagesRef.current[i];
                        if (prevMsg?.role === "user") {
                          const clean = parsePromptContextBlocks(prevMsg.text).body;
                          if (clean) {
                            e.preventDefault();
                            setDraft(clean);
                            window.requestAnimationFrame(() => {
                              const el = composerRef.current;
                              if (el) el.setSelectionRange(el.value.length, el.value.length);
                            });
                          }
                          break;
                        }
                      }
                      return;
                    }
                    pickers.handleKeyDown(e);
                  }}
                  placeholder={
                    pickers.activeSlash?.placeholder ??
                    (selectedMeeting
                      ? "Ask about this meeting…"
                      : "Ask Tina anything…")
                  }
                  aria-label="Message Ask Tina"
                />
              </LucianMentionMirror>
            </div>
            <div className="tina-web-ask-bar">
              <div className="tina-web-ask-bar-left">
                <LucianMentionTriggerButton
                  onClick={pickers.triggerMention}
                  disabled={busy || uploading || historyLoading}
                  expanded={pickers.mentionOpen}
                />
                <LucianSlashTriggerButton
                  onClick={pickers.triggerSlash}
                  disabled={busy || uploading || historyLoading}
                  expanded={pickers.slashOpen}
                />
                <button
                  type="button"
                  className="ux u451-at"
                  aria-label="Attach files or images"
                  title="Attach files or paste images (PDF, Markdown, Office, images)"
                  disabled={busy || uploading || historyLoading}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Paperclip size={15} strokeWidth={1.65} aria-hidden="true" />
                </button>
                {includeSchedule && !mentionedTargets.some((m) => m.kind === "schedule") && (
                  <span className="ux u451-m" title="Today's and upcoming schedule is included in this chat">
                    <WebIcon name="calendar" size={11} />
                    <span>Schedule: today</span>
                    <button
                      type="button"
                      className="u451-m-rm"
                      aria-label="Disable today's schedule context"
                      onClick={() => {
                        setIncludeSchedule(false);
                        setMentionedTargets((prev) => prev.filter((m) => m.kind !== "schedule"));
                      }}
                    >
                      ×
                    </button>
                  </span>
                )}
                <div ref={scopeWrapRef} className="tina-web-ask-scope-popover-wrap">
                  <button
                    ref={scopeTriggerRef}
                    type="button"
                    className={`tina-web-ask-scope-trigger ${selectedMeeting ? "active" : ""}`}
                    aria-label="Ground on meeting"
                    title={
                      selectedMeeting
                        ? `Meeting: ${selectedMeeting.title_custom || selectedMeeting.title}`
                        : "All workspace & meetings"
                    }
                    aria-haspopup="listbox"
                    aria-expanded={scopeMenuOpen}
                    aria-controls={scopeMenuOpen ? scopeMenuId : undefined}
                    onClick={() => setScopeMenuOpen((v) => !v)}
                    onKeyDown={(e) => {
                      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !scopeMenuOpen) {
                        e.preventDefault();
                        setScopeMenuOpen(true);
                      }
                    }}
                  >
                    <WebIcon name={selectedMeeting ? "video" : "layers"} size={13} />
                    <span className="tina-web-ask-scope-label">
                      {selectedMeeting
                        ? selectedMeeting.title_custom || selectedMeeting.title
                        : "All context"}
                    </span>
                    <WebIcon name="chevronDown" size={12} />
                  </button>

                  {scopeMenuOpen && (
                    <div
                      ref={scopeMenuRef}
                      id={scopeMenuId}
                      className="tina-web-ask-scope-menu"
                      role="listbox"
                      aria-label="Context scope"
                      onKeyDown={(e) => {
                        const options = Array.from(
                          scopeMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [],
                        );
                        if (options.length === 0) return;
                        const cur = options.indexOf(document.activeElement as HTMLButtonElement);
                        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                          e.preventDefault();
                          const delta = e.key === "ArrowDown" ? 1 : -1;
                          const next = options[(cur + delta + options.length) % options.length];
                          next?.focus();
                        } else if (e.key === "Home") {
                          e.preventDefault();
                          options[0]?.focus();
                        } else if (e.key === "End") {
                          e.preventDefault();
                          options[options.length - 1]?.focus();
                        } else if (e.key === "Tab") {
                          setScopeMenuOpen(false);
                        }
                      }}
                    >
                      <button
                        type="button"
                        role="option"
                        aria-selected={!selectedMeetingId}
                        className={`tina-web-ask-scope-option ${!selectedMeetingId ? "selected" : ""}`}
                        onClick={() => {
                          setSelectedMeetingId("");
                          setScopeMenuOpen(false);
                          scopeTriggerRef.current?.focus({ preventScroll: true });
                        }}
                      >
                        <WebIcon name="layers" size={13} />
                        <span className="tina-web-ask-scope-option-text">All workspace &amp; meetings</span>
                        {!selectedMeetingId && <WebIcon name="check" size={13} />}
                      </button>

                      {meetings.length > 0 && (
                        <>
                          <div className="tina-web-ask-scope-section" role="presentation">Recent meetings</div>
                          {meetings.slice(0, 20).map((m) => {
                            const isSelected = m.id === selectedMeetingId;
                            return (
                              <button
                                key={m.id}
                                type="button"
                                role="option"
                                aria-selected={isSelected}
                                className={`tina-web-ask-scope-option ${isSelected ? "selected" : ""}`}
                                onClick={() => {
                                  setSelectedMeetingId(m.id);
                                  setScopeMenuOpen(false);
                                  scopeTriggerRef.current?.focus({ preventScroll: true });
                                }}
                              >
                                <WebIcon name="video" size={13} />
                                <span className="tina-web-ask-scope-option-text">
                                  <span>{m.title_custom || m.title}</span>
                                  <small>{meetingScopeDate(m)}</small>
                                </span>
                                {isSelected && <WebIcon name="check" size={13} />}
                              </button>
                            );
                          })}
                        </>
                      )}
                    </div>
                  )}
                </div>
                <ComposerModelSelector
                  hidden={hideModelSettings}
                  disabled={busy || uploading}
                  eagerLoad={Boolean(onOpenModelSettings)}
                  activeModelHint={latestContextMeta?.model}
                  activeProviderHint={latestContextMeta?.provider}
                  onOpenSettings={onOpenModelSettings}
                />
              </div>

              <div className="tina-web-ask-bar-right">
                {busy && draft.trim().length > 0 && attachments.length === 0 && (
                  <button
                    type="button"
                    className="tina-web-ask-queue-btn"
                    aria-label="Queue message"
                    title="Queue this message to run right after the current reply"
                    onClick={() => enqueueFollowUp(draft, mentionedTargets)}
                  >
                    <WebIcon name="plus" size={12} />
                    <span>Queue</span>
                  </button>
                )}
                {latestContextMeta && (
                  <ContextUsageMeter
                    usage={latestContextMeta.usage}
                    model={latestContextMeta.model}
                    provider={latestContextMeta.provider}
                    sessionTotalTokens={latestContextMeta.sessionTotalTokens}
                    onStartFresh={startFreshConversation}
                  />
                )}
                <LucianVoiceInputButton
                  recording={dictating}
                  disabled={historyLoading}
                  getLevels={getMicLevels}
                  onToggle={handleToggleMic}
                  onCancel={cancelMic}
                />
                <LucianPromptAction
                  busy={busy}
                  uploading={uploading}
                  disabled={(!draft.trim() && !pickers.activeSlash && attachments.length === 0) || uploading || historyLoading}
                  onStop={() => stopStream("ask-tina")}
                />
              </div>
            </div>
          </LucianPromptBox>
        </div>

        {emptyConversation && !homePanel && (
          <div className="tina-web-ask-collage-dock" inert={historyOverlay}>
            {starterCards}
          </div>
        )}
      </section>
      {activeArtifact && (
        <ArtifactPane
          artifact={activeArtifact}
          artifacts={artifactList}
          variant={inHomePanel ? "overlay" : "docked"}
          active={isActive && !historyOverlay}
          saving={Boolean(savingMsgIds[activeArtifact.messageId])}
          saved={actionFeedback[activeArtifact.messageId] === "Saved"}
          onSelectArtifact={(msgId) => setActiveArtifactMsgId(msgId)}
          onSaveToKnowledge={(art) => void saveMessageToKnowledge(art.content, art.messageId, art.title)}
          onCopyResult={(ok) =>
            emitWebToast(
              ok
                ? "Copied artifact Markdown to clipboard"
                : { message: "Copy unavailable", tone: "error" },
            )
          }
          onClose={closeArtifactPane}
        />
      )}
      {routineRequest !== null && (
        <RoutineCreateDialog
          request={routineRequest}
          onClose={() => setRoutineRequest(null)}
          onSaved={() => {
            setRoutineRequest(null);
            setDraft((value) => isRoutineCommand(value.trim()) ? "" : value);
          }}
        />
      )}
    </div>
  );
}
