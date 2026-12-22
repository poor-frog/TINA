"use client";
/** ChatAmbientGlow — Shared Mint × Indigo × Blue 3-blob drifting aurora background
 *  for TINA's secondary chat drawers (`MeetingSidePanel`, `KnowledgeCopilotDrawer`,
 *  `BriefAssistantRail`). Pure GPU transform/opacity animation with calm quiet dimming
 *  during active conversations, subtle breathing while streaming, Light/Dark parity,
 *  and full `prefers-reduced-motion` support. */
import styles from "./ChatAmbientGlow.module.css";

export interface ChatAmbientGlowProps {
  /** Layout proportion tuned for full-screen hero, floating panel, or narrow side drawer. */
  variant?: "hero" | "panel" | "drawer";
  /** `idle` gives full welcoming presence on empty chat; `quiet` softens behind prose. */
  mode?: "idle" | "quiet";
  /** Adds a subtle breathing boost while Tina is streaming or voice dictation is active. */
  active?: boolean;
  className?: string;
}

export function ChatAmbientGlow({
  variant = "drawer",
  mode = "idle",
  active = false,
  className = "",
}: ChatAmbientGlowProps) {
  return (
    <div
      className={`${styles.glow} ${styles[variant]} ${mode === "quiet" ? styles.quiet : styles.idle} ${active ? styles.active : ""} ${className}`.trim()}
      aria-hidden="true"
      data-testid="chat-ambient-glow"
      data-variant={variant}
      data-mode={mode}
      data-active={active ? "true" : undefined}
    >
      <span className={`${styles.blob} ${styles.mint}`} />
      <span className={`${styles.blob} ${styles.indigo}`} />
      <span className={`${styles.blob} ${styles.blue}`} />
    </div>
  );
}
