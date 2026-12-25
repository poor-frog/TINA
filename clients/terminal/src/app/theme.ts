/** Theme — color mode (dark | light) + UI skin theme (default | tet-2027).
 *  Both choices persist in localStorage and apply as data-theme + data-ui-theme on <html>;
 *  CSS tokens repaint every surface cleanly without breaking layout or logic. */
import { useCallback, useEffect, useLayoutEffect, useState } from "react";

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

/** Reactive theme state + a toggle, kept in sync with the DOM/localStorage. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>("dark");
  useIsoLayoutEffect(() => {
    const existingAttr = document.documentElement.getAttribute("data-theme");
    const t = getTheme();
    setTheme(t);
    if (existingAttr !== "dark" && existingAttr !== "light") {
      document.documentElement.setAttribute("data-theme", t);
    }
    const onChanged = (event: Event) => {
      const next = (event as CustomEvent<Theme>).detail;
      if (next === "dark" || next === "light") setTheme(next);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== KEY) return;
      const next: Theme = event.newValue === "light" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      setTheme(next);
    };
    window.addEventListener(THEME_CHANGED_EVENT, onChanged);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(THEME_CHANGED_EVENT, onChanged);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  const toggle = () => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    applyTheme(next);
  };
  return [theme, toggle];
}

/** Reactive UI skin theme ("default" | "tet-2027") synced across tabs & components. */
export function useUiTheme(): [UiThemeId, (next: UiThemeId, opts?: { switchToDay?: boolean }) => void, () => void] {
  const [uiTheme, setUiThemeState] = useState<UiThemeId>("default");
  useIsoLayoutEffect(() => {
    const existingAttr = document.documentElement.getAttribute("data-ui-theme");
    const current = getUiTheme();
    setUiThemeState(current);
    if (existingAttr !== "default" && existingAttr !== "tet-2027") {
      document.documentElement.setAttribute("data-ui-theme", current);
    }
    const onChanged = (event: Event) => {
      const next = (event as CustomEvent<UiThemeId>).detail;
      if (next === "default" || next === "tet-2027") setUiThemeState(next);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== UI_THEME_KEY) return;
      const next: UiThemeId = event.newValue === "tet-2027" ? "tet-2027" : "default";
      document.documentElement.setAttribute("data-ui-theme", next);
      setUiThemeState(next);
    };
    window.addEventListener(UI_THEME_CHANGED_EVENT, onChanged);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(UI_THEME_CHANGED_EVENT, onChanged);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const setUiTheme = useCallback((next: UiThemeId, opts?: { switchToDay?: boolean }) => {
    setUiThemeState(next);
    applyUiTheme(next, opts);
  }, []);

  const toggleTet = useCallback(() => {
    const next: UiThemeId = getUiTheme() === "tet-2027" ? "default" : "tet-2027";
    setUiThemeState(next);
    applyUiTheme(next);
  }, []);

  return [uiTheme, setUiTheme, toggleTet];
}

/** Reactive toggle for decorative Tết animations (petals + lantern sway). */
export function useTetEffects(): [boolean, (enabled: boolean) => void] {
  const [enabled, setEnabledState] = useState<boolean>(true);
  useIsoLayoutEffect(() => {
    const current = getTetEffectsEnabled();
    setEnabledState(current);
    document.documentElement.setAttribute("data-tet-effects", current ? "on" : "off");
    const onChanged = (event: Event) => {
      const next = Boolean((event as CustomEvent<boolean>).detail);
      setEnabledState(next);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== TET_EFFECTS_KEY) return;
      const next = event.newValue !== "off";
      document.documentElement.setAttribute("data-tet-effects", next ? "on" : "off");
      setEnabledState(next);
    };
    window.addEventListener(TET_EFFECTS_CHANGED_EVENT, onChanged);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(TET_EFFECTS_CHANGED_EVENT, onChanged);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const setEnabled = useCallback((next: boolean) => {
    setEnabledState(next);
    applyTetEffectsEnabled(next);
  }, []);

  return [enabled, setEnabled];
}
