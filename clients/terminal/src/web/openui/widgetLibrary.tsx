"use client";
/** Safe subset of `@openuidev/intelligent-ui-library` for TINA's dual-mode `/widget` runtime.
 *  Explicitly excludes `HtmlView`, `YouTube`, `Image`, `Link`, `Form`, `Celebration`, and raw SVG
 *  drawing primitives so widgets stay local, theme-synced, and free of external embeds/egress. */
import "../openui/disableDevtools";
import { useEffect, useState } from "react";
import {
  ThemeProvider,
  componentGroups as fullComponentGroups,
  intelligentComponents,
  library as fullIntelligentLibrary,
  type Theme as IntelligentUiTheme,
} from "@openuidev/intelligent-ui-library";
import { createLibrary } from "@openuidev/react-lang";

export const SAFE_WIDGET_COMPONENT_NAMES: ReadonlySet<string> = new Set([
  // Layout
  "Col",
  "Row",
  "Box",
  "Grid",
  "Card",
  "Carousel",
  "Popover",
  "Divider",
  "Spacer",
  // Text & Display
  "Title",
  "Text",
  "Caption",
  "Label",
  "Badge",
  "List",
  "ListItem",
  "Markdown",
  "Quote",
  "Code",
  "Math",
  // Inputs & Local Controls
  "Button",
  "IconButton",
  "Pressable",
  "Input",
  "TextArea",
  "Select",
  "SegmentedControl",
  "Slider",
  "Checkbox",
  "RadioGroup",
  "DatePicker",
  "Timer",
  // Safe Data & Play
  "Icon",
  "Table",
  "Chart",
  "Flashcard",
]);

const safeComponents = intelligentComponents.filter((comp) =>
  SAFE_WIDGET_COMPONENT_NAMES.has(comp.name),
);

const safeGroups = fullComponentGroups
  .map((group) => ({
    ...group,
    components: group.components.filter((name) => SAFE_WIDGET_COMPONENT_NAMES.has(name)),
  }))
  .filter((group) => group.components.length > 0);

/** Isolated widget library keyed on `Col` as root, reusing pure `@functions` from the package. */
export const widgetLibrary = createLibrary({
  root: "Col",
  components: safeComponents,
  functions: Object.values(fullIntelligentLibrary.functions ?? {}),
  componentGroups: safeGroups,
});

export const WidgetThemeProvider = ThemeProvider;

/** Resolved opaque Light theme aligned with TINA's light palette — safe inside `document.body`
 *  portals (`Popover`/`Select`) where `--oui-*` / `--tw-*` vars are not inherited. */
export const TINA_WIDGET_LIGHT_THEME: IntelligentUiTheme = {
  intelligentFont: "inherit",
  intelligentMono: "ui-monospace, SFMono-Regular, Menlo, monospace",
  intelligentCanvas: "#ffffff",
  intelligentSurface: "#f4f5f7",
  intelligentSurfaceStrong: "#e9ecef",
  intelligentBorder: "#e2e5ea",
  intelligentBorderStrong: "#cbd2dc",
  intelligentInfo: "#0f766e",
  intelligentInfoSoft: "rgba(15, 118, 110, 0.12)",
  intelligentSuccess: "#15803d",
  intelligentSuccessSoft: "rgba(21, 128, 61, 0.12)",
  intelligentWarning: "#b45309",
  intelligentWarningSoft: "rgba(180, 83, 9, 0.12)",
  intelligentDanger: "#dc2626",
  intelligentDangerSoft: "rgba(220, 38, 38, 0.12)",
  intelligentFocus: "#0f766e",
  intelligentChart1: "#2563eb",
  intelligentRadiusSm: "7px",
  intelligentRadiusMd: "10px",
  intelligentRadiusLg: "12px",
  intelligentRadiusXl: "14px",
};

/** Resolved opaque Dark theme aligned with TINA's dark palette — safe inside `document.body`
 *  portals (`Popover`/`Select`) where `--oui-*` / `--tw-*` vars are not inherited. */
export const TINA_WIDGET_DARK_THEME: IntelligentUiTheme = {
  intelligentFont: "inherit",
  intelligentMono: "ui-monospace, SFMono-Regular, Menlo, monospace",
  intelligentCanvas: "#141519",
  intelligentSurface: "rgba(255, 255, 255, 0.05)",
  intelligentSurfaceStrong: "rgba(255, 255, 255, 0.10)",
  intelligentBorder: "rgba(255, 255, 255, 0.12)",
  intelligentBorderStrong: "rgba(255, 255, 255, 0.20)",
  intelligentInfo: "#6ee7b7",
  intelligentInfoSoft: "rgba(110, 231, 183, 0.14)",
  intelligentSuccess: "#4ade80",
  intelligentSuccessSoft: "rgba(74, 222, 128, 0.14)",
  intelligentWarning: "#fbbf24",
  intelligentWarningSoft: "rgba(251, 191, 36, 0.14)",
  intelligentDanger: "#f87171",
  intelligentDangerSoft: "rgba(248, 113, 113, 0.14)",
  intelligentFocus: "#6ee7b7",
  intelligentChart1: "#3b82f6",
  intelligentRadiusSm: "7px",
  intelligentRadiusMd: "10px",
  intelligentRadiusLg: "12px",
  intelligentRadiusXl: "14px",
};

export const TINA_WIDGET_THEME_OVERRIDES: IntelligentUiTheme = TINA_WIDGET_DARK_THEME;

/** Observe TINA's `html[data-theme]` attribute so `@openuidev/intelligent-ui-library` stays synced. */
export function useTinaThemeMode(): "dark" | "light" {
  const [mode, setMode] = useState<"dark" | "light">(() => {
    if (typeof document === "undefined") return "dark";
    return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
  });

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => {
      setMode(document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark");
    };
    sync();
    if (typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);

  return mode;
}
