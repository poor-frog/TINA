"use client";
/** CreateTaskModal — BoardUI-inspired floating Create Ticket dialog for TINA.
 *  Features breadcrumb context (`Workspace › New ticket`), borderless auto-growing
 *  title & description inputs, compact inline property pills (Status, Priority,
 *  Workspace, Assignee, Due), and Esc / Cmd+Enter keyboard ergonomics. */
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ChevronRight, User, X } from "lucide-react";
import { DateTimePicker } from "../ui-kit/DateTimePicker";
import { Select, type SelectOption } from "../ui-kit/Select";
import type { BoardColumnId } from "./TasksBoardView";
import styles from "./CreateTaskModal.module.css";

const STATUS_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: "draft", label: "Draft" },
  { value: "open", label: "Open" },
  { value: "in_progress", label: "In Progress" },
  { value: "done", label: "Done" },
];

const PRIORITY_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: "", label: "Urgency" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "urgent", label: "Urgent" },
];

function StatusPlusIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="currentColor"
      className={styles.pillLeadingIcon}
      aria-hidden="true"
    >
      <path d="M11 11V5H13V11H19V13H13V19H11V13H5V11H11Z" />
    </svg>
  );
}

function UrgencyIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 18 18"
      fill="none"
      className={styles.pillLeadingIcon}
      aria-hidden="true"
    >
      <path
        d="M15 9.75C15 11.4068 14.3285 12.9068 13.2427 13.9927L14.3033 15.0533C15.6605 13.6961 16.5 11.821 16.5 9.75C16.5 5.60786 13.1421 2.25 9 2.25C4.85786 2.25 1.5 5.60786 1.5 9.75C1.5 11.821 2.33947 13.6961 3.6967 15.0533L4.75736 13.9927C3.67157 12.9068 3 11.4068 3 9.75C3 6.43629 5.68629 3.75 9 3.75C12.3137 3.75 15 6.43629 15 9.75ZM11.4698 6.21973L7.875 9.375L9.375 10.875L12.5304 7.28039L11.4698 6.21973Z"
        fill="currentColor"
      />
    </svg>
  );
}

function WorkspaceFolderIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      className={styles.pillLeadingIcon}
      aria-hidden="true"
    >
      <path d="M8 7H16.75C18.8567 7 19.91 7 20.6667 7.50559C20.9943 7.72447 21.2755 8.00572 21.4944 8.33329C22 9.08996 22 10.1433 22 12.25C22 15.7612 22 17.5167 21.1573 18.7779C20.7926 19.3238 20.3238 19.7926 19.7779 20.1573C18.5167 21 16.7612 21 13.25 21H12C7.28595 21 4.92893 21 3.46447 19.5355C2 18.0711 2 15.714 2 11V7.94427C2 6.1278 2 5.21956 2.38032 4.53806C2.65142 4.05227 3.05227 3.65142 3.53806 3.38032C4.21956 3 5.1278 3 6.94427 3C8.10802 3 8.6899 3 9.19926 3.19101C10.3622 3.62712 10.8418 4.68358 11.3666 5.73313L12 7" />
    </svg>
  );
}

export function CreateTaskModal({
  isOpen,
  workspaceLabel,
  showWorkspacePicker,
  workspaceValue,
  workspaceOptions,
  title,
  note,
  status,
  priority,
  assignee,
  due,
  busy,
  onChangeTitle,
  onChangeNote,
  onChangeStatus,
  onChangePriority,
  onChangeWorkspace,
  onChangeAssignee,
  onChangeDue,
  onClose,
  onSubmit,
}: {
  isOpen: boolean;
  workspaceLabel: string;
  showWorkspacePicker: boolean;
  workspaceValue: string;
  workspaceOptions: ReadonlyArray<SelectOption>;
  title: string;
  note: string;
  status: BoardColumnId;
  priority: string;
  assignee: string;
  due: string;
  busy: boolean;
  onChangeTitle: (value: string) => void;
  onChangeNote: (value: string) => void;
  onChangeStatus: (value: BoardColumnId) => void;
  onChangePriority: (value: string) => void;
  onChangeWorkspace: (value: string) => void;
  onChangeAssignee: (value: string) => void;
  onChangeDue: (value: string) => void;
  onClose: () => void;
  onSubmit: (e: FormEvent) => void;
}) {
  const prefersReduced = useReducedMotion();
  const panelRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [datePickerOpen, setDatePickerOpen] = useState(false);

  // Focus the title only when the modal opens — never on parent re-renders while typing in other fields.
  useEffect(() => {
    if (!isOpen) {
      setDatePickerOpen(false);
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && active !== document.body && panelRef.current?.contains(active)) return;
      titleRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !datePickerOpen) {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [datePickerOpen, isOpen]);

  const handleTitleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (title.trim() && !busy) {
        formRef.current?.requestSubmit();
      }
    }
  };

  const handleNoteKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && title.trim() && !busy) {
      e.preventDefault();
      formRef.current?.requestSubmit();
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div className={styles.overlay} data-testid="create-ticket-modal">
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
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label="Create ticket"
            className={styles.panel}
            initial={prefersReduced ? { opacity: 1 } : { opacity: 0, y: 22, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={prefersReduced ? { opacity: 0 } : { opacity: 0, y: 16, scale: 0.98 }}
            transition={{ duration: prefersReduced ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] }}
          >
            <form ref={formRef} className={styles.form} onSubmit={onSubmit}>
              <div className={styles.topSection}>
                <header className={styles.header}>
                  <div className={styles.breadcrumb}>
                    <span className={styles.crumbWorkspace}>{workspaceLabel}</span>
                    <ChevronRight size={14} strokeWidth={1.8} className={styles.crumbSep} aria-hidden="true" />
                    <span className={styles.crumbCurrent}>New ticket</span>
                  </div>
                  <button
                    type="button"
                    className={styles.closeBtn}
                    aria-label="Close create ticket"
                    title="Close (Esc)"
                    disabled={busy}
                    onClick={onClose}
                  >
                    <X size={13} strokeWidth={2.2} aria-hidden="true" />
                  </button>
                </header>

                <div className={styles.copyFields}>
                  <div className={styles.autoGrowTitle}>
                    <span className={styles.autoGrowMirror} aria-hidden="true">
                      {title ? `${title}\u200b` : "Enter ticket title"}
                    </span>
                    <textarea
                      ref={titleRef}
                      rows={1}
                      maxLength={200}
                      required
                      aria-label="Ticket title"
                      placeholder="Enter ticket title"
                      className={styles.titleInput}
                      value={title}
                      disabled={busy}
                      onChange={(e) => onChangeTitle(e.target.value)}
                      onKeyDown={handleTitleKeyDown}
                    />
                  </div>

                  <div className={styles.autoGrowNote}>
                    <span className={styles.autoGrowMirror} aria-hidden="true">
                      {note ? `${note}\u200b` : "Description area"}
                    </span>
                    <textarea
                      rows={2}
                      maxLength={5000}
                      aria-label="Description"
                      placeholder="Description area"
                      className={styles.noteInput}
                      value={note}
                      disabled={busy}
                      onChange={(e) => onChangeNote(e.target.value)}
                      onKeyDown={handleNoteKeyDown}
                    />
                  </div>
                </div>
              </div>

              <div className={styles.bottomSection}>
                <div className={styles.propRow} role="group" aria-label="Ticket properties">
                  <Select
                    ariaLabel="Ticket status"
                    size="sm"
                    leading={<StatusPlusIcon />}
                    fieldClassName={styles.pillSelectField}
                    className={styles.pillSelectTrigger}
                    value={status}
                    disabled={busy}
                    onValueChange={(next) => onChangeStatus(next as BoardColumnId)}
                    options={STATUS_OPTIONS}
                  />

                  <Select
                    ariaLabel="Ticket priority"
                    size="sm"
                    leading={<UrgencyIcon />}
                    fieldClassName={styles.pillSelectField}
                    className={`${styles.pillSelectTrigger} ${!priority ? styles.pillSelectMuted : ""}`}
                    value={priority}
                    disabled={busy}
                    onValueChange={onChangePriority}
                    options={PRIORITY_OPTIONS}
                  />

                  {showWorkspacePicker && (
                    <Select
                      ariaLabel="Save new ticket to workspace"
                      size="sm"
                      leading={<WorkspaceFolderIcon />}
                      fieldClassName={styles.pillSelectField}
                      className={styles.pillSelectTrigger}
                      value={workspaceValue}
                      disabled={busy}
                      onValueChange={onChangeWorkspace}
                      options={workspaceOptions}
                    />
                  )}

                  <label className={styles.inlinePillField}>
                    <User size={13} strokeWidth={1.85} className={styles.inlinePillIcon} aria-hidden="true" />
                    <input
                      type="text"
                      className={styles.inlinePillInput}
                      aria-label="Ticket assignee"
                      placeholder="Assignee"
                      value={assignee}
                      disabled={busy}
                      onChange={(e) => onChangeAssignee(e.target.value)}
                    />
                  </label>

                  <DateTimePicker
                    mode="date"
                    compact
                    placement="above"
                    ariaLabel="Ticket due date"
                    placeholder="Due date"
                    value={due}
                    disabled={busy}
                    onChange={onChangeDue}
                    onClear={() => onChangeDue("")}
                    onOpenChange={setDatePickerOpen}
                  />
                </div>

                <footer className={styles.footer}>
                  <span className={styles.shortcutHint}>⌘↵ to create</span>
                  <div className={styles.footerActions}>
                    <button
                      type="button"
                      className="tina-web-btn-ghost"
                      disabled={busy}
                      onClick={onClose}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="tina-web-btn-primary"
                      disabled={!title.trim() || busy}
                    >
                      {busy ? "Creating…" : "Create ticket"}
                    </button>
                  </div>
                </footer>
              </div>
            </form>
          </motion.section>
        </div>
      )}
    </AnimatePresence>
  );
}
