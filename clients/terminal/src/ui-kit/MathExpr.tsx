"use client";
/** MathExpr — Safe KaTeX renderer for opt-in LaTeX math inside TINA chat messages.
 *  Blocks untrusted macros/URLs (`trust: false`, `maxExpand: 1000`) and degrades to
 *  raw text if an expression is incomplete during streaming or fails to render. */
import { useMemo } from "react";
import katex from "katex";
import "katex/dist/katex.min.css";
import richStyles from "./markdownRich.module.css";

export function MathExpr({
  tex,
  display = false,
}: {
  tex: string;
  display?: boolean;
}) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(tex, {
        displayMode: display,
        throwOnError: false,
        strict: "ignore",
        trust: false,
        maxExpand: 1000,
        maxSize: 10,
      });
    } catch {
      return null;
    }
  }, [display, tex]);

  if (html === null) {
    return display ? (
      <pre className={richStyles.mathFallback}>{tex}</pre>
    ) : (
      <span className={richStyles.mathFallback}>{tex}</span>
    );
  }

  if (display) {
    return (
      <div
        className={richStyles.mathBlock}
        data-testid="math-block"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }

  return (
    <span
      className={richStyles.mathInline}
      data-testid="math-inline"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
