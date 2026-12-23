"use client";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { BookOpen, ChevronRight, CircleDot, Globe, Lightbulb, MessageSquare, Pencil, Plus } from "lucide-react";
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
const itemStatuses: Record<string, string[]> = {
  question: ["open", "answered", "deferred", "withdrawn"],
  task: ["proposed", "accepted", "in_progress", "blocked", "completed", "cancelled", "uncertain"],
  conclusion: ["proposed", "tentative", "agreed", "contested", "unresolved", "deferred", "superseded"],
};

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

function EvidencePreview({ item }: { item: LiveMeetingItem }) {
  if (!item.evidence?.length) return null;
  return (
    <details className={styles.evidenceDetails}>
      <summary className={styles.evidenceSummary}>
        {item.evidence.length} evidence {item.evidence.length === 1 ? "source" : "sources"}
      </summary>
      {item.evidence.map((evidence, index) => (
        <div key={`${evidence.document_id || evidence.segment_id || "source"}-${index}`} className={styles.evidenceItem}>
          <div className={styles.evidenceHead}>
            {evidence.document_id ? (
              <a
                href={`/api/workspace/file?path=${encodeURIComponent(evidence.path || "")}&slug=${encodeURIComponent(evidence.workspace_id || "")}`}
                target="_blank"
                rel="noreferrer"
                className={styles.evidenceLink}
              >
                {evidence.path || "Open source document"}
              </a>
            ) : (
              <span>
                {evidence.speaker_name || "Transcript source"}
                {typeof evidence.start_ms === "number"
                  ? ` · ${evidence.start_ms > 1e12 ? new Date(evidence.start_ms).toLocaleTimeString() : `${Math.floor(evidence.start_ms / 1000)}s`}`
                  : ""}
              </span>
            )}
          </div>
          <blockquote className={styles.evidenceQuote}>{evidence.quote}</blockquote>
        </div>
      ))}
    </details>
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
            <span className={styles.stateItemType}>{item.type.replaceAll("_", " ")}</span>
            <strong className={styles.stateItemStatus}>{item.status.replaceAll("_", " ")}</strong>
            {item.stale && <span className={styles.stateItemStale}>stale source</span>}
            {!item.provisional && !item.stale && <span className={styles.stateItemGrounded}>grounded</span>}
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
          {item.details &&
            Object.entries(item.details)
              .filter(([key]) => key !== "agenda_ids" && key !== "topic_id" && key !== "suggestion_kind")
              .map(([key, value]) => (
                <div key={key} className={styles.stateItemDetail}>
                  {key.replaceAll("_", " ")}: {Array.isArray(value) ? value.join(", ") : value}
                </div>
              ))}
          <EvidencePreview item={item} />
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
          {statuses && (
            <select
              aria-label={`${item.type} status`}
              value={item.status}
              disabled={busy || readonly || item.stale}
              onChange={(event) =>
                void onAction("edit", { id: item.id, expected_revision: item.revision, patch: { status: event.target.value } })
              }
              className={`${styles.selectInput} ${styles.selectCompact}`}
            >
              {statuses.map((status) => (
                <option key={status} value={status}>
                  {status.replaceAll("_", " ")}
                </option>
              ))}
            </select>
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
  const [goalEditing, setGoalEditing] = useState(false);
  const [goal, setGoal] = useState(pendingDraft.goal ?? state.goal?.text ?? "");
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

  const pendingAgendaEdits = new Map(pendingDraft.agendaEdits.map((item) => [item.id, item.text]));
  const items = (state.items || []).map((item) =>
    pendingAgendaEdits.has(item.id) ? { ...item, text: pendingAgendaEdits.get(item.id)! } : item,
  );
  const itemById = new Map(items.map((item) => [item.id, item]));
  const agendas = items.filter((item) => item.type === "agenda");
  const activeAgenda = agendas.find((item) => item.status === "in_progress");
  const openQuestion = items.find((item) => item.type === "question" && item.status === "open" && !item.stale);
  const reviewCount = items.filter((item) => needsReview(item, state)).length;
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
    if (!goalEditing) setGoal(pendingDraft.goal ?? state.goal?.text ?? "");
  }, [pendingDraft.goal, state.goal?.text, goalEditing]);

  useEffect(() => {
    if (state.readonly) {
      setGoalEditing(false);
      setAddingAgenda(false);
    }
  }, [state.readonly]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, []);

  const cancelGoal = () => {
    setGoal(pendingDraft.goal ?? state.goal?.text ?? "");
    setGoalEditing(false);
  };

  const saveGoal = async (event?: FormEvent) => {
    event?.preventDefault();
    if (state.readonly) {
      cancelGoal();
      return;
    }
    const clean = goal.trim();
    const baseline = (pendingDraft.goal ?? state.goal?.text ?? "").trim();
    if (clean === baseline && pendingDraft.goal === null) {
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

  const pendingCount = (pendingDraft.goal !== null ? 1 : 0) + pendingDraft.agendaItems.length + pendingDraft.agendaEdits.length;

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
          <span className={styles.syncStamp}>{relativeSyncTime(syncedAt, now)}</span>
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
        {pendingCount > 0 && (
          <div role="status" className={styles.draftBanner}>
            <span>
              {pendingCount} planned {pendingCount === 1 ? "edit is" : "edits are"} still saved in this browser.
              {pendingDraft.goal !== null && <> Goal: {pendingDraft.goal || "(cleared)"}.</>}
              {pendingDraft.agendaItems.map((item) => (
                <span key={item.id}> Agenda draft: {item.text}.</span>
              ))}
              {pendingDraft.agendaEdits.map((item) => (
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
            <LiveMeetingState meetingId={meetingId} meetingTitle={meetingTitle} advanced />
          </div>
        </div>

        <div className={styles.filterRow}>
          <input
            type="search"
            aria-label="Search agenda and notes"
            placeholder="Search agenda and notes"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className={styles.textInput}
          />
          <select
            aria-label="Filter meeting items"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            className={styles.selectInput}
          >
            <option value="all">All items</option>
            <option value="review">Needs review{reviewCount ? ` (${reviewCount})` : ""}</option>
            <option value="open">Open items</option>
          </select>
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
                  {agenda.status.replaceAll("_", " ")}
                </span>
                <select
                  aria-label={`Agenda status for ${agenda.text}`}
                  value={agenda.status}
                  disabled={busy || state.readonly}
                  onChange={(event) =>
                    void onAction("edit", { id: agenda.id, expected_revision: agenda.revision, patch: { status: event.target.value } })
                  }
                  className={`${styles.selectInput} ${styles.selectCompact}`}
                >
                  {agendaStatuses.map((status) => (
                    <option key={status} value={status}>
                      {status.replaceAll("_", " ")}
                    </option>
                  ))}
                </select>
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
                registerWebLookupTrigger={registerWebLookupTrigger}
              />
            ))}
          </section>
        )}
      </div>
    </section>
  );
}
