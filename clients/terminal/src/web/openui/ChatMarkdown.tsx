"use client";
/** ChatMarkdown — Opt-in wrapper around pure `ui-kit/Markdown` for TINA's 4 chat surfaces.
 *  Intercepts ONLY fenced ```openui / ~~~openui code blocks for progressive Intelligent UI
 *  rendering while keeping React.memo intact and all static note/wiki views isolated. */
import { memo, useCallback, useMemo, useRef, type CSSProperties } from "react";
import { Markdown, type MarkdownCodeBlockInfo } from "../../ui-kit/Markdown";
import type { InlineCitationSource } from "../../ui-kit/InlineCitationBadge";
import { OpenUiBlockRenderer } from "./OpenUiBlockRenderer";
import { OpenUiWidgetRenderer } from "./OpenUiWidgetRenderer";
import { OPENUI_WIDGET_FENCE_LANG } from "./openuiGuard";

const OPENUI_FENCE_LANGS = new Set(["openui", "openui-lang"]);
const ALL_OPENUI_FENCE_LANGS = new Set(["openui", "openui-lang", OPENUI_WIDGET_FENCE_LANG]);

/** Precompute deterministic openui block ordinal per Markdown code-block index so
 *  `renderCodeBlock` stays pure and memo-safe without mutable render-time counters. */
function mapOpenUiOrdinals(markdown: string): ReadonlyMap<number, number> {
  const out = new Map<number, number>();
  if (!markdown || !/openui/i.test(markdown)) return out;
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let codeBlockIdx = 0;
  let openUiIdx = 0;
  let i = 0;
  while (i < lines.length) {
    const m = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(lines[i]);
    if (m) {
      const ch = m[1][0];
      const len = m[1].length;
      const info = m[2] ?? "";
      if (!(ch === "`" && info.includes("`"))) {
        const lang = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        if (ALL_OPENUI_FENCE_LANGS.has(lang)) {
          out.set(codeBlockIdx, openUiIdx);
          openUiIdx += 1;
        }
        codeBlockIdx += 1;
        i += 1;
        while (i < lines.length) {
          const cm = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
          if (cm && cm[1][0] === ch && cm[1].length >= len) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
    }
    i += 1;
  }
  return out;
}

export const ChatMarkdown = memo(function ChatMarkdown({
  children,
  style,
  sources,
  hideWebSourcesBlock = false,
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
  children: string;
  style?: CSSProperties;
  sources?: InlineCitationSource[];
  hideWebSourcesBlock?: boolean;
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
  const onFollowUpRef = useRef(onFollowUp);
  onFollowUpRef.current = onFollowUp;
  const hasFollowUp = typeof onFollowUp === "function";

  const onCanvasSavedRef = useRef(onCanvasSaved);
  onCanvasSavedRef.current = onCanvasSaved;
  const hasCanvasSaved = typeof onCanvasSaved === "function";

  const onWorkspaceMutatedRef = useRef(onWorkspaceMutated);
  onWorkspaceMutatedRef.current = onWorkspaceMutated;
  const hasWorkspaceMutated = typeof onWorkspaceMutated === "function";

  const stableFollowUp = useCallback(
    (prompt: string) => onFollowUpRef.current?.(prompt),
    [],
  );

  const stableCanvasSaved = useCallback(
    (path: string) => onCanvasSavedRef.current?.(path),
    [],
  );

  const stableWorkspaceMutated = useCallback(
    () => onWorkspaceMutatedRef.current?.(),
    [],
  );

  const openUiOrdinals = useMemo(() => mapOpenUiOrdinals(children ?? ""), [children]);

  const renderCodeBlock = useCallback(
    (block: MarkdownCodeBlockInfo) => {
      const langToken = block.lang.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (!ALL_OPENUI_FENCE_LANGS.has(langToken)) return null;
      const idx = openUiOrdinals.get(block.index) ?? 0;
      if (langToken === OPENUI_WIDGET_FENCE_LANG) {
        return (
          <OpenUiWidgetRenderer
            key={`oui-w-${idx}`}
            code={block.code}
            closed={block.closed}
            openUiIndex={idx}
            isStreaming={isStreaming}
            interactive={interactive}
            allowFollowUp={allowFollowUp}
            onFollowUp={hasFollowUp ? stableFollowUp : undefined}
          />
        );
      }
      return (
        <OpenUiBlockRenderer
          key={`oui-${idx}`}
          code={block.code}
          closed={block.closed}
          openUiIndex={idx}
          isStreaming={isStreaming}
          interactive={interactive}
          allowFollowUp={allowFollowUp}
          allowEntityNavigation={allowEntityNavigation}
          canSave={canSave}
          canMutate={canMutate}
          tainted={tainted}
          saveSlug={saveSlug}
          onCanvasSaved={hasCanvasSaved ? stableCanvasSaved : undefined}
          onWorkspaceMutated={hasWorkspaceMutated ? stableWorkspaceMutated : undefined}
          onFollowUp={hasFollowUp ? stableFollowUp : undefined}
        />
      );
    },
    [
      allowEntityNavigation,
      allowFollowUp,
      canMutate,
      canSave,
      hasCanvasSaved,
      hasFollowUp,
      hasWorkspaceMutated,
      interactive,
      isStreaming,
      openUiOrdinals,
      saveSlug,
      stableCanvasSaved,
      stableFollowUp,
      stableWorkspaceMutated,
      tainted,
    ],
  );

  return (
    <Markdown
      style={style}
      sources={sources}
      hideWebSourcesBlock={hideWebSourcesBlock}
      streaming={isStreaming}
      enableMath
      renderCodeBlock={renderCodeBlock}
    >
      {children}
    </Markdown>
  );
});
