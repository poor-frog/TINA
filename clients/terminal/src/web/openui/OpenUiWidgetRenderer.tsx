"use client";
/** OpenUiWidgetRenderer — Lazy, pre-screened, ErrorBoundary-guarded renderer for fenced
 *  ```openui-widget blocks powered by `@openuidev/intelligent-ui-library`'s safe subset.
 *  Allows bounded local `$var` interactivity (`Slider`, `Timer`, `SegmentedControl`, calculators)
 *  while blocking `Query`/`Mutation`, external embeds/egress, and host navigation actions. */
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
import { Renderer, type LibraryActionEvent, type ParseResult } from "@openuidev/react-lang";
import { Code2 } from "lucide-react";
import { WebIcon } from "../Icons";
import {
  MAX_OPENUI_BLOCKS_PER_MSG,
  copyTextWithFallback,
  hashStringFnv1a,
  screenWidgetOpenUiCode,
} from "./openuiGuard";
import styles from "./openui.module.css";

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

const LazyWidgetInner = lazy(async () => {
  const mod = await import("./widgetLibrary");
  function WidgetInner({
    code,
    isStreaming,
    onAction,
    onParseResult,
  }: {
    code: string;
    isStreaming: boolean;
    onAction: (event: LibraryActionEvent<unknown>) => void;
    onParseResult: (result: ParseResult | null) => void;
  }) {
    const mode = mod.useTinaThemeMode();
    return (
      <mod.WidgetThemeProvider mode={mode}>
        <Renderer
          library={mod.widgetLibrary}
          response={code}
          isStreaming={isStreaming}
          publishObservability={false}
          onAction={onAction}
          onParseResult={onParseResult}
        />
      </mod.WidgetThemeProvider>
    );
  }
  return { default: WidgetInner };
});

function extractWidgetTitle(code: string): string {
  const m = /Title\(\s*"((?:\\.|[^"\\])*)"/.exec(code);
  if (!m) return "Interactive Widget";
  try {
    return (JSON.parse(`"${m[1]}"`) as string).slice(0, 80) || "Interactive Widget";
  } catch {
    return m[1].slice(0, 80) || "Interactive Widget";
  }
}

function WidgetFallback({ reason, code }: { reason: string; code: string }) {
  const [showRaw, setShowRaw] = useState(false);
  return (
    <div className={styles.fallback} data-testid="openui-widget-fallback">
      <div className={styles.fallbackHead}>
        <span>{reason}</span>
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
      {showRaw && <pre className={styles.fallbackPre}>{code}</pre>}
    </div>
  );
}

export function OpenUiWidgetRenderer({
  code,
  closed,
  openUiIndex,
  isStreaming = false,
}: {
  code: string;
  closed: boolean;
  openUiIndex: number;
  isStreaming?: boolean;
}) {
  const [parseState, setParseState] = useState<{ hash: string; result: ParseResult } | null>(null);
  const [showCode, setShowCode] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const codeHash = useMemo(() => hashStringFnv1a(code), [code]);
  const activelyStreaming = Boolean(isStreaming && !closed);
  const screen = useMemo(() => screenWidgetOpenUiCode(code), [code]);
  const title = useMemo(() => extractWidgetTitle(code), [code]);

  const handleParseResult = useCallback(
    (res: ParseResult | null) => {
      setParseState(res ? { hash: codeHash, result: res } : null);
    },
    [codeHash],
  );

  // Widgets are strictly self-contained local tools; never forward custom actions to host surfaces.
  const handleBlockedAction = useCallback((_event: LibraryActionEvent<unknown>) => {
    // Intentionally ignored so widgets cannot trigger navigation, egress, or workspace mutations.
  }, []);

  const handleCopy = useCallback(() => {
    void copyTextWithFallback(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1600);
    });
  }, [code]);

  if (openUiIndex >= MAX_OPENUI_BLOCKS_PER_MSG) {
    return (
      <WidgetFallback
        reason={`Limit of ${MAX_OPENUI_BLOCKS_PER_MSG} interactive views per reply reached.`}
        code={code}
      />
    );
  }

  if (!screen.ok) {
    return <WidgetFallback reason={screen.reason ?? "Widget blocked by safety policy."} code={code} />;
  }

  const parseResult = parseState?.hash === codeHash ? parseState.result : null;
  const hasRoot = Boolean(
    parseResult?.root || (parseResult as { rootExpression?: unknown } | null)?.rootExpression,
  );
  if (!activelyStreaming && parseResult !== null && !hasRoot) {
    return <WidgetFallback reason="Could not render interactive widget." code={code} />;
  }

  return (
    <section
      className={styles.widgetHost}
      data-testid="openui-widget-block"
      aria-label={title}
    >
      <header className={styles.widgetHead}>
        <div className={styles.widgetHeadLeft}>
          <span className={styles.widgetBadge}>Widget</span>
          <span className={styles.widgetTitle} title={title}>{title}</span>
        </div>
        <div className={styles.widgetHeadActions}>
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
      <div className={styles.widgetBody}>
        <WidgetErrorBoundary
          resetKey={codeHash}
          fallback={<WidgetFallback reason="Widget failed to render." code={code} />}
        >
          <Suspense
            fallback={
              <div className={styles.widgetLoading} role="status">
                Loading interactive widget…
              </div>
            }
          >
            <LazyWidgetInner
              code={code}
              isStreaming={activelyStreaming}
              onAction={handleBlockedAction}
              onParseResult={handleParseResult}
            />
          </Suspense>
        </WidgetErrorBoundary>
      </div>
      {showCode && <pre className={styles.fallbackPre}>{code}</pre>}
    </section>
  );
}
