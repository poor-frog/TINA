/**
 * Join-phase Playwright tracing + fail-closed trace.zip sanitization + teardown upload tests.
 *
 * Offline-provable (no Chromium required): verifies ZIP parsing/rewriting, header/cookie/POST/
 * passcode/URL redaction, race-safe idempotent finish (withdraw vs join throw), fail-closed
 * sanitization, size/timeout guards, and streamed multipart upload against a loopback HTTP server.
 *
 * Run: npx tsx src/join-trace.test.ts
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { Invocation } from './config.js';
import {
  collectInvocationSecrets,
  createJoinTracer,
  DEFAULT_MAX_JOIN_TRACE_BYTES,
  DEFAULT_MAX_RAW_JOIN_TRACE_BYTES,
  isJoinTraceEnabled,
  sanitizeTraceZipBuffer,
  uploadJoinTrace,
  type TracingLike,
} from './join-trace.js';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    console.log(`  ✅ ${name}`);
    passed++;
  } else {
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

function makeInv(overrides: Partial<Invocation> = {}): Invocation {
  return {
    platform: 'zoom',
    meetingUrl: 'https://us05web.zoom.us/j/123456789?pwd=zoom-url-secret-42&uname=TINA',
    botName: 'TINA Bot',
    passcode: 'my-passcode-99',
    connectionId: 'conn-trace-1',
    meeting_id: 77,
    redisUrl: 'redis://localhost:6379',
    token: 'jwt-meeting-token-xyz123',
    internalSecret: 'internal-secret-abc987',
    ...overrides,
  };
}

// Minimal ZIP builder for test fixtures (supports STORE=0 and DEFLATE=8).
function crc32Test(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k++) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildTestZip(files: Array<{ name: string; data: Buffer; store?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const method = f.store ? 0 : 8;
    const comp = f.store ? f.data : deflateRawSync(f.data);
    const crc = crc32Test(f.data);

    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lh, 30);

    const ch = Buffer.alloc(46 + nameBuf.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    nameBuf.copy(ch, 46);

    locals.push(lh, comp);
    centrals.push(ch);
    offset += lh.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function unzipTestEntries(zip: Buffer): Map<string, Buffer> {
  const eocdOffset = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(eocdOffset + 10);
  let pos = zip.readUInt32LE(eocdOffset + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(pos + 10);
    const expectedCrc = zip.readUInt32LE(pos + 16);
    const compSize = zip.readUInt32LE(pos + 20);
    const uncompSize = zip.readUInt32LE(pos + 24);
    const nameLen = zip.readUInt16LE(pos + 28);
    const extraLen = zip.readUInt16LE(pos + 30);
    const commentLen = zip.readUInt16LE(pos + 32);
    const localOff = zip.readUInt32LE(pos + 42);
    const name = zip.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    const lNameLen = zip.readUInt16LE(localOff + 26);
    const lExtraLen = zip.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = zip.subarray(dataStart, dataStart + compSize);
    const raw = method === 0 ? Buffer.from(comp) : inflateRawSync(comp);
    if (raw.length !== uncompSize) throw new Error(`size mismatch for ${name}`);
    if (crc32Test(raw) !== expectedCrc) throw new Error(`crc32 mismatch for ${name}`);
    out.set(name, raw);
  }
  return out;
}

function makeFixtureTraceZip(): Buffer {
  const networkLines = [
    JSON.stringify({
      type: 'resource-snapshot',
      snapshot: {
        request: {
          method: 'POST',
          url: 'https://meet.google.com/abc-defg-hij?pwd=zoom-url-secret-42&p=short4&keep=ok#id_token=hash-secret-333&state=ok',
          headers: [
            { name: 'Cookie', value: 'SID=google-live-cookie-999' },
            { name: 'Authorization', value: 'Bearer oauth-live-token-888' },
            { name: 'X-CSRF-Token', value: 'csrf-secret-777' },
            { name: 'Content-Type', value: 'application/json' },
          ],
          cookies: [{ name: 'SID', value: 'google-live-cookie-999' }],
          queryString: [
            { name: 'pwd', value: 'zoom-url-secret-42' },
            { name: 'p', value: 'short4' },
            { name: 'keep', value: 'ok' },
          ],
          postData: {
            mimeType: 'application/json',
            text: '{"secret":"body-secret-111"}',
            _sha1: 'deadbeef1234.txt',
          },
        },
        response: {
          status: 302,
          headers: [
            { name: 'Set-Cookie', value: 'HSID=set-cookie-secret-555; HttpOnly' },
            { name: 'Content-Type', value: 'application/json' },
          ],
          cookies: [{ name: 'HSID', value: 'set-cookie-secret-555' }],
          redirectURL: 'https://accounts.google.com/o/oauth2?code=oauth-auth-code-333&state=public#/cb?access_token=spa-hash-tok-444',
          content: {
            size: 40,
            mimeType: 'application/json; charset=utf-8',
            _sha1: 'respjson5678.json',
          },
        },
      },
    }),
    JSON.stringify({
      type: 'resource-snapshot',
      snapshot: {
        request: { method: 'GET', url: 'https://meet.google.com/app.css', headers: [], cookies: [], queryString: [] },
        response: {
          status: 200,
          headers: [{ name: 'Content-Type', value: 'text/css' }],
          cookies: [],
          content: { size: 16, mimeType: 'text/css; charset=utf-8', _sha1: 'visualcss9999.css' },
        },
      },
    }),
  ].join('\n') + '\n';

  const traceLines = [
    JSON.stringify({
      type: 'before',
      callId: 'call@1',
      method: 'goto',
      params: { url: 'https://teams.microsoft.com/meet/123?p=short4&uname=TINA#id_token=hash-secret-333' },
    }),
    JSON.stringify({
      type: 'log',
      callId: 'call@1',
      message: 'navigating to "https://teams.microsoft.com/meet/123?p=short4&uname=TINA#id_token=hash-secret-333", waiting until "load"',
    }),
    JSON.stringify({
      type: 'before',
      callId: 'call@2',
      method: 'fill',
      params: { selector: 'input[type="password"]', value: 'my-passcode-99' },
    }),
    JSON.stringify({
      type: 'log',
      callId: 'call@2',
      message: '  fill("my-passcode-99")',
    }),
    JSON.stringify({
      type: 'before',
      callId: 'call@3',
      method: 'fill',
      params: { selector: '#display-name', value: 'TINA Bot' },
    }),
    JSON.stringify({
      type: 'before',
      callId: 'call@4',
      method: 'fill',
      params: { selector: 'input[name="lockKey"]', value: '1234' },
    }),
    JSON.stringify({
      type: 'log',
      callId: 'call@4',
      message: '  fill("1234")',
    }),
    JSON.stringify({
      type: 'frame-snapshot',
      snapshot: {
        frameUrl: 'https://meet.google.com/?token=jwt-meeting-token-xyz123#id_token=hash-secret-333',
        html: [
          'HTML', {},
          ['HEAD', {},
            ['META', { name: 'csrf-token', content: 'meta-csrf-secret-888' }],
          ],
          ['BODY', {},
            ['INPUT', { id: 'pw', type: 'password', __playwright_value_: '1234', value: '1234' }],
            ['INPUT', { name: 'lockKey', type: 'text', __playwright_value_: '5678' }],
            ['INPUT', { type: 'hidden', name: 'SAMLResponse', __playwright_value_: 'hidden-saml-secret-777', value: 'hidden-saml-secret-777' }],
            ['INPUT', { id: 'display-name', type: 'text', __playwright_value_: 'TINA Bot' }],
          ],
        ],
      },
    }),
  ].join('\n') + '\n';

  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  return buildTestZip([
    { name: 'resources/deadbeef1234.txt', data: Buffer.from('{"secret":"body-secret-111"}') },
    { name: 'resources/respjson5678.json', data: Buffer.from('{"access_token":"resp-json-secret-222"}') },
    { name: 'resources/unreferenced-sw.html', data: Buffer.from('<html>unreferenced-secret-666</html>') },
    { name: 'extra-unknown.txt', data: Buffer.from('unknown-entry-secret-555') },
    { name: 'resources/visualcss9999.css', data: Buffer.from('body{color:red;}') },
    { name: 'resources/page@1-shot.jpeg', data: fakeJpeg, store: true },
    { name: 'trace.trace', data: Buffer.from(traceLines, 'utf8') },
    { name: 'trace.network', data: Buffer.from(networkLines, 'utf8') },
  ]);
}

async function main(): Promise<void> {
  console.log('\n── 1) env toggle + secret collection ──');
  check('enabled by default', isJoinTraceEnabled({}) === true);
  check('disabled by TINA_JOIN_TRACE=0', isJoinTraceEnabled({ TINA_JOIN_TRACE: '0' }) === false);
  check('disabled by TINA_JOIN_TRACE=false', isJoinTraceEnabled({ TINA_JOIN_TRACE: 'FALSE' }) === false);
  const secrets = collectInvocationSecrets(makeInv());
  check('collects passcode, tokens, and URL pwd param',
    secrets.includes('my-passcode-99')
    && secrets.includes('jwt-meeting-token-xyz123')
    && secrets.includes('internal-secret-abc987')
    && secrets.includes('zoom-url-secret-42'),
    JSON.stringify(secrets));

  console.log('\n── 2) fail-closed trace.zip sanitization ──');
  {
    const rawZip = makeFixtureTraceZip();
    const cleanZip = sanitizeTraceZipBuffer(rawZip, secrets);
    const entries = unzipTestEntries(cleanZip);
    const joinedText = [...entries.values()].map((b) => b.toString('latin1')).join('\n');

    check('strict allowlist drops POST, JSON, unreferenced resources & unknown entries while keeping visual CSS',
      !entries.has('resources/deadbeef1234.txt')
      && !entries.has('resources/respjson5678.json')
      && !entries.has('resources/unreferenced-sw.html')
      && !entries.has('extra-unknown.txt')
      && entries.get('resources/visualcss9999.css')?.toString('utf8') === 'body{color:red;}',
      JSON.stringify([...entries.keys()]));
    check('screenshot JPEG survives byte-for-byte intact',
      entries.get('resources/page@1-shot.jpeg')?.equals(
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]),
      ) === true);

    // Playwright >=1.66 trace format: screencast/*.jpeg + `_file: "resources/..."` network refs.
    const fakeJpegV166 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const v166Network = [
      JSON.stringify({
        type: 'resource-snapshot',
        snapshot: {
          request: {
            method: 'POST',
            url: 'https://teams.microsoft.com/api/auth',
            headers: [],
            cookies: [],
            queryString: [],
            postData: { mimeType: 'application/json', _file: 'resources/postv166.json' },
          },
          response: {
            status: 200,
            headers: [],
            cookies: [],
            content: { size: 40, mimeType: 'application/json', _file: 'resources/respv166.json' },
          },
        },
      }),
      JSON.stringify({
        type: 'resource-snapshot',
        snapshot: {
          request: { method: 'GET', url: 'https://teams.microsoft.com/app.css', headers: [], cookies: [], queryString: [] },
          response: {
            status: 200,
            headers: [],
            cookies: [],
            content: { size: 18, mimeType: 'text/css', _file: './resources/stylev166.css' },
          },
        },
      }),
      // Collision case: same resource hash referenced as BOTH visual CSS and sensitive JSON/POST -> fail-closed (dropped).
      JSON.stringify({
        type: 'resource-snapshot',
        snapshot: {
          request: { method: 'GET', url: 'https://teams.microsoft.com/collision.css', headers: [], cookies: [], queryString: [] },
          response: {
            status: 200,
            headers: [],
            cookies: [],
            content: { size: 22, mimeType: 'text/css', _file: '/resources/collided.css' },
          },
        },
      }),
      JSON.stringify({
        type: 'resource-snapshot',
        snapshot: {
          request: {
            method: 'POST',
            url: 'https://teams.microsoft.com/api/collision',
            headers: [],
            cookies: [],
            queryString: [],
            postData: { mimeType: 'application/json', _file: '/resources/collided.css' },
          },
          response: {
            status: 200,
            headers: [],
            cookies: [],
            content: { size: 10, mimeType: 'application/json', _file: '/resources/slashsecret.json' },
          },
        },
      }),
      // Cross-extension collision: POST _file "resources/crosshash.json" must ALSO block "resources/crosshash.jpeg".
      JSON.stringify({
        type: 'resource-snapshot',
        snapshot: {
          request: {
            method: 'POST',
            url: 'https://teams.microsoft.com/api/cross',
            headers: [],
            cookies: [],
            queryString: [],
            postData: { mimeType: 'application/json', _file: 'resources/crosshash.json' },
          },
          response: { status: 204, headers: [], cookies: [] },
        },
      }),
      // SVG (image/svg+xml) is XML/text and MUST be dropped; raster image/png MUST be kept.
      JSON.stringify({
        type: 'resource-snapshot',
        snapshot: {
          request: { method: 'GET', url: 'https://teams.microsoft.com/avatar.svg', headers: [], cookies: [], queryString: [] },
          response: {
            status: 200,
            headers: [],
            cookies: [],
            content: { size: 64, mimeType: 'image/svg+xml; charset=utf-8', _file: 'resources/avatar-pii.svg' },
          },
        },
      }),
      JSON.stringify({
        type: 'resource-snapshot',
        snapshot: {
          request: { method: 'GET', url: 'https://teams.microsoft.com/logo.png', headers: [], cookies: [], queryString: [] },
          response: {
            status: 200,
            headers: [],
            cookies: [],
            content: { size: 12, mimeType: 'image/png', _file: 'resources/logo.png' },
          },
        },
      }),
    ].join('\n') + '\n';
    const fakePngV166 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const v166Zip = buildTestZip([
      { name: 'trace.trace', data: Buffer.from('{"type":"screencast-frame","file":"screencast/page@1-1000.jpeg"}\n', 'utf8') },
      { name: 'trace.network', data: Buffer.from(v166Network, 'utf8') },
      { name: 'screencast/page@1-1000.jpeg', data: fakeJpegV166, store: true },
      { name: 'screencast/page@1-bad.json', data: Buffer.from('{"secret":"nope"}', 'utf8') },
      { name: 'screencast/nested/sub.jpeg', data: fakeJpegV166, store: true },
      { name: 'screencast/../escape.jpeg', data: fakeJpegV166, store: true },
      { name: 'screencast/dir\\backslash.jpeg', data: fakeJpegV166, store: true },
      { name: 'resources/stylev166.css', data: Buffer.from('body{color:#fff;}', 'utf8') },
      { name: 'resources/collided.css', data: Buffer.from('{"secret":"collided-post-secret"}', 'utf8') },
      { name: 'resources/crosshash.jpeg', data: Buffer.from('cross-ext-secret-payload', 'utf8'), store: true },
      { name: 'resources/avatar-pii.svg', data: Buffer.from('<svg><text>svg-pii-email@corp.test</text><script>x</script></svg>', 'utf8') },
      { name: 'resources/logo.png', data: fakePngV166, store: true },
      { name: 'resources/slashsecret.json', data: Buffer.from('{"secret":"slash-resp-secret"}', 'utf8') },
      { name: 'resources/postv166.json', data: Buffer.from('{"pw":"v166-post-secret"}', 'utf8') },
      { name: 'resources/respv166.json', data: Buffer.from('{"tok":"v166-resp-secret"}', 'utf8') },
    ]);
    const v166Entries = unzipTestEntries(sanitizeTraceZipBuffer(v166Zip, secrets));
    const v166Text = [...v166Entries.values()].map((b) => b.toString('latin1')).join('\n');
    check('Playwright 1.66+ format keeps flat screencast/*.jpeg + raster PNG + visual CSS and drops SVG, cross-ext droppedSha1s, collisions, nested/traversal screencast & _file POST/JSON',
      v166Entries.get('screencast/page@1-1000.jpeg')?.equals(fakeJpegV166) === true
      && v166Entries.get('resources/logo.png')?.equals(fakePngV166) === true
      && v166Entries.get('resources/stylev166.css')?.toString('utf8') === 'body{color:#fff;}'
      && !v166Entries.has('screencast/page@1-bad.json')
      && !v166Entries.has('screencast/nested/sub.jpeg')
      && !v166Entries.has('screencast/../escape.jpeg')
      && !v166Entries.has('screencast/dir\\backslash.jpeg')
      && !v166Entries.has('resources/collided.css')
      && !v166Entries.has('resources/crosshash.jpeg')
      && !v166Entries.has('resources/avatar-pii.svg')
      && !v166Entries.has('resources/slashsecret.json')
      && !v166Entries.has('resources/postv166.json')
      && !v166Entries.has('resources/respv166.json')
      && !v166Text.includes('collided-post-secret')
      && !v166Text.includes('cross-ext-secret-payload')
      && !v166Text.includes('svg-pii-email@corp.test')
      && !v166Text.includes('slash-resp-secret')
      && !v166Text.includes('v166-post-secret')
      && !v166Text.includes('v166-resp-secret'),
      JSON.stringify([...v166Entries.keys()]));
    check('zero sensitive cookies, tokens, hash fragments, Teams ?p=, JSON responses, hidden/meta tokens, or short passcodes survive',
      ![
        'google-live-cookie-999',
        'oauth-live-token-888',
        'csrf-secret-777',
        'set-cookie-secret-555',
        'oauth-auth-code-333',
        'zoom-url-secret-42',
        'short4',
        'hash-secret-333',
        'spa-hash-tok-444',
        'resp-json-secret-222',
        'unreferenced-secret-666',
        'unknown-entry-secret-555',
        'meta-csrf-secret-888',
        'hidden-saml-secret-777',
        'my-passcode-99',
        '1234',
        '5678',
        'body-secret-111',
        'jwt-meeting-token-xyz123',
      ].some((s) => joinedText.includes(s)),
      'sensitive value leaked into sanitized trace');

    const netObj = JSON.parse(entries.get('trace.network')!.toString('utf8').trim().split('\n')[0]);
    check('non-sensitive headers and query params stay intact for debugging',
      netObj.snapshot.request.headers.some((h: { name: string; value: string }) => h.name === 'Content-Type' && h.value === 'application/json')
      && netObj.snapshot.request.url.includes('keep=ok'),
      JSON.stringify(netObj.snapshot.request));

    const traceText = entries.get('trace.trace')!.toString('utf8');
    check('non-secret display name fill and DOM input value are preserved',
      traceText.includes('TINA Bot') && traceText.includes('"__playwright_value_":"TINA Bot"'));

    check('default max join trace cap is 25 MiB (raw guard floor 64 MiB)',
      DEFAULT_MAX_JOIN_TRACE_BYTES === 25 * 1024 * 1024
      && DEFAULT_MAX_RAW_JOIN_TRACE_BYTES === 64 * 1024 * 1024);

    let threw = false;
    try {
      sanitizeTraceZipBuffer(Buffer.from('not-a-valid-zip-file'), secrets);
    } catch {
      threw = true;
    }
    check('corrupt/non-zip input throws (fail-closed)', threw);

    // Reject encrypted ZIP entries (bit 0) and multi-disk EOCD fail-closed.
    const encryptedZip = Buffer.from(rawZip);
    const cdStart = encryptedZip.readUInt32LE(encryptedZip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 16);
    encryptedZip.writeUInt16LE(encryptedZip.readUInt16LE(cdStart + 8) | 1, cdStart + 8);
    let encThrew = false;
    try { sanitizeTraceZipBuffer(encryptedZip, secrets); } catch { encThrew = true; }
    check('encrypted ZIP entry throws (fail-closed)', encThrew);

    const multiDiskZip = Buffer.from(rawZip);
    const eocdPos = multiDiskZip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    multiDiskZip.writeUInt16LE(1, eocdPos + 4);
    let multiThrew = false;
    try { sanitizeTraceZipBuffer(multiDiskZip, secrets); } catch { multiThrew = true; }
    check('multi-disk ZIP EOCD throws (fail-closed)', multiThrew);

    // Truncated / out-of-bounds central directory entry nameLen throws fail-closed.
    const oobCdZip = Buffer.from(rawZip);
    const oobCdStart = oobCdZip.readUInt32LE(oobCdZip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 16);
    oobCdZip.writeUInt16LE(0xffff, oobCdStart + 28); // nameLen past cdOffset + cdSize
    let oobCdErr = '';
    try { sanitizeTraceZipBuffer(oobCdZip, secrets); } catch (e) { oobCdErr = String(e); }
    check('central directory entry exceeding cdOffset+cdSize throws (fail-closed)',
      oobCdErr.includes('central directory entry out of bounds'), oobCdErr);

    // Highly-compressible repetitive trace exceeding maxInflatedEntryBytes fails closed (no OOM).
    const bombTrace = buildTestZip([
      { name: 'trace.trace', data: Buffer.from('{"type":"log","message":"' + 'a'.repeat(50_000) + '"}\n', 'utf8') },
    ]);
    let bombThrew = false;
    try { sanitizeTraceZipBuffer(bombTrace, secrets, { maxInflatedEntryBytes: 1024 }); } catch { bombThrew = true; }
    check('deflate bomb exceeding maxInflatedEntryBytes throws (fail-closed)', bombThrew);
  }

  console.log('\n── 3) JoinTracer lifecycle + race safety ──');
  {
    // Race (Mục 3 review vòng 2 P1 #1): finish('discard') called WHILE tracing.start() is in-flight
    // must wait for start() and still call tracing.stop() so tracing never leaks.
    let resolveStart!: () => void;
    let stopCalls = 0;
    const tracing: TracingLike = {
      start() { return new Promise<void>((r) => { resolveStart = r; }); },
      async stop() { stopCalls++; },
    };
    const tracer = createJoinTracer({ tracing }, makeInv(), { env: {} });
    const pStart = tracer.start();
    const pFinish = tracer.finish('discard', { outcome: 'stopped' });
    resolveStart();
    await Promise.all([pStart, pFinish]);
    check('finish(discard) during in-flight start() still stops tracing once (zero leak)',
      stopCalls === 1 && tracer.savedTrace() === null, `stopCalls=${stopCalls}`);
  }

  {
    // Hung tracing.start() settles within startTimeoutMs without blocking join() or leaking rejections.
    const tracingHungStart: TracingLike = {
      start() { return new Promise<void>(() => { /* hung */ }); },
      async stop() {},
    };
    const tracerHungStart = createJoinTracer({ tracing: tracingHungStart }, makeInv(), {
      env: {},
      startTimeoutMs: 40,
    });
    const t0 = Date.now();
    await tracerHungStart.start();
    check('hung tracing.start settles within startTimeoutMs without blocking', Date.now() - t0 < 1000);
  }

  {
    // Oversized sanitized trace with TINA_JOIN_TRACE_DIR must not leave a file on disk.
    const retainDir = mkdtempSync(join(tmpdir(), 'tina-join-oversized-'));
    try {
      const raw = makeFixtureTraceZip();
      // Pick maxBytes between raw.length (allowed) and sanitized size? To force sanitized > maxBytes,
      // wrap raw with a tiny store entry so sanitized re-encoding or exact boundary triggers — or
      // test sanitizeTraceZipFile directly by setting maxBytes = 100 on a 200-byte raw zip via
      // sanitizeTraceZipBuffer check: actually rawStat.size <= maxBytes already guards raw, and
      // sanitizeTraceZipFile guards cleanBuf.length > maxBytes before writeFile. Test with store=false
      // vs high-entropy small raw? Even simpler: store a tiny trace whose sanitized text expands
      // (adding "[REDACTED]" for a 1-char param `p=x` makes cleanBuf > raw.length!).
      const expandingZip = buildTestZip([
        { name: 'trace.trace', data: Buffer.from(JSON.stringify({ type: 'before', callId: 'c1', method: 'fill', params: { selector: 'input[type="password"]', value: 'x' } }) + '\n', 'utf8') },
      ]);
      const tracingExp: TracingLike = {
        async start() {},
        async stop(opts) { if (opts?.path) writeFileSync(opts.path, expandingZip); },
      };
      const tracerExp = createJoinTracer({ tracing: tracingExp }, makeInv(), {
        env: { TINA_JOIN_TRACE_DIR: retainDir },
        maxBytes: expandingZip.length, // raw passes, expanded "[REDACTED]" sanitized zip exceeds!
      });
      await tracerExp.start();
      const res = await tracerExp.finish('save', { outcome: 'error' });
      const expectedFile = join(retainDir, 'conn-trace-1.join-trace.zip');
      check('oversized sanitized trace with TINA_JOIN_TRACE_DIR writes no leftover file',
        res === null && !existsSync(expectedFile), `res=${res} exists=${existsSync(expectedFile)} raw=${expandingZip.length}`);
    } finally {
      rmSync(retainDir, { recursive: true, force: true });
    }
  }
  {
    let starts = 0;
    const stops: Array<{ path?: string }> = [];
    const tracing: TracingLike = {
      async start() { starts++; },
      async stop(opts) { stops.push(opts ?? {}); },
    };
    const tracer = createJoinTracer({ tracing }, makeInv(), { env: {} });
    await tracer.start();
    const res = await tracer.finish('discard', { outcome: 'admitted' });
    check('admitted join discards trace with stop() and no path',
      starts === 1 && stops.length === 1 && stops[0].path === undefined && res === null && tracer.savedTrace() === null);
  }

  {
    // Race: withdraw('stopped') calls finish('discard') before join() catches closed-page error and calls finish('save').
    let stopCalls = 0;
    const tracing: TracingLike = {
      async start() {},
      async stop(opts) {
        stopCalls++;
        await new Promise((r) => setTimeout(r, 30));
        if (opts?.path) writeFileSync(opts.path, makeFixtureTraceZip());
      },
    };
    const tracer = createJoinTracer({ tracing }, makeInv(), { env: {} });
    await tracer.start();
    const pDiscard = tracer.finish('discard', { outcome: 'stopped' });
    const pSave = tracer.finish('save', { outcome: 'error', reason: 'Target page closed' });
    const [r1, r2] = await Promise.all([pDiscard, pSave]);
    check('racing withdraw discard beats subsequent join-catch save (stop called once, nothing saved)',
      stopCalls === 1 && r1 === null && r2 === null && tracer.savedTrace() === null);
  }

  {
    // Save path: raw zip deleted, sanitized zip kept until cleanup().
    let rawWritten = '';
    const tracing: TracingLike = {
      async start() {},
      async stop(opts) {
        if (opts?.path) {
          rawWritten = opts.path;
          writeFileSync(opts.path, makeFixtureTraceZip());
        }
      },
    };
    const tracer = createJoinTracer({ tracing }, makeInv(), { env: {} });
    await tracer.start();
    const saved = await tracer.finish('save', { outcome: 'rejected', reason: 'host denied' });
    check('failed join writes sanitized zip and removes raw zip immediately',
      saved !== null && existsSync(saved.path) && !existsSync(rawWritten) && saved.bytes > 0);
    const savedPath = saved!.path;
    await saved!.cleanup();
    check('cleanup() removes ephemeral sanitized zip', !existsSync(savedPath));
  }

  {
    // Fail-closed: corrupt zip written by stop() → returns null and cleans up raw file.
    let rawWritten = '';
    const tracing: TracingLike = {
      async start() {},
      async stop(opts) {
        if (opts?.path) {
          rawWritten = opts.path;
          writeFileSync(opts.path, Buffer.from('corrupt-zip-with-google-live-cookie-999'));
        }
      },
    };
    const tracer = createJoinTracer({ tracing }, makeInv(), { env: {} });
    await tracer.start();
    const saved = await tracer.finish('save', { outcome: 'error' });
    check('corrupt raw trace fails closed (saved=null and raw file deleted)',
      saved === null && tracer.savedTrace() === null && !existsSync(rawWritten));
  }

  {
    // Size guard & timeout guard & TINA_JOIN_TRACE=0.
    const tracingBig: TracingLike = {
      async start() {},
      async stop(opts) { if (opts?.path) writeFileSync(opts.path, makeFixtureTraceZip()); },
    };
    const tracerBig = createJoinTracer({ tracing: tracingBig }, makeInv(), { env: {}, maxBytes: 10 });
    await tracerBig.start();
    check('oversized sanitized trace is skipped cleanly', (await tracerBig.finish('save', { outcome: 'timeout' })) === null);

    // Raw trace exceeding sanitized maxBytes (due to droppable JSON/JS blobs) still sanitizes and saves
    // when under maxRawBytes, while exceeding maxRawBytes fails fast before reading.
    const bloatedRawZip = buildTestZip([
      { name: 'trace.trace', data: Buffer.from('{"type":"log","message":"lobby timeout"}\n', 'utf8') },
      { name: 'resources/huge-bundle.json', data: Buffer.from('x'.repeat(16_384), 'utf8'), store: true },
    ]);
    const tracingBloated: TracingLike = {
      async start() {},
      async stop(opts) { if (opts?.path) writeFileSync(opts.path, bloatedRawZip); },
    };
    const tracerRecovered = createJoinTracer({ tracing: tracingBloated }, makeInv(), {
      env: {},
      maxBytes: 2_048,
      maxRawBytes: 65_536,
    });
    await tracerRecovered.start();
    const recovered = await tracerRecovered.finish('save', { outcome: 'timeout' });
    check('raw trace > maxBytes still saves when sanitized size <= maxBytes (under maxRawBytes)',
      recovered !== null && bloatedRawZip.length > 2_048 && recovered.bytes <= 2_048,
      `raw=${bloatedRawZip.length} clean=${recovered?.bytes}`);
    await recovered?.cleanup();

    const tracerRawExceeded = createJoinTracer({ tracing: tracingBloated }, makeInv(), {
      env: {},
      maxBytes: 2_048,
      maxRawBytes: 4_096,
    });
    await tracerRawExceeded.start();
    check('raw trace > maxRawBytes is skipped before reading into memory',
      (await tracerRawExceeded.finish('save', { outcome: 'timeout' })) === null);

    let unhandledCount = 0;
    const onUnhandled = () => { unhandledCount++; };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectLate!: (e: Error) => void;
      const tracingHang: TracingLike = {
        async start() {},
        stop() { return new Promise<void>((_, reject) => { rejectLate = reject; }); },
      };
      const tracerHang = createJoinTracer({ tracing: tracingHang }, makeInv(), { env: {}, stopTimeoutMs: 40 });
      await tracerHang.start();
      const t0 = Date.now();
      const hangRes = await tracerHang.finish('save', { outcome: 'error' });
      // Simulate context.close() rejecting the pending tracing.stop() AFTER timeout already fired.
      rejectLate(new Error('browser context closed late'));
      await new Promise((r) => setTimeout(r, 40));
      check('hung tracing.stop settles within stopTimeoutMs and late rejection causes zero unhandledRejection',
        hangRes === null && Date.now() - t0 < 1000 && unhandledCount === 0,
        `unhandledCount=${unhandledCount}`);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    let disabledStarts = 0;
    const tracerOff = createJoinTracer(
      { tracing: { async start() { disabledStarts++; }, async stop() {} } },
      makeInv(),
      { env: { TINA_JOIN_TRACE: '0' } },
    );
    await tracerOff.start();
    await tracerOff.finish('save', { outcome: 'error' });
    check('TINA_JOIN_TRACE=0 never starts tracing', disabledStarts === 0 && tracerOff.savedTrace() === null);
  }

  console.log('\n── 4) teardown upload over real loopback HTTP + cleanup ──');
  {
    const received: Array<{ auth?: string; body: Buffer }> = [];
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push({ auth: req.headers.authorization, body: Buffer.concat(chunks) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'stored', storage_path: 'signal/7/77/conn-trace-1/join-trace.zip' }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/internal/recordings/upload`;
    try {
      const tracing: TracingLike = {
        async start() {},
        async stop(opts) { if (opts?.path) writeFileSync(opts.path, makeFixtureTraceZip()); },
      };
      const inv = makeInv({ recordingUploadUrl: url });
      const tracer = createJoinTracer({ tracing }, inv, { env: {} });
      await tracer.start();
      const saved = await tracer.finish('save', { outcome: 'rejected' });
      const tracePath = saved!.path;
      const up = await uploadJoinTrace(saved, { inv });
      const bodyStr = received[0]?.body.toString('latin1') ?? '';
      check('uploadJoinTrace streams multipart join-trace.zip with application/zip + Bearer auth',
        up.status === 'uploaded'
        && received.length === 1
        && received[0].auth === 'Bearer internal-secret-abc987'
        && bodyStr.includes('"media_type":"signal"')
        && bodyStr.includes('"media_format":"zip"')
        && bodyStr.includes('"part":"join-trace"')
        && bodyStr.includes('filename="join-trace.zip"')
        && bodyStr.includes('Content-Type: application/zip'),
        JSON.stringify({ up, auth: received[0]?.auth }));
      check('ephemeral trace file is cleaned up after upload', !existsSync(tracePath));
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }

  {
    // Failed upload never throws and still cleans up temp file; TINA_JOIN_TRACE_DIR retains local copy.
    const retainDir = mkdtempSync(join(tmpdir(), 'tina-join-retain-'));
    try {
      const tracing: TracingLike = {
        async start() {},
        async stop(opts) { if (opts?.path) writeFileSync(opts.path, makeFixtureTraceZip()); },
      };
      const inv = makeInv({ recordingUploadUrl: 'http://127.0.0.1:1/unreachable' });
      const tracer = createJoinTracer({ tracing }, inv, { env: { TINA_JOIN_TRACE_DIR: retainDir } });
      await tracer.start();
      const saved = await tracer.finish('save', { outcome: 'error' });
      const up = await uploadJoinTrace(saved, {
        inv,
        upload: async () => { throw new Error('simulated S3 outage'); },
      });
      check('failed upload returns failed without throwing', up.status === 'failed');
      check('TINA_JOIN_TRACE_DIR retains sanitized zip on disk',
        saved !== null && existsSync(saved.path) && readFileSync(saved.path).subarray(0, 4).equals(Buffer.from('PK\x03\x04')));
    } finally {
      rmSync(retainDir, { recursive: true, force: true });
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error('❌ FAIL —', e?.stack || e);
  process.exit(1);
});
