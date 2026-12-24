"use client";
/** TaskDetailDrawer — BoardUI-inspired slide-over task inspector for TINA.
 *  Reuses real workspace document state, ScrollFade top-edge softening, inline
 *  Status/Priority Selectors, Markdown subtasks, and persistent `## Comments` thread. */
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowUp,
  ArrowUpRight,
  Calendar,
  Check,
  ChevronRight,
  CircleCheck,
  Eye,
  Layers,
  Link2,
  Pencil,
  Play,
  Plus,
  Star,
  Trash2,
  User,
  Video,
  X,
} from "lucide-react";
import { InternalLink } from "../ui-kit/docLinks";
import docLinkStyles from "../ui-kit/docLinks.module.css";
import { Markdown } from "../ui-kit/Markdown";
import { ScrollFade, useScrollFade } from "../ui-kit/ScrollFade";
import { Select, type SelectOption } from "../ui-kit/Select";
import { WebAvatar } from "./Avatar";
import {
  extractMarkdownSourceLine,
  extractTaskAssignees,
  formatCommentTime,
  isTaskDone,
  parseMarkdownComments,
  parseMarkdownSubtasks,
  stripMarkdownCommentsSection,
  stripMarkdownSubtaskLines,
  type WorkspaceCatalogEntry,
  type WorkspaceTaskItem,
} from "./tasksViewHelpers";
import styles from "./TaskDetailDrawer.module.css";

const STATUS_SELECT_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: "draft", label: "Draft" },
  { value: "open", label: "Open" },
  { value: "in_progress", label: "In Progress" },
  { value: "done", label: "Done" },
];

const PRIORITY_SELECT_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: "", label: "None" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "urgent", label: "Urgent" },
];

function normalizeStatus(raw: string): string {
  const s = (raw || "").trim().toLowerCase();
  if (isTaskDone(s)) return "done";
  if (s === "in_progress" || s === "in progress") return "in_progress";
  if (s === "draft") return "draft";
  return "open";
}

function normalizePriority(raw: string): string {
  const p = (raw || "").trim().toLowerCase();
  return ["urgent", "high", "medium", "low"].includes(p) ? p : "";
}

export function TaskDetailDrawer({
  task,
  isOpen,
  isEditing,
  editTitle,
  editState,
  editAssignee,
  editDue,
  editPriority,
  editBody,
  savingEdit,
  togglingBusy,
  deletingBusy,
  confirmDelete,
  newSubtaskDraft,
  addingSubtask,
  commentBusy,
  onClose,
  onCopyLink,
  onToggleStar,
  onStartEdit,
  onCancelEdit,
  onChangeEdit,
  onSaveEdit,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onConfirmDraft,
  onChangeStatus,
  onChangePriority,
  workspaces,
  onMoveWorkspace,
  onChangeDue,
  onChangeAssignee,
  onToggleSubtask,
  onChangeNewSubtask,
  onAddSubtask,
  onSubmitComment,
  onUpdateComment,
  onDeleteComment,
  onOpenMeeting,
  onAskTina,
}: {
  task: WorkspaceTaskItem | null;
  isOpen: boolean;
  isEditing: boolean;
  editTitle: string;
  editState: string;
  editAssignee: string;
  editDue: string;
  editPriority: string;
  editBody: string;
  savingEdit: boolean;
  togglingBusy: boolean;
  deletingBusy: boolean;
  confirmDelete: boolean;
  newSubtaskDraft: string;
  addingSubtask: boolean;
  commentBusy: boolean;
  onClose: () => void;
  onCopyLink: (task: WorkspaceTaskItem) => Promise<boolean>;
  onToggleStar: (task: WorkspaceTaskItem) => void;
  onStartEdit: (task: WorkspaceTaskItem) => void;
  onCancelEdit: () => void;
  onChangeEdit: (patch: Partial<{ title: string; state: string; assignee: string; due: string; priority: string; body: string }>) => void;
  onSaveEdit: (e: FormEvent, task: WorkspaceTaskItem) => void;
  onRequestDelete: (taskKey: string) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (task: WorkspaceTaskItem) => void;
  onConfirmDraft: (task: WorkspaceTaskItem) => void;
  onChangeStatus: (task: WorkspaceTaskItem, nextStatus: string) => void;
  onChangePriority: (task: WorkspaceTaskItem, nextPriority: string) => void;
  workspaces?: ReadonlyArray<WorkspaceCatalogEntry>;
  onMoveWorkspace?: (task: WorkspaceTaskItem, nextWorkspaceValue: string) => Promise<boolean>;
  onChangeDue: (task: WorkspaceTaskItem, nextDue: string) => Promise<boolean>;
  onChangeAssignee: (task: WorkspaceTaskItem, nextAssignee: string) => Promise<boolean>;
  onToggleSubtask: (task: WorkspaceTaskItem, subtaskIndex: number, nextDone: boolean) => void;
  onChangeNewSubtask: (value: string) => void;
  onAddSubtask: (e: FormEvent, task: WorkspaceTaskItem) => void;
  onSubmitComment: (task: WorkspaceTaskItem, text: string) => Promise<boolean>;
  onUpdateComment: (task: WorkspaceTaskItem, commentIndex: number, text: string) => Promise<boolean>;
  onDeleteComment: (task: WorkspaceTaskItem, commentIndex: number) => Promise<boolean>;
  onOpenMeeting: (meetingId: string, segmentId?: string) => void;
  onAskTina: (task: WorkspaceTaskItem) => void;
}) {
  const prefersReduced = useReducedMotion();
  const scrollRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [commentDraft, setCommentDraft] = useState("");
  const [editingDue, setEditingDue] = useState(false);
  const [dueDraft, setDueDraft] = useState("");
  const [editingAssignee, setEditingAssignee] = useState(false);
  const [assigneeDraft, setAssigneeDraft] = useState("");
  const [editingCommentIdx, setEditingCommentIdx] = useState<number | null>(null);
  const [editingCommentDraft, setEditingCommentDraft] = useState("");
  const [confirmDeleteCommentIdx, setConfirmDeleteCommentIdx] = useState<number | null>(null);
  const fade = useScrollFade(scrollRef, `${task?.key ?? ""}:${isEditing}`);

  useEffect(() => {
    setCommentDraft("");
    setCopied(false);
    setEditingDue(false);
    setEditingAssignee(false);
    setEditingCommentIdx(null);
    setEditingCommentDraft("");
    setConfirmDeleteCommentIdx(null);
  }, [task?.key]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    closeBtnRef.current?.focus({ preventScroll: true });
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        if (editingCommentIdx !== null) {
          e.preventDefault();
          setEditingCommentIdx(null);
          return;
        }
        if (editingDue) {
          e.preventDefault();
          setEditingDue(false);
          return;
        }
        if (editingAssignee) {
          e.preventDefault();
          setEditingAssignee(false);
          return;
        }
        if (isEditing) {
          e.preventDefault();
          onCancelEdit();
          return;
        }
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editingAssignee, editingCommentIdx, editingDue, isEditing, isOpen, onCancelEdit, onClose]);

  const handleCopy = async () => {
    if (!task) return;
    const ok = await onCopyLink(task);
    if (!ok) return;
    setCopied(true);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
  };

  const handleCommentSubmit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!task || !commentDraft.trim() || commentBusy || !task.workspaceWritable) return;
    const ok = await onSubmitComment(task, commentDraft);
    if (ok) setCommentDraft("");
  };

  const handleCommentKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void handleCommentSubmit();
    }
  };

  const subtasks = task ? parseMarkdownSubtasks(task.body) : [];
  const subDone = subtasks.filter((s) => s.done).length;
  const comments = task ? parseMarkdownComments(task.body) : [];
  const rawNoteMarkdown = task ? stripMarkdownSubtaskLines(stripMarkdownCommentsSection(task.body)) : "";
  const { source: extractedSource, cleanedBody: noteMarkdown } = task
    ? extractMarkdownSourceLine(rawNoteMarkdown)
    : { source: null, cleanedBody: "" };
  const sourceMeetingId = extractedSource?.meetingId ?? task?.meetingId;
  const sourceSegmentId = extractedSource?.segmentId ?? task?.segmentId;
  const sourceLabel = extractedSource?.label ?? (task?.meetingId ? (task.meetingTitle || `#${task.meetingId}`) : "");
  const assignees = task ? extractTaskAssignees(task.assignee) : [];

  return (
    <AnimatePresence>
      {isOpen && task && (
        <div className={styles.overlay} data-testid="task-detail-drawer">
          <motion.div
            className={styles.backdrop}
            aria-hidden="true"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: prefersReduced ? 0 : 0.16 }}
            onClick={onClose}
          />
          <motion.section
            role="dialog"
            aria-modal="true"
            aria-label={`Task details: ${task.title}`}
            className={styles.panel}
            initial={prefersReduced ? { opacity: 1 } : { x: 24, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={prefersReduced ? { opacity: 0 } : { x: 20, opacity: 0 }}
            transition={{ duration: prefersReduced ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] }}
          >
            <header className={styles.header}>
              <nav className={styles.breadcrumb} aria-label="Task path">
                <span className={styles.crumbItem}>{task.workspaceLabel}</span>
                <ChevronRight size={14} strokeWidth={1.75} className={styles.crumbSep} aria-hidden="true" />
                {task.meetingId ? (
                  <>
                    <span className={styles.crumbItem}>#{task.meetingId}</span>
                    <ChevronRight size={14} strokeWidth={1.75} className={styles.crumbSep} aria-hidden="true" />
                  </>
                ) : null}
                <span className={styles.crumbCurrent}>{task.title}</span>
              </nav>

              <div className={styles.headerActions}>
                {task.workspaceWritable && (
                  <button
                    type="button"
                    className={`${styles.iconBtn} ${task.starred ? styles.iconBtnStarred : ""}`}
                    disabled={togglingBusy}
                    aria-label={task.starred ? "Remove from favorites" : "Add to favorites"}
                    aria-pressed={Boolean(task.starred)}
                    title={task.starred ? "Remove from favorites" : "Add to favorites"}
                    onClick={() => onToggleStar(task)}
                  >
                    <Star size={15} strokeWidth={1.8} aria-hidden="true" />
                  </button>
                )}
                <button
                  type="button"
                  className={styles.iconBtn}
                  aria-label={copied ? "Link copied" : "Copy task link"}
                  title={copied ? "Copied" : "Copy task link"}
                  onClick={() => void handleCopy()}
                >
                  {copied ? <Check size={15} strokeWidth={2} aria-hidden="true" /> : <Link2 size={15} strokeWidth={1.75} aria-hidden="true" />}
                </button>
                {task.workspaceWritable && !isEditing && (
                  <>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      aria-label="Edit task"
                      title="Edit task"
                      onClick={() => onStartEdit(task)}
                    >
                      <Pencil size={14} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                    {!confirmDelete && (
                      <button
                        type="button"
                        className={styles.iconBtn}
                        aria-label="Delete task"
                        title="Delete task"
                        onClick={() => onRequestDelete(task.key)}
                      >
                        <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    )}
                  </>
                )}
                <button
                  ref={closeBtnRef}
                  type="button"
                  className={`${styles.iconBtn} ${styles.closeBtn}`}
                  aria-label="Close task details"
                  title="Close (Esc)"
                  onClick={onClose}
                >
                  <X size={16} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </div>
            </header>

            {confirmDelete && task.workspaceWritable && (
              <div className={styles.confirmBar} role="alertdialog" aria-label="Confirm task deletion">
                <span>Delete this task from {task.workspaceLabel}?</span>
                <div className={styles.confirmActions}>
                  <button
                    type="button"
                    className={styles.dangerBtn}
                    disabled={deletingBusy}
                    onClick={() => onConfirmDelete(task)}
                  >
                    {deletingBusy ? "Deleting…" : "Confirm delete"}
                  </button>
                  <button
                    type="button"
                    className="tina-web-btn-ghost"
                    disabled={deletingBusy}
                    onClick={onCancelDelete}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            <div className={styles.bodyWrap}>
              <ScrollFade progress={fade.progress} />
              <div
                ref={scrollRef}
                className={styles.bodyScroll}
                onScroll={fade.syncScrollFade}
              >
                <div className={styles.bodyInner}>
                  {task.meetingId && (
                    <div className={styles.sourceStrip}>
                      <span className={styles.sourceLabel}>
                        From meeting {task.meetingTitle || `#${task.meetingId}`}
                      </span>
                      <button
                        type="button"
                        className={styles.sourceJump}
                        onClick={() => onOpenMeeting(task.meetingId!, task.segmentId)}
                      >
                        <Play size={11} strokeWidth={2} aria-hidden="true" />
                        <span>{task.segmentId ? "Jump to transcript" : "Open meeting"}</span>
                      </button>
                    </div>
                  )}

                  {task.state === "draft" && task.workspaceWritable && !isEditing && (
                    <div className={styles.draftStrip}>
                      <span>Draft task awaiting confirmation</span>
                      <div className={styles.draftActions}>
                        <button
                          type="button"
                          className="tina-web-btn-primary"
                          disabled={togglingBusy}
                          onClick={() => onConfirmDraft(task)}
                        >
                          <Check size={14} strokeWidth={2} aria-hidden="true" />
                          <span>Confirm task</span>
                        </button>
                        <button
                          type="button"
                          className="tina-web-btn-ghost"
                          disabled={deletingBusy}
                          onClick={() => onRequestDelete(task.key)}
                        >
                          Dismiss
                        </button>
                      </div>
                    </div>
                  )}

                  {isEditing ? (
                    <form className={styles.editForm} aria-label="Edit task" onSubmit={(e) => onSaveEdit(e, task)}>
                      <label className={styles.editField}>
                        <span>Title</span>
                        <input
                          type="text"
                          className={styles.input}
                          aria-label="Edit task title"
                          value={editTitle}
                          onChange={(e) => onChangeEdit({ title: e.target.value })}
                          autoFocus
                          required
                        />
                      </label>
                      <div className={styles.editGrid}>
                        <label className={styles.editField}>
                          <span>Status</span>
                          <select
                            className={styles.selectNative}
                            aria-label="Edit task status"
                            value={editState}
                            onChange={(e) => onChangeEdit({ state: e.target.value })}
                          >
                            <option value="draft">Draft</option>
                            <option value="open">Open</option>
                            <option value="in_progress">In Progress</option>
                            <option value="done">Done</option>
                          </select>
                        </label>
                        <label className={styles.editField}>
                          <span>Priority</span>
                          <select
                            className={styles.selectNative}
                            aria-label="Edit task priority"
                            value={editPriority}
                            onChange={(e) => onChangeEdit({ priority: e.target.value })}
                          >
                            <option value="">None</option>
                            <option value="low">Low</option>
                            <option value="medium">Medium</option>
                            <option value="high">High</option>
                            <option value="urgent">Urgent</option>
                          </select>
                        </label>
                        <label className={styles.editField}>
                          <span>Assignee</span>
                          <input
                            type="text"
                            className={styles.input}
                            aria-label="Edit task assignee"
                            placeholder="Unassigned"
                            value={editAssignee}
                            onChange={(e) => onChangeEdit({ assignee: e.target.value })}
                          />
                        </label>
                        <label className={styles.editField}>
                          <span>Due</span>
                          <input
                            type="text"
                            className={styles.input}
                            aria-label="Edit task due date"
                            placeholder="YYYY-MM-DD or text"
                            value={editDue}
                            onChange={(e) => onChangeEdit({ due: e.target.value })}
                          />
                        </label>
                      </div>
                      <label className={styles.editField}>
                        <span>Description</span>
                        <textarea
                          className={styles.textarea}
                          aria-label="Edit task note"
                          rows={5}
                          value={editBody}
                          onChange={(e) => onChangeEdit({ body: e.target.value })}
                        />
                      </label>
                      <div className={styles.editActions}>
                        <button type="submit" className="tina-web-btn-primary" disabled={!editTitle.trim() || savingEdit}>
                          {savingEdit ? "Saving…" : "Save changes"}
                        </button>
                        <button
                          type="button"
                          className="tina-web-btn-ghost"
                          disabled={savingEdit}
                          onClick={onCancelEdit}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <section className={styles.descSection} aria-label="Description">
                        {!task.workspaceWritable && (
                          <span className={styles.readOnlyPill}>
                            <Eye size={13} strokeWidth={1.75} aria-hidden="true" />
                            <span>Read only</span>
                          </span>
                        )}
                        <h2 className={styles.title}>{task.title}</h2>
                        {noteMarkdown ? (
                          <div className={styles.markdown}>
                            <Markdown>{noteMarkdown}</Markdown>
                          </div>
                        ) : (
                          <p className={styles.mutedNote}>No description added yet.</p>
                        )}
                      </section>

                      <div className={styles.properties} role="group" aria-label="Task properties">
                        <span className={styles.propertiesLabel}>Properties</span>
                        <div className={styles.propertiesGrid}>
                          <div className={styles.propItem}>
                            <span className={styles.propName}>Status</span>
                            <Select
                              ariaLabel="Task status"
                              size="sm"
                              fieldClassName={styles.propSelectField}
                              className={styles.propSelectTrigger}
                              value={normalizeStatus(task.state)}
                              disabled={!task.workspaceWritable || togglingBusy}
                              onValueChange={(next) => onChangeStatus(task, next)}
                              options={STATUS_SELECT_OPTIONS}
                            />
                          </div>

                          <div className={styles.propItem}>
                            <span className={styles.propName}>Priority</span>
                            <Select
                              ariaLabel="Task priority"
                              size="sm"
                              fieldClassName={styles.propSelectField}
                              className={styles.propSelectTrigger}
                              value={normalizePriority(task.priority)}
                              disabled={!task.workspaceWritable || togglingBusy}
                              onValueChange={(next) => onChangePriority(task, next)}
                              options={PRIORITY_SELECT_OPTIONS}
                            />
                          </div>

                          <div className={styles.propItem}>
                            <span className={styles.propName}>Workspace</span>
                            {task.workspaceWritable && onMoveWorkspace && workspaces && workspaces.length > 1 ? (() => {
                              const currentWsValue = task.workspaceSlug ?? "";
                              const baseOpts: SelectOption[] = workspaces.map((entry) => ({
                                value: entry.value,
                                label: entry.label,
                              }));
                              const wsOptions = baseOpts.some((o) => o.value === currentWsValue)
                                ? baseOpts
                                : [{ value: currentWsValue, label: task.workspaceLabel }, ...baseOpts];
                              return (
                                <Select
                                  ariaLabel="Task workspace"
                                  size="sm"
                                  fieldClassName={styles.propSelectField}
                                  className={styles.propSelectTrigger}
                                  value={currentWsValue}
                                  disabled={togglingBusy}
                                  onValueChange={(nextWs) => {
                                    if (nextWs !== currentWsValue) {
                                      void onMoveWorkspace(task, nextWs);
                                    }
                                  }}
                                  options={wsOptions}
                                />
                              );
                            })() : (
                              <span className={styles.propValue}>
                                <Layers size={14} strokeWidth={1.75} aria-hidden="true" />
                                <span>{task.workspaceLabel}</span>
                              </span>
                            )}
                          </div>

                          <div className={styles.propItem}>
                            <span className={styles.propName}>Due</span>
                            {editingDue && task.workspaceWritable ? (
                              <form
                                className={styles.inlinePropForm}
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  void onChangeDue(task, dueDraft.trim()).then((ok) => {
                                    if (ok) setEditingDue(false);
                                  });
                                }}
                              >
                                <input
                                  type={!dueDraft || /^\d{4}-\d{2}-\d{2}$/.test(dueDraft) ? "date" : "text"}
                                  aria-label="Edit due date inline"
                                  className={styles.inlinePropInput}
                                  value={dueDraft}
                                  disabled={togglingBusy}
                                  autoFocus
                                  onChange={(e) => setDueDraft(e.target.value)}
                                />
                                <button type="submit" className={styles.inlinePropBtn} disabled={togglingBusy} aria-label="Save due date">
                                  <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                                </button>
                                {task.due && (
                                  <button
                                    type="button"
                                    className={styles.inlinePropClear}
                                    disabled={togglingBusy}
                                    onClick={() => {
                                      void onChangeDue(task, "").then((ok) => {
                                        if (ok) setEditingDue(false);
                                      });
                                    }}
                                  >
                                    Clear
                                  </button>
                                )}
                              </form>
                            ) : task.workspaceWritable ? (
                              <button
                                type="button"
                                className={styles.propValueBtn}
                                aria-label="Edit due date"
                                onClick={() => {
                                  setDueDraft(task.due ?? "");
                                  setEditingDue(true);
                                }}
                              >
                                <Calendar size={14} strokeWidth={1.75} aria-hidden="true" />
                                <span>{task.due || "No due date"}</span>
                              </button>
                            ) : (
                              <span className={styles.propValue}>
                                <Calendar size={14} strokeWidth={1.75} aria-hidden="true" />
                                <span>{task.due || "No due date"}</span>
                              </span>
                            )}
                          </div>

                          <div className={styles.propItem}>
                            <span className={styles.propName}>Assignee</span>
                            {editingAssignee && task.workspaceWritable ? (
                              <form
                                className={styles.inlinePropForm}
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  void onChangeAssignee(task, assigneeDraft.trim()).then((ok) => {
                                    if (ok) setEditingAssignee(false);
                                  });
                                }}
                              >
                                <input
                                  type="text"
                                  aria-label="Edit assignee inline"
                                  className={styles.inlinePropInput}
                                  placeholder="Name or @Lan, Thanh"
                                  value={assigneeDraft}
                                  disabled={togglingBusy}
                                  autoFocus
                                  onChange={(e) => setAssigneeDraft(e.target.value)}
                                />
                                <button type="submit" className={styles.inlinePropBtn} disabled={togglingBusy} aria-label="Save assignee">
                                  <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                                </button>
                                {task.assignee && (
                                  <button
                                    type="button"
                                    className={styles.inlinePropClear}
                                    disabled={togglingBusy}
                                    onClick={() => {
                                      void onChangeAssignee(task, "").then((ok) => {
                                        if (ok) setEditingAssignee(false);
                                      });
                                    }}
                                  >
                                    Clear
                                  </button>
                                )}
                              </form>
                            ) : task.workspaceWritable ? (
                              <button
                                type="button"
                                className={styles.propValueBtn}
                                aria-label="Edit assignee"
                                onClick={() => {
                                  setAssigneeDraft(task.assignee ?? "");
                                  setEditingAssignee(true);
                                }}
                              >
                                {assignees.length > 0 ? (
                                  <span className={styles.assigneeList}>
                                    {assignees.map((name) => (
                                      <span key={name} className={styles.assigneeChip}>
                                        <WebAvatar name={name} size={18} />
                                        <span>{name}</span>
                                      </span>
                                    ))}
                                  </span>
                                ) : (
                                  <>
                                    <User size={14} strokeWidth={1.75} aria-hidden="true" />
                                    <span>Unassigned</span>
                                  </>
                                )}
                              </button>
                            ) : assignees.length > 0 ? (
                              <span className={styles.assigneeList}>
                                {assignees.map((name) => (
                                  <span key={name} className={styles.assigneeChip}>
                                    <WebAvatar name={name} size={18} />
                                    <span>{name}</span>
                                  </span>
                                ))}
                              </span>
                            ) : (
                              <span className={styles.propValue}>
                                <User size={14} strokeWidth={1.75} aria-hidden="true" />
                                <span>Unassigned</span>
                              </span>
                            )}
                          </div>

                          {(extractedSource || task.meetingId) && (
                            <div className={styles.propItem}>
                              <span className={styles.propName}>Source</span>
                              <span className={styles.propSourceWrap}>
                                {sourceMeetingId ? (
                                  <button
                                    type="button"
                                    className={`${docLinkStyles.chip} ${styles.propSourceChip}`}
                                    data-kind="meeting"
                                    title={extractedSource?.href || `/meetings/${sourceMeetingId}`}
                                    onClick={() => onOpenMeeting(sourceMeetingId, sourceSegmentId)}
                                  >
                                    <Video size={12} strokeWidth={1.8} className={docLinkStyles.icon} aria-hidden="true" />
                                    <span className={docLinkStyles.label}>{sourceLabel}</span>
                                    <ArrowUpRight size={11} strokeWidth={2} className={docLinkStyles.arrow} aria-hidden="true" />
                                  </button>
                                ) : extractedSource ? (
                                  <InternalLink href={extractedSource.href}>{extractedSource.label}</InternalLink>
                                ) : null}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>

                      <section className={styles.subtasksSection} aria-label="Subtasks">
                        <div className={styles.sectionHead}>
                          <h3>Subtasks</h3>
                          {subtasks.length > 0 && (
                            <span className={styles.sectionCount}>{subDone}/{subtasks.length}</span>
                          )}
                        </div>
                        {subtasks.length > 0 && (
                          <ul className={styles.subtaskList}>
                            {subtasks.map((sub) => (
                              <li key={sub.index} className={styles.subtaskRow}>
                                <button
                                  type="button"
                                  role="checkbox"
                                  aria-checked={sub.done}
                                  disabled={!task.workspaceWritable || togglingBusy}
                                  className={styles.subtaskCheck}
                                  data-done={sub.done ? "true" : undefined}
                                  aria-label={sub.done ? `Mark subtask "${sub.label}" as open` : `Mark subtask "${sub.label}" as done`}
                                  onClick={() => onToggleSubtask(task, sub.index, !sub.done)}
                                >
                                  {sub.done && <CircleCheck size={16} strokeWidth={2} aria-hidden="true" />}
                                </button>
                                <span className={styles.subtaskLabel} data-done={sub.done ? "true" : undefined}>
                                  {sub.label}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {task.workspaceWritable && (
                          <form className={styles.subtaskForm} onSubmit={(e) => onAddSubtask(e, task)}>
                            <input
                              type="text"
                              className={styles.subtaskInput}
                              aria-label="Add subtask"
                              placeholder="Add a subtask…"
                              value={newSubtaskDraft}
                              disabled={addingSubtask || togglingBusy}
                              onChange={(e) => onChangeNewSubtask(e.target.value)}
                            />
                            <button
                              type="submit"
                              className={styles.subtaskAddBtn}
                              disabled={addingSubtask || togglingBusy || !newSubtaskDraft.trim()}
                            >
                              <Plus size={13} strokeWidth={2} aria-hidden="true" />
                              <span>{addingSubtask ? "Adding…" : "Add"}</span>
                            </button>
                          </form>
                        )}
                      </section>

                      <section className={styles.commentsSection} aria-label="Comments">
                        <div className={styles.sectionHead}>
                          <h3>Comments</h3>
                          {comments.length > 0 && (
                            <span className={styles.sectionCount}>{comments.length}</span>
                          )}
                        </div>

                        {comments.length > 0 ? (
                          <div className={styles.commentTimeline} aria-live="polite">
                            {comments.map((comment, idx) => {
                              const isEditingThis = editingCommentIdx === idx;
                              const isConfirmingDel = confirmDeleteCommentIdx === idx;
                              return (
                                <article key={comment.id} className={styles.commentItem}>
                                  <div className={styles.commentHead}>
                                    <WebAvatar name={comment.author} size={24} />
                                    <span className={styles.commentAuthor}>{comment.author}</span>
                                    <time
                                      className={styles.commentTime}
                                      dateTime={comment.createdAt}
                                      title={comment.createdAt}
                                    >
                                      {formatCommentTime(comment.createdAt)}
                                    </time>
                                    {task.workspaceWritable && !isEditingThis && (
                                      <div className={styles.commentActions}>
                                        {isConfirmingDel ? (
                                          <>
                                            <button
                                              type="button"
                                              className={styles.commentDangerBtn}
                                              disabled={commentBusy}
                                              onClick={() => {
                                                void onDeleteComment(task, idx).then((ok) => {
                                                  if (ok) setConfirmDeleteCommentIdx(null);
                                                });
                                              }}
                                            >
                                              Confirm
                                            </button>
                                            <button
                                              type="button"
                                              className={styles.commentActionText}
                                              onClick={() => setConfirmDeleteCommentIdx(null)}
                                            >
                                              Cancel
                                            </button>
                                          </>
                                        ) : (
                                          <>
                                            <button
                                              type="button"
                                              className={styles.commentActionBtn}
                                              aria-label="Edit comment"
                                              title="Edit comment"
                                              disabled={commentBusy}
                                              onClick={() => {
                                                setConfirmDeleteCommentIdx(null);
                                                setEditingCommentIdx(idx);
                                                setEditingCommentDraft(comment.text);
                                              }}
                                            >
                                              <Pencil size={12} strokeWidth={1.75} aria-hidden="true" />
                                            </button>
                                            <button
                                              type="button"
                                              className={styles.commentActionBtn}
                                              aria-label="Delete comment"
                                              title="Delete comment"
                                              disabled={commentBusy}
                                              onClick={() => setConfirmDeleteCommentIdx(idx)}
                                            >
                                              <Trash2 size={12} strokeWidth={1.75} aria-hidden="true" />
                                            </button>
                                          </>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                  {isEditingThis ? (
                                    <form
                                      className={styles.commentEditForm}
                                      onSubmit={(e) => {
                                        e.preventDefault();
                                        if (!editingCommentDraft.trim()) return;
                                        void onUpdateComment(task, idx, editingCommentDraft).then((ok) => {
                                          if (ok) {
                                            setEditingCommentIdx(null);
                                            setEditingCommentDraft("");
                                          }
                                        });
                                      }}
                                    >
                                      <textarea
                                        aria-label="Edit comment text"
                                        className={styles.textarea}
                                        rows={2}
                                        maxLength={2000}
                                        value={editingCommentDraft}
                                        disabled={commentBusy}
                                        autoFocus
                                        onChange={(e) => setEditingCommentDraft(e.target.value)}
                                        onKeyDown={(e) => {
                                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && editingCommentDraft.trim()) {
                                            e.preventDefault();
                                            void onUpdateComment(task, idx, editingCommentDraft).then((ok) => {
                                              if (ok) {
                                                setEditingCommentIdx(null);
                                                setEditingCommentDraft("");
                                              }
                                            });
                                          }
                                        }}
                                      />
                                      <div className={styles.editActions}>
                                        <button
                                          type="submit"
                                          className="tina-web-btn-primary"
                                          disabled={commentBusy || !editingCommentDraft.trim()}
                                        >
                                          Save
                                        </button>
                                        <button
                                          type="button"
                                          className="tina-web-btn-ghost"
                                          onClick={() => setEditingCommentIdx(null)}
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    </form>
                                  ) : (
                                    <p className={styles.commentBody}>{comment.text}</p>
                                  )}
                                </article>
                              );
                            })}
                          </div>
                        ) : (
                          <p className={styles.emptyComments}>No comments yet.</p>
                        )}

                        {task.workspaceWritable ? (
                          <form className={styles.commentComposer} onSubmit={(e) => void handleCommentSubmit(e)}>
                            <textarea
                              aria-label="Add a comment"
                              maxLength={2000}
                              rows={2}
                              placeholder="Add a comment… (Ctrl/⌘ + Enter)"
                              className={styles.commentTextarea}
                              value={commentDraft}
                              disabled={commentBusy}
                              onChange={(e) => setCommentDraft(e.target.value)}
                              onKeyDown={handleCommentKeyDown}
                            />
                            <button
                              type="submit"
                              className={styles.commentSubmit}
                              aria-label="Post comment"
                              disabled={commentBusy || !commentDraft.trim()}
                            >
                              <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
                            </button>
                          </form>
                        ) : (
                          <p className={styles.emptyComments}>Read-only workspace cannot add comments.</p>
                        )}
                      </section>

                      <footer className={styles.drawerFooter}>
                        <button
                          type="button"
                          className="tina-web-btn-ghost"
                          disabled={!task.workspaceWritable}
                          onClick={() => onAskTina(task)}
                        >
                          Ask Tina to update
                        </button>
                        <details className={styles.fileDetails}>
                          <summary>Workspace file</summary>
                          <code>{task.workspaceSlug ? `${task.workspaceSlug}/${task.path}` : task.path}</code>
                        </details>
                      </footer>
                    </>
                  )}
                </div>
              </div>
            </div>
          </motion.section>
        </div>
      )}
    </AnimatePresence>
  );
}
