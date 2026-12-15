import assert from 'node:assert/strict';
import { createVoiceActivity, mapPhaseToOrbState, phaseUsesThinkingSheen } from './voice-activity-view';

// ── 1) Pure state mapping checks for #458 orb & #453 sheen ──
assert.equal(mapPhaseToOrbState('LISTENING'), 'idle');
assert.equal(mapPhaseToOrbState('QUIET'), 'idle');
assert.equal(mapPhaseToOrbState('CAPTURING'), 'listen');
assert.equal(mapPhaseToOrbState('THINKING'), 'think');
assert.equal(mapPhaseToOrbState('STARTING'), 'think');
assert.equal(mapPhaseToOrbState('CHECKING'), 'think');
assert.equal(mapPhaseToOrbState('SPEAKING'), 'speak');
assert.equal(mapPhaseToOrbState('ERROR'), 'error');
assert.equal(mapPhaseToOrbState('OFF'), 'muted');
assert.equal(mapPhaseToOrbState('NO_BOT'), 'muted');
assert.equal(mapPhaseToOrbState('ENDED'), 'muted');
assert.equal(mapPhaseToOrbState('UNAVAILABLE'), 'muted');

assert.equal(phaseUsesThinkingSheen('THINKING'), true);
assert.equal(phaseUsesThinkingSheen('STARTING'), true);
assert.equal(phaseUsesThinkingSheen('CHECKING'), true);
assert.equal(phaseUsesThinkingSheen('LISTENING'), false);
assert.equal(phaseUsesThinkingSheen('CAPTURING'), false);
assert.equal(phaseUsesThinkingSheen('SPEAKING'), false);
assert.equal(phaseUsesThinkingSheen('ERROR'), false);

// ── 2) DOM & rAF lifecycle verification with minimal document shim ──
class MiniNode {
  className = '';
  hidden = false;
  isConnected = true;
  title = '';
  textContent = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: MiniNode[] = [];
  rects: Array<{ width: number; height: number }> = [{ width: 120, height: 36 }];
  constructor(public tag: string) {}
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  getClientRects() { return this.rects; }
  appendChild(c: MiniNode) { this.children.push(c); return c; }
  append(...nodes: MiniNode[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: MiniNode[]) { this.children = [...nodes]; }
}

const docListeners = new Map<string, Set<() => void>>();
const winListeners = new Map<string, Set<() => void>>();
let reducedMotion = false;
const fakeWindow = {
  innerWidth: 375,
  innerHeight: 640,
  matchMedia: () => ({ matches: reducedMotion }),
  addEventListener: (ev: string, fn: () => void) => {
    if (!winListeners.has(ev)) winListeners.set(ev, new Set());
    winListeners.get(ev)!.add(fn);
  },
  removeEventListener: (ev: string, fn: () => void) => { winListeners.get(ev)?.delete(fn); },
  emit: (ev: string) => { for (const fn of [...(winListeners.get(ev) ?? [])]) fn(); },
};
(globalThis as any).window = fakeWindow;
(globalThis as any).document = {
  hidden: false,
  createElement: (tag: string) => new MiniNode(tag),
  addEventListener: (ev: string, fn: () => void) => {
    if (!docListeners.has(ev)) docListeners.set(ev, new Set());
    docListeners.get(ev)!.add(fn);
  },
  removeEventListener: (ev: string, fn: () => void) => { docListeners.get(ev)?.delete(fn); },
};

let rafPending = 0;
const rafMap = new Map<number, FrameRequestCallback>();
let rafSeq = 1;
(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  const id = rafSeq++;
  rafMap.set(id, cb);
  rafPending = rafMap.size;
  return id;
};
(globalThis as any).cancelAnimationFrame = (id: number) => {
  rafMap.delete(id);
  rafPending = rafMap.size;
};

const root = new MiniNode('span');
const view = createVoiceActivity(root as unknown as HTMLElement);
assert.equal(root.className, 'voice-activity u458-mini');
assert.equal(root.hidden, true);
assert.equal(root.children.length, 3); // orbSlot, name, label

const now = Date.now();
const baseStatus = (state: string, extraRuntime: Record<string, unknown> = {}) => ({
  available: true,
  policy: { enabled: true, revision: 1 },
  runtime: {
    session_active: true,
    session_uid: 'sess-1',
    heartbeat_fresh: true,
    state,
    kws: { status: 'ready', observed_at_ms: now },
    ...extraRuntime,
  },
});

// LISTENING → idle breathing orb, no sheen, rAF active.
view.update(baseStatus('LISTENING'));
assert.equal(root.hidden, false);
assert.equal(root.dataset.phase, 'LISTENING');
assert.equal(root.dataset.s, 'idle');
assert.equal(root.dataset.sheen, 'false');
assert.equal(rafPending, 1);

// CAPTURING → ripple orb (`listen`), no sheen.
view.update(baseStatus('CAPTURING'));
assert.equal(root.dataset.phase, 'CAPTURING');
assert.equal(root.dataset.s, 'listen');
assert.equal(root.dataset.sheen, 'false');

// THINKING + progress sub-stage → fast swirl (`think`) + #453 sheen active + sub-stage label.
view.update(baseStatus('THINKING', {
  request_id: 'req-42',
  progress: {
    stage: 'searching_transcript',
    request_id: 'req-42',
    session_uid: 'sess-1',
    revision: 1,
    observed_at_ms: now,
  },
}));
assert.equal(root.dataset.phase, 'THINKING');
assert.equal(root.dataset.s, 'think');
assert.equal(root.dataset.sheen, 'true');
assert.equal(root.children[2].children[0].textContent, 'Đang tìm transcript');

// SPEAKING → rhythmic pulse (`speak`), sheen off.
view.update(baseStatus('SPEAKING'));
assert.equal(root.dataset.phase, 'SPEAKING');
assert.equal(root.dataset.s, 'speak');
assert.equal(root.dataset.sheen, 'false');

// ERROR → static red orb (`error`), rAF stops cleanly and snaps physics 100% to target.
view.update(baseStatus('ERROR'));
assert.equal(root.dataset.phase, 'ERROR');
assert.equal(root.dataset.s, 'error');
assert.equal(rafPending, 0);
assert.equal(root.children[0].children[0].style.opacity, '0.420');
assert.equal(root.children[0].children[2].style.transform, 'scale(0.9600)');

// OFF → static muted orb, rAF stays stopped and snaps glow to exact 0.
view.update({ available: false, policy: { enabled: false }, runtime: { session_active: true } });
assert.equal(root.dataset.phase, 'OFF');
assert.equal(root.dataset.s, 'muted');
assert.equal(rafPending, 0);
assert.equal(root.children[0].children[0].style.opacity, '0.000');
assert.equal(root.children[0].children[2].style.transform, 'scale(0.9400)');

// Closed 1x1 hidden iframe pauses rAF cleanly; reopening restores rAF.
view.update(baseStatus('LISTENING'));
assert.equal(rafPending, 1);
fakeWindow.innerWidth = 1;
fakeWindow.innerHeight = 1;
fakeWindow.emit('resize');
assert.equal(rafPending, 0, 'rAF must pause when iframe is hidden at 1x1');
fakeWindow.innerWidth = 375;
fakeWindow.innerHeight = 640;
fakeWindow.emit('resize');
assert.equal(rafPending, 1, 'rAF must resume when iframe reopens');

// Hidden ancestor (e.g., Side Panel Settings open: getClientRects() empty) pauses rAF.
root.rects = [];
fakeWindow.emit('resize');
assert.equal(rafPending, 0, 'rAF must pause when element has no layout rects');
root.rects = [{ width: 120, height: 36 }];
fakeWindow.emit('resize');
assert.equal(rafPending, 1);

// Under prefers-reduced-motion: reduce, repeated update polls must NOT step/jitter blob angles.
reducedMotion = true;
view.update(baseStatus('LISTENING'));
assert.equal(rafPending, 0);
const blobTransformBefore = root.children[0].children[2].children[0].style.transform;
view.update(baseStatus('LISTENING'));
assert.equal(root.children[0].children[2].children[0].style.transform, blobTransformBefore, 'reduced-motion polls must not advance orb angle');
reducedMotion = false;

// Destroy cleans up visibilitychange & resize listeners and timers.
view.destroy();
assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0);
assert.equal(winListeners.get('resize')?.size ?? 0, 0);

console.log('✅ voice-activity-view (#458 + #453): all assertions passed');
