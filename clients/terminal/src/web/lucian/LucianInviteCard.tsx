"use client";
// Lucian UX/UI Prompt #473 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#473
import { useEffect, useId, useRef, useState } from "react";
import "./lucian-473.css";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
const MAX_AVATARS = 5;

function colorBucket(key: string): string {
  let h = 7;
  const lower = key.toLowerCase();
  for (let i = 0; i < lower.length; i += 1) {
    h = (h * 31 + lower.charCodeAt(i)) >>> 0;
  }
  return `c${h % 6}`;
}

function initialOf(label: string): string {
  const trimmed = label.trim();
  return trimmed ? trimmed.charAt(0).toUpperCase() : "?";
}

export interface InviteMemberAvatar {
  id: string;
  label: string;
}

/**
 * Invite people card (#473) wired to real workspace invites.
 * Turns typed emails into initial-avatar chips, selects Contributor/Owner role & access mode,
 * and arcs sent invite avatars up into the live workspace member stack.
 */
export function LucianInviteCard({
  members,
  role,
  onRoleChange,
  mode,
  onModeChange,
  busy,
  onSubmit,
}: {
  members: ReadonlyArray<InviteMemberAvatar>;
  role: "contributor" | "owner";
  onRoleChange: (next: "contributor" | "owner") => void;
  mode: "open" | "restricted";
  onModeChange: (next: "open" | "restricted") => void;
  busy: boolean;
  onSubmit: (emails: string[]) => Promise<boolean>;
}) {
  const titleId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fieldRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const stackRef = useRef<HTMLUListElement | null>(null);
  const mountedRef = useRef(true);
  const timersRef = useRef<number[]>([]);
  const animsRef = useRef<Set<Animation>>(new Set());
  const flyNodesRef = useRef<Set<HTMLElement>>(new Set());

  const [chips, setChips] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [fieldError, setFieldError] = useState("");
  const [shaking, setShaking] = useState(false);
  const [bumpingEmail, setBumpingEmail] = useState<string | null>(null);
  const [sendingChips, setSendingChips] = useState(false);
  const [sentBadge, setSentBadge] = useState(false);
  const [sentKind, setSentKind] = useState<"sent" | "created">("created");
  const [landedAvatars, setLandedAvatars] = useState<Array<{ email: string; inStack: boolean; calm: boolean }>>([]);
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    mountedRef.current = true;
    const timers = timersRef.current;
    const anims = animsRef.current;
    const flyNodes = flyNodesRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers) window.clearTimeout(timer);
      timers.length = 0;
      for (const anim of anims) {
        anim.onfinish = null;
        try {
          anim.cancel();
        } catch {
          /* ignore already-finished animations */
        }
      }
      anims.clear();
      for (const node of flyNodes) node.remove();
      flyNodes.clear();
    };
  }, []);

  const schedule = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      if (!mountedRef.current) return;
      fn();
    }, ms);
    timersRef.current.push(id);
    return id;
  };

  const triggerBad = (msg: string) => {
    if (!mountedRef.current) return;
    setFieldError(msg);
    setShaking(false);
    window.requestAnimationFrame(() => {
      if (mountedRef.current) setShaking(true);
    });
    schedule(() => setShaking(false), 440);
  };

  const commitRaw = (raw: string): { ok: boolean; nextChips: string[]; invalidTokens: string[] } => {
    const parts = raw
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return { ok: true, nextChips: chips, invalidTokens: [] };

    const invalidTokens: string[] = [];
    const next = [...chips];
    let duplicateHit: string | null = null;

    for (const part of parts) {
      if (!EMAIL_RE.test(part)) {
        invalidTokens.push(part);
        continue;
      }
      const existing = next.find((em) => em.toLowerCase() === part.toLowerCase());
      if (existing) {
        duplicateHit = existing;
        continue;
      }
      next.push(part);
    }

    if (next.length !== chips.length) {
      setChips(next);
      setAnnouncement(`${next[next.length - 1]} added`);
    }

    if (invalidTokens.length > 0) {
      setDraft(invalidTokens.join(" "));
      triggerBad("Enter a valid email address");
      return { ok: false, nextChips: next, invalidTokens };
    }

    setDraft("");
    if (duplicateHit) {
      setFieldError("Already added");
      setBumpingEmail(duplicateHit);
      schedule(() => setBumpingEmail(null), 460);
      return { ok: true, nextChips: next, invalidTokens: [] };
    }

    setFieldError("");
    return { ok: true, nextChips: next, invalidTokens: [] };
  };

  const removeChip = (email: string) => {
    setChips((prev) => prev.filter((item) => item !== email));
    setFieldError("");
  };

  const handleSubmit = async () => {
    if (busy || sendingChips) return;
    let finalEmails = chips;
    const inputFallbackRect = inputRef.current?.getBoundingClientRect() ?? null;
    if (draft.trim()) {
      const committed = commitRaw(draft);
      if (!committed.ok) return;
      finalEmails = committed.nextChips;
    }

    if (mode === "restricted" && finalEmails.length === 0) {
      triggerBad("Add at least one email address for a restricted invite");
      inputRef.current?.focus();
      return;
    }

    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    // Capture chip avatar positions before async submit for the #473 flying arc.
    const rootEl = rootRef.current;
    const startRects = new Map<string, DOMRect>();
    if (rootEl && finalEmails.length > 0) {
      rootEl.querySelectorAll<HTMLElement>("[data-invite-chip]").forEach((chipEl) => {
        const em = chipEl.dataset.inviteChip;
        const av = chipEl.querySelector<HTMLElement>(".u473-av");
        if (em && av) startRects.set(em, av.getBoundingClientRect());
      });
      // For emails committed directly from draft on click, use the input's left edge.
      if (inputFallbackRect && inputFallbackRect.width > 0) {
        for (const em of finalEmails) {
          if (!startRects.has(em)) {
            startRects.set(
              em,
              new DOMRect(inputFallbackRect.left + 4, inputFallbackRect.top + 4, 20, 20),
            );
          }
        }
      }
    }

    const ok = await onSubmit(finalEmails);
    if (!mountedRef.current || !ok) return;

    if (finalEmails.length === 0) {
      setSentKind("created");
      setSentBadge(true);
      setAnnouncement("Invite link created");
      schedule(() => setSentBadge(false), 1800);
      return;
    }

    // Play #473 avatar flight into the stack and settle with check badge.
    setSendingChips(true);
    setSentKind("sent");
    const landedInit = finalEmails.map((email) => ({ email, inStack: reduced, calm: false }));
    setLandedAvatars(landedInit);

    const finishLanding = () => {
      if (!mountedRef.current) return;
      setChips([]);
      setSendingChips(false);
      setSentBadge(true);
      setAnnouncement(`${finalEmails.length} invite${finalEmails.length === 1 ? "" : "s"} sent`);
      schedule(() => {
        setLandedAvatars((prev) => prev.map((item) => ({ ...item, calm: true })));
      }, 1400);
      schedule(() => {
        setLandedAvatars([]);
        setSentBadge(false);
      }, 2100);
    };

    const currentRoot = rootRef.current;
    const currentStack = stackRef.current;
    if (reduced || !currentRoot || !currentStack || !currentRoot.isConnected) {
      finishLanding();
      return;
    }

    const rootRect = currentRoot.getBoundingClientRect();
    const targetRect = currentStack.getBoundingClientRect();
    let landedCount = 0;

    finalEmails.forEach((email, idx) => {
      const ar = startRects.get(email);
      const onLand = () => {
        if (!mountedRef.current) return;
        setLandedAvatars((prev) =>
          prev.map((item) => (item.email === email ? { ...item, inStack: true } : item)),
        );
        landedCount += 1;
        if (landedCount === finalEmails.length) {
          finishLanding();
        }
      };

      if (!ar || ar.width <= 0 || typeof document === "undefined") {
        schedule(onLand, idx * 100 + 60);
        return;
      }

      schedule(() => {
        const host = rootRef.current;
        if (!mountedRef.current || !host || !host.isConnected) return;
        const fly = document.createElement("span");
        fly.className = `u473-av ${colorBucket(email)} u473-fly`;
        fly.textContent = initialOf(email);
        fly.style.left = `${ar.left - rootRect.left}px`;
        fly.style.top = `${ar.top - rootRect.top}px`;
        host.appendChild(fly);
        flyNodesRef.current.add(fly);

        const dx = targetRect.left - ar.left + 6;
        const dy = targetRect.top - ar.top + (targetRect.height - ar.height) / 2;

        if (typeof fly.animate !== "function") {
          flyNodesRef.current.delete(fly);
          fly.remove();
          onLand();
          return;
        }

        const anim = fly.animate(
          [
            { transform: "translate(0,0) scale(1)" },
            { transform: "translate(0,2px) scale(.9)", offset: 0.18 },
            { transform: `translate(${dx * 0.55}px,${dy * 0.55 - 30}px) scale(1.2)`, offset: 0.62 },
            { transform: `translate(${dx}px,${dy}px) scale(1.3)` },
          ],
          { duration: 760, easing: "cubic-bezier(.45,.05,.35,1)", fill: "forwards" },
        );
        animsRef.current.add(anim);
        anim.onfinish = () => {
          animsRef.current.delete(anim);
          flyNodesRef.current.delete(fly);
          fly.remove();
          onLand();
        };
      }, idx * 120 + 40);
    });
  };

  const visibleMembers = members.slice(0, MAX_AVATARS);
  const hiddenCount = Math.max(0, members.length - MAX_AVATARS);
  const hasEmails = chips.length > 0 || draft.trim().length > 0;
  const primaryLabel = hasEmails ? "Send invites" : "Generate invite link";

  return (
    <div ref={rootRef} className="ux u473" data-testid="lucian-invite-card">
      <section className="u473-c" aria-labelledby={titleId}>
        <div className="u473-hd">
          <h4 id={titleId}>Invite people</h4>
          <ul ref={stackRef} className="u473-st" aria-label="Workspace members">
            {hiddenCount > 0 && <li className="u473-more">+{hiddenCount}</li>}
            {landedAvatars.map((item, idx) => (
              <li
                key={`new-${item.email}`}
                className={`u473-av ${colorBucket(item.email)} u473-new ${item.inStack ? "is-in" : ""} ${item.calm ? "is-calm" : ""}`}
                title={item.email}
              >
                {initialOf(item.email)}
                {idx === landedAvatars.length - 1 && (
                  <i className="u473-ok" aria-hidden="true">
                    <svg viewBox="0 0 12 12">
                      <path d="m3 6.2 2 2 4-4.4" />
                    </svg>
                  </i>
                )}
              </li>
            ))}
            {visibleMembers.map((member) => (
              <li
                key={member.id}
                className={`u473-av ${colorBucket(member.label)}`}
                title={member.label}
              >
                {initialOf(member.label)}
              </li>
            ))}
          </ul>
        </div>

        <div
          ref={fieldRef}
          className={`u473-f ${shaking ? "is-bad" : ""}`}
          onPointerDown={(e) => {
            if (e.target === fieldRef.current) {
              e.preventDefault();
              inputRef.current?.focus();
            }
          }}
        >
          {chips.map((email) => (
            <span
              key={email}
              data-invite-chip={email}
              className={`u473-ch ${bumpingEmail === email ? "is-bump" : ""} ${sendingChips ? "is-go" : ""}`}
              title={email}
            >
              <span className={`u473-av ${colorBucket(email)}`} aria-hidden="true">
                {initialOf(email)}
              </span>
              <span className="u473-em">{email}</span>
              <button
                type="button"
                className="u473-x"
                disabled={busy || sendingChips}
                aria-label={`Remove ${email}`}
                onClick={() => {
                  removeChip(email);
                  inputRef.current?.focus();
                }}
              >
                <svg viewBox="0 0 10 10" aria-hidden="true">
                  <path d="m2 2 6 6M8 2 2 8" />
                </svg>
              </button>
            </span>
          ))}

          <input
            ref={inputRef}
            type="text"
            inputMode="email"
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
            className="u473-in"
            disabled={busy || sendingChips}
            aria-label={mode === "restricted" ? "Allowed invite emails" : "Optional invite emails"}
            aria-invalid={fieldError ? "true" : undefined}
            placeholder={
              chips.length > 0
                ? ""
                : mode === "restricted"
                  ? "Add teammate emails, press Enter…"
                  : "Optional: add emails to send invite link, or generate an open link"
            }
            value={draft}
            onChange={(e) => {
              const nextVal = e.target.value;
              const isInsertion = nextVal.length > draft.length;
              if (fieldError) setFieldError("");
              // Only split delimiters on newly typed delimiter or pasted multi-email text (never on Backspace edits).
              if (isInsertion && (/[\s,;]$/.test(nextVal) || (nextVal.length - draft.length > 1 && /[\s,;]/.test(nextVal)))) {
                const tail = /[\s,;]$/.test(nextVal) ? "" : nextVal.split(/[\s,;]+/).pop() ?? "";
                const head = tail ? nextVal.slice(0, nextVal.length - tail.length) : nextVal;
                const res = commitRaw(head);
                if (res.ok) setDraft(tail);
                else if (tail) setDraft(`${res.invalidTokens.join(" ")} ${tail}`.trim());
              } else {
                setDraft(nextVal);
              }
            }}
            onBlur={() => {
              if (draft.trim() && draft.includes("@")) {
                commitRaw(draft);
              }
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter" || e.key === ",") {
                if (!draft.trim()) {
                  if (e.key === "Enter" && (chips.length > 0 || mode === "open")) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                  return;
                }
                e.preventDefault();
                commitRaw(draft);
              } else if (e.key === "Backspace" && !draft && chips.length > 0) {
                e.preventDefault();
                removeChip(chips[chips.length - 1]!);
              }
            }}
          />
        </div>

        <p className="u473-er" aria-live="polite">
          {fieldError}
        </p>

        <div className="u473-ft">
          <div className="u473-controls">
            <div className={`u473-rl ${role === "owner" ? "is-alt" : ""}`}>
              <span className="u473-ri" aria-hidden="true">
                <svg className="pen" viewBox="0 0 24 24">
                  <path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z" />
                  <path d="m13.5 6.5 4 4" />
                </svg>
                <svg className="eye" viewBox="0 0 24 24">
                  <path d="M12 3 5 6v6c0 5 3.2 8.4 7 9 3.8-.6 7-4 7-9V6l-7-3Z" />
                </svg>
              </span>
              <select
                aria-label="Invite role"
                value={role}
                disabled={busy || sendingChips}
                onChange={(e) => onRoleChange(e.target.value as "contributor" | "owner")}
              >
                <option value="contributor">Contributor</option>
                <option value="owner">Owner</option>
              </select>
              <svg className="u473-cv" viewBox="0 0 10 10" aria-hidden="true">
                <path d="m2 3.5 3 3 3-3" />
              </svg>
            </div>

            <div className="u473-rl u473-rl-plain">
              <select
                aria-label="Invite access mode"
                value={mode}
                disabled={busy || sendingChips}
                onChange={(e) => onModeChange(e.target.value as "open" | "restricted")}
              >
                <option value="open">Anyone with link (up to 25 uses)</option>
                <option value="restricted">Specific emails only</option>
              </select>
              <svg className="u473-cv" viewBox="0 0 10 10" aria-hidden="true">
                <path d="m2 3.5 3 3 3-3" />
              </svg>
            </div>
          </div>

          <button
            type="button"
            className={`u473-go ${sentBadge ? "is-ok" : ""}`}
            disabled={busy || sendingChips}
            onClick={() => void handleSubmit()}
          >
            <span>{primaryLabel}</span>
            <span aria-hidden={!sentBadge}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="m5 12.5 4.5 4.5L19 7.5" />
              </svg>
              {sentKind === "sent" ? "Sent" : "Created"}
            </span>
          </button>
        </div>
      </section>
      <p className="u473-live" role="status">
        {announcement}
      </p>
    </div>
  );
}
