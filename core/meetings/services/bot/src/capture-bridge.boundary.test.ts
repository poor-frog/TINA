/**
 * L3 boundary — Teams speaker hints cross the page→Node boundary (#498 C4).
 *
 * Launches the REAL bridge wiring end-to-end, no meeting and no display:
 *   1. asserts the built browser bundle (dist/browser-utils.global.js) exposes
 *      createTeamsSpeakers (the regression that shipped seg_N: the brick missing
 *      from the bundle);
 *   2. headless Chromium (the same launchPersistentBrowser the bot uses) loads a
 *      static fixture page with a Teams-shaped DOM — a participant tile carrying
 *      the voice-level-stream-outline signal — plus a 1:1-layout tile WITHOUT the
 *      outline (the #481 two-party class: no signal ⇒ no hint, never a wrong one);
 *   3. startCaptureBridge (the real function) wires the page; the fixture toggles
 *      the vdi-frame-occlusion speaking signal; the test asserts the hints arrive
 *      Node-side with the participant's NAME, epoch tMs, and start/end order.
 *
 * Where headless Chromium cannot launch (no playwright browser in the env) the test
 * SKIPS LOUDLY with exit 0 — the same green-or-skip shape as gate:stack.
 * Run: npx tsx src/capture-bridge.boundary.test.ts
 */
import { execSync } from 'node:child_process';
import http, { type ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { launchPersistentBrowser, type BrowserContext } from '@tina/remote-browser';
import { attachMembersOnlyWatch, getLobbyState, isMembersOnlyLatched } from '@tina/join';
import {
  buildBotBrowserArgs,
  createSpeakController,
  evaluateMainWorld,
  PAGE_FAULT_AND_CONSOLE_INIT_SCRIPT,
  shouldPersistAuthSession,
  startCaptureBridge,
} from './capture-bridge.js';
import { createJoinTracer, uploadJoinTrace } from './join-trace.js';
import type { BotPipeline, HintCounters } from './pipeline.js';
import type { Invocation } from './config.js';
import { createTtsPlayback, type TtsPlayback } from './tts-playback.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const BOT_DIR = join(HERE, '..');
const BUNDLE = join(BOT_DIR, 'dist', 'browser-utils.global.js');

let failed = 0;
const check = (name: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond ? '' : '  — ' + detail}`);
  if (!cond) failed++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const FIXTURE = `<!doctype html><html><body>
  <div data-tid="participant-tile" id="alice-tile">
    <span title="Alice Fixture">Alice Fixture</span>
    <div data-tid="voice-level-stream-outline" id="alice-outline"></div>
  </div>
  <!-- #481 two-party (1:1) layout class: the outline indicator never renders.
       The watcher must emit NO hint for this tile (no signal ⇒ silence, not a guess). -->
  <div data-tid="participant-tile" id="bob-tile">
    <span title="Bob OneToOne">Bob OneToOne</span>
  </div>
</body></html>`;

async function verifyTtsStopBehavior(): Promise<void> {
  const authBotArgs = buildBotBrowserArgs(true);
  const anonBotArgs = buildBotBrowserArgs(false);
  check('authenticated bot browser args omit --incognito and keep --disable-dev-shm-usage + autoplay',
    !authBotArgs.includes('--incognito')
    && authBotArgs.includes('--disable-dev-shm-usage')
    && authBotArgs.includes('--autoplay-policy=no-user-gesture-required'),
    JSON.stringify(authBotArgs));
  check('anonymous bot browser args preserve --incognito and --disable-dev-shm-usage',
    anonBotArgs.includes('--incognito') && anonBotArgs.includes('--disable-dev-shm-usage'),
    JSON.stringify(anonBotArgs));
  const featureFlags = authBotArgs.filter((a) => a.startsWith('--disable-features='));
  check('buildBotBrowserArgs coalesces --disable-features into a single flag containing all features',
    featureFlags.length === 1
    && featureFlags[0].includes('IsolateOrigins')
    && featureFlags[0].includes('site-per-process')
    && featureFlags[0].includes('VizDisplayCompositor'),
    JSON.stringify(featureFlags));
  check('shouldPersistAuthSession only writes back on completed meetings',
    shouldPersistAuthSession({ status: 'completed', completionReason: 'stopped' }) === true
    && shouldPersistAuthSession({ status: 'failed', completionReason: 'auth_session_missing' }) === false
    && shouldPersistAuthSession({ status: 'failed', completionReason: 'awaiting_admission_rejected' }) === false
    && shouldPersistAuthSession(undefined) === false,
    'write-back guard mismatch');

  // Verify PAGE_FAULT_AND_CONSOLE_INIT_SCRIPT's __tinaFlushLogBot() returns a Promise that
  // awaits both newly flushed buffered lines AND in-flight async logBot IPC calls (and never rejects).
  {
    const fakeWindow: Record<string, any> = { addEventListener() {} };
    const fakeConsole: Record<string, any> = { log() {}, info() {}, warn() {}, error() {} };
    new Function('window', 'console', PAGE_FAULT_AND_CONSOLE_INIT_SCRIPT)(fakeWindow, fakeConsole);
    fakeConsole.error('[gmeet-capture] buffered-before-binding-1');
    fakeConsole.error('[gmeet-capture] buffered-before-binding-2');
    const delivered: string[] = [];
    fakeWindow.logBot = (msg: string) => new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        if (msg.includes('reject-me')) {
          reject(new Error('ipc closed'));
          return;
        }
        delivered.push(msg);
        resolve();
      }, 20);
    });
    const flushP = fakeWindow.__tinaFlushLogBot();
    const pendingBeforeAwait = delivered.length;
    await flushP;
    const afterFirstFlush = delivered.length;
    // Also verify an in-flight call triggered via console.error + a rejecting call both settle cleanly on flush.
    fakeConsole.error('[gmeet-capture] inflight-before-close');
    fakeConsole.error('[gmeet-capture] reject-me-safely');
    await fakeWindow.__tinaFlushLogBot();
    check('__tinaFlushLogBot awaits buffered and in-flight async logBot calls without rejecting',
      typeof flushP?.then === 'function'
      && pendingBeforeAwait === 0
      && afterFirstFlush === 2
      && delivered.length === 3
      && delivered[0].includes('buffered-before-binding-1')
      && delivered[2].includes('inflight-before-close'),
      JSON.stringify({ pendingBeforeAwait, afterFirstFlush, delivered }));
  }

  const previousPath = process.env.PATH;
  const previousUrl = process.env.TTS_SERVICE_URL;
  const previousToken = process.env.TTS_API_TOKEN;
  const previousDocument = (globalThis as any).document;
  const isolatedBin = mkdtempSync(join(tmpdir(), 'tina-tts-no-bin-'));
  process.env.PATH = isolatedBin; // prevent pactl from touching a host audio device in this test
  delete process.env.TTS_SERVICE_URL;
  delete process.env.TTS_API_TOKEN;

  try {
    let micLabel = 'Unmute microphone';
    let micClicks = 0;
    const micButton = {
      getAttribute(name: string) { return name === 'aria-label' ? micLabel : null; },
      click() {
        micClicks++;
        micLabel = micLabel === 'Unmute microphone' ? 'Mute microphone' : 'Unmute microphone';
      },
    };
    (globalThis as any).document = {
      querySelector: (selector: string) => selector === '#microphone-button' ? micButton : null,
      querySelectorAll: () => [micButton],
    };
    const page = {
      async evaluate(fn: (args: unknown) => unknown, args: unknown) { return fn(args); },
    } as unknown as import('@tina/remote-browser').Page;
    const idleTts: TtsPlayback = { async speak() {}, stop() {} };
    const controller = createSpeakController(
      page,
      { platform: 'teams', meetingUrl: '', botName: 'TINA', redisUrl: 'redis://unused', voiceAgentEnabled: true } as Invocation,
      () => idleTts,
    );
    await controller.stop();
    check('speak_stop leaves an already-muted meeting microphone muted',
      micLabel === 'Unmute microphone' && micClicks === 0, `label=${micLabel}, clicks=${micClicks}`);
    const speechLogs: string[] = [];
    const realConsoleLog = console.log;
    console.log = (...args: unknown[]) => { speechLogs.push(args.map(String).join(' ')); };
    try {
      await controller.speak('private speech marker');
    } finally {
      console.log = realConsoleLog;
    }
    check('speech logs retain metadata but not the spoken text',
      speechLogs.some((line) => line.includes('characters')) && !speechLogs.join('\n').includes('private speech marker'),
      speechLogs.join('\n'));

    let requestReceivedResolve!: () => void;
    const requestReceived = new Promise<void>((resolve) => { requestReceivedResolve = resolve; });
    let socketClosedResolve!: () => void;
    const socketClosed = new Promise<void>((resolve) => { socketClosedResolve = resolve; });
    let response: ServerResponse | undefined;
    const server = http.createServer((req, res) => {
      response = res;
      req.resume();
      req.socket.once('close', socketClosedResolve);
      requestReceivedResolve();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.TTS_SERVICE_URL = url;
    const playback = createTtsPlayback(() => {}, { setMute: () => {} } as never);
    const speaking = playback.speak('private speech that should stop');
    let requestTimeout: ReturnType<typeof setTimeout> | undefined;
    const requestStarted = await Promise.race([
      requestReceived.then(() => true),
      new Promise<boolean>((resolve) => { requestTimeout = setTimeout(() => resolve(false), 1000); }),
    ]);
    if (requestTimeout) clearTimeout(requestTimeout);
    if (!requestStarted) {
      check('speak: local TTS request reaches its server', false);
      playback.stop();
      await speaking;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      return;
    }
    playback.stop();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const aborted = await Promise.race([
      socketClosed.then(() => true),
      new Promise<boolean>((resolve) => { timeout = setTimeout(() => resolve(false), 500); }),
    ]);
    if (timeout) clearTimeout(timeout);
    check('speak_stop aborts an outstanding TTS HTTP request', aborted, `aborted=${aborted}`);
    if (response && !response.writableEnded && !response.destroyed) {
      response.writeHead(503);
      response.end();
    }
    await speaking;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousUrl === undefined) delete process.env.TTS_SERVICE_URL;
    else process.env.TTS_SERVICE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.TTS_API_TOKEN;
    else process.env.TTS_API_TOKEN = previousToken;
    if (previousDocument === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = previousDocument;
    rmSync(isolatedBin, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await verifyTtsStopBehavior();
  // ── 1) the bundle carries the Teams brick (the shipped regression) ──
  if (!existsSync(BUNDLE)) execSync('node build-browser-utils.mjs', { cwd: BOT_DIR, stdio: 'inherit' });
  const bundleHasTeams = execSync(`grep -c createTeamsSpeakers ${JSON.stringify(BUNDLE)} || true`).toString().trim() !== '0';
  check('browser bundle exposes createTeamsSpeakers', bundleHasTeams);

  // ── 2) headless browser (green-or-skip where chromium is absent) ──
  const dataDir = mkdtempSync(join(tmpdir(), 'tina-boundary-'));
  let context: BrowserContext;
  let page;
  try {
    ({ context, page } = await launchPersistentBrowser({ dataDir, args: ['--no-sandbox', '--mute-audio'], headless: true }));
  } catch (e) {
    console.log(`  ⚠️ SKIP — headless Chromium unavailable in this environment: ${(e as Error).message?.split('\n')[0]}`);
    process.exit(failed === 0 ? 0 : 1);
  }
  try {
    // Register logBot BEFORE addInitScript — mirrors launchBrowser() registration order under Patchright.
    const pageLogs: string[] = [];
    await context.exposeFunction('logBot', (m: string) => pageLogs.push(String(m)));
    await context.addInitScript(PAGE_FAULT_AND_CONSOLE_INIT_SCRIPT);
    await context.addInitScript({ path: BUNDLE });

    // The REAL bridge over a stub pipeline capturing what crosses the boundary.
    const hints: { name: string; tMs: number; isEnd?: boolean }[] = [];
    const hintCounters: HintCounters = { received: 0, matched: 0, missed: 0 };
    const pipeline: BotPipeline = {
      async start() { /* stub */ }, async stop() { /* stub */ },
      feedAudio() { /* stub */ }, feedMixedAudio() { /* stub */ },
      recordHint(name, tMs, isEnd) { hintCounters.received++; hints.push({ name, tMs, isEnd }); },
      hintCounters,
    };
    const inv: Invocation = {
      platform: 'teams', meetingUrl: 'https://teams.fixture.test/m', botName: 'TINA',
      redisUrl: 'redis://localhost:6379', transcribeEnabled: false,
    };
    await page.setContent(FIXTURE);
    // setContent does not re-run context init scripts in this launch shape, so load the
    // SAME prebuilt bundle into the fixture document directly (identical bytes to what
    // addInitScript injects on a real navigation).
    await page.addScriptTag({ path: BUNDLE });
    // tsx transpiles this test with esbuild keepNames, whose `__name` helper leaks into
    // page.evaluate-serialized functions; shim it in MAIN world (isolatedContext=false under
    // Patchright) so the REAL bridge code (which ships helper-free via tsc) runs unmodified.
    await evaluateMainWorld(page, 'globalThis.__name = globalThis.__name || ((t, v) => t);');
    const webdriverFlag = await evaluateMainWorld(page, () => (globalThis as any).navigator?.webdriver);
    check('patchright masks navigator.webdriver in MAIN world', webdriverFlag === false, String(webdriverFlag));
    const hasMainUtils = await evaluateMainWorld(page, () => typeof (globalThis as any).TinaBrowserUtils === 'object');
    check('MAIN-world evaluate sees window.TinaBrowserUtils under Patchright', hasMainUtils === true, String(hasMainUtils));
    const stop = await startCaptureBridge(page, inv, pipeline);

    // Fixture drives the speaking signal: occlusion class ON (start) → OFF (end).
    await sleep(600);   // observer attach + initial silent state past the 200ms hysteresis
    await page.evaluate(`document.getElementById('alice-outline').classList.add('vdi-frame-occlusion')`);
    await sleep(900);   // 200ms hysteresis + 300ms debounce + margin
    await page.evaluate(`document.getElementById('alice-outline').classList.remove('vdi-frame-occlusion')`);
    await sleep(900);
    await stop();

    // ── 3) the assertions: hints crossed with name, epoch clock, order ──
    check('page-side watcher started (hop 1 visible in page logs)', pageLogs.some((l) => l.includes('[TeamsSpeakers]')), JSON.stringify(pageLogs.slice(0, 3)));
    const alice = hints.filter((h) => h.name === 'Alice Fixture');
    check('speaker hints crossed the boundary for the outlined tile', alice.length >= 2, JSON.stringify(hints));
    // The watcher reports the tile's initial silent state first (an END-shaped hint),
    // then the scripted transitions: START on occlusion, END on its removal — in order.
    const firstStart = alice.findIndex((h) => h.isEnd === false);
    check('a START hint (isEnd=false) crossed for the speaking transition', firstStart >= 0, JSON.stringify(alice));
    check('an END hint follows the START (transition order intact)', firstStart >= 0 && alice.slice(firstStart + 1).some((h) => h.isEnd === true), JSON.stringify(alice));
    check('hint tMs is epoch ms (same clock domain as audio)', alice.every((h) => Math.abs(h.tMs - Date.now()) < 60_000), JSON.stringify(alice.map((h) => h.tMs)));
    check('bot self-name and the signal-less 1:1 tile emit NO hints',
      !hints.some((h) => h.name.includes('TINA') || h.name === 'Bob OneToOne'), JSON.stringify(hints));
    check('pipeline-received counter moved with the arrivals', hintCounters.received === hints.length && hintCounters.received > 0, JSON.stringify(hintCounters));

    // ── 4) real HTTP page.goto + addInitScript + Patchright JS console & Jitsi MEMBERS_ONLY bridge ──
    const httpServer = http.createServer((_, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head></head><body><script>
        window.__httpMainUtils = typeof window.TinaBrowserUtils === 'object';
        console.error('[gmeet-capture] worklet init failed: simulated-http-probe');
        console.log('conference.connectionError.membersOnly room@lobby.meet.jit.si');
      </script></body></html>`);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const httpUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/`;
    const httpPage = await context.newPage();
    try {
      await attachMembersOnlyWatch(httpPage);
      await httpPage.goto(httpUrl, { waitUntil: 'load' });
      // First MAIN-world evaluate mirrors startCaptureBridge / isMembersOnlyLatched: triggers Patchright
      // to attach exposed bindings to MAIN world and flushes buffered document-start console/fault lines.
      const membersOnlyLatched = await isMembersOnlyLatched(httpPage);
      const lobbyVerdict = await getLobbyState(httpPage);
      const httpProbe = await evaluateMainWorld(httpPage, async () => {
        await (globalThis as any).__tinaFlushLogBot?.();
        return {
          hasUtils: (globalThis as any).__httpMainUtils === true,
          hasLogBot: typeof (globalThis as any).logBot === 'function',
        };
      });
      await sleep(150);
      // Verify a rejecting logBot never triggers an unhandledrejection feedback loop.
      const rejectionLoopCount = await evaluateMainWorld(httpPage, async () => {
        let calls = 0;
        const orig = (globalThis as any).logBot;
        (globalThis as any).logBot = () => { calls++; return Promise.reject(new Error('bridge closed')); };
        console.error('[gmeet-capture] reject-loop-probe');
        await new Promise((r) => setTimeout(r, 80));
        (globalThis as any).logBot = orig;
        return calls;
      });
      check('real HTTP page.goto injects window.TinaBrowserUtils via addInitScript in MAIN world',
        httpProbe.hasUtils === true, JSON.stringify(httpProbe));
      check('logBot is callable in MAIN world on first MAIN-world evaluate after HTTP navigation',
        httpProbe.hasLogBot === true, JSON.stringify(httpProbe));
      check('Patchright JS console tee buffers and forwards document-start capture/error lines to logBot',
        pageLogs.some((l) => l.includes('[page-console:error]') && l.includes('simulated-http-probe')),
        JSON.stringify(pageLogs.slice(-8)));
      check('Jitsi isMembersOnlyLatched latches document-start MEMBERS_ONLY while getLobbyState stays pure Redux',
        membersOnlyLatched === true && lobbyVerdict === 'no-api',
        JSON.stringify({ membersOnlyLatched, lobbyVerdict }));
      check('rejecting logBot promise never triggers an unhandledrejection feedback loop',
        rejectionLoopCount === 1,
        String(rejectionLoopCount));
    } finally {
      await httpPage.close().catch(() => { /* best-effort */ });
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }

    // ── 5) real Patchright join-trace capture + fail-closed sanitization + multipart zip upload ──
    const traceUploads: Buffer[] = [];
    const traceServer = http.createServer((req, res) => {
      if (req.url === '/upload') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          traceUploads.push(Buffer.concat(chunks));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'stored', storage_path: 'signal/1/42/conn-trace/join-trace.zip' }));
        });
        return;
      }
      if (req.url === '/app.css') {
        res.writeHead(200, { 'content-type': 'text/css' });
        res.end('body { background: #111; }');
        return;
      }
      if (req.url === '/tok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'live-resp-json-secret-444' }));
        return;
      }
      res.setHeader('Set-Cookie', 'SID=live-cookie-secret-555');
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><meta name="csrf-token" content="live-meta-csrf-222"><link rel="stylesheet" href="/app.css"></head><body>
        <h1>Join Screen</h1>
        <input type="hidden" name="SAMLResponse" value="live-hidden-saml-111" />
        <input id="pw" type="password" />
        <button id="go">Join</button>
        <script>
          fetch('/tok');
          fetch('/api', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer live-bearer-secret-666', 'Content-Type': 'text/plain' },
            body: 'live-post-secret-777',
          });
        </script>
      </body></html>`);
    });
    await new Promise<void>((resolve) => traceServer.listen(0, '127.0.0.1', resolve));
    const tracePort = (traceServer.address() as AddressInfo).port;
    const tracePage = await context.newPage();
    try {
      const traceInv: Invocation = {
        platform: 'teams',
        meetingUrl: `http://127.0.0.1:${tracePort}/join?p=p4ss&pwd=live-url-pwd-888#id_token=live-hash-secret-333`,
        botName: 'TINA',
        passcode: '1234',
        connectionId: 'conn-trace',
        meeting_id: 42,
        redisUrl: 'redis://127.0.0.1:6379',
        internalSecret: 'internal-upload-secret-111',
        recordingUploadUrl: `http://127.0.0.1:${tracePort}/upload`,
      };
      const tracer = createJoinTracer(context, traceInv, { env: {} });
      await tracer.start();
      await tracePage.goto(traceInv.meetingUrl!, { waitUntil: 'networkidle' });
      await tracePage.fill('#pw', '1234');
      await tracePage.click('#go');
      const saved = await tracer.finish('save', { outcome: 'error', reason: 'simulated join failure' });
      const zipBuf = saved ? readFileSync(saved.path) : Buffer.alloc(0);
      // Inflate EVERY non-JPEG entry in the real Patchright sanitized zip to prove zero leaks across
      // trace.trace (incl. frame-snapshot & log URLs), trace.network, and all resources/* files.
      const entryNames: string[] = [];
      let allDecompressed = '';
      if (zipBuf.length >= 22) {
        const eocd = zipBuf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
        const count = zipBuf.readUInt16LE(eocd + 10);
        let pos = zipBuf.readUInt32LE(eocd + 16);
        for (let i = 0; i < count; i++) {
          const method = zipBuf.readUInt16LE(pos + 10);
          const compSize = zipBuf.readUInt32LE(pos + 20);
          const nameLen = zipBuf.readUInt16LE(pos + 28);
          const extraLen = zipBuf.readUInt16LE(pos + 30);
          const commentLen = zipBuf.readUInt16LE(pos + 32);
          const localOff = zipBuf.readUInt32LE(pos + 42);
          const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
          pos += 46 + nameLen + extraLen + commentLen;
          entryNames.push(name);
          const lName = zipBuf.readUInt16LE(localOff + 26);
          const lExtra = zipBuf.readUInt16LE(localOff + 28);
          const comp = zipBuf.subarray(localOff + 30 + lName + lExtra, localOff + 30 + lName + lExtra + compSize);
          const raw = method === 0 ? comp : inflateRawSync(comp);
          if (!/\.(jpe?g|png|webp|gif)$/i.test(name)) {
            allDecompressed += raw.toString('utf8') + '\n';
          }
        }
      }
      const leaks = [
        'live-cookie-secret-555',
        'live-bearer-secret-666',
        'live-post-secret-777',
        'live-url-pwd-888',
        'live-hash-secret-333',
        'live-resp-json-secret-444',
        'live-meta-csrf-222',
        'live-hidden-saml-111',
        'p=p4ss',
        '"__playwright_value_":"1234"',
        '"__playwright_value__":"1234"',
        '"value":"1234"',
        'fill("1234")',
      ].filter((s) => allDecompressed.includes(s));
      const tracePath = saved?.path ?? '';
      const up = await uploadJoinTrace(saved, { inv: traceInv });
      const uploadBody = traceUploads[0]?.toString('latin1') ?? '';

      check('real Patchright join trace keeps screenshots + CSS and scrubs cookies, tokens, hash, ?p=, JSON responses & short passcodes',
        saved !== null
        && entryNames.includes('trace.trace')
        && entryNames.includes('trace.network')
        && entryNames.some((n) => n.endsWith('.jpeg'))
        && entryNames.some((n) => n.endsWith('.css'))
        && !entryNames.some((n) => n.endsWith('.json'))
        && leaks.length === 0,
        JSON.stringify({ entries: entryNames, leaks }));
      check('real Patchright sanitized join-trace.zip uploads via multipart signal endpoint and cleans up temp file',
        up.status === 'uploaded'
        && traceUploads.length === 1
        && uploadBody.includes('"part":"join-trace"')
        && uploadBody.includes('"media_format":"zip"')
        && uploadBody.includes('Content-Type: application/zip')
        && !existsSync(tracePath),
        JSON.stringify({ up, existsAfter: existsSync(tracePath) }));
    } finally {
      await tracePage.close().catch(() => { /* best-effort */ });
      await new Promise<void>((resolve) => traceServer.close(() => resolve()));
    }
  } finally {
    await context.close().catch(() => { /* best-effort */ });
    rmSync(dataDir, { recursive: true, force: true });
  }

  console.log(failed === 0 ? '\n✅ capture-bridge boundary: all green' : `\n❌ capture-bridge boundary: ${failed} failure(s)`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('❌ FAIL —', e?.stack || e); process.exit(1); });
