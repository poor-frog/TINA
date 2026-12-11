/** Theme — dark (default) vs day mode. The choice is persisted and applied as data-theme on <html>;
 *  globals.css repaints every surface from the swapped CSS variables. */
import { useEffect, useLayoutEffect, useState } from "react";

export type Theme = "dark" | "light";
const KEY = "tina.terminal.theme";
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

export function applyTheme(t: Theme) {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-theme", t);
  try { localStorage.setItem(KEY, t); } catch { /* storage unavailable */ }
  try {
    window.dispatchEvent(new CustomEvent<Theme>(THEME_CHANGED_EVENT, { detail: t }));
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
