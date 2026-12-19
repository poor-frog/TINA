"use client";
/** PinTaskCard — Shared interactive Task Card adapted from Pin UI's Task Card design:
 *  - Pixel-snapped SVG connector tree (measures real checkbox centers so multi-line rows stay aligned)
 *  - Animated circular ring + SVG tick stroke
 *  - Progress pill (X of Y + bar + % + green complete icon)
 *  - Interactive colored Priority & Status pill selectors (ArrowUp/Down/Home/End/Escape + click-outside)
 *  - Optional ⋯ bulk action menu and People avatar chips (reusing offline-safe WebAvatar) */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { WebAvatar } from "./Avatar";
import styles from "./PinTaskCard.module.css";

export type PinTaskTone = "red" | "orange" | "blue" | "gray" | "amber" | "violet" | "green";

export interface PinTaskOption {
  value: string;
  label: string;
  tone: PinTaskTone;
}

export interface PinTaskItem {
  id: string;
  label: string;
  done: boolean;
  disabled?: boolean;
  busy?: boolean;
  selected?: boolean;
  checkAriaLabel?: string;
  meta?: ReactNode;
  editingRender?: ReactNode;
  onToggle?: () => void;
  onSelect?: (button: HTMLButtonElement) => void;
}

export interface PinTaskPerson {
  name: string;
  image?: string | null;
}

export interface PinTaskMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface PinTaskPropertyRow {
  key: string;
  label: string;
  icon?: ReactNode;
  value: ReactNode;
}

export interface PinTaskCardProps {
  title: string;
  headingLevel?: 2 | 3;
  icon?: ReactNode;
  headerBadge?: ReactNode;
  headerActions?: ReactNode;
  variant?: "default" | "compact";
  embedded?: boolean;
  testId?: string;
  ariaLabel?: string;
  items: PinTaskItem[];
  itemsAriaLabel?: string;
  checkRole?: "checkbox" | "button";
  toggleOnLabelClick?: boolean;
  /** Override progress pill counts (e.g. show overall progress while list is filtered). */
  progressDoneCount?: number;
  progressTotalCount?: number;
  progressLabel?: string;
  showProgress?: boolean;
  emptySlot?: ReactNode;
  addSlot?: ReactNode;
  priority?: {
    value: string;
    options: readonly PinTaskOption[];
    readOnly?: boolean;
    disabled?: boolean;
    onChange?: (nextValue: string) => void;
  };
  status?: {
    value: string;
    options: readonly PinTaskOption[];
    readOnly?: boolean;
    disabled?: boolean;
    onChange?: (nextValue: string) => void;
  };
  extraProperties?: PinTaskPropertyRow[];
  people?: PinTaskPerson[];
  maxPeople?: number;
  menuItems?: PinTaskMenuItem[];
  children?: ReactNode;
}

/* Shared geometry so each SVG branch lands seamlessly under the circular checkbox ring */
const CHECK = { size: 18, view: 20, r: 8.8, stroke: 1.45 };
const FALLBACK_ROW_H = 36;
const TREE_TOP = 10;
const TREE_RADIUS = 8;

function PinCheckSvg({ done }: { done: boolean }) {
  return (
    <svg
      viewBox={`0 0 ${CHECK.view} ${CHECK.view}`}
      width={CHECK.size}
      height={CHECK.size}
      className={styles.checkSvg}
      aria-hidden="true"
    >
      <circle className={styles.ring} cx="10" cy="10" r={CHECK.r} fill="none" strokeWidth={CHECK.stroke} />
      <circle className={`${styles.fill} ${done ? styles.fillDone : ""}`} cx="10" cy="10" r="9.4" />
      <path
        className={`${styles.tick} ${done ? styles.tickDone : ""}`}
        d="M6.3 10.2l2.45 2.45 5-5.1"
        fill="none"
        strokeWidth="1.95"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function DefaultCardIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 2.6l8.15 4.7v9.4L12 21.4l-8.15-4.7V7.3z" />
      <circle cx="12" cy="12" r="3.4" />
    </svg>
  );
}

function PriorityFlagIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path className={styles.iconFill} d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z" />
      <path d="M4 22v-7" />
    </svg>
  );
}

function StatusHourglassIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 22h14M5 2h14" />
      <path className={styles.iconFill} d="M17 22v-4.17a2 2 0 0 0-.59-1.42L12 12l-4.41 4.41A2 2 0 0 0 7 17.83V22" />
      <path className={styles.iconFill} d="M7 2v4.17a2 2 0 0 0 .59 1.42L12 12l4.41-4.41A2 2 0 0 0 17 6.17V2" />
    </svg>
  );
}

function PinPillSelect({
  label,
  value,
  options,
  open,
  readOnly,
  disabled,
  onOpen,
  onClose,
  onPick,
}: {
  label: string;
  value: string;
  options: readonly PinTaskOption[];
  open: boolean;
  readOnly?: boolean;
  disabled?: boolean;
  onOpen: () => void;
  onClose: (restoreFocus?: boolean) => void;
  onPick?: (nextValue: string) => void;
}) {
  const current = options.find((o) => o.value === value) ?? options[0] ?? { value, label: value || "None", tone: "gray" as PinTaskTone };
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const menuItems = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    (menuItems.find((el) => el.getAttribute("aria-checked") === "true") ?? menuItems[0])?.focus({ preventScroll: true });
  }, [open]);

  if (readOnly || !onPick) {
    return (
      <span className={`${styles.pill} ${styles.pillStatic}`} data-tone={current.tone} aria-label={`${label}: ${current.label}`}>
        <span className={styles.pillLabel}>
          <span key={current.value} className={styles.pillLabelInner}>
            {current.label}
          </span>
        </span>
      </span>
    );
  }

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(idx + 1 + items.length) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
      triggerRef.current?.focus({ preventScroll: true });
    }
  };

  return (
    <div className={styles.dd} data-pin-dd="true">
      <button
        ref={triggerRef}
        type="button"
        className={styles.pill}
        data-tone={current.tone}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${label}: ${current.label}`}
        disabled={disabled}
        onClick={() => (open ? onClose() : onOpen())}
      >
        <span className={styles.pillLabel}>
          <span key={current.value} className={styles.pillLabelInner}>
            {current.label}
          </span>
        </span>
        <svg
          viewBox="0 0 24 24"
          className={`${styles.chev} ${open ? styles.chevOpen : ""}`}
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {open && (
        <div
          ref={menuRef}
          className={styles.menu}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKeyDown}
        >
          {options.map((opt) => {
            const active = opt.value === current.value;
            return (
              <button
                key={opt.value || "__none__"}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className={styles.menuItem}
                data-tone={opt.tone}
                onClick={() => {
                  if (opt.value !== value) onPick(opt.value);
                  onClose(true);
                  triggerRef.current?.focus({ preventScroll: true });
                }}
              >
                <span className={styles.dot} aria-hidden="true" />
                <span className={styles.itemName}>{opt.label}</span>
                <svg
                  viewBox="0 0 24 24"
                  className={styles.tickmark}
                  data-on={active ? "true" : undefined}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m5 12.5 4.5 4.5L19 7.5" />
                </svg>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function PinTaskCard({
  title,
  headingLevel = 3,
  icon,
  headerBadge,
  headerActions,
  variant = "default",
  embedded = false,
  testId,
  ariaLabel,
  items,
  itemsAriaLabel = "Subtasks",
  checkRole = "checkbox",
  toggleOnLabelClick = true,
  progressDoneCount,
  progressTotalCount,
  progressLabel = "Subtask progress",
  showProgress = true,
  emptySlot,
  addSlot,
  priority,
  status,
  extraProperties,
  people,
  maxPeople = 5,
  menuItems,
  children,
}: PinTaskCardProps) {
  const [openKey, setOpenKey] = useState<"more" | "priority" | "status" | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const treeRef = useRef<SVGSVGElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const [tree, setTree] = useState<{ trunk: string; branches: string[]; w: number; reach: number; height: number } | null>(null);

  const totalCount = progressTotalCount ?? items.length;
  const doneCount = progressDoneCount ?? items.filter((item) => item.done).length;
  const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
  const allDone = totalCount > 0 && doneCount >= totalCount;

  const isCompact = variant === "compact";
  const rowCount = items.length;

  const layoutTree = useCallback(() => {
    const svg = treeRef.current;
    const list = listRef.current;
    if (!svg || !list || rowCount === 0) {
      setTree(null);
      return;
    }
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const k = Math.max(1, Math.round(dpr));
    const w = k / dpr;
    const svgRect = svg.getBoundingClientRect();
    const crisp = (pos: number, origin: number) =>
      (Math.round((origin + pos) * dpr - k / 2) + k / 2) / dpr - origin;
    const x = crisp(0.5, svgRect.left);

    const checkEls = Array.from(list.querySelectorAll<HTMLElement>('[data-pin-check="true"]'));
    const hasMeasured =
      checkEls.length === rowCount &&
      checkEls.every((el) => el.getBoundingClientRect().height > 0);

    let reach = isCompact ? 23 : 25;
    let ys: number[];
    if (hasMeasured) {
      const firstRect = checkEls[0].getBoundingClientRect();
      // Land 0.5px under the circular ring's left stroke for a seamless join
      reach = Math.max(14, firstRect.left - svgRect.left + 2.5);
      ys = checkEls.map((el) => {
        const r = el.getBoundingClientRect();
        return crisp(r.top + r.height / 2 - svgRect.top, svgRect.top);
      });
    } else {
      const fallbackH = isCompact ? 34 : FALLBACK_ROW_H;
      const top = isCompact ? 8 : TREE_TOP;
      ys = Array.from({ length: rowCount }, (_, i) => crisp(top + fallbackH * i + fallbackH / 2, svgRect.top));
    }

    const yl = ys[ys.length - 1] ?? 0;
    const radius = Math.min(TREE_RADIUS, Math.max(0, yl));
    const next = {
      trunk: `M${x} 0V${yl - radius}A${radius} ${radius} 0 0 0 ${x + radius} ${yl}H${reach}`,
      branches: ys.slice(0, -1).map((y) => `M${x} ${y}H${reach}`),
      w,
      reach: Math.ceil(reach + 1),
      height: Math.max(Math.ceil(yl + 16), TREE_TOP + FALLBACK_ROW_H * rowCount),
    };
    setTree((prev) =>
      prev &&
      prev.w === next.w &&
      prev.reach === next.reach &&
      prev.height === next.height &&
      prev.trunk === next.trunk &&
      prev.branches.join() === next.branches.join()
        ? prev
        : next,
    );
  }, [isCompact, rowCount]);

  useLayoutEffect(() => {
    layoutTree();
    if (typeof window === "undefined" || rowCount === 0) return;
    let frame = 0;
    const schedule = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(layoutTree);
    };
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function" && listRef.current) {
      ro = new ResizeObserver(schedule);
      ro.observe(listRef.current);
    }
    window.addEventListener("resize", schedule);
    return () => {
      ro?.disconnect();
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
    };
  }, [layoutTree, rowCount, items]);

  /* Close open dropdown menu on outside click or Escape */
  useEffect(() => {
    if (!openKey) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (!rootRef.current?.contains(target) || !target.closest('[data-pin-dd="true"]')) {
        setOpenKey(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      const prev = openKey;
      setOpenKey(null);
      if (prev === "more") moreRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openKey]);

  useEffect(() => {
    if (openKey === "more") {
      moreMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    }
  }, [openKey]);

  const onMoreMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const btns = Array.from(moreMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
    if (btns.length === 0) return;
    const idx = btns.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      btns[(idx + 1 + btns.length) % btns.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      btns[(idx - 1 + btns.length) % btns.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      btns[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      btns[btns.length - 1]?.focus();
    }
  };

  const hasProps = Boolean(priority || status || (extraProperties && extraProperties.length > 0));
  const visiblePeople = people ? people.slice(0, maxPeople) : [];
  const overflowPeople = people && people.length > maxPeople ? people.length - maxPeople : 0;
  const hasMenu = Boolean(menuItems && menuItems.length > 0);
  const CardTag = embedded ? "div" : "section";

  return (
    <CardTag
      ref={(node) => {
        rootRef.current = node;
      }}
      className={`${styles.card} ${isCompact ? styles.cardCompact : ""} ${embedded ? styles.cardEmbedded : ""}`}
      aria-label={embedded ? undefined : (ariaLabel ?? title)}
      data-testid={testId}
      data-pin-variant={variant}
    >
      <header className={styles.head}>
        <div className={styles.brand}>
          <span className={styles.logo} aria-hidden="true">
            {icon ?? <DefaultCardIcon />}
          </span>
          <div className={styles.titleWrap}>
            {headingLevel === 2 ? (
              <h2 className={styles.title}>{title}</h2>
            ) : (
              <h3 className={styles.title}>{title}</h3>
            )}
            {headerBadge}
          </div>
        </div>

        {(headerActions || hasMenu) && (
          <div className={styles.headControls}>
            {headerActions}
            {hasMenu && (
              <div className={styles.dd} data-pin-dd="true">
                <button
                  ref={moreRef}
                  type="button"
                  className={styles.iconBtn}
                  aria-haspopup="menu"
                  aria-expanded={openKey === "more"}
                  aria-label={`More options for ${title}`}
                  onClick={() => setOpenKey((cur) => (cur === "more" ? null : "more"))}
                >
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <circle cx="5" cy="12" r="1.8" />
                    <circle cx="12" cy="12" r="1.8" />
                    <circle cx="19" cy="12" r="1.8" />
                  </svg>
                </button>
                {openKey === "more" && (
                  <div
                    ref={moreMenuRef}
                    className={`${styles.menu} ${styles.menuRight}`}
                    role="menu"
                    aria-label={`More options for ${title}`}
                    onKeyDown={onMoreMenuKeyDown}
                  >
                    {menuItems!.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitem"
                        className={`${styles.menuItem} ${item.danger ? styles.menuItemDanger : ""}`}
                        disabled={item.disabled}
                        onClick={() => {
                          setOpenKey(null);
                          item.onSelect();
                          moreRef.current?.focus({ preventScroll: true });
                        }}
                      >
                        {item.icon && <span className={styles.menuItemIcon} aria-hidden="true">{item.icon}</span>}
                        <span className={styles.itemName}>{item.label}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </header>

      {showProgress && totalCount > 0 && (
        <div className={styles.progressRow}>
          <div
            className={styles.progress}
            role="progressbar"
            aria-label={progressLabel}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            data-testid={testId ? `${testId}-progress` : undefined}
          >
            <svg
              viewBox="0 0 24 24"
              className={styles.progressIcon}
              data-done={allDone ? "true" : undefined}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="9.2" />
              <path d="m8.4 12.3 2.5 2.5 4.8-5" />
            </svg>
            <span className={styles.count}>
              {doneCount} of {totalCount}
            </span>
            <span className={styles.track} aria-hidden="true">
              <span className={styles.bar} style={{ transform: `translateX(${pct - 100}%)` }} />
            </span>
            <span className={styles.pct}>{pct}%</span>
          </div>
        </div>
      )}

      {items.length > 0 ? (
        <ul ref={listRef} className={styles.tasks} aria-label={itemsAriaLabel}>
          <svg
            ref={treeRef}
            className={styles.tree}
            width={tree?.reach ?? 26}
            height={tree?.height ?? TREE_TOP + FALLBACK_ROW_H * items.length}
            aria-hidden="true"
          >
            {tree && (
              <>
                <path className={styles.line} d={tree.trunk} strokeWidth={tree.w} />
                {tree.branches.map((d, idx) => (
                  <path key={idx} className={styles.line} d={d} strokeWidth={tree.w} />
                ))}
              </>
            )}
          </svg>

          {items.map((item) => {
            const interactiveCheck = Boolean(item.onToggle) && !item.disabled && !item.busy && !item.editingRender;
            return (
              <li key={item.id} className={styles.task}>
                <div className={`${styles.rowShell} ${item.selected ? styles.rowShellSelected : ""}`}>
                  <button
                    type="button"
                    role={checkRole === "checkbox" ? "checkbox" : undefined}
                    aria-checked={checkRole === "checkbox" ? item.done : undefined}
                    aria-pressed={checkRole === "button" ? item.done : undefined}
                    aria-busy={item.busy ? "true" : undefined}
                    aria-label={item.checkAriaLabel ?? (item.done ? `Mark pending: ${item.label}` : `Mark done: ${item.label}`)}
                    className={styles.checkBtn}
                    data-pin-check="true"
                    disabled={!interactiveCheck}
                    onClick={() => item.onToggle?.()}
                  >
                    <PinCheckSvg done={item.done} />
                  </button>

                  {item.editingRender ? (
                    <div className={styles.rowContent}>{item.editingRender}</div>
                  ) : (
                    <div className={styles.rowContent}>
                      {item.onSelect ? (
                        <button
                          type="button"
                          className={`${styles.labelBtn} ${item.done ? styles.labelDone : ""}`}
                          aria-current={item.selected ? "true" : undefined}
                          onClick={(e) => item.onSelect?.(e.currentTarget)}
                        >
                          {item.label}
                        </button>
                      ) : (
                        <span
                          className={`${styles.labelText} ${item.done ? styles.labelDone : ""} ${
                            !toggleOnLabelClick || !interactiveCheck ? styles.labelTextStatic : ""
                          }`}
                          onClick={
                            toggleOnLabelClick && interactiveCheck
                              ? (e) => {
                                  if (e.detail > 1) return;
                                  if (typeof window !== "undefined" && window.getSelection?.()?.toString().trim()) {
                                    return;
                                  }
                                  item.onToggle?.();
                                }
                              : undefined
                          }
                        >
                          {item.label}
                        </span>
                      )}
                      {item.meta && <div className={styles.rowMeta}>{item.meta}</div>}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        emptySlot && <div className={styles.emptySlot}>{emptySlot}</div>
      )}

      {addSlot && <div className={styles.addSlot}>{addSlot}</div>}

      {hasProps && (
        <div className={styles.props}>
          {priority && (
            <div className={styles.prop}>
              <span className={styles.propName}>
                <PriorityFlagIcon />
                Priority
              </span>
              <PinPillSelect
                label="Priority"
                value={priority.value}
                options={priority.options}
                open={openKey === "priority"}
                readOnly={priority.readOnly}
                disabled={priority.disabled}
                onOpen={() => setOpenKey("priority")}
                onClose={() => setOpenKey(null)}
                onPick={priority.onChange}
              />
            </div>
          )}

          {status && (
            <div className={styles.prop}>
              <span className={styles.propName}>
                <StatusHourglassIcon />
                Status
              </span>
              <PinPillSelect
                label="Status"
                value={status.value}
                options={status.options}
                open={openKey === "status"}
                readOnly={status.readOnly}
                disabled={status.disabled}
                onOpen={() => setOpenKey("status")}
                onClose={() => setOpenKey(null)}
                onPick={status.onChange}
              />
            </div>
          )}

          {extraProperties?.map((row) => (
            <div key={row.key} className={styles.prop}>
              <span className={styles.propName}>
                {row.icon}
                {row.label}
              </span>
              <span className={styles.propValue}>{row.value}</span>
            </div>
          ))}
        </div>
      )}

      {visiblePeople.length > 0 && (
        <ul className={styles.people} aria-label="Assignees">
          {visiblePeople.map((person, idx) => (
            <li key={`${person.name}-${idx}`} className={styles.person}>
              <WebAvatar name={person.name} image={person.image} size={isCompact ? 22 : 24} />
              <span className={styles.personName}>{person.name}</span>
            </li>
          ))}
          {overflowPeople > 0 && (
            <li className={styles.personOverflow} aria-label={`${overflowPeople} more assignees`}>
              +{overflowPeople}
            </li>
          )}
        </ul>
      )}

      {children && <div className={styles.bodySlot}>{children}</div>}
    </CardTag>
  );
}
