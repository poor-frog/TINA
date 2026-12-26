"use client";
/** SidebarThemeSwitcher — Scalable Left-Sidebar UI theme selector ("Default", "Tết", and future themes).
 *  Sits cleanly above the Account footer in the left rail, expands an accessible popover menu
 *  via portal (never clipped by sidebar overflow), and works in both expanded & collapsed rail modes. */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronUp, Palette, Sparkles } from "lucide-react";
import { UI_THEMES, useTetEffects, useUiTheme, type UiThemeId } from "../app/theme";
import { TetLanternIcon, TetSealIcon } from "./tet/TetIcons";

export function SidebarThemeSwitcher({
  collapsed = false,
  onOpenThemeSettings,
  onAfterSelect,
}: {
  collapsed?: boolean;
  onOpenThemeSettings?: () => void;
  onAfterSelect?: () => void;
}) {
  const [uiTheme, setUiTheme] = useUiTheme();
  const [effectsEnabled, setEffectsEnabled] = useTetEffects();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ bottom: number; left: number; width: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const current = UI_THEMES.find((item) => item.id === uiTheme) ?? UI_THEMES[0]!;
  const isTet = uiTheme === "tet-2027";

  const computePos = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.max(244, Math.min(268, rect.width + 24));
    const rawLeft = collapsed ? rect.right + 10 : Math.max(10, rect.left);
    const maxLeft = Math.max(10, window.innerWidth - width - 10);
    const left = Math.max(10, Math.min(rawLeft, maxLeft));
    const bottom = Math.max(12, window.innerHeight - (collapsed ? rect.bottom : rect.top - 8));
    setPos({ bottom, left, width });
  }, [collapsed]);

  const toggleOpen = () => {
    if (!open) computePos();
    setOpen((cur) => !cur);
  };

  useEffect(() => {
    if (!open) return;
    computePos();
    const focusTimer = window.requestAnimationFrame(() => {
      const menu = menuRef.current;
      if (!menu) return;
      const active = menu.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]');
      const first = menu.querySelector<HTMLElement>('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]');
      (active ?? first)?.focus();
    });
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (menuRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (e.key === "Tab") {
        setOpen(false);
        return;
      }
      const menu = menuRef.current;
      if (!menu) return;
      const items = Array.from(
        menu.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]'),
      ).filter((el) => !el.hasAttribute("disabled"));
      if (items.length === 0) return;
      const currentIdx = items.indexOf(document.activeElement as HTMLElement);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        items[(currentIdx + 1 + items.length) % items.length]?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        items[(currentIdx - 1 + items.length) % items.length]?.focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        items[0]?.focus();
      } else if (e.key === "End") {
        e.preventDefault();
        items[items.length - 1]?.focus();
      }
    };
    const onReposition = () => computePos();
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, computePos]);

  const pickTheme = (id: UiThemeId) => {
    setUiTheme(id);
    setOpen(false);
    triggerRef.current?.focus();
    onAfterSelect?.();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`u417-it tina-sidebar-theme-btn${isTet ? " is-tet" : ""}${open ? " is-open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Themes (${current.name})`}
        title={collapsed ? `Themes · ${current.name}` : `Theme: ${current.name} — bấm để đổi giao diện`}
        onClick={toggleOpen}
      >
        <span className="tina-sidebar-theme-icon" aria-hidden="true">
          {isTet ? <TetLanternIcon size={16} /> : <Palette size={15.5} strokeWidth={1.75} />}
        </span>
        <span className="u417-lb tina-sidebar-theme-copy" aria-hidden={collapsed || undefined}>
          <span className="tina-sidebar-theme-label">Themes</span>
          <span className="tina-sidebar-theme-pill">{current.shortName}</span>
        </span>
        <ChevronUp
          size={13.5}
          strokeWidth={1.9}
          className={`u417-lb tina-sidebar-theme-chevron${open ? " is-open" : ""}`}
          aria-hidden="true"
        />
      </button>

      {open &&
        pos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            className="tina-theme-popover"
            role="menu"
            aria-label="Chọn giao diện (UI Themes)"
            style={{
              bottom: `${pos.bottom}px`,
              left: `${pos.left}px`,
              width: `${pos.width}px`,
            }}
          >
            <div className="tina-theme-popover-head">
              <span className="tina-theme-popover-title">Themes</span>
              <span className="tina-theme-popover-count">{UI_THEMES.length} styles</span>
            </div>

            <div className="tina-theme-popover-list">
              {UI_THEMES.map((item) => {
                const active = item.id === uiTheme;
                const itemTet = item.id === "tet-2027";
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={`tina-theme-popover-item${itemTet ? " is-tet" : ""}${active ? " is-active" : ""}`}
                    onClick={() => pickTheme(item.id)}
                  >
                    <span className="tina-theme-popover-emblem" aria-hidden="true">
                      {itemTet ? <TetSealIcon size={18} /> : <Palette size={15} strokeWidth={1.8} />}
                    </span>
                    <span className="tina-theme-popover-meta">
                      <span className="tina-theme-popover-name">
                        {item.name}
                        <span className="tina-theme-popover-badge">{item.badge}</span>
                      </span>
                      <span className="tina-theme-popover-sub">{item.subtitle}</span>
                    </span>
                    <span className="tina-theme-popover-right">
                      <span className="tina-theme-popover-dots" aria-hidden="true">
                        {item.swatches.slice(0, 3).map((hex) => (
                          <i key={hex} style={{ backgroundColor: hex }} />
                        ))}
                      </span>
                      {active && <Check size={14} strokeWidth={2.3} className="tina-theme-popover-check" aria-hidden="true" />}
                    </span>
                  </button>
                );
              })}
            </div>

            {isTet && (
              <div className="tina-theme-popover-effects" role="presentation">
                <span className="tina-theme-popover-effects-label">
                  <Sparkles size={13} aria-hidden="true" />
                  <span>Hoa rơi &amp; lồng đèn</span>
                </span>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={effectsEnabled}
                  aria-label="Bật tắt hiệu ứng hoa rơi và lồng đèn Tết"
                  className="tina-themes-switch tina-themes-switch--sm"
                  onClick={() => setEffectsEnabled(!effectsEnabled)}
                />
              </div>
            )}

            {onOpenThemeSettings && (
              <button
                type="button"
                role="menuitem"
                className="tina-theme-popover-footer"
                onClick={() => {
                  setOpen(false);
                  onOpenThemeSettings();
                  onAfterSelect?.();
                }}
              >
                <span>Tùy chỉnh trong Settings → Themes</span>
              </button>
            )}
          </div>,
          document.querySelector(".tina-web") ?? document.body,
        )}
    </>
  );
}
