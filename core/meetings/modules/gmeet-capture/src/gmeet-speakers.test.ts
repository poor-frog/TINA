/**
 * gmeet-capture L2 (speakers) — the PURE glow→hint logic, no browser. Drives the
 * real createGmeetSpeakers against an in-memory DOM shim + a manual interval, and
 * pins the attribution rules: a newly-lit named non-self tile emits a SPEAKER_START
 * hint, going quiet emits SPEAKER_END, the self tile (data-self-name) never emits,
 * and junk names are filtered. The DOM scraping itself is live-validated; this
 * pins the hint-edge logic that has no business touching a page.
 * Run: npx tsx src/gmeet-speakers.test.ts   (the package's `npm test` chains both)
 */
import { createGmeetSpeakers, validGmeetAvatarUrl } from './gmeet-speakers.js';

let failed = 0;
const check = (name: string, cond: boolean) => { console.log(`  ${cond ? '✅' : '❌'} ${name}`); if (!cond) failed++; };

// ── Minimal in-memory DOM shim (tag, .class, #id, [attr], [attr*="v"], comma
//    lists) + hasAttribute + CSS.escape — no jsdom dependency ──────────────────
type Cond = (el: FakeEl) => boolean;
function simple(sel: string): Cond {
  sel = sel.trim();
  const attr = sel.match(/^\[([a-zA-Z0-9_-]+)(?:([*^]?=)"?([^"\]]*)"?)?\]$/);
  if (attr) {
    const [, name, op, val] = attr;
    return (el) => { const v = el.getAttribute(name); if (v == null) return false; if (!op) return true;
      if (op === '=') return v === val; if (op === '*=') return v.includes(val); if (op === '^=') return v.startsWith(val); return false; };
  }
  if (sel.startsWith('.')) { const c = sel.slice(1); return (el) => el.classList.contains(c); }
  if (sel.startsWith('#')) { const id = sel.slice(1); return (el) => el.getAttribute('id') === id; }
  if (sel === '*') return () => true;
  const tag = sel.toLowerCase();
  return (el) => el.tag === tag;
}
function compound(sel: string): Cond { const parts = sel.match(/(\[[^\]]*\]|[.#]?[a-zA-Z0-9_*-]+)/g) || [sel]; const cs = parts.map(simple); return (el) => cs.every((c) => c(el)); }
function compile(selector: string): Cond { const gs = selector.split(',').map((s) => compound(s.trim())); return (el) => gs.some((g) => g(el)); }

class FakeEl {
  tag: string; attrs: Record<string, string>; ownText: string; kids: FakeEl[]; parentElement: FakeEl | null = null;
  constructor(tag: string, attrs: Record<string, string> = {}, kids: FakeEl[] = [], text = '') {
    this.tag = tag.toLowerCase(); this.attrs = attrs; this.kids = kids; this.ownText = text;
    for (const k of kids) k.parentElement = this;
  }
  get tagName(): string { return this.tag.toUpperCase(); }
  get textContent(): string { let s = this.ownText; for (const k of this.kids) s += k.textContent; return s; }
  getAttribute(n: string): string | null { return n in this.attrs ? this.attrs[n] : null; }
  hasAttribute(n: string): boolean { return n in this.attrs; }
  get classList() { const s = new Set((this.attrs['class'] || '').split(/\s+/).filter(Boolean)); return { contains: (c: string) => s.has(c) }; }
  get src(): string { return this.attrs['src'] || ''; }
  get currentSrc(): string { return this.attrs['currentSrc'] || this.attrs['src'] || ''; }
  getClientRects(): any[] { return this.attrs['data-hidden'] === '1' ? [] : [1]; }
  private desc(): FakeEl[] { const out: FakeEl[] = []; const w = (e: FakeEl) => { for (const k of e.kids) { out.push(k); w(k); } }; w(this); return out; }
  querySelector(sel: string): FakeEl | null { const c = compile(sel); for (const d of this.desc()) if (c(d)) return d; return null; }
  querySelectorAll(sel: string): FakeEl[] { const c = compile(sel); return this.desc().filter(c); }
  closest(sel: string): FakeEl | null { const c = compile(sel); let cur: FakeEl | null = this; while (cur) { if (c(cur)) return cur; cur = cur.parentElement; } return null; }
}
const e = (tag: string, attrs: Record<string, string> = {}, kids: FakeEl[] = []) => new FakeEl(tag, attrs, kids);
const t = (tag: string, text: string, attrs: Record<string, string> = {}) => new FakeEl(tag, attrs, [], text);
function makeDocument(root: FakeEl) {
  const all = () => { const out: FakeEl[] = [root]; const w = (el: FakeEl) => { for (const k of el.kids) { out.push(k); w(k); } }; w(root); return out; };
  return { body: root, querySelector: (s: string) => all().find(compile(s)) || null, querySelectorAll: (s: string) => all().filter(compile(s)) };
}

const g = globalThis as any;
let intervalCb: (() => void) | null = null;
g.CSS = { escape: (s: string) => s };
g.setInterval = (cb: () => void) => { intervalCb = cb; return 1 as any; };
g.clearInterval = () => {};
const setDoc = (root: FakeEl) => { g.document = makeDocument(root); };
const tick = () => intervalCb?.();

// A participant tile: data-participant-id + a name span; `speaking` adds a known
// glow class; `self` marks it with Meet's data-self-name structural marker.
const tile = (id: string, name: string, opts: { speaking?: boolean; self?: boolean } = {}) => {
  const attrs: Record<string, string> = { 'data-participant-id': id };
  if (opts.speaking) attrs['class'] = 'Oaajhc';                 // a KNOWN_SPEAKING_CLASS
  if (opts.self) attrs['data-self-name'] = name;
  return e('div', attrs, [ t('span', name, { class: 'notranslate' }) ]);
};

// ── newly-lit named non-self tile → SPEAKER_START; quiet → SPEAKER_END ─────────
{
  const hints: { name: string; isEnd: boolean }[] = [];
  setDoc(e('body', {}, [ tile('p1', 'Alice', { speaking: true }), tile('p2', 'Bob') ]));
  const sp = createGmeetSpeakers({ pollMs: 10, onSpeaking: (name, isEnd) => hints.push({ name, isEnd }) });
  tick();                                            // Alice lit → START
  check('lit named tile emits a START hint', hints.some((h) => h.name === 'Alice' && !h.isEnd));
  check('only Alice is lit (Bob silent → no hint)', !hints.some((h) => h.name === 'Bob'));
  check('litNames() reports Alice', sp.litNames().includes('Alice'));
  setDoc(e('body', {}, [ tile('p1', 'Alice'), tile('p2', 'Bob') ]));   // Alice goes quiet
  tick();
  check('going quiet emits an END hint', hints.some((h) => h.name === 'Alice' && h.isEnd));
  check('litNames() now empty', sp.litNames().length === 0);
  sp.destroy();
}
{
  // The self tile (data-self-name) never emits a hint, even while glowing.
  const hints: { name: string }[] = [];
  setDoc(e('body', {}, [ tile('me', 'Host', { speaking: true, self: true }), tile('p2', 'Carol', { speaking: true }) ]));
  const sp = createGmeetSpeakers({ pollMs: 10, onSpeaking: (name) => hints.push({ name }) });
  tick();
  check('self tile never emits', !hints.some((h) => h.name === 'Host'));
  check('a non-self glowing tile still emits', hints.some((h) => h.name === 'Carol'));
  sp.destroy();
}
{
  // Junk names ("Google Participant (…", caption phrases) are filtered out.
  const hints: { name: string }[] = [];
  const junk = e('div', { 'data-participant-id': 'j1', class: 'Oaajhc' }, [ t('span', 'Google Participant (guest)', { class: 'notranslate' }) ]);
  setDoc(e('body', {}, [ junk ]));
  const sp = createGmeetSpeakers({ pollMs: 10, onSpeaking: (name) => hints.push({ name }) });
  tick();
  check('junk participant name is filtered (no hint)', hints.length === 0);
  sp.destroy();
}

{
  setDoc(e('body', {}, [tile('p1','Alice',{speaking:true}),tile('p2','Bob')]));
  const sp=createGmeetSpeakers({pollMs:10});tick();
  check('a unique observed Meet name exposes its stable participant ID',sp.participantForName('Alice')==='p1');
  setDoc(e('body', {}, [tile('p1','Alice',{speaking:true}),tile('p2','Alice')]));tick();
  check('duplicate display names never guess a participant ID',sp.participantForName('Alice')===undefined);
  sp.destroy();
}

// ── opts.selfName backstop when data-self-name transiently drops ────────────────
{
  const hints: { name: string; isEnd: boolean }[] = [];
  setDoc(e('body', {}, [
    tile('bot-tile', 'TINA Bot', { speaking: true }), // no data-self-name attribute!
    tile('p1', 'JKY LEE', { speaking: true }),
  ]));
  const sp = createGmeetSpeakers({ pollMs: 10, selfName: 'TINA Bot', onSpeaking: (name, isEnd) => hints.push({ name, isEnd }) });
  tick();
  check('selfName excludes bot tile even without data-self-name', !sp.litNames().includes('TINA Bot'));
  check('remote speaker still wins uncontested when bot tile glows', sp.litNames().length === 1 && sp.litNames()[0] === 'JKY LEE');
  check('resolvedSpeaker reports glow with participantId', sp.resolvedSpeaker()?.via === 'glow' && sp.resolvedSpeaker()?.participantId === 'p1');
  sp.destroy();
}

// ── [data-audio-level] semantic speaking indicator + fallback name selector ────
{
  const tileNoClass = e('div', { 'data-participant-id': 'spaces/x/devices/348', 'data-audio-level': '0.42' }, [
    t('div', 'JKY LEE', { class: 'zWGUib' }),
  ]);
  setDoc(e('body', {}, [tileNoClass]));
  const sp = createGmeetSpeakers({ pollMs: 10 });
  tick();
  check('data-audio-level > 0 detects speaking without obfuscated CSS classes', sp.litNames().length === 1 && sp.litNames()[0] === 'JKY LEE');
  check('fallback name selector .zWGUib resolves participantId', sp.participantForName('JKY LEE') === 'spaces/x/devices/348');
  sp.destroy();
}

// ── presentation tile normalization + sole-participant fallback + linger/overlap ─
{
  let clock = 10000;
  const effectsPhantom = e('div', { 'data-participant-id': 'effects-1', 'aria-label': 'Backgrounds and effects' }, []);
  const selfTile = tile('bot-self', 'TINA Bot', { self: true });
  const userTile = tile('spaces/x/devices/348', 'JKY LEE');
  const presentTile = e('div', { 'data-participant-id': 'spaces/x/devices/348/presentation' }, [
    t('span', 'JKY LEE (Presenting)', { class: 'notranslate' }),
  ]);
  setDoc(e('body', {}, [effectsPhantom, selfTile, userTile, presentTile]));
  const sp = createGmeetSpeakers({ pollMs: 10, lingerMs: 600, now: () => clock });
  tick();
  check('camera + presenting tile for same person preserves canonical participantId', sp.participantForName('JKY LEE') === 'spaces/x/devices/348');
  const sole = sp.resolvedSpeaker(clock);
  check('1-on-1 room falls back to sole-participant when glow classes miss (Meeting #36 regression)',
    sole?.name === 'JKY LEE' && sole?.participantId === 'spaces/x/devices/348' && sole?.via === 'sole-participant');

  // Adding a second remote participant disables sole-participant guessing immediately.
  setDoc(e('body', {}, [selfTile, tile('p1', 'JKY LEE', { speaking: true }), tile('p2', 'Bob')]));
  tick();
  check('multi-participant room resolves single glow', sp.resolvedSpeaker(clock)?.via === 'glow' && sp.resolvedSpeaker(clock)?.name === 'JKY LEE');

  // Glow ends → brief linger within 600ms covers poll jitter, then expires to undefined (never guesses).
  setDoc(e('body', {}, [selfTile, tile('p1', 'JKY LEE'), tile('p2', 'Bob')]));
  clock += 300;
  tick();
  check('stale timestamp before lastSingleGlow.ts does not linger forever', sp.resolvedSpeaker(clock - 1000) === undefined);
  check('single glow lingers briefly (300ms <= 600ms)', sp.resolvedSpeaker(clock)?.via === 'linger' && sp.resolvedSpeaker(clock)?.name === 'JKY LEE');
  clock += 400;
  check('linger expires after 600ms and never guesses in multi-participant room', sp.resolvedSpeaker(clock) === undefined);

  // Overlap invalidates linger immediately.
  setDoc(e('body', {}, [selfTile, tile('p1', 'JKY LEE', { speaking: true }), tile('p2', 'Bob')]));
  tick();
  setDoc(e('body', {}, [selfTile, tile('p1', 'JKY LEE', { speaking: true }), tile('p2', 'Bob', { speaking: true })]));
  tick();
  check('overlap never guesses', sp.resolvedSpeaker(clock) === undefined);
  setDoc(e('body', {}, [selfTile, tile('p1', 'JKY LEE'), tile('p2', 'Bob')]));
  clock += 100;
  tick();
  check('linger stays cleared right after overlap', sp.resolvedSpeaker(clock) === undefined);

  // An unnamed non-presenting remote tile suppresses sole-participant fallback.
  const unnamedRemote = e('div', { 'data-participant-id': 'p-unknown' }, []);
  setDoc(e('body', {}, [selfTile, tile('p1', 'JKY LEE'), unnamedRemote]));
  tick();
  check('unnamed remote tile prevents false sole-participant attribution', sp.soleRemoteSpeaker() === undefined);
  sp.destroy();
}

// ── duplicate data-participant-id DOM nodes merge glow/name/effects cleanly ────
{
  const hints: { name: string; isEnd: boolean }[] = [];
  const rosterItem = e('div', { 'data-participant-id': 'p-dup' }, [
    t('span', 'Alice', { class: 'notranslate' }),
  ]);
  const liveVideoTile = e('div', { 'data-participant-id': 'p-dup', class: 'Oaajhc' }, []);
  const effectsFirst = e('div', { 'data-participant-id': 'p-fx', 'aria-label': 'Backgrounds and effects' }, []);
  const realAfterFx = tile('p-fx', 'Bob', { speaking: true });
  setDoc(e('body', {}, [rosterItem, liveVideoTile, effectsFirst, realAfterFx]));
  const sp = createGmeetSpeakers({ pollMs: 10, onSpeaking: (name, isEnd) => hints.push({ name, isEnd }) });
  tick();
  check('duplicate participant-id merges speaking glow from later video tile', sp.litNames().includes('Alice'));
  check('real tile after effects phantom with same id clears effects and preserves glow', sp.litNames().includes('Bob'));
  check('duplicate participant-ids collapse to unique tiles', sp.getState().tiles.length === 2);
  sp.destroy();
}

// ── participant avatar capture (visible + hidden camera-on + size dedup + strict URLs) ──
{
  check('validGmeetAvatarUrl accepts https lh3.googleusercontent.com',
    validGmeetAvatarUrl('https://lh3.googleusercontent.com/a/photo=s96-c') === 'https://lh3.googleusercontent.com/a/photo=s96-c');
  check('validGmeetAvatarUrl rejects http, foreign hosts, credentials, and ports',
    validGmeetAvatarUrl('http://lh3.googleusercontent.com/a/photo') === undefined
    && validGmeetAvatarUrl('https://evil.example.com/a/photo') === undefined
    && validGmeetAvatarUrl('https://user@lh3.googleusercontent.com/a/photo') === undefined
    && validGmeetAvatarUrl('https://lh3.googleusercontent.com:8443/a/photo') === undefined);

  const updates: Record<string, string>[] = [];
  let clock = 10_000;
  const aliceUrl64 = 'https://lh3.googleusercontent.com/a/alice-photo=s64-c-mo';
  const aliceUrl192 = 'https://lh3.googleusercontent.com/a/alice-photo=w192-h192-c-mo';
  const bobUrl = 'https://lh5.googleusercontent.com/a-/bob-photo=s128-c';
  const conflictUrl = 'https://lh3.googleusercontent.com/a/other-person=s64-c';

  const selfWithAvatar = e('div', { 'data-participant-id': 'self-1', 'data-self-name': 'TINA Bot' }, [
    t('span', 'TINA Bot', { class: 'notranslate' }),
    e('img', { src: 'https://lh3.googleusercontent.com/a/bot=s64-c' }),
  ]);
  const effectsWithAvatar = e('div', { 'data-participant-id': 'fx-1', 'aria-label': 'Backgrounds and effects' }, [
    e('img', { src: 'https://lh3.googleusercontent.com/a/fx=s64-c' }),
  ]);
  const aliceTile = e('div', { 'data-participant-id': 'spaces/x/devices/1' }, [
    t('span', 'Alice', { class: 'notranslate' }),
    e('img', { src: aliceUrl64 }),
    e('img', { src: aliceUrl192 }),
    e('img', { src: 'https://evil.example.com/tracker.png' }),
  ]);
  const bobCameraOnTile = e('div', { 'data-participant-id': 'spaces/x/devices/2' }, [
    t('span', 'Bob', { class: 'notranslate' }),
    e('img', { src: bobUrl, 'data-hidden': '1' }),
  ]);

  setDoc(e('body', {}, [selfWithAvatar, effectsWithAvatar, aliceTile, bobCameraOnTile]));
  const sp = createGmeetSpeakers({
    pollMs: 10,
    avatarPollMs: 1000,
    now: () => clock,
    onAvatars: (map) => updates.push(map),
  });
  tick();
  check('emits remote visible + hidden camera-on avatars and ignores self/effects/foreign URLs',
    updates.length === 1
    && updates[0]['spaces/x/devices/1'] === aliceUrl64
    && updates[0]['spaces/x/devices/2'] === bobUrl
    && !('self-1' in updates[0])
    && !('fx-1' in updates[0]));

  // Unchanged scan after interval does not re-emit spam.
  clock += 2000;
  tick();
  check('unchanged avatars do not re-emit', updates.length === 1);

  // Departed Bob retains last unambiguous avatar in cache.
  setDoc(e('body', {}, [selfWithAvatar, aliceTile]));
  clock += 2000;
  tick();
  const retained = sp.getAvatars();
  check('departed participant retains last observed avatar',
    retained['spaces/x/devices/2'] === bobUrl && retained['spaces/x/devices/1'] === aliceUrl64);

  // Conflicting distinct URLs on same participant invalidate that participant fail-closed.
  const conflictingAlice = e('div', { 'data-participant-id': 'spaces/x/devices/1' }, [
    t('span', 'Alice', { class: 'notranslate' }),
    e('img', { src: aliceUrl64 }),
    e('img', { src: conflictUrl }),
  ]);
  setDoc(e('body', {}, [conflictingAlice]));
  clock += 2000;
  tick();
  check('conflicting avatar URLs on same tile evict cached avatar',
    !('spaces/x/devices/1' in sp.getAvatars()));
  sp.destroy();
}

if (failed) { console.error(`\n❌ gmeet-speakers: ${failed} checks FAILED.`); process.exit(1); }
console.log(`\n✅ gmeet-speakers: glow→START/END hint edges, selfName backstop, data-audio-level, presentation dedup, linger/overlap, and sole-participant pass.`);
