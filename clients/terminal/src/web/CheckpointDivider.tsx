"use client";
/** CheckpointDivider — Conversation & workspace checkpoint marker with safe fork / revert actions. */
import { useId, useState } from "react";
import { WebIcon } from "./Icons";
import styles from "./CheckpointDivider.module.css";

const SHA_RE = /^[0-9a-f]{7,40}$/i;

export interface CheckpointDividerProps {
  commit?: string;
  label?: string;
  disabled?: boolean;
  onBranchFromHere?: () => void;
  onRequestRevert?: (commitSha: string) => void;
}

export function CheckpointDivider({
  commit,
  label,
  disabled = false,
  onBranchFromHere,
  onRequestRevert,
}: CheckpointDividerProps) {
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsId = useId();
  const hasRealSha = Boolean(commit && SHA_RE.test(commit.trim()));
  const shortSha = hasRealSha && commit ? commit.trim().slice(0, 7) : "";

  return (
    <div className={styles.wrap} data-testid="checkpoint-divider">
      <div className={styles.rail}>
        <span className={styles.line} aria-hidden="true" />
        <button
          type="button"
          className={`${styles.pill} ${actionsOpen ? styles.pillOpen : ""}`}
          aria-expanded={actionsOpen}
          aria-controls={actionsId}
          disabled={disabled}
          onClick={() => setActionsOpen((v) => !v)}
        >
          <WebIcon name="gitBranch" size={11} />
          <span>{label || (shortSha ? `Checkpoint · ${shortSha}` : "Checkpoint")}</span>
        </button>
        <span className={styles.line} aria-hidden="true" />
      </div>

      {actionsOpen && (
        <div id={actionsId} className={styles.actionsBar} role="group" aria-label="Checkpoint actions">
          {onBranchFromHere && (
            <button
              type="button"
              className={styles.actionBtn}
              disabled={disabled}
              onClick={() => {
                setActionsOpen(false);
                onBranchFromHere();
              }}
            >
              <WebIcon name="gitBranch" size={12} />
              <span>Branch chat from here</span>
            </button>
          )}
          {hasRealSha && commit && onRequestRevert && (
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.revertBtn}`}
              disabled={disabled}
              onClick={() => {
                setActionsOpen(false);
                onRequestRevert(commit.trim());
              }}
            >
              <WebIcon name="rotateCcw" size={12} />
              <span>Ask Tina to revert {shortSha}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
