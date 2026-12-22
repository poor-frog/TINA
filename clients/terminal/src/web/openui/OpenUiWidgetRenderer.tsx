"use client";
/** OpenUiWidgetRenderer — Lazy, pre-screened, ErrorBoundary-guarded renderer for fenced
 *  ```openui-widget blocks powered by `@openuidev/intelligent-ui-library`'s safe subset.
 *  Mounts a single `<Renderer>` at a time (hydrating state across inline <-> Expand modal),
 *  applies resolved opaque Light/Dark theme tokens, 1-shot mode-aware syntax self-repair,
 *  `onError` handling, chunk-reload vs LLM Retry, Copy toast feedback, and source inspection. */
import "./disableDevtools";
import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { Code2, Maximize2 } from "lucide-react";
import { Renderer, type LibraryActionEvent, type OpenUIError, type ParseResult } from "@openuidev/react-lang";
import { WebIcon } from "../Icons";
import { emitWebToast } from "../lucian/webToast";
import { OpenUiExpandModal } from "./OpenUiExpandModal";
import {
  MAX_OPENUI_BLOCKS_PER_MSG,
  copyTextWithFallback,
  hashStringFnv1a,
  isDestructiveFollowUpPrompt,
  repairOpenUiSyntax,
  screenWidgetOpenUiCode,
} from "./openuiGuard";
import styles from "./openui.module.css";

const RETRY_WIDGET_PROMPT =
  "Regenerate the previous ```openui-widget using valid positional syntax.";

interface WidgetErrorBoundaryState {
  hasError: boolean;
}

class WidgetErrorBoundary extends Component<
  { resetKey: string; fallback: ReactNode; children: ReactNode },
  WidgetErrorBoundaryState
> {
  state: WidgetErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): WidgetErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Keep malformed widget output contained inside the chat bubble.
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

type WidgetModule = typeof import("./widgetLibrary");

let cachedWidgetModPromise: Promise<WidgetModule> | null = null;
function loadWidgetModule(): Promise<WidgetModule> {
  if (!cachedWidgetModPromise) {
    cachedWidgetModPromise = import("./widgetLibrary").catch((err) => {
      cachedWidgetModPromise = null;
      throw err;
    });
  }
  return cachedWidgetModPromise;
}

function makeLazyWidgetInner() {
  return lazy(async () => {
    const mod = await loadWidgetModule();
    function WidgetInner({
      code,
      isStreaming,
      initialState,
      onStateUpdate,
      onAction,
      onParseResult,
      onError,
    }: {
      code: string;
      isStreaming: boolean;
      initialState?: Record<string, unknown>;
      onStateUpdate: (state: Record<string, unknown>) => void;
      onAction: (event: LibraryActionEvent<unknown>) => void;
      onParseResult: (result: ParseResult | null) => void;
      onError: (errors: OpenUIError[]) => void;
    }) {
      const mode = mod.useTinaThemeMode();
      return (
        <mod.WidgetThemeProvider
          mode={mode}
          lightTheme={mod.TINA_WIDGET_LIGHT_THEME}
          darkTheme={mod.TINA_WIDGET_DARK_THEME}
        >
          <Renderer
            library={mod.widgetLibrary}
            response={code}
            isStreaming={isStreaming}
            initialState={initialState}
            onStateUpdate={onStateUpdate}
            publishObservability={false}
            onAction={onAction}
            onParseResult={onParseResult}
            onError={onError}
          />
        </mod.WidgetThemeProvider>
      );
    }
    return { default: WidgetInner };
  });
}

function extractWidgetTitle(code: string): string {
  const lines = code.split(/\r?\n/);
  let inStr: '"' | "'" | null = null;
  let escaped = false;
  for (const line of lines) {
    for (let i = 0; i < line.length; i += 1) {
      const c = line[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === inStr) inStr = null;
        continue;
      }
      if (c === "#" || (c === "/" && i + 1 < line.length && line[i + 1] === "/")) break;
      if (c === '"' || c === "'") {
        inStr = c;
        continue;
      }
      if (line.startsWith("Title(", i)) {
        const rest = line.slice(i + 6).trimStart();
        const dq = /^"((?:\\.|[^"\\])*)"/.exec(rest);
        if (dq) {
          try {
            return (JSON.parse(`"${dq[1]}"`) as string).slice(0, 80) || "Interactive Widget";
          } catch {
            return dq[1].slice(0, 80) || "Interactive Widget";
          }
        }
        const sq = /^'((?:\\.|[^'\\])*)'/.exec(rest);
        if (sq) return sq[1].slice(0, 80) || "Interactive Widget";
      }
    }
  }
  return "Interactive Widget";
}

function WidgetShimmer() {
  return (
    <div className={styles.widgetShimmer} role="status" aria-label="Loading interactive widget">
      <div className={styles.widgetShimmerLine} />
      <div className={styles.widgetShimmerLineShort} />
      <div className={styles.widgetShimmerBlock} />
    </div>
  );
}

function WidgetFallback({
  reason,
  code,
  actionLabel = "Retry widget",
  onRetry,
  retrying = false,
}: {
  reason: string;
  code: string;
  actionLabel?: string;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  const [showRaw, setShowRaw] = useState(false);
  return (
    <div className={styles.fallback} data-testid="openui-widget-fallback">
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
              {retrying ? "Retrying…" : actionLabel}
            </button>
          )}
          {code.trim() && (
            <button
              type="button"
              className={styles.fallbackBtn}
              onClick={() => setShowRaw((cur) => !cur)}
            >
              {showRaw ? "Hide code" : "Show code"}
            </button>
          )}
        </div>
      </div>
      {showRaw && <pre className={styles.fallbackPre}>{code}</pre>}
    </div>
  );
}

export function OpenUiWidgetRenderer({
  code,
  closed,
  openUiIndex,
  isStreaming = false,
  interactive = true,
  allowFollowUp = true,
  onFollowUp,
}: {
  code: string;
  closed: boolean;
  openUiIndex: number;
  isStreaming?: boolean;
  interactive?: boolean;
  allowFollowUp?: boolean;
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
  const [showCode, setShowCode] = useState(false);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [expandTriggerEl, setExpandTriggerEl] = useState<HTMLElement | null>(null);
  const [retryPending, setRetryPending] = useState(false);
  const [chunkRetryNonce, setChunkRetryNonce] = useState(0);

  const widgetStateRef = useRef<Record<string, unknown>>({});
  const stateHashRef = useRef<string>("");
  const copyTimerRef = useRef<number | null>(null);
  const retryPendingRef = useRef(false);
  const mountedRef = useRef(true);
  const onFollowUpRef = useRef(onFollowUp);
  onFollowUpRef.current = onFollowUp;

  const LazyWidgetInner = useMemo(() => makeLazyWidgetInner(), [chunkRetryNonce]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const sourceHash = useMemo(() => hashStringFnv1a(code), [code]);
  const activelyStreaming = Boolean(isStreaming && !closed);

  // Close modal automatically if streaming resumes on the same block.
  useEffect(() => {
    if (activelyStreaming && expanded) setExpanded(false);
  }, [activelyStreaming, expanded]);

  const usingRepaired = Boolean(
    !activelyStreaming && repairState?.sourceHash === sourceHash && !repairState.rejected,
  );
  const effectiveCode = usingRepaired && repairState ? repairState.repaired : code;
  const effectiveHash = useMemo(() => hashStringFnv1a(effectiveCode), [effectiveCode]);

  if (stateHashRef.current !== effectiveHash) {
    stateHashRef.current = effectiveHash;
    widgetStateRef.current = {};
  }

  const screen = useMemo(() => screenWidgetOpenUiCode(effectiveCode), [effectiveCode]);
  const title = useMemo(() => extractWidgetTitle(effectiveCode), [effectiveCode]);

  const parseResult = parseState?.hash === effectiveHash ? parseState.result : null;
  const renderFailed = errorState?.hash === effectiveHash ? errorState.failed : false;
  const hasRoot = Boolean(
    parseResult?.root || (parseResult as { rootExpression?: unknown } | null)?.rootExpression,
  );
  const hasParseErrors = Boolean(parseResult?.meta?.errors && parseResult.meta.errors.length > 0);
  const initialTerminalFailure = !activelyStreaming && (renderFailed || (parseResult !== null && !hasRoot));

  // Roll back repair if the repaired widget fails to produce a root or throws render errors.
  useEffect(() => {
    if (!usingRepaired || !repairState?.hadOriginalRoot) return;
    if (renderFailed || (parseResult !== null && !hasRoot)) {
      setRepairState((cur) => (cur && cur.sourceHash === sourceHash ? { ...cur, rejected: true } : cur));
    }
  }, [hasRoot, parseResult, renderFailed, repairState?.hadOriginalRoot, sourceHash, usingRepaired]);

  // 1-shot mode-aware gentle syntax self-repair (never widens widget security policy).
  const repairCandidate = useMemo(() => {
    if (activelyStreaming) return null;
    if (!initialTerminalFailure && !hasParseErrors) return null;
    if (repairState?.sourceHash === sourceHash) return null;
    return repairOpenUiSyntax(code, { mode: "widget" });
  }, [activelyStreaming, code, hasParseErrors, initialTerminalFailure, repairState?.sourceHash, sourceHash]);

  useEffect(() => {
    if (!repairCandidate) return;
    setRepairState({ sourceHash, repaired: repairCandidate, hadOriginalRoot: hasRoot });
  }, [hasRoot, repairCandidate, sourceHash]);

  const handleStateUpdate = useCallback((next: Record<string, unknown>) => {
    widgetStateRef.current = next;
  }, []);

  const handleParseResult = useCallback(
    (res: ParseResult | null) => {
      setParseState(res ? { hash: effectiveHash, result: res } : null);
    },
    [effectiveHash],
  );

  const handleRendererError = useCallback(
    (errors: OpenUIError[]) => {
      const hasFatal = errors.some((e) => e.severity !== "warning");
      setErrorState((cur) =>
        cur && cur.hash === effectiveHash && cur.failed === hasFatal
          ? cur
          : { hash: effectiveHash, failed: hasFatal },
      );
    },
    [effectiveHash],
  );

  // Widgets are strictly self-contained local tools; never forward custom actions to host surfaces.
  const handleBlockedAction = useCallback((_event: LibraryActionEvent<unknown>) => {
    // Intentionally ignored so widgets cannot trigger navigation, egress, or workspace mutations.
  }, []);

  const handleCopy = useCallback(() => {
    void copyTextWithFallback(effectiveCode).then((ok) => {
      if (!mountedRef.current) return;
      if (!ok) {
        emitWebToast({ message: "Could not copy widget source.", tone: "error" });
        return;
      }
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, 1600);
    });
  }, [effectiveCode]);

  const canRetry = Boolean(
    !activelyStreaming &&
      interactive &&
      allowFollowUp &&
      onFollowUp &&
      !isDestructiveFollowUpPrompt(RETRY_WIDGET_PROMPT),
  );
  const handleRetry = useCallback(() => {
    const cb = onFollowUpRef.current;
    if (!canRetry || !cb || retryPendingRef.current) return;
    retryPendingRef.current = true;
    setRetryPending(true);
    void Promise.resolve(cb(RETRY_WIDGET_PROMPT))
      .catch(() => undefined)
      .finally(() => {
        retryPendingRef.current = false;
        if (mountedRef.current) setRetryPending(false);
      });
  }, [canRetry]);

  const handleReloadChunk = useCallback(() => {
    cachedWidgetModPromise = null;
    setChunkRetryNonce((n) => n + 1);
  }, []);

  if (openUiIndex >= MAX_OPENUI_BLOCKS_PER_MSG) {
    return (
      <WidgetFallback
        reason={`Limit of ${MAX_OPENUI_BLOCKS_PER_MSG} interactive views per reply reached.`}
        code={code}
      />
    );
  }

  if (!screen.ok) {
    return (
      <WidgetFallback
        reason={screen.reason ?? "Widget blocked by safety policy."}
        code={code}
      />
    );
  }

  const pendingRepair = Boolean(repairCandidate);
  if (!activelyStreaming && !pendingRepair && (renderFailed || (parseResult !== null && !hasRoot))) {
    return (
      <WidgetFallback
        reason="Could not render interactive widget."
        code={effectiveCode}
        onRetry={canRetry ? handleRetry : undefined}
        retrying={retryPending}
      />
    );
  }

  // Mount exactly ONE `<Renderer>` instance at a time (inline OR modal) to prevent duplicate
  // `Timer` intervals, split `$var` state, duplicate ARIA controls, and double `<style>` injection.
  const initialStateSnapshot =
    Object.keys(widgetStateRef.current).length > 0 ? widgetStateRef.current : undefined;

  const renderSingleInstance = (instanceKey: string) => (
    <WidgetErrorBoundary
      resetKey={`${effectiveHash}:${chunkRetryNonce}`}
      fallback={
        <WidgetFallback
          reason="Widget failed to load."
          code={effectiveCode}
          actionLabel="Reload widget"
          onRetry={handleReloadChunk}
        />
      }
    >
      <Suspense fallback={<WidgetShimmer />}>
        <LazyWidgetInner
          key={instanceKey}
          code={effectiveCode}
          isStreaming={activelyStreaming}
          initialState={initialStateSnapshot}
          onStateUpdate={handleStateUpdate}
          onAction={handleBlockedAction}
          onParseResult={handleParseResult}
          onError={handleRendererError}
        />
      </Suspense>
    </WidgetErrorBoundary>
  );

  return (
    <section
      className={styles.widgetHost}
      data-testid="openui-widget-block"
      aria-label={title}
    >
      <header className={styles.widgetHead}>
        <div className={styles.widgetHeadLeft}>
          <span className={styles.widgetBadge}>{activelyStreaming ? "Building…" : "Widget"}</span>
          <span className={styles.widgetTitle} title={title}>{title}</span>
        </div>
        <div className={styles.widgetHeadActions}>
          {!activelyStreaming && (
            <button
              type="button"
              className={styles.widgetIconBtn}
              aria-label="Expand widget"
              title="Expand widget"
              onClick={(e) => {
                setExpandTriggerEl(e.currentTarget);
                setExpanded(true);
              }}
            >
              <Maximize2 size={12} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className={styles.widgetIconBtn}
            aria-label={showCode ? "Hide widget source" : "Show widget source"}
            title={showCode ? "Hide source" : "Show source"}
            onClick={() => setShowCode((cur) => !cur)}
          >
            <Code2 size={12} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.widgetIconBtn}
            aria-label={copied ? "Copied widget source" : "Copy widget source"}
            title={copied ? "Copied" : "Copy source"}
            onClick={handleCopy}
          >
            <WebIcon name={copied ? "check" : "copy"} size={12} />
          </button>
        </div>
      </header>
      <div className={styles.widgetBody} aria-hidden={expanded || undefined}>
        {expanded ? (
          <div className={styles.widgetLoading}>Open in expanded view.</div>
        ) : activelyStreaming && !effectiveCode.trim() ? (
          <WidgetShimmer />
        ) : (
          renderSingleInstance("inline")
        )}
      </div>
      {showCode && <pre className={styles.fallbackPre}>{effectiveCode}</pre>}

      <OpenUiExpandModal
        open={expanded}
        title={title}
        returnFocusTo={expandTriggerEl}
        onClose={() => setExpanded(false)}
      >
        <div className={styles.widgetExpandedBody}>
          {expanded ? renderSingleInstance("modal") : null}
        </div>
      </OpenUiExpandModal>
    </section>
  );
}
