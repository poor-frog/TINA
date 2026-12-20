// Lucian UX/UI Prompt #452 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#452
"use client";

import { useEffect, useRef, type ComponentPropsWithoutRef } from "react";
import { ArrowUp } from "lucide-react";
import "./lucian-452.css";

export function LucianPromptBox({ busy, className, children, ...props }: ComponentPropsWithoutRef<"form"> & { busy: boolean }) {
  return (
    <form {...props} className={["u452", "u452-box", className, busy && "is-gen"].filter(Boolean).join(" ")}>
      <i className="u452-glow" aria-hidden="true" />
      {children}
    </form>
  );
}

export function LucianPromptAction({ busy, disabled, uploading = false, submitLabel = "Send", onStop }: {
  busy: boolean;
  disabled: boolean;
  uploading?: boolean;
  submitLabel?: string;
  onStop?: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const previous = useRef({ busy, disabled });

  useEffect(() => {
    const old = previous.current;
    previous.current = { busy, disabled };
    const scale = busy !== old.busy ? (busy ? 0.82 : 0.9) : (!busy && !disabled && old.disabled ? 0.86 : null);
    if (scale === null || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const animation = buttonRef.current?.animate?.([
      { transform: "scale(1)" },
      { transform: "scale(" + scale + ")", offset: .35 },
      { transform: "scale(1.06)", offset: .7 },
      { transform: "scale(1)" },
    ], { duration: 460, easing: "ease-out" });
    return () => animation?.cancel();
  }, [busy, disabled]);

  return (
    <button
      ref={buttonRef}
      type={busy ? "button" : "submit"}
      className="u452-send"
      aria-label={busy ? "Stop" : uploading ? "Uploading files" : submitLabel}
      title={busy ? "Stop generating" : uploading ? "Uploading attachments…" : submitLabel === "Send" ? "Send message (Enter)" : submitLabel}
      disabled={!busy && disabled}
      onClick={busy ? onStop : undefined}
    >
      <ArrowUp size={16} strokeWidth={2.2} aria-hidden="true" />
      <i className="u452-sq" aria-hidden="true" />
    </button>
  );
}

export function animatePromptSend(input: HTMLTextAreaElement | null, text: string) {
  const box = input?.closest(".u452-box");
  if (!input || !box || input.value !== text || !text.trim() || !input.clientHeight
      || !input.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

  const inputRect = input.getBoundingClientRect();
  const boxRect = box.getBoundingClientRect();
  const clip = document.createElement("div");
  clip.className = "u452-fly";
  clip.setAttribute("aria-hidden", "true");
  clip.style.left = (inputRect.left - boxRect.left - box.clientLeft) + "px";
  clip.style.top = (inputRect.top - boxRect.top - box.clientTop) + "px";
  clip.style.width = input.clientWidth + "px";
  clip.style.height = input.clientHeight + "px";
  const content = document.createElement("div");
  content.textContent = text;
  content.style.marginTop = -input.scrollTop + "px";
  clip.appendChild(content);
  box.appendChild(clip);
  const animation = clip.animate([
    { opacity: 1, transform: "none", filter: "blur(0)" },
    { opacity: 0, transform: "translateY(-22px) scale(.97)", filter: "blur(3px)" },
  ], { duration: 420, easing: "cubic-bezier(.3,.6,.3,1)", fill: "forwards" });
  void animation.finished.then(() => clip.remove(), () => clip.remove());
}
