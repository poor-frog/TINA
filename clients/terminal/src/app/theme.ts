/** Theme — color mode (dark | light) + UI skin theme (default | tet-2027).
 *  Both choices persist in localStorage and apply as data-theme + data-ui-theme on <html>;
 *  CSS tokens repaint every surface cleanly without breaking layout or logic. */
import { useCallback, useEffect, useLayoutEffect, useSyncExternalStore } from "react";

export type Theme = "dark" | "light";
export type UiThemeId = "default" | "tet-2027";

export interface UiThemeMeta {
  id: UiThemeId;
  name: string;
  shortName: string;
  badge: string;
  subtitle: string;
  description: string;
  swatches: readonly string[];
}

/** Central extensible registry of UI themes — add future seasonal/editorial skins here. */
export const UI_THEMES: readonly UiThemeMeta[] = [
  {
    id: "default",
    name: "Default",
    shortName: "Default",
    badge: "Classic",
    subtitle: "Graphite Emerald & Paper Light",
    description:
      "Giao diện tiêu chuẩn tinh gọn của TINA với bảng màu Graphite Emerald (Dark) & Paper Light.",
    swatches: ["#0D1310", "#176B5B", "#91D7BE", "#F6FAF7"],
  },
  {
    id: "tet-2027",
    name: "Tết",
    shortName: "Tết",
    badge: "Đinh Mùi 2027",
    subtitle: "Modern Oriental · Lunar New Year",
    description:
      "Tết Nguyên Đán Đinh Mùi 2027: giấy dó #FAF7F2, đỏ son trầm #B91C1C, vàng đồng #D97706, trống đồng Đông Sơn, hoa mai/đào & bé Lân.",
    swatches: ["#FAF7F2", "#B91C1C", "#D97706", "#1F1412"],
  },
];

const KEY = "tina.terminal.theme";
const UI_THEME_KEY = "tina.terminal.uiTheme";
const PREV_MODE_KEY = "tina.terminal.defaultModeBeforeSkin";
const TET_EFFECTS_KEY = "tina.terminal.tetEffects";
const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function readStoredTheme(): Theme | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw === "light" || raw === "dark" ? raw : null;
  } catch {
    return null;
  }
}

function readStoredUiTheme(): UiThemeId | null {
  try {
    const raw = localStorage.getItem(UI_THEME_KEY);
    return raw === "tet-2027" || raw === "default" ? raw : null;
  } catch {
    return null;
  }
}

function readStoredTetEffects(): boolean | null {
  try {
    const raw = localStorage.getItem(TET_EFFECTS_KEY);
    if (raw === "off") return false;
    if (raw === "on") return true;
    return null;
  } catch {
    return null;
  }
}

export function getTheme(): Theme {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-theme");
    if (attr === "light" || attr === "dark") return attr;
  }
  try {
    return localStorage.getItem(KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export const THEME_CHANGED_EVENT = "tina:theme-changed";
export const UI_THEME_CHANGED_EVENT = "tina:ui-theme-changed";
export const TET_EFFECTS_CHANGED_EVENT = "tina:tet-effects-changed";

export function applyTheme(t: Theme) {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-theme", t);
  try { localStorage.setItem(KEY, t); } catch { /* storage unavailable */ }
  try {
    window.dispatchEvent(new CustomEvent<Theme>(THEME_CHANGED_EVENT, { detail: t }));
  } catch { /* ignore in restricted environments */ }
}

export function getUiTheme(): UiThemeId {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-ui-theme");
    if (attr === "tet-2027" || attr === "default") return attr;
  }
  try {
    return localStorage.getItem(UI_THEME_KEY) === "tet-2027" ? "tet-2027" : "default";
  } catch {
    return "default";
  }
}

export function applyUiTheme(next: UiThemeId, opts?: { switchToDay?: boolean }) {
  if (typeof document === "undefined") return;
  const prev = getUiTheme();
  document.documentElement.setAttribute("data-ui-theme", next);
  try { localStorage.setItem(UI_THEME_KEY, next); } catch { /* storage unavailable */ }

  if (next === "tet-2027" && prev !== "tet-2027" && opts?.switchToDay !== false) {
    // Remember the user's Default color mode and present Tết Đinh Mùi 2027 in its signature
    // warm Giấy Dó light palette (#FAF7F2); users can still flip to Sơn Mài dark mode anytime.
    try { localStorage.setItem(PREV_MODE_KEY, getTheme()); } catch { /* storage unavailable */ }
    if (getTheme() !== "light") {
      applyTheme("light");
    }
  } else if (next === "default" && prev === "tet-2027") {
    try {
      const savedPrev = localStorage.getItem(PREV_MODE_KEY);
      if (savedPrev === "dark" || savedPrev === "light") {
        localStorage.removeItem(PREV_MODE_KEY);
        if (getTheme() !== savedPrev) applyTheme(savedPrev);
      }
    } catch { /* storage unavailable */ }
  }

  try {
    window.dispatchEvent(new CustomEvent<UiThemeId>(UI_THEME_CHANGED_EVENT, { detail: next }));
  } catch { /* ignore in restricted environments */ }
}

export function getTetEffectsEnabled(): boolean {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-tet-effects");
    if (attr === "off") return false;
    if (attr === "on") return true;
  }
  try {
    return localStorage.getItem(TET_EFFECTS_KEY) !== "off";
  } catch {
    return true;
  }
}

export function applyTetEffectsEnabled(enabled: boolean) {
  if (typeof document === "undefined") return;
  const val = enabled ? "on" : "off";
  document.documentElement.setAttribute("data-tet-effects", val);
  try { localStorage.setItem(TET_EFFECTS_KEY, val); } catch { /* storage unavailable */ }
  try {
    window.dispatchEvent(new CustomEvent<boolean>(TET_EFFECTS_CHANGED_EVENT, { detail: enabled }));
  } catch { /* ignore in restricted environments */ }
}

/** Single module-level listener hub so N mounted components (e.g. TinaPetAvatar per message)
 *  never attach 2×N global window listeners or trigger N redundant DOM attribute writes. */
const themeListeners = new Set<() => void>();
const uiThemeListeners = new Set<() => void>();
const tetEffectsListeners = new Set<() => void>();
let globalListenersAttached = false;

function notifyAll(set: Set<() => void>) {
  set.forEach((cb) => cb());
}

function attachGlobalThemeListeners() {
  if (globalListenersAttached || typeof window === "undefined" || typeof document === "undefined") return;
  globalListenersAttached = true;

  window.addEventListener(THEME_CHANGED_EVENT, () => notifyAll(themeListeners));
  window.addEventListener(UI_THEME_CHANGED_EVENT, () => notifyAll(uiThemeListeners));
  window.addEventListener(TET_EFFECTS_CHANGED_EVENT, () => notifyAll(tetEffectsListeners));

  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === null || event.key === KEY) {
      const next: Theme = event.key === null ? "dark" : event.newValue === "light" ? "light" : "dark";
      if (document.documentElement.getAttribute("data-theme") !== next) {
        document.documentElement.setAttribute("data-theme", next);
      }
      notifyAll(themeListeners);
    }
    if (event.key === null || event.key === UI_THEME_KEY) {
      const next: UiThemeId = event.key === null ? "default" : event.newValue === "tet-2027" ? "tet-2027" : "default";
      if (document.documentElement.getAttribute("data-ui-theme") !== next) {
        document.documentElement.setAttribute("data-ui-theme", next);
      }
      notifyAll(uiThemeListeners);
    }
    if (event.key === null || event.key === TET_EFFECTS_KEY) {
      const next = event.key === null ? true : event.newValue !== "off";
      const attr = next ? "on" : "off";
      if (document.documentElement.getAttribute("data-tet-effects") !== attr) {
        document.documentElement.setAttribute("data-tet-effects", attr);
      }
      notifyAll(tetEffectsListeners);
    }
  });

  if (typeof MutationObserver !== "undefined") {
    const obs = new MutationObserver((mutations) => {
      let t = false;
      let u = false;
      let e = false;
      for (const m of mutations) {
        if (m.attributeName === "data-theme") t = true;
        else if (m.attributeName === "data-ui-theme") u = true;
        else if (m.attributeName === "data-tet-effects") e = true;
      }
      if (t) notifyAll(themeListeners);
      if (u) notifyAll(uiThemeListeners);
      if (e) notifyAll(tetEffectsListeners);
    });
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-ui-theme", "data-tet-effects"],
    });
  }
}

function subscribeTheme(cb: () => void) {
  attachGlobalThemeListeners();
  themeListeners.add(cb);
  return () => { themeListeners.delete(cb); };
}

function subscribeUiTheme(cb: () => void) {
  attachGlobalThemeListeners();
  uiThemeListeners.add(cb);
  return () => { uiThemeListeners.delete(cb); };
}

function subscribeTetEffects(cb: () => void) {
  attachGlobalThemeListeners();
  tetEffectsListeners.add(cb);
  return () => { tetEffectsListeners.delete(cb); };
}

const getServerTheme = (): Theme => "dark";
const getServerUiTheme = (): UiThemeId => "default";
const getServerTetEffects = (): boolean => true;

/** Reactive theme state + a toggle, kept in sync with the DOM/localStorage. */
export function useTheme(): [Theme, () => void] {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, getServerTheme);
  useIsoLayoutEffect(() => {
    const stored = readStoredTheme();
    const t = stored ?? getTheme();
    if (document.documentElement.getAttribute("data-theme") !== t) {
      document.documentElement.setAttribute("data-theme", t);
      notifyAll(themeListeners);
    }
  }, []);
  const toggle = useCallback(() => {
    const next: Theme = getTheme() === "dark" ? "light" : "dark";
    applyTheme(next);
  }, []);
  return [theme, toggle];
}

/** Reactive UI skin theme ("default" | "tet-2027") synced across tabs & components. */
export function useUiTheme(): [UiThemeId, (next: UiThemeId, opts?: { switchToDay?: boolean }) => void, () => void] {
  const uiTheme = useSyncExternalStore(subscribeUiTheme, getUiTheme, getServerUiTheme);
  useIsoLayoutEffect(() => {
    const stored = readStoredUiTheme();
    const current = stored ?? getUiTheme();
    if (document.documentElement.getAttribute("data-ui-theme") !== current) {
      document.documentElement.setAttribute("data-ui-theme", current);
      notifyAll(uiThemeListeners);
    }
  }, []);

  const setUiTheme = useCallback((next: UiThemeId, opts?: { switchToDay?: boolean }) => {
    applyUiTheme(next, opts);
  }, []);

  const toggleTet = useCallback(() => {
    const next: UiThemeId = getUiTheme() === "tet-2027" ? "default" : "tet-2027";
    applyUiTheme(next);
  }, []);

  return [uiTheme, setUiTheme, toggleTet];
}

/** Reactive toggle for decorative Tết animations (petals + lantern sway). */
export function useTetEffects(): [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(subscribeTetEffects, getTetEffectsEnabled, getServerTetEffects);
  useIsoLayoutEffect(() => {
    const stored = readStoredTetEffects();
    const current = stored ?? getTetEffectsEnabled();
    const val = current ? "on" : "off";
    if (document.documentElement.getAttribute("data-tet-effects") !== val) {
      document.documentElement.setAttribute("data-tet-effects", val);
      notifyAll(tetEffectsListeners);
    }
  }, []);

  const setEnabled = useCallback((next: boolean) => {
    applyTetEffectsEnabled(next);
  }, []);

  return [enabled, setEnabled];
}
