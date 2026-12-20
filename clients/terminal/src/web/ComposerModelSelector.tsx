"use client";
/** ComposerModelSelector — Compact model/provider switcher anchored in the Ask Tina composer.
 *  Wired to TINA's real `/api/user/models` & `/api/models/catalog` APIs, stays synced with
 *  Settings → Models via `tina-models-changed`, guards against accidental API-key clearing across
 *  direct-API providers (`gemini`, `groq`, `deepseek`), and hides when `hideModelSettings` is set. */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { WebIcon } from "./Icons";
import { emitWebToast } from "./lucian/webToast";
import { presentError } from "../surfaces/apiClient";
import { fallbackChoicesForMode, hasLiveCatalog, type ModelChoice } from "../surfaces/modelCatalog";
import {
  apiModelProvider,
  fetchModelCatalog,
  getModelPrefs,
  setModelPrefs,
  type ModelPrefs,
} from "../surfaces/settingsApi";
import styles from "./ComposerModelSelector.module.css";

interface BuiltinModelOption {
  id: string;
  label: string;
  shortLabel: string;
  hint: string;
}

const BUILTIN_BEDROCK_OPTIONS: readonly BuiltinModelOption[] = [
  {
    id: "amazon.nova-lite-v1:0",
    label: "Amazon Nova Lite",
    shortLabel: "Nova Lite",
    hint: "Fast · default",
  },
  {
    id: "us.anthropic.claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    shortLabel: "Sonnet 4.6",
    hint: "Deep reasoning",
  },
];

/** Mirrors admin-api `_DIRECT_API_MODES`: switching `mode` across these boundaries clears `api_key`. */
const DIRECT_API_MODES = new Set(["groq", "deepseek", "gemini"]);
const KEYLESS_BYO_MODES = new Set(["subscription", "openai-subscription"]);

const PROVIDER_LABELS: Record<string, string> = {
  "": "Bedrock",
  "openai-api": "OpenAI",
  openai: "OpenAI",
  anthropic: "Claude",
  gemini: "Gemini",
  groq: "Groq",
  deepseek: "DeepSeek",
  bedrock: "Bedrock",
  subscription: "Claude",
  "claude-code": "Claude",
  "openai-subscription": "ChatGPT",
  custom: "Custom",
};

const MENU_WIDTH = 286;
const MENU_EST_HEIGHT = 290;
const VIEWPORT_PAD = 12;

const MODEL_TOKEN_OVERRIDES: Record<string, string> = {
  gpt: "GPT",
  deepseek: "DeepSeek",
  openai: "OpenAI",
  gemini: "Gemini",
  claude: "Claude",
  llama: "Llama",
  qwen: "Qwen",
  mistral: "Mistral",
  sonnet: "Sonnet",
  haiku: "Haiku",
  opus: "Opus",
  flash: "Flash",
  pro: "Pro",
  lite: "Lite",
  mini: "Mini",
  nano: "Nano",
  turbo: "Turbo",
  chat: "Chat",
  coder: "Coder",
  reasoner: "Reasoner",
  versatile: "Versatile",
  instant: "Instant",
  preview: "Preview",
};

function prettifyModelSlug(slug: string): string {
  // Preserve already human-formatted names (containing spaces or mixed case like "GPT-4o Mini")
  if (/\s/.test(slug) || /[A-Z]/.test(slug)) return slug;
  const parts = slug.split("-").filter(Boolean);
  if (parts.length === 0) return slug;

  // Keep version-paired brand prefixes like `gpt-5` -> `GPT-5`, `gpt-4o-mini` -> `GPT-4o Mini`
  if (parts[0] === "gpt" && parts.length >= 2) {
    const head = `GPT-${parts[1]}`;
    const rest = parts.slice(2).map((p) => {
      if (MODEL_TOKEN_OVERRIDES[p]) return MODEL_TOKEN_OVERRIDES[p];
      if (/^\d+[a-z]$/.test(p)) return p.toUpperCase();
      return p.charAt(0).toUpperCase() + p.slice(1);
    });
    return [head, ...rest].join(" ");
  }

  // Merge adjacent single-digit Claude version tokens like `claude-3-7-sonnet` -> `Claude 3.7 Sonnet`
  const merged: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const cur = parts[i];
    const next = parts[i + 1];
    if (/^\d$/.test(cur) && next && /^\d$/.test(next)) {
      merged.push(`${cur}.${next}`);
      i += 1;
      continue;
    }
    if (MODEL_TOKEN_OVERRIDES[cur]) {
      merged.push(MODEL_TOKEN_OVERRIDES[cur]);
    } else if (/^r\d+$/i.test(cur) || /^\d+b$/i.test(cur)) {
      merged.push(cur.toUpperCase());
    } else if (/^\d/.test(cur)) {
      merged.push(cur);
    } else {
      merged.push(cur.charAt(0).toUpperCase() + cur.slice(1));
    }
  }
  return merged.join(" ");
}

export function formatShortModelLabel(mode: string, model: string): string {
  const cleanMode = mode.trim();
  const cleanModel = model.trim();
  if (!cleanMode) {
    const builtin = BUILTIN_BEDROCK_OPTIONS.find((o) => o.id === cleanModel);
    if (builtin) return builtin.shortLabel;
    if (!cleanModel) return "Nova Lite";
  }
  if (!cleanModel) {
    const info = apiModelProvider(cleanMode);
    if (info) return prettifyModelSlug(info.model);
    return PROVIDER_LABELS[cleanMode] || "Default model";
  }
  const tail = cleanModel.includes("/") ? cleanModel.split("/").pop() || cleanModel : cleanModel;
  const stripped = tail
    .replace(/^us\.anthropic\./, "")
    .replace(/^anthropic\./, "")
    .replace(/-v\d+:\d+$/, "")
    .replace(/-\d{8}$/, "");
  const pretty = prettifyModelSlug(stripped);
  return pretty.length > 24 ? `${pretty.slice(0, 22)}…` : pretty;
}

export interface ComposerModelSelectorProps {
  disabled?: boolean;
  hidden?: boolean;
  eagerLoad?: boolean;
  activeModelHint?: string;
  activeProviderHint?: string;
  onOpenSettings?: () => void;
}

interface PendingKeyClearSwitch {
  nextMode: string;
  nextModel: string;
  displayLabel: string;
  clearingProviderLabel: string;
}

export function ComposerModelSelector({
  disabled = false,
  hidden = false,
  eagerLoad = false,
  activeModelHint,
  activeProviderHint,
  onOpenSettings,
}: ComposerModelSelectorProps) {
  const [prefs, setPrefs] = useState<ModelPrefs | null>(null);
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [savedByoMode, setSavedByoMode] = useState<string>("");
  const [savedByoRegion, setSavedByoRegion] = useState<string | undefined>(undefined);
  const [catalog, setCatalog] = useState<ModelChoice[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const [pendingClearSwitch, setPendingClearSwitch] = useState<PendingKeyClearSwitch | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const prefsSeqRef = useRef(0);
  const dialogId = useId();
  const builtinGroupLabelId = useId();
  const byoGroupLabelId = useId();

  const loadPrefs = useCallback(async (signal?: AbortSignal) => {
    const seq = ++prefsSeqRef.current;
    try {
      const next = await getModelPrefs();
      if (signal?.aborted || seq !== prefsSeqRef.current) return;
      setPrefs(next);
      setPrefsLoaded(true);
      const rawMode = (next.mode ?? "").trim();
      if (rawMode && (next.api_key_set || KEYLESS_BYO_MODES.has(rawMode))) {
        setSavedByoMode(rawMode);
        if (next.region) setSavedByoRegion(next.region);
      } else if (!rawMode && !next.api_key_set) {
        setSavedByoMode("");
      }
    } catch {
      // Fail-soft when backend/tests omit /api/user/models; keep built-in default display.
    }
  }, []);

  useEffect(() => {
    if (hidden) return;
    const ctrl = new AbortController();
    if (eagerLoad) {
      void loadPrefs(ctrl.signal);
    }
    const onModelsChanged = () => {
      void loadPrefs(ctrl.signal);
    };
    window.addEventListener("tina-models-changed", onModelsChanged);
    return () => {
      ctrl.abort();
      window.removeEventListener("tina-models-changed", onModelsChanged);
    };
  }, [eagerLoad, hidden, loadPrefs]);

  useEffect(() => {
    if (!open || hidden || prefsLoaded) return;
    const ctrl = new AbortController();
    void loadPrefs(ctrl.signal);
    return () => ctrl.abort();
  }, [hidden, loadPrefs, open, prefsLoaded]);

  const activeMode = (prefs?.mode ?? "").trim();
  const activeModel = (prefs?.model ?? "").trim();
  const canReuseSavedByo = Boolean(
    savedByoMode && (prefs?.api_key_set || KEYLESS_BYO_MODES.has(savedByoMode)),
  );
  const byoMode = activeMode || (canReuseSavedByo ? savedByoMode : "");

  useEffect(() => {
    if (!open || !byoMode) return;
    const fallback = fallbackChoicesForMode(byoMode) ?? [];
    setCatalog(fallback);
    if (!hasLiveCatalog(byoMode)) return;
    const ctrl = new AbortController();
    setCatalogLoading(true);
    void fetchModelCatalog(byoMode, undefined, ctrl.signal, prefs?.region ?? savedByoRegion)
      .then((rows) => {
        if (ctrl.signal.aborted) return;
        const mapped: ModelChoice[] = rows
          .filter((r) => typeof r?.id === "string" && r.id.trim().length > 0)
          .slice(0, 24)
          .map((r) => ({ id: r.id, label: r.name || r.id, supportsTools: r.supports_tools }));
        if (mapped.length > 0) setCatalog(mapped);
      })
      .catch(() => {
        // Keep offline fallback silently when live catalog is unavailable.
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setCatalogLoading(false);
      });
    return () => ctrl.abort();
  }, [open, byoMode, prefs?.region, savedByoRegion]);

  const byoOptions = useMemo<ModelChoice[]>(() => {
    if (!byoMode) return [];
    const seen = new Set<string>();
    const out: ModelChoice[] = [];
    if (activeMode === byoMode && activeModel) {
      seen.add(activeModel);
      out.push({ id: activeModel, label: formatShortModelLabel(byoMode, activeModel) });
    }
    for (const item of catalog) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    }
    if (out.length === 0) {
      const info = apiModelProvider(byoMode);
      if (info) out.push({ id: info.model, label: info.model });
    }
    return out;
  }, [activeMode, activeModel, byoMode, catalog]);

  const updateCoords = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const w = menuRef.current?.offsetWidth || Math.min(MENU_WIDTH, window.innerWidth - VIEWPORT_PAD * 2);
    const h = menuRef.current?.offsetHeight || MENU_EST_HEIGHT;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.left;
    left = Math.max(VIEWPORT_PAD, Math.min(vw - w - VIEWPORT_PAD, left));
    const preferAbove = rect.top >= h + 16 || vh - rect.bottom < h + 16;
    let top = preferAbove ? rect.top - h - 8 : rect.bottom + 8;
    top = Math.max(VIEWPORT_PAD, Math.min(vh - h - VIEWPORT_PAD, top));
    setCoords({ left, top });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      setPendingClearSwitch(null);
      return;
    }
    updateCoords();
  }, [open, byoMode, byoOptions.length, catalogLoading, pendingClearSwitch, updateCoords]);

  // Focus selected (or first) option whenever the menu opens so ArrowUp/ArrowDown/Tab work immediately.
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      const selected =
        menuRef.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]') ??
        menuRef.current?.querySelector<HTMLButtonElement>('[role="option"]');
      selected?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (pendingClearSwitch) {
          setPendingClearSwitch(null);
          return;
        }
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    const onViewport = () => updateCoords();
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewport);
    window.addEventListener("scroll", onViewport, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewport);
      window.removeEventListener("scroll", onViewport, true);
    };
  }, [open, pendingClearSwitch, updateCoords]);

  const commitModelSwitch = useCallback(
    async (nextMode: string, nextModel: string, displayLabel: string) => {
      if (saving) return;
      setSaving(true);
      try {
        const updated = await setModelPrefs({ mode: nextMode, model: nextModel });
        prefsSeqRef.current += 1;
        setPrefs(updated);
        setPrefsLoaded(true);
        const updatedMode = (updated.mode ?? "").trim();
        if (updatedMode && (updated.api_key_set || KEYLESS_BYO_MODES.has(updatedMode))) {
          setSavedByoMode(updatedMode);
        } else if (!updated.api_key_set && !KEYLESS_BYO_MODES.has(updatedMode)) {
          setSavedByoMode("");
        }
        window.dispatchEvent(new Event("tina-models-changed"));
        emitWebToast({ message: `Switched model to ${displayLabel}`, tone: "success" });
        setPendingClearSwitch(null);
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      } catch (err) {
        emitWebToast({ message: presentError(err).headline, tone: "error" });
      } finally {
        setSaving(false);
      }
    },
    [saving],
  );

  const selectModel = useCallback(
    (nextMode: string, nextModel: string, displayLabel: string) => {
      if (saving) return;
      const sameSelection =
        activeMode === nextMode &&
        (activeModel === nextModel ||
          (!activeMode && !activeModel && nextModel === BUILTIN_BEDROCK_OPTIONS[0].id));
      if (sameSelection) {
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
        return;
      }
      // Guard against admin-api's `_DIRECT_API_MODES` boundary wipe: switching away from a saved
      // Gemini/Groq/DeepSeek key clears `api_key` on the server, so require explicit confirmation.
      const willClearDirectApiKey =
        activeMode !== nextMode &&
        DIRECT_API_MODES.has(activeMode) &&
        Boolean(prefs?.api_key_set);
      if (willClearDirectApiKey) {
        setPendingClearSwitch({
          nextMode,
          nextModel,
          displayLabel,
          clearingProviderLabel: PROVIDER_LABELS[activeMode] ?? activeMode,
        });
        return;
      }
      void commitModelSwitch(nextMode, nextModel, displayLabel);
    },
    [activeMode, activeModel, commitModelSwitch, prefs?.api_key_set, saving],
  );

  if (hidden) return null;

  const displayMode = prefs ? activeMode : (activeProviderHint ?? "");
  const displayModel = prefs ? activeModel : (activeModelHint ?? "");
  const providerBadge = PROVIDER_LABELS[displayMode] ?? (displayMode || "Bedrock");
  const triggerText = formatShortModelLabel(displayMode, displayModel);
  const fullModelLabel = triggerText.toLowerCase().startsWith(providerBadge.toLowerCase())
    ? triggerText
    : `${providerBadge} · ${triggerText}`;
  const ariaModelLabel = triggerText.toLowerCase().startsWith(providerBadge.toLowerCase())
    ? triggerText
    : `${providerBadge} ${triggerText}`;

  const menuNode = open ? (
    <div
      ref={menuRef}
      id={dialogId}
      role="dialog"
      aria-label="Select AI model"
      className={styles.menu}
      style={
        coords
          ? { left: `${coords.left}px`, top: `${coords.top}px`, visibility: "visible" }
          : { left: `${VIEWPORT_PAD}px`, top: `${VIEWPORT_PAD}px`, visibility: "hidden" }
      }
      onKeyDown={(e) => {
        if (e.key === "Tab") {
          if (pendingClearSwitch) return;
          const focusables = Array.from(
            menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [],
          );
          const active = document.activeElement as HTMLButtonElement | null;
          const isOption = Boolean(active?.matches('[role="option"]'));
          if (!e.shiftKey && isOption && onOpenSettings && focusables.length > 0) {
            const footerBtn = focusables[focusables.length - 1];
            if (footerBtn && footerBtn !== active) {
              e.preventDefault();
              footerBtn.focus();
              return;
            }
          }
          setOpen(false);
          return;
        }
        if (pendingClearSwitch) return;
        const opts = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []);
        if (opts.length === 0) return;
        const idx = opts.indexOf(document.activeElement as HTMLButtonElement);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const delta = e.key === "ArrowDown" ? 1 : -1;
          const base = idx < 0 ? (delta > 0 ? -1 : 0) : idx;
          opts[(base + delta + opts.length) % opts.length]?.focus();
        } else if (e.key === "Home") {
          e.preventDefault();
          opts[0]?.focus();
        } else if (e.key === "End") {
          e.preventDefault();
          opts[opts.length - 1]?.focus();
        }
      }}
    >
      {pendingClearSwitch && (
        <div className={styles.confirmBox} role="alert">
          <p className={styles.confirmText}>
            Switching to <strong>{pendingClearSwitch.displayLabel}</strong> will clear your saved{" "}
            {pendingClearSwitch.clearingProviderLabel} API key.
          </p>
          <div className={styles.confirmActions}>
            <button
              type="button"
              className={styles.confirmCancel}
              disabled={saving}
              onClick={() => setPendingClearSwitch(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className={styles.confirmProceed}
              disabled={saving}
              onClick={() =>
                void commitModelSwitch(
                  pendingClearSwitch.nextMode,
                  pendingClearSwitch.nextModel,
                  pendingClearSwitch.displayLabel,
                )
              }
            >
              {saving ? "Switching…" : "Switch & clear key"}
            </button>
          </div>
        </div>
      )}

      <div role="listbox" aria-label="Available AI models" className={styles.listbox}>
        <div role="group" aria-labelledby={builtinGroupLabelId}>
          <div id={builtinGroupLabelId} className={styles.sectionHeader}>
            <span>Built-in Amazon Bedrock</span>
          </div>
          {BUILTIN_BEDROCK_OPTIONS.map((opt) => {
            const selected =
              activeMode === "" &&
              (activeModel === opt.id || (!activeModel && opt.id === BUILTIN_BEDROCK_OPTIONS[0].id));
            return (
              <button
                key={opt.id}
                type="button"
                role="option"
                aria-selected={selected}
                disabled={saving}
                className={`${styles.option} ${selected ? styles.optionSelected : ""}`}
                onClick={() => selectModel("", opt.id, opt.label)}
              >
                <span className={styles.optionCopy}>
                  <span className={styles.optionLabel}>{opt.label}</span>
                  <span className={styles.optionHint}>{opt.hint}</span>
                </span>
                {selected && <WebIcon name="check" size={13} />}
              </button>
            );
          })}
        </div>

        {byoMode && byoOptions.length > 0 && (
          <>
            <div className={styles.divider} role="separator" />
            <div role="group" aria-labelledby={byoGroupLabelId}>
              <div id={byoGroupLabelId} className={styles.sectionHeader}>
                <span>{PROVIDER_LABELS[byoMode] ?? byoMode}</span>
                {catalogLoading && <span className={styles.loadingTag}>Syncing…</span>}
              </div>
              <div className={styles.scrollList}>
                {byoOptions.map((opt) => {
                  const selected = activeMode === byoMode && activeModel === opt.id;
                  return (
                    <button
                      key={`${byoMode}:${opt.id}`}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      disabled={saving}
                      className={`${styles.option} ${selected ? styles.optionSelected : ""}`}
                      onClick={() => selectModel(byoMode, opt.id, opt.label)}
                    >
                      <span className={styles.optionCopy}>
                        <span className={styles.optionLabel} title={opt.id}>
                          {opt.label}
                        </span>
                        {opt.label !== opt.id && (
                          <span className={styles.optionHint}>{opt.id}</span>
                        )}
                      </span>
                      {selected && <WebIcon name="check" size={13} />}
                    </button>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>

      {onOpenSettings && (
        <>
          <div className={styles.divider} role="separator" />
          <button
            type="button"
            className={styles.footerBtn}
            onClick={() => {
              setOpen(false);
              onOpenSettings();
            }}
          >
            <WebIcon name="settings" size={13} />
            <span>Manage providers &amp; API keys</span>
          </button>
        </>
      )}
    </div>
  ) : null;

  return (
    <span className={styles.wrap}>
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.trigger} ${open ? styles.triggerOpen : ""}`}
        disabled={disabled || saving}
        aria-label={`AI model: ${ariaModelLabel}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        title={
          disabled
            ? "Wait for the current response to finish before switching models"
            : `Switch AI model (${fullModelLabel})`
        }
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <WebIcon name="cpu" size={13} />
        <span className={styles.triggerLabel}>{triggerText}</span>
        <WebIcon name="chevronDown" size={11} />
      </button>
      {menuNode && (typeof document !== "undefined" ? createPortal(menuNode, document.body) : menuNode)}
    </span>
  );
}
