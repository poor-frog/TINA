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
