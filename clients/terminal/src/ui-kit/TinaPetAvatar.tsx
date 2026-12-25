"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useShouldReduceMotion } from "@animate-ui/react/utils/motion";
import { useUiTheme } from "../app/theme";
import styles from "./tinaPetAvatar.module.css";

export type TinaPetState = "idle" | "thinking" | "streaming" | "done" | "error";

export interface DeriveTinaPetStateInput {
  streaming?: boolean;
  hasError?: boolean;
  hasText?: boolean;
  isCommitted?: boolean;
}

export function deriveTinaPetState({
  streaming = false,
  hasError = false,
  hasText = false,
  isCommitted = false,
}: DeriveTinaPetStateInput): TinaPetState {
  if (hasError) return "error";
  if (streaming) return hasText ? "streaming" : "thinking";
  if (isCommitted) return "done";
  return "idle";
}

export interface TinaPetAvatarProps {
  /** Live companion mood shown inside the Retro Warm-CRT screen. */
  state?: TinaPetState;
  /** Rendered SVG size in px (default 28px; crisp at 22–36px). */
  size?: number;
  /** Enable subtle motion (blink / thinking glance / equalizer). Keep true only on latest/active messages. */
  animated?: boolean;
  /** Allow clicking Teeny for a playful happy jump + pixel heart burst (default true). */
  interactive?: boolean;
  className?: string;
}

/**
 * TINA's 24×24 Retro Warm-CRT pixel pet ("Teeny") — warm ivory CRT casing matching
 * TINA's Editorial landing palette, recessed phosphor screen, glowing mint face,
 * coral blush/antenna accents, and click-to-pet delight.
 */
export function TinaPetAvatar({
  state = "idle",
  size = 28,
  animated = true,
  interactive = true,
  className,
}: TinaPetAvatarProps) {
  const reduced = useShouldReduceMotion();
  const [uiTheme] = useUiTheme();
  const isTetLion = uiTheme === "tet-2027";
  const rootRef = useRef<HTMLSpanElement>(null);
  const pokeTimerRef = useRef<number>(0);
  const [paused, setPaused] = useState(false);
  const [pokeSeq, setPokeSeq] = useState(0);
  const [poked, setPoked] = useState(false);

  const wantsAnimation =
    animated && !reduced && (state === "idle" || state === "thinking" || state === "streaming");

  // Pause loops automatically when scrolled out of view or tab is hidden (Animate UI rule A4).
  useEffect(() => {
    if (!wantsAnimation) {
      setPaused(false);
      return;
    }
    const el = rootRef.current;
    if (!el) return;

    let inView = true;
    const sync = () => {
      setPaused(!inView || document.visibilityState === "hidden");
    };

    const onVisibility = () => sync();
    document.addEventListener("visibilitychange", onVisibility);

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver === "function") {
      io = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        inView = entry.isIntersecting;
        sync();
      });
      io.observe(el);
    }

    sync();
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      io?.disconnect();
    };
  }, [wantsAnimation]);

  useEffect(() => {
    return () => {
      if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
    };
  }, []);

  const handlePoke = useCallback(() => {
    if (!interactive) return;
    if (pokeTimerRef.current) window.clearTimeout(pokeTimerRef.current);
    setPoked(true);
    setPokeSeq((n) => n + 1);
    pokeTimerRef.current = window.setTimeout(() => {
      setPoked(false);
      pokeTimerRef.current = 0;
    }, 700);
  }, [interactive]);

  const effectiveState: TinaPetState = poked ? "done" : state;
  const isAnimated = animated && (state === "idle" || state === "thinking" || state === "streaming");
  const rootClassName = [styles.root, interactive ? styles.interactive : "", className ?? ""]
    .filter(Boolean)
    .join(" ");

  return (
    <span
      ref={rootRef}
      className={rootClassName}
      data-testid="tina-pet-avatar"
      data-mascot={isTetLion ? "tet-lion" : "teeny"}
      data-state={effectiveState}
      data-animated={isAnimated ? "true" : "false"}
      data-paused={paused ? "true" : "false"}
      data-poked={poked ? "true" : undefined}
      onClick={interactive ? handlePoke : undefined}
      aria-hidden="true"
    >
      {poked && (
        isTetLion ? (
          <svg
            key={pokeSeq}
            viewBox="0 0 9 9"
            fill="none"
            shapeRendering="crispEdges"
            className={styles.pokeBurst}
            aria-hidden="true"
          >
            {/* 9×9 pixel golden apricot blossom (Hoa Mai) burst on click-to-pet */}
            <rect x="4" y="0" width="1" height="3" fill="#F59E0B" />
            <rect x="4" y="6" width="1" height="3" fill="#F59E0B" />
            <rect x="0" y="4" width="3" height="1" fill="#F59E0B" />
            <rect x="6" y="4" width="3" height="1" fill="#F59E0B" />
            <rect x="2" y="2" width="2" height="2" fill="#FDE047" />
            <rect x="5" y="2" width="2" height="2" fill="#FDE047" />
            <rect x="2" y="5" width="2" height="2" fill="#FDE047" />
            <rect x="5" y="5" width="2" height="2" fill="#FDE047" />
            <rect x="4" y="4" width="1" height="1" fill="#B91C1C" />
          </svg>
        ) : (
          <svg
            key={pokeSeq}
            viewBox="0 0 7 6"
            fill="none"
            shapeRendering="crispEdges"
            className={styles.pokeBurst}
            aria-hidden="true"
          >
            {/* Crisp 7×6 pixel heart */}
            <rect x="1" y="0" width="2" height="1" className={styles.heart} />
            <rect x="4" y="0" width="2" height="1" className={styles.heart} />
            <rect x="0" y="1" width="7" height="2" className={styles.heart} />
            <rect x="1" y="3" width="5" height="1" className={styles.heart} />
            <rect x="2" y="4" width="3" height="1" className={styles.heart} />
            <rect x="3" y="5" width="1" height="1" className={styles.heart} />
          </svg>
        )
      )}

      {isTetLion ? (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          shapeRendering="crispEdges"
          className={styles.svg}
          aria-hidden="true"
        >
          {/* Ground contact shadow */}
          <rect x="6" y="22" width="12" height="1" className={styles.shadow} />

          <g className={styles.body}>
            {/* Golden Unicorn/Lion Horn (Sừng Lân vàng đồng) */}
            <rect x="11" y="0" width="2" height="1" fill="#B45309" />
            <rect x="10" y="1" width="4" height="2" fill="#F59E0B" />
            <rect x="11" y="1" width="1" height="1" fill="#FEF3C7" />
            <rect x="9" y="3" width="6" height="1" fill="#D97706" />

            {/* Fluffy Ivory & Gold Lion Ears + Mane (Tai & Bờm Lân trắng kem) */}
            <rect x="3" y="4" width="3" height="3" fill="#FFFDF9" />
            <rect x="3" y="4" width="1" height="2" fill="#D97706" />
            <rect x="4" y="5" width="1" height="1" fill="#F59E0B" />
            <rect x="18" y="4" width="3" height="3" fill="#FFFDF9" />
            <rect x="20" y="4" width="1" height="2" fill="#D97706" />
            <rect x="19" y="5" width="1" height="1" fill="#F59E0B" />

            {/* Side mane tufts */}
            <rect x="1" y="8" width="2" height="6" fill="#FFFDF9" />
            <rect x="1" y="9" width="1" height="4" fill="#FDE68A" />
            <rect x="2" y="7" width="1" height="8" fill="#D97706" />
            <rect x="21" y="8" width="2" height="6" fill="#FFFDF9" />
            <rect x="22" y="9" width="1" height="4" fill="#FDE68A" />
            <rect x="21" y="7" width="1" height="8" fill="#D97706" />

            {/* Dark lacquer outline around Lion head */}
            <rect x="6" y="3" width="12" height="1" fill="#631010" />
            <rect x="4" y="4" width="2" height="1" fill="#631010" />
            <rect x="18" y="4" width="2" height="1" fill="#631010" />
            <rect x="3" y="7" width="1" height="9" fill="#631010" />
            <rect x="20" y="7" width="1" height="9" fill="#631010" />
            <rect x="5" y="16" width="14" height="1" fill="#631010" />

            {/* Crimson Lacquer Lion Head (Đầu Lân Đỏ Son #B91C1C) */}
            <rect x="5" y="4" width="14" height="12" fill="#B91C1C" />
            <rect x="4" y="6" width="16" height="10" fill="#B91C1C" />
            <rect x="6" y="4" width="12" height="2" fill="#DC2626" />
            {/* Forehead golden mirror emblem (Gương trán Lân) */}
            <rect x="10" y="5" width="4" height="2" fill="#F59E0B" />
            <rect x="11" y="5" width="2" height="1" fill="#FEF3C7" />

            {/* Gold embroidered eyebrows (Lông mày Lân nhũ vàng) */}
            <rect x="6" y="7" width="4" height="1" fill="#FDE047" />
            <rect x="14" y="7" width="4" height="1" fill="#FDE047" />
            <rect x="5" y="8" width="1" height="1" fill="#D97706" />
            <rect x="18" y="8" width="1" height="1" fill="#D97706" />

            {/* Warm dark face recess behind expressive eyes */}
            <rect x="6" y="8" width="12" height="5" fill="#2A0E0E" />
            <rect x="5" y="9" width="1" height="3" fill="#991B1B" />
            <rect x="18" y="9" width="1" height="3" fill="#991B1B" />

            {/* Golden pom-pom nose + rosy cheeks */}
            <rect x="10" y="12" width="4" height="2" fill="#F59E0B" />
            <rect x="11" y="12" width="2" height="1" fill="#FEF3C7" />
            <rect x="5" y="13" width="2" height="1" fill="#FB7185" />
            <rect x="17" y="13" width="2" height="1" fill="#FB7185" />

            {/* Fluffy ivory Lion beard / collar + golden festive bell */}
            <rect x="5" y="15" width="14" height="2" fill="#FFFDF9" />
            <rect x="6" y="17" width="12" height="2" fill="#FDE68A" />
            <rect x="7" y="16" width="10" height="2" fill="#FFFDF9" />
            <rect x="11" y="17" width="2" height="2" fill="#D97706" />
            <rect x="11" y="17" width="1" height="1" fill="#FEF3C7" />

            {/* Dancing crimson-gold paws */}
            <rect x="6" y="19" width="4" height="2" fill="#991B1B" />
            <rect x="7" y="19" width="2" height="1" fill="#F59E0B" />
            <rect x="6" y="21" width="4" height="1" fill="#631010" />
            <rect x="14" y="19" width="4" height="2" fill="#991B1B" />
            <rect x="15" y="19" width="2" height="1" fill="#F59E0B" />
            <rect x="14" y="21" width="4" height="1" fill="#631010" />

            {/* Live expressions inside Con Lân's eyes */}
            {effectiveState === "streaming" ? (
              <g>
                <rect x="7" y="9" width="1" height="3" fill="#FDE047" className={`${styles.eqBar} ${styles.eqBar1}`} />
                <rect x="9" y="8" width="1" height="4" fill="#F59E0B" className={`${styles.eqBar} ${styles.eqBar2}`} />
                <rect x="11" y="8" width="2" height="4" fill="#FEF3C7" className={`${styles.eqBar} ${styles.eqBar3}`} />
                <rect x="14" y="8" width="1" height="4" fill="#F59E0B" className={`${styles.eqBar} ${styles.eqBar4}`} />
                <rect x="16" y="9" width="1" height="3" fill="#FDE047" className={`${styles.eqBar} ${styles.eqBar5}`} />
              </g>
            ) : effectiveState === "error" ? (
              <g>
                <rect x="7" y="9" width="1" height="1" fill="#FCA5A5" />
                <rect x="9" y="9" width="1" height="1" fill="#FCA5A5" />
                <rect x="8" y="10" width="1" height="1" fill="#FCA5A5" />
                <rect x="7" y="11" width="1" height="1" fill="#FCA5A5" />
                <rect x="9" y="11" width="1" height="1" fill="#FCA5A5" />
                <rect x="14" y="9" width="1" height="1" fill="#FCA5A5" />
                <rect x="16" y="9" width="1" height="1" fill="#FCA5A5" />
                <rect x="15" y="10" width="1" height="1" fill="#FCA5A5" />
                <rect x="14" y="11" width="1" height="1" fill="#FCA5A5" />
                <rect x="16" y="11" width="1" height="1" fill="#FCA5A5" />
              </g>
            ) : effectiveState === "done" ? (
              <g>
                {/* Happy Lion ^ ^ crescent eyes */}
                <rect x="7" y="10" width="1" height="1" fill="#FEF3C7" />
                <rect x="8" y="9" width="1" height="1" fill="#FEF3C7" />
                <rect x="9" y="10" width="1" height="1" fill="#FEF3C7" />
                <rect x="14" y="10" width="1" height="1" fill="#FEF3C7" />
                <rect x="15" y="9" width="1" height="1" fill="#FEF3C7" />
                <rect x="16" y="10" width="1" height="1" fill="#FEF3C7" />
              </g>
            ) : (
              <g className={styles.eyes}>
                {/* Big sparkling Lion Dance eyes */}
                <rect x="7" y="9" width="3" height="3" fill="#FFFDF9" />
                <rect x="8" y="9" width="2" height="2" fill="#1F1412" />
                <rect x="8" y="9" width="1" height="1" fill="#FEF3C7" />
                <rect x="14" y="9" width="3" height="3" fill="#FFFDF9" />
                <rect x="14" y="9" width="2" height="2" fill="#1F1412" />
                <rect x="14" y="9" width="1" height="1" fill="#FEF3C7" />
              </g>
            )}
          </g>
        </svg>
      ) : (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        shapeRendering="crispEdges"
        className={styles.svg}
        aria-hidden="true"
      >
        {/* Ground contact shadow */}
        <rect x="6" y="22" width="12" height="1" className={styles.shadow} />

        <g className={styles.body}>
          {/* Antenna orb + specular pixel + stem */}
          <rect x="11" y="0" width="2" height="1" className={styles.outline} />
          <rect x="10" y="1" width="1" height="2" className={styles.outline} />
          <rect x="13" y="1" width="1" height="2" className={styles.outline} />
          <rect x="11" y="1" width="2" height="2" className={styles.antenna} />
          <rect x="11" y="1" width="1" height="1" className={styles.antennaHi} />
          <rect x="11" y="3" width="2" height="1" className={styles.outline} />

          {/* Stubby Clawd-like side arms */}
          <rect x="1" y="10" width="1" height="3" className={styles.outline} />
          <rect x="2" y="9" width="1" height="1" className={styles.outline} />
          <rect x="2" y="13" width="1" height="1" className={styles.outline} />
          <rect x="2" y="10" width="1" height="2" className={styles.shell} />
          <rect x="2" y="12" width="1" height="1" className={styles.shellSh} />

          <rect x="22" y="10" width="1" height="3" className={styles.outline} />
          <rect x="21" y="9" width="1" height="1" className={styles.outline} />
          <rect x="21" y="13" width="1" height="1" className={styles.outline} />
          <rect x="21" y="10" width="1" height="2" className={styles.shell} />
          <rect x="21" y="12" width="1" height="1" className={styles.shellSh} />

          {/* CRT head pixel outline (rounded corners) */}
          <rect x="5" y="4" width="14" height="1" className={styles.outline} />
          <rect x="4" y="5" width="1" height="1" className={styles.outline} />
          <rect x="19" y="5" width="1" height="1" className={styles.outline} />
          <rect x="3" y="6" width="1" height="10" className={styles.outline} />
          <rect x="20" y="6" width="1" height="10" className={styles.outline} />
          <rect x="4" y="16" width="1" height="1" className={styles.outline} />
          <rect x="19" y="16" width="1" height="1" className={styles.outline} />
          <rect x="5" y="17" width="14" height="1" className={styles.outline} />

          {/* Warm ivory CRT shell + 3D top-left bevel highlight & bottom-right shade */}
          <rect x="5" y="5" width="14" height="12" className={styles.shell} />
          <rect x="4" y="6" width="16" height="10" className={styles.shell} />
          <rect x="5" y="5" width="14" height="1" className={styles.shellHi} />
          <rect x="4" y="6" width="1" height="9" className={styles.shellHi} />
          <rect x="5" y="16" width="14" height="1" className={styles.shellSh} />
          <rect x="19" y="6" width="1" height="10" className={styles.shellSh} />
          {/* Tiny CRT status power LED on lower-right bezel */}
          <rect x="17" y="16" width="1" height="1" className={styles.led} />

          {/* Recessed dark phosphor CRT screen + subtle glass glint */}
          <rect x="5" y="6" width="14" height="10" className={styles.screenRim} />
          <rect x="6" y="7" width="12" height="8" className={styles.screen} />
          <rect x="6" y="7" width="2" height="1" className={styles.screenGlint} />
          <rect x="6" y="8" width="1" height="1" className={styles.screenGlint} />

          {/* Compact torso + 2 chunky pixel feet */}
          <rect x="6" y="18" width="1" height="1" className={styles.outline} />
          <rect x="17" y="18" width="1" height="1" className={styles.outline} />
          <rect x="7" y="18" width="10" height="1" className={styles.shell} />
          <rect x="7" y="19" width="10" height="1" className={styles.outline} />
          <rect x="8" y="19" width="8" height="1" className={styles.shellSh} />

          {/* Left foot */}
          <rect x="6" y="19" width="1" height="2" className={styles.outline} />
          <rect x="10" y="19" width="1" height="2" className={styles.outline} />
          <rect x="7" y="19" width="3" height="2" className={styles.foot} />
          <rect x="7" y="19" width="1" height="1" className={styles.footHi} />
          <rect x="7" y="21" width="3" height="1" className={styles.outline} />

          {/* Right foot */}
          <rect x="13" y="19" width="1" height="2" className={styles.outline} />
          <rect x="17" y="19" width="1" height="2" className={styles.outline} />
          <rect x="14" y="19" width="3" height="2" className={styles.foot} />
          <rect x="14" y="19" width="1" height="1" className={styles.footHi} />
          <rect x="14" y="21" width="3" height="1" className={styles.outline} />

          {/* Screen face expressions by live state */}
          {effectiveState === "streaming" ? (
            <g>
              <rect x="7" y="9" width="1" height="5" className={`${styles.face} ${styles.eqBar} ${styles.eqBar1}`} />
              <rect x="9" y="8" width="1" height="6" className={`${styles.face} ${styles.eqBar} ${styles.eqBar2}`} />
              <rect x="11" y="8" width="2" height="6" className={`${styles.face} ${styles.eqBar} ${styles.eqBar3}`} />
              <rect x="14" y="8" width="1" height="6" className={`${styles.face} ${styles.eqBar} ${styles.eqBar4}`} />
              <rect x="16" y="9" width="1" height="5" className={`${styles.face} ${styles.eqBar} ${styles.eqBar5}`} />
            </g>
          ) : effectiveState === "error" ? (
            <g>
              {/* Left × */}
              <rect x="8" y="9" width="1" height="1" className={styles.face} />
              <rect x="10" y="9" width="1" height="1" className={styles.face} />
              <rect x="9" y="10" width="1" height="1" className={styles.face} />
              <rect x="8" y="11" width="1" height="1" className={styles.face} />
              <rect x="10" y="11" width="1" height="1" className={styles.face} />
              {/* Right × */}
              <rect x="13" y="9" width="1" height="1" className={styles.face} />
              <rect x="15" y="9" width="1" height="1" className={styles.face} />
              <rect x="14" y="10" width="1" height="1" className={styles.face} />
              <rect x="13" y="11" width="1" height="1" className={styles.face} />
              <rect x="15" y="11" width="1" height="1" className={styles.face} />
              {/* Worried flat mouth + tiny pixel sweat drop */}
              <rect x="10" y="13" width="4" height="1" className={styles.face} />
              <rect x="16" y="8" width="1" height="2" className={styles.sweat} />
            </g>
          ) : effectiveState === "done" ? (
            <g>
              {/* Happy ^ ^ eyes */}
              <rect x="7" y="11" width="1" height="1" className={styles.face} />
              <rect x="8" y="10" width="2" height="1" className={styles.face} />
              <rect x="10" y="11" width="1" height="1" className={styles.face} />
              <rect x="13" y="11" width="1" height="1" className={styles.face} />
              <rect x="14" y="10" width="2" height="1" className={styles.face} />
              <rect x="16" y="11" width="1" height="1" className={styles.face} />
              {/* Warm blush + happy smile */}
              <rect x="6" y="12" width="2" height="1" className={styles.blush} />
              <rect x="16" y="12" width="2" height="1" className={styles.blush} />
              <rect x="10" y="12" width="1" height="1" className={styles.faceDim} />
              <rect x="11" y="13" width="2" height="1" className={styles.faceDim} />
              <rect x="13" y="12" width="1" height="1" className={styles.faceDim} />
            </g>
          ) : (
            <>
              {/* Idle / Thinking: tall glossy pixel eyes with white catchlights + warm coral blush */}
              <g className={styles.eyes}>
                <rect x="8" y="9" width="2" height="3" className={styles.face} />
                <rect x="8" y="9" width="1" height="1" className={styles.faceHi} />
                <rect x="14" y="9" width="2" height="3" className={styles.face} />
                <rect x="14" y="9" width="1" height="1" className={styles.faceHi} />
              </g>
              <rect x="6" y="12" width="2" height="1" className={styles.blush} />
              <rect x="16" y="12" width="2" height="1" className={styles.blush} />
              <rect x="11" y="12" width="2" height="1" className={styles.faceDim} />
            </>
          )}
        </g>
      </svg>
      )}
    </span>
  );
}

export default TinaPetAvatar;
