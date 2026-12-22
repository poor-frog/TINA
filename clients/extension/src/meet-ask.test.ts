import assert from 'node:assert/strict';
import { createMeetAsk } from './meet-ask';

class FakeClassList {
  private set = new Set<string>();
  add(...names: string[]) { names.forEach(n => this.set.add(n)); }
  remove(...names: string[]) { names.forEach(n => this.set.delete(n)); }
  toggle(name: string, force?: boolean) {
    const next = force === undefined ? !this.set.has(name) : force;
    if (next) this.set.add(name);
    else this.set.delete(name);
    return next;
  }
  contains(name: string) { return this.set.has(name); }
}

class FakeElement {
  tagName: string;
  id = '';
  className = '';
  textContent = '';
  value = '';
  type = '';
  title = '';
  innerHTML = '';
  hidden = false;
  open = false;
  inert = false;
  disabled = false;
  checked = false;
  scrollHeight = 48;
  clientHeight = 24;
  scrollTop = 0;
  offsetWidth = 10;
  isConnected = true;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  classList = new FakeClassList();
  onclick: ((ev?: any) => any) | null = null;
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Array<(ev: any) => any>>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get childElementCount() { return this.children.length; }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  append(...nodes: Array<FakeElement | string>) {
    for (const node of nodes) {
      if (typeof node === 'string') {
        this.textContent += node;
      } else {
        node.parentElement = this;
        this.children.push(node);
      }
    }
  }
  prepend(...nodes: Array<FakeElement | string>) {
    for (const node of nodes.reverse()) {
      if (typeof node === 'string') {
        this.textContent = node + this.textContent;
      } else {
        node.parentElement = this;
        this.children.unshift(node);
      }
    }
  }
  replaceChildren(...nodes: Array<FakeElement | string>) {
    for (const old of this.children) markDetached(old);
    this.children = [];
    this.textContent = '';
    this.append(...nodes);
  }
  replaceWith(next: FakeElement) {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) {
      markDetached(this);
      next.parentElement = this.parentElement;
      this.parentElement.children[idx] = next;
    }
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) {
      markDetached(this);
      this.parentElement.children.splice(idx, 1);
    }
    this.parentElement = null;
  }
  addEventListener(type: string, fn: (ev: any) => any) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (ev: any) => any) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    this.listeners.set(type, arr.filter(item => item !== fn));
  }
  dispatch(type: string, ev: any = {}) {
    ev.preventDefault ??= () => {};
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
    if (type === 'click' && this.onclick) this.onclick(ev);
  }
  click() { this.dispatch('click', {}); }
  requestSubmit() { this.dispatch('submit', {}); }
  focus() {}
  select() {}
  animate() { return { onfinish: null as null | (() => void) }; }
  scrollIntoView() {}
  closest(selector: string): FakeElement | null {
    if (selector.startsWith('.')) {
      const cls = selector.slice(1);
      let cur: FakeElement | null = this;
      while (cur) {
        if (cur.className.split(/\s+/).includes(cls)) return cur;
        cur = cur.parentElement;
      }
    }
    return null;
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (matches(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function markDetached(node: FakeElement): void {
  node.isConnected = false;
  for (const child of node.children) markDetached(child);
}

function matches(el: FakeElement, selector: string): boolean {
  if (selector.startsWith('.')) {
    const cls = selector.slice(1);
    return el.className.split(/\s+/).includes(cls) || el.classList.contains(cls);
  }
  if (selector === 'input:checked') return el.tagName === 'INPUT' && el.checked;
  if (selector === 'input') return el.tagName === 'INPUT';
  if (selector === 'button') return el.tagName === 'BUTTON';
  return el.tagName === selector.toUpperCase();
}

const byId = new Map<string, FakeElement>();
const makeEl = (tag: string, id?: string) => {
  const el = new FakeElement(tag);
  if (id) { el.id = id; byId.set(id, el); }
  return el;
};

const form = makeEl('form', 'askForm');
const box = makeEl('div');
const question = makeEl('textarea', 'askQuestion');
const send = makeEl('button', 'askSend');
const reload = makeEl('button', 'askReload');
const status = makeEl('p', 'askStatus');
const feed = makeEl('div', 'askFeed');
const answers = makeEl('div', 'askAnswers');
const welcome = makeEl('div', 'askWelcome');
const prompts = makeEl('div', 'askPrompts');
const catchUpBtn = makeEl('button');
catchUpBtn.dataset.catchUp = 'true';
catchUpBtn.textContent = 'Bắt kịp 60 giây';
const summaryBtn = makeEl('button');
summaryBtn.textContent = 'Tóm tắt đến giờ';
prompts.append(catchUpBtn, summaryBtn);
const documents = makeEl('details', 'askDocuments');
const choices = makeEl('div', 'askDocumentChoices');
const newQuestion = makeEl('button', 'askNewQuestion');
const ambientGlow = makeEl('div', 'askAmbientGlow');
ambientGlow.dataset.mode = 'idle';
box.append(question, send);
form.append(box);
feed.append(welcome, answers, status, reload);

const copiedValues: string[] = [];
const prevGlobals = {
  document: (globalThis as any).document,
  window: (globalThis as any).window,
  matchMedia: (globalThis as any).matchMedia,
  getComputedStyle: (globalThis as any).getComputedStyle,
  fetch: globalThis.fetch,
  chrome: (globalThis as any).chrome,
  navigator: (globalThis as any).navigator,
};

(globalThis as any).document = {
  body: new FakeElement('body'),
  getElementById: (id: string) => byId.get(id) ?? null,
  createElement: (tag: string) => new FakeElement(tag),
  createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
  querySelectorAll: (sel: string) => sel === '#askPrompts button' ? prompts.children : [],
};
(globalThis as any).window = { innerHeight: 640 };
(globalThis as any).matchMedia = () => ({ matches: true });
(globalThis as any).getComputedStyle = () => ({ maxHeight: '96px' });
(globalThis as any).chrome = {
  runtime: { sendMessage: async () => ({ ok: true, token: 'test-token' }) },
};
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { clipboard: { writeText: async (text: string) => { copiedValues.push(text); } } },
});

const gw = 'http://127.0.0.1:28056';
const config = {
  botGatewayUrl: gw,
  account: { id: '2', email: 'u@example.test', key: 'a'.repeat(43), gateway: gw, terminal: 'http://127.0.0.1:23000' },
};

const flush = () => new Promise<void>(r => setTimeout(r, 15));

const requests: Array<{ url: string; body?: any }> = [];
let getCalls = 0;
let hangAsk = false;
let catchUpEmpty409 = false;
let askAbortSeen = false;
let jumped: string[] = [];

const sampleAnswer = {
  id: 'a'.repeat(32),
  question: 'Bắt kịp 60 giây',
  claims: [
    { text: 'Chốt dời lịch sang thứ 5.', source_ids: ['s1', 's2'] },
    { text: 'An phụ trách gửi slide.', source_ids: ['s1'] },
  ],
  sources: [
    { id: 's1', kind: 'transcript', segment_id: 'seg-1', speaker_name: 'An', start_ms: 12_000, quote: 'Thứ 5 nhé.' },
    { id: 's2', kind: 'document', path: 'wiki/plan.md', quote: 'Lịch phát hành' },
  ],
  stale: false,
  saved_path: null,
  catch_up_window: { start_ms: 1700000000000, end_ms: 1700000060000, confirmed_through_ms: 1700000055000, boundary_omitted: false },
};

globalThis.fetch = (async (url: any, init: RequestInit = {}) => {
  const parsedBody = init.body ? JSON.parse(String(init.body)) : undefined;
  requests.push({ url: String(url), body: parsedBody });
  if (String(url).includes('/meeting-knowledge/') && !String(url).endsWith('/ask')) {
    getCalls++;
    return Response.json({ answers: [], documents: [], segment_count: getCalls === 1 ? 0 : 3 });
  }
  if (String(url).endsWith('/ask')) {
    if (catchUpEmpty409) {
      return Response.json({ detail: { code: 'catch_up_no_transcript' } }, { status: 409 });
    }
    if (hangAsk) {
      return await new Promise<Response>((_res, reject) => {
        init.signal?.addEventListener('abort', () => {
          askAbortSeen = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    return Response.json(sampleAnswer);
  }
  return Response.json({});
}) as typeof fetch;

try {
  const ask = createMeetAsk({
    onJumpToSegment: (segId) => { jumped.push(segId); },
  });
  ask.open(config, 7);
  await flush();
  assert.equal(getCalls, 1);
  assert.equal(status.textContent, 'Đang chờ transcript đã xác nhận.');
  // P2.4: Catch Up button is disabled while segment_count === 0.
  assert.equal(catchUpBtn.disabled, true);
  assert.equal(catchUpBtn.title, 'Chờ transcript đã xác nhận.');

  // #5: non-destructive auto-refresh once confirmed segments arrive while segment_count was 0.
  ask.onConfirmedTranscript();
  await flush();
  assert.equal(getCalls, 2);
  assert.equal(status.textContent, '');
  assert.equal(ambientGlow.dataset.mode, 'idle');
  assert.equal(ambientGlow.dataset.active, undefined);
  assert.equal(catchUpBtn.disabled, false);
  assert.equal(catchUpBtn.getAttribute('title'), null);
  // Once segment_count > 0, calling again must NOT spam GET.
  ask.onConfirmedTranscript();
  await flush();
  assert.equal(getCalls, 2);

  // P2.3: textarea auto-grows cleanly up to computed CSS maxHeight (96px) and resets on empty.
  question.value = 'dòng 1\ndòng 2';
  question.scrollHeight = 140;
  question.dispatch('input', {});
  assert.equal(question.style.height, '96px');
  question.value = '';
  question.dispatch('input', {});
  assert.equal(question.style.height, '');

  // P2.4: 409 catch_up_no_transcript does not force Reload button visible.
  catchUpEmpty409 = true;
  catchUpBtn.click();
  await flush();
  assert.equal(reload.hidden, true);
  assert.ok(answers.querySelector('.ask-failed'), 'failed card shown for empty catch-up window');
  catchUpEmpty409 = false;

  // #2: Stop button cancels an in-flight /ask request and exposes Retry button on the stopped card.
  hangAsk = true;
  catchUpBtn.click();
  await flush();
  assert.equal(ambientGlow.dataset.mode, 'quiet');
  assert.equal(ambientGlow.dataset.active, 'true');
  assert.equal(send.dataset.mode, 'stop');
  assert.equal(send.disabled, false);
  send.click();
  await flush();
  assert.equal(askAbortSeen, true);
  assert.equal(ambientGlow.dataset.mode, 'quiet');
  assert.equal(ambientGlow.dataset.active, undefined);
  assert.equal(send.dataset.mode, 'send');
  const retryBtn = answers.querySelector('.ask-retry-btn');
  assert.ok(retryBtn, 'stopped card should offer inline Retry');

  // #2 + #4 + #5: Retry re-submits catch_up: true, renders deduped SourcesBar (2 nguồn), Copy, Save Wiki & Xem ↗.
  hangAsk = false;
  retryBtn!.click();
  await flush();
  const lastAsk = requests.filter(r => r.url.endsWith('/ask')).at(-1);
  assert.deepEqual(lastAsk?.body, { question: 'Bắt kịp 60 giây', catch_up: true });
  const toggle = answers.querySelector('.ask-sources-toggle');
  assert.ok(toggle?.textContent.includes('2 nguồn'), `expected 2 nguồn toggle, got ${toggle?.textContent}`);
  assert.equal(answers.querySelectorAll('.ask-cite-chip').length, 3, 'two claims citing [1],[2] and [1]');

  // P1.2: drawer starts inert with aria-controls wired; toggling open removes inert.
  const drawer = answers.querySelector('.ask-sources-drawer')!;
  assert.ok(drawer.id && toggle!.getAttribute('aria-controls') === drawer.id);
  assert.equal(drawer.inert, true);
  assert.equal(drawer.getAttribute('aria-hidden'), 'true');
  toggle!.click();
  assert.equal(toggle!.getAttribute('aria-expanded'), 'true');
  assert.equal(drawer.inert, false);
  assert.equal(drawer.getAttribute('aria-hidden'), 'false');
  assert.ok(drawer.classList.contains('is-open'));
  const jumpBtn = answers.querySelector('.ask-source-jump');
  assert.ok(jumpBtn, 'transcript source should expose Xem ↗ jump button');
  jumpBtn!.click();
  assert.deepEqual(jumped, ['seg-1']);

  // Copy action copies joined claim text and uses DOM SVG nodes (zero innerHTML).
  const copyBtn = answers.querySelectorAll('.ask-action-btn').find(b => b.getAttribute('aria-label') === 'Sao chép câu trả lời');
  assert.ok(copyBtn);
  copyBtn!.click();
  await flush();
  assert.equal(copiedValues[0], 'Chốt dời lịch sang thứ 5.\n\nAn phụ trách gửi slide.');
  assert.equal(copyBtn!.querySelector('svg')!.innerHTML, '');

  // P1.1: non-destructive refreshSources() keeps existing answers/failed cards intact when segment_count was 0.
  getCalls = 0;
  ask.reset();
  ask.open(config, 8);
  await flush();
  const prevAnswer = answers.querySelector('.ask-answer');
  assert.equal(prevAnswer, null);
  question.value = 'Câu hỏi lỗi';
  question.dispatch('input', {});
  catchUpEmpty409 = true;
  form.requestSubmit();
  await flush();
  assert.ok(answers.querySelector('.ask-failed'));
  const beforeRefreshGets = getCalls;
  ask.onConfirmedTranscript();
  await flush();
  assert.equal(getCalls, beforeRefreshGets + 1, 'refreshSources should call GET once');
  assert.ok(answers.querySelector('.ask-failed'), 'auto refresh must not wipe failed/stopped card');
  catchUpEmpty409 = false;

  // Reset clears cleanly.
  ask.reset();
  assert.equal(answers.childElementCount, 0);
  assert.equal(ambientGlow.dataset.mode, 'idle');
  assert.equal(ambientGlow.dataset.active, undefined);
  console.log('✅ meet-ask (Stop, Copy, Retry, auto-grow, SourcesBar + inert/Jump, Catch Up, auto-refresh, ambient glow): all assertions passed');
} finally {
  (globalThis as any).document = prevGlobals.document;
  (globalThis as any).window = prevGlobals.window;
  (globalThis as any).matchMedia = prevGlobals.matchMedia;
  (globalThis as any).getComputedStyle = prevGlobals.getComputedStyle;
  globalThis.fetch = prevGlobals.fetch;
  (globalThis as any).chrome = prevGlobals.chrome;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevGlobals.navigator });
}
