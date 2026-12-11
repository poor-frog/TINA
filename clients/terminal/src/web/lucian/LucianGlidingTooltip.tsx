"use client";
// Lucian UX/UI Prompt #437 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#437
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import "./lucian-437.css";

export interface GlidingTipContent {
  label: string;
  keys?: string[];
}

export interface LucianGlidingTooltipGroupProps {
  children: ReactNode;
  className?: string;
  placement?: "top" | "bottom";
  /** Optional resolver for buttons that don't carry `data-u437-tip` directly (e.g. shared trigger components). */
  resolveTip?: (button: HTMLElement) => GlidingTipContent | null;
  testId?: string;
}

function readTipFromElement(
  el: HTMLElement,
  resolveTip?: (button: HTMLElement) => GlidingTipContent | null,
): GlidingTipContent | null {
  const explicit = el.getAttribute("data-u437-tip");
  if (explicit) {
    const rawKeys = el.getAttribute("data-u437-keys");
    return {
      label: explicit,
      keys: rawKeys ? rawKeys.split("|").filter(Boolean) : undefined,
    };
  }
  return resolveTip ? resolveTip(el) : null;
}

function isFocusVisible(el: HTMLElement, keyboardNav: boolean): boolean {
  try {
    if (el.matches(":focus-visible")) return true;
  } catch {
    // Fallback below for environments without :focus-visible selector support
  }
  return keyboardNav;
}

export function LucianGlidingTooltipGroup({
  children,
  className,
  placement = "top",
  resolveTip,
  testId,
}: LucianGlidingTooltipGroupProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const activeTargetRef = useRef<HTMLElement | null>(null);
  const tipId = useId();
  const resolveRef = useRef(resolveTip);
  resolveRef.current = resolveTip;

  const [tipState, setTipState] = useState<{
    open: boolean;
    glide: boolean;
    bottom: boolean;
    label: string;
    keys: string[];
    seq: number;
  }>({
    open: false,
    glide: false,
    bottom: placement === "bottom",
    label: "",
    keys: [],
    seq: 0,
  });

  const placeTip = useCallback((target: HTMLElement, useBottom: boolean) => {
    const root = rootRef.current;
    const tip = tipRef.current;
    if (!root || !tip) return;
    const rr = root.getBoundingClientRect();
    const br = target.getBoundingClientRect();
    const k = root.offsetWidth ? rr.width / root.offsetWidth || 1 : 1;
    const cx = (br.left - rr.left + br.width / 2) / k;
    const top = (br.top - rr.top) / k;
    const bottom = (br.bottom - rr.top) / k;
    const w = tip.offsetWidth || 96;
    const h = tip.offsetHeight || 30;

    // Clamp horizontally against both the viewport and any horizontal clipping ancestor
    // (e.g. KnowledgeView's `.main { overflow: hidden }` when Copilot Drawer is docked on the right).
    const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
    let boundLeft = 8;
    let boundRight = vw - 8;
    let clipEl: HTMLElement | null = root.parentElement;
    while (clipEl && clipEl !== document.body && clipEl !== document.documentElement) {
      const ox = typeof window !== "undefined" ? window.getComputedStyle(clipEl).overflowX : "";
      if (ox === "hidden" || ox === "clip" || ox === "auto" || ox === "scroll") {
        const cr = clipEl.getBoundingClientRect();
        if (cr.width > 0) {
          boundLeft = Math.max(boundLeft, cr.left + 8);
          boundRight = Math.min(boundRight, cr.right - 8);
        }
      }
      clipEl = clipEl.parentElement;
    }
    const minX = (boundLeft - rr.left) / k;
    const maxX = Math.max(minX, (boundRight - rr.left) / k - w);
    const x = Math.max(minX, Math.min(maxX, cx - w / 2));
    const y = useBottom ? bottom + 10 : top - h - 10;
    const ax = Math.max(12, Math.min(w - 12, cx - x));

    tip.style.setProperty("--x", `${x.toFixed(1)}px`);
    tip.style.setProperty("--y", `${y.toFixed(1)}px`);
    tip.style.setProperty("--ax", `${ax.toFixed(1)}px`);
  }, []);

  // Measure and position synchronously AFTER React commits the new label/keys and BEFORE browser paint — zero 1-frame snap!
  useLayoutEffect(() => {
    if (!tipState.open) return;
    const target = activeTargetRef.current;
    if (target && target.isConnected) {
      placeTip(target, tipState.bottom);
    }
  }, [placeTip, tipState.bottom, tipState.label, tipState.open, tipState.seq]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    let cur: HTMLElement | null = null;
    let muted: HTMLElement | null = null;
    let openT = 0;
    let closeT = 0;
    let lastClose = 0;
    let keyboardNav = false;
    const savedTitles = new Map<HTMLElement, string>();

    const restoreTitle = (el: HTMLElement) => {
      const orig = savedTitles.get(el);
      if (orig !== undefined) {
        el.setAttribute("title", orig);
        savedTitles.delete(el);
      }
    };

    const suppressTitle = (el: HTMLElement) => {
      if (savedTitles.has(el)) return;
      const existing = el.getAttribute("title");
      if (existing) {
        savedTitles.set(el, existing);
        el.removeAttribute("title");
      }
    };

    const findTarget = (node: EventTarget | null): HTMLElement | null => {
      if (!(node instanceof Element)) return null;
      const btn = node.closest<HTMLElement>("button, [data-u437-tip]");
      if (!btn || !root.contains(btn)) return null;
      if (btn instanceof HTMLButtonElement && btn.disabled) return null;
      return readTipFromElement(btn, resolveRef.current) ? btn : null;
    };

    const show = (target: HTMLElement, glide: boolean) => {
      const content = readTipFromElement(target, resolveRef.current);
      if (!content) return;

      suppressTitle(target);
      const br = target.getBoundingClientRect();
      const useBottom = placement === "bottom" || (placement === "top" && br.top > 0 && br.top < 46);

      if (cur && cur !== target) {
        if (cur.getAttribute("aria-describedby") === tipId) {
          cur.removeAttribute("aria-describedby");
        }
        cur.classList.remove("is-on");
        restoreTitle(cur);
      }

      cur = target;
      activeTargetRef.current = target;
      if (!target.getAttribute("aria-describedby")) {
        target.setAttribute("aria-describedby", tipId);
      }
      target.classList.add("is-on");

      setTipState((prev) => ({
        open: true,
        glide,
        bottom: useBottom,
        label: content.label,
        keys: content.keys ?? [],
        seq: prev.seq + 1,
      }));
    };

    const hide = () => {
      window.clearTimeout(openT);
      openT = 0;
      if (!cur) return;
      if (cur.getAttribute("aria-describedby") === tipId) {
        cur.removeAttribute("aria-describedby");
      }
      cur.classList.remove("is-on");
      restoreTitle(cur);
      cur = null;
      activeTargetRef.current = null;
      lastClose = Date.now();
      setTipState((prev) => (prev.open ? { ...prev, open: false, glide: false } : prev));
    };

    const want = (target: HTMLElement) => {
      if (target === muted) return;
      window.clearTimeout(closeT);
      window.clearTimeout(openT);
      if (cur === target) return;
      if (cur || Date.now() - lastClose < 300) {
        show(target, Boolean(cur));
      } else {
        openT = window.setTimeout(() => {
          openT = 0;
          if (root.isConnected) show(target, false);
        }, 400);
      }
    };

    const unwant = (target: HTMLElement | null) => {
      if (target) {
        if (muted === target) muted = null;
        if (target !== cur) restoreTitle(target);
      }
      window.clearTimeout(openT);
      openT = 0;
      window.clearTimeout(closeT);
      closeT = window.setTimeout(hide, 100);
    };

    const onPointerOver = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      keyboardNav = false;
      const target = findTarget(e.target);
      if (!target) return;
      if (e.relatedTarget instanceof Node && target.contains(e.relatedTarget)) return;
      // Suppress native title immediately on enter so browser tooltip never races #437's 400ms delay
      suppressTitle(target);
      want(target);
    };

    const onPointerOut = (e: PointerEvent) => {
      const target = findTarget(e.target);
      if (!target) return;
      if (e.relatedTarget instanceof Node && target.contains(e.relatedTarget)) return;
      unwant(target);
    };

    const onPointerDown = (e: PointerEvent) => {
      keyboardNav = false;
      const target = findTarget(e.target);
      if (target) {
        muted = target;
        hide();
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = findTarget(e.target);
      if (!target) return;
      suppressTitle(target);
      if (isFocusVisible(target, keyboardNav)) {
        want(target);
      }
    };

    const onFocusOut = (e: FocusEvent) => {
      const target = findTarget(e.target);
      if (!target) return;
      unwant(target);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && cur) {
        e.preventDefault();
        e.stopPropagation();
        muted = cur;
        hide();
        return;
      }
      if (e.key === "Tab" || e.key.startsWith("Arrow")) {
        keyboardNav = true;
      }
    };

    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Tab") {
        keyboardNav = true;
      } else if (e.key === "Escape" && cur) {
        muted = cur;
        hide();
      }
    };

    root.addEventListener("pointerover", onPointerOver);
    root.addEventListener("pointerout", onPointerOut);
    root.addEventListener("pointerdown", onPointerDown);
    root.addEventListener("focusin", onFocusIn);
    root.addEventListener("focusout", onFocusOut);
    root.addEventListener("keydown", onKeyDown);
    window.addEventListener("keydown", onWindowKeyDown);

    return () => {
      window.clearTimeout(openT);
      window.clearTimeout(closeT);
      activeTargetRef.current = null;
      if (cur) {
        if (cur.getAttribute("aria-describedby") === tipId) {
          cur.removeAttribute("aria-describedby");
        }
        cur.classList.remove("is-on");
      }
      for (const [el, title] of savedTitles.entries()) {
        el.setAttribute("title", title);
      }
      savedTitles.clear();
      root.removeEventListener("pointerover", onPointerOver);
      root.removeEventListener("pointerout", onPointerOut);
      root.removeEventListener("pointerdown", onPointerDown);
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", onFocusOut);
      root.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [placement, tipId]);

  return (
    <div
      ref={rootRef}
      className={["ux", "u437-host", className].filter(Boolean).join(" ")}
      data-testid={testId}
    >
      {children}
      <div
        ref={tipRef}
        id={tipId}
        className={[
          "u437-tip",
          tipState.open && "is-on",
          tipState.glide && "is-glide",
          tipState.bottom && "is-bottom",
        ]
          .filter(Boolean)
          .join(" ")}
        role="tooltip"
        aria-hidden={!tipState.open}
      >
        <div className="u437-in">
          <span className="u437-tl">{tipState.label}</span>
          {tipState.keys.length > 0 && (
            <kbd>
              {tipState.keys.map((key, idx) => (
                <span key={`${key}-${idx}`}>{key}</span>
              ))}
            </kbd>
          )}
          <i className="u437-ar" aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}
