"use client";
/** OpenUiBlockRenderer — Safe, pre-screened, ErrorBoundary-guarded progressive renderer for fenced
 *  ```openui blocks inside TINA's 4 chat surfaces. Supports gentle syntax self-repair, fullscreen
 *  expand modal, per-canvas Copy Markdown & Save Note, and strict allowlist action validation. */
import "./disableDevtools";
import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import {
  Renderer,
  type LibraryActionEvent,
  type ParseResult,
} from "@openuidev/react-lang";
import { OPEN_ENTITY_EVENT, dispatchOpenMeeting, dispatchOpenView } from "../../canvas/actions";
import { saveReplyToKnowledge } from "../chatComposerUtils";
import { WebIcon } from "../Icons";
import { emitWebToast } from "../lucian/webToast";
import { OpenUiExpandModal } from "./OpenUiExpandModal";
import { createOpenUiFormStateStore } from "./OpenUiForms";
import {
  TinaOpenUiRuntimeContext,
  tinaOpenUiLibrary,
  type TinaOpenUiRuntimeContextValue,
} from "./library";
import {
  MAX_OPENUI_BLOCK_CHARS,
  MAX_OPENUI_BLOCKS_PER_MSG,
  hashStringFnv1a,
  isDestructiveFollowUpPrompt,
  openuiToMarkdown,
  repairOpenUiSyntax,
  safeText,
  screenOpenUiCode,
  validateOpenUiEntityTarget,
  validateOpenUiMeetingTarget,
  validateOpenUiViewTarget,
} from "./openuiGuard";
import styles from "./openui.module.css";

export { MAX_OPENUI_BLOCKS_PER_MSG, MAX_OPENUI_BLOCK_CHARS };

const RETRY_LAYOUT_PROMPT =
  "Regenerate the previous interactive view using valid positional OpenUI syntax.";

interface ErrorBoundaryState {
  hasError: boolean;
}

class OpenUiErrorBoundary extends Component<
  { resetKey: string; fallback: ReactNode; children: ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Contained locally so malformed model output never breaks the surrounding chat thread.
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}

function OpenUiFallback({
  reason,
  code,
  onRetry,
  retrying = false,
}: {
  reason: string;
  code: string;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  const [showRaw, setShowRaw] = useState(false);
  return (
    <div className={styles.fallback} data-testid="openui-fallback">
      <div className={styles.fallbackHead}>
        <span>{reason}</span>
        <div className={styles.fallbackActions}>
          {onRetry && (
            <button
              type="button"
              className={`${styles.fallbackBtn} ${styles.fallbackBtnPrimary}`}
              disabled={retrying}
              onClick={onRetry}
            >
              {retrying ? "Retrying…" : "Retry layout"}
            </button>
          )}
          {code.trim() && (
            <button
              type="button"
              className={styles.fallbackBtn}
              onClick={() => setShowRaw((v) => !v)}
            >
              {showRaw ? "Hide raw layout" : "Show raw layout"}
            </button>
          )}
        </div>
      </div>
      {showRaw && <pre className={styles.fallbackPre}>{code}</pre>}
    </div>
  );
}

function dispatchValidatedEntity(path: unknown, slug?: unknown): boolean {
  const target = validateOpenUiEntityTarget(path, slug);
  if (!target || typeof window === "undefined") return false;
  return window.dispatchEvent(
    new CustomEvent(OPEN_ENTITY_EVENT, {
      detail: { path: target.path, ...(target.slug ? { slug: target.slug } : {}) },
      cancelable: true,
    }),
  );
}

function dispatchValidatedMeeting(meetingId: unknown, seekMs?: unknown, autoPlay?: boolean): boolean {
  const target = validateOpenUiMeetingTarget(meetingId, seekMs);
  if (!target) return false;
  return dispatchOpenMeeting(
    {
      meetingId: target.meetingId,
      ...(target.seekMs !== undefined ? { seekMs: target.seekMs } : {}),
      ...(autoPlay ? { autoPlay: true } : {}),
    },
    { userInitiated: true },
  );
}

function dispatchValidatedView(view: unknown): boolean {
  const target = validateOpenUiViewTarget(view);
  if (!target) return false;
  return dispatchOpenView({ view: target }, { userInitiated: true });
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to execCommand fallback */
    }
  }
  if (typeof document !== "undefined" && typeof document.execCommand === "function") {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      document.body.removeChild(ta);
    }
  }
  return false;
}

function extractCanvasTitle(code: string): string {
  const m = /Canvas\(\s*"((?:\\.|[^"\\])*)"/.exec(code);
  if (!m) return "Interactive View";
  try {
    return (JSON.parse(`"${m[1]}"`) as string).slice(0, 120) || "Interactive View";
  } catch {
    return m[1].slice(0, 120) || "Interactive View";
  }
}

export function OpenUiBlockRenderer({
  code,
  closed,
  openUiIndex,
  isStreaming = false,
  interactive = true,
  allowFollowUp = true,
  allowEntityNavigation = true,
  canSave = false,
  canMutate = false,
  tainted = false,
  saveSlug,
  onCanvasSaved,
  onWorkspaceMutated,
  onFollowUp,
}: {
  code: string;
  closed: boolean;
  openUiIndex: number;
  isStreaming?: boolean;
  interactive?: boolean;
  allowFollowUp?: boolean;
  allowEntityNavigation?: boolean;
  canSave?: boolean;
  canMutate?: boolean;
  tainted?: boolean;
  saveSlug?: string;
  onCanvasSaved?: (path: string) => void;
  onWorkspaceMutated?: () => void;
  onFollowUp?: (prompt: string) => void | boolean | Promise<boolean | void>;
}) {
  const [parseState, setParseState] = useState<{ hash: string; result: ParseResult } | null>(null);
  const [errorState, setErrorState] = useState<{ hash: string; failed: boolean } | null>(null);
  const [repairState, setRepairState] = useState<{
    sourceHash: string;
    repaired: string;
    hadOriginalRoot: boolean;
    rejected?: boolean;
  } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [expandTriggerEl, setExpandTriggerEl] = useState<HTMLElement | null>(null);
  const [copyCanvasState, setCopyCanvasState] = useState<"idle" | "copied">("idle");
  const [saveCanvasState, setSaveCanvasState] = useState<"idle" | "saving" | "saved">("idle");
  const [retryPending, setRetryPending] = useState(false);

  const followUpPendingRef = useRef(false);
  const savingCanvasRef = useRef(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const onFollowUpRef = useRef(onFollowUp);
  onFollowUpRef.current = onFollowUp;
  const onCanvasSavedRef = useRef(onCanvasSaved);
  onCanvasSavedRef.current = onCanvasSaved;
  const onWorkspaceMutatedRef = useRef(onWorkspaceMutated);
  onWorkspaceMutatedRef.current = onWorkspaceMutated;

  const sourceHash = useMemo(() => hashStringFnv1a(code), [code]);
  const activelyStreaming = Boolean(isStreaming && !closed);

  // Use gently repaired code ONLY when bound to the current sourceHash (after settled parse error) and not rolled back
  const usingRepaired = Boolean(
    !activelyStreaming && repairState?.sourceHash === sourceHash && !repairState.rejected,
  );
  const effectiveCode = usingRepaired && repairState ? repairState.repaired : code;
  const effectiveHash = useMemo(() => hashStringFnv1a(effectiveCode), [effectiveCode]);
  const formStore = useMemo(() => createOpenUiFormStateStore(effectiveHash), [effectiveHash]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
      if (saveTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, []);

  const screen = useMemo(() => screenOpenUiCode(effectiveCode), [effectiveCode]);
  const parseResult = parseState?.hash === effectiveHash ? parseState.result : null;
  const renderFailed = errorState?.hash === effectiveHash ? errorState.failed : false;

  const hasRoot = Boolean(
    parseResult?.root || (parseResult as { rootExpression?: unknown } | null)?.rootExpression,
  );
  const hasParseErrors = Boolean(parseResult?.meta?.errors && parseResult.meta.errors.length > 0);
  const initialTerminalFailure = !activelyStreaming && (renderFailed || (parseResult !== null && !hasRoot));

  // Roll back repair if the repaired code fails worse than an original partial root
  useEffect(() => {
    if (!usingRepaired || !repairState?.hadOriginalRoot) return;
    if (renderFailed || (parseResult !== null && !hasRoot)) {
      setRepairState((cur) => (cur && cur.sourceHash === sourceHash ? { ...cur, rejected: true } : cur));
    }
  }, [hasRoot, parseResult, renderFailed, repairState?.hadOriginalRoot, sourceHash, usingRepaired]);

  // Memoize 1-shot syntax repair candidate once on settled terminal failure or partial parse error
  const repairCandidate = useMemo(() => {
    if (activelyStreaming) return null;
    if (!initialTerminalFailure && !hasParseErrors) return null;
    if (repairState?.sourceHash === sourceHash) return null;
    return repairOpenUiSyntax(code);
  }, [activelyStreaming, code, hasParseErrors, initialTerminalFailure, repairState?.sourceHash, sourceHash]);

  useEffect(() => {
    if (!repairCandidate) return;
    setRepairState({ sourceHash, repaired: repairCandidate, hadOriginalRoot: hasRoot });
  }, [hasRoot, repairCandidate, sourceHash]);

  const handleParseResult = useCallback(
    (res: ParseResult | null) => {
      setParseState(res ? { hash: effectiveHash, result: res } : null);
    },
    [effectiveHash],
  );

  const dispatchFollowUpLiteral = useCallback(
    (rawPrompt: string, trackRetry = false) => {
      const cb = onFollowUpRef.current;
      if (!interactive || !allowFollowUp || !cb || followUpPendingRef.current) return;
      const trimmed = rawPrompt.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);
      if (!trimmed || isDestructiveFollowUpPrompt(trimmed)) return;
      followUpPendingRef.current = true;
      if (trackRetry) setRetryPending(true);
      const release = () => {
        if (mountedRef.current) {
          followUpPendingRef.current = false;
          if (trackRetry) setRetryPending(false);
        }
      };
      try {
        const out = cb(trimmed);
        if (out && typeof (out as Promise<unknown>).then === "function") {
          void Promise.resolve(out).finally(release);
        } else {
          release();
        }
      } catch {
        release();
      }
    },
    [allowFollowUp, interactive],
  );

  const handleAction = useCallback(
    (event: LibraryActionEvent<typeof tinaOpenUiLibrary>) => {
      const params = (event.params ?? {}) as Record<string, unknown>;
      switch (event.type) {
        case "OpenEntity":
          if (allowEntityNavigation && dispatchValidatedEntity(params.path, params.slug)) setExpanded(false);
          return;
        case "OpenMeeting":
          if (dispatchValidatedMeeting(params.meetingId, params.seekMs)) setExpanded(false);
          return;
        case "OpenView":
          if (dispatchValidatedView(params.view)) setExpanded(false);
          return;
        case "CopyText": {
          const text = safeText(params.text, 8_000);
          if (!text) return;
          void copyTextWithFallback(text).then((ok) => {
            if (ok) emitWebToast("Copied to clipboard");
            else emitWebToast({ message: "Could not copy to clipboard.", tone: "error" });
          });
          return;
        }
        case "AskFollowUp": {
          setExpanded(false);
          dispatchFollowUpLiteral(safeText(params.prompt, 400));
          return;
        }
        default:
          // Fail closed: ignore any unrecognized or built-in action (including OpenUrl / ContinueConversation).
          return;
      }
    },
    [allowEntityNavigation, dispatchFollowUpLiteral],
  );

  const handleRendererErrors = useCallback(
    (errors: ReadonlyArray<{ code?: string }>) => {
      if (activelyStreaming) return;
      if (
        errors.some(
          (e) =>
            e?.code === "render-error" ||
            e?.code === "runtime/render-error" ||
            e?.code === "parse-failed" ||
            e?.code === "parser/parse-failed",
        )
      ) {
        setErrorState({ hash: effectiveHash, failed: true });
      }
    },
    [activelyStreaming, effectiveHash],
  );

  const handleCopyCanvas = useCallback(() => {
    const md = openuiToMarkdown(`\`\`\`openui\n${effectiveCode}\n\`\`\``).trim();
    if (!md) {
      emitWebToast({ message: "Nothing to copy from this view.", tone: "error" });
      return;
    }
    void copyTextWithFallback(md).then((ok) => {
      if (ok) {
        emitWebToast("Copied canvas as Markdown");
        if (mountedRef.current) {
          setCopyCanvasState("copied");
          if (typeof window !== "undefined") {
            if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
            copyTimerRef.current = window.setTimeout(() => {
              if (mountedRef.current) setCopyCanvasState("idle");
            }, 1800);
          }
        }
      } else {
        emitWebToast({ message: "Could not copy canvas.", tone: "error" });
      }
    });
  }, [effectiveCode]);

  const handleSaveCanvas = useCallback(() => {
    if (!canSave || savingCanvasRef.current) return;
    const fenced = `\`\`\`openui\n${effectiveCode}\n\`\`\``;
    const titleHint = extractCanvasTitle(effectiveCode);
    savingCanvasRef.current = true;
    setSaveCanvasState("saving");
    void saveReplyToKnowledge({
      replyText: fenced,
      titleHint,
      ...(saveSlug ? { slug: saveSlug } : {}),
    })
      .then(({ path }) => {
        emitWebToast({ message: `Saved canvas to Knowledge: ${path}`, tone: "success" });
        onCanvasSavedRef.current?.(path);
        if (mountedRef.current) {
          setSaveCanvasState("saved");
          if (typeof window !== "undefined") {
            if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
            saveTimerRef.current = window.setTimeout(() => {
              if (mountedRef.current) setSaveCanvasState("idle");
            }, 2000);
          }
        }
      })
      .catch((err) => {
        emitWebToast({
          message: err instanceof Error ? err.message : "Could not save canvas.",
          tone: "error",
        });
        if (mountedRef.current) setSaveCanvasState("idle");
      })
      .finally(() => {
        savingCanvasRef.current = false;
      });
  }, [canSave, effectiveCode, saveSlug]);

  const handleExpandCanvas = useCallback((triggerEl: HTMLButtonElement | null) => {
    setExpandTriggerEl(triggerEl);
    setExpanded(true);
  }, []);

  const canRetryLayout = Boolean(
    !activelyStreaming && interactive && allowFollowUp && typeof onFollowUp === "function",
  );
  const handleRetryLayout = useCallback(() => {
    dispatchFollowUpLiteral(RETRY_LAYOUT_PROMPT, true);
  }, [dispatchFollowUpLiteral]);

  const runtimeCtx = useMemo<TinaOpenUiRuntimeContextValue>(
    () => ({
      interactive: interactive && typeof onFollowUp === "function",
      allowFollowUp: Boolean(allowFollowUp && typeof onFollowUp === "function"),
      canSave,
      canMutate: Boolean(canMutate && !activelyStreaming),
      tainted: Boolean(tainted),
      defaultWorkspaceSlug: saveSlug,
      isExpanded: false,
      formStore,
      copyCanvasState,
      saveCanvasState,
      onEntityClick: allowEntityNavigation
        ? (path, slug) => {
            if (dispatchValidatedEntity(path, slug)) setExpanded(false);
          }
        : undefined,
      onMeetingClick: (meetingId, seekMs, autoPlay) => {
        if (dispatchValidatedMeeting(meetingId, seekMs, autoPlay)) setExpanded(false);
      },
      onOpenView: (view) => {
        if (dispatchValidatedView(view)) setExpanded(false);
      },
      onWorkspaceMutated: () => {
        onWorkspaceMutatedRef.current?.();
      },
      onCopyCanvas: handleCopyCanvas,
      onSaveCanvas: canSave ? handleSaveCanvas : undefined,
      onExpandCanvas: handleExpandCanvas,
    }),
    [
      activelyStreaming,
      allowEntityNavigation,
      allowFollowUp,
      canMutate,
      canSave,
      copyCanvasState,
      formStore,
      handleCopyCanvas,
      handleExpandCanvas,
      handleSaveCanvas,
      interactive,
      onFollowUp,
      saveCanvasState,
      saveSlug,
      tainted,
    ],
  );

  const expandedRuntimeCtx = useMemo<TinaOpenUiRuntimeContextValue>(
    () => ({
      ...runtimeCtx,
      isExpanded: true,
      onExpandCanvas: undefined,
    }),
    [runtimeCtx],
  );

  if (openUiIndex >= MAX_OPENUI_BLOCKS_PER_MSG) {
    return (
      <div className={styles.host}>
        <OpenUiFallback
          reason={`Interactive view limit reached (max ${MAX_OPENUI_BLOCKS_PER_MSG} per reply).`}
          code={code}
        />
      </div>
    );
  }

  if (!screen.ok) {
    return (
      <div className={styles.host}>
        <OpenUiFallback
          reason={screen.reason || "Interactive layout did not pass safety checks."}
          code={code.slice(0, 4_000)}
          onRetry={canRetryLayout ? handleRetryLayout : undefined}
          retrying={retryPending}
        />
      </div>
    );
  }

  const trimmedEmpty = !effectiveCode.trim();
  if (!activelyStreaming && trimmedEmpty) {
    return (
      <div className={styles.host}>
        <OpenUiFallback
          reason="Interactive layout was empty."
          code=""
          onRetry={canRetryLayout ? handleRetryLayout : undefined}
          retrying={retryPending}
        />
      </div>
    );
  }

  const looksLikeRootReady = /^\s*root\s*=\s*Canvas\s*\(/m.test(effectiveCode);
  const showStreamingSkeleton = activelyStreaming && !hasRoot && !(parseResult === null && looksLikeRootReady);
  // Wait for 1-shot syntax repair before showing terminal fallback if a repair candidate exists
  const pendingRepair = Boolean(repairCandidate);
  const terminalFailure = initialTerminalFailure && !pendingRepair;
  const resetKey = `${closed ? "c" : "s"}:${effectiveHash}`;
  const canvasTitle = extractCanvasTitle(effectiveCode);

  return (
    <div className={styles.host} data-testid="openui-block-host">
      <TinaOpenUiRuntimeContext.Provider value={runtimeCtx}>
        <OpenUiErrorBoundary
          resetKey={resetKey}
          fallback={
            <OpenUiFallback
              reason="Interactive layout could not be rendered."
              code={code}
              onRetry={canRetryLayout ? handleRetryLayout : undefined}
              retrying={retryPending}
            />
          }
        >
          {showStreamingSkeleton && (
            <div className={styles.skeleton} role="status" aria-live="polite" data-testid="openui-streaming-skeleton">
              <span className={styles.skeletonHead}>
                <WebIcon name="sparkleSmall" size={12} />
                <span>Building interactive view…</span>
              </span>
              <span className={styles.skeletonBar} style={{ width: "68%" }} />
              <span className={styles.skeletonBar} style={{ width: "92%" }} />
              <span className={styles.skeletonBar} style={{ width: "48%" }} />
            </div>
          )}
          {!terminalFailure && (
            <div aria-hidden={expanded || undefined}>
              <Renderer
                library={tinaOpenUiLibrary}
                response={effectiveCode}
                isStreaming={activelyStreaming}
                publishObservability={false}
                onAction={handleAction}
                onParseResult={handleParseResult}
                onError={handleRendererErrors}
              />
            </div>
          )}
          {terminalFailure && (
            <OpenUiFallback
              reason="Interactive layout syntax was incomplete."
              code={code}
              onRetry={canRetryLayout ? handleRetryLayout : undefined}
              retrying={retryPending}
            />
          )}
        </OpenUiErrorBoundary>
      </TinaOpenUiRuntimeContext.Provider>

      <OpenUiExpandModal
        open={expanded && !terminalFailure}
        title={canvasTitle}
        returnFocusTo={expandTriggerEl}
        onClose={() => setExpanded(false)}
      >
        <TinaOpenUiRuntimeContext.Provider value={expandedRuntimeCtx}>
          <OpenUiErrorBoundary
            resetKey={`modal:${resetKey}`}
            fallback={<OpenUiFallback reason="Interactive layout could not be rendered." code={code} />}
          >
            <Renderer
              library={tinaOpenUiLibrary}
              response={effectiveCode}
              isStreaming={false}
              publishObservability={false}
              onAction={handleAction}
            />
          </OpenUiErrorBoundary>
        </TinaOpenUiRuntimeContext.Provider>
      </OpenUiExpandModal>
    </div>
  );
}
