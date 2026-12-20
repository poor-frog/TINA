"use client";
/** OpenUiBlockRenderer — Safe, pre-screened, ErrorBoundary-guarded progressive renderer for fenced
 *  ```openui blocks inside TINA's 4 chat surfaces. Strictly validates all navigation & follow-up
 *  actions through shared allowlists and never renders raw HTML or unallowlisted URLs. */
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
import { WebIcon } from "../Icons";
import { emitWebToast } from "../lucian/webToast";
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
  safeText,
  screenOpenUiCode,
  validateOpenUiEntityTarget,
  validateOpenUiMeetingTarget,
  validateOpenUiViewTarget,
} from "./openuiGuard";
import styles from "./openui.module.css";

export { MAX_OPENUI_BLOCKS_PER_MSG, MAX_OPENUI_BLOCK_CHARS };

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

function OpenUiFallback({ reason, code }: { reason: string; code: string }) {
  const [showRaw, setShowRaw] = useState(false);
  return (
    <div className={styles.fallback} data-testid="openui-fallback">
      <div className={styles.fallbackHead}>
        <span>{reason}</span>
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

function dispatchValidatedMeeting(meetingId: unknown, seekMs?: unknown): boolean {
  const target = validateOpenUiMeetingTarget(meetingId, seekMs);
  if (!target) return false;
  return dispatchOpenMeeting(
    {
      meetingId: target.meetingId,
      ...(target.seekMs !== undefined ? { seekMs: target.seekMs } : {}),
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

export function OpenUiBlockRenderer({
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
  const followUpPendingRef = useRef(false);
  const mountedRef = useRef(true);
  const onFollowUpRef = useRef(onFollowUp);
  onFollowUpRef.current = onFollowUp;

  const codeHash = useMemo(() => hashStringFnv1a(code), [code]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activelyStreaming = Boolean(isStreaming && !closed);
  const screen = useMemo(() => screenOpenUiCode(code), [code]);
  const parseResult = parseState?.hash === codeHash ? parseState.result : null;
  const renderFailed = errorState?.hash === codeHash ? errorState.failed : false;

  const handleParseResult = useCallback(
    (res: ParseResult | null) => {
      setParseState(res ? { hash: codeHash, result: res } : null);
    },
    [codeHash],
  );

  const handleAction = useCallback(
    (event: LibraryActionEvent<typeof tinaOpenUiLibrary>) => {
      const params = (event.params ?? {}) as Record<string, unknown>;
      switch (event.type) {
        case "OpenEntity":
          dispatchValidatedEntity(params.path, params.slug);
          return;
        case "OpenMeeting":
          dispatchValidatedMeeting(params.meetingId, params.seekMs);
          return;
        case "OpenView":
          dispatchValidatedView(params.view);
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
          const cb = onFollowUpRef.current;
          if (!interactive || !allowFollowUp || !cb || followUpPendingRef.current) return;
          const raw = safeText(params.prompt, 400);
          const trimmed = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);
          if (!trimmed || isDestructiveFollowUpPrompt(trimmed)) return;
          followUpPendingRef.current = true;
          const release = () => {
            if (mountedRef.current) followUpPendingRef.current = false;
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
          return;
        }
        default:
          // Fail closed: ignore any unrecognized or built-in action (including OpenUrl / ContinueConversation).
          return;
      }
    },
    [allowFollowUp, interactive],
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
        setErrorState({ hash: codeHash, failed: true });
      }
    },
    [activelyStreaming, codeHash],
  );

  const runtimeCtx = useMemo<TinaOpenUiRuntimeContextValue>(
    () => ({
      interactive: interactive && typeof onFollowUp === "function",
      allowFollowUp: Boolean(allowFollowUp && typeof onFollowUp === "function"),
      onEntityClick: (path, slug) => {
        dispatchValidatedEntity(path, slug);
      },
      onMeetingClick: (meetingId, seekMs) => {
        dispatchValidatedMeeting(meetingId, seekMs);
      },
    }),
    [allowFollowUp, interactive, onFollowUp],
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
        />
      </div>
    );
  }

  const trimmedEmpty = !code.trim();
  if (!activelyStreaming && trimmedEmpty) {
    return (
      <div className={styles.host}>
        <OpenUiFallback reason="Interactive layout was empty." code="" />
      </div>
    );
  }

  const hasRoot = Boolean(parseResult?.root || (parseResult as { rootExpression?: unknown } | null)?.rootExpression);
  const looksLikeRootReady = /^\s*root\s*=\s*Canvas\s*\(/m.test(code);
  const showStreamingSkeleton = activelyStreaming && !hasRoot && !(parseResult === null && looksLikeRootReady);
  const terminalFailure = !activelyStreaming && (renderFailed || (parseResult !== null && !hasRoot));
  const resetKey = `${closed ? "c" : "s"}:${codeHash}`;

  return (
    <div className={styles.host} data-testid="openui-block-host">
      <TinaOpenUiRuntimeContext.Provider value={runtimeCtx}>
        <OpenUiErrorBoundary
          resetKey={resetKey}
          fallback={<OpenUiFallback reason="Interactive layout could not be rendered." code={code} />}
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
            <Renderer
              library={tinaOpenUiLibrary}
              response={code}
              isStreaming={activelyStreaming}
              publishObservability={false}
              onAction={handleAction}
              onParseResult={handleParseResult}
              onError={handleRendererErrors}
            />
          )}
          {terminalFailure && (
            <OpenUiFallback reason="Interactive layout syntax was incomplete." code={code} />
          )}
        </OpenUiErrorBoundary>
      </TinaOpenUiRuntimeContext.Provider>
    </div>
  );
}
