// Lucian UX/UI Prompt #438 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#438
// Lucian UX/UI Prompt #003 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#003
/**
 * Controllers for the Meet panel Invite TINA (#438 loading-to-done morph) and
 * Hold-to-stop TINA Bot (#003 hold-to-delete fill) controls.
 */

export type InviteVisualState = 'idle' | 'busy' | 'ok' | 'confirmed' | 'error';

export interface InviteButtonController {
  setState(state: InviteVisualState, label?: string): void;
  state(): InviteVisualState;
  remeasure(): void;
  destroy(): void;
}

const CIRCLE_PX = 36;

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * Port of Lucian #438 Loading to done button adapted for Invite TINA:
 * idle ("Invite TINA") → busy (36px spinner circle) → ok (mint check + expanding ring)
 * → confirmed ("Invited · Admit in Meet") or error ("Retry Invite").
 */
export function createInviteButton(
  button: HTMLButtonElement,
  onInvite: () => void,
): InviteButtonController {
  const labelEl = button.querySelector<HTMLElement>('.u438-l') ?? button;
  let current: InviteVisualState = 'idle';
  let growTimer: ReturnType<typeof setTimeout> | undefined;

  const clearGrow = () => {
    if (growTimer !== undefined) {
      clearTimeout(growTimer);
      growTimer = undefined;
    }
  };

  const measureWidth = (): number => {
    // `.u438-l` has `white-space: nowrap` and may be mid-transform (`scale(.9)`),
    // so read transform-invariant layout width (`offsetWidth` / `scrollWidth`) first.
    if (labelEl !== button) {
      return Math.ceil(
        labelEl.offsetWidth
        || labelEl.scrollWidth
        || labelEl.getBoundingClientRect?.().width
        || 0,
      );
    }
    const prev = button.style.getPropertyValue('--w');
    button.style.setProperty('--w', 'auto');
    const measured = Math.ceil(
      button.offsetWidth
      || button.scrollWidth
      || button.getBoundingClientRect?.().width
      || 0,
    );
    if (prev) button.style.setProperty('--w', prev);
    else button.style.removeProperty('--w');
    return measured;
  };

  const applyPillWidth = (animateGrow: boolean): void => {
    const rm = prefersReducedMotion();
    const w = measureWidth();
    clearGrow();
    if (animateGrow && !rm) {
      button.classList.add('is-grow');
      growTimer = setTimeout(() => {
        growTimer = undefined;
        if (button.isConnected) button.classList.remove('is-grow');
      }, 700);
    } else {
      button.classList.remove('is-grow');
    }
    if (w > 0) button.style.setProperty('--w', `${Math.max(CIRCLE_PX, w)}px`);
    else button.style.setProperty('--w', 'auto');
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.button === 0 && (current === 'idle' || current === 'error') && !button.disabled) {
      button.classList.add('is-down');
    }
  };
  const clearDown = () => { button.classList.remove('is-down'); };
  const onClick = () => {
    if ((current !== 'idle' && current !== 'error') || button.disabled) return;
    button.classList.remove('is-down');
    onInvite();
  };

  button.addEventListener('pointerdown', onPointerDown);
  button.addEventListener('pointerup', clearDown);
  button.addEventListener('pointerleave', clearDown);
  button.addEventListener('pointercancel', clearDown);
  button.addEventListener('click', onClick);

  const remeasure = () => {
    if (current === 'idle' || current === 'confirmed' || current === 'error') {
      applyPillWidth(false);
    }
  };

  if (typeof document !== 'undefined' && document.fonts?.ready) {
    void document.fonts.ready.then(() => { if (button.isConnected) remeasure(); });
  }

  return {
    setState(next: InviteVisualState, label?: string) {
      const prev = current;
      const prevLabel = labelEl.textContent ?? '';
      if (label !== undefined && labelEl.textContent !== label) {
        labelEl.textContent = label;
      }
      const labelChanged = label !== undefined && label !== prevLabel;
      if (next === prev && !labelChanged) return;

      current = next;
      button.dataset.s = next;

      if (next === 'busy') {
        clearGrow();
        button.classList.remove('is-down', 'is-grow');
        // Ensure a starting pixel width is locked before shrinking to 36px circle.
        if (!button.style.getPropertyValue('--w') || button.style.getPropertyValue('--w') === 'auto') {
          const startW = measureWidth();
          if (startW > 0) button.style.setProperty('--w', `${Math.max(CIRCLE_PX, startW)}px`);
          void button.offsetWidth;
        }
        button.setAttribute('aria-busy', 'true');
        button.setAttribute('aria-disabled', 'true');
        button.style.setProperty('--w', `${CIRCLE_PX}px`);
        return;
      }

      button.removeAttribute('aria-busy');

      if (next === 'ok') {
        clearGrow();
        button.classList.remove('is-down', 'is-grow');
        button.setAttribute('aria-disabled', 'true');
        button.style.setProperty('--w', `${CIRCLE_PX}px`);
        return;
      }

      if (next === 'confirmed') {
        button.setAttribute('aria-disabled', 'true');
        applyPillWidth(prev === 'ok' || prev === 'busy');
        return;
      }

      // 'idle' or 'error'
      button.removeAttribute('aria-disabled');
      applyPillWidth(prev === 'busy' || prev === 'ok' || prev === 'confirmed');
    },
    state: () => current,
    remeasure,
    destroy() {
      clearGrow();
      button.removeEventListener('pointerdown', onPointerDown);
      button.removeEventListener('pointerup', clearDown);
      button.removeEventListener('pointerleave', clearDown);
      button.removeEventListener('pointercancel', clearDown);
      button.removeEventListener('click', onClick);
    },
  };
}

export interface HoldStopOptions {
  holdMs?: number;
  onComplete: () => void;
  onEarlyRelease?: (source: 'pointer' | 'keyboard') => void;
}

export interface HoldStopController {
  setPending(pending: boolean, label?: string): void;
  reset(): void;
  destroy(): void;
}

/**
 * Port of Lucian #003 Hold to delete adapted for Stop TINA Bot:
 * Press & hold 800ms (pointer or Space/Enter) fills crimson across the pill and
 * fires `onComplete()`. Releasing early drains smoothly back to 0 and invokes
 * `onEarlyRelease(source)` so pointer users see a non-intrusive hint while keyboard
 * tap users can fall back to an explicit confirmation dialog for WCAG a11y.
 */
export function createHoldStopButton(
  button: HTMLButtonElement,
  options: HoldStopOptions,
): HoldStopController {
  const HOLD = options.holdMs ?? 800;
  const labelSpans = Array.from(button.querySelectorAll<HTMLElement>('.u003-txt'));
  let p = 0;
  let raf = 0;
  let last = 0;
  let holding = false;
  let pending = false;
  let activeSource: 'pointer' | 'keyboard' | null = null;
  let completedDuringHold = false;
  let suppressNextClick = false;
  let clickClearTimer: ReturnType<typeof setTimeout> | undefined;

  const clearClickSuppressTimer = () => {
    if (clickClearTimer !== undefined) {
      clearTimeout(clickClearTimer);
      clickClearTimer = undefined;
    }
  };

  const setProgress = (value: number) => {
    p = Math.max(0, Math.min(1, value));
    button.style.setProperty('--p', p.toFixed(4));
  };

  const cancelFrame = () => {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    last = 0;
  };

  const tick = (now: number) => {
    if (!button.isConnected) {
      cancelFrame();
      return;
    }
    const dt = last ? Math.min(80, Math.max(0, now - last)) : 16;
    last = now;
    if (holding) {
      setProgress(p + dt / HOLD);
    } else {
      setProgress(p - dt / (HOLD / 2.4));
    }
    const rm = prefersReducedMotion();
    button.style.setProperty('--shake', holding && p > 0.55 && !rm ? 'running' : 'paused');

    if (p >= 1 && holding) {
      holding = false;
      completedDuringHold = true;
      cancelFrame();
      button.classList.remove('is-holding');
      button.style.setProperty('--shake', 'paused');
      options.onComplete();
      return;
    }

    if (holding || p > 0) {
      raf = requestAnimationFrame(tick);
    } else {
      raf = 0;
      last = 0;
    }
  };

  const startHold = (source: 'pointer' | 'keyboard') => {
    if (pending || button.disabled || holding) return;
    clearClickSuppressTimer();
    suppressNextClick = true;
    activeSource = source;
    completedDuringHold = false;
    holding = true;
    button.classList.add('is-holding');
    if (!raf) {
      last = 0;
      raf = requestAnimationFrame(tick);
    }
  };

  const endHold = (notifyEarly: boolean) => {
    const wasHolding = holding;
    const source = activeSource;
    holding = false;
    activeSource = null;
    button.classList.remove('is-holding');
    button.style.setProperty('--shake', 'paused');
    clearClickSuppressTimer();
    clickClearTimer = setTimeout(() => {
      clickClearTimer = undefined;
      suppressNextClick = false;
    }, 0);
    if (wasHolding && !completedDuringHold && notifyEarly && source) {
      options.onEarlyRelease?.(source);
    }
    if (!raf && p > 0 && !pending) {
      last = 0;
      raf = requestAnimationFrame(tick);
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || pending || button.disabled) return;
    try { button.setPointerCapture(event.pointerId); } catch { /* synthetic events may omit capture */ }
    startHold('pointer');
  };
  const onPointerUp = () => endHold(true);
  const onPointerCancel = () => endHold(false);
  const onContextMenu = (event: Event) => { event.preventDefault(); };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    if (!event.repeat) startHold('keyboard');
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    endHold(true);
  };
  const onBlur = () => endHold(false);
  const onClick = (event: MouseEvent) => {
    event.preventDefault();
    if (suppressNextClick) {
      suppressNextClick = false;
      clearClickSuppressTimer();
      return;
    }
    // Assistive-tech / VoiceOver bare click fallback opens the explicit confirmation bar.
    if (!pending && !button.disabled) {
      options.onEarlyRelease?.('keyboard');
    }
  };

  button.addEventListener('pointerdown', onPointerDown);
  button.addEventListener('pointerup', onPointerUp);
  button.addEventListener('pointercancel', onPointerCancel);
  button.addEventListener('lostpointercapture', onPointerCancel);
  button.addEventListener('contextmenu', onContextMenu);
  button.addEventListener('keydown', onKeyDown);
  button.addEventListener('keyup', onKeyUp);
  button.addEventListener('blur', onBlur);
  button.addEventListener('click', onClick);

  const setText = (text: string) => {
    if (labelSpans.length > 0) {
      for (const span of labelSpans) {
        if (span.textContent !== text) span.textContent = text;
      }
    } else if (button.textContent !== text) {
      button.textContent = text;
    }
  };

  return {
    setPending(nextPending: boolean, label?: string) {
      const wasPending = pending;
      pending = nextPending;
      if (label !== undefined) setText(label);
      button.setAttribute('aria-busy', String(nextPending));
      if (nextPending) {
        holding = false;
        cancelFrame();
        button.classList.remove('is-holding');
        button.style.setProperty('--shake', 'paused');
        setProgress(1);
      } else if (wasPending && !holding) {
        cancelFrame();
        setProgress(0);
      }
    },
    reset() {
      pending = false;
      holding = false;
      completedDuringHold = false;
      activeSource = null;
      suppressNextClick = false;
      clearClickSuppressTimer();
      cancelFrame();
      button.classList.remove('is-holding');
      button.style.setProperty('--shake', 'paused');
      button.setAttribute('aria-busy', 'false');
      setProgress(0);
    },
    destroy() {
      clearClickSuppressTimer();
      cancelFrame();
      button.removeEventListener('pointerdown', onPointerDown);
      button.removeEventListener('pointerup', onPointerUp);
      button.removeEventListener('pointercancel', onPointerCancel);
      button.removeEventListener('lostpointercapture', onPointerCancel);
      button.removeEventListener('contextmenu', onContextMenu);
      button.removeEventListener('keydown', onKeyDown);
      button.removeEventListener('keyup', onKeyUp);
      button.removeEventListener('blur', onBlur);
      button.removeEventListener('click', onClick);
    },
  };
}
