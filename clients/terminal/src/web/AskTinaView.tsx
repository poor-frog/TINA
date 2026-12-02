"use client";
/** AskTinaView — Full-page Production AI Assistant backed by TINA's resumable SSE `/api/chat`,
 *  MCP Tool Approval cards (`/api/chat/approval`), confirmed `/routine` creation, Copy/Share
 *  message actions, parsed context pills, and searchable `/api/sessions` history. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent } from "react";
import { BookCheck, BookPlus, Check, Clock, Copy, PanelRightClose, PanelRightOpen, Paperclip } from "lucide-react";
import { WebIcon } from "./Icons";
import "./ask-action-icons.css";
import { RoutineCreateDialog } from "./RoutineCreateDialog";
import { AgentActivitySteps } from "./AgentActivitySteps";
import { LucianThinkingText } from "./lucian/LucianThinkingText";
import { LucianToolApprovalCard } from "./lucian/LucianToolApprovalCard";
import { LucianVoiceInputButton } from "./lucian/LucianVoiceInputButton";
import { animatePromptSend, LucianPromptAction, LucianPromptBox } from "./lucian/LucianPromptBox";
import { LucianSkeletonList } from "./lucian/LucianSkeletonCard";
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
  readAskSessionFromUrl,
  readInflightAskTurn,
  readStoredAskSession,
  syncAskSessionUrl,
  writeInflightAskTurn,
  writeStoredAskSession,
  type InflightAskTurn,
} from "./askSessionPersistence";
import { emitWebToast } from "./lucian/webToast";
import { Markdown } from "../ui-kit/Markdown";
import { startStreamingDictation, type StreamingDictation } from "../ui-kit/micDictation";
import { deleteSession, listSessions, sessionHistory, type SessionSummary } from "../surfaces/sessionsApi";
import { listWorkspaceTree, readActiveSet } from "../surfaces/workspaceApi";
import { streamChatTurn, type ChatPhase, type MeetingGrounding } from "../surfaces/chatStream";
import { isRoutineCommand, routineDescription, stripContextBlocks } from "../surfaces/chat";
import { ApiError, presentError } from "../surfaces/apiClient";
import type { FocusPayload, MeetingFocus } from "../surfaces/chatContext";
import { meetingPhase, type MeetingMock } from "../surfaces/meetingModel";
import type { ToolApprovalDecision, ToolApprovalState } from "../workbench/toolApproval";

interface ChatMessage {
  id: string;
  role: "user" | "agent";
  text: string;
  ops?: string[];
  approvals?: ToolApprovalState[];
  commit?: string;
  error?: string;
  stopped?: boolean;
  mentions?: MentionTarget[];
  uploadedFiles?: UploadedWorkspaceFile[];
  meetingFocus?: MeetingFocus;
  grounding?: MeetingGrounding;
}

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

function conversationTitle(title?: string | null): string {
  if (!title) return "Untitled conversation";
  // Older servers saved a flattened prefix, sometimes with the whole question truncated.
  const prefix = /^\s*\[Context: Space "/;
  if (!prefix.test(title)) return title;
  const body = parsePromptContextBlocks(title).body;
  if (body !== title) return body;
  const question = title.match(/^\s*\[Context: Space ".*?\]\s+(.+)$/)?.[1];
  return question && question !== "…" ? question : "Untitled conversation";
}

export type AskActivityStatus = "idle" | "busy" | "approval";

export function AskTinaView({
  meetings,
  initialPrompt,
  onConsumeInitialPrompt,
  isActive = true,
  onActivityChange,
  homePanel,
}: {
  meetings: MeetingMock[];
  initialPrompt: AskTinaPrompt | null;
  onConsumeInitialPrompt: () => void;
  isActive?: boolean;
  onActivityChange?: (status: AskActivityStatus) => void;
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
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [phase, setPhase] = useState<ChatPhase | null>(null);
  const [dictating, setDictating] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionListError, setSessionListError] = useState<string | null>(null);
  const [sessionListLoading, setSessionListLoading] = useState(true);
  const [actionFeedback, setActionFeedback] = useState<Record<string, string>>({});
  const [savingMsgIds, setSavingMsgIds] = useState<Record<string, boolean>>({});
  const [confirmDeleteSession, setConfirmDeleteSession] = useState<string | null>(null);
  const [deletingSessions, setDeletingSessions] = useState<Record<string, boolean>>({});
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  const [fullHistoryCollapsed, setFullHistoryCollapsed] = useState(false);
  const [homeHistoryOpen, setHomeHistoryOpen] = useState(false);
  const [animateDockIcon, setAnimateDockIcon] = useState(false);
  const inHomePanel = Boolean(homePanel);
  const sidebarCollapsed = inHomePanel ? !homeHistoryOpen : fullHistoryCollapsed;
  const historyOverlay = inHomePanel && homeHistoryOpen;
  const historyId = useId();
  const historyToggleRef = useRef<HTMLButtonElement>(null);
  const historySearchRef = useRef<HTMLInputElement>(null);
  const panelTitleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (inHomePanel) panelTitleRef.current?.focus({ preventScroll: true });
    else {
      setHomeHistoryOpen(false);
      setAnimateDockIcon(false);
    }
  }, [inHomePanel]);

  useEffect(() => {
    if (historyOverlay) historySearchRef.current?.focus({ preventScroll: true });
  }, [historyOverlay]);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [workspaceDocs, setWorkspaceDocs] = useState<string[]>([]);
  const [activeSpaces, setActiveSpaces] = useState<Array<{ slug: string; name?: string | null }>>([]);
  const [mentionedTargets, setMentionedTargets] = useState<MentionTarget[]>([]);
  const [routineRequest, setRoutineRequest] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const historyRef = useRef<AbortController | null>(null);
  const initialPromptSessionRef = useRef<{ prompt: AskTinaPrompt; session: string } | null>(null);
  const dictRef = useRef<StreamingDictation | null>(null);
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
  const inflightRef = useRef<InflightAskTurn | null>(null);
  const savingMsgIdsRef = useRef<Record<string, boolean>>({});
  const submitComposerRef = useRef<() => void>(() => undefined);
  const sendInstantSlashRef = useRef<(cmd: SlashCommandDef) => void>(() => undefined);

  const loadSessionList = useCallback(() => {
    setSessionListLoading(true);
    void listSessions()
      .then((rows) => {
        setSessions(rows);
        setSessionListError(null);
      })
      .catch((err: unknown) => {
        const { headline } = presentError(err);
        const unavailable = err instanceof ApiError && err.status === 404 &&
          err.detail === "agent endpoints are disabled in meetings mode";
        setSessionListError(unavailable ? "Chat history is unavailable for this account." : headline);
      })
      .finally(() => setSessionListLoading(false));
  }, []);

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
      abortRef.current?.abort();
      abortRef.current = null;
      historyRef.current?.abort();
      historyRef.current = null;
      dictRef.current?.cancel();
      for (const att of attachmentsRef.current) {
        if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
      }
    };
  }, [loadSessionList]);

  useEffect(() => {
    if (!scopeMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (scopeWrapRef.current && !scopeWrapRef.current.contains(e.target as Node)) {
        setScopeMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setScopeMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [scopeMenuOpen]);

  const handleThreadScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 96;
    isNearBottomRef.current = nearBottom;
    setShowScrollDown(!nearBottom && el.scrollHeight > el.clientHeight + 120);
  }, []);

  const scrollToBottom = useCallback(() => {
    isNearBottomRef.current = true;
    setShowScrollDown(false);
    endRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" });
  }, []);

  useEffect(() => {
    if (!isNearBottomRef.current) return;
    endRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" });
  }, [messages, phase]);

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    const previousHeight = el.offsetHeight;
    el.style.transition = "none";
    el.style.height = "auto";
    const height = Math.min(el.scrollHeight, 180);
    el.style.height = previousHeight + "px";
    void el.offsetHeight;
    el.style.transition = "";
    el.style.height = height + "px";
  }, [draft, isActive]);

  const filteredSessions = useMemo(() => {
    const q = sessionQuery.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter((s) =>
      `${conversationTitle(s.title)} ${s.session} ${formatSessionStamp(s.last_active || s.created)}`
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

  const latestRecording = meetings.reduce<MeetingMock | undefined>((latest, meeting) => {
    if (meeting.status !== "past" || !meeting.has_recording) return latest;
    const stamp = meeting.end_time ?? meeting.start_time ?? "";
    const latestStamp = latest?.end_time ?? latest?.start_time ?? "";
    return !latest || stamp > latestStamp ? meeting : latest;
  }, undefined);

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

  const pickers = useChatComposerPickers({
    value: draft,
    setValue: setDraft,
    textareaRef: composerRef,
    mentionCatalog: allMentionTargets,
    mentionLimit: 10,
    mentionedTargets,
    setMentionedTargets,
    onPickMentionExtra: handlePickMentionExtra,
    onRemoveMentionExtra: handleRemoveMentionExtra,
    onInstantSlash: (cmd) => sendInstantSlashRef.current(cmd),
    onSubmit: () => submitComposerRef.current(),
  });
  const closePickersRef = useRef(pickers.closePickers);
  closePickersRef.current = pickers.closePickers;

  const addPendingFiles = useCallback((incoming: File[]) => {
    if (incoming.length === 0) return;
    setSessionError(null);
    const next: PendingAttachment[] = [];
    for (const file of incoming) {
      if (file.size > MAX_COMPOSER_FILE_BYTES) {
        emitWebToast({ message: `File “${file.name}” vượt quá giới hạn 25 MB.`, tone: "error" });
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
      });
    }
    if (next.length === 0) return;
    setAttachments((prev) => {
      const remaining = Math.max(0, MAX_COMPOSER_FILES - prev.length);
      if (remaining === 0) {
        for (const a of next) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
        emitWebToast({ message: `Tối đa ${MAX_COMPOSER_FILES} tệp đính kèm mỗi lượt gửi.`, tone: "info" });
        return prev;
      }
      const kept = next.slice(0, remaining);
      for (const extra of next.slice(remaining)) {
        if (extra.previewUrl) URL.revokeObjectURL(extra.previewUrl);
      }
      return [...prev, ...kept];
    });
  }, []);

  const removeAttachment = useCallback((id: string) => {
    setAttachments((prev) => {
      const found = prev.find((a) => a.id === id);
      if (found?.previewUrl) URL.revokeObjectURL(found.previewUrl);
      return prev.filter((a) => a.id !== id);
    });
  }, []);

  const clearAttachments = useCallback(() => {
    setAttachments((prev) => {
      for (const a of prev) {
        if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      }
      return [];
    });
  }, []);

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
    window.setTimeout(() => {
      setActionFeedback((cur) => {
        if (cur[msgId] !== label) return cur;
        const next = { ...cur };
        delete next[msgId];
        return next;
      });
    }, 2200);
  }, []);

  const saveMessageToKnowledge = useCallback(
    async (replyText: string, msgId?: string) => {
      const lockKey = msgId || "__slash_save__";
      if (savingMsgIdsRef.current[lockKey]) return;
      savingMsgIdsRef.current = { ...savingMsgIdsRef.current, [lockKey]: true };
      setSavingMsgIds(savingMsgIdsRef.current);
      try {
        const titleHint =
          activeConversationTitle !== "New conversation" && activeConversationTitle !== "Ask Tina"
            ? activeConversationTitle
            : undefined;
        const { path } = await saveReplyToKnowledge({ replyText, titleHint });
        if (msgId) setTransientFeedback(msgId, "Saved");
        emitWebToast({ message: `Đã lưu vào Knowledge: ${path}`, tone: "success" });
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

  const runChatStream = useCallback(
    async (params: {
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
        writeInflightAskTurn(next);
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
              writeInflightAskTurn(snapshot);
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
            onDelta: (chunk) => {
              setMessages((prev) =>
                prev.map((m) => (m.id === agentId ? { ...m, text: m.text + chunk } : m)),
              );
              if (inflightRef.current) {
                persistInflight({ partialText: inflightRef.current.partialText + chunk });
              }
            },
            onReply: (replyText) => {
              setMessages((prev) =>
                prev.map((m) => (m.id === agentId ? { ...m, text: replyText } : m)),
              );
              persistInflight({ partialText: replyText });
            },
            onMeetingGrounding: (grounding) => {
              setMessages((prev) => prev.map((m) => (m.id === agentId ? { ...m, grounding } : m)));
            },
            onTool: (tool) => {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId ? { ...m, ops: [...(m.ops ?? []), tool] } : m,
                ),
              );
              if (inflightRef.current) {
                persistInflight({ ops: [...inflightRef.current.ops, tool] });
              }
            },
            onApprovalRequest: (request) => {
              setMessages((prev) =>
                prev.map((m) => {
                  if (m.id !== agentId) return m;
                  if (m.approvals?.some((a) => a.approval_id === request.approval_id)) return m;
                  return {
                    ...m,
                    approvals: [...(m.approvals ?? []), { ...request, status: "pending" }],
                  };
                }),
              );
              if (!isActiveRef.current) {
                emitWebToast({ message: "Tina needs your approval in Ask Tina", tone: "info" });
              }
            },
            onApprovalResolved: (resolved) => {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId
                    ? {
                        ...m,
                        approvals: m.approvals?.map((a) =>
                          a.approval_id === resolved.approval_id
                            ? { ...a, status: resolved.outcome, error: undefined }
                            : a,
                        ),
                      }
                    : m,
                ),
              );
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
            onCommit: (sha) => {
              setMessages((prev) =>
                prev.map((m) => (m.id === agentId ? { ...m, commit: sha || "saved" } : m)),
              );
              window.dispatchEvent(new Event("tina:tasks-changed"));
            },
            onRejected: () => {
              sawTurnError = true;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId
                    ? { ...m, error: "Workspace governance rejected changes from this turn." }
                    : m,
                ),
              );
            },
            onModelFailure: (reply) => {
              sawTurnError = true;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId
                    ? { ...m, error: reply || "Model inference failed. Check Settings → Models." }
                    : m,
                ),
              );
            },
            onError: (msg) => {
              sawTurnError = true;
              setMessages((prev) =>
                prev.map((m) => (m.id === agentId ? { ...m, error: msg } : m)),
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
          setMessages((prev) =>
            prev.map((m) =>
              m.id === agentId ? { ...m, error: presentError(err).headline } : m,
            ),
          );
        }
      } finally {
        if (abortRef.current === controller) {
          if (controller.signal.aborted) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === agentId && !m.text && !m.error && !(m.ops && m.ops.length > 0) && !(m.approvals && m.approvals.length > 0)
                  ? { ...m, stopped: true }
                  : m,
              ),
            );
          }
          abortRef.current = null;
          inflightRef.current = null;
          writeInflightAskTurn(null);
          setBusy(false);
          setPhase(null);
          loadSessionList();
          if (!controller.signal.aborted && !isActiveRef.current) {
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
    [loadSessionList],
  );

  const sendMessage = useCallback(
    async (
      rawPrompt: string,
      meetingOverrideId?: string,
      focusOverride?: MeetingFocus,
      opts?: { mentions?: MentionTarget[]; uploadedFiles?: UploadedWorkspaceFile[] },
    ) => {
      const trimmed = rawPrompt.trim();
      const uploadedFiles = opts?.uploadedFiles ?? [];
      if ((!trimmed && uploadedFiles.length === 0) || abortRef.current || historyRef.current) return;
      if (isRoutineCommand(trimmed)) {
        setRoutineRequest(routineDescription(trimmed));
        return;
      }

      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const mentionCtx = compileMentionContext(opts?.mentions ?? []);
      const effectiveMeetingId =
        (meetingOverrideId ?? focusOverride?.meeting_id ?? selectedMeetingId) ||
        mentionCtx.primaryMeetingId ||
        "";
      const meeting = meetings.find((m) => m.id === effectiveMeetingId);

      const compiled = compileSlashPrompt(trimmed, {
        tz,
        meetingTitle: meeting ? meeting.title_custom || meeting.title : focusOverride?.title,
      });
      if (compiled.kind === "instant") {
        if (compiled.commandId === "new") {
          inflightRef.current = null;
          writeInflightAskTurn(null);
          writeStoredAskSession(null);
          if (isActiveRef.current) syncAskSessionUrl(null);
          setSessionPersisted(false);
          setActiveSession(newSessionId());
          setMessages([]);
          setSessionError(null);
          setBusy(false);
          setPhase(null);
          setHistoryLoading(false);
          clearAttachments();
          setMentionedTargets([]);
          setIncludeSchedule(false);
          emitWebToast({ message: "Đã mở cuộc trò chuyện mới", tone: "info" });
        } else if (compiled.commandId === "schedule") {
          setIncludeSchedule((cur) => {
            const next = !cur;
            if (!next) {
              setMentionedTargets((prev) => prev.filter((m) => m.kind !== "schedule"));
            }
            emitWebToast({
              message: next ? "Đã bật ngữ cảnh lịch họp hôm nay" : "Đã tắt ngữ cảnh lịch họp hôm nay",
              tone: "info",
            });
            return next;
          });
        } else if (compiled.commandId === "save") {
          const lastAgent = [...messagesRef.current].reverse().find((m) => m.role === "agent" && m.text.trim());
          if (!lastAgent) {
            emitWebToast({ message: "Chưa có câu trả lời nào của Tina để lưu.", tone: "info" });
          } else {
            void saveMessageToKnowledge(lastAgent.text, lastAgent.id);
          }
        }
        return;
      }
      if (compiled.kind === "error") {
        setSessionError(compiled.message);
        emitWebToast({ message: compiled.message, tone: "error" });
        return;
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
              platform: meeting.platform === "Google Meet" ? "google_meet" : meeting.platform.toLowerCase(),
              status: meeting.live_status,
              scheduled_at: meeting.scheduled_at,
              workspace_id: meeting.workspace_id,
            } : {}),
          }
        : focusOverride;
      const effectiveFocus: FocusPayload | null = meetingContext ?? mentionCtx.fallbackFocus ?? null;
      const priorTurnCount = messagesRef.current.length;
      const userId = `u-${Date.now()}`;
      const agentId = `a-${Date.now() + 1}`;
      setSessionPersisted(true);
      writeStoredAskSession(activeSession);
      if (isActiveRef.current) syncAskSessionUrl(activeSession);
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

      const effectiveIncludeSchedule = includeSchedule || mentionCtx.includeSchedule;
      const isPrep =
        (meeting ? meetingPhase(meeting) === "prep" : false) ||
        meetingContext?.status === "idle" ||
        meetingContext?.status === "scheduled";

      await runChatStream({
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
    },
    [activeSession, clearAttachments, includeSchedule, meetings, runChatStream, saveMessageToKnowledge, selectedMeetingId],
  );

  const respondToApproval = async (approvalId: string, decision: ToolApprovalDecision) => {
    const turn = messagesRef.current.find(
      (m) => m.role === "agent" && m.approvals?.some((a) => a.approval_id === approvalId),
    );
    const approval = turn?.approvals?.find((a) => a.approval_id === approvalId);
    if (!turn || !approval || approval.status !== "pending") return;

    setMessages((prev) =>
      prev.map((m) =>
        m.id === turn.id
          ? {
              ...m,
              approvals: m.approvals?.map((a) =>
                a.approval_id === approvalId ? { ...a, status: "submitting", error: undefined } : a,
              ),
            }
          : m,
      ),
    );

    try {
      const response = await fetch("/api/chat/approval", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session: activeSession,
          approval_id: approvalId,
          turn_id: approval.turn_id,
          decision,
        }),
      });
      if (!response.ok) throw new Error(`Approval response failed (${response.status})`);
    } catch {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === turn.id
            ? {
                ...m,
                approvals: m.approvals?.map((a) =>
                  a.approval_id === approvalId && a.status === "submitting"
                    ? { ...a, status: "pending", error: "Could not send your decision. Try again." }
                    : a,
                ),
              }
            : m,
        ),
      );
    }
  };

  const switchSession = useCallback((sessionId: string, opts?: { persist?: boolean }) => {
    const persist = opts?.persist ?? false;
    inflightRef.current = null;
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
    setBusy(false);
    setPhase(null);
    setHistoryLoading(false);
  }, []);

  const handleDeleteSession = async (sessionId: string) => {
    if (deletingSessions[sessionId] || clearingAll) return;
    setDeletingSessions((cur) => ({ ...cur, [sessionId]: true }));
    setSessionError(null);
    try {
      await deleteSession(sessionId);
      setSessions((prev) => prev.filter((row) => row.session !== sessionId));
      setConfirmDeleteSession((cur) => (cur === sessionId ? null : cur));
      if (activeSession === sessionId) {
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
  };

  const handleClearAllSessions = async () => {
    if (clearingAll || sessions.length === 0) return;
    const targets = sessions.map((s) => s.session);
    setClearingAll(true);
    setSessionError(null);
    try {
      const results = await Promise.allSettled(
        targets.map(async (id) => {
          await deleteSession(id);
          return id;
        }),
      );
      const deletedIds = new Set<string>();
      let firstError: unknown = null;
      for (const res of results) {
        if (res.status === "fulfilled") {
          deletedIds.add(res.value);
        } else if (firstError === null) {
          firstError = res.reason;
        }
      }
      if (deletedIds.size > 0) {
        setSessions((prev) => prev.filter((row) => !deletedIds.has(row.session)));
        if (deletedIds.has(activeSession)) {
          switchSession(newSessionId());
        }
        emitWebToast({
          message: `Cleared ${deletedIds.size} ${deletedIds.size === 1 ? "conversation" : "conversations"}`,
          tone: "info",
        });
      }
      setConfirmClearAll(false);
      setConfirmDeleteSession(null);
      if (firstError !== null) {
        setSessionError(presentError(firstError).headline);
        loadSessionList();
      }
    } finally {
      setClearingAll(false);
    }
  };

  const openSession = useCallback(async (sessionId: string) => {
    switchSession(sessionId, { persist: true });
    const controller = new AbortController();
    historyRef.current = controller;
    setHistoryLoading(true);
    try {
      const hist = await sessionHistory(sessionId, controller.signal);
      if (controller.signal.aborted) return;
      setMessages(
        hist.turns.map((t, idx) => ({
          id: `${sessionId}-${idx}`,
          role: t.role === "user" ? "user" : "agent",
          text: stripContextBlocks(t.text || ""),
          commit: typeof t.commit === "string" ? t.commit : undefined,
        })),
      );
    } catch (err) {
      if (!controller.signal.aborted) setSessionError(presentError(err).headline);
    } finally {
      if (historyRef.current === controller) {
        historyRef.current = null;
        setHistoryLoading(false);
      }
    }
  }, [switchSession]);

  const cancelMic = useCallback(() => {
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

  // Pause mic/popovers when navigating away; restore scroll when returning to Ask Tina
  useEffect(() => {
    if (!isActive) {
      cancelMic();
      setScopeMenuOpen(false);
      closePickersRef.current();
    } else if (isNearBottomRef.current) {
      endRef.current?.scrollIntoView?.({ block: "end" });
    }
  }, [isActive, cancelMic]);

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
        mapped = hist.turns.map((t, idx) => ({
          id: `${bootSession}-${idx}`,
          role: t.role === "user" ? "user" : "agent",
          text: stripContextBlocks(t.text || ""),
          commit: typeof t.commit === "string" ? t.commit : undefined,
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
        const initialOps = matchingInflight.lastEventId ? [...matchingInflight.ops] : [];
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
            ops: [...initialOps],
            approvals: [],
          },
        ];
        setMessages(resumedMessages);
        void runChatStream({
          session: bootSession,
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
      } else if (notFound || (!cameFromUrl && !historyFailed)) {
        writeStoredAskSession(null);
        if (isActiveRef.current) syncAskSessionUrl(null);
        setSessionPersisted(false);
        setActiveSession(newSessionId());
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!initialPrompt || !isActive) return;
    if (initialPrompt.startNew) {
      const started = initialPromptSessionRef.current;
      if (started?.prompt !== initialPrompt) {
        const session = newSessionId();
        initialPromptSessionRef.current = { prompt: initialPrompt, session };
        // Send after the new session and cleared context have rendered.
        switchSession(session);
        setDraft("");
        setSelectedMeetingId("");
        setIncludeSchedule(false);
        setMentionedTargets([]);
        clearAttachments();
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
  }, [activeSession, busy, clearAttachments, historyLoading, initialPrompt, isActive, onConsumeInitialPrompt, sendMessage, switchSession]);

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

  const toggleMic = async () => {
    if (dictRef.current) {
      const active = dictRef.current;
      dictRef.current = null;
      setDictating(false);
      const finalText = await active.stop().catch(() => "");
      if (finalText.trim()) setDraft(finalText.trim());
      return;
    }
    try {
      setDictating(true);
      dictRef.current = await startStreamingDictation({
        onUpdate: (confirmed, pending) => {
          const text = [confirmed, pending].filter(Boolean).join(" ").trim();
          if (text) setDraft(text);
        },
        onError: (msg) => {
          setSessionError(msg);
          emitWebToast({ message: msg, tone: "error" });
        },
      });
    } catch (err) {
      setDictating(false);
      const msg = err instanceof Error ? err.message : "Microphone dictation is unavailable.";
      setSessionError(msg);
      emitWebToast({ message: msg, tone: "error" });
    }
  };

  const copyMessage = async (msgId: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setTransientFeedback(msgId, "Copied");
      emitWebToast("Copied response to clipboard");
    } catch {
      setTransientFeedback(msgId, "Copy unavailable");
      emitWebToast({ message: "Copy unavailable", tone: "error" });
    }
  };

  const shareMessage = async (msgId: string, text: string) => {
    try {
      if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
        await navigator.share({ title: "Ask Tina response", text });
        setTransientFeedback(msgId, "Shared");
        emitWebToast("Shared response");
      } else {
        await navigator.clipboard.writeText(text);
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
      for (let i = agentIndex - 1; i >= 0; i--) {
        const userMsg = messages[i];
        if (userMsg?.role === "user") {
          void sendMessage(userMsg.text, userMsg.meetingFocus?.meeting_id, userMsg.meetingFocus, {
            mentions: userMsg.mentions,
            uploadedFiles: userMsg.uploadedFiles,
          });
          return;
        }
      }
    },
    [busy, historyLoading, messages, sendMessage],
  );

  const editUserMessage = useCallback((rawText: string) => {
    const clean = parsePromptContextBlocks(rawText).body;
    setDraft(clean);
    composerRef.current?.focus();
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
    const trimmed = draft.trim();
    const hasFiles = attachments.length > 0;
    if ((!trimmed && !hasFiles) || busy || uploading || historyLoading) return;
    if (isRoutineCommand(trimmed)) {
      pickers.closePickers();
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
        void sendMessage(trimmed);
        return;
      }
    }

    const text = draft;
    const mentionsSnapshot = mentionedTargets;
    const pendingFiles = attachments.map((a) => a.file);

    let uploadedFiles: UploadedWorkspaceFile[] = [];
    if (pendingFiles.length > 0) {
      setUploading(true);
      setSessionError(null);
      try {
        uploadedFiles = await uploadComposerFiles(pendingFiles);
        void listWorkspaceTree()
          .then((files) => {
            if (Array.isArray(files)) setWorkspaceDocs(files);
          })
          .catch(() => undefined);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "File upload failed.";
        setSessionError(msg);
        emitWebToast({ message: msg, tone: "error" });
        setUploading(false);
        return;
      }
      setUploading(false);
      clearAttachments();
    }

    animatePromptSend(composerRef.current, text);
    setDraft("");
    pickers.closePickers();
    setMentionedTargets([]);
    void sendMessage(text, undefined, undefined, { mentions: mentionsSnapshot, uploadedFiles });
  }, [
    attachments,
    busy,
    clearAttachments,
    draft,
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

  const emptyConversation = !historyLoading && messages.length === 0;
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

  const renderSessionRow = (s: SessionSummary) => {
    const stamp = formatSessionStamp(s.last_active || s.created);
    const label = conversationTitle(s.title);
    const isDeleting = Boolean(deletingSessions[s.session]);
    const isConfirming = confirmDeleteSession === s.session;
    return (
      <div
        key={s.session}
        className={`tina-web-session-item ${activeSession === s.session ? "active" : ""} ${isConfirming ? "confirming" : ""}`}
      >
        <button
          type="button"
          className={`tina-web-session-row ${activeSession === s.session ? "active" : ""}`}
          onClick={() => {
            setConfirmDeleteSession(null);
            setConfirmClearAll(false);
            if (!homePanel || activeSession !== s.session) void openSession(s.session);
            if (homePanel) {
              setHomeHistoryOpen(false);
              historyToggleRef.current?.focus({ preventScroll: true });
            }
          }}
        >
          <span className="tina-web-session-icon" aria-hidden="true">
            <WebIcon name="tinaAsk" size={13} />
          </span>
          <span className="tina-web-session-copy">
            <strong>{label}</strong>
            {stamp && <small>{stamp}</small>}
          </span>
        </button>

        {isConfirming ? (
          <div className="tina-web-session-confirm" role="group" aria-label={`Confirm delete ${label}`}>
            <button
              type="button"
              className="tina-web-session-confirm-del"
              disabled={isDeleting}
              onClick={() => void handleDeleteSession(s.session)}
            >
              {isDeleting ? "…" : "Delete"}
            </button>
            <button
              type="button"
              className="tina-web-session-confirm-cancel"
              aria-label="Cancel delete"
              disabled={isDeleting}
              onClick={() => setConfirmDeleteSession(null)}
            >
              <WebIcon name="close" size={12} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="tina-web-session-delete-btn"
            aria-label={`Delete conversation ${label}`}
            title="Delete conversation"
            disabled={isDeleting || clearingAll}
            onClick={() => {
              setConfirmClearAll(false);
              setConfirmDeleteSession(s.session);
            }}
          >
            <WebIcon name="trash" size={13} />
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="tina-web-ask" data-home-panel={inHomePanel || undefined}>
      <aside
        id={historyId}
        className={`tina-web-ask-sessions ${sidebarCollapsed ? "collapsed" : ""}`}
        aria-label="Chat sessions"
        aria-hidden={sidebarCollapsed || undefined}
        inert={sidebarCollapsed}
        onKeyDown={homePanel ? (event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          setHomeHistoryOpen(false);
          historyToggleRef.current?.focus({ preventScroll: true });
        } : undefined}
      >
        <button
          type="button"
          className="tina-web-ask-new-btn"
          onClick={() => {
            switchSession(newSessionId());
            if (homePanel) {
              setHomeHistoryOpen(false);
              historyToggleRef.current?.focus({ preventScroll: true });
            }
          }}
        >
          <WebIcon name="plus" size={15} />
          <span>New conversation</span>
        </button>

        <label className="tina-web-settings-search tina-web-ask-search">
          <WebIcon name="search" size={14} />
          <input
            ref={historySearchRef}
            type="search"
            aria-label="Search conversations"
            placeholder="Search chats…"
            value={sessionQuery}
            onChange={(e) => setSessionQuery(e.target.value)}
          />
          {sessionQuery && (
            <button
              type="button"
              aria-label="Clear chat search"
              className="tina-web-ask-clear-btn"
              onClick={() => setSessionQuery("")}
            >
              <WebIcon name="close" size={12} />
            </button>
          )}
        </label>

        <div className="tina-web-ask-sessions-head">
          <div className="tina-web-channels-title">
            {sessionQuery.trim()
              ? `Matches (${filteredSessions.length})`
              : `Recent conversations (${sessions.length})`}
          </div>
          {!sessionQuery.trim() && sessions.length > 0 && (
            confirmClearAll ? (
              <div className="tina-web-session-confirm" role="group" aria-label="Confirm clear all conversations">
                <button
                  type="button"
                  className="tina-web-session-confirm-del"
                  disabled={clearingAll}
                  onClick={() => void handleClearAllSessions()}
                >
                  {clearingAll ? "Clearing…" : "Delete all"}
                </button>
                <button
                  type="button"
                  className="tina-web-session-confirm-cancel"
                  aria-label="Cancel clear all"
                  disabled={clearingAll}
                  onClick={() => setConfirmClearAll(false)}
                >
                  <WebIcon name="close" size={12} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="tina-web-ask-clear-all-btn"
                aria-label="Clear all conversations"
                title="Delete all old conversations"
                disabled={clearingAll}
                onClick={() => {
                  setConfirmDeleteSession(null);
                  setConfirmClearAll(true);
                }}
              >
                Clear all
              </button>
            )
          )}
        </div>

        <div
          className="tina-web-ask-session-list"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setConfirmDeleteSession(null);
              setConfirmClearAll(false);
            }
          }}
        >
          {sessionQuery.trim()
            ? filteredSessions.map(renderSessionRow)
            : groupedSessions.map((group) => (
                <div key={group.bucket} role="group" aria-label={group.bucket}>
                  <div className="tina-web-ask-session-group-label">{group.bucket}</div>
                  {group.items.map(renderSessionRow)}
                </div>
              ))}

          {!sidebarCollapsed && historyIssue}
          {!sessionListError && sessionListLoading && sessions.length === 0 && (
            <div role="status" className="tina-web-ask-sessions-empty">Loading conversations…</div>
          )}
          {!sessionListError && !sessionListLoading && filteredSessions.length === 0 && (
            <div className="tina-web-ask-sessions-empty">
              {sessions.length === 0
                ? "Conversations appear here after your first question."
                : "No conversations match that search."}
            </div>
          )}
        </div>
      </aside>

      <section className="tina-web-ask-main" data-empty={emptyConversation || undefined}>
        <header className="tina-web-ask-topbar">
          <div className="tina-web-ask-topbar-left">
            {homePanel ? (
              <h2 ref={panelTitleRef} tabIndex={-1} className="tina-web-home-ask-title">
                <WebIcon name="tinaAsk" size={17} /> Ask Tina
              </h2>
            ) : (
              <>
                <button
                  type="button"
                  className="tina-web-ask-topbar-btn"
                  aria-label="Toggle chat history"
                  aria-pressed={!sidebarCollapsed}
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
                    onClick={() => switchSession(newSessionId())}
                  >
                    <WebIcon name="plus" size={16} />
                  </button>
                )}
                <span className="tina-web-ask-topbar-title">{activeConversationTitle}</span>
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
                  <Clock size={17} strokeWidth={1.6} aria-hidden="true" className="tina-web-ask-history-icon" />
                </button>
                <button type="button" className="tina-web-ask-topbar-btn tina-web-home-ask-dock"
                  data-animate-icon={animateDockIcon || undefined}
                  aria-label={homePanel.docked ? "Move chat above composer" : "Dock chat on right"}
                  title={homePanel.docked ? "Move above composer" : "Dock on right"} onClick={() => {
                    setAnimateDockIcon(true);
                    homePanel.onToggleDock();
                  }}>
                  {homePanel.docked
                    ? <PanelRightClose size={17} strokeWidth={1.6} aria-hidden="true" />
                    : <PanelRightOpen size={17} strokeWidth={1.6} aria-hidden="true" />}
                </button>
                <button type="button" className="tina-web-ask-topbar-btn"
                  aria-label="Minimize Ask Tina" title="Minimize" onClick={homePanel.onMinimize}>
                  <WebIcon name="chevronDown" size={18} />
                </button>
              </>
            )}
          </div>
        </header>

        <div ref={scrollRef} className="tina-web-ask-scroll" inert={historyOverlay} onScroll={handleThreadScroll}>
          <div className="tina-web-ask-thread">
            {sidebarCollapsed && historyIssue}
            {sessionError && (
              <div role="alert" className="tina-web-msg-error">
                <WebIcon name="alertTriangle" size={15} />
                <span className="tina-web-msg-error-text">{sessionError}</span>
              </div>
            )}

            {historyLoading ? (
              <div className="tina-web-ask-loading" style={{ padding: "12px 0" }}>
                <LucianSkeletonList count={3} variant="chat" label="Loading conversation…" />
              </div>
            ) : messages.length === 0 ? (
              <div className="tina-web-ask-hero">
                {(!homePanel || selectedMeeting) && (
                  <h1 className="tina-web-ask-hero-title">
                    {selectedMeeting ? "Ask about this meeting" : "Ask Tina"}
                  </h1>
                )}
                <p className="tina-web-ask-hero-sub">
                  {selectedMeeting
                    ? "Ask about what was said or decided in this meeting."
                    : "Ask questions about your meeting transcripts and workspace documents."}
                </p>
                <div className="tina-web-ask-starter-grid" role="group" aria-label="Suggested prompts">
                  {suggestedMeeting && (
                    <button
                      type="button"
                      className="tina-web-ask-starter-card tina-web-ask-starter-meeting"
                      aria-labelledby={`${starterId}-summary`}
                      aria-describedby={`${starterId}-summary-description`}
                      onClick={() => void sendMessage("What decisions and action items came out of this meeting?", suggestedMeeting.id)}
                    >
                      <WebIcon name="fileText" size={18} />
                      <span className="tina-web-ask-starter-copy">
                        <strong id={`${starterId}-summary`}>
                          {selectedMeeting ? "Summarize this meeting" : `Summarize ${suggestedMeeting.title_custom || suggestedMeeting.title}`}
                        </strong>
                        <span id={`${starterId}-summary-description`}>Get the key decisions and next steps.</span>
                      </span>
                      <WebIcon name="chevronRight" size={16} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="tina-web-ask-starter-card"
                    aria-labelledby={`${starterId}-follow-ups`}
                    aria-describedby={`${starterId}-follow-ups-description`}
                    onClick={() => draftStarter("What follow-up actions were agreed on, and who owns them?")}
                  >
                    <WebIcon name="listChecks" size={18} />
                    <span className="tina-web-ask-starter-copy">
                      <strong id={`${starterId}-follow-ups`}>Find follow-up actions</strong>
                      <span id={`${starterId}-follow-ups-description`}>Review next steps and their owners.</span>
                    </span>
                    <WebIcon name="chevronRight" size={16} />
                  </button>
                  <button
                    type="button"
                    className="tina-web-ask-starter-card"
                    aria-labelledby={`${starterId}-routine`}
                    aria-describedby={`${starterId}-routine-description`}
                    onClick={() => setRoutineRequest("")}
                  >
                    <WebIcon name="skills" size={18} />
                    <span className="tina-web-ask-starter-copy">
                      <strong id={`${starterId}-routine`}>Schedule a routine</strong>
                      <span id={`${starterId}-routine-description`}>Choose a schedule for a recurring task.</span>
                    </span>
                    <WebIcon name="chevronRight" size={16} />
                  </button>
                </div>
              </div>
            ) : (
              messages.map((msg, msgIndex) => {
                if (msg.role === "user") {
                  const parsed = parsePromptContextBlocks(msg.text);
                  return (
                    <div key={msg.id} className="tina-web-msg user">
                      {parsed.badges.length > 0 && (
                        <div className="tina-web-msg-context-row" aria-label="Message context">
                          {parsed.badges.map((badge, idx) => (
                            <span key={`${badge}-${idx}`} className="tina-web-msg-context-pill">
                              <WebIcon name={badge.startsWith("Space") ? "layers" : "fileText"} size={11} />
                              <span>{badge}</span>
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="tina-web-msg-user-row">
                        <button
                          type="button"
                          className="tina-web-msg-user-edit"
                          aria-label="Edit message"
                          title="Edit and resend"
                          disabled={busy}
                          onClick={() => editUserMessage(msg.text)}
                        >
                          <WebIcon name="edit" size={13} />
                        </button>
                        <div className="tina-web-msg-bubble">{parsed.body}</div>
                      </div>
                    </div>
                  );
                }

                const isLatest = msg.id === lastMessageId;
                const isStreamingThis = busy && isLatest;

                return (
                  <div key={msg.id} className={`tina-web-msg agent ${isLatest ? "latest" : ""}`}>
                    <div className="tina-web-agent-head">
                      <span className="tina-web-agent-avatar" aria-hidden="true">
                        <WebIcon name="tinaAsk" size={13} />
                      </span>
                      <span className="tina-web-agent-name">Tina</span>
                    </div>

                    <div className="tina-web-agent-content">
                      {msg.grounding && (
                        <div className="tina-web-msg-context-row" aria-label="Meeting evidence">
                          <span className="tina-web-msg-context-pill">
                            {msg.grounding.source === "prep" ? "Meeting preparation"
                              : msg.grounding.source === "empty" ? "No transcript available"
                              : "Grounded on meeting"}: {msg.grounding.title}
                          </span>
                        </div>
                      )}
                      <div className="tina-web-msg-bubble">
                        {msg.ops && msg.ops.length > 0 && (
                          <AgentActivitySteps
                            ops={msg.ops}
                            streaming={isStreamingThis && !msg.text}
                            commit={msg.commit}
                          />
                        )}

                        {msg.text ? (
                          <div className="tina-web-agent-prose">
                            <Markdown>{msg.text}</Markdown>
                          </div>
                        ) : isStreamingThis && !msg.approvals?.length && !msg.error && !(msg.ops && msg.ops.length > 0) ? (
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
                        ) : msg.stopped && !msg.error && !(msg.ops && msg.ops.length > 0) && !msg.approvals?.length ? (
                          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--tw-text-3)" }}>
                            <span>Response stopped.</span>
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
                        ) : null}

                        {msg.approvals && msg.approvals.length > 0 && (
                          <div className="tina-web-approval-stack">
                            {msg.approvals.map((approval) => (
                              <LucianToolApprovalCard
                                key={approval.approval_id}
                                approval={approval}
                                onDecision={(id, decision) => void respondToApproval(id, decision)}
                              />
                            ))}
                          </div>
                        )}

                        {msg.commit && !(msg.ops && msg.ops.length > 0) && (
                          <div className="tina-web-commit-pill">
                            <WebIcon name="check" size={12} />
                            <span>Workspace updated ({msg.commit.slice(0, 7)})</span>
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

                      {msg.text && !isStreamingThis && (
                        <div className="tina-web-msg-actions" role="group" aria-label="Response actions">
                          <button
                            type="button"
                            className="tina-web-msg-action-btn"
                            aria-label={actionFeedback[msg.id] === "Copied" ? "Copied" : "Copy response"}
                            title="Copy response"
                            onClick={() => void copyMessage(msg.id, msg.text)}
                          >
                            {actionFeedback[msg.id] === "Copied"
                              ? <Check size={13} strokeWidth={1.6} aria-hidden="true" className="tina-web-ask-copy-confirmed" />
                              : <Copy size={13} strokeWidth={1.6} aria-hidden="true" />}
                            <span>{actionFeedback[msg.id] === "Copied" ? "Copied" : "Copy"}</span>
                          </button>
                          <button
                            type="button"
                            className="tina-web-msg-action-btn"
                            aria-label="Retry response"
                            title="Regenerate response"
                            disabled={busy}
                            onClick={() => retryFromMessage(msgIndex)}
                          >
                            <WebIcon name="refresh" size={13} />
                            <span>Retry</span>
                          </button>
                          <button
                            type="button"
                            className="tina-web-msg-action-btn"
                            aria-label="Save response to Knowledge"
                            title="Save response to Knowledge (/save)"
                            disabled={Boolean(savingMsgIds[msg.id])}
                            onClick={() => void saveMessageToKnowledge(msg.text, msg.id)}
                          >
                            {!savingMsgIds[msg.id] && actionFeedback[msg.id] === "Saved" ? (
                              <BookCheck size={13} strokeWidth={1.6} aria-hidden="true" />
                            ) : (
                              <BookPlus size={13} strokeWidth={1.6} aria-hidden="true" />
                            )}
                            <span>
                              {savingMsgIds[msg.id]
                                ? "Saving…"
                                : actionFeedback[msg.id] === "Saved"
                                  ? "Saved"
                                  : "Save"}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="tina-web-msg-action-btn"
                            aria-label="Share response"
                            title="Share response"
                            onClick={() => void shareMessage(msg.id, msg.text)}
                          >
                            <WebIcon name="share" size={13} />
                            <span>Share</span>
                          </button>
                          {actionFeedback[msg.id] && actionFeedback[msg.id] !== "Copied" && actionFeedback[msg.id] !== "Saved" && (
                            <span role="status" className="tina-web-msg-feedback">
                              {actionFeedback[msg.id]}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
            <div ref={endRef} />
          </div>
        </div>

        {showScrollDown && messages.length > 0 && (
          <button
            type="button"
            className="tina-web-ask-scroll-down"
            aria-label="Scroll to latest message"
            title="Scroll to latest message"
            onClick={scrollToBottom}
          >
            <WebIcon name="chevronDown" size={16} />
          </button>
        )}

        <div className="tina-web-ask-footer" inert={historyOverlay}>
          <LucianPromptBox
            busy={busy}
            className={`tina-web-ask-form ${dragOver ? "is-drag-over" : ""}`}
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
            />
            <LucianSlashPopover
              open={pickers.slashOpen}
              listboxId={pickers.slashListboxId}
              items={pickers.filteredSlashCommands}
              activeIndex={pickers.slashActiveIdx}
              onHoverIndex={pickers.setSlashActiveIdx}
              onPick={pickers.pickSlashCommand}
            />
            <LucianMentionChips mentions={mentionedTargets} onRemove={pickers.removeMentionChip} />
            {attachments.length > 0 && (
              <div className="ux u451-att-strip" aria-label="Pending attachments">
                {attachments.map((att) => (
                  <span key={att.id} className="u451-att" title={att.file.name}>
                    {att.isImage && att.previewUrl ? (
                      <img src={att.previewUrl} alt="" />
                    ) : (
                      <WebIcon name="fileText" size={13} />
                    )}
                    <span className="u451-att-name">{att.file.name}</span>
                    <button
                      type="button"
                      className="u451-m-rm"
                      aria-label={`Remove attachment ${att.file.name}`}
                      onClick={() => removeAttachment(att.id)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
            <textarea
              className="u452-ta"
              ref={composerRef}
              rows={1}
              value={draft}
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
              onKeyDown={pickers.handleKeyDown}
              placeholder={
                homePanel
                  ? selectedMeeting ? "Ask about this meeting…" : "Ask about your meetings…"
                  : selectedMeeting
                  ? "Ask about this meeting, type @ for context or / for commands…"
                  : "Ask Tina anything — type @ for context, / for commands, or drop/paste files…"
              }
              aria-label="Message Ask Tina"
            />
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
                  <Paperclip size={15} strokeWidth={1.6} aria-hidden="true" />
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
                    type="button"
                    className={`tina-web-ask-scope-trigger ${selectedMeeting ? "active" : ""}`}
                    aria-label="Ground on meeting"
                    aria-haspopup="listbox"
                    aria-expanded={scopeMenuOpen}
                    onClick={() => setScopeMenuOpen((v) => !v)}
                  >
                    <WebIcon name={selectedMeeting ? "video" : "layers"} size={13} />
                    <span className="tina-web-ask-scope-label">
                      {selectedMeeting
                        ? `Meeting: ${selectedMeeting.title_custom || selectedMeeting.title}`
                        : "All workspace & meetings"}
                    </span>
                    <WebIcon name="chevronDown" size={12} />
                  </button>

                  {scopeMenuOpen && (
                    <div className="tina-web-ask-scope-menu" role="listbox" aria-label="Context scope">
                      <button
                        type="button"
                        role="option"
                        aria-selected={!selectedMeetingId}
                        className={`tina-web-ask-scope-option ${!selectedMeetingId ? "selected" : ""}`}
                        onClick={() => {
                          setSelectedMeetingId("");
                          setScopeMenuOpen(false);
                        }}
                      >
                        <WebIcon name="layers" size={13} />
                        <span className="tina-web-ask-scope-option-text">All workspace &amp; meetings</span>
                        {!selectedMeetingId && <WebIcon name="check" size={13} />}
                      </button>

                      {meetings.length > 0 && (
                        <>
                          <div className="tina-web-ask-scope-section">Recent meetings</div>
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
              </div>

              <div className="tina-web-ask-bar-right">
                {phase && (
                  <span className="tina-web-ask-live-pill">
                    <span className="tina-web-agent-phase-dot" aria-hidden="true" />
                    <span>
                      {phase === "connecting"
                        ? "Starting…"
                        : phase === "reconnecting"
                          ? "Reconnecting…"
                          : "Working…"}
                    </span>
                  </span>
                )}
                <LucianVoiceInputButton
                  recording={dictating}
                  disabled={historyLoading}
                  onToggle={() => void toggleMic()}
                  onCancel={cancelMic}
                />
                <LucianPromptAction
                  busy={busy}
                  uploading={uploading}
                  disabled={(!draft.trim() && attachments.length === 0) || uploading || historyLoading}
                  onStop={() => {
                    inflightRef.current = null;
                    writeInflightAskTurn(null);
                    abortRef.current?.abort();
                  }}
                />
              </div>
            </div>
          </LucianPromptBox>
        </div>
      </section>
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
