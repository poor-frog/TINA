// Lucian UX/UI Prompt #008 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#008
// Lucian UX/UI Prompt #031 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#031
// Lucian UX/UI Prompt #408 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#408
import type { TranscriptLanguage } from './translation';

const SVG_NS = 'http://www.w3.org/2000/svg';

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export interface CopyNotesButtonController {
  flashCopied: () => void;
  reset: () => void;
  destroy: () => void;
}

/**
 * Lucian #008 controller for `#copyNotes`: morphs the copy icon into a check,
 * sweeps a gleam across the button, and pops a "Copied" bubble for `durationMs`.
 */
export function createCopyNotesButton(
  wrap: HTMLElement,
  tip: HTMLElement,
  options: { durationMs?: number; copiedLabel?: string; live?: HTMLElement } = {},
): CopyNotesButtonController {
  const durationMs = options.durationMs ?? 1800;
  const copiedLabel = options.copiedLabel ?? 'Copied';
  const live = options.live;
  let timer: ReturnType<typeof setTimeout> | undefined;

  if (live) {
    tip.textContent = copiedLabel;
    live.textContent = '';
  } else {
    tip.textContent = '';
  }
  wrap.classList.remove('is-copied');

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function reset(): void {
    clearTimer();
    wrap.classList.remove('is-copied');
    if (live) live.textContent = '';
    else tip.textContent = '';
  }

  function flashCopied(): void {
    clearTimer();
    wrap.classList.remove('is-copied');
    void wrap.offsetWidth;
    wrap.classList.add('is-copied');
    tip.textContent = copiedLabel;
    if (live) live.textContent = copiedLabel;
    timer = setTimeout(() => {
      timer = undefined;
      if (wrap.isConnected) {
        wrap.classList.remove('is-copied');
        if (live) live.textContent = '';
        else tip.textContent = '';
      }
    }, durationMs);
  }

  return {
    flashCopied,
    reset,
    destroy: reset,
  };
}

export interface LanguageOption {
  value: TranscriptLanguage;
  badge: string;
  label: string;
  sublabel: string;
  gradient: string;
}

export const TRANSCRIPT_LANGUAGE_OPTIONS: readonly LanguageOption[] = [
  {
    value: 'bilingual',
    badge: 'VI·EN',
    label: 'VI + EN',
    sublabel: 'Song ngữ',
    gradient: 'linear-gradient(140deg,#155F51,#1B7D69)',
  },
  {
    value: 'vi',
    badge: 'VI',
    label: 'Tiếng Việt',
    sublabel: 'Bản gốc',
    gradient: 'linear-gradient(140deg,#A63227,#B0441F)',
  },
  {
    value: 'en',
    badge: 'EN',
    label: 'English',
    sublabel: 'Translated',
    gradient: 'linear-gradient(140deg,#254E8F,#2F63B0)',
  },
];

export interface LanguageListboxController {
  getValue: () => TranscriptLanguage;
  setValue: (next: TranscriptLanguage) => void;
  isOpen: () => boolean;
  close: (refocus?: boolean) => void;
  destroy: () => void;
}

/**
 * Lucian #031 accessible custom select listbox for transcript language selection.
 * Supports pointer hover glide, keyboard arrows/Home/End/Enter/Space/Escape/Tab,
 * single-character typeahead, outside pointerdown close, and external value sync.
 */
export function createLanguageListbox(
  root: HTMLElement,
  button: HTMLButtonElement,
  list: HTMLUListElement,
  options: {
    initialValue?: TranscriptLanguage;
    items?: readonly LanguageOption[];
    onChange: (value: TranscriptLanguage) => void;
  },
): LanguageListboxController {
  const choices = options.items ?? TRANSCRIPT_LANGUAGE_OPTIONS;
  const hl = list.querySelector<HTMLElement>('.u031-hl') ?? (() => {
    const el = document.createElement('li');
    el.className = 'u031-hl';
    el.setAttribute('role', 'presentation');
    el.setAttribute('aria-hidden', 'true');
    list.append(el);
    return el;
  })();
  const triggerFlag = button.querySelector<HTMLElement>('.u031-flag');
  const triggerValue = button.querySelector<HTMLElement>('.u031-v');
  const triggerLabel = triggerValue?.querySelector<HTMLElement>('b') ?? null;

  const listId = list.id || `u031-${Math.random().toString(36).slice(2, 7)}`;
  list.id = listId;
  button.setAttribute('aria-controls', listId);
  button.setAttribute('aria-haspopup', 'listbox');
  button.setAttribute('aria-expanded', 'false');

  const indexOfValue = (value: TranscriptLanguage): number => {
    const idx = choices.findIndex(choice => choice.value === value);
    return idx >= 0 ? idx : 0;
  };

  let sel = indexOfValue(options.initialValue ?? 'bilingual');
  let act = sel;
  let typed = '';
  let typeTimer: ReturnType<typeof setTimeout> | undefined;
  let blurTimer: ReturnType<typeof setTimeout> | undefined;

  // Preserve the gliding highlight node and rebuild option items cleanly.
  for (const child of Array.from(list.children)) {
    if (child !== hl) child.remove();
  }

  const cleanups: Array<() => void> = [];
  const itemEls = choices.map((choice, index) => {
    const li = document.createElement('li');
    li.className = 'u031-o';
    li.id = `${listId}-${index}`;
    li.dataset.value = choice.value;
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(index === sel));

    const badge = document.createElement('span');
    badge.className = 'u031-flag';
    badge.style.setProperty('--c', choice.gradient);
    badge.setAttribute('aria-hidden', 'true');
    badge.textContent = choice.badge;

    const copy = document.createElement('span');
    copy.className = 'u031-o-copy';
    const label = document.createElement('strong');
    label.textContent = choice.label;
    const sublabel = document.createElement('small');
    sublabel.textContent = choice.sublabel;
    copy.append(label, sublabel);

    const check = document.createElementNS(SVG_NS, 'svg');
    check.setAttribute('class', 'u031-ck');
    check.setAttribute('viewBox', '0 0 18 18');
    check.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M4 9.5l3.5 3.5L14 6');
    check.append(path);

    li.append(badge, copy, check);

    const onPointerMove = () => {
      if (!isOpen()) return;
      if (act !== index) {
        act = index;
        mark();
      }
    };
    const onClick = () => {
      if (!isOpen()) return;
      choose(index);
    };
    li.addEventListener('pointermove', onPointerMove);
    li.addEventListener('click', onClick);
    cleanups.push(() => {
      li.removeEventListener('pointermove', onPointerMove);
      li.removeEventListener('click', onClick);
    });

    list.append(li);
    return li;
  });

  function mark(): void {
    hl.style.setProperty('--i', String(act));
    itemEls.forEach((li, k) => { li.dataset.active = String(k === act); });
    const current = itemEls[act];
    if (current) {
      list.setAttribute('aria-activedescendant', current.id);
      if (isOpen() && typeof current.scrollIntoView === 'function') {
        current.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function isOpen(): boolean {
    return list.classList.contains('is-open');
  }

  function syncTrigger(index: number, animate: boolean): void {
    const choice = choices[index];
    if (!choice) return;
    itemEls.forEach((li, k) => li.setAttribute('aria-selected', String(k === index)));
    button.dataset.value = choice.value;
    button.setAttribute('aria-label', `Ngôn ngữ transcript: ${choice.label}`);
    if (triggerFlag) {
      triggerFlag.textContent = choice.badge;
      triggerFlag.style.setProperty('--c', choice.gradient);
    }
    if (triggerLabel) triggerLabel.textContent = choice.label;
    if (animate && triggerValue && typeof triggerValue.animate === 'function' && !prefersReducedMotion()) {
      triggerValue.animate(
        [{ transform: 'translateY(8px)', opacity: 0 }, { transform: 'none', opacity: 1 }],
        { duration: 380, easing: 'cubic-bezier(.34,1.45,.64,1)' },
      );
    }
  }

  function open(): void {
    root.classList.add('is-open');
    button.setAttribute('aria-expanded', 'true');
    list.classList.add('is-open');
    act = sel;
    mark();
    list.focus({ preventScroll: true });
  }

  function close(refocus = false): void {
    if (!isOpen() && !root.classList.contains('is-open')) return;
    root.classList.remove('is-open');
    button.setAttribute('aria-expanded', 'false');
    list.classList.remove('is-open');
    typed = '';
    if (typeTimer !== undefined) {
      clearTimeout(typeTimer);
      typeTimer = undefined;
    }
    if (refocus) button.focus({ preventScroll: true });
  }

  function choose(index: number): void {
    if (index < 0 || index >= choices.length) return;
    const changed = index !== sel;
    sel = index;
    act = index;
    syncTrigger(index, changed);
    mark();
    close(true);
    if (changed) options.onChange(choices[index].value);
  }

  const onButtonClick = () => {
    if (isOpen()) close(true);
    else open();
  };
  const onButtonKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      open();
    }
  };
  const onListKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      act = Math.min(itemEls.length - 1, act + 1);
      mark();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      act = Math.max(0, act - 1);
      mark();
    } else if (event.key === 'Home') {
      event.preventDefault();
      act = 0;
      mark();
    } else if (event.key === 'End') {
      event.preventDefault();
      act = itemEls.length - 1;
      mark();
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      choose(act);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    } else if (event.key === 'Tab') {
      close(false);
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      typed += event.key.toLowerCase();
      if (typeTimer !== undefined) clearTimeout(typeTimer);
      typeTimer = setTimeout(() => {
        typeTimer = undefined;
        typed = '';
      }, 600);
      const hit = choices.findIndex(choice =>
        choice.label.toLowerCase().startsWith(typed)
        || choice.badge.toLowerCase().startsWith(typed)
        || choice.value.toLowerCase().startsWith(typed));
      if (hit >= 0) {
        act = hit;
        mark();
      }
    }
  };
  const onListBlur = () => {
    if (blurTimer !== undefined) clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      blurTimer = undefined;
      const unfocused = typeof document.hasFocus === 'function' && !document.hasFocus();
      if (unfocused || !root.contains(document.activeElement)) close(false);
    }, 0);
  };
  const detachGlobalListeners = () => {
    document.removeEventListener('pointerdown', onDocumentPointerDown);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('blur', onWindowBlur);
    }
  };
  const onDocumentPointerDown = (event: Event) => {
    if (!root.isConnected) {
      detachGlobalListeners();
      return;
    }
    const target = event.target as Node | null;
    if (isOpen() && target && !root.contains(target)) {
      close(false);
    }
  };
  const onWindowBlur = () => {
    if (!root.isConnected) {
      detachGlobalListeners();
      return;
    }
    close(false);
  };

  button.addEventListener('click', onButtonClick);
  button.addEventListener('keydown', onButtonKeyDown);
  list.addEventListener('keydown', onListKeyDown);
  list.addEventListener('blur', onListBlur);
  document.addEventListener('pointerdown', onDocumentPointerDown);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('blur', onWindowBlur);
  }

  syncTrigger(sel, false);
  mark();

  return {
    getValue: () => choices[sel].value,
    setValue(next: TranscriptLanguage) {
      const nextIndex = indexOfValue(next);
      sel = nextIndex;
      if (!isOpen()) act = nextIndex;
      syncTrigger(nextIndex, false);
      mark();
    },
    isOpen,
    close,
    destroy() {
      if (typeTimer !== undefined) {
        clearTimeout(typeTimer);
        typeTimer = undefined;
      }
      if (blurTimer !== undefined) {
        clearTimeout(blurTimer);
        blurTimer = undefined;
      }
      button.removeEventListener('click', onButtonClick);
      button.removeEventListener('keydown', onButtonKeyDown);
      list.removeEventListener('keydown', onListKeyDown);
      list.removeEventListener('blur', onListBlur);
      detachGlobalListeners();
      for (const cleanup of cleanups) cleanup();
      close(false);
    },
  };
}

export interface AccountMenuController {
  isOpen: () => boolean;
  open: (focusAt?: number) => void;
  close: (refocus?: boolean) => void;
  sync: () => void;
  destroy: () => void;
}

/**
 * Lucian #408 spring-open account menu with staggered visible item entrance,
 * arrow/Home/End/Escape/Tab keyboard navigation, outside/iframe-blur close,
 * and opt-in `data-keep-open="true"` for inline switches such as Dark mode.
 */
export function createAccountMenu(
  root: HTMLElement,
  trigger: HTMLButtonElement,
  menu: HTMLElement,
): AccountMenuController {
  const menuId = menu.id || `u408-${Math.random().toString(36).slice(2, 7)}`;
  const body = menu.querySelector<HTMLElement>('.u408-body') ?? menu;
  menu.id = menuId;
  trigger.setAttribute('aria-controls', menuId);
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');

  const isOpen = () => root.classList.contains('is-open');

  const sync = () => {
    let visibleIndex = 0;
    for (const child of Array.from(body.children) as HTMLElement[]) {
      if (!child.hidden) {
        child.style.setProperty('--i', String(visibleIndex));
        visibleIndex++;
      }
    }
  };

  const visibleItems = (): HTMLButtonElement[] =>
    Array.from(menu.querySelectorAll<HTMLButtonElement>('.u408-it'))
      .filter(item => !item.hidden && !item.disabled);

  const open = (focusAt?: number) => {
    sync();
    root.classList.add('is-open');
    trigger.setAttribute('aria-expanded', 'true');
    if (focusAt != null) {
      const items = visibleItems();
      if (items.length) {
        items[((focusAt % items.length) + items.length) % items.length].focus({ preventScroll: true });
      }
    }
  };

  const close = (refocus = false) => {
    if (!isOpen()) return;
    root.classList.remove('is-open');
    trigger.setAttribute('aria-expanded', 'false');
    if (refocus) trigger.focus({ preventScroll: true });
  };

  const onTriggerClick = (event: MouseEvent) => {
    if (isOpen()) close(false);
    else open(event.detail === 0 ? 0 : undefined);
  };

  const onTriggerKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      open(event.key === 'ArrowDown' ? 0 : -1);
    } else if (event.key === 'Escape' && isOpen()) {
      event.stopPropagation();
      close(false);
    } else if (event.key === 'Tab' && isOpen()) {
      close(false);
    }
  };

  const onMenuKeyDown = (event: KeyboardEvent) => {
    const items = visibleItems();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (items.length) items[(index + 1) % items.length].focus({ preventScroll: true });
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (items.length) items[index <= 0 ? items.length - 1 : index - 1].focus({ preventScroll: true });
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (items.length) items[0].focus({ preventScroll: true });
    } else if (event.key === 'End') {
      event.preventDefault();
      if (items.length) items[items.length - 1].focus({ preventScroll: true });
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'Tab') {
      close(false);
    }
  };

  const findMenuItem = (target: EventTarget | null): HTMLButtonElement | null => {
    let cur = target as HTMLElement | null;
    while (cur && cur !== menu) {
      if (cur.classList?.contains('u408-it')) return cur as HTMLButtonElement;
      cur = cur.parentElement;
    }
    return null;
  };

  let capturedItem: HTMLButtonElement | null = null;

  // Capture enabled state BEFORE target-phase handlers (e.g., #signOut / #askNewQuestion)
  // synchronously disable the clicked item.
  const onMenuClickCapture = (event: MouseEvent) => {
    const item = findMenuItem(event.target);
    capturedItem = item && !item.disabled ? item : null;
  };

  const onMenuClick = (event: MouseEvent) => {
    const item = capturedItem ?? (() => {
      const candidate = findMenuItem(event.target);
      return candidate && !candidate.disabled ? candidate : null;
    })();
    capturedItem = null;
    if (!item || item.dataset.keepOpen === 'true') return;
    // Preserve intentional focus moves by item handlers (e.g., #askNewQuestion → #askQuestion).
    const active = document.activeElement;
    const shouldRefocus = !active || active === document.body || menu.contains(active);
    close(shouldRefocus);
  };

  const detachGlobalListeners = () => {
    document.removeEventListener('pointerdown', onOutsidePointerDown, true);
    document.removeEventListener('keydown', onDocumentKeyDown);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('blur', onWindowBlur);
    }
  };

  const onOutsidePointerDown = (event: Event) => {
    if (!root.isConnected) {
      detachGlobalListeners();
      return;
    }
    const target = event.target as Node | null;
    if (isOpen() && target && !root.contains(target)) {
      close(false);
    }
  };

  const onDocumentKeyDown = (event: KeyboardEvent) => {
    if (!root.isConnected) {
      detachGlobalListeners();
      return;
    }
    if (event.key === 'Escape' && isOpen()) {
      event.preventDefault();
      event.stopPropagation();
      const active = document.activeElement;
      close(!active || active === document.body || root.contains(active));
    }
  };

  const onWindowBlur = () => {
    if (!root.isConnected) {
      detachGlobalListeners();
      return;
    }
    close(false);
  };

  trigger.addEventListener('click', onTriggerClick);
  trigger.addEventListener('keydown', onTriggerKeyDown);
  menu.addEventListener('keydown', onMenuKeyDown);
  menu.addEventListener('click', onMenuClickCapture, true);
  menu.addEventListener('click', onMenuClick);
  document.addEventListener('pointerdown', onOutsidePointerDown, true);
  document.addEventListener('keydown', onDocumentKeyDown);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('blur', onWindowBlur);
  }
  sync();

  return {
    isOpen,
    open,
    close,
    sync,
    destroy() {
      trigger.removeEventListener('click', onTriggerClick);
      trigger.removeEventListener('keydown', onTriggerKeyDown);
      menu.removeEventListener('keydown', onMenuKeyDown);
      menu.removeEventListener('click', onMenuClickCapture, true);
      menu.removeEventListener('click', onMenuClick);
      detachGlobalListeners();
      close(false);
    },
  };
}
