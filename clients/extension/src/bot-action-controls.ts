// Lucian UX/UI Prompt #438 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#438
// Lucian UX/UI Prompt #003 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#003
/**
 * Controllers for the Meet panel Invite TINA (#438 loading-to-done morph) and
 * Hold-to-stop TINA Bot (#003 hold-to-delete fill) controls.
 */

export type InviteVisualState =
  | 'idle'
  | 'busy'
  | 'joining'
  | 'waiting'
  | 'ok'
  | 'confirmed'
  | 'error';

export interface InviteButtonOptions {
  onCancel?: () => void;
}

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
 * idle ("Invite TINA") → busy (36px spinner circle) → joining ("Joining…")
 * → waiting ("Waiting Permission") → ok (mint check + expanding ring on real room admission)
 * → confirmed ("Joined") or error ("Retry Invite").
 * During joining/waiting, deliberate hover or keyboard re-focus previews "Cancel join"
 * without altering pill width (zero hover-shrink jitter), and clicking opens cancel confirmation.
 */
export function createInviteButton(
  button: HTMLButtonElement,
  onInvite: () => void,
  options?: InviteButtonOptions,
): InviteButtonController {
  const labelEl = button.querySelector<HTMLElement>('.u438-l') ?? button;
  const textEl = labelEl.querySelector<HTMLElement>('.u438-t') ?? labelEl;
  const cancelEl = button.querySelector<HTMLElement>('.u438-cancel');
  let current: InviteVisualState = 'idle';
  let growTimer: ReturnType<typeof setTimeout> | undefined;
  let pointerInside = false;
  let cancelHoverArmed = false;
  let cancelFocusArmed = false;

  const isPendingState = (state: InviteVisualState): boolean =>
    state === 'joining' || state === 'waiting';

  const canCancelNow = (): boolean =>
    isPendingState(current) && !!options?.onCancel && !button.disabled;

  const isClickableNow = (): boolean =>
    !button.disabled && (current === 'idle' || current === 'error' || (isPendingState(current) && !!options?.onCancel));

  const safeMatches = (selector: string): boolean => {
    try {
      return typeof button.matches === 'function' && button.matches(selector);
    } catch {
      return false;
    }
  };

  const clearGrow = () => {
    if (growTimer !== undefined) {
      clearTimeout(growTimer);
      growTimer = undefined;
    }
  };

  const readIntrinsicWidth = (el: HTMLElement): number =>
    Math.ceil(el.offsetWidth || el.scrollWidth || el.getBoundingClientRect?.().width || 0);

  const measureWidth = (state: InviteVisualState): number => {
    // `.u438-l` has `white-space: nowrap` and may be mid-transform (`scale(.9)`),
    // so read transform-invariant layout width (`offsetWidth` / `scrollWidth`) first.
    if (labelEl !== button) {
      const labelW = readIntrinsicWidth(labelEl);
      const cancelW = isPendingState(state) && cancelEl && options?.onCancel
        ? readIntrinsicWidth(cancelEl)
        : 0;
      return Math.max(labelW, cancelW);
    }
    const prev = button.style.getPropertyValue('--w');
    button.style.setProperty('--w', 'auto');
    const measured = readIntrinsicWidth(button);
    if (prev) button.style.setProperty('--w', prev);
    else button.style.removeProperty('--w');
    return measured;
  };

  const applyPillWidth = (state: InviteVisualState, animateGrow: boolean): void => {
    const rm = prefersReducedMotion();
    const w = measureWidth(state);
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
    if (event.button === 0 && isClickableNow()) {
      button.classList.add('is-down');
    }
  };
  const clearDown = () => { button.classList.remove('is-down'); };
  const onPointerEnter = (event: PointerEvent) => {
    // Touch taps fire synthetic pointerenter without a matching pointerleave;
    // never leave a sticky red hover preview on touch screens.
    if (event?.pointerType === 'touch') return;
    pointerInside = true;
    if (cancelHoverArmed && canCancelNow()) {
      button.classList.add('is-cancel-preview');
    }
  };
  const onPointerLeave = () => {
    pointerInside = false;
    cancelHoverArmed = true;
    button.classList.remove('is-down', 'is-cancel-preview');
  };
  const onPointerCancel = () => {
    pointerInside = false;
    cancelHoverArmed = true;
    button.classList.remove('is-down', 'is-cancel-preview');
  };
  const onWindowBlur = () => {
    pointerInside = false;
    cancelHoverArmed = true;
    cancelFocusArmed = true;
    button.classList.remove('is-down', 'is-cancel-preview');
  };
  const onFocus = () => {
    if (cancelFocusArmed && canCancelNow() && safeMatches(':focus-visible')) {
      button.classList.add('is-cancel-preview');
    }
  };
  const onBlur = () => {
    cancelFocusArmed = true;
    button.classList.remove('is-cancel-preview');
  };
  const onClick = () => {
    if (!isClickableNow()) return;
    button.classList.remove('is-down');
    if (current === 'idle' || current === 'error') {
      onInvite();
    } else if (isPendingState(current)) {
      options?.onCancel?.();
    }
  };

  button.addEventListener('pointerdown', onPointerDown);
  button.addEventListener('pointerup', clearDown);
  button.addEventListener('pointerenter', onPointerEnter);
  button.addEventListener('pointerleave', onPointerLeave);
  button.addEventListener('pointercancel', onPointerCancel);
  button.addEventListener('focus', onFocus);
  button.addEventListener('blur', onBlur);
  button.addEventListener('click', onClick);
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', onWindowBlur);
  }

  const remeasure = () => {
    if (current === 'idle' || current === 'joining' || current === 'waiting' || current === 'confirmed' || current === 'error') {
      applyPillWidth(current, false);
    }
  };

  if (typeof document !== 'undefined' && document.fonts?.ready) {
    void document.fonts.ready.then(() => { if (button.isConnected) remeasure(); });
  }

  return {
    setState(next: InviteVisualState, label?: string) {
      const prev = current;
      const prevLabel = textEl.textContent ?? '';
      if (label !== undefined && textEl.textContent !== label) {
        textEl.textContent = label;
      }
      const labelChanged = label !== undefined && label !== prevLabel;
      if (next === prev && !labelChanged) return;

      current = next;
      button.dataset.s = next;

      if (!isPendingState(next)) {
        button.classList.remove('is-cancel-preview');
        cancelHoverArmed = false;
        cancelFocusArmed = false;
      } else if (!isPendingState(prev)) {
        // Avoid flashing red "Cancel join" under a stationary cursor or retained focus
        // right after the user activated "Invite TINA".
        const hoveringNow = pointerInside || safeMatches(':hover');
        cancelHoverArmed = !hoveringNow;
        cancelFocusArmed = typeof document === 'undefined' || document.activeElement !== button;
        button.classList.remove('is-cancel-preview');
      }

      if (next === 'busy') {
        clearGrow();
        button.classList.remove('is-down', 'is-grow');
        // Ensure a starting pixel width is locked before shrinking to 36px circle.
        if (!button.style.getPropertyValue('--w') || button.style.getPropertyValue('--w') === 'auto') {
          const startW = measureWidth(prev);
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
        applyPillWidth(next, prev === 'ok' || prev === 'busy');
        return;
      }

      if (isPendingState(next)) {
        if (options?.onCancel) button.removeAttribute('aria-disabled');
        else button.setAttribute('aria-disabled', 'true');
        applyPillWidth(next, prev !== next);
        return;
      }

      // 'idle' or 'error'
      button.removeAttribute('aria-disabled');
      applyPillWidth(next, prev === 'busy' || prev === 'ok' || prev === 'confirmed' || isPendingState(prev));
    },
    state: () => current,
    remeasure,
    destroy() {
      clearGrow();
      button.classList.remove('is-down', 'is-grow', 'is-cancel-preview');
      button.removeEventListener('pointerdown', onPointerDown);
      button.removeEventListener('pointerup', clearDown);
      button.removeEventListener('pointerenter', onPointerEnter);
      button.removeEventListener('pointerleave', onPointerLeave);
      button.removeEventListener('pointercancel', onPointerCancel);
      button.removeEventListener('focus', onFocus);
      button.removeEventListener('blur', onBlur);
      button.removeEventListener('click', onClick);
      if (typeof window !== 'undefined') {
        window.removeEventListener('blur', onWindowBlur);
      }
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
