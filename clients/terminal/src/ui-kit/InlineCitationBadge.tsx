"use client";
/** InlineCitationBadge — Compact numbered inline citation badge ([1], [2], …) with
 *  a viewport-clamped portal preview card. Always derives displayed host strictly from the
 *  validated HTTP(S) URL (never trusts caller-supplied host) and blocks embedded credentials. */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { SourceFavicon, sourceDomainAccent, sourceFaviconUrl } from "./SourceFavicon";
import styles from "./inlineCitation.module.css";

export { sourceDomainAccent, sourceFaviconUrl };

export interface InlineCitationSource {
  url: string;
  title?: string;
  host?: string;
  snippet?: string;
}

function safeHttpSource(source: InlineCitationSource): { href: string; host: string; title: string; snippet?: string } | null {
  try {
    const parsed = new URL(source.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    // Always derive displayed host directly from the parsed URL to prevent host-spoofing.
    const host = parsed.hostname.replace(/^www\./i, "");
    if (!host) return null;
    const title = source.title?.trim() || `${host}${parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : ""}`;
    return {
      href: parsed.toString(),
      host,
      title,
      snippet: source.snippet?.trim() || undefined,
    };
  } catch {
    return null;
  }
}

interface CardCoords {
  left: number;
  top: number;
}

const CARD_MAX_W = 300;
const CARD_EST_H = 148;
const VIEWPORT_PAD = 12;

export function InlineCitationBadge({
  index,
  source,
}: {
  index: number;
  source: InlineCitationSource;
}) {
  const safe = safeHttpSource(source);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [coords, setCoords] = useState<CardCoords | null>(null);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLSpanElement>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const suppressNextFocusOpenRef = useRef(false);
  const cardId = useId();
  const open = hoverOpen || pinned;

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const closeAll = useCallback((restoreFocus = false) => {
    clearHoverTimer();
    setPinned(false);
    setHoverOpen(false);
    if (restoreFocus && triggerRef.current) {
      suppressNextFocusOpenRef.current = true;
      triggerRef.current.focus({ preventScroll: true });
      suppressNextFocusOpenRef.current = false;
    }
  }, [clearHoverTimer]);

  const scheduleHoverClose = useCallback(() => {
    clearHoverTimer();
    if (typeof window === "undefined") {
      setHoverOpen(false);
      return;
    }
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      setHoverOpen(false);
    }, 120);
  }, [clearHoverTimer]);

  const updateCoords = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const cardW = cardRef.current?.offsetWidth || Math.min(CARD_MAX_W, Math.max(200, window.innerWidth - VIEWPORT_PAD * 2));
    const cardH = cardRef.current?.offsetHeight || CARD_EST_H;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.left + rect.width / 2 - cardW / 2;
    left = Math.max(VIEWPORT_PAD, Math.min(vw - cardW - VIEWPORT_PAD, left));
    const openAbove = rect.top >= cardH + 16 || vh - rect.bottom < cardH + 16;
    let top = openAbove ? rect.top - cardH - 8 : rect.bottom + 8;
    top = Math.max(VIEWPORT_PAD, Math.min(vh - cardH - VIEWPORT_PAD, top));
    setCoords({ left, top });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    updateCoords();
  }, [open, updateCoords]);

  useEffect(() => {
    return () => clearHoverTimer();
  }, [clearHoverTimer]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (wrapRef.current?.contains(target) || cardRef.current?.contains(target)) return;
      closeAll(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeAll(true);
      }
    };
    const onViewportChange = () => updateCoords();
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open, closeAll, updateCoords]);

  const handleFocusLeave = (related: EventTarget | null) => {
    const nextNode = related as Node | null;
    if (wrapRef.current?.contains(nextNode) || cardRef.current?.contains(nextNode)) return;
    closeAll(false);
  };

  if (!safe) {
    return <span>[{index}]</span>;
  }

  const cardNode = open ? (
    <span
      ref={cardRef}
      id={cardId}
      role="dialog"
      aria-label={`Citation ${index}`}
      className={styles.card}
      style={
        coords
          ? { left: `${coords.left}px`, top: `${coords.top}px` }
          : { left: `${VIEWPORT_PAD}px`, top: `${VIEWPORT_PAD}px` }
      }
      onMouseEnter={clearHoverTimer}
      onMouseLeave={scheduleHoverClose}
      onBlur={(e) => handleFocusLeave(e.relatedTarget)}
    >
      <span className={styles.cardTop}>
        <SourceFavicon
          host={safe.host}
          fallbackChar={String(index)}
          size={16}
          shape="rounded"
          className={styles.cardAvatar}
        />
        <span className={styles.cardHost}>{safe.host}</span>
        <span className={styles.cardIndex}>#{index}</span>
      </span>
      <span className={styles.cardTitle}>{safe.title}</span>
      {safe.snippet && <span className={styles.cardSnippet}>{safe.snippet}</span>}
      <a
        href={safe.href}
        target="_blank"
        rel="noreferrer noopener"
        className={styles.cardLink}
      >
        <span>Open source</span>
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M6.25 3.75H12.25V9.75M12 4L4.25 11.75"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </a>
    </span>
  ) : null;

  return (
    <span
      ref={wrapRef}
      className={styles.wrap}
      onMouseEnter={() => {
        clearHoverTimer();
        setHoverOpen(true);
      }}
      onMouseLeave={scheduleHoverClose}
      onBlur={(e) => handleFocusLeave(e.relatedTarget)}
    >
      <button
        ref={triggerRef}
        type="button"
        className={styles.pill}
        aria-label={`Source ${index}: ${safe.title}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? cardId : undefined}
        onClick={(e) => {
          e.stopPropagation();
          clearHoverTimer();
          if (pinned) {
            setPinned(false);
            setHoverOpen(false);
          } else {
            setPinned(true);
          }
        }}
        onFocus={() => {
          if (suppressNextFocusOpenRef.current) return;
          clearHoverTimer();
          setHoverOpen(true);
        }}
      >
        <SourceFavicon
          host={safe.host}
          fallbackChar={String(index)}
          size={12}
          shape="rounded"
          className={styles.pillAvatar}
        />
        <span className={styles.pillDomain}>{safe.host}</span>
      </button>

      {cardNode && (typeof document !== "undefined" ? createPortal(cardNode, document.body) : cardNode)}
    </span>
  );
}
