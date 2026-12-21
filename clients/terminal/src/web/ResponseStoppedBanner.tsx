"use client";
/** ResponseStoppedBanner — Unified stopped-response status strip shared across chat drawers
 *  (MeetingSidePanel, KnowledgeCopilotDrawer, BriefAssistantRail) to match AskTinaView 1:1.
 *  Shows "Response stopped." even after partial output, with a primary Continue action on the
 *  latest partial reply and a Retry action to re-run the prompt from scratch. */
import { CircleStop, CornerDownRight } from "lucide-react";
import { WebIcon } from "./Icons";
import styles from "./ResponseStoppedBanner.module.css";

export function ResponseStoppedBanner({
  canContinue = false,
  disabled = false,
  compact = false,
  onContinue,
  onRetry,
}: {
  canContinue?: boolean;
  disabled?: boolean;
  compact?: boolean;
  onContinue?: () => void;
  onRetry: () => void;
}) {
  return (
    <div
      role="status"
      className={`${styles.banner} ${compact ? styles.compact : ""}`.trim()}
      data-testid="response-stopped-banner"
    >
      <span className={styles.label}>
        <CircleStop size={13} strokeWidth={1.7} aria-hidden="true" />
        <span>Response stopped.</span>
      </span>
      {!disabled && (
        <span className={styles.actions}>
          {canContinue && onContinue && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnContinue}`}
              onClick={onContinue}
            >
              <CornerDownRight size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>Continue</span>
            </button>
          )}
          <button type="button" className={styles.btn} onClick={onRetry}>
            <WebIcon name="refresh" size={12} />
            <span>Retry</span>
          </button>
        </span>
      )}
    </div>
  );
}
