"use client";

import { Component, useEffect, useLayoutEffect, useState, type ComponentType, type ReactNode } from "react";
import type { GrainGradientProps } from "@paper-design/shaders-react";
import styles from "./AskGrainBackdrop.module.css";

export type AskGrainMode = "idle" | "quiet";

export interface AskGrainBackdropProps {
  /** "idle" = empty welcome view (animated); "quiet" = active thread (paused, low opacity). */
  mode: AskGrainMode;
  /** Accelerates subtle drift while Tina is streaming or the mic is recording. */
  active?: boolean;
}

interface PalettePreset {
  colorBack: string;
  colors: string[];
  noise: number;
}

const DARK_PRESET: PalettePreset = {
  colorBack: "#0d0d10",
  colors: ["#0e2e29", "#176b5b", "#1e3a5f", "#173330"],
  noise: 0.22,
};

const LIGHT_PRESET: PalettePreset = {
  colorBack: "#f6f8f7",
  colors: ["#cdeae1", "#dbe7f8", "#b9dfd4", "#eaf3f0"],
  noise: 0.14,
};

const TET_DARK_PRESET: PalettePreset = {
  colorBack: "#160e0d",
  colors: ["#3e1614", "#6b1b18", "#573212", "#261311"],
  noise: 0.2,
};

const TET_LIGHT_PRESET: PalettePreset = {
  colorBack: "#faf7f2",
  colors: ["#f6e1c6", "#fde2dc", "#f3d4b4", "#fbf3e6"],
  noise: 0.12,
};

const SOFTNESS = 0.65;
const INTENSITY = 0.35;
const MAX_PIXEL_COUNT = 1280 * 720 * 2;

function readIsLightTheme(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "light";
}

function readIsTetTheme(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-ui-theme") === "tet-2027";
}

function readReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function canUseWebGL(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (!("WebGL2RenderingContext" in window) && !("WebGLRenderingContext" in window)) return false;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
    if (!gl) return false;
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}

class ShaderErrorBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function AskGrainBackdrop({ mode, active = false }: AskGrainBackdropProps) {
  const [ShaderComponent, setShaderComponent] = useState<ComponentType<GrainGradientProps> | null>(null);
  // Start with SSR-matching defaults and reconcile synchronously on client mount to prevent React 19 hydration mismatches.
  const [isLight, setIsLight] = useState<boolean>(false);
  const [isTet, setIsTet] = useState<boolean>(false);
  const [reducedMotion, setReducedMotion] = useState<boolean>(false);
  const [pageVisible, setPageVisible] = useState<boolean>(true);

  // Sync with html[data-theme] and html[data-ui-theme] mutations before paint.
  useIsoLayoutEffect(() => {
    setIsLight(readIsLightTheme());
    setIsTet(readIsTetTheme());
    setReducedMotion(readReducedMotion());
    if (typeof document !== "undefined") {
      setPageVisible(document.visibilityState !== "hidden");
    }
    if (typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => {
      setIsLight(readIsLightTheme());
      setIsTet(readIsTetTheme());
    });
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-ui-theme"],
    });
    return () => obs.disconnect();
  }, []);

  // Pause shader loop on reduced motion or background tabs.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onMotion = () => setReducedMotion(mq.matches);
    const onVisibility = () => setPageVisible(document.visibilityState !== "hidden");
    onMotion();
    onVisibility();
    mq.addEventListener?.("change", onMotion);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      mq.removeEventListener?.("change", onMotion);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Client-only dynamic load gated behind WebGL support check (SSR & jsdom safe).
  useEffect(() => {
    if (mode === "quiet" || !canUseWebGL()) return;
    let cancelled = false;
    import("@paper-design/shaders-react")
      .then((mod) => {
        if (!cancelled) setShaderComponent(() => mod.GrainGradient);
      })
      .catch(() => {
        // Keep static CSS radial fallback on chunk load error.
      });
    return () => {
      cancelled = true;
    };
  }, [mode]);

  if (mode === "quiet") return null;

  const preset = isTet
    ? isLight ? TET_LIGHT_PRESET : TET_DARK_PRESET
    : isLight ? LIGHT_PRESET : DARK_PRESET;
  const speed = reducedMotion || !pageVisible ? 0 : active ? 1.05 : 0.54;
  const fallback = <div className={styles.fallback} data-testid="ask-grain-fallback" />;

  return (
    <div
      className={[
        styles.root,
        styles.idle,
        active ? styles.active : "",
      ].filter(Boolean).join(" ")}
      data-testid="ask-grain-backdrop"
      data-mode={mode}
      data-shape="corners"
      data-active={active ? "true" : undefined}
      data-theme-variant={isLight ? "light" : "dark"}
      data-speed={String(speed)}
      aria-hidden="true"
    >
      {fallback}
      {ShaderComponent && (
        <ShaderErrorBoundary fallback={null}>
          <ShaderComponent
            className={styles.shader}
            width="100%"
            height="100%"
            colorBack={preset.colorBack}
            colors={preset.colors}
            shape="corners"
            softness={SOFTNESS}
            intensity={INTENSITY}
            noise={preset.noise}
            speed={speed}
            minPixelRatio={1}
            maxPixelCount={MAX_PIXEL_COUNT}
          />
        </ShaderErrorBoundary>
      )}
    </div>
  );
}
