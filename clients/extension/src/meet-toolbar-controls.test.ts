import assert from 'node:assert/strict';
import { createAccountMenu, createCopyNotesButton, createLanguageListbox } from './meet-toolbar-controls';
import { createTranscriptFeed } from './transcript-feed';
import type { TranscriptLanguage } from './translation';

class FakeClassList {
  private set = new Set<string>();
  add(...names: string[]) { names.forEach(n => this.set.add(n)); }
  remove(...names: string[]) { names.forEach(n => this.set.delete(n)); }
  contains(name: string) { return this.set.has(name); }
  setFromString(raw: string) {
    this.set.clear();
    for (const part of raw.trim().split(/\s+/)) if (part) this.set.add(part);
  }
}

class FakeStyle {
  props = new Map<string, string>();
  setProperty(name: string, value: string) { this.props.set(name, value); }
  getPropertyValue(name: string) { return this.props.get(name) ?? ''; }
  removeProperty(name: string) { this.props.delete(name); }
}

class FakeNode {
  tagName: string;
  id = '';
  type = '';
  title = '';
  disabled = false;
  hidden = false;
  tabIndex = 0;
  scrollTop = 0;
  scrollHeight = 200;
  clientHeight = 200;
  offsetWidth = 32;
  dateTime = '';
  lang = '';
  classList = new FakeClassList();
  style = new FakeStyle();
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(e: any) => void>>();
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  private _text = '';
  animateCalls = 0;

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  get className(): string { return ''; }
  set className(value: string) { this.classList.setFromString(value); }

  get textContent(): string {
    return this._text + this.children.map(child => child.textContent).join('');
  }
  set textContent(value: string) {
    this._text = String(value);
    this.replaceChildren();
  }

  get childNodes(): FakeNode[] { return this.children; }
  get lastElementChild(): FakeNode | null { return this.children.at(-1) ?? null; }
  get isConnected(): boolean { return this.parentElement !== null || this.tagName === 'body'; }

  setAttribute(name: string, value: string) {
    if (name === 'class') this.classList.setFromString(value);
    this.attrs.set(name, value);
  }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  removeAttribute(name: string) { this.attrs.delete(name); }

  addEventListener(type: string, fn: (e: any) => void, capture = false) {
    const key = capture ? `${type}:capture` : type;
    const list = this.listeners.get(key) ?? [];
    list.push(fn);
    this.listeners.set(key, list);
  }
  removeEventListener(type: string, fn: (e: any) => void, capture = false) {
    const key = capture ? `${type}:capture` : type;
    const list = this.listeners.get(key) ?? [];
    this.listeners.set(key, list.filter(item => item !== fn));
  }
  emit(type: string, event: any = {}) {
    for (const fn of [...(this.listeners.get(`${type}:capture`) ?? [])]) fn(event);
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
  emitCapture(type: string, event: any = {}) {
    for (const fn of [...(this.listeners.get(`${type}:capture`) ?? [])]) fn(event);
  }
  emitBubble(type: string, event: any = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }

  append(...nodes: FakeNode[]) {
    for (const node of nodes) this.insertBefore(node, null);
  }
  insertBefore(node: FakeNode, before: FakeNode | null) {
    node.remove();
    const index = before ? this.children.indexOf(before) : this.children.length;
    this.children.splice(index, 0, node);
    node.parentElement = this;
  }
  remove() {
    if (!this.parentElement) return;
    const list = this.parentElement.children;
    const idx = list.indexOf(this);
    if (idx >= 0) list.splice(idx, 1);
    this.parentElement = null;
  }
  replaceChildren(...nodes: FakeNode[]) {
    for (const child of [...this.children]) child.remove();
    this.append(...nodes);
  }
  contains(node: FakeNode | null): boolean {
    for (let cur = node; cur; cur = cur.parentElement) if (cur === this) return true;
    return false;
  }
  querySelector<T>(selector: string): T | null {
    const all = this.querySelectorAll<T>(selector);
    return all[0] ?? null;
  }
  querySelectorAll<T>(selector: string): T[] {
    const out: FakeNode[] = [];
    const match = (node: FakeNode): boolean => {
      if (selector.startsWith('.')) return node.classList.contains(selector.slice(1));
      return node.tagName === selector.toLowerCase();
    };
    const walk = (node: FakeNode) => {
      for (const child of node.children) {
        if (match(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out as unknown as T[];
  }
  focus() {
    fakeDocument.activeElement = this;
  }
  animate() {
    this.animateCalls++;
    return { cancel() {} };
  }
  getBoundingClientRect() {
    return { top: 0, bottom: 24, left: 0, right: 24, width: 24, height: 24 };
  }
}

const docListeners = new Map<string, Array<(e: any) => void>>();
const winListeners = new Map<string, Array<(e: any) => void>>();
const fakeDocument = {
  body: new FakeNode('body'),
  activeElement: null as FakeNode | null,
  hasFocus: () => true,
  createElement: (tag: string) => new FakeNode(tag),
  createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
  getSelection: () => null,
  addEventListener: (type: string, fn: (e: any) => void) => {
    const list = docListeners.get(type) ?? [];
    list.push(fn);
    docListeners.set(type, list);
  },
  removeEventListener: (type: string, fn: (e: any) => void) => {
    const list = docListeners.get(type) ?? [];
    docListeners.set(type, list.filter(item => item !== fn));
  },
  emit: (type: string, event: any) => {
    for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
  },
};

let reducedMotion = false;
const fakeWindow = {
  matchMedia: () => ({ matches: reducedMotion }),
  addEventListener: (type: string, fn: (e: any) => void) => {
    const list = winListeners.get(type) ?? [];
    list.push(fn);
    winListeners.set(type, list);
  },
  removeEventListener: (type: string, fn: (e: any) => void) => {
    const list = winListeners.get(type) ?? [];
    winListeners.set(type, list.filter(item => item !== fn));
  },
  emit: (type: string, event: any = {}) => {
    for (const fn of [...(winListeners.get(type) ?? [])]) fn(event);
  },
};
(globalThis as any).document = fakeDocument;
(globalThis as any).window = fakeWindow;

// ── 1) Lucian #008 Copy notes button ─────────────────────────────────────────────────────────────
{
  const wrap = new FakeNode('span');
  const tip = new FakeNode('span');
  const live = new FakeNode('span');
  tip.textContent = 'stale';
  fakeDocument.body.append(wrap);
  wrap.append(tip, live);

  const ctrl = createCopyNotesButton(
    wrap as unknown as HTMLElement,
    tip as unknown as HTMLElement,
    { durationMs: 30, live: live as unknown as HTMLElement },
  );
  assert.equal(wrap.classList.contains('is-copied'), false);
  assert.equal(tip.textContent, 'Copied', 'visual bubble stays populated to avoid empty flash during fade-out');
  assert.equal(live.textContent, '');

  ctrl.flashCopied();
  assert.equal(wrap.classList.contains('is-copied'), true);
  assert.equal(tip.textContent, 'Copied');
  assert.equal(live.textContent, 'Copied');

  await new Promise(resolve => setTimeout(resolve, 55));
  assert.equal(wrap.classList.contains('is-copied'), false);
  assert.equal(tip.textContent, 'Copied');
  assert.equal(live.textContent, '');

  // Explicit reset cancels active copied state immediately.
  ctrl.flashCopied();
  assert.equal(wrap.classList.contains('is-copied'), true);
  ctrl.reset();
  assert.equal(wrap.classList.contains('is-copied'), false);
  assert.equal(live.textContent, '');
  ctrl.destroy();
  console.log('PASS #008 copy notes controller: flashCopied, static bubble + live region, auto-reset timer, explicit reset');
}

// ── 2) Lucian #031 Custom language listbox ───────────────────────────────────────────────────────
{
  const root = new FakeNode('div');
  const button = new FakeNode('button');
  const flag = new FakeNode('span');
  flag.className = 'u031-flag';
  const valueWrap = new FakeNode('span');
  valueWrap.className = 'u031-v';
  const valueBold = new FakeNode('b');
  valueWrap.append(valueBold);
  button.append(flag, valueWrap);

  const list = new FakeNode('ul');
  list.id = 'languageList';
  const hl = new FakeNode('li');
  hl.className = 'u031-hl';
  list.append(hl);

  root.append(button, list);
  fakeDocument.body.append(root);

  const changed: TranscriptLanguage[] = [];
  const ctrl = createLanguageListbox(
    root as unknown as HTMLElement,
    button as unknown as HTMLButtonElement,
    list as unknown as HTMLUListElement,
    {
      initialValue: 'bilingual',
      onChange: value => changed.push(value),
    },
  );

  assert.equal(ctrl.getValue(), 'bilingual');
  assert.equal(valueBold.textContent, 'VI + EN');
  assert.equal(flag.textContent, 'VI·EN');
  assert.equal(button.getAttribute('aria-label'), 'Ngôn ngữ transcript: VI + EN');
  assert.equal(button.getAttribute('aria-haspopup'), 'listbox');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(button.getAttribute('aria-controls'), 'languageList');

  const options = list.querySelectorAll<FakeNode>('.u031-o');
  assert.equal(options.length, 3);
  assert.equal(options[0].getAttribute('aria-selected'), 'true');
  assert.equal(options[1].getAttribute('aria-selected'), 'false');

  // Clicking/hovering an option while closed must be ignored (no 400ms fade-out click-through).
  options[2].emit('click');
  assert.equal(ctrl.getValue(), 'bilingual');
  assert.deepEqual(changed, []);

  // Open via button click, glide with pointermove, choose via keyboard Enter.
  button.emit('click');
  assert.equal(ctrl.isOpen(), true);
  assert.equal(root.classList.contains('is-open'), true);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(fakeDocument.activeElement, list);
  assert.equal(hl.style.getPropertyValue('--i'), '0');

  options[2].emit('pointermove');
  assert.equal(hl.style.getPropertyValue('--i'), '2');
  assert.equal(list.getAttribute('aria-activedescendant'), 'languageList-2');

  let prevented = false;
  list.emit('keydown', { key: 'ArrowUp', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(hl.style.getPropertyValue('--i'), '1');

  list.emit('keydown', { key: 'Enter', preventDefault() {} });
  assert.equal(ctrl.isOpen(), false);
  assert.equal(ctrl.getValue(), 'vi');
  assert.deepEqual(changed, ['vi']);
  assert.equal(valueBold.textContent, 'Tiếng Việt');
  assert.equal(flag.textContent, 'VI');
  assert.equal(options[1].getAttribute('aria-selected'), 'true');
  assert.equal(fakeDocument.activeElement, button);
  assert.equal(valueWrap.animateCalls, 1);

  // Open via ArrowDown on trigger, typeahead 'e' jumps to English, Space selects.
  button.emit('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(ctrl.isOpen(), true);
  list.emit('keydown', { key: 'e', preventDefault() {} });
  assert.equal(hl.style.getPropertyValue('--i'), '2');
  list.emit('keydown', { key: ' ', preventDefault() {} });
  assert.equal(ctrl.getValue(), 'en');
  assert.deepEqual(changed, ['vi', 'en']);
  assert.equal(valueBold.textContent, 'English');

  // Escape closes without changing value; Home/End clamp cleanly.
  button.emit('click');
  list.emit('keydown', { key: 'Home', preventDefault() {} });
  assert.equal(hl.style.getPropertyValue('--i'), '0');
  list.emit('keydown', { key: 'End', preventDefault() {} });
  assert.equal(hl.style.getPropertyValue('--i'), '2');
  list.emit('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(ctrl.isOpen(), false);
  assert.equal(ctrl.getValue(), 'en');
  assert.equal(fakeDocument.activeElement, button);

  // Outside pointerdown closes open listbox.
  button.emit('click');
  assert.equal(ctrl.isOpen(), true);
  const outside = new FakeNode('div');
  fakeDocument.body.append(outside);
  fakeDocument.emit('pointerdown', { target: outside });
  assert.equal(ctrl.isOpen(), false);

  // Window blur (clicking host Google Meet page outside iframe) closes open listbox.
  button.emit('click');
  assert.equal(ctrl.isOpen(), true);
  fakeWindow.emit('blur');
  assert.equal(ctrl.isOpen(), false);

  // External setValue syncs silently without firing onChange and updates aria-label.
  ctrl.setValue('bilingual');
  assert.equal(ctrl.getValue(), 'bilingual');
  assert.equal(valueBold.textContent, 'VI + EN');
  assert.equal(button.getAttribute('aria-label'), 'Ngôn ngữ transcript: VI + EN');
  assert.deepEqual(changed, ['vi', 'en']);

  // Destroy cleans up document pointerdown & window blur listeners.
  const beforeDestroy = docListeners.get('pointerdown')?.length ?? 0;
  const beforeWinBlur = winListeners.get('blur')?.length ?? 0;
  ctrl.destroy();
  assert.equal(docListeners.get('pointerdown')?.length ?? 0, beforeDestroy - 1);
  assert.equal(winListeners.get('blur')?.length ?? 0, beforeWinBlur - 1);

  // Detached #031 root auto-cleans document pointerdown listener even without explicit destroy().
  const orphanRoot = new FakeNode('div');
  const orphanBtn = new FakeNode('button');
  const orphanList = new FakeNode('ul');
  orphanRoot.append(orphanBtn, orphanList);
  fakeDocument.body.append(orphanRoot);
  createLanguageListbox(
    orphanRoot as unknown as HTMLElement,
    orphanBtn as unknown as HTMLButtonElement,
    orphanList as unknown as HTMLUListElement,
    { initialValue: 'vi', onChange: () => {} },
  );
  const withOrphan = docListeners.get('pointerdown')?.length ?? 0;
  orphanRoot.remove();
  fakeDocument.emit('pointerdown', { target: outside });
  assert.equal(docListeners.get('pointerdown')?.length ?? 0, withOrphan - 1);
  console.log('PASS #031 language listbox: mouse glide, keyboard, typeahead, outside close, external sync, destroy & detach cleanup');
}

// ── 3) Lucian #012 Bookmark ribbon in transcript-feed ────────────────────────────────────────────
{
  const feedEl = new FakeNode('main');
  const turnsEl = new FakeNode('div');
  const latestBtn = new FakeNode('button');
  feedEl.append(turnsEl, latestBtn);
  fakeDocument.body.append(feedEl);

  const feed = createTranscriptFeed(
    feedEl as unknown as HTMLElement,
    turnsEl as unknown as HTMLElement,
    latestBtn as unknown as HTMLButtonElement,
  );

  const pinnedIds = new Set<string>(['seg-prepinned']);
  const busyIds = new Set<string>();
  const segments = [
    {
      segment_id: 'seg-prepinned',
      speaker: 'Minh',
      text: 'Đoạn đã ghim sẵn từ trước.',
      completed: true,
      absolute_start_time: '2026-12-15T09:00:00.000Z',
      absolute_end_time: '2026-12-15T09:00:03.000Z',
    },
    {
      segment_id: 'seg-live',
      speaker: 'Minh',
      text: 'Đoạn mới vừa nói xong.',
      completed: true,
      absolute_start_time: '2026-12-15T09:00:05.000Z',
      absolute_end_time: '2026-12-15T09:00:08.000Z',
    },
  ];
  const pins = {
    available: (s: any) => Boolean(s.segment_id),
    pinned: (id: string) => pinnedIds.has(id),
    busy: (id: string) => busyIds.has(id),
    toggle: (s: any) => {
      if (pinnedIds.has(s.segment_id)) pinnedIds.delete(s.segment_id);
      else pinnedIds.add(s.segment_id);
    },
  };

  feed.render(segments, 'Draft', 'vi', [], false, [], pins);
  const buttons = turnsEl.querySelectorAll<FakeNode>('.note-pin-toggle');
  assert.equal(buttons.length, 2);

  // Verify Lucian #012 structure (ribbon + ring, no confetti .u012-p).
  const [prePinnedBtn, liveBtn] = buttons;
  assert.equal(prePinnedBtn.classList.contains('u012-btn'), true);
  assert.equal(prePinnedBtn.querySelectorAll('.u012-ring').length, 1);
  assert.equal(prePinnedBtn.querySelectorAll('.u012-in').length, 1);
  assert.equal(prePinnedBtn.querySelectorAll('.u012-out').length, 1);
  assert.equal(prePinnedBtn.querySelectorAll('.u012-p').length, 0);

  // Pre-pinned row starts filled (.is-on) WITHOUT bursting on initial load.
  assert.equal(prePinnedBtn.classList.contains('is-on'), true);
  assert.equal(prePinnedBtn.classList.contains('is-burst'), false);
  assert.equal(prePinnedBtn.getAttribute('aria-pressed'), 'true');

  // Unpinned row starts idle; user click transitions false -> true and triggers burst.
  assert.equal(liveBtn.classList.contains('is-on'), false);
  assert.equal(liveBtn.getAttribute('aria-pressed'), 'false');
  liveBtn.emit('click');
  feed.render(segments, 'Draft', 'vi', [], false, [], pins);
  assert.equal(liveBtn.classList.contains('is-on'), true);
  assert.equal(liveBtn.classList.contains('is-burst'), true);
  assert.equal(liveBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(liveBtn.title, 'Bỏ ghim');

  // Clicking again unpins cleanly and clears burst.
  liveBtn.emit('click');
  feed.render(segments, 'Draft', 'vi', [], false, [], pins);
  assert.equal(liveBtn.classList.contains('is-on'), false);
  assert.equal(liveBtn.classList.contains('is-burst'), false);
  assert.equal(liveBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(liveBtn.title, 'Ghim');

  // Reduced motion suppresses burst animation while keeping fill state intact.
  reducedMotion = true;
  liveBtn.emit('click');
  feed.render(segments, 'Draft', 'vi', [], false, [], pins);
  assert.equal(liveBtn.classList.contains('is-on'), true);
  assert.equal(liveBtn.classList.contains('is-burst'), false);

  // Busy pin uses aria-disabled + aria-busy without native disabled (prevents focus drop) and blocks clicks.
  busyIds.add('seg-live');
  feed.render(segments, 'Draft', 'vi', [], false, [], pins);
  assert.equal(liveBtn.disabled, false);
  assert.equal(liveBtn.getAttribute('aria-disabled'), 'true');
  assert.equal(liveBtn.getAttribute('aria-busy'), 'true');
  liveBtn.emit('click');
  feed.render(segments, 'Draft', 'vi', [], false, [], pins);
  assert.equal(liveBtn.getAttribute('aria-pressed'), 'true', 'click while aria-disabled must not toggle pin');
  busyIds.delete('seg-live');

  feed.reset();
  console.log('PASS #012 bookmark ribbon: structure (no confetti), silent initial pin, click burst, unpin, aria-disabled busy, reduced motion');
}

// ── 4) Lucian #408 Account menu ──────────────────────────────────────────────────────────────────
{
  const root = new FakeNode('div');
  const trigger = new FakeNode('button');
  const menu = new FakeNode('div');
  menu.id = 'panelMenu';
  const body = new FakeNode('div');
  body.className = 'u408-body';

  const accountHd = new FakeNode('div');
  accountHd.className = 'u408-hd';
  const openTerminal = new FakeNode('button');
  openTerminal.className = 'u408-it';
  const hiddenItem = new FakeNode('button');
  hiddenItem.className = 'u408-it';
  hiddenItem.hidden = true;
  const askNew = new FakeNode('button');
  askNew.className = 'u408-it';
  askNew.hidden = true;
  const themeSwitch = new FakeNode('button');
  themeSwitch.className = 'u408-it';
  themeSwitch.dataset.keepOpen = 'true';
  const themeLabel = new FakeNode('span');
  themeSwitch.append(themeLabel);
  const sep = new FakeNode('div');
  sep.className = 'u408-hr';
  const signOut = new FakeNode('button');
  signOut.className = 'u408-it is-out';

  body.append(accountHd, openTerminal, hiddenItem, askNew, themeSwitch, sep, signOut);
  menu.append(body);
  root.append(trigger, menu);
  fakeDocument.body.append(root);

  const ctrl = createAccountMenu(
    root as unknown as HTMLElement,
    trigger as unknown as HTMLButtonElement,
    menu as unknown as HTMLElement,
  );

  assert.equal(ctrl.isOpen(), false);
  assert.equal(trigger.getAttribute('aria-haspopup'), 'menu');
  assert.equal(trigger.getAttribute('aria-controls'), 'panelMenu');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  // Dynamic stagger skips hiddenItem so visible items are indexed 0..4 continuously.
  assert.equal(accountHd.style.getPropertyValue('--i'), '0');
  assert.equal(openTerminal.style.getPropertyValue('--i'), '1');
  assert.equal(themeSwitch.style.getPropertyValue('--i'), '2');
  assert.equal(sep.style.getPropertyValue('--i'), '3');
  assert.equal(signOut.style.getPropertyValue('--i'), '4');

  // ArrowDown on trigger opens menu and focuses first visible item.
  trigger.emit('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(ctrl.isOpen(), true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(fakeDocument.activeElement, openTerminal);

  // ArrowDown skips hiddenItem and focuses themeSwitch, then signOut, then wraps to openTerminal.
  menu.emit('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(fakeDocument.activeElement, themeSwitch);
  menu.emit('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(fakeDocument.activeElement, signOut);
  menu.emit('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(fakeDocument.activeElement, openTerminal);
  menu.emit('keydown', { key: 'End', preventDefault() {} });
  assert.equal(fakeDocument.activeElement, signOut);
  menu.emit('keydown', { key: 'Home', preventDefault() {} });
  assert.equal(fakeDocument.activeElement, openTerminal);

  // Clicking data-keep-open item (or its child span) keeps menu open.
  menu.emit('click', { target: themeLabel });
  assert.equal(ctrl.isOpen(), true);

  // Clicking a normal action item closes menu and refocuses trigger.
  menu.emit('click', { target: openTerminal });
  assert.equal(ctrl.isOpen(), false);
  assert.equal(fakeDocument.activeElement, trigger);

  // Keyboard click (detail === 0) opens menu and moves focus to first visible item.
  trigger.emit('click', { detail: 0 });
  assert.equal(ctrl.isOpen(), true);
  assert.equal(fakeDocument.activeElement, openTerminal);
  // Pressing Escape restores focus to trigger.
  let stopped = false;
  menu.emit('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.equal(ctrl.isOpen(), false);
  assert.equal(fakeDocument.activeElement, trigger);

  // Mouse click (detail === 1) opens without forcing focus; Tab on trigger closes menu cleanly.
  trigger.emit('click', { detail: 1 });
  assert.equal(ctrl.isOpen(), true);
  assert.equal(fakeDocument.activeElement, trigger);
  trigger.emit('keydown', { key: 'Tab' });
  assert.equal(ctrl.isOpen(), false);

  // Target handler synchronously disabling item (#signOut) must STILL close menu & refocus trigger.
  trigger.emit('click', { detail: 1 });
  assert.equal(ctrl.isOpen(), true);
  fakeDocument.activeElement = signOut;
  menu.emitCapture('click', { target: signOut });
  signOut.disabled = true; // simulated target-phase #signOut handler
  fakeDocument.activeElement = fakeDocument.body;
  menu.emitBubble('click', { target: signOut });
  assert.equal(ctrl.isOpen(), false, '#signOut disabling itself must not keep menu stuck open');
  assert.equal(fakeDocument.activeElement, trigger);
  signOut.disabled = false;

  // Target handler disabling item AND moving focus externally (#askNewQuestion -> #askQuestion)
  // must close menu WITHOUT stealing focus back to trigger.
  const askTextarea = new FakeNode('textarea');
  fakeDocument.body.append(askTextarea);
  askNew.hidden = false;
  trigger.emit('click', { detail: 1 });
  assert.equal(ctrl.isOpen(), true);
  menu.emitCapture('click', { target: askNew });
  askNew.disabled = true;
  askTextarea.focus();
  menu.emitBubble('click', { target: askNew });
  assert.equal(ctrl.isOpen(), false);
  assert.equal(fakeDocument.activeElement, askTextarea, 'must not hijack focus away from #askQuestion');
  askNew.hidden = true;
  askNew.disabled = false;

  // Clicking non-focusable email drops focus to body; document Escape must still close menu.
  trigger.emit('click', { detail: 1 });
  fakeDocument.activeElement = fakeDocument.body;
  fakeDocument.emit('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(ctrl.isOpen(), false);
  assert.equal(fakeDocument.activeElement, trigger);

  // Window blur (clicking Google Meet outside iframe) closes menu cleanly.
  trigger.emit('click', { detail: 1 });
  assert.equal(ctrl.isOpen(), true);
  fakeWindow.emit('blur');
  assert.equal(ctrl.isOpen(), false);

  // Outside pointerdown closes menu.
  trigger.emit('click', { detail: 1 });
  assert.equal(ctrl.isOpen(), true);
  const outside = new FakeNode('div');
  fakeDocument.body.append(outside);
  fakeDocument.emit('pointerdown', { target: outside });
  assert.equal(ctrl.isOpen(), false);

  // Destroy removes document pointerdown, document keydown, and window blur listeners cleanly.
  const beforePtr = docListeners.get('pointerdown')?.length ?? 0;
  const beforeKey = docListeners.get('keydown')?.length ?? 0;
  const beforeBlur = winListeners.get('blur')?.length ?? 0;
  ctrl.destroy();
  assert.equal(docListeners.get('pointerdown')?.length ?? 0, beforePtr - 1);
  assert.equal(docListeners.get('keydown')?.length ?? 0, beforeKey - 1);
  assert.equal(winListeners.get('blur')?.length ?? 0, beforeBlur - 1);
  console.log('PASS #408 account menu: inner body stagger, signOut/askNew disable-on-click, focus preservation, doc Escape, window blur, destroy');
}
