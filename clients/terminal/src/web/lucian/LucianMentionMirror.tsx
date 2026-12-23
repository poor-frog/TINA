"use client";
/** LucianMentionMirror — Zero-drift inline `@mention` pill overlay for plain `<textarea>` composers.
 *  Keeps native `<textarea>` behavior (Vietnamese Telex/VNI IME, copy/paste, undo/redo, caret)
 *  while painting matched `@Label` tokens in exact inline order directly behind transparent text.
 *  Pill highlight uses `box-shadow` with zero horizontal padding/border so glyph widths stay exact. */
import { useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import type { MentionTarget } from "./LucianMentionPicker";

export interface MentionSegment {
  text: string;
  isMention: boolean;
  target?: MentionTarget;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildMentionRegex(mentions: readonly MentionTarget[]): {
  regex: RegExp | null;
  byLabel: Map<string, MentionTarget>;
} {
  if (mentions.length === 0) return { regex: null, byLabel: new Map() };
  const byLabel = new Map<string, MentionTarget>();
  for (const m of mentions) {
    if (!m.label) continue;
    if (!byLabel.has(m.label)) byLabel.set(m.label, m);
  }
  const labels = Array.from(byLabel.keys()).sort((a, b) => b.length - a.length);
  if (labels.length === 0) return { regex: null, byLabel };
  const alt = labels.map(escapeRegExp).join("|");
  return {
    regex: new RegExp(`(^|[\\s(\\[{])(@(?:${alt}))(?=$|[\\s.,;:!?)\\]}])`, "g"),
    byLabel,
  };
}

/** Splits `text` into plain and `@Label` mention segments (longest label wins, boundary-safe). */
export function splitTextWithMentions(
  text: string,
  mentions: readonly MentionTarget[],
): { segments: MentionSegment[]; hasAny: boolean } {
  if (!text || mentions.length === 0) {
    return { segments: text ? [{ text, isMention: false }] : [], hasAny: false };
  }
  const { regex, byLabel } = buildMentionRegex(mentions);
  if (!regex) {
    return { segments: [{ text, isMention: false }], hasAny: false };
  }
  const segments: MentionSegment[] = [];
  let lastIndex = 0;
  let hasAny = false;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const prefix = match[1] ?? "";
    const token = match[2] ?? "";
    const tokenStart = match.index + prefix.length;
    if (tokenStart > lastIndex) {
      segments.push({ text: text.slice(lastIndex, tokenStart), isMention: false });
    }
    const target = byLabel.get(token.slice(1));
    segments.push({ text: token, isMention: true, target });
    lastIndex = tokenStart + token.length;
    hasAny = true;
  }
  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), isMention: false });
  }
  return { segments, hasAny };
}

/** Returns the set of mention IDs whose exact `@Label` token still appears in `text`. */
export function findActiveMentionLabelsInText(
  text: string,
  mentions: readonly MentionTarget[],
): Set<string> {
  const active = new Set<string>();
  if (!text || mentions.length === 0) return active;
  const { regex } = buildMentionRegex(mentions);
  if (!regex) return active;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const token = match[2] ?? "";
    if (token.startsWith("@")) active.add(token.slice(1));
  }
  return active;
}

export function LucianMentionMirror({
  value,
  mentions,
  textareaRef,
  leading,
  leadingInert = false,
  children,
}: {
  value: string;
  mentions: readonly MentionTarget[];
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  leading?: ReactNode;
  leadingInert?: boolean;
  children: ReactNode;
}) {
  const backdropRef = useRef<HTMLDivElement>(null);
  const leadingRef = useRef<HTMLSpanElement>(null);
  const hasLeading = Boolean(leading);
  const { segments, hasAny } = useMemo(
    () => splitTextWithMentions(value, mentions),
    [mentions, value],
  );

  useLayoutEffect(() => {
    const ta = textareaRef.current;
    const ld = leadingRef.current;
    if (!ta) return;

    const applyLeading = () => {
      if (!ld || !hasLeading) {
        if (ta.style.textIndent) ta.style.textIndent = "";
        return;
      }
      const w = ld.offsetWidth;
      const nextIndent = w > 0 ? `${w + 8}px` : "";
      if (ta.style.textIndent !== nextIndent) {
        ta.style.textIndent = nextIndent;
        // Re-fit auto-grown textarea height if indent pushed a borderline word onto line 2
        if (ta.scrollHeight > ta.clientHeight && ta.clientHeight > 0) {
          const maxH = parseFloat(window.getComputedStyle(ta).maxHeight);
          const cap = Number.isFinite(maxH) && maxH > 0 ? maxH : 180;
          ta.style.height = `${Math.min(ta.scrollHeight, cap)}px`;
        }
      }
      const st = ta.scrollTop;
      ld.style.transform = st > 0 ? `translateY(-${st}px)` : "";
      ld.style.opacity = st > 12 ? "0" : "";
      ld.style.pointerEvents = st > 12 ? "none" : "";
    };

    const sync = () => {
      applyLeading();
      const bd = backdropRef.current;
      if (!bd || !hasAny) return;
      if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
        const cs = window.getComputedStyle(ta);
        const pt = parseFloat(cs.paddingTop) || 0;
        const pr = parseFloat(cs.paddingRight) || 0;
        const pb = parseFloat(cs.paddingBottom) || 0;
        const pl = parseFloat(cs.paddingLeft) || 0;
        bd.style.fontFamily = cs.fontFamily;
        bd.style.fontSize = cs.fontSize;
        bd.style.fontWeight = cs.fontWeight;
        bd.style.lineHeight = cs.lineHeight;
        bd.style.letterSpacing = cs.letterSpacing;
        bd.style.wordSpacing = cs.wordSpacing;
        // Expand backdrop by 4px horizontally / 3px vertically with equal extra padding
        // so pill box-shadow glows never clip at row edges while glyph offsets stay exact.
        bd.style.top = "-3px";
        bd.style.left = "-4px";
        bd.style.paddingTop = `${pt + 3}px`;
        bd.style.paddingRight = `${pr + 4}px`;
        bd.style.paddingBottom = `${pb + 3}px`;
        bd.style.paddingLeft = `${pl + 4}px`;
        bd.style.textIndent = cs.textIndent;
        bd.style.overflowWrap = cs.overflowWrap;
        bd.style.wordBreak = cs.wordBreak;
      }
      if (ta.clientWidth > 0) bd.style.width = `${ta.clientWidth + 8}px`;
      if (ta.clientHeight > 0) bd.style.height = `${ta.clientHeight + 6}px`;
      bd.scrollTop = ta.scrollTop;
      bd.scrollLeft = ta.scrollLeft;
    };

    sync();
    ta.addEventListener("scroll", sync, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    ro?.observe(ta);
    if (ld) ro?.observe(ld);
    return () => {
      ta.removeEventListener("scroll", sync);
      ro?.disconnect();
      if (!hasLeading && ta.style.textIndent) ta.style.textIndent = "";
    };
  }, [hasAny, hasLeading, leading, textareaRef, value]);

  return (
    <div
      className={`u451-mirror-wrap ${hasAny ? "has-mentions" : ""} ${hasLeading ? "has-leading" : ""}`.trim()}
      data-testid="mention-mirror-wrap"
    >
      {hasLeading && (
        <span
          ref={leadingRef}
          className="u451-mirror-leading"
          inert={leadingInert || undefined}
        >
          {leading}
        </span>
      )}
      {hasAny && (
        <div
          ref={backdropRef}
          className="u451-mirror-backdrop"
          aria-hidden="true"
          data-testid="mention-mirror-backdrop"
        >
          {segments.map((seg, idx) =>
            seg.isMention ? (
              <mark
                key={`${idx}-${seg.text}`}
                className="u451-mirror-pill"
                data-kind={seg.target?.kind}
                data-testid="inline-mention-pill"
              >
                {seg.text}
              </mark>
            ) : (
              <span key={idx}>{seg.text}</span>
            ),
          )}
          {value.endsWith("\n") ? "\u200B" : null}
        </div>
      )}
      {children}
    </div>
  );
}
