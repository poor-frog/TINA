"use client";
/** Shared Action Items, Key Decisions, Open Questions & Review Cards block used across
 *  both the Notes and Action Items tabs of `MeetingDetailView`. Keeping a single mounted
 *  instance across Notes <-> Action Items preserves in-progress drafts in `MeetingReviewCards`. */
import { useId, useRef, useState, type FormEvent } from "react";
import { WebIcon } from "./Icons";
import { MeetingFactReviewsCard, MeetingVoiceDraftsCard } from "./MeetingReviewCards";
import styles from "./meetingDetail.module.css";

export interface MeetingActionItemRow {
  id: string;
  aliasIds?: string[];
  text: string;
  done: boolean;
  assignee?: string;
  due?: string;
  time?: string;
  source: "live-state" | "workspace" | "memory" | "recap" | "meeting" | "local";
  revision?: number;
  segmentId?: string;
  taskPath?: string;
}

export interface MeetingDecisionRow {
  id: string;
  text: string;
  speaker?: string;
  segmentId?: string;
  time?: string;
}

export interface MeetingQuestionRow {
  id: string;
  text: string;
  status: "open" | "answered";
  answerSummary?: string;
  segmentId?: string;
  time?: string;
}

export function MeetingActionItemsSection({
  mode,
  resolvedId,
  meetingsOnly,
  isLive,
  actionItems,
  visibleTasks,
  openTaskCount,
  taskFilter,
  onTaskFilterChange,
  newTaskDraft,
  onNewTaskDraftChange,
  newTaskAssignee = "",
  onNewTaskAssigneeChange,
  newTaskDue = "",
  onNewTaskDueChange,
  assigneeSuggestions = [],
  addingTask = false,
  busyTaskIds,
  readOnly = false,
  onToggleActionItem,
  onAddActionItem,
  onUpdateActionItem,
  onRenameActionItem,
  onDeleteActionItem,
  decisions,
  questions,
  openQuestionCount,
  onJumpToSegment,
  onAskQuestion,
  onCreateTaskFromQuestion,
  onFactReviewed,
}: {
  mode: "notes" | "tasks";
  resolvedId: string;
  meetingsOnly: boolean;
  isLive: boolean;
  actionItems: MeetingActionItemRow[];
  visibleTasks: MeetingActionItemRow[];
  openTaskCount: number;
  taskFilter: "all" | "pending" | "done";
  onTaskFilterChange: (next: "all" | "pending" | "done") => void;
  newTaskDraft: string;
  onNewTaskDraftChange: (value: string) => void;
  newTaskAssignee?: string;
  onNewTaskAssigneeChange?: (value: string) => void;
  newTaskDue?: string;
  onNewTaskDueChange?: (value: string) => void;
  assigneeSuggestions?: string[];
  addingTask?: boolean;
  busyTaskIds?: ReadonlySet<string>;
  readOnly?: boolean;
  onToggleActionItem: (item: MeetingActionItemRow) => void;
  onAddActionItem: (event: FormEvent) => void;
  onUpdateActionItem?: (
    item: MeetingActionItemRow,
    patch: { text: string; assignee?: string; due?: string },
  ) => Promise<boolean>;
  onRenameActionItem?: (item: MeetingActionItemRow, nextText: string) => Promise<boolean>;
  onDeleteActionItem?: (item: MeetingActionItemRow) => Promise<boolean>;
  decisions: MeetingDecisionRow[];
  questions: MeetingQuestionRow[];
  openQuestionCount: number;
  onJumpToSegment: (segmentId: string) => void;
  onAskQuestion?: (question: MeetingQuestionRow) => void;
  onCreateTaskFromQuestion?: (question: MeetingQuestionRow) => Promise<void> | void;
  onFactReviewed: () => void;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [editAssigneeDraft, setEditAssigneeDraft] = useState("");
  const [editDueDraft, setEditDueDraft] = useState("");
  const editingIdRef = useRef<string | null>(editingId);
  editingIdRef.current = editingId;
  const assigneeListId = useId();
  const showReviewCards = !meetingsOnly && /^[1-9]\d*$/.test(resolvedId);
  const displayedTasks = mode === "tasks" ? visibleTasks : actionItems;

  const isRowBusy = (item: MeetingActionItemRow) =>
    Boolean(
      (item.taskPath && busyTaskIds?.has(item.taskPath)) ||
        busyTaskIds?.has(`promote:${item.id}`),
    );

  const startEdit = (item: MeetingActionItemRow) => {
    setEditingId(item.id);
    setEditDraft(item.text);
    setEditAssigneeDraft(item.assignee ?? "");
    setEditDueDraft(item.due ?? "");
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditDraft("");
    setEditAssigneeDraft("");
    setEditDueDraft("");
  };

  const commitEdit = async (e: FormEvent, item: MeetingActionItemRow) => {
    e.preventDefault();
    const clean = editDraft.trim();
    const cleanAssignee = editAssigneeDraft.trim().replace(/^@+/, "").trim();
    const cleanDue = editDueDraft.trim();
    if (!clean || (!onUpdateActionItem && !onRenameActionItem)) return;
    if (
      clean === item.text.trim() &&
      cleanAssignee === (item.assignee ?? "").trim() &&
      cleanDue === (item.due ?? "").trim()
    ) {
      if (editingIdRef.current === item.id) cancelEdit();
      return;
    }
    const ok = onUpdateActionItem
      ? await onUpdateActionItem(item, { text: clean, assignee: cleanAssignee, due: cleanDue })
      : await onRenameActionItem!(item, clean);
    if (ok && editingIdRef.current === item.id) cancelEdit();
  };

  const emptyFilterMessage =
    actionItems.length === 0
      ? "No action items in this view yet. Add one below or ask Tina to extract action items."
      : taskFilter === "pending"
        ? "All action items are completed."
        : taskFilter === "done"
          ? "No completed action items yet."
          : "No action items in this view yet.";

  return (
    <>
      {showReviewCards && (
        <MeetingVoiceDraftsCard
          key={`voice-drafts-${resolvedId}`}
          meetingId={resolvedId}
          isLive={isLive}
        />
      )}

      {/* Action Items Section */}
      <section className={styles.docSection} aria-label="Action items">
        <div className={styles.docSectionHead}>
          {mode === "tasks" ? (
            <>
              <h2>All Action Items ({actionItems.length})</h2>
              <div className={styles.docTabList} role="group" aria-label="Filter action items">
                {(["all", "pending", "done"] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    className={styles.docTabBtn}
                    aria-pressed={taskFilter === f}
                    data-active={taskFilter === f ? "true" : undefined}
                    onClick={() => onTaskFilterChange(f)}
                  >
                    {f === "all" ? "All" : f === "pending" ? "Pending" : "Done"}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <>
              <h2>Action Items</h2>
              <span className={styles.countTag}>{openTaskCount} pending</span>
            </>
          )}
        </div>

        {displayedTasks.length === 0 ? (
          mode === "tasks" ? (
            <p style={{ margin: 0, fontSize: 13.5, color: "var(--tw-text-3)" }}>
              {emptyFilterMessage}
            </p>
          ) : null
        ) : (
          <div className={styles.taskList}>
            {displayedTasks.map((item) => {
              const busy = isRowBusy(item);
              const canEdit = Boolean(
                !readOnly &&
                  ((item.taskPath && (onUpdateActionItem || onRenameActionItem)) ||
                    (item.source === "local" && onUpdateActionItem)),
              );
              const canDelete = Boolean(
                !readOnly &&
                  (item.source === "workspace" || item.source === "local") &&
                  onDeleteActionItem,
              );
              const isEditing = !readOnly && editingId === item.id;
              return (
                <div
                  key={item.id}
                  className={`${styles.taskRow} ${item.done ? styles.taskRowDone : ""}`}
                >
                  <button
                    type="button"
                    className={`${styles.taskCheck} ${item.done ? styles.taskCheckChecked : ""}`}
                    aria-label={item.done ? `Mark pending: ${item.text}` : `Mark done: ${item.text}`}
                    disabled={busy || readOnly || isEditing}
                    onClick={() => onToggleActionItem(item)}
                  >
                    {item.done && <WebIcon name="check" size={12} />}
                  </button>
                  <div className={styles.taskBody}>
                    {isEditing ? (
                      <form
                        className={styles.taskInlineEditForm}
                        onSubmit={(e) => void commitEdit(e, item)}
                      >
                        <input
                          type="text"
                          className={styles.taskInlineInput}
                          aria-label="Edit action item"
                          value={editDraft}
                          disabled={busy}
                          autoFocus
                          onChange={(e) => setEditDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.preventDefault();
                              cancelEdit();
                            }
                          }}
                        />
                        {onUpdateActionItem && (
                          <div className={styles.taskInlineMetaRow}>
                            <input
                              type="text"
                              className={styles.taskMetaInput}
                              aria-label="Edit assignee"
                              list={assigneeSuggestions.length > 0 ? assigneeListId : undefined}
                              placeholder="@Assignee"
                              value={editAssigneeDraft}
                              disabled={busy}
                              onChange={(e) => setEditAssigneeDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                  e.preventDefault();
                                  cancelEdit();
                                }
                              }}
                            />
                            <input
                              type="text"
                              className={styles.taskMetaInput}
                              aria-label="Edit due date"
                              placeholder="Due (e.g. Friday)"
                              value={editDueDraft}
                              disabled={busy}
                              onChange={(e) => setEditDueDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                  e.preventDefault();
                                  cancelEdit();
                                }
                              }}
                            />
                          </div>
                        )}
                        <button
                          type="submit"
                          className={styles.summaryActBtn}
                          disabled={busy || !editDraft.trim()}
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          className={styles.summaryActBtn}
                          disabled={busy}
                          onClick={cancelEdit}
                        >
                          Cancel
                        </button>
                      </form>
                    ) : (
                      <span
                        className={readOnly ? styles.taskTextStatic : styles.taskText}
                        onClick={
                          readOnly
                            ? undefined
                            : (e) => {
                                if (busy || e.detail > 1) return;
                                if (typeof window !== "undefined" && window.getSelection?.()?.toString().trim()) {
                                  return;
                                }
                                onToggleActionItem(item);
                              }
                        }
                      >
                        {item.text}
                      </span>
                    )}
                  </div>
                  {(item.segmentId || item.due || item.assignee || item.source === "local" || canEdit || canDelete) && !isEditing && (
                    <div className={styles.taskTags}>
                      {item.segmentId && (
                        <button
                          type="button"
                          className={styles.outlineTime}
                          aria-label={`Jump to action item at ${item.time || "transcript"}`}
                          onClick={() => onJumpToSegment(item.segmentId!)}
                        >
                          <WebIcon name="play" size={10} />
                          <span>{item.time || "Jump"}</span>
                        </button>
                      )}
                      {item.source === "local" && (
                        <span className={styles.taskDue} title="Saved only in this browser">
                          Local only
                        </span>
                      )}
                      {item.due && <span className={styles.taskDue}>{item.due}</span>}
                      {item.assignee && <span className={styles.taskAssignee}>@{item.assignee}</span>}
                      {canEdit && (
                        <button
                          type="button"
                          className={styles.taskInlineBtn}
                          aria-label={`Edit action item: ${item.text}`}
                          title="Edit task"
                          disabled={busy}
                          onClick={() => startEdit(item)}
                        >
                          <WebIcon name="edit" size={13} />
                        </button>
                      )}
                      {canDelete && (
                        <button
                          type="button"
                          className={styles.taskInlineBtn}
                          aria-label={`Delete action item: ${item.text}`}
                          title="Delete task"
                          disabled={busy}
                          onClick={() => void onDeleteActionItem?.(item)}
                        >
                          <WebIcon name="trash" size={13} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {assigneeSuggestions.length > 0 && (
          <datalist id={assigneeListId}>
            {assigneeSuggestions.map((person) => (
              <option key={person} value={person} />
            ))}
          </datalist>
        )}

        {!readOnly && (
          <form className={styles.addTaskForm} onSubmit={onAddActionItem}>
            <div className={styles.addTaskMainRow}>
              <input
                type="text"
                className={styles.addTaskInput}
                aria-label="Add new action item"
                placeholder="Add new action item…"
                value={newTaskDraft}
                disabled={addingTask}
                onChange={(e) => onNewTaskDraftChange(e.target.value)}
              />
              <button
                type="submit"
                className={styles.primaryBtn}
                disabled={addingTask || !newTaskDraft.trim()}
              >
                {addingTask ? "Adding…" : "Add"}
              </button>
            </div>
            {(onNewTaskAssigneeChange || onNewTaskDueChange) && (
              <div className={styles.addTaskMetaRow}>
                {onNewTaskAssigneeChange && (
                  <input
                    type="text"
                    className={styles.taskMetaInput}
                    aria-label="Action item assignee"
                    list={assigneeSuggestions.length > 0 ? assigneeListId : undefined}
                    placeholder="@Assignee (optional)"
                    value={newTaskAssignee}
                    disabled={addingTask}
                    onChange={(e) => onNewTaskAssigneeChange(e.target.value)}
                  />
                )}
                {onNewTaskDueChange && (
                  <input
                    type="text"
                    className={styles.taskMetaInput}
                    aria-label="Action item due date"
                    placeholder="Due date (optional)"
                    value={newTaskDue}
                    disabled={addingTask}
                    onChange={(e) => onNewTaskDueChange(e.target.value)}
                  />
                )}
              </div>
            )}
          </form>
        )}
      </section>

      {/* Key Decisions (auto-hidden when empty) */}
      {decisions.length > 0 && (
        <section className={styles.docSection} aria-label="Key decisions" data-section="key-decisions">
          <div className={styles.docSectionHead}>
            <h2>{mode === "tasks" ? `Key Decisions (${decisions.length})` : "Key Decisions"}</h2>
            {mode === "notes" && <span className={styles.countTag}>{decisions.length}</span>}
          </div>
          <div className={styles.taskList}>
            {decisions.map((d) => (
              <div key={d.id} className={styles.taskRow}>
                {d.segmentId ? (
                  <button
                    type="button"
                    className={styles.outlineTime}
                    aria-label={`Jump to decision at ${d.time || "transcript"}`}
                    onClick={() => onJumpToSegment(d.segmentId!)}
                  >
                    <WebIcon name="play" size={10} />
                    <span>{d.time || "Jump"}</span>
                  </button>
                ) : (
                  <span className={styles.dot} style={{ marginTop: 6 }} aria-hidden="true" />
                )}
                <div className={styles.taskBody}>
                  <span className={styles.taskTextStatic}>{d.text}</span>
                </div>
                {d.speaker && <span className={styles.taskAssignee}>@{d.speaker}</span>}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Open Questions & Risks (shown on both Notes and Action Items tabs; auto-hidden when empty) */}
      {questions.length > 0 && (
        <section className={styles.docSection} aria-label="Open questions">
          <div className={styles.docSectionHead}>
            <h2>Open Questions</h2>
            <span className={styles.countTag}>
              {openQuestionCount > 0
                ? `${openQuestionCount} open`
                : `${questions.length} answered`}
            </span>
          </div>
          <div className={styles.taskList}>
            {questions.map((q) => (
              <div key={q.id} className={styles.taskRow}>
                {q.segmentId ? (
                  <button
                    type="button"
                    className={styles.outlineTime}
                    aria-label={`Jump to question at ${q.time || "transcript"}`}
                    onClick={() => onJumpToSegment(q.segmentId!)}
                  >
                    <WebIcon name="play" size={10} />
                    <span>{q.time || "Jump"}</span>
                  </button>
                ) : (
                  <span className={styles.dot} style={{ marginTop: 6 }} aria-hidden="true" />
                )}
                <div className={styles.taskBody}>
                  <span className={styles.taskTextStatic}>{q.text}</span>
                  {q.status === "answered" && q.answerSummary && (
                    <p className={styles.questionAnswer}>{q.answerSummary}</p>
                  )}
                </div>
                <div className={styles.questionActions}>
                  {q.status === "open" && !meetingsOnly && onAskQuestion && (
                    <button
                      type="button"
                      className={styles.questionActBtn}
                      aria-label={`Ask Tina about question: ${q.text}`}
                      onClick={() => onAskQuestion(q)}
                    >
                      Ask Tina
                    </button>
                  )}
                  {q.status === "open" && !readOnly && onCreateTaskFromQuestion && (
                    <button
                      type="button"
                      className={styles.questionActBtn}
                      aria-label={`Turn question into action item: ${q.text}`}
                      disabled={addingTask}
                      onClick={() => void onCreateTaskFromQuestion(q)}
                    >
                      → Task
                    </button>
                  )}
                  <span
                    className={
                      q.status === "open" ? styles.questionBadgeOpen : styles.questionBadgeAnswered
                    }
                  >
                    {q.status === "open" ? "Open" : "Answered"}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Mounted once with stable key across Notes <-> Action Items so edit drafts survive tab switches */}
      {showReviewCards && (
        <MeetingFactReviewsCard
          key={`fact-reviews-${resolvedId}`}
          meetingId={resolvedId}
          defaultExpanded={mode === "tasks"}
          onSeekSegment={onJumpToSegment}
          onFactReviewed={onFactReviewed}
        />
      )}
    </>
  );
}
