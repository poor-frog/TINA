/**
 * Automatic Playwright/Patchright tracing during the join phase, with sanitized `join-trace.zip`
 * upload on join failure.
 *
 * Lifecycle:
 *   1. `start()` runs right before `joinMeeting()` — records screenshots + DOM snapshots (no JS
 *      sources) ONLY during the join+admission window.
 *   2. On `admitted` or user-initiated `withdraw('stopped')`: `finish('discard')` stops tracing
 *      without writing a zip so zero trace overhead runs during the live meeting and zero S3
 *      bytes are spent on healthy or user-cancelled joins.
 *   3. On join failure (`rejected`, `timeout`, `blocked`, `auth_missing`, `error`, or thrown
 *      exception): `finish('save')` writes a raw trace zip (bounded timeout), sanitizes all
 *      sensitive headers/cookies/POST bodies/passcodes/URL tokens fail-closed into a clean zip,
 *      and deletes the raw zip immediately.
 *   4. At bot teardown (`index.ts` `finally`), `uploadJoinTrace()` streams the sanitized zip to
 *      meeting-api's internal signal upload endpoint (`part: 'join-trace'`, `media_format: 'zip'`),
 *      landing at `signal/{user_id}/{meeting_id}/{session_uid}/join-trace.zip` — under the same
 *      S3 keyspace and budget janitor as `botlog.txt`, without touching user-facing recordings.
 *
 * Fail-open on tracing, fail-closed on sanitization:
 *   • Tracing or upload errors NEVER alter the join verdict, lifecycle events, or exit code.
 *   • Sanitization errors NEVER fall back to uploading the raw unsanitized zip.
 */
import { mkdtempSync, mkdirSync } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { Invocation } from './config.js';
import { streamingTapeUploader, type TapeUploader } from './signal-upload.js';
import { signalEvent } from './telemetry.js';

/** Hard cap on a single sanitized join trace zip (25 MiB). Keeps both bot sanitizer heap and
 *  meeting-api's in-memory upload buffer well-bounded while comfortably covering multi-minute joins. */
export const DEFAULT_MAX_JOIN_TRACE_BYTES = 25 * 1024 * 1024;
/** Hard cap on the raw unsanitized `trace.zip` before reading into memory (64 MiB floor, or 4×
 *  `maxBytes`). Multi-minute Meet/Teams lobby traces accumulate large JS/JSON bundles that Pass 2
 *  strips out; capping raw size at the sanitized limit would discard recoverable failure traces. */
export const DEFAULT_MAX_RAW_JOIN_TRACE_BYTES = 64 * 1024 * 1024;
/** Hard cap on any single inflated entry inside `trace.zip` (64 MiB) so a highly-compressible
 *  15-minute lobby polling trace cannot OOM-kill (`exit 137`) the bot during teardown. */
export const DEFAULT_MAX_INFLATED_ENTRY_BYTES = 64 * 1024 * 1024;
/** Bounded wait for `context.tracing.start(...)` so a wedged CDP target cannot block `join()`. */
export const DEFAULT_TRACE_START_TIMEOUT_MS = 5_000;
/** Bounded wait for `context.tracing.stop(...)` so a wedged browser cannot hang teardown. */
export const DEFAULT_TRACE_STOP_TIMEOUT_MS = 10_000;
/** Bounded single-attempt upload timeout inside the container SIGTERM grace window. */
export const DEFAULT_JOIN_TRACE_UPLOAD_TIMEOUT_MS = 15_000;

/** Structural slice of Playwright/Patchright `BrowserContext['tracing']` for offline testability. */
export interface TracingLike {
  start(options?: {
    title?: string;
    screenshots?: boolean;
    snapshots?: boolean;
    sources?: boolean;
  }): Promise<unknown>;
  stop(options?: { path?: string }): Promise<void>;
}

export interface BrowserContextWithTracing {
  tracing?: TracingLike;
}

export interface SavedJoinTrace {
  path: string;
  bytes: number;
  outcome?: string;
  reason?: string;
  /** Removes ephemeral temp files (no-op when `TINA_JOIN_TRACE_DIR` retained the file). */
  cleanup: () => Promise<void>;
}

export interface JoinTracer {
  start(): Promise<void>;
  finish(disposition: 'discard' | 'save', meta?: { outcome?: string; reason?: string }): Promise<SavedJoinTrace | null>;
  savedTrace(): SavedJoinTrace | null;
}

export interface CreateJoinTracerOptions {
  env?: NodeJS.ProcessEnv;
  maxBytes?: number;
  maxRawBytes?: number;
  startTimeoutMs?: number;
  stopTimeoutMs?: number;
  maxInflatedEntryBytes?: number;
  log?: (msg: string) => void;
}

export interface JoinTraceUploadOptions {
  inv: Invocation;
  env?: NodeJS.ProcessEnv;
  upload?: TapeUploader;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface JoinTraceUploadResult {
  status: 'uploaded' | 'skipped' | 'failed';
  bytes?: number;
  reason?: string;
}

/** Auto join tracing is ON by default; set `TINA_JOIN_TRACE=0` or `false` to disable. */
export function isJoinTraceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.TINA_JOIN_TRACE?.trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off';
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function safeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'session';
}

async function runBounded<T>(fn: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let op: Promise<T>;
  try {
    op = Promise.resolve(fn());
  } catch (e) {
    op = Promise.reject(e);
  }
  // Prevent Node unhandledRejection if `op` rejects after the timeout has already won the race.
  op.catch(() => { /* handled via race or dropped after timeout */ });
  try {
    return await Promise.race([
      op,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── Secret collection & trace redaction ──────────────────────────────────────────────────────────

const SENSITIVE_HEADER_RE =
  /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$|secret|token|cookie|auth|credential|passwd|password|session/i;
// Includes `p` (MS Teams short-link `?p=<passcode>`, #892 A4) and OAuth/Zoom/Jitsi query & hash tokens.
const SENSITIVE_QUERY_PARAM_RE =
  /^(p|pwd|pass|passcode|password|token|access_token|id_token|refresh_token|auth|key|api_key|apikey|secret|sig|signature|code|session|cookie|jwt|bearer)$/i;
// Includes `lockkey` (Jitsi room-password input `input[name="lockKey"]`) and CSRF/SAML fields.
const SENSITIVE_SELECTOR_RE = /password|passcode|passwd|lockkey|secret|pin|token|csrf|xsrf|saml/i;
const INPUT_ACTION_METHODS = new Set(['fill', 'type', 'pressSequentially', 'insertText']);
const EMBEDDED_URL_RE = /https?:\/\/[^\s"'<>\\)]+/g;
const RASTER_IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif)$/i;
const SCREENCAST_ENTRY_RE = /^screencast\/[^/\\]+\.(jpe?g|png|webp|gif)$/i;
const SAFE_VISUAL_ASSET_MIMES = new Set([
  'text/css',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'application/font-woff',
  'application/font-woff2',
  'application/vnd.ms-fontobject',
  'application/x-font-ttf',
  'application/x-font-woff',
]);

function isSafeVisualAssetMime(mimeType: string): boolean {
  const base = mimeType.split(';', 1)[0].trim().toLowerCase();
  if (!base) return false;
  // Explicitly disallow image/svg+xml (XML/text can carry scripts, PII, or data URIs).
  return base.startsWith('font/') || SAFE_VISUAL_ASSET_MIMES.has(base);
}

function extractSensitiveParamsFromQuery(query: string, sink: Array<string | undefined>): void {
  if (!query) return;
  const params = new URLSearchParams(query);
  for (const [k, v] of params.entries()) {
    if (SENSITIVE_QUERY_PARAM_RE.test(k) && v) sink.push(v);
  }
}

/** Extract secret values carried in an invocation so they are scrubbed even if echoed in DOM/logs. */
export function collectInvocationSecrets(inv: Invocation): string[] {
  const raw: Array<string | undefined> = [
    inv.passcode,
    inv.token,
    inv.internalSecret,
    inv.s3AccessKey,
    inv.s3SecretKey,
    inv.transcriptionServiceToken,
  ];
  if (inv.meetingUrl) {
    try {
      const parsed = new URL(inv.meetingUrl);
      if (parsed.password) raw.push(parsed.password);
      for (const [k, v] of parsed.searchParams.entries()) {
        if (SENSITIVE_QUERY_PARAM_RE.test(k) && v) raw.push(v);
      }
      if (parsed.hash.length > 1) {
        const frag = parsed.hash.slice(1);
        const qIdx = frag.indexOf('?');
        if (qIdx >= 0) extractSensitiveParamsFromQuery(frag.slice(qIdx + 1), raw);
        else if (frag.includes('=')) extractSensitiveParamsFromQuery(frag, raw);
      }
    } catch { /* non-URL string; ignore */ }
  }
  const out = new Set<string>();
  for (const val of raw) {
    const trimmed = val?.trim();
    if (!trimmed) continue;
    out.add(trimmed);
  }
  return [...out];
}

function buildSecretVariants(secrets: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const s of secrets) {
    // Only globally replace strings of length >= 6 so short numeric passcodes cannot corrupt
    // unrelated identifiers or timestamps; short passcodes are still caught structurally in URL
    // query/hash params, input actions, and DOM frame-snapshots.
    if (s.length < 6) continue;
    variants.add(s);
    try {
      const enc = encodeURIComponent(s);
      if (enc.length >= 6) variants.add(enc);
    } catch { /* ignore */ }
  }
  // Longest first so shorter substrings do not partially mask longer tokens.
  return [...variants].sort((a, b) => b.length - a.length);
}

function scrubString(text: string, variants: readonly string[]): string {
  let out = text;
  for (const v of variants) {
    if (out.includes(v)) out = out.split(v).join('[REDACTED]');
  }
  return out;
}

function redactParamString(query: string): { text: string; mutated: boolean } {
  const params = new URLSearchParams(query);
  let mutated = false;
  for (const key of [...params.keys()]) {
    if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
      params.set(key, 'REDACTED');
      mutated = true;
    }
  }
  return { text: mutated ? params.toString() : query, mutated };
}

function redactHashFragment(hash: string): { hash: string; mutated: boolean } {
  if (!hash || hash === '#') return { hash, mutated: false };
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  const qIdx = body.indexOf('?');
  if (qIdx >= 0) {
    const res = redactParamString(body.slice(qIdx + 1));
    return res.mutated
      ? { hash: `#${body.slice(0, qIdx + 1)}${res.text}`, mutated: true }
      : { hash, mutated: false };
  }
  if (body.includes('=')) {
    const res = redactParamString(body);
    return res.mutated ? { hash: `#${res.text}`, mutated: true } : { hash, mutated: false };
  }
  return { hash, mutated: false };
}

function redactUrl(rawUrl: string, variants: readonly string[]): string {
  let out = rawUrl;
  try {
    const parsed = new URL(rawUrl);
    let mutated = false;
    if (parsed.password) {
      parsed.password = 'REDACTED';
      mutated = true;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, 'REDACTED');
        mutated = true;
      }
    }
    const redactedHash = redactHashFragment(parsed.hash);
    if (redactedHash.mutated) {
      parsed.hash = redactedHash.hash;
      mutated = true;
    }
    if (mutated) out = parsed.toString();
  } catch { /* relative or non-standard URL; still scrub literal secrets below */ }
  return scrubString(out, variants);
}

function scrubTextWithUrls(text: string, variants: readonly string[]): string {
  let out = text;
  if (out.includes('http://') || out.includes('https://')) {
    out = out.replace(EMBEDDED_URL_RE, (match) => redactUrl(match, variants));
  }
  return variants.length > 0 ? scrubString(out, variants) : out;
}

function scrubStringsDeep(value: unknown, variants: readonly string[]): unknown {
  if (typeof value === 'string') {
    return scrubTextWithUrls(value, variants);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = scrubStringsDeep(value[i], variants);
    return value;
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      rec[k] = scrubStringsDeep(rec[k], variants);
    }
    return rec;
  }
  return value;
}

const DOM_VALUE_ATTR_RE = /^(value|__playwright_.*value_*)$/i;

/** Walk Playwright's serialized DOM snapshot tree (`["TAG", { attrs }, ...children]`) and redact:
 *   • `value` and Playwright's `__playwright_value_` (single trailing underscore!) on any password,
 *     hidden, or sensitive `<input>`/`<textarea>` regardless of length (so short 4-digit passcodes
 *     and CSRF/SAML hidden fields never leak);
 *   • `content` on sensitive `<meta>` tags (e.g. `<meta name="csrf-token" content="...">`). */
function redactDomSnapshotNode(node: unknown, exactSecrets: ReadonlySet<string>): void {
  if (!Array.isArray(node)) return;
  if (typeof node[0] === 'string' && node[1] && typeof node[1] === 'object' && !Array.isArray(node[1])) {
    const tag = node[0].toUpperCase();
    const attrs = node[1] as Record<string, unknown>;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const typeAttr = typeof attrs.type === 'string' ? attrs.type.toLowerCase() : '';
      const valueKeys = Object.keys(attrs).filter((k) => DOM_VALUE_ATTR_RE.test(k));
      const hasExactSecretValue = valueKeys.some((k) => typeof attrs[k] === 'string' && exactSecrets.has(attrs[k] as string));
      const isSensitive =
        typeAttr === 'password'
        || typeAttr === 'hidden'
        || SENSITIVE_SELECTOR_RE.test(String(attrs.name ?? ''))
        || SENSITIVE_SELECTOR_RE.test(String(attrs.id ?? ''))
        || SENSITIVE_SELECTOR_RE.test(String(attrs.placeholder ?? ''))
        || SENSITIVE_SELECTOR_RE.test(String(attrs['aria-label'] ?? ''))
        || hasExactSecretValue;
      if (isSensitive) {
        for (const k of valueKeys) attrs[k] = '[REDACTED]';
      }
    } else if (tag === 'META') {
      const metaKey = `${attrs.name ?? ''} ${attrs.property ?? ''} ${attrs['http-equiv'] ?? ''}`;
      const content = typeof attrs.content === 'string' ? attrs.content : undefined;
      if (SENSITIVE_SELECTOR_RE.test(metaKey) || (content !== undefined && exactSecrets.has(content))) {
        if ('content' in attrs) attrs.content = '[REDACTED]';
      }
    }
    for (let i = 2; i < node.length; i++) redactDomSnapshotNode(node[i], exactSecrets);
    return;
  }
  for (let i = 0; i < node.length; i++) redactDomSnapshotNode(node[i], exactSecrets);
}

function redactHeaders(headers: unknown): void {
  if (!Array.isArray(headers)) return;
  for (const item of headers) {
    if (!item || typeof item !== 'object') continue;
    const h = item as Record<string, unknown>;
    if (typeof h.name === 'string' && SENSITIVE_HEADER_RE.test(h.name)) {
      h.value = '[REDACTED]';
    }
  }
}

function redactCookies(cookies: unknown): void {
  if (!Array.isArray(cookies)) return;
  for (const item of cookies) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    if ('value' in c) c.value = '[REDACTED]';
  }
}

function redactQueryString(qs: unknown): void {
  if (!Array.isArray(qs)) return;
  for (const item of qs) {
    if (!item || typeof item !== 'object') continue;
    const q = item as Record<string, unknown>;
    if (typeof q.name === 'string' && SENSITIVE_QUERY_PARAM_RE.test(q.name)) {
      q.value = '[REDACTED]';
    }
  }
}

function extractNetworkResourceRefs(obj: Record<string, unknown>): string[] {
  const refs: string[] = [];
  for (const key of ['_sha1', '_file'] as const) {
    const raw = typeof obj[key] === 'string' ? (obj[key] as string).trim() : '';
    if (!raw) continue;
    const normalized = raw.replace(/^(?:\.\/|\/)+/, '');
    refs.push(normalized.startsWith('resources/') ? normalized.slice('resources/'.length) : normalized);
  }
  return refs;
}

/** Record both exact ref and stem (before first `.`) in `droppedSha1s` so fail-closed drops
 *  block cross-extension collisions (e.g. `_file: "resources/deadbeef.json"` blocks `deadbeef.jpeg`). */
function recordDroppedResourceRefs(dropped: Set<string>, refs: readonly string[]): void {
  for (const ref of refs) {
    dropped.add(ref);
    const dot = ref.indexOf('.');
    if (dot > 0) dropped.add(ref.slice(0, dot));
  }
}

function sanitizeNetworkNdjson(
  content: string,
  variants: readonly string[],
  droppedSha1s: Set<string>,
  keptVisualSha1s: Set<string>,
): string {
  const lines = content.split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      out.push(scrubTextWithUrls(line, variants));
      continue;
    }
    const snap = obj.snapshot as Record<string, unknown> | undefined;
    if (snap && typeof snap === 'object') {
      const req = snap.request as Record<string, unknown> | undefined;
      if (req && typeof req === 'object') {
        if (typeof req.url === 'string') req.url = redactUrl(req.url, variants);
        redactHeaders(req.headers);
        redactCookies(req.cookies);
        redactQueryString(req.queryString);
        const postData = req.postData as Record<string, unknown> | undefined;
        if (postData && typeof postData === 'object') {
          recordDroppedResourceRefs(droppedSha1s, extractNetworkResourceRefs(postData));
          req.postData = {
            mimeType: typeof postData.mimeType === 'string' ? postData.mimeType : 'application/octet-stream',
            text: '[REDACTED]',
          };
        }
      }
      const res = snap.response as Record<string, unknown> | undefined;
      if (res && typeof res === 'object') {
        redactHeaders(res.headers);
        redactCookies(res.cookies);
        if (typeof res.redirectURL === 'string' && res.redirectURL) {
          res.redirectURL = redactUrl(res.redirectURL, variants);
        }
        const resContent = res.content as Record<string, unknown> | undefined;
        if (resContent && typeof resContent === 'object') {
          const mimeType = typeof resContent.mimeType === 'string' ? resContent.mimeType : '';
          const refs = extractNetworkResourceRefs(resContent);
          if (isSafeVisualAssetMime(mimeType)) {
            for (const ref of refs) keptVisualSha1s.add(ref);
          } else {
            recordDroppedResourceRefs(droppedSha1s, refs);
            res.content = {
              size: typeof resContent.size === 'number' ? resContent.size : 0,
              mimeType: mimeType || 'application/octet-stream',
              text: '[REDACTED]',
            };
          }
        }
      }
    }
    scrubStringsDeep(obj, variants);
    out.push(JSON.stringify(obj));
  }
  return out.length > 0 ? `${out.join('\n')}\n` : '';
}

function sanitizeTraceNdjson(
  content: string,
  exactSecrets: readonly string[],
  variants: readonly string[],
): string {
  const exactSet = new Set(exactSecrets.filter((s) => s.length > 0));
  const redactedCallIds = new Set<string>();
  const lines = content.split('\n');
  const out: string[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      out.push(scrubTextWithUrls(line, variants));
      continue;
    }
    if (obj.type === 'before' && typeof obj.method === 'string' && INPUT_ACTION_METHODS.has(obj.method)) {
      const params = obj.params as Record<string, unknown> | undefined;
      if (params && typeof params === 'object') {
        const selector = typeof params.selector === 'string' ? params.selector : '';
        const val = typeof params.value === 'string' ? params.value
          : typeof params.text === 'string' ? params.text : undefined;
        const isSensitiveInput = SENSITIVE_SELECTOR_RE.test(selector) || (val !== undefined && exactSet.has(val));
        if (isSensitiveInput) {
          if (typeof params.value === 'string') params.value = '[REDACTED]';
          if (typeof params.text === 'string') params.text = '[REDACTED]';
          if (typeof obj.callId === 'string') redactedCallIds.add(obj.callId);
        }
      }
    } else if (obj.type === 'log' && typeof obj.callId === 'string' && redactedCallIds.has(obj.callId)) {
      obj.message = '[REDACTED input action]';
    } else if (obj.type === 'frame-snapshot') {
      const snap = obj.snapshot as Record<string, unknown> | undefined;
      if (snap && Array.isArray(snap.html)) {
        redactDomSnapshotNode(snap.html, exactSet);
      }
    }
    scrubStringsDeep(obj, variants);
    out.push(JSON.stringify(obj));
  }
  return out.length > 0 ? `${out.join('\n')}\n` : '';
}

// ── Minimal pure-Node ZIP parser + writer (STORE=0 and DEFLATE=8) ────────────────────────────────

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface RawZipEntry {
  name: string;
  method: number;
  crc: number;
  compressed: Buffer;
  uncompressedSize: number;
  modTime: number;
  modDate: number;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

function readZipEntries(buf: Buffer): RawZipEntry[] {
  if (buf.length < 22) throw new Error('zip too small');
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD && buf.readUInt16LE(i + 20) === buf.length - i - 22) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('zip EOCD not found');

  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (diskNum !== 0 || cdStartDisk !== 0 || entriesOnDisk !== entryCount) {
    throw new Error('multi-disk ZIP archives are not supported by trace sanitizer');
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported by trace sanitizer');
  }
  if (cdOffset + cdSize > eocdOffset) throw new Error('zip central directory out of bounds');

  const entries: RawZipEntry[] = [];
  let pos = cdOffset;
  for (let idx = 0; idx < entryCount; idx++) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== SIG_CENTRAL) {
      throw new Error(`invalid central directory entry at index ${idx}`);
    }
    const flags = buf.readUInt16LE(pos + 8);
    if ((flags & 1) !== 0) {
      throw new Error(`encrypted zip entry at index ${idx} is not supported`);
    }
    const method = buf.readUInt16LE(pos + 10);
    if (method !== 0 && method !== 8) {
      throw new Error(`unsupported zip compression method ${method}`);
    }
    const modTime = buf.readUInt16LE(pos + 12);
    const modDate = buf.readUInt16LE(pos + 14);
    const crc = buf.readUInt32LE(pos + 16);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('ZIP64 entry sizes are not supported by trace sanitizer');
    }
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cdOffset + cdSize) {
      throw new Error(`central directory entry out of bounds at index ${idx}`);
    }
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos = nextPos;

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== SIG_LOCAL) {
      throw new Error(`invalid local header for ${name}`);
    }
    const localFlags = buf.readUInt16LE(localOffset + 6);
    if ((localFlags & 1) !== 0) {
      throw new Error(`encrypted local header for ${name} is not supported`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) throw new Error(`entry payload out of bounds for ${name}`);

    entries.push({
      name,
      method,
      crc,
      compressed: buf.subarray(dataStart, dataEnd),
      uncompressedSize,
      modTime,
      modDate,
    });
  }
  return entries;
}

function inflateEntry(entry: RawZipEntry, maxOutputLength: number): Buffer {
  if (entry.uncompressedSize > maxOutputLength) {
    throw new Error(`zip entry ${entry.name} uncompressed size ${entry.uncompressedSize} exceeds ${maxOutputLength}`);
  }
  if (entry.method === 0) {
    if (entry.compressed.length > maxOutputLength) {
      throw new Error(`zip entry ${entry.name} stored size ${entry.compressed.length} exceeds ${maxOutputLength}`);
    }
    return Buffer.from(entry.compressed);
  }
  return inflateRawSync(entry.compressed, { maxOutputLength });
}

function writeZipEntries(entries: readonly RawZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4);               // version needed (2.0)
    local.writeUInt16LE(0x0800, 6);           // UTF-8 filename flag
    local.writeUInt16LE(e.method, 8);
    local.writeUInt16LE(e.modTime, 10);
    local.writeUInt16LE(e.modDate, 12);
    local.writeUInt32LE(e.crc >>> 0, 14);
    local.writeUInt32LE(e.compressed.length >>> 0, 18);
    local.writeUInt32LE(e.uncompressedSize >>> 0, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);               // extra len
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(SIG_CENTRAL, 0);
    central.writeUInt16LE(20, 4);             // version made by
    central.writeUInt16LE(20, 6);             // version needed
    central.writeUInt16LE(0x0800, 8);         // UTF-8 filename flag
    central.writeUInt16LE(e.method, 10);
    central.writeUInt16LE(e.modTime, 12);
    central.writeUInt16LE(e.modDate, 14);
    central.writeUInt32LE(e.crc >>> 0, 16);
    central.writeUInt32LE(e.compressed.length >>> 0, 20);
    central.writeUInt32LE(e.uncompressedSize >>> 0, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);             // extra len
    central.writeUInt16LE(0, 32);             // comment len
    central.writeUInt16LE(0, 34);             // disk number
    central.writeUInt16LE(0, 36);             // internal attrs
    central.writeUInt32LE(0, 38);             // external attrs
    central.writeUInt32LE(offset >>> 0, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, e.compressed);
    centralParts.push(central);
    offset += local.length + e.compressed.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function matchesSha1Set(entryName: string, sha1Set: ReadonlySet<string>): boolean {
  if (sha1Set.size === 0 || !entryName.startsWith('resources/')) return false;
  const rel = entryName.slice('resources/'.length);
  if (sha1Set.has(rel)) return true;
  const dot = rel.indexOf('.');
  return dot > 0 && sha1Set.has(rel.slice(0, dot));
}

export interface SanitizeTraceOptions {
  /** Max inflated bytes allowed for any single entry inside `trace.zip` (default 64 MiB). */
  maxInflatedEntryBytes?: number;
}

/**
 * Sanitize a Playwright `trace.zip` buffer in-memory:
 *   • Redacts sensitive HTTP headers (`Cookie`, `Set-Cookie`, `Authorization`, `*token*`, `*secret*`),
 *     request/response cookie values, sensitive query/hash params (`p`, `pwd`, `id_token`, `code`, …),
 *     strips `request.postData` and non-visual `response.content`.
 *   • Uses a strict ALLOWLIST for `screencast/*` and `resources/*`: keeps ONLY flat raster frames
 *     under `screencast/<file>.{jpeg,png,webp,gif}` (Playwright >=1.66) and `resources/*` raster
 *     images or visual CSS/font/image assets recorded in `keptVisualSha1s` (never in `droppedSha1s`,
 *     supporting both `_sha1` and `_file`); all other entries (`.json`, `.html`, `.dat`, `.txt`,
 *     `.js`, nested paths, unreferenced blobs) are dropped by default.
 *   • Redacts password/hidden/sensitive `<input>`/`<textarea>` values, sensitive `<meta>` tags,
 *     and `fill`/`type`/`insertText` action values & logs regardless of passcode length.
 *   • Scrubs embedded URLs and explicit invocation secrets across `*.trace`, `*.network`, `*.stacks`.
 *   • Bounds `inflateRawSync` output per entry (`maxInflatedEntryBytes`) to prevent OOM on long traces.
 * Throws on invalid/encrypted/oversized/unsupported archives so callers fail CLOSED.
 */
export function sanitizeTraceZipBuffer(
  input: Buffer,
  secrets: readonly string[] = [],
  opts: SanitizeTraceOptions = {},
): Buffer {
  const maxInflated = opts.maxInflatedEntryBytes ?? DEFAULT_MAX_INFLATED_ENTRY_BYTES;
  const entries = readZipEntries(input);
  const variants = buildSecretVariants(secrets);
  const droppedSha1s = new Set<string>();
  const keptVisualSha1s = new Set<string>();
  const sanitizedNetwork = new Map<string, RawZipEntry>();

  // Pass 1: sanitize `*.network` entries first to discover POST bodies & visual vs non-visual assets.
  for (const e of entries) {
    if (!e.name.endsWith('.network')) continue;
    const rawText = inflateEntry(e, maxInflated).toString('utf8');
    const cleanText = sanitizeNetworkNdjson(rawText, variants, droppedSha1s, keptVisualSha1s);
    const cleanBuf = Buffer.from(cleanText, 'utf8');
    sanitizedNetwork.set(e.name, {
      ...e,
      method: 8,
      crc: crc32(cleanBuf),
      compressed: deflateRawSync(cleanBuf),
      uncompressedSize: cleanBuf.length,
    });
  }

  // Pass 2: strict allowlist assembly — sanitized .network/.trace/.stacks + allowlisted resources.
  const outEntries: RawZipEntry[] = [];
  for (const e of entries) {
    const netEntry = sanitizedNetwork.get(e.name);
    if (netEntry) {
      outEntries.push(netEntry);
      continue;
    }
    if (e.name.endsWith('.trace')) {
      const rawText = inflateEntry(e, maxInflated).toString('utf8');
      const cleanText = sanitizeTraceNdjson(rawText, secrets, variants);
      const cleanBuf = Buffer.from(cleanText, 'utf8');
      outEntries.push({
        ...e,
        method: 8,
        crc: crc32(cleanBuf),
        compressed: deflateRawSync(cleanBuf),
        uncompressedSize: cleanBuf.length,
      });
      continue;
    }
    if (e.name.endsWith('.stacks')) {
      const rawText = inflateEntry(e, maxInflated).toString('utf8');
      const cleanBuf = Buffer.from(scrubTextWithUrls(rawText, variants), 'utf8');
      outEntries.push({
        ...e,
        method: 8,
        crc: crc32(cleanBuf),
        compressed: deflateRawSync(cleanBuf),
        uncompressedSize: cleanBuf.length,
      });
      continue;
    }
    if (e.name.startsWith('screencast/')) {
      // Playwright >=1.66 stores flat screencast frames under `screencast/<pageId>-<ts>.jpeg`.
      if (SCREENCAST_ENTRY_RE.test(e.name)) {
        outEntries.push(e);
      }
      continue;
    }
    if (e.name.startsWith('resources/')) {
      const isDropped = matchesSha1Set(e.name, droppedSha1s);
      const isKeptVisual = matchesSha1Set(e.name, keptVisualSha1s);
      const isRasterScreenshot = RASTER_IMAGE_EXT_RE.test(e.name);
      if (!isDropped && (isKeptVisual || isRasterScreenshot)) {
        outEntries.push(e);
      }
      // All other resources/* (.json, .html, .dat, .txt, .js, unreferenced blobs) are dropped.
      continue;
    }
    // Unknown non-allowlisted top-level entries are dropped fail-closed.
  }
  return writeZipEntries(outEntries);
}

/** Read, sanitize, and (if within `maxBytes`) write a Playwright `trace.zip`. Returns written byte
 *  length, or `null` when the sanitized archive exceeds `maxBytes` (without writing `cleanPath`).
 *  Throws on sanitization failure so callers fail closed. */
export async function sanitizeTraceZipFile(
  rawPath: string,
  cleanPath: string,
  secrets: readonly string[] = [],
  opts: SanitizeTraceOptions & { maxBytes?: number } = {},
): Promise<number | null> {
  const rawBuf = await readFile(rawPath);
  const cleanBuf = sanitizeTraceZipBuffer(rawBuf, secrets, opts);
  if (opts.maxBytes !== undefined && cleanBuf.length > opts.maxBytes) {
    return null;
  }
  await writeFile(cleanPath, cleanBuf);
  return cleanBuf.length;
}

// ── JoinTracer controller ────────────────────────────────────────────────────────────────────────

export function createJoinTracer(
  context: BrowserContextWithTracing | null | undefined,
  inv: Invocation,
  opts: CreateJoinTracerOptions = {},
): JoinTracer {
  const env = opts.env ?? process.env;
  const enabled = isJoinTraceEnabled(env);
  const maxBytes = opts.maxBytes ?? parsePositiveInt(env.TINA_JOIN_TRACE_MAX_BYTES, DEFAULT_MAX_JOIN_TRACE_BYTES);
  const maxRawBytes = opts.maxRawBytes
    ?? parsePositiveInt(env.TINA_JOIN_TRACE_MAX_RAW_BYTES, Math.max(maxBytes * 4, DEFAULT_MAX_RAW_JOIN_TRACE_BYTES));
  const startTimeoutMs = opts.startTimeoutMs ?? DEFAULT_TRACE_START_TIMEOUT_MS;
  const stopTimeoutMs = opts.stopTimeoutMs ?? DEFAULT_TRACE_STOP_TIMEOUT_MS;
  const maxInflatedEntryBytes = opts.maxInflatedEntryBytes ?? DEFAULT_MAX_INFLATED_ENTRY_BYTES;
  const retainDir = env.TINA_JOIN_TRACE_DIR?.trim() || undefined;
  const log = opts.log ?? ((m: string) => console.log(m));
  const sessionId = safeFileSegment(inv.connectionId ?? String(inv.meeting_id ?? inv.nativeMeetingId ?? 'session'));
  const secrets = collectInvocationSecrets(inv);

  let active = false;
  let started = false;
  let finished = false;
  let startPromise: Promise<void> | null = null;
  let saved: SavedJoinTrace | null = null;
  let finishPromise: Promise<SavedJoinTrace | null> | null = null;

  return {
    start(): Promise<void> {
      if (!enabled || started || finished || !context?.tracing) return Promise.resolve();
      started = true;
      const tracing = context.tracing;
      startPromise = (async () => {
        try {
          await runBounded(
            () => tracing.start({
              title: `tina-join:${inv.platform}:${sessionId}`,
              screenshots: true,
              snapshots: true,
              sources: false,
            }),
            startTimeoutMs,
            'join-trace start',
          );
          if (finished) {
            // `finish()` already ran while `start()` was in-flight: stop immediately so tracing
            // never leaks across the remaining browser lifetime.
            await runBounded(() => tracing.stop(), stopTimeoutMs, 'join-trace late-start discard').catch((e) => {
              log(`[bot] join-trace: late-start discard failed (non-fatal): ${String(e)}`);
            });
            active = false;
          } else {
            active = true;
          }
        } catch (e) {
          active = false;
          log(`[bot] join-trace: failed to start tracing (continuing without trace): ${String(e)}`);
        }
      })();
      return startPromise;
    },

    finish(
      disposition: 'discard' | 'save',
      meta?: { outcome?: string; reason?: string },
    ): Promise<SavedJoinTrace | null> {
      // Idempotent + race-safe: once either `withdraw()` (discard) or `join()` (discard/save)
      // starts finishing, a racing second caller observes the same settlement and never calls
      // `context.tracing.stop()` twice. Setting `finished = true` synchronously also informs any
      // in-flight `start()` to discard immediately upon settlement.
      if (finishPromise) return finishPromise;
      finished = true;
      finishPromise = (async () => {
        if (startPromise) await startPromise;
        if (!active || !context?.tracing) return null;
        active = false;
        const tracing = context.tracing;

        if (disposition === 'discard') {
          try {
            await runBounded(() => tracing.stop(), stopTimeoutMs, 'join-trace discard');
          } catch (e) {
            log(`[bot] join-trace: discard stop failed (non-fatal): ${String(e)}`);
          }
          return null;
        }

        // Save + sanitize on join failure. Raw trace lives in a temporary directory and is ALWAYS
        // deleted immediately after sanitization (or on any error) so unredacted bytes never linger.
        let workDir: string | null = null;
        let cleanPath: string | null = null;
        let ephemeralCleanDir: string | null = null;

        try {
          workDir = mkdtempSync(join(tmpdir(), 'tina-join-trace-'));
          const rawPath = join(workDir, `${sessionId}.raw.zip`);
          if (retainDir) {
            mkdirSync(retainDir, { recursive: true });
            cleanPath = join(retainDir, `${sessionId}.join-trace.zip`);
            ephemeralCleanDir = null;
          } else {
            cleanPath = join(workDir, `${sessionId}.join-trace.zip`);
            ephemeralCleanDir = workDir;
          }

          await runBounded(() => tracing.stop({ path: rawPath }), stopTimeoutMs, 'join-trace stop');
          const rawStat = await stat(rawPath);
          if (rawStat.size <= 0) {
            signalEvent('join-trace-skipped', { reason: 'empty raw trace archive' });
            await rm(workDir, { recursive: true, force: true }).catch(() => {});
            return null;
          }
          if (rawStat.size > maxRawBytes) {
            signalEvent('join-trace-skipped', {
              bytes: rawStat.size,
              max_bytes: maxRawBytes,
              reason: 'raw trace larger than size guard',
            });
            await rm(workDir, { recursive: true, force: true }).catch(() => {});
            return null;
          }

          const cleanBytes = await sanitizeTraceZipFile(rawPath, cleanPath, secrets, {
            maxBytes,
            maxInflatedEntryBytes,
          });
          await rm(rawPath, { force: true }).catch(() => {});
          if (retainDir) {
            await rm(workDir, { recursive: true, force: true }).catch(() => {});
          }
          if (cleanBytes === null) {
            signalEvent('join-trace-skipped', {
              max_bytes: maxBytes,
              reason: 'sanitized trace larger than size guard',
            });
            if (ephemeralCleanDir) await rm(ephemeralCleanDir, { recursive: true, force: true }).catch(() => {});
            return null;
          }

          let cleaned = false;
          const result: SavedJoinTrace = {
            path: cleanPath,
            bytes: cleanBytes,
            outcome: meta?.outcome,
            reason: meta?.reason,
            cleanup: async () => {
              if (cleaned) return;
              cleaned = true;
              if (ephemeralCleanDir) {
                await rm(ephemeralCleanDir, { recursive: true, force: true }).catch(() => {});
              }
            },
          };
          saved = result;
          signalEvent('join-trace-captured', {
            path: cleanPath,
            bytes: cleanBytes,
            outcome: meta?.outcome ?? 'unknown',
          });
          return result;
        } catch (e) {
          // Fail CLOSED on sanitization/stop failure: delete raw trace, never ship unredacted bytes.
          signalEvent('join-trace-capture-failed', {
            outcome: meta?.outcome ?? 'unknown',
            error: String(e),
          });
          if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
          if (retainDir && cleanPath) await rm(cleanPath, { force: true }).catch(() => {});
          return null;
        }
      })();
      return finishPromise;
    },

    savedTrace(): SavedJoinTrace | null {
      return saved;
    },
  };
}

// ── Teardown upload (best-effort, single attempt, never throws) ──────────────────────────────────

async function safeFileSize(filePath: string): Promise<number | null> {
  try {
    const s = await stat(filePath);
    return s.isFile() ? s.size : null;
  } catch {
    return null;
  }
}

/**
 * Upload a saved & sanitized `join-trace.zip` to meeting-api's internal signal upload endpoint.
 * NEVER throws and NEVER rejects; always calls `saved.cleanup()` in `finally`.
 */
export async function uploadJoinTrace(
  saved: SavedJoinTrace | null,
  opts: JoinTraceUploadOptions,
): Promise<JoinTraceUploadResult> {
  if (!saved) return { status: 'skipped', reason: 'no join trace captured' };

  const { inv } = opts;
  const maxBytes = opts.maxBytes
    ?? parsePositiveInt((opts.env ?? process.env).TINA_JOIN_TRACE_MAX_BYTES, DEFAULT_MAX_JOIN_TRACE_BYTES);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_JOIN_TRACE_UPLOAD_TIMEOUT_MS;

  try {
    const url = inv.recordingUploadUrl;
    if (!url) {
      signalEvent('join-trace-upload-skipped', {
        path: saved.path,
        bytes: saved.bytes,
        reason: 'no recordingUploadUrl in the invocation',
      });
      return { status: 'skipped', bytes: saved.bytes, reason: 'no recordingUploadUrl in the invocation' };
    }

    const size = await safeFileSize(saved.path);
    if (size === null || size === 0) {
      signalEvent('join-trace-upload-skipped', { path: saved.path, reason: 'trace file missing or empty' });
      return { status: 'skipped', reason: 'trace file missing or empty' };
    }
    if (size > maxBytes) {
      signalEvent('join-trace-upload-skipped', {
        path: saved.path,
        bytes: size,
        max_bytes: maxBytes,
        reason: 'larger than the upload size guard',
      });
      return { status: 'skipped', bytes: size, reason: 'larger than the upload size guard' };
    }

    const upload = opts.upload ?? streamingTapeUploader(inv, url, timeoutMs);
    await upload('join-trace', saved.path, size);
    signalEvent('join-trace-uploaded', {
      part: 'join-trace',
      path: saved.path,
      bytes: size,
      outcome: saved.outcome ?? 'unknown',
    });
    return { status: 'uploaded', bytes: size };
  } catch (e) {
    signalEvent('join-trace-upload-failed', {
      part: 'join-trace',
      path: saved.path,
      outcome: saved.outcome ?? 'unknown',
      error: String(e),
    });
    return { status: 'failed', reason: String(e) };
  } finally {
    await saved.cleanup().catch(() => { /* best-effort */ });
  }
}
