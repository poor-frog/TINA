"use client";
/** VoicePersonaCard — Interactive “TINA ơi” voice assistant persona preview card wrapping
 *  LucianVoiceOrb (#458) with 4-state switcher (Idle / Listening / Thinking / Speaking) and
 *  automatic live syncing while a TTS voice preview is synthesizing or playing. */
import { useState, type ReactNode } from "react";
import { LucianVoiceOrb, type VoiceOrbState } from "./lucian/LucianVoiceOrb";
import styles from "./VoicePersonaCard.module.css";

const PERSONA_STATES: ReadonlyArray<{ id: VoiceOrbState; label: string }> = [
  { id: "idle", label: "Idle" },
  { id: "listen", label: "Listening" },
  { id: "think", label: "Thinking" },
  { id: "speak", label: "Speaking" },
];

export interface VoicePersonaCardProps {
  voiceName: string;
  loading?: boolean;
  statusText: string;
  ready: boolean;
  previewBusy?: boolean;
  previewPlaying?: boolean;
  wakePhrase?: string;
  compact?: boolean;
  showVoiceNamePlain?: boolean;
  action?: ReactNode;
}

export function VoicePersonaCard({
  voiceName,
  loading = false,
  statusText,
  ready,
  previewBusy = false,
  previewPlaying = false,
  wakePhrase = "TINA ơi",
  compact = false,
  showVoiceNamePlain = false,
  action,
}: VoicePersonaCardProps) {
  const [selectedState, setSelectedState] = useState<VoiceOrbState>("idle");

  const activeState: VoiceOrbState = previewPlaying
    ? "speak"
    : previewBusy
      ? "think"
      : selectedState;

  const captionByState: Record<VoiceOrbState, string> = {
    idle: `Ready to respond to “${wakePhrase}”`,
    listen: `Listening for “${wakePhrase}” in the room…`,
    think: previewBusy ? "Synthesizing voice sample…" : "Checking meeting & workspace context…",
    speak: previewPlaying
      ? `Playing ${voiceName} preview…`
      : `Speaking aloud in ${voiceName}’s voice`,
  };

  return (
    <section
      className={`${styles.card} ${compact ? styles.compact : ""}`}
      aria-label={compact ? "Assistant persona preview" : "Selected agent voice"}
      data-testid="voice-persona-card"
      data-persona-state={activeState}
    >
      <div className={styles.top}>
        <div className={styles.identity}>
          <div className={styles.orbWrap}>
            <LucianVoiceOrb
              state={activeState}
              size={compact ? 40 : 48}
              label={loading ? "Loading…" : showVoiceNamePlain ? voiceName : `TINA · ${voiceName}`}
              sublabel={captionByState[activeState]}
              onClick={() => {
                if (previewBusy || previewPlaying) return;
                const idx = PERSONA_STATES.findIndex((s) => s.id === selectedState);
                setSelectedState(PERSONA_STATES[(idx + 1) % PERSONA_STATES.length].id);
              }}
            />
          </div>
          <span
            className={`${styles.statusPill} ${ready ? styles.statusReady : styles.statusMuted}`}
          >
            <span className={styles.statusDot} aria-hidden="true" />
            <span>{statusText}</span>
          </span>
        </div>
        {action && <div className={styles.action}>{action}</div>}
      </div>

      <div className={styles.stateRow} role="group" aria-label="Preview assistant persona state">
        <span className={styles.stateHint}>
          {previewPlaying || previewBusy ? "Live preview" : "Persona state"}
        </span>
        <div className={styles.statePills}>
          {PERSONA_STATES.map((st) => {
            const active = activeState === st.id;
            return (
              <button
                key={st.id}
                type="button"
                className={`${styles.stateBtn} ${active ? styles.stateBtnActive : ""}`}
                aria-pressed={active}
                disabled={previewBusy || previewPlaying}
                onClick={() => setSelectedState(st.id)}
              >
                {st.label}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
