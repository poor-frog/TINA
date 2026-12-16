import assert from 'node:assert/strict';
import { createHoldStopButton, createInviteButton } from './bot-action-controls';

// Minimal DOM & rAF shims for pure Node unit tests (no jsdom needed).
class FakeClassList {
  private set = new Set<string>();
  add(...names: string[]) { names.forEach(n => this.set.add(n)); }
  remove(...names: string[]) { names.forEach(n => this.set.delete(n)); }
  contains(name: string) { return this.set.has(name); }
}

class FakeStyle {
  props = new Map<string, string>();
  setProperty(name: string, value: string) { this.props.set(name, value); }
  getPropertyValue(name: string) { return this.props.get(name) ?? ''; }
  removeProperty(name: string) { this.props.delete(name); }
}

class FakeElement {
  classList = new FakeClassList();
  style = new FakeStyle();
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(e: any) => void>>();
  disabled = false;
  isConnected = true;
  textContent = '';
  offsetWidth = 108;
  children: FakeElement[] = [];
  width = 108;

  constructor(private selectorMap: Record<string, FakeElement[]> = {}) {}

  querySelector<T>(sel: string): T | null {
    return (this.selectorMap[sel]?.[0] as unknown as T) ?? null;
  }
  querySelectorAll<T>(sel: string): T[] {
    return (this.selectorMap[sel] as unknown as T[]) ?? [];
  }
  getBoundingClientRect() { return { width: this.width, height: 36 }; }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  removeAttribute(name: string) { this.attrs.delete(name); }
  addEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter(item => item !== fn));
  }
  emit(type: string, event: any = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
  setPointerCapture() {}
}

// ── 1) Lucian #438 Invite TINA controller ──
{
  const label = new FakeElement();
  label.textContent = 'Invite TINA';
  label.width = 104;
  const btn = new FakeElement({ '.u438-l': [label] });
  let inviteClicks = 0;
  const ctrl = createInviteButton(btn as unknown as HTMLButtonElement, () => { inviteClicks++; });

  // Idle → pointer press & click fires invite callback.
  btn.emit('pointerdown', { button: 0 });
  assert.equal(btn.classList.contains('is-down'), true);
  btn.emit('click');
  assert.equal(inviteClicks, 1);
  assert.equal(btn.classList.contains('is-down'), false);

  // Busy shrinks to 36px circle, sets aria-busy + aria-disabled, blocks duplicate clicks.
  ctrl.setState('busy', 'Invite TINA');
  assert.equal(btn.dataset.s, 'busy');
  assert.equal(btn.style.getPropertyValue('--w'), '36px');
  assert.equal(btn.getAttribute('aria-busy'), 'true');
  assert.equal(btn.getAttribute('aria-disabled'), 'true');
  btn.emit('click');
  assert.equal(inviteClicks, 1);

  // Ok keeps 36px mint circle while clearing aria-busy.
  ctrl.setState('ok', 'Invited · Admit in Meet');
  assert.equal(btn.dataset.s, 'ok');
  assert.equal(btn.style.getPropertyValue('--w'), '36px');
  assert.equal(btn.getAttribute('aria-busy'), null);

  // Confirmed expands to pill width with confirmation copy WITHOUT snapping --w to "auto"
  // and measures untransformed offsetWidth (166) rather than mid-transform rect width (149).
  const wWrites: string[] = [];
  const origSetProp = btn.style.setProperty.bind(btn.style);
  btn.style.setProperty = (name: string, value: string) => {
    if (name === '--w') wWrites.push(value);
    origSetProp(name, value);
  };
  label.offsetWidth = 166;
  label.width = 149; // simulated scale(0.9) getBoundingClientRect()
  ctrl.setState('confirmed', 'Invited · Admit in Meet');
  assert.equal(btn.dataset.s, 'confirmed');
  assert.equal(btn.style.getPropertyValue('--w'), '166px');
  assert.deepEqual(wWrites, ['166px'], 'measureWidth must not snap --w to auto before pill grow');
  assert.equal(label.textContent, 'Invited · Admit in Meet');
  assert.equal(btn.classList.contains('is-grow'), true);

  // Error springs back to clickable "Retry Invite".
  label.offsetWidth = 106;
  label.width = 95;
  ctrl.setState('error', 'Retry Invite');
  assert.equal(btn.dataset.s, 'error');
  assert.equal(btn.getAttribute('aria-disabled'), null);
  assert.equal(label.textContent, 'Retry Invite');
  btn.emit('click');
  assert.equal(inviteClicks, 2);

  ctrl.destroy();
  btn.emit('click');
  assert.equal(inviteClicks, 2);
}

// ── 1b) Lucian #438 pre-active lifecycle ("Joining…" / "Waiting Permission") + Option 2 hover-to-cancel ──
{
  const textNode = new FakeElement();
  textNode.textContent = 'Invite TINA';
  const label = new FakeElement({ '.u438-t': [textNode] });
  label.offsetWidth = 96;
  const cancelOverlay = new FakeElement();
  cancelOverlay.offsetWidth = 112;
  const btn = new FakeElement({ '.u438-l': [label], '.u438-cancel': [cancelOverlay] });
  let inviteClicks = 0;
  let cancelClicks = 0;
  const ctrl = createInviteButton(
    btn as unknown as HTMLButtonElement,
    () => { inviteClicks++; },
    { onCancel: () => { cancelClicks++; } },
  );

  // Simulate user clicking Invite TINA while cursor remains parked over the button.
  btn.emit('pointerenter');
  btn.emit('click');
  assert.equal(inviteClicks, 1);

  ctrl.setState('busy', 'Invite TINA');
  assert.equal(btn.dataset.s, 'busy');

  // Transition into "Joining…" while pointer is STILL inside: must NOT immediately flash red Cancel preview,
  // and pill width must use Math.max(labelW, cancelW) = 112px so "Cancel join" never clips.
  ctrl.setState('joining', 'Joining…');
  assert.equal(btn.dataset.s, 'joining');
  assert.equal(textNode.textContent, 'Joining…');
  assert.equal(btn.style.getPropertyValue('--w'), '112px');
  assert.equal(btn.classList.contains('is-cancel-preview'), false,
    'stationary cursor from Invite click must not immediately hide Joining… behind Cancel join');
  assert.equal(btn.getAttribute('aria-disabled'), null);

  // Transition to "Waiting Permission" (wider than Cancel join → expands to 156px).
  label.offsetWidth = 156;
  ctrl.setState('waiting', 'Waiting Permission');
  assert.equal(btn.dataset.s, 'waiting');
  assert.equal(textNode.textContent, 'Waiting Permission');
  assert.equal(btn.style.getPropertyValue('--w'), '156px');
  assert.equal(btn.classList.contains('is-cancel-preview'), false);

  // Moving cursor away arms hover-to-cancel; hovering back activates cancel preview WITHOUT shrinking --w.
  btn.emit('pointerleave');
  assert.equal(btn.classList.contains('is-cancel-preview'), false);
  btn.emit('pointerenter');
  assert.equal(btn.classList.contains('is-cancel-preview'), true);
  assert.equal(btn.style.getPropertyValue('--w'), '156px', 'hover cancel preview must never shrink pill width');

  // Clicking while in waiting dispatches onCancel (NOT onInvite).
  btn.emit('click');
  assert.equal(cancelClicks, 1);
  assert.equal(inviteClicks, 1);

  // pointercancel clears sticky hover preview cleanly.
  btn.emit('pointercancel');
  assert.equal(btn.classList.contains('is-cancel-preview'), false);

  // Touch pointerenter must NEVER activate sticky hover cancel preview.
  btn.emit('pointerenter', { pointerType: 'touch' });
  assert.equal(btn.classList.contains('is-cancel-preview'), false,
    'touch pointerenter must not trigger sticky hover cancel preview');

  // Mouse pointerenter activates cancel preview; window.blur (e.g. clicking outside Meet iframe) clears it.
  const winListeners = new Map<string, Array<(e: any) => void>>();
  const prevWin = (globalThis as any).window;
  (globalThis as any).window = {
    addEventListener(type: string, fn: (e: any) => void) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: any) => void) {
      const list = winListeners.get(type) ?? [];
      winListeners.set(type, list.filter(item => item !== fn));
    },
  };
  try {
    const btn2 = new FakeElement({ '.u438-l': [label], '.u438-cancel': [cancelOverlay] });
    (btn2 as any).matches = (sel: string) => sel === ':focus-visible';
    const ctrl2 = createInviteButton(btn2 as unknown as HTMLButtonElement, () => {}, { onCancel: () => {} });
    ctrl2.setState('waiting', 'Waiting Permission');
    btn2.emit('pointerenter', { pointerType: 'mouse' });
    assert.equal(btn2.classList.contains('is-cancel-preview'), true);
    for (const fn of [...(winListeners.get('blur') ?? [])]) fn({});
    assert.equal(btn2.classList.contains('is-cancel-preview'), false,
      'iframe window.blur must clear stuck hover cancel preview');
    // Keyboard focus after blur activates cancel preview; blur clears it.
    btn2.emit('focus');
    assert.equal(btn2.classList.contains('is-cancel-preview'), true);
    btn2.emit('blur');
    assert.equal(btn2.classList.contains('is-cancel-preview'), false);
    ctrl2.destroy();
    assert.equal((winListeners.get('blur') ?? []).length, 0, 'destroy() must remove window blur listener');
  } finally {
    if (prevWin === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWin;
  }

  // Transitioning to ok (bot admitted) clears cancel preview cleanly.
  ctrl.setState('ok', 'Joined');
  assert.equal(btn.classList.contains('is-cancel-preview'), false);
  assert.equal(btn.style.getPropertyValue('--w'), '36px');
  btn.emit('click');
  assert.equal(cancelClicks, 1);

  ctrl.destroy();
}

// ── 2) Lucian #003 Hold to stop controller ──
{
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  (globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextId++;
    frames.set(id, cb);
    return id;
  };
  (globalThis as any).cancelAnimationFrame = (id: number) => { frames.delete(id); };
  const stepFrame = (ts: number) => {
    const entries = [...frames.entries()];
    frames.clear();
    for (const [, cb] of entries) cb(ts);
  };

  const txt1 = new FakeElement();
  const txt2 = new FakeElement();
  const btn = new FakeElement({ '.u003-txt': [txt1, txt2] });
  let completed = 0;
  const earlyReleases: Array<'pointer' | 'keyboard'> = [];
  const ctrl = createHoldStopButton(btn as unknown as HTMLButtonElement, {
    holdMs: 800,
    onComplete: () => { completed++; },
    onEarlyRelease: (src) => { earlyReleases.push(src); },
  });

  // Short pointer click cancels cleanly and emits pointer early-release hint.
  btn.emit('pointerdown', { button: 0, pointerId: 1 });
  assert.equal(btn.classList.contains('is-holding'), true);
  stepFrame(100);
  stepFrame(180);
  assert.ok(Number(btn.style.getPropertyValue('--p')) > 0);
  btn.emit('pointerup', {});
  assert.equal(completed, 0);
  assert.deepEqual(earlyReleases, ['pointer']);
  assert.equal(btn.classList.contains('is-holding'), false);
  // Redundant setPending(false) from live render polls must NOT abort the drain animation!
  const beforePollP = Number(btn.style.getPropertyValue('--p'));
  assert.ok(beforePollP > 0);
  ctrl.setPending(false, 'Hold to stop');
  assert.equal(Number(btn.style.getPropertyValue('--p')), beforePollP);
  assert.ok(frames.size > 0, 'drain rAF must stay scheduled after redundant setPending(false)');
  // Drain back to 0.
  for (let t = 260; t <= 900; t += 80) stepFrame(t);
  assert.equal(Number(btn.style.getPropertyValue('--p')), 0);

  // Full 800ms hold completes and triggers stop once.
  btn.emit('pointerdown', { button: 0, pointerId: 2 });
  for (let t = 1000; t <= 2000 && completed === 0; t += 80) stepFrame(t);
  assert.equal(completed, 1);
  assert.equal(btn.classList.contains('is-holding'), false);

  // Pending locks fill to 1 and updates both dual-layer labels.
  ctrl.setPending(true, 'Đang dừng…');
  assert.equal(btn.style.getPropertyValue('--p'), '1.0000');
  assert.equal(txt1.textContent, 'Đang dừng…');
  assert.equal(txt2.textContent, 'Đang dừng…');
  assert.equal(btn.getAttribute('aria-busy'), 'true');

  // Reset returns to clean state; keyboard quick tap emits keyboard fallback.
  ctrl.reset();
  assert.equal(btn.style.getPropertyValue('--p'), '0.0000');
  let prevented = false;
  btn.emit('keydown', { key: 'Enter', repeat: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  btn.emit('keyup', { key: 'Enter' });
  assert.deepEqual(earlyReleases, ['pointer', 'keyboard']);

  // Keyboard full Space hold triggers stop directly.
  for (let t = 2100; t <= 2600; t += 80) stepFrame(t);
  btn.emit('keydown', { key: ' ', repeat: false, preventDefault() {} });
  for (let t = 3000; t <= 4200 && completed === 1; t += 80) stepFrame(t);
  assert.equal(completed, 2);

  // Bare synthetic/AT click (without pointerdown/keydown) opens accessible keyboard fallback.
  ctrl.reset();
  let clickPrevented = false;
  btn.emit('click', { preventDefault() { clickPrevented = true; } });
  assert.equal(clickPrevented, true);
  assert.deepEqual(earlyReleases, ['pointer', 'keyboard', 'keyboard']);

  // Click immediately following a pointer release is suppressed so it never double-fires fallback.
  btn.emit('pointerdown', { button: 0, pointerId: 3 });
  stepFrame(4300);
  btn.emit('pointerup', {});
  btn.emit('click', { preventDefault() {} });
  assert.deepEqual(earlyReleases, ['pointer', 'keyboard', 'keyboard', 'pointer']);

  ctrl.destroy();
}

console.log('✅ bot-action-controls (#438 + #003): all assertions passed');
