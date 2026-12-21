"use client";
/** HitlCards — Human-in-the-Loop clarification card (`ask_user`) registered via CopilotKit v2
 *  `useHumanInTheLoop` (`followUp: false`) and rendered strictly from server-sanitized
 *  `UiHitlQuestionPayload` projections (never raw model args). */
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useHumanInTheLoop } from "@copilotkit/react-core/v2/headless";
import { z } from "zod";
import { sanitizeToolUiPayload, type UiHitlQuestionPayload } from "../surfaces/chatMeta";
import { parsePromptContextBlocks } from "./chatComposerUtils";
import { WebIcon } from "./Icons";
import styles from "./ToolResultCards.module.css";
import ui from "./genUiCardsCompact.module.css";

export interface ToolCardHitlContextValue {
  onAnswer?: (answer: string) => void | boolean | Promise<boolean | void>;
  disabled?: boolean;
  isLatestAgentTurn?: boolean;
  nextUserAnswer?: string;
}

export const ToolCardHitlContext = createContext<ToolCardHitlContextValue>({});

function cleanUserReplySnippet(raw?: string): string {
  if (!raw) return "";
  const sentinels = ["<!--tina:user-input-below-->", "<!--tina:brief-reply-->"];
  let body = raw;
  let cutEnd = -1;
  for (const s of sentinels) {
    const idx = raw.lastIndexOf(s);
    if (idx >= 0 && idx + s.length > cutEnd) {
      cutEnd = idx + s.length;
    }
  }
  if (cutEnd >= 0) body = raw.slice(cutEnd);
  const stripped = parsePromptContextBlocks(body).body;
  const cleaned = stripped
    .replace(/^(?:\[[^\r\n]+\]\s*\r?\n)+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 140 ? `${cleaned.slice(0, 139)}…` : cleaned;
}

function HitlQuestionCardInner({
  payload,
  ctx,
}: {
  payload: UiHitlQuestionPayload;
  ctx: ToolCardHitlContextValue;
}) {
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [customText, setCustomText] = useState("");
  const [submittedAnswer, setSubmittedAnswer] = useState<string | null>(null);
  const submittedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const historicalAnswer = useMemo(() => cleanUserReplySnippet(ctx.nextUserAnswer), [ctx.nextUserAnswer]);
  const resolvedAnswer = submittedAnswer ?? (ctx.isLatestAgentTurn === false ? historicalAnswer || "Answered" : null);
  const isResolved = resolvedAnswer !== null;
  const canInteract = !isResolved && !ctx.disabled && typeof ctx.onAnswer === "function";

  const selectedLabels = useMemo(
    () => payload.options.filter((o) => selectedIds[o.id]).map((o) => o.label),
    [payload.options, selectedIds],
  );

  const submitAnswer = (raw: string) => {
    if (!canInteract || submittedRef.current) return;
    const maxLen = payload.mode === "multi" ? 640 : 240;
    const trimmed = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
    if (!trimmed) return;
    submittedRef.current = true;
    setSubmittedAnswer(trimmed);
    const rollback = () => {
      if (!mountedRef.current) return;
      submittedRef.current = false;
      setSubmittedAnswer(null);
    };
    try {
      const outcome = ctx.onAnswer?.(trimmed);
      if (outcome === false) {
        rollback();
      } else if (outcome && typeof (outcome as Promise<unknown>).then === "function") {
        void Promise.resolve(outcome).then(
          (val) => {
            if (val === false) rollback();
          },
          () => rollback(),
        );
      }
    } catch {
      rollback();
    }
  };

  const handleMultiSubmit = () => {
    const parts = [...selectedLabels];
    const custom = customText.trim();
    if (custom) parts.push(custom);
    if (parts.length === 0) return;
    submitAnswer(parts.join(", "));
  };

  const handleCustomSubmit = () => {
    const trimmed = customText.trim();
    if (!trimmed) return;
    if (payload.mode === "multi" && selectedLabels.length > 0) {
      submitAnswer([...selectedLabels, trimmed].join(", "));
    } else {
      submitAnswer(trimmed);
    }
  };

  return (
    <section
      className={`${styles.card} ${ui.card} ${isResolved ? styles.hitlCardResolved : styles.cardAccentInfo}`}
      aria-label={payload.question}
      aria-busy={(!isResolved && Boolean(ctx.disabled)) || undefined}
      data-testid="hitl-question-card"
    >
      <header className={`${styles.header} ${ui.header}`}>
        <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
          <span
            className={`${ui.headerIconPlain} ${isResolved ? ui.headerIconPlainMuted : ui.headerIconPlainInfo}`}
            aria-hidden="true"
          >
            <WebIcon name={isResolved ? "check" : "info"} size={13} />
          </span>
          <span className={styles.vizHeaderStack}>
            <span className={styles.hitlQuestionTitle}>{payload.question}</span>
            {payload.context && (
              <span className={styles.vizSubtitle} title={payload.context}>
                {payload.context}
              </span>
            )}
          </span>
        </span>
        <span className={`${styles.badge} ${isResolved || ctx.disabled ? styles.badgeMuted : styles.badgeInfo}`}>
          {isResolved
            ? "Answered"
            : ctx.disabled
              ? "Waiting for Tina…"
              : payload.mode === "multi"
                ? "Multi-select"
                : "Choose one"}
        </span>
      </header>

      {isResolved ? (
        <div className={styles.hitlResolvedBody} role="status">
          <WebIcon name="check" size={12} />
          <span className={styles.hitlResolvedText}>{resolvedAnswer}</span>
        </div>
      ) : (
        <div className={`${styles.hitlBody} ${ui.hitlBodyCompact}`}>
          <div className={styles.hitlOptions} role={payload.mode === "multi" ? "group" : undefined} aria-label={payload.question}>
            {payload.options.map((opt) => {
              const checked = Boolean(selectedIds[opt.id]);
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={!canInteract}
                  aria-pressed={payload.mode === "multi" ? checked : undefined}
                  className={`${styles.hitlOptionBtn} ${ui.hitlOptionCompact} ${checked ? styles.hitlOptionSelected : ""} ${opt.recommended ? styles.hitlOptionRec : ""}`}
                  onClick={() => {
                    if (payload.mode === "single") {
                      submitAnswer(opt.label);
                    } else {
                      setSelectedIds((prev) => ({ ...prev, [opt.id]: !prev[opt.id] }));
                    }
                  }}
                >
                  {payload.mode === "multi" && (
                    <span className={`${styles.hitlCheck} ${checked ? styles.hitlCheckOn : ""}`} aria-hidden="true">
                      {checked && <WebIcon name="check" size={10} />}
                    </span>
                  )}
                  <span className={styles.hitlOptionMain}>
                    <span className={styles.hitlOptionLabelRow}>
                      <span className={styles.hitlOptionLabel}>{opt.label}</span>
                      {opt.recommended && <span className={styles.badge}>Recommended</span>}
                    </span>
                    {opt.description && <span className={styles.hitlOptionDesc}>{opt.description}</span>}
                  </span>
                  {payload.mode === "single" && (
                    <span className={styles.hitlOptionArrow} aria-hidden="true">
                      <WebIcon name="chevronRight" size={12} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {payload.allow_custom && (
            <div className={styles.hitlCustomRow}>
              <input
                type="text"
                className={styles.hitlCustomInput}
                value={customText}
                maxLength={240}
                disabled={!canInteract}
                placeholder="Or type another answer…"
                aria-label="Other answer"
                onChange={(e) => setCustomText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    if (payload.mode === "multi") {
                      handleMultiSubmit();
                    } else {
                      handleCustomSubmit();
                    }
                  }
                }}
              />
              {payload.mode === "single" && (
                <button
                  type="button"
                  className={styles.ghostBtn}
                  disabled={!canInteract || !customText.trim()}
                  onClick={handleCustomSubmit}
                >
                  <span>Send</span>
                </button>
              )}
            </div>
          )}

          {payload.mode === "multi" && (
            <div className={styles.hitlFooter}>
              <span className={styles.hitlCount}>
                {selectedLabels.length} selected{customText.trim() ? " + custom" : ""}
              </span>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={!canInteract || (selectedLabels.length === 0 && !customText.trim())}
                onClick={handleMultiSubmit}
              >
                <span>{payload.submit_label || "Submit"}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function HitlQuestionCard({
  payload,
  hitlCtxOverride,
}: {
  payload: UiHitlQuestionPayload;
  hitlCtxOverride?: ToolCardHitlContextValue;
}) {
  const ctxFromTree = useContext(ToolCardHitlContext);
  const ctx = hitlCtxOverride ?? ctxFromTree;
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  return <HitlQuestionCardInner key={payloadKey} payload={payload} ctx={ctx} />;
}

/* ── CopilotKit v2 `useHumanInTheLoop` registration (strictly sanitized props, followUp: false) ── */
const HITL_QUESTION_SCHEMA = z.object({
  kind: z.literal("hitl_question"),
  version: z.literal(1),
  question: z.string(),
  context: z.string().optional(),
  mode: z.enum(["single", "multi"]),
  options: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      description: z.string().optional(),
      recommended: z.boolean().optional(),
    }),
  ),
  allow_custom: z.boolean(),
  submit_label: z.string().optional(),
});

function SafeAskUserRender(props: { args: Partial<z.infer<typeof HITL_QUESTION_SCHEMA>> }) {
  const clean = sanitizeToolUiPayload(props.args);
  if (!clean || clean.kind !== "hitl_question") return null;
  return <HitlQuestionCard payload={clean} />;
}

/** Registers TINA's `ask_user` Human-in-the-Loop clarification card via CopilotKit v2 `useHumanInTheLoop`.
 *  Must be mounted inside `<CopilotKitContext.Provider>` (`TinaCopilotProvider`). */
export function TinaHitlComponentsRegistry() {
  useHumanInTheLoop(
    {
      name: "ask_user",
      description: "Display a structured clarification question card with clickable options for the user.",
      parameters: HITL_QUESTION_SCHEMA,
      render: SafeAskUserRender,
      agentId: "tina",
      followUp: false,
    },
    [],
  );
  return null;
}
