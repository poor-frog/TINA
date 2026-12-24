"use client";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronRight,
  CircleDot,
  FileText,
  Globe,
  Lightbulb,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  Search,
} from "lucide-react";
import { Select, type SelectOption } from "../ui-kit/Select";
import { LiveMeetingState } from "./LiveMeetingState";
import {
  LiveLookupTray,
  type LiveLookupEntry,
  type WebLookupPreviewState,
} from "../web/LiveLookupTray";
import dialogStyles from "./meetingToolDialogs.module.css";
import styles from "./liveAssistRunningView.module.css";
import {
  getSuggestionKind,
  type LiveMeetingItem,
  type LiveMeetingStateSnapshot,
  type PlannedLiveAssistDraft,
} from "./liveMeetingStateApi";

const agendaStatuses = ["pending", "in_progress", "completed", "deferred", "uncertain"];
const AGENDA_STATUS_OPTIONS: ReadonlyArray<SelectOption> = agendaStatuses.map((status) => ({
  value: status,
  label: status.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase()),
}));

const itemStatuses: Record<string, string[]> = {
  question: ["open", "answered", "deferred", "withdrawn"],
  task: ["proposed", "accepted", "in_progress", "blocked", "completed", "cancelled", "uncertain"],
  conclusion: ["proposed", "tentative", "agreed", "contested", "unresolved", "deferred", "superseded"],
  decision: ["proposed", "tentative", "agreed", "contested", "unresolved", "deferred", "superseded"],
};

function withCurrentStatusOption(
  options: ReadonlyArray<SelectOption>,
  current: string,
): ReadonlyArray<SelectOption> {
  if (!current || options.some((opt) => opt.value === current)) return options;
  return [{ value: current, label: titleCaseWord(current) }, ...options];
}

const HIDDEN_DETAIL_KEYS = new Set([
  "agenda_ids",
  "agenda_id",
  "topic_id",
  "suggestion_kind",
  "question_id",
  "claim_type",
  "source_status",
  "evidence_status",
  "item_id",
  "request_id",
  "segment_id",
]);

const RAW_ID_VALUE_RE = /^[0-9a-f]{24,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function titleCaseWord(raw: string): string {
  const spaced = raw.replaceAll("_", " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : "";
}

function formatEvidenceTimestamp(startMs?: number): string {
  if (typeof startMs !== "number" || !Number.isFinite(startMs) || startMs < 0) return "";
  if (startMs > 1e12) {
    return new Date(startMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  const totalSec = Math.floor(startMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function shortEvidenceLabel(evidence: NonNullable<LiveMeetingItem["evidence"]>[number]): string {
  if (evidence.document_id) {
    const raw = (evidence.path || "").split("/").filter(Boolean).pop() || "Source doc";
    return raw.length > 26 ? `${raw.slice(0, 23)}…` : raw;
  }
  const time = formatEvidenceTimestamp(evidence.start_ms);
  const speaker = (evidence.speaker_name || "").trim();
  if (speaker && time) return `${speaker} · ${time}`;
  if (speaker) return speaker;
  if (time) return time;
  return "Transcript";
}

function itemTypeTone(type: string): "claim" | "question" | "task" | "conclusion" | "neutral" {
  if (type === "claim") return "claim";
  if (type === "question") return "question";
  if (type === "task") return "task";
  if (type === "conclusion" || type === "decision") return "conclusion";
  return "neutral";
}

function itemStatusTone(status: string): "done" | "warn" | "active" | "neutral" {
  if (status === "agreed" || status === "completed" || status === "answered" || status === "accepted") return "done";
  if (status === "in_progress" || status === "open") return "active";
  if (status === "proposed" || status === "tentative" || status === "uncertain" || status === "blocked" || status === "contested") return "warn";
  return "neutral";
}

function filterDisplayDetails(details: LiveMeetingItem["details"]): Array<[string, string]> {
  if (!details) return [];
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(details)) {
    if (HIDDEN_DETAIL_KEYS.has(key.toLowerCase())) continue;
    if (Array.isArray(value)) {
      const cleanParts = value
        .filter((entry) => entry !== null && entry !== undefined && typeof entry !== "object")
        .map((entry) => String(entry).trim())
        .filter((entry) => entry.length > 0 && !RAW_ID_VALUE_RE.test(entry));
      if (!cleanParts.length) continue;
      out.push([key, cleanParts.join(", ")]);
      continue;
    }
    if (value === null || value === undefined || typeof value === "object") continue;
    const trimmed = String(value).trim();
    if (!trimmed || RAW_ID_VALUE_RE.test(trimmed)) continue;
    out.push([key, trimmed]);
  }
  return out;
}

export function linkedAgendaIds(item: LiveMeetingItem, byId: Map<string, LiveMeetingItem>, seen = new Set<string>()): string[] {
  if (seen.has(item.id)) return [];
  seen.add(item.id);
  if (Array.isArray(item.details?.agenda_ids)) {
    return [...new Set(item.details.agenda_ids)].filter((id) => byId.get(id)?.type === "agenda");
  }
  const raw = item.details?.agenda_ids ?? item.details?.agenda_id;
  const ids = new Set(Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []);
  for (const ref of [item.details?.topic_id, item.details?.question_id]) {
    if (typeof ref !== "string") continue;
    const related = byId.get(ref);
    if (related) linkedAgendaIds(related, byId, seen).forEach((id) => ids.add(id));
  }
  return [...ids].filter((id) => byId.get(id)?.type === "agenda");
}

function topicFor(item: LiveMeetingItem, byId: Map<string, LiveMeetingItem>): string | null {
  if (typeof item.details?.topic_id === "string") return item.details.topic_id;
  const questionId = item.details?.question_id;
  const question = typeof questionId === "string" ? byId.get(questionId) : undefined;
  return typeof question?.details?.topic_id === "string" ? question.details.topic_id : null;
}

function itemMatchesText(item: LiveMeetingItem, query: string): boolean {
  if (!query) return true;
  const details = Object.values(item.details || {}).flatMap((value) => (Array.isArray(value) ? value : [value])).join(" ");
  const evidence = (item.evidence || []).map((source) => [source.quote, source.path, source.speaker_name].join(" ")).join(" ");
  return [item.type, item.text, item.status, details, evidence].join(" ").toLocaleLowerCase().includes(query);
}

function needsReview(item: LiveMeetingItem, state: LiveMeetingStateSnapshot): boolean {
  return item.stale || item.details?.source_status === "stale" || (state.proposals || []).some((proposal) => proposal.item_id === item.id);
}

function isOpenItem(item: LiveMeetingItem): boolean {
  return ["open", "proposed", "in_progress", "blocked", "uncertain", "tentative"].includes(item.status);
}

function relativeSyncTime(timestamp: number | null, now: number): string {
  if (!timestamp) return "Waiting for first sync";
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 5) return "Synced just now";
  if (seconds < 60) return `Synced ${seconds}s ago`;
  return `Synced ${Math.floor(seconds / 60)}m ago`;
}

function evidenceStableKey(evidence: NonNullable<LiveMeetingItem["evidence"]>[number], index: number): string {
  if (evidence.document_id) return `doc:${evidence.document_id}:${evidence.path || ""}:${index}`;
  if (evidence.segment_id) return `seg:${evidence.segment_id}`;
  return `src:${evidence.speaker_name || ""}:${evidence.start_ms ?? ""}:${evidence.quote.slice(0, 32)}:${index}`;
}

function EvidencePreview({
  item,
  onJumpToSource,
}: {
  item: LiveMeetingItem;
  onJumpToSource?: (target: { segmentId?: string; startMs?: number }) => void;
}) {
  const popoverId = useId();
  const [openKey, setOpenKey] = useState<string | null>(null);
  const sources = item.evidence || [];
  if (!sources.length) return null;
  const keyed = sources.map((evidence, index) => ({ evidence, index, key: evidenceStableKey(evidence, index) }));
  const activeEntry = openKey !== null ? keyed.find((entry) => entry.key === openKey) ?? null : null;
  const active = activeEntry?.evidence ?? null;
  const validStartMs =
    active && typeof active.start_ms === "number" && Number.isFinite(active.start_ms) && active.start_ms >= 0
      ? active.start_ms
      : undefined;
  const activeCanJump = Boolean(
    active &&
      !active.document_id &&
      onJumpToSource &&
      (active.segment_id || validStartMs !== undefined),
  );

  return (
    <div className={styles.citedBlock} aria-label="Evidence citations">
      <div className={styles.citedChipRow}>
        {keyed.map(({ evidence, index, key }) => {
          const isOpen = activeEntry?.key === key;
          const isDoc = Boolean(evidence.document_id);
          return (
            <button
              key={key}
              type="button"
              className={styles.citedChip}
              data-active={isOpen ? "true" : undefined}
              aria-expanded={isOpen}
              aria-controls={isOpen ? popoverId : undefined}
              title={evidence.quote}
              onClick={() => setOpenKey((cur) => (cur === key ? null : key))}
            >
              <span className={styles.citedIndex}>{index + 1}</span>
              {isDoc ? (
                <FileText size={11} strokeWidth={1.8} className={styles.citedIcon} aria-hidden="true" />
              ) : (
                <MessageSquare size={11} strokeWidth={1.8} className={styles.citedIcon} aria-hidden="true" />
              )}
              <span className={styles.citedLabel}>{shortEvidenceLabel(evidence)}</span>
            </button>
          );
        })}
      </div>

      {active && activeEntry && (
        <div
          id={popoverId}
          className={styles.citedPopover}
          role="region"
          aria-label={`Citation ${activeEntry.index + 1} for ${item.text.slice(0, 48)}`}
        >
          <div className={styles.citedPopoverHead}>
            {active.document_id ? (
              <a
                href={`/api/workspace/file?path=${encodeURIComponent(active.path || "")}&slug=${encodeURIComponent(active.workspace_id || "")}`}
                target="_blank"
                rel="noreferrer"
                className={styles.evidenceLink}
              >
                {active.path || "Open source document"}
              </a>
            ) : (
              <span className={styles.citedSourceMeta}>
                {active.speaker_name || "Transcript source"}
                {formatEvidenceTimestamp(validStartMs) ? ` · ${formatEvidenceTimestamp(validStartMs)}` : ""}
              </span>
            )}
            {activeCanJump && (
              <button
                type="button"
                className={styles.citedJumpBtn}
                onClick={() =>
                  onJumpToSource?.({
                    segmentId: active.segment_id || undefined,
                    startMs: validStartMs,
                  })
                }
              >
                <Play size={10} strokeWidth={2.2} aria-hidden="true" />
                <span>Jump</span>
              </button>
            )}
          </div>
          <blockquote className={styles.evidenceQuote}>{active.quote}</blockquote>
        </div>
      )}
    </div>
  );
}

function StateItem({
  item,
  busy,
  readonly,
  researchAvailable,
  meetingsOnly,
  onAction,
  onLookupInternal,
  onOpenWebLookup,
  onAskSuggestion,
  onJumpToSource,
  registerWebLookupTrigger,
}: {
  item: LiveMeetingItem;
  busy: boolean;
  readonly: boolean;
  researchAvailable: boolean;
  meetingsOnly: boolean;
  onAction: (action: string, payload: unknown) => Promise<boolean>;
  onLookupInternal?: (item: LiveMeetingItem) => void;
  onOpenWebLookup?: (item: LiveMeetingItem) => void;
  onAskSuggestion?: (item: LiveMeetingItem, kind: "stall" | "angle") => void;
  onJumpToSource?: (target: { segmentId?: string; startMs?: number }) => void;
  registerWebLookupTrigger?: (itemId: string, node: HTMLButtonElement | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.text);
  useEffect(() => {
    if (!editing) setText(item.text);
  }, [item.text, editing]);
  useEffect(() => {
    if (readonly || item.stale) {
      setEditing(false);
      setText(item.text);
    }
  }, [readonly, item.stale, item.text]);
  const statuses = itemStatuses[item.type];
  const statusOptions: ReadonlyArray<SelectOption> | undefined = statuses
    ? withCurrentStatusOption(
        statuses.map((s) => ({ value: s, label: titleCaseWord(s) })),
        item.status,
      )
    : undefined;
  const visibleDetails = filterDisplayDetails(item.details);
  const suggestionKind = getSuggestionKind(item);
  const showInternalLookup =
    !meetingsOnly &&
    !item.stale &&
    Boolean(onLookupInternal) &&
    ((item.type === "question" && item.status === "open") || suggestionKind === "research");
  const showWebLookup =
    !meetingsOnly &&
    !item.stale &&
    researchAvailable &&
    Boolean(onOpenWebLookup) &&
    suggestionKind === "research";
  const showStallAction =
    !meetingsOnly && !item.stale && Boolean(onAskSuggestion) && suggestionKind === "stall";
  const showAngleAction =
    !meetingsOnly && !item.stale && Boolean(onAskSuggestion) && suggestionKind === "angle";
  const hasQuickActions = showInternalLookup || showWebLookup || showStallAction || showAngleAction;

  const cancel = () => {
    setText(item.text);
    setEditing(false);
  };

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (readonly || item.stale) {
      cancel();
      return;
    }
    const clean = text.trim();
    if (!clean || clean === item.text.trim()) {
      cancel();
      return;
    }
    if (await onAction("edit", { id: item.id, expected_revision: item.revision, patch: { text: clean } })) {
      setEditing(false);
    }
  };

  return (
    <article className={styles.stateItem}>
      <div className={styles.stateItemRow}>
        <CircleDot size={14} strokeWidth={1.7} aria-hidden="true" className={styles.stateItemIcon} />
        <div className={styles.stateItemBody}>
          <div className={styles.stateItemBadges}>
            <span className={styles.typeBadge} data-tone={itemTypeTone(item.type)}>
              {titleCaseWord(item.type)}
            </span>
            <span className={styles.statusBadge} data-tone={itemStatusTone(item.status)}>
              {titleCaseWord(item.status)}
            </span>
            {item.stale && (
              <span className={styles.groundBadge} data-tone="stale">
                <AlertTriangle size={10.5} strokeWidth={2} aria-hidden="true" />
                <span>Stale source</span>
              </span>
            )}
            {!item.provisional && !item.stale && (
              <span className={styles.groundBadge} data-tone="grounded">
                <CheckCircle2 size={10.5} strokeWidth={2} aria-hidden="true" />
                <span>Grounded</span>
              </span>
            )}
          </div>
          {editing && !readonly && !item.stale ? (
            <form className={styles.stateItemEditForm} onSubmit={(event) => void save(event)}>
              <input
                autoFocus
                aria-label={`Edit ${item.type} text`}
                value={text}
                maxLength={2000}
                disabled={busy}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    cancel();
                  }
                }}
                className={styles.textInput}
              />
              <button
                type="submit"
                disabled={busy || !text.trim()}
                className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              >
                Save
              </button>
              <button type="button" disabled={busy} onClick={cancel} className={styles.actionBtn}>
                Cancel
              </button>
            </form>
          ) : (
            <p className={styles.stateItemText}>{item.text}</p>
          )}
          {visibleDetails.length > 0 && (
            <div className={styles.stateItemDetailRow}>
              {visibleDetails.map(([key, value]) => (
                <span key={key} className={styles.stateItemDetailChip}>
                  <span className={styles.stateItemDetailKey}>{titleCaseWord(key)}:</span>{" "}
                  <span>{value}</span>
                </span>
              ))}
            </div>
          )}
          <EvidencePreview item={item} onJumpToSource={onJumpToSource} />
          {hasQuickActions && (
            <div className={styles.stateItemQuickActions} role="group" aria-label="Quick read-only actions">
              {showInternalLookup && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onLookupInternal?.(item)}
                  className={styles.quickActionChip}
                >
                  <BookOpen size={11} strokeWidth={1.8} aria-hidden="true" />
                  <span>Check Wiki &amp; Tasks</span>
                </button>
              )}
              {showWebLookup && (
                <button
                  ref={(node) => registerWebLookupTrigger?.(item.id, node)}
                  type="button"
                  disabled={busy}
                  onClick={() => onOpenWebLookup?.(item)}
                  className={styles.quickActionChip}
                >
                  <Globe size={11} strokeWidth={1.8} aria-hidden="true" />
                  <span>Web Lookup</span>
                </button>
              )}
              {showStallAction && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onAskSuggestion?.(item, "stall")}
                  className={styles.quickActionChip}
                >
                  <Lightbulb size={11} strokeWidth={1.8} aria-hidden="true" />
                  <span>Break stall</span>
                </button>
              )}
              {showAngleAction && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onAskSuggestion?.(item, "angle")}
                  className={styles.quickActionChip}
                >
                  <MessageSquare size={11} strokeWidth={1.8} aria-hidden="true" />
                  <span>Ask angle</span>
                </button>
              )}
            </div>
          )}
        </div>
        <div className={styles.stateItemControls}>
          {statusOptions && (
            <Select
              ariaLabel={`${item.type} status`}
              size="sm"
              fieldClassName={styles.statusSelectField}
              className={styles.statusSelectTrigger}
              value={item.status}
              disabled={busy || readonly || item.stale}
              onValueChange={(nextStatus) =>
                void onAction("edit", { id: item.id, expected_revision: item.revision, patch: { status: nextStatus } })
              }
              options={statusOptions}
            />
          )}
          {!editing && !readonly && !item.stale && (
            <button
              type="button"
              aria-label={`Edit ${item.type}`}
              title="Edit"
              disabled={busy}
              onClick={() => setEditing(true)}
              className={styles.iconBtn}
            >
              <Pencil size={13} strokeWidth={1.7} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

export function LiveAssistRunningView({
  meetingId,
  meetingTitle,
  state,
  busy,
  error,
  syncedAt,
  pendingDraft,
  onAction,
  onRetryDraft,
  embedded = false,
  meetingsOnly = false,
  lookupEntries = [],
  webLookupPreview = null,
  onLookupInternal,
  onOpenWebLookup,
  onConfirmWebLookup,
  onCancelWebLookup,
  onAskSuggestion,
  onJumpToSource,
  onCopyLookup,
  onSendLookupToChat,
  onDismissLookup,
  onClearLookups,
}: {
  meetingId: string;
  meetingTitle: string;
  state: LiveMeetingStateSnapshot;
  busy: boolean;
  error: string;
  syncedAt: number | null;
  pendingDraft: PlannedLiveAssistDraft;
  onAction: (action: string, payload: unknown) => Promise<boolean>;
  onRetryDraft: () => void;
  embedded?: boolean;
  meetingsOnly?: boolean;
  lookupEntries?: LiveLookupEntry[];
  webLookupPreview?: WebLookupPreviewState | null;
  onLookupInternal?: (item: LiveMeetingItem) => void;
  onOpenWebLookup?: (item: LiveMeetingItem) => void;
  onConfirmWebLookup?: (query: string) => void;
  onCancelWebLookup?: () => void;
  onAskSuggestion?: (item: LiveMeetingItem, kind: "stall" | "angle") => void;
  onJumpToSource?: (target: { segmentId?: string; startMs?: number }) => void;
  onCopyLookup?: (entry: LiveLookupEntry) => void;
  onSendLookupToChat?: (entry: LiveLookupEntry) => void;
  onDismissLookup?: (entryId: string) => void;
  onClearLookups?: () => void;
}) {
  const idPrefix = useId();
  const effectiveDraft: PlannedLiveAssistDraft = state.readonly
    ? { goal: null, agendaItems: [], agendaEdits: [] }
    : pendingDraft;
  const [goalEditing, setGoalEditing] = useState(false);
  const [goal, setGoal] = useState(effectiveDraft.goal ?? state.goal?.text ?? "");
  const [addingAgenda, setAddingAgenda] = useState(false);
  const [agendaText, setAgendaText] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [now, setNow] = useState(Date.now());
  const [openAgendas, setOpenAgendas] = useState<Record<string, boolean>>({});
  const autoExpandedActiveRef = useRef<string | null>(null);
  const webLookupTriggersRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevWebPreviewItemIdRef = useRef<string | null>(null);

  const registerWebLookupTrigger = (itemId: string, node: HTMLButtonElement | null) => {
    if (node) webLookupTriggersRef.current.set(itemId, node);
    else webLookupTriggersRef.current.delete(itemId);
  };

  useEffect(() => {
    const prevId = prevWebPreviewItemIdRef.current;
    const nextId = webLookupPreview?.itemId ?? null;
    prevWebPreviewItemIdRef.current = nextId;
    if (prevId && !nextId) {
      webLookupTriggersRef.current.get(prevId)?.focus();
    }
  }, [webLookupPreview?.itemId]);

  const pendingAgendaEdits = new Map(effectiveDraft.agendaEdits.map((item) => [item.id, item.text]));
  const items = (state.items || []).map((item) =>
    pendingAgendaEdits.has(item.id) ? { ...item, text: pendingAgendaEdits.get(item.id)! } : item,
  );
  const itemById = new Map(items.map((item) => [item.id, item]));
  const agendas = items.filter((item) => item.type === "agenda");
  const activeAgenda = agendas.find((item) => item.status === "in_progress");
  const openQuestion = items.find((item) => item.type === "question" && item.status === "open" && !item.stale);
  // Count from one consistent base set of displayable non-agenda, non-nested-topic items so
  // reviewCount and openCount can never exceed allCount and always match rendered cards.
  const displayItems = items.filter(
    (item) =>
      item.type !== "agenda" &&
      (item.type !== "topic" || (!linkedAgendaIds(item, itemById).length && Array.isArray(item.details?.agenda_ids))),
  );
  const allCount = displayItems.length;
  const reviewCount = displayItems.filter((item) => needsReview(item, state)).length;
  const openCount = displayItems.filter(isOpenItem).length;
  const filterSegments: ReadonlyArray<{ id: "all" | "review" | "open"; label: string; count: number; warn?: boolean }> = [
    { id: "all", label: "All", count: allCount },
    { id: "review", label: "Needs review", count: reviewCount, warn: reviewCount > 0 },
    { id: "open", label: "Open", count: openCount },
  ];
  const normalizedQuery = query.trim().toLocaleLowerCase();

  // Default-expand newly active agenda once without collapsing it if the user changes its status.
  useEffect(() => {
    const activeId = activeAgenda?.id ?? null;
    if (activeId && autoExpandedActiveRef.current !== activeId) {
      autoExpandedActiveRef.current = activeId;
      setOpenAgendas((prev) => (prev[activeId] === undefined ? { ...prev, [activeId]: true } : prev));
    }
  }, [activeAgenda?.id]);

  const itemMatchesFilter = (item: LiveMeetingItem) =>
    filter === "all" || (filter === "review" && needsReview(item, state)) || (filter === "open" && isOpenItem(item));

  const visibleAgendas = agendas.filter((agenda) => {
    const linked = items.filter((item) => item.type !== "agenda" && linkedAgendaIds(item, itemById).includes(agenda.id));
    const hasReview = [agenda, ...linked].some((item) => needsReview(item, state));
    const hasOpen = linked.some(isOpenItem) || !["completed", "deferred"].includes(agenda.status);
    const matchesFilter = filter === "all" || (filter === "review" && hasReview) || (filter === "open" && hasOpen);
    return (
      matchesFilter &&
      (!normalizedQuery || itemMatchesText(agenda, normalizedQuery) || linked.some((item) => itemMatchesText(item, normalizedQuery)))
    );
  });
  const unlinkedItems = items
    .filter(
      (item) =>
        item.type !== "agenda" &&
        !linkedAgendaIds(item, itemById).length &&
        (item.type !== "topic" || Array.isArray(item.details?.agenda_ids)),
    )
    .filter((item) => itemMatchesFilter(item) && itemMatchesText(item, normalizedQuery));

  useEffect(() => {
    if (!goalEditing) setGoal(effectiveDraft.goal ?? state.goal?.text ?? "");
  }, [effectiveDraft.goal, state.goal?.text, goalEditing]);

  useEffect(() => {
    if (state.readonly) {
      setGoalEditing(false);
      setAddingAgenda(false);
    }
  }, [state.readonly]);

  useEffect(() => {
    if (state.readonly) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, [state.readonly]);

  const cancelGoal = () => {
    setGoal(effectiveDraft.goal ?? state.goal?.text ?? "");
    setGoalEditing(false);
  };

  const saveGoal = async (event?: FormEvent) => {
    event?.preventDefault();
    if (state.readonly) {
      cancelGoal();
      return;
    }
    const clean = goal.trim();
    const baseline = (effectiveDraft.goal ?? state.goal?.text ?? "").trim();
    if (clean === baseline && effectiveDraft.goal === null) {
      setGoalEditing(false);
      return;
    }
    if (await onAction("edit", { id: "goal", expected_revision: state.goal?.revision || 0, patch: { text: clean } })) {
      setGoalEditing(false);
    }
  };

  const addAgenda = async (event: FormEvent) => {
    event.preventDefault();
    if (state.readonly || !agendaText.trim()) return;
    if (await onAction("add", { type: "agenda", text: agendaText.trim(), details: {} })) {
      setAgendaText("");
      setAddingAgenda(false);
    }
  };

  const toggleAgendaOpen = (agendaId: string, currentlyOpen: boolean) => {
    setOpenAgendas((prev) => ({ ...prev, [agendaId]: !currentlyOpen }));
  };

  const pendingCount =
    (effectiveDraft.goal !== null ? 1 : 0) + effectiveDraft.agendaItems.length + effectiveDraft.agendaEdits.length;

  return (
    <section aria-label={`Live Assist for ${meetingTitle}`} className={embedded ? styles.rootEmbedded : styles.root}>
      <div className={styles.inner}>
        <div className={styles.goalRow}>
          <strong className={styles.goalLabel}>Meeting goal</strong>
          {goalEditing && !state.readonly ? (
            <form className={styles.inlineForm} onSubmit={(event) => void saveGoal(event)}>
              <input
                autoFocus
                aria-label="Meeting goal text"
                value={goal}
                maxLength={2000}
                disabled={busy}
                onChange={(event) => setGoal(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    cancelGoal();
                  }
                }}
                className={styles.textInput}
              />
              <button type="submit" disabled={busy} className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}>
                Save
              </button>
              <button type="button" disabled={busy} onClick={cancelGoal} className={styles.actionBtn}>
                Cancel
              </button>
            </form>
          ) : (
            <span className={`${styles.goalText} ${goal ? "" : styles.goalEmpty}`}>{goal || "No goal set"}</span>
          )}
          {!goalEditing && !state.readonly && (
            <button
              type="button"
              aria-label="Edit meeting goal"
              title="Edit goal"
              disabled={busy}
              onClick={() => setGoalEditing(true)}
              className={styles.iconBtn}
            >
              <Pencil size={13} strokeWidth={1.7} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className={styles.statusStrip}>
          <div className={styles.statusCell}>
            <span className={styles.statusAccent}>Current: </span>
            <span>{activeAgenda?.text || "No agenda item in progress"}</span>
          </div>
          <div className={styles.statusCell}>
            <span className={styles.statusWarn}>Quick check: </span>
            <span>{openQuestion?.text || "No open questions"}</span>
          </div>
          <span className={styles.syncStamp}>
            {state.readonly
              ? state.final && state.final !== "complete"
                ? "Finalizing snapshot…"
                : "Final snapshot"
              : relativeSyncTime(syncedAt, now)}
          </span>
        </div>

        <LiveLookupTray
          entries={lookupEntries}
          webPreview={webLookupPreview}
          meetingsOnly={meetingsOnly}
          researchAvailable={state.research_available === true}
          onConfirmWebLookup={onConfirmWebLookup}
          onCancelWebLookup={onCancelWebLookup}
          onJumpToSource={onJumpToSource}
          onCopy={onCopyLookup}
          onSendToChat={onSendLookupToChat}
          onDismiss={onDismissLookup}
          onClearAll={onClearLookups}
        />

        {error && (
          <div role="alert" className={styles.errorBanner}>
            {error}
          </div>
        )}
        {pendingCount > 0 && !state.readonly && (
          <div role="status" className={styles.draftBanner}>
            <span>
              {pendingCount} planned {pendingCount === 1 ? "edit is" : "edits are"} still saved in this browser.
              {effectiveDraft.goal !== null && <> Goal: {effectiveDraft.goal || "(cleared)"}.</>}
              {effectiveDraft.agendaItems.map((item) => (
                <span key={item.id}> Agenda draft: {item.text}.</span>
              ))}
              {effectiveDraft.agendaEdits.map((item) => (
                <span key={item.id}> Updated agenda: {item.text}.</span>
              ))}
            </span>
            <button type="button" disabled={busy} onClick={onRetryDraft} className={styles.actionBtn}>
              Retry sync
            </button>
          </div>
        )}

        <div className={styles.agendaHead}>
          <h2 className={styles.agendaTitle}>Agenda</h2>
          <span className={styles.metaMuted}>
            {agendas.length} {agendas.length === 1 ? "item" : "items"}
          </span>
          <span className={reviewCount ? styles.metaWarn : styles.metaMuted}>
            {reviewCount ? `${reviewCount} needs review` : "Agenda items grouped by topic"}
          </span>
          <div className={styles.headSpacer} />
          <div className={styles.headActions}>
            {!state.readonly && (
              <button
                type="button"
                className={dialogStyles.trigger}
                disabled={busy}
                onClick={() => setAddingAgenda((value) => !value)}
              >
                <Plus size={13} strokeWidth={1.8} aria-hidden="true" />
                <span>Add agenda item</span>
              </button>
            )}
            <LiveMeetingState
              meetingId={meetingId}
              meetingTitle={meetingTitle}
              onSourceJump={onJumpToSource ? (segmentId) => onJumpToSource({ segmentId }) : undefined}
              advanced={!state.readonly}
              label={state.readonly ? "Meeting snapshot" : undefined}
            />
          </div>
        </div>

        <div className={styles.filterRow}>
          <div className={styles.searchWrap}>
            <Search size={14} strokeWidth={1.8} className={styles.searchIcon} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search agenda and notes"
              placeholder="Search agenda and notes"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className={styles.searchInput}
            />
          </div>
          <div className={styles.segmentedControl} role="group" aria-label="Filter meeting items">
            {filterSegments.map((seg) => {
              const active = filter === seg.id;
              return (
                <button
                  key={seg.id}
                  type="button"
                  className={styles.segmentBtn}
                  data-active={active ? "true" : undefined}
                  aria-pressed={active}
                  onClick={() => setFilter(seg.id)}
                >
                  <span>{seg.label}</span>
                  <span className={`${styles.segmentCount} ${seg.warn ? styles.segmentCountWarn : ""}`}>
                    {seg.count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {addingAgenda && !state.readonly && (
          <form onSubmit={(event) => void addAgenda(event)} className={styles.addForm}>
            <input
              autoFocus
              value={agendaText}
              maxLength={3000}
              disabled={busy}
              onChange={(event) => setAgendaText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setAddingAgenda(false);
                  setAgendaText("");
                }
              }}
              placeholder="Add an agenda item"
              aria-label="New agenda item"
              className={styles.textInput}
            />
            <button
              type="submit"
              disabled={busy || !agendaText.trim()}
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
            >
              Add
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setAddingAgenda(false);
                setAgendaText("");
              }}
              className={styles.actionBtn}
            >
              Cancel
            </button>
          </form>
        )}

        {visibleAgendas.length === 0 && unlinkedItems.length === 0 && (
          <p className={styles.emptyState}>
            {agendas.length || normalizedQuery || filter !== "all"
              ? "No meeting items match these filters."
              : "Agenda items will appear here as the meeting progresses."}
          </p>
        )}
        {visibleAgendas.map((agenda, index) => {
          const allLinked = items.filter((item) => item.type !== "agenda" && linkedAgendaIds(item, itemById).includes(agenda.id));
          const agendaSelfMatched = !normalizedQuery || itemMatchesText(agenda, normalizedQuery);
          const filteredLinked = allLinked.filter((item) => {
            const textOk = agendaSelfMatched || itemMatchesText(item, normalizedQuery);
            if (!textOk) return false;
            if (item.type === "topic") return true;
            return itemMatchesFilter(item);
          });
          const topics = filteredLinked.filter((item) => {
            if (item.type !== "topic") return false;
            if (filter === "all" && (!normalizedQuery || itemMatchesText(item, normalizedQuery))) return true;
            return filteredLinked.some((child) => child.type !== "topic" && topicFor(child, itemById) === item.id);
          });
          const directItems = filteredLinked.filter(
            (item) => item.type !== "topic" && !topics.some((topic) => topicFor(item, itemById) === topic.id),
          );
          const hasQueryChildMatch = Boolean(normalizedQuery) && allLinked.some((item) => itemMatchesText(item, normalizedQuery));
          const isOpen = openAgendas[agenda.id] ?? (agenda.id === activeAgenda?.id || hasQueryChildMatch);
          const panelId = `${idPrefix}-agenda-${index}`;

          return (
            <div key={agenda.id} className={styles.agendaGroup}>
              <div className={styles.agendaHeader}>
                <button
                  type="button"
                  className={styles.agendaToggleBtn}
                  aria-expanded={isOpen}
                  aria-controls={panelId}
                  onClick={() => toggleAgendaOpen(agenda.id, isOpen)}
                >
                  <ChevronRight
                    size={14}
                    strokeWidth={1.8}
                    aria-hidden="true"
                    className={`${styles.agendaChevron} ${isOpen ? styles.agendaChevronOpen : ""}`}
                  />
                  <span className={styles.agendaSummaryText}>
                    {index + 1}. {agenda.text}
                  </span>
                </button>
                <span
                  className={`${styles.statusPill} ${agenda.status === "in_progress" ? styles.statusPillActive : ""}`}
                >
                  {titleCaseWord(agenda.status)}
                </span>
                <Select
                  ariaLabel={`Agenda status for ${agenda.text}`}
                  size="sm"
                  fieldClassName={styles.statusSelectField}
                  className={styles.statusSelectTrigger}
                  value={agenda.status}
                  disabled={busy || state.readonly}
                  onValueChange={(nextStatus) =>
                    void onAction("edit", { id: agenda.id, expected_revision: agenda.revision, patch: { status: nextStatus } })
                  }
                  options={withCurrentStatusOption(AGENDA_STATUS_OPTIONS, agenda.status)}
                />
              </div>
              {isOpen && (
                <div id={panelId} className={styles.agendaBody}>
                  {topics.map((topic) => {
                    const topicItems = filteredLinked.filter((item) => item.type !== "topic" && topicFor(item, itemById) === topic.id);
                    return (
                      <div key={topic.id} className={styles.topicGroup}>
                        <div className={styles.topicTitle}>{topic.text}</div>
                        {topicItems.map((item) => (
                          <StateItem
                            key={item.id}
                            item={item}
                            busy={busy}
                            readonly={state.readonly}
                            researchAvailable={state.research_available === true}
                            meetingsOnly={meetingsOnly}
                            onAction={onAction}
                            onLookupInternal={onLookupInternal}
                            onOpenWebLookup={onOpenWebLookup}
                            onAskSuggestion={onAskSuggestion}
                            onJumpToSource={onJumpToSource}
                            registerWebLookupTrigger={registerWebLookupTrigger}
                          />
                        ))}
                      </div>
                    );
                  })}
                  {directItems.map((item) => (
                    <StateItem
                      key={item.id}
                      item={item}
                      busy={busy}
                      readonly={state.readonly}
                      researchAvailable={state.research_available === true}
                      meetingsOnly={meetingsOnly}
                      onAction={onAction}
                      onLookupInternal={onLookupInternal}
                      onOpenWebLookup={onOpenWebLookup}
                      onAskSuggestion={onAskSuggestion}
                      onJumpToSource={onJumpToSource}
                      registerWebLookupTrigger={registerWebLookupTrigger}
                    />
                  ))}
                  {topics.length === 0 && directItems.length === 0 && (
                    <p className={styles.emptyAgendaNote}>
                      {allLinked.length > 0 ? "No discussion items match these filters." : "No discussion items yet."}
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {unlinkedItems.length > 0 && (
          <section className={styles.otherSection}>
            <h3 className={styles.otherTitle}>Other meeting items ({unlinkedItems.length})</h3>
            {unlinkedItems.map((item) => (
              <StateItem
                key={item.id}
                item={item}
                busy={busy}
                readonly={state.readonly}
                researchAvailable={state.research_available === true}
                meetingsOnly={meetingsOnly}
                onAction={onAction}
                onLookupInternal={onLookupInternal}
                onOpenWebLookup={onOpenWebLookup}
                onAskSuggestion={onAskSuggestion}
                onJumpToSource={onJumpToSource}
                registerWebLookupTrigger={registerWebLookupTrigger}
              />
            ))}
          </section>
        )}
      </div>
    </section>
  );
}
