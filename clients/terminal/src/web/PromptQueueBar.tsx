"use client";
/** PromptQueueBar — Collapsible follow-up prompt queue docked above the Ask Tina composer.
 *  Lets power users queue next messages while Tina is actively streaming. */
import { useId, useRef, useState } from "react";
import { WebIcon } from "./Icons";
import type { MentionTarget } from "./lucian/LucianMentionPicker";
import styles from "./PromptQueueBar.module.css";

export interface QueuedAskPrompt {
  id: string;
  text: string;
  mentions: MentionTarget[];
  meetingId?: string;
}

export interface PromptQueueBarProps {
  items: QueuedAskPrompt[];
  busy?: boolean;
  onSendNow?: () => void;
  onRemove: (id: string) => void;
  onMoveUp: (id: string) => void;
  onClear: () => void;
}

export function PromptQueueBar({
  items,
  busy = true,
  onSendNow,
  onRemove,
  onMoveUp,
  onClear,
}: PromptQueueBarProps) {
  const [collapsed, setCollapsed] = useState(false);
  const listId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const removeBtnRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());

  if (items.length === 0) return null;

  return (
    <section
      className={styles.wrap}
      data-testid="prompt-queue-bar"
      aria-label="Queued follow-up messages"
    >
      <div className={styles.header}>
        <button
          ref={toggleRef}
          type="button"
          className={styles.toggle}
          aria-expanded={!collapsed}
          aria-controls={listId}
          onClick={() => setCollapsed((v) => !v)}
        >
          <WebIcon name="listChecks" size={12} />
          <span className={styles.title} aria-live="polite">
            Queued · {items.length} {items.length === 1 ? "message" : "messages"}
          </span>
          <span className={styles.hint}>
            {busy ? "Runs next automatically" : "Paused — click Send now"}
          </span>
          <span className={`${styles.chevron} ${!collapsed ? styles.chevronOpen : ""}`} aria-hidden="true">
            <WebIcon name="chevronDown" size={12} />
          </span>
        </button>
        <span className={styles.headerActions}>
          {!busy && onSendNow && (
            <button
              type="button"
              className={styles.sendNowBtn}
              onClick={onSendNow}
            >
              Send now
            </button>
          )}
          <button
            type="button"
            className={styles.clearBtn}
            aria-label="Clear queued messages"
            onClick={onClear}
          >
            Clear
          </button>
        </span>
      </div>

      {!collapsed && (
        <ol id={listId} className={styles.list}>
          {items.map((item, idx) => (
            <li key={item.id} className={styles.row}>
              <span className={styles.idx}>{idx + 1}</span>
              <span className={styles.text} title={item.text}>
                {item.text}
              </span>
              <span className={styles.rowActions}>
                {idx > 0 && (
                  <button
                    type="button"
                    className={styles.iconBtn}
                    aria-label={`Move queued message ${idx + 1} up`}
                    title="Move up"
                    onClick={() => {
                      onMoveUp(item.id);
                      if (typeof window !== "undefined") {
                        window.requestAnimationFrame(() => {
                          removeBtnRefs.current.get(item.id)?.focus();
                        });
                      }
                    }}
                  >
                    <WebIcon name="chevronUp" size={12} />
                  </button>
                )}
                <button
                  ref={(el) => {
                    if (el) removeBtnRefs.current.set(item.id, el);
                    else removeBtnRefs.current.delete(item.id);
                  }}
                  type="button"
                  className={styles.iconBtn}
                  aria-label={`Remove queued message ${idx + 1}`}
                  title="Remove"
                  onClick={() => {
                    const neighborId = items[idx + 1]?.id ?? items[idx - 1]?.id;
                    onRemove(item.id);
                    if (typeof window !== "undefined") {
                      window.requestAnimationFrame(() => {
                        if (neighborId) removeBtnRefs.current.get(neighborId)?.focus();
                        else toggleRef.current?.focus();
                      });
                    }
                  }}
                >
                  <WebIcon name="close" size={12} />
                </button>
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
