"use client";
/** TasksBoardView — BoardUI-inspired 4-column Kanban board for TINA tasks.
 *  Maps directly to TINA's real Markdown task states (`draft`, `open`, `in_progress`, `done`)
 *  with native HTML5 drag-and-drop, column ScrollFade, real source tags, and live counts. */
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import {
  ArrowLeftRight,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  Clock,
  FileEdit,
  Layers,
  ListChecks,
  MessageSquare,
  Minus,
  MoreHorizontal,
  Plus,
  Star,
  Video,
  type LucideIcon,
} from "lucide-react";
import { ScrollFade, useScrollFade } from "../ui-kit/ScrollFade";
import { WebAvatar } from "./Avatar";
import {
  classifyTaskDueBucket,
  extractTaskAssignees,
  groupWorkspaceTasks,
  parseMarkdownComments,
  parseMarkdownSubtasks,
  stripMarkdownSubtaskLines,
  type WorkspaceTaskItem,
} from "./tasksViewHelpers";
import styles from "./TasksBoardView.module.css";

export type BoardColumnId = "draft" | "open" | "in_progress" | "done";
export type BoardSwimlaneMode = "none" | "workspace" | "meeting";
export type WipLimitsMap = Partial<Record<BoardColumnId, number | null>>;

interface BoardColumnMeta {
  id: BoardColumnId;
  label: string;
  Icon: LucideIcon;
  allowAdd: boolean;
}

const BOARD_COLUMNS: ReadonlyArray<BoardColumnMeta> = [
  { id: "draft", label: "Draft", Icon: FileEdit, allowAdd: true },
  { id: "open", label: "Open", Icon: CircleDashed, allowAdd: true },
  { id: "in_progress", label: "In Progress", Icon: Clock, allowAdd: true },
  { id: "done", label: "Done", Icon: CircleCheck, allowAdd: false },
];

export function taskBoardColumn(state: string): BoardColumnId {
  const s = (state || "").trim().toLowerCase();
  if (s === "done" || s === "accepted" || s === "completed") return "done";
  if (s === "in_progress" || s === "in progress") return "in_progress";
  if (s === "draft") return "draft";
  return "open";
}

function priorityLabel(priority: string): string {
  const p = priority.trim().toLowerCase();
  if (p === "urgent") return "Urgent";
  if (p === "high") return "High";
  if (p === "medium") return "Medium";
  if (p === "low") return "Low";
  return "";
}

function WorkspaceFolderIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M8 7H16.75C18.8567 7 19.91 7 20.6667 7.50559C20.9943 7.72447 21.2755 8.00572 21.4944 8.33329C22 9.08996 22 10.1433 22 12.25C22 15.7612 22 17.5167 21.1573 18.7779C20.7926 19.3238 20.3238 19.7926 19.7779 20.1573C18.5167 21 16.7612 21 13.25 21H12C7.28595 21 4.92893 21 3.46447 19.5355C2 18.0711 2 15.714 2 11V7.94427C2 6.1278 2 5.21956 2.38032 4.53806C2.65142 4.05227 3.05227 3.65142 3.53806 3.38032C4.21956 3 5.1278 3 6.94427 3C8.10802 3 8.6899 3 9.19926 3.19101C10.3622 3.62712 10.8418 4.68358 11.3666 5.73313L12 7" />
    </svg>
  );
}

function cardExcerpt(body: string): string {
  const cleaned = stripMarkdownSubtaskLines(body)
    .replace(/^Source:\s*\[[^\]]+\]\([^)]+\)\.?\s*/i, "")
    .replace(/[#*_`>\[\]]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned;
}

function BoardCardItem({
  task,
  column,
  idx,
  selectedKey,
  busyKey,
  showWorkspaceBadges,
  draggedTaskKey,
  openMoveKey,
  onToggleMoveMenu,
  onCloseMoveMenu,
  onDragStartTask,
  onDragEndTask,
  onSelectTask,
  onMoveStatus,
  onConfirmDraft,
  onToggleStar,
  onCardKeyDown,
}: {
  task: WorkspaceTaskItem;
  column: BoardColumnMeta;
  idx: number;
  selectedKey: string | null;
  busyKey: string | null;
  showWorkspaceBadges: boolean;
  draggedTaskKey: string | null;
  openMoveKey: string | null;
  onToggleMoveMenu: (taskKey: string) => void;
  onCloseMoveMenu: () => void;
  onDragStartTask: (e: DragEvent<HTMLElement>, task: WorkspaceTaskItem) => void;
  onDragEndTask: () => void;
  onSelectTask: (task: WorkspaceTaskItem, trigger: HTMLButtonElement) => void;
  onMoveStatus: (task: WorkspaceTaskItem, nextStatus: BoardColumnId) => void;
  onConfirmDraft: (task: WorkspaceTaskItem) => void;
  onToggleStar: (task: WorkspaceTaskItem) => void;
  onCardKeyDown: (e: KeyboardEvent<HTMLButtonElement>, colId: BoardColumnId, index: number, task: WorkspaceTaskItem) => void;
}) {
  const prio = priorityLabel(task.priority);
  const excerpt = cardExcerpt(task.body);
  const subtasks = parseMarkdownSubtasks(task.body);
  const subDone = subtasks.filter((s) => s.done).length;
  const comments = parseMarkdownComments(task.body);
  const assignees = extractTaskAssignees(task.assignee);
  const isSelected = selectedKey === task.key;
  const isBusy = busyKey === task.key;
  const isDragging = draggedTaskKey === task.key;
  const moveOpen = openMoveKey === task.key;
  const dueBucket = column.id === "done" ? "completed" : classifyTaskDueBucket(task.due);
  const sourceTag = task.meetingId
    ? `#${task.meetingId}`
    : showWorkspaceBadges
      ? task.workspaceLabel
      : "";

  return (
    <article
      role="listitem"
      className={styles.cardWrap}
      data-dragging={isDragging ? "true" : undefined}
      data-busy={isBusy ? "true" : undefined}
      data-menu-open={moveOpen ? "true" : undefined}
      draggable={task.workspaceWritable && !isBusy && !moveOpen}
      onDragStart={(e) => onDragStartTask(e, task)}
      onDragEnd={onDragEndTask}
    >
      <button
        type="button"
        className={styles.card}
        data-board-card="true"
        data-col={column.id}
        data-priority={task.priority.trim().toLowerCase() || undefined}
        data-index={idx}
        data-selected={isSelected ? "true" : undefined}
        data-readonly={!task.workspaceWritable ? "true" : undefined}
        onClick={(e) => onSelectTask(task, e.currentTarget)}
        onKeyDown={(e) => onCardKeyDown(e, column.id, idx, task)}
      >
        {(task.starred || sourceTag || prio || (showWorkspaceBadges && task.meetingId)) && (
          <div className={styles.cardTop}>
            <div className={styles.cardMetaLead}>
              {task.starred && (
                <Star
                  size={12}
                  strokeWidth={2}
                  className={styles.starredIcon}
                  aria-label="Starred"
                />
              )}
              {sourceTag && <span className={styles.sourceTag}>{sourceTag}</span>}
              {prio && (
                <span
                  className={styles.priorityTag}
                  data-priority={task.priority.trim().toLowerCase()}
                >
                  {prio}
                </span>
              )}
            </div>
            {showWorkspaceBadges && task.meetingId && (
              <span className={styles.workspaceTag}>
                <WorkspaceFolderIcon className={styles.workspaceTagIcon} />
                <span className={styles.workspaceTagLabel}>{task.workspaceLabel}</span>
              </span>
            )}
          </div>
        )}

        <span className={styles.cardTitle}>{task.title}</span>

        {excerpt && <span className={styles.cardExcerpt}>{excerpt}</span>}

        <div className={styles.cardFoot}>
          <div className={styles.cardFootLead}>
            {task.due ? (
              <span
                className={`${styles.metaItem} ${styles.duePill}`}
                data-due={dueBucket === "overdue" || dueBucket === "today" ? dueBucket : undefined}
              >
                <Calendar size={12} strokeWidth={1.75} aria-hidden="true" />
                <span>{task.due}</span>
              </span>
            ) : task.meetingTitle ? (
              <span className={styles.metaMeeting}>{task.meetingTitle}</span>
            ) : null}
          </div>

          <div className={styles.cardFootEnd}>
            {subtasks.length > 0 && (
              <span
                className={styles.metaItem}
                aria-label={`${subDone} of ${subtasks.length} subtasks done`}
              >
                <ListChecks size={12} strokeWidth={1.75} aria-hidden="true" />
                <span>{subDone}/{subtasks.length}</span>
              </span>
            )}
            {comments.length > 0 && (
              <span
                className={styles.metaItem}
                aria-label={`${comments.length} ${comments.length === 1 ? "comment" : "comments"}`}
              >
                <MessageSquare size={12} strokeWidth={1.75} aria-hidden="true" />
                <span>{comments.length}</span>
              </span>
            )}
            {assignees.length > 0 && (
              <span className={styles.avatarStack} title={assignees.join(", ")}>
                {assignees.slice(0, 2).map((name) => (
                  <WebAvatar key={name} name={name} size={20} />
                ))}
              </span>
            )}
          </div>
        </div>
      </button>

      {task.workspaceWritable && (
        <div className={styles.cardActions}>
          {column.id === "draft" && (
            <button
              type="button"
              className={styles.quickConfirmBtn}
              disabled={isBusy}
              aria-label={`Confirm "${task.title}"`}
              title="Confirm task (move to Open)"
              onClick={(e) => {
                e.stopPropagation();
                onConfirmDraft(task);
              }}
            >
              <Check size={12} strokeWidth={2.2} aria-hidden="true" />
              <span>Confirm</span>
            </button>
          )}
          <button
            type="button"
            className={`${styles.starTriggerBtn} ${task.starred ? styles.starTriggerActive : ""}`}
            disabled={isBusy}
            aria-label={task.starred ? `Unstar "${task.title}"` : `Star "${task.title}"`}
            aria-pressed={Boolean(task.starred)}
            title={task.starred ? "Remove from favorites" : "Add to favorites"}
            onClick={(e) => {
              e.stopPropagation();
              onToggleStar(task);
            }}
          >
            <Star size={12} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.moveTriggerBtn}
            disabled={isBusy}
            aria-label={`Move "${task.title}"`}
            aria-haspopup="menu"
            aria-expanded={moveOpen}
            title="Move to column (M)"
            onClick={(e) => {
              e.stopPropagation();
              onToggleMoveMenu(task.key);
            }}
          >
            <ArrowLeftRight size={12} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
      )}

      {moveOpen && task.workspaceWritable && (
        <div
          className={styles.moveMenu}
          role="menu"
          aria-label={`Move "${task.title}" to column`}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onCloseMoveMenu();
              return;
            }
            const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
            const active = items.indexOf(document.activeElement as HTMLButtonElement);
            if (e.key === "ArrowDown") {
              e.preventDefault();
              items[(active + 1) % items.length]?.focus();
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              items[(active - 1 + items.length) % items.length]?.focus();
            }
          }}
        >
          {BOARD_COLUMNS.filter((c) => c.id !== column.id).map((target, tIdx) => {
            const TargetIcon = target.Icon;
            return (
              <button
                key={target.id}
                type="button"
                role="menuitem"
                autoFocus={tIdx === 0}
                className={styles.moveMenuItem}
                onClick={() => {
                  onCloseMoveMenu();
                  onMoveStatus(task, target.id);
                }}
              >
                <TargetIcon size={13} strokeWidth={1.75} aria-hidden="true" />
                <span>{target.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </article>
  );
}

const WIP_LIMIT_PRESETS: ReadonlyArray<number | null> = [null, 3, 5, 8, 12];

function ColumnMenuPopover({
  column,
  wipLimit,
  canAdd,
  onSetWipLimit,
  onAddInColumn,
  onClose,
}: {
  column: BoardColumnMeta;
  wipLimit: number | null | undefined;
  canAdd: boolean;
  onSetWipLimit: (limit: number | null) => void;
  onAddInColumn?: () => void;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const showLimit = column.id !== "done";
  const showAdd = Boolean(canAdd && onAddInColumn);
  const currentLimit = typeof wipLimit === "number" && wipLimit >= 1 ? wipLimit : null;

  const handleDecrease = () => {
    if (currentLimit === null) return;
    onSetWipLimit(currentLimit <= 1 ? null : currentLimit - 1);
  };

  const handleIncrease = () => {
    if (currentLimit === null) {
      onSetWipLimit(1);
      return;
    }
    if (currentLimit >= 99) return;
    onSetWipLimit(currentLimit + 1);
  };

  return (
    <div
      className={styles.columnMenuPopover}
      role="dialog"
      aria-label={`${column.label} column options`}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose(true);
        }
      }}
    >
      {showLimit && (
        <div className={styles.columnMenuSection}>
          <p className={styles.columnMenuHeading}>Column limit</p>
          <div className={styles.limitStepper} role="group" aria-label={`Column limit for ${column.label}`}>
            <button
              type="button"
              className={styles.limitStepBtn}
              disabled={currentLimit === null}
              aria-label={`Decrease limit for ${column.label}`}
              onClick={handleDecrease}
            >
              <Minus size={13} strokeWidth={2} aria-hidden="true" />
            </button>
            <span className={styles.limitValue} aria-live="polite">
              {currentLimit === null ? "Off" : currentLimit}
            </span>
            <button
              type="button"
              className={styles.limitStepBtn}
              disabled={currentLimit !== null && currentLimit >= 99}
              aria-label={`Increase limit for ${column.label}`}
              onClick={handleIncrease}
            >
              <Plus size={13} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
          <div className={styles.limitPresets} role="group" aria-label={`Column limit presets for ${column.label}`}>
            {WIP_LIMIT_PRESETS.map((preset) => {
              const active = preset === null ? currentLimit === null : currentLimit === preset;
              const label = preset === null ? "Off" : String(preset);
              return (
                <button
                  key={label}
                  type="button"
                  className={styles.limitPresetBtn}
                  data-active={active ? "true" : undefined}
                  aria-pressed={active}
                  onClick={() => onSetWipLimit(preset)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {showLimit && showAdd && <div className={styles.columnMenuDivider} role="separator" />}
      {showAdd && (
        <button
          type="button"
          className={styles.columnMenuItem}
          onClick={() => {
            onClose(false);
            onAddInColumn?.();
          }}
        >
          <Plus size={14} strokeWidth={1.9} aria-hidden="true" />
          <span>Add ticket</span>
        </button>
      )}
    </div>
  );
}

function BoardColumn({
  column,
  tasks,
  totalInColumn,
  wipLimit,
  selectedKey,
  busyKey,
  showWorkspaceBadges,
  canCreateInScope,
  draggedTaskKey,
  isDropTarget,
  openMoveKey,
  colMenuOpen,
  onToggleColMenu,
  onCloseColMenu,
  onSetWipLimit,
  onToggleMoveMenu,
  onCloseMoveMenu,
  onDragStartTask,
  onDragEndTask,
  onDragEnterColumn,
  onDragLeaveColumn,
  onDropOnColumn,
  onSelectTask,
  onMoveStatus,
  onConfirmDraft,
  onToggleStar,
  onAddInColumn,
  onCardKeyDown,
}: {
  column: BoardColumnMeta;
  tasks: WorkspaceTaskItem[];
  totalInColumn: number;
  wipLimit?: number | null;
  selectedKey: string | null;
  busyKey: string | null;
  showWorkspaceBadges: boolean;
  canCreateInScope: boolean;
  draggedTaskKey: string | null;
  isDropTarget: boolean;
  openMoveKey: string | null;
  colMenuOpen: boolean;
  onToggleColMenu: (colId: BoardColumnId) => void;
  onCloseColMenu: (restoreFocus?: boolean) => void;
  onSetWipLimit: (colId: BoardColumnId, limit: number | null) => void;
  onToggleMoveMenu: (taskKey: string) => void;
  onCloseMoveMenu: () => void;
  onDragStartTask: (e: DragEvent<HTMLElement>, task: WorkspaceTaskItem) => void;
  onDragEndTask: () => void;
  onDragEnterColumn: (e: DragEvent<HTMLElement>, colId: BoardColumnId) => void;
  onDragLeaveColumn: (e: DragEvent<HTMLElement>, colId: BoardColumnId) => void;
  onDropOnColumn: (e: DragEvent<HTMLElement>, colId: BoardColumnId) => void;
  onSelectTask: (task: WorkspaceTaskItem, trigger: HTMLButtonElement) => void;
  onMoveStatus: (task: WorkspaceTaskItem, nextStatus: BoardColumnId) => void;
  onConfirmDraft: (task: WorkspaceTaskItem) => void;
  onToggleStar: (task: WorkspaceTaskItem) => void;
  onAddInColumn: (colId: BoardColumnId) => void;
  onCardKeyDown: (e: KeyboardEvent<HTMLButtonElement>, colId: BoardColumnId, index: number, task: WorkspaceTaskItem) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const fade = useScrollFade(scrollRef, `${column.id}:${tasks.length}`);
  const { Icon } = column;
  const overWip = Boolean(wipLimit && totalInColumn > wipLimit);
  const canAddHere = column.allowAdd && canCreateInScope;
  const showMenuBtn = column.id !== "done" || canAddHere;
  const countLabel = wipLimit
    ? `${tasks.length} / ${wipLimit}`
    : totalInColumn !== tasks.length
      ? `${tasks.length} (${totalInColumn})`
      : `${tasks.length}`;
  const countTitle = overWip
    ? `Over column limit (${totalInColumn} of ${wipLimit})`
    : wipLimit
      ? totalInColumn !== tasks.length
        ? `${totalInColumn} total · limit ${wipLimit}`
        : `Column limit: ${wipLimit}`
      : undefined;

  return (
    <section
      className={styles.column}
      aria-label={`${column.label} column`}
      data-column={column.id}
      data-over-wip={overWip ? "true" : undefined}
      data-drop-target={isDropTarget ? "true" : undefined}
      data-menu-open={colMenuOpen ? "true" : undefined}
      onDragOver={(e) => {
        if (!draggedTaskKey) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        onDragEnterColumn(e, column.id);
      }}
      onDragLeave={(e) => onDragLeaveColumn(e, column.id)}
      onDrop={(e) => onDropOnColumn(e, column.id)}
    >
      <header className={styles.columnHeader}>
        <div className={styles.columnTitleGroup}>
          <span className={styles.columnIconChip} data-column={column.id} aria-hidden="true">
            <Icon size={13} strokeWidth={1.9} />
          </span>
          <h2 className={styles.columnTitle}>{column.label}</h2>
          <span
            className={`${styles.columnCount} ${overWip ? styles.columnCountOver : ""}`}
            title={countTitle}
          >
            {countLabel}
          </span>
        </div>
        {(canAddHere || showMenuBtn) && (
          <div className={styles.columnHeaderActions}>
            {canAddHere && (
              <button
                type="button"
                className={styles.columnAddBtn}
                aria-label={`Add task to ${column.label}`}
                title={`Add task to ${column.label}`}
                onClick={() => onAddInColumn(column.id)}
              >
                <Plus size={14} strokeWidth={1.9} aria-hidden="true" />
              </button>
            )}
            {showMenuBtn && (
              <div className={styles.columnMenuAnchor}>
                <button
                  type="button"
                  className={styles.columnMenuBtn}
                  data-col-menu-trigger={column.id}
                  aria-label={`${column.label} column options`}
                  aria-haspopup="dialog"
                  aria-expanded={colMenuOpen}
                  title={`${column.label} column options`}
                  onClick={() => onToggleColMenu(column.id)}
                >
                  <MoreHorizontal size={15} strokeWidth={1.9} aria-hidden="true" />
                </button>
                {colMenuOpen && (
                  <ColumnMenuPopover
                    column={column}
                    wipLimit={wipLimit}
                    canAdd={canAddHere}
                    onSetWipLimit={(next) => onSetWipLimit(column.id, next)}
                    onAddInColumn={canAddHere ? () => onAddInColumn(column.id) : undefined}
                    onClose={onCloseColMenu}
                  />
                )}
              </div>
            )}
          </div>
        )}
      </header>

      <div className={styles.laneScrollWrap}>
        <ScrollFade progress={fade.progress} />
        <div
          ref={scrollRef}
          className={styles.laneScroll}
          onScroll={fade.syncScrollFade}
        >
          {tasks.length === 0 ? (
            <div className={styles.emptyLane}>
              <span>{draggedTaskKey ? "Drop task here" : "No tasks"}</span>
            </div>
          ) : (
            <div className={styles.cardList} role="list">
              {tasks.map((task, idx) => (
                <BoardCardItem
                  key={task.key}
                  task={task}
                  column={column}
                  idx={idx}
                  selectedKey={selectedKey}
                  busyKey={busyKey}
                  showWorkspaceBadges={showWorkspaceBadges}
                  draggedTaskKey={draggedTaskKey}
                  openMoveKey={openMoveKey}
                  onToggleMoveMenu={onToggleMoveMenu}
                  onCloseMoveMenu={onCloseMoveMenu}
                  onDragStartTask={onDragStartTask}
                  onDragEndTask={onDragEndTask}
                  onSelectTask={onSelectTask}
                  onMoveStatus={onMoveStatus}
                  onConfirmDraft={onConfirmDraft}
                  onToggleStar={onToggleStar}
                  onCardKeyDown={onCardKeyDown}
                />
              ))}
            </div>
          )}

          {column.allowAdd && canCreateInScope && (
            <button
              type="button"
              className={styles.laneAddFooter}
              onClick={() => onAddInColumn(column.id)}
            >
              <Plus size={13} strokeWidth={1.9} aria-hidden="true" />
              <span>New ticket</span>
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

export function TasksBoardView({
  tasks,
  allTasks,
  swimlane = "none",
  wipLimits,
  selectedKey,
  busyKey,
  showWorkspaceBadges,
  canCreateInScope,
  onSetWipLimit,
  onSelectTask,
  onMoveStatus,
  onMoveToWorkspace,
  onConfirmDraft,
  onToggleStar,
  onAddInColumn,
  onOpenMeeting,
  onFocusWorkspace,
}: {
  tasks: WorkspaceTaskItem[];
  allTasks: WorkspaceTaskItem[];
  swimlane?: BoardSwimlaneMode;
  wipLimits: WipLimitsMap;
  selectedKey: string | null;
  busyKey: string | null;
  showWorkspaceBadges: boolean;
  canCreateInScope: boolean;
  onSetWipLimit: (colId: BoardColumnId, limit: number | null) => void;
  onSelectTask: (task: WorkspaceTaskItem, trigger: HTMLButtonElement) => void;
  onMoveStatus: (task: WorkspaceTaskItem, nextStatus: BoardColumnId) => void;
  onMoveToWorkspace?: (task: WorkspaceTaskItem, targetWorkspaceValue: string, nextStatus: BoardColumnId) => void;
  onConfirmDraft: (task: WorkspaceTaskItem) => void;
  onToggleStar: (task: WorkspaceTaskItem) => void;
  onAddInColumn: (colId: BoardColumnId) => void;
  onOpenMeeting?: (meetingId: string) => void;
  onFocusWorkspace?: (workspaceValue: string) => void;
}) {
  const boardRef = useRef<HTMLDivElement>(null);
  const [draggedTaskKey, setDraggedTaskKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [openMoveKey, setOpenMoveKey] = useState<string | null>(null);
  const [openColMenuId, setOpenColMenuId] = useState<BoardColumnId | null>(null);
  const [collapsedLanes, setCollapsedLanes] = useState<Record<string, boolean>>({});

  const closeColMenu = (restoreFocus = false) => {
    const id = openColMenuId;
    setOpenColMenuId(null);
    if (restoreFocus && id) {
      boardRef.current?.querySelector<HTMLButtonElement>(`[data-col-menu-trigger="${id}"]`)?.focus();
    }
  };

  useEffect(() => {
    if (!openMoveKey) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(`.${styles.moveMenu}`) || target?.closest(`.${styles.moveTriggerBtn}`)) return;
      setOpenMoveKey(null);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [openMoveKey]);

  useEffect(() => {
    if (!openColMenuId) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(`.${styles.columnMenuPopover}`) || target?.closest(`.${styles.columnMenuBtn}`)) return;
      setOpenColMenuId(null);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      const id = openColMenuId;
      setOpenColMenuId(null);
      boardRef.current?.querySelector<HTMLButtonElement>(`[data-col-menu-trigger="${id}"]`)?.focus();
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openColMenuId]);

  const handleCardKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    colId: BoardColumnId,
    index: number,
    task: WorkspaceTaskItem,
  ) => {
    if (e.key.toLowerCase() === "m" && !e.metaKey && !e.ctrlKey && !e.altKey && task.workspaceWritable) {
      e.preventDefault();
      e.stopPropagation();
      setOpenColMenuId(null);
      setOpenMoveKey((cur) => (cur === task.key ? null : task.key));
      return;
    }
    if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
    const root = boardRef.current;
    if (!root) return;

    const colOrder = BOARD_COLUMNS.map((c) => c.id);
    const colIdx = colOrder.indexOf(colId);

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const cards = Array.from(root.querySelectorAll<HTMLButtonElement>(`[data-board-card="true"][data-col="${colId}"]`));
      const nextIdx = e.key === "ArrowDown" ? index + 1 : index - 1;
      if (cards[nextIdx]) {
        e.preventDefault();
        cards[nextIdx].focus();
      }
      return;
    }

    const step = e.key === "ArrowRight" ? 1 : -1;
    for (let c = colIdx + step; c >= 0 && c < colOrder.length; c += step) {
      const targetCol = colOrder[c];
      const cards = Array.from(root.querySelectorAll<HTMLButtonElement>(`[data-board-card="true"][data-col="${targetCol}"]`));
      if (cards.length > 0) {
        e.preventDefault();
        cards[Math.min(index, cards.length - 1)]?.focus();
        return;
      }
    }
  };

  const handleDragStart = (e: DragEvent<HTMLElement>, task: WorkspaceTaskItem) => {
    if (!task.workspaceWritable || busyKey === task.key) {
      e.preventDefault();
      return;
    }
    setDraggedTaskKey(task.key);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", task.key);
  };

  const handleDragEnd = () => {
    setDraggedTaskKey(null);
    setDropTarget(null);
  };

  const handleDropOnKey = (e: DragEvent<HTMLElement>, colId: BoardColumnId, targetWorkspaceValue?: string) => {
    e.preventDefault();
    const key = draggedTaskKey || e.dataTransfer.getData("text/plain");
    setDraggedTaskKey(null);
    setDropTarget(null);
    if (!key) return;
    const task = allTasks.find((item) => item.key === key);
    if (!task || !task.workspaceWritable) return;
    if (
      targetWorkspaceValue !== undefined
      && targetWorkspaceValue !== (task.workspaceSlug ?? "")
      && onMoveToWorkspace
    ) {
      onMoveToWorkspace(task, targetWorkspaceValue, colId);
      return;
    }
    if (taskBoardColumn(task.state) === colId) return;
    onMoveStatus(task, colId);
  };

  if (swimlane !== "none") {
    const sections = groupWorkspaceTasks(tasks, swimlane);
    return (
      <div ref={boardRef} className={styles.boardScroll} data-testid="tasks-kanban-board" data-swimlane={swimlane}>
        <div className={styles.swimlaneHeaderRow}>
          {BOARD_COLUMNS.map((col) => {
            const totalInCol = allTasks.filter((t) => taskBoardColumn(t.state) === col.id).length;
            const limit = wipLimits[col.id];
            const overWip = Boolean(limit && totalInCol > limit);
            const canAddHere = col.allowAdd && canCreateInScope;
            const showMenuBtn = col.id !== "done" || canAddHere;
            const colMenuOpen = openColMenuId === col.id;
            const Icon = col.Icon;
            return (
              <div
                key={col.id}
                className={styles.swimlaneColHead}
                data-column={col.id}
                data-over-wip={overWip ? "true" : undefined}
                data-menu-open={colMenuOpen ? "true" : undefined}
              >
                <div className={styles.columnTitleGroup}>
                  <span className={styles.columnIconChip} data-column={col.id} aria-hidden="true">
                    <Icon size={13} strokeWidth={1.9} />
                  </span>
                  <span className={styles.columnTitle}>{col.label}</span>
                  <span
                    className={`${styles.columnCount} ${overWip ? styles.columnCountOver : ""}`}
                    title={overWip ? `Over column limit (${totalInCol} of ${limit})` : limit ? `Column limit: ${limit}` : undefined}
                  >
                    {limit ? `${totalInCol} / ${limit}` : totalInCol}
                  </span>
                </div>
                {(canAddHere || showMenuBtn) && (
                  <div className={styles.columnHeaderActions}>
                    {canAddHere && (
                      <button
                        type="button"
                        className={styles.columnAddBtn}
                        aria-label={`Add task to ${col.label}`}
                        title={`Add task to ${col.label}`}
                        onClick={() => onAddInColumn(col.id)}
                      >
                        <Plus size={14} strokeWidth={1.9} aria-hidden="true" />
                      </button>
                    )}
                    {showMenuBtn && (
                      <div className={styles.columnMenuAnchor}>
                        <button
                          type="button"
                          className={styles.columnMenuBtn}
                          data-col-menu-trigger={col.id}
                          aria-label={`${col.label} column options`}
                          aria-haspopup="dialog"
                          aria-expanded={colMenuOpen}
                          title={`${col.label} column options`}
                          onClick={() => {
                            setOpenMoveKey(null);
                            setOpenColMenuId((cur) => (cur === col.id ? null : col.id));
                          }}
                        >
                          <MoreHorizontal size={15} strokeWidth={1.9} aria-hidden="true" />
                        </button>
                        {colMenuOpen && (
                          <ColumnMenuPopover
                            column={col}
                            wipLimit={limit}
                            canAdd={canAddHere}
                            onSetWipLimit={(next) => onSetWipLimit(col.id, next)}
                            onAddInColumn={canAddHere ? () => onAddInColumn(col.id) : undefined}
                            onClose={closeColMenu}
                          />
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className={styles.swimlaneList}>
          {sections.length === 0 ? (
            <div className={styles.emptyLane}><span>No matching tasks</span></div>
          ) : (
            sections.map((section) => {
              const collapsed = Boolean(collapsedLanes[section.key]);
              const LaneIcon = swimlane === "meeting" ? Video : Layers;
              return (
                <section
                  key={section.key}
                  className={styles.swimlaneSection}
                  aria-label={`${section.label} swimlane`}
                  data-testid={`swimlane-${section.key}`}
                >
                  <div className={styles.swimlaneHead}>
                    <button
                      type="button"
                      className={styles.swimlaneToggle}
                      aria-expanded={!collapsed}
                      onClick={() =>
                        setCollapsedLanes((cur) => ({ ...cur, [section.key]: !cur[section.key] }))
                      }
                    >
                      {collapsed ? (
                        <ChevronRight size={14} strokeWidth={1.9} aria-hidden="true" />
                      ) : (
                        <ChevronDown size={14} strokeWidth={1.9} aria-hidden="true" />
                      )}
                      <LaneIcon size={14} strokeWidth={1.75} className={styles.columnIcon} aria-hidden="true" />
                      <span className={styles.swimlaneTitle}>{section.label}</span>
                      <span className={styles.columnCount}>{section.tasks.length}</span>
                    </button>

                    {section.meetingId && onOpenMeeting && (
                      <button
                        type="button"
                        className={styles.swimlaneAction}
                        onClick={() => onOpenMeeting(section.meetingId!)}
                      >
                        <span>Open meeting</span>
                      </button>
                    )}
                    {section.workspaceValue !== undefined && onFocusWorkspace && (
                      <button
                        type="button"
                        className={styles.swimlaneAction}
                        onClick={() => onFocusWorkspace(section.workspaceValue!)}
                      >
                        <span>Focus workspace</span>
                      </button>
                    )}
                  </div>

                  {!collapsed && (
                    <div className={styles.swimlaneGrid}>
                      {BOARD_COLUMNS.map((col) => {
                        const cellKey = `${section.key}::${col.id}`;
                        const cellTasks = section.tasks.filter((t) => taskBoardColumn(t.state) === col.id);
                        return (
                          <div
                            key={col.id}
                            className={styles.swimlaneCell}
                            data-column={col.id}
                            data-drop-target={dropTarget === cellKey ? "true" : undefined}
                            onDragOver={(e) => {
                              if (!draggedTaskKey) return;
                              if (swimlane === "workspace" && section.readOnly) return;
                              const draggedTask = allTasks.find((t) => t.key === draggedTaskKey);
                              if (
                                swimlane === "workspace"
                                && section.workspaceValue !== undefined
                                && draggedTask
                                && section.workspaceValue !== (draggedTask.workspaceSlug ?? "")
                                && !onMoveToWorkspace
                              ) {
                                return;
                              }
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              setDropTarget((cur) => (cur === cellKey ? cur : cellKey));
                            }}
                            onDragLeave={(e) => {
                              const next = e.relatedTarget as Node | null;
                              if (next && e.currentTarget.contains(next)) return;
                              setDropTarget((cur) => (cur === cellKey ? null : cur));
                            }}
                            onDrop={(e) =>
                              handleDropOnKey(
                                e,
                                col.id,
                                swimlane === "workspace" && !section.readOnly ? section.workspaceValue : undefined,
                              )
                            }
                          >
                            {cellTasks.length === 0 ? (
                              <span className={styles.swimlaneEmptyCell}>
                                {draggedTaskKey ? "Drop" : ""}
                              </span>
                            ) : (
                              <div className={styles.cardList} role="list">
                                {cellTasks.map((task, idx) => (
                                  <BoardCardItem
                                    key={task.key}
                                    task={task}
                                    column={col}
                                    idx={idx}
                                    selectedKey={selectedKey}
                                    busyKey={busyKey}
                                    showWorkspaceBadges={swimlane !== "workspace" && showWorkspaceBadges}
                                    draggedTaskKey={draggedTaskKey}
                                    openMoveKey={openMoveKey}
                                    onToggleMoveMenu={(key) => {
                                      setOpenColMenuId(null);
                                      setOpenMoveKey((cur) => (cur === key ? null : key));
                                    }}
                                    onCloseMoveMenu={() => setOpenMoveKey(null)}
                                    onDragStartTask={handleDragStart}
                                    onDragEndTask={handleDragEnd}
                                    onSelectTask={onSelectTask}
                                    onMoveStatus={onMoveStatus}
                                    onConfirmDraft={onConfirmDraft}
                                    onToggleStar={onToggleStar}
                                    onCardKeyDown={handleCardKeyDown}
                                  />
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
      </div>
    );
  }

  return (
    <div ref={boardRef} className={styles.boardScroll} data-testid="tasks-kanban-board">
      <div className={styles.boardGrid}>
        {BOARD_COLUMNS.map((col) => {
          const colTasks = tasks.filter((t) => taskBoardColumn(t.state) === col.id);
          const totalInCol = allTasks.filter((t) => taskBoardColumn(t.state) === col.id).length;
          return (
            <BoardColumn
              key={col.id}
              column={col}
              tasks={colTasks}
              totalInColumn={totalInCol}
              wipLimit={wipLimits[col.id]}
              selectedKey={selectedKey}
              busyKey={busyKey}
              showWorkspaceBadges={showWorkspaceBadges}
              canCreateInScope={canCreateInScope}
              draggedTaskKey={draggedTaskKey}
              isDropTarget={dropTarget === col.id}
              openMoveKey={openMoveKey}
              colMenuOpen={openColMenuId === col.id}
              onToggleColMenu={(cId) => {
                setOpenMoveKey(null);
                setOpenColMenuId((cur) => (cur === cId ? null : cId));
              }}
              onCloseColMenu={closeColMenu}
              onSetWipLimit={onSetWipLimit}
              onToggleMoveMenu={(key) => {
                setOpenColMenuId(null);
                setOpenMoveKey((cur) => (cur === key ? null : key));
              }}
              onCloseMoveMenu={() => setOpenMoveKey(null)}
              onDragStartTask={handleDragStart}
              onDragEndTask={handleDragEnd}
              onDragEnterColumn={(_e, c) => setDropTarget((cur) => (cur === c ? cur : c))}
              onDragLeaveColumn={(e, c) => {
                const next = e.relatedTarget as Node | null;
                if (next && e.currentTarget.contains(next)) return;
                setDropTarget((cur) => (cur === c ? null : cur));
              }}
              onDropOnColumn={(e, c) => handleDropOnKey(e, c)}
              onSelectTask={onSelectTask}
              onMoveStatus={onMoveStatus}
              onConfirmDraft={onConfirmDraft}
              onToggleStar={onToggleStar}
              onAddInColumn={onAddInColumn}
              onCardKeyDown={handleCardKeyDown}
            />
          );
        })}
      </div>
    </div>
  );
}
