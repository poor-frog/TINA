"use client";
/** VoicePersonaCard — Interactive “TINA ơi” voice assistant persona stage wrapping the
 *  3D dot-sphere canvas `LucianVoiceOrb` (#458) with a gliding 4-state switcher
 *  (Idle / Listening / Thinking / Speaking) and live syncing during TTS voice previews. */
import { useState, type CSSProperties, type ReactNode } from "react";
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

  const activeIndex = Math.max(
    0,
    PERSONA_STATES.findIndex((s) => s.id === activeState),
  );

  const captionByState: Record<VoiceOrbState, string> = {
    idle: `Ready to respond to “${wakePhrase}”`,
    listen: `Listening for “${wakePhrase}” in the room…`,
    think: previewBusy ? "Synthesizing voice sample…" : "Checking meeting & workspace context…",
    speak: previewPlaying
      ? `Playing ${voiceName} preview…`
      : `Speaking aloud in ${voiceName}’s voice`,
  };

  const heroLabelByState: Record<VoiceOrbState, string> = {
    idle: loading ? "Loading…" : "Tap to speak",
    listen: "Listening",
    think: previewBusy ? "Synthesizing" : "Thinking",
    speak: "Speaking",
  };

  const cycleState = () => {
    if (previewBusy || previewPlaying) return;
    const idx = PERSONA_STATES.findIndex((s) => s.id === selectedState);
    setSelectedState(PERSONA_STATES[(idx + 1) % PERSONA_STATES.length].id);
  };

  if (compact) {
    return (
      <section
        className={`${styles.card} ${styles.compact}`}
        aria-label="Assistant persona preview"
        data-testid="voice-persona-card"
        data-persona-state={activeState}
      >
        <div className={styles.top}>
          <div className={styles.identity}>
            <div className={styles.orbWrap}>
              <LucianVoiceOrb
                state={activeState}
                size={42}
                label={loading ? "Loading…" : showVoiceNamePlain ? voiceName : `TINA · ${voiceName}`}
                sublabel={captionByState[activeState]}
                onClick={cycleState}
              />
            </div>
          </div>
          {action && <div className={styles.action}>{action}</div>}
        </div>

        <div className={styles.stateRow} role="group" aria-label="Preview assistant persona state">
          <span className={styles.stateHint}>
            {previewPlaying || previewBusy ? "Live preview" : "Persona state"}
          </span>
          <div
            className={styles.segmented}
            style={{ "--seg-index": activeIndex } as CSSProperties}
          >
            <span className={styles.segmentedThumb} aria-hidden="true" />
            {PERSONA_STATES.map((st) => {
              const active = activeState === st.id;
              return (
                <button
                  key={st.id}
                  type="button"
                  className={`${styles.segBtn} ${active ? styles.segBtnActive : ""}`}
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

  return (
    <section
      className={`${styles.card} ${styles.heroCard}`}
      aria-label="Selected agent voice"
      data-testid="voice-persona-card"
      data-persona-state={activeState}
    >
      <div className={styles.heroHeader}>
        <div className={styles.heroIdentity}>
          <span className={styles.heroVoiceName}>
            {loading ? "Loading…" : showVoiceNamePlain ? voiceName : `TINA · ${voiceName}`}
          </span>
        </div>
        {action && <div className={styles.action}>{action}</div>}
      </div>

      <div className={styles.heroStage}>
        <LucianVoiceOrb
          state={activeState}
          size={220}
          layout="centered"
          label={heroLabelByState[activeState]}
          ariaLabel="Preview voice orb state"
          onClick={cycleState}
        />

        <div
          className={styles.segmented}
          role="group"
          aria-label="Preview assistant persona state"
          style={{ "--seg-index": activeIndex } as CSSProperties}
        >
          <span className={styles.segmentedThumb} aria-hidden="true" />
          {PERSONA_STATES.map((st) => {
            const active = activeState === st.id;
            return (
              <button
                key={st.id}
                type="button"
                className={`${styles.segBtn} ${active ? styles.segBtnActive : ""}`}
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
