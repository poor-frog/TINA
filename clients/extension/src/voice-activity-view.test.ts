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

// ── 2) DOM, Canvas 2D dot-sphere & rAF lifecycle verification ──
const drawnArcs: Array<{ x: number; y: number; r: number }> = [];
let clearCount = 0;
const fakeCtx = {
  fillStyle: '',
  setTransform() {},
  clearRect() { clearCount += 1; drawnArcs.length = 0; },
  createRadialGradient() { return { addColorStop() {} }; },
  beginPath() {},
  arc(x: number, y: number, r: number) { drawnArcs.push({ x, y, r }); },
  fill() {},
};

class MiniNode {
  className = '';
  hidden = false;
  isConnected = true;
  title = '';
  textContent = '';
  width = 0;
  height = 0;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: MiniNode[] = [];
  rects: Array<{ width: number; height: number }> = [{ width: 120, height: 36 }];
  constructor(public tag: string) {}
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  getClientRects() { return this.rects; }
  getContext(id: string) { return id === '2d' ? fakeCtx : null; }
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
  devicePixelRatio: 2,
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
  documentElement: { getAttribute: () => 'dark' },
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
assert.equal(root.children[0].children[0].tag, 'canvas');
assert.equal(root.children[0].children[0].width, 56); // 28px * native 2x DPR (no non-integer blur)
assert.equal(root.dataset.canvas, undefined);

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

// LISTENING → idle breathing dot-sphere orb, no sheen, rAF active.
view.update(baseStatus('LISTENING'));
assert.equal(root.hidden, false);
assert.equal(root.dataset.phase, 'LISTENING');
assert.equal(root.dataset.s, 'idle');
assert.equal(root.dataset.sheen, 'false');
assert.equal(rafPending, 1);

// CAPTURING → sound-spike listening orb (`listen`), no sheen.
view.update(baseStatus('CAPTURING'));
assert.equal(root.dataset.phase, 'CAPTURING');
assert.equal(root.dataset.s, 'listen');
assert.equal(root.dataset.sheen, 'false');

// THINKING + progress sub-stage → spinning orbital ring (`think`) + #453 sheen active + sub-stage label.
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

// SPEAKING → pole-to-pole wave orb (`speak`), sheen off.
view.update(baseStatus('SPEAKING'));
assert.equal(root.dataset.phase, 'SPEAKING');
assert.equal(root.dataset.s, 'speak');
assert.equal(root.dataset.sheen, 'false');

// ERROR → static crimson dot-sphere (`error`), rAF stops cleanly and paints static frame.
const clearsBeforeError = clearCount;
view.update(baseStatus('ERROR'));
assert.equal(root.dataset.phase, 'ERROR');
assert.equal(root.dataset.s, 'error');
assert.equal(rafPending, 0);
assert.ok(clearCount > clearsBeforeError, 'error state must repaint canvas immediately');
assert.ok(drawnArcs.length >= 104, 'error frame must draw full crisp dot lattice');

// OFF → static muted dot-sphere, rAF stays stopped.
const clearsBeforeMuted = clearCount;
view.update({ available: false, policy: { enabled: false }, runtime: { session_active: true } });
assert.equal(root.dataset.phase, 'OFF');
assert.equal(root.dataset.s, 'muted');
assert.equal(rafPending, 0);
assert.ok(clearCount > clearsBeforeMuted, 'muted state must repaint canvas immediately');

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

// Under prefers-reduced-motion: reduce, repeated update polls must NOT advance dot positions.
reducedMotion = true;
view.update(baseStatus('LISTENING'));
assert.equal(rafPending, 0);
const snapshotBefore = JSON.stringify(drawnArcs);
view.update(baseStatus('LISTENING'));
assert.equal(JSON.stringify(drawnArcs), snapshotBefore, 'reduced-motion polls must not advance orb angle');
reducedMotion = false;

// Destroy cleans up visibilitychange & resize listeners and timers.
view.destroy();
assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0);
assert.equal(winListeners.get('resize')?.size ?? 0, 0);

console.log('✅ voice-activity-view (v2 3D dot-sphere + #453): all assertions passed');
