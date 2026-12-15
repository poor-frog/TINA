/**
 * P5 + P18 gate: the STT adapter must TRANSLATE a dependency failure into a typed,
 * attributable fault — never a bare Error, never swallowed, and never a retry-storm on a
 * permanent 402. Stubs global fetch to inject HTTP statuses.
 * Run: npm test (chained)  or  npx tsx src/errors.test.ts
 */
import { TranscriptionClient, TranscriptionError } from './index.js';

let failed = 0;
const check = (name: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond ? '' : '  — ' + detail}`);
  if (!cond) failed++;
};

const realFetch = globalThis.fetch;
/** Replace global fetch with one that returns `status`/`body`; returns a call counter. */
function stubFetch(status: number, body: string): () => number {
  let calls = 0;
  (globalThis as any).fetch = async () => { calls++; return new Response(body, { status }); };
  return () => calls;
}
async function faultOf(fn: () => Promise<unknown>): Promise<TranscriptionError | null> {
  try { await fn(); return null; } catch (e) { return e instanceof TranscriptionError ? e : null; }
}

async function run() {
  const pcm = new Float32Array(1600).fill(0.05);   // 0.1s of audio

  // 402 — out of balance: payment_required, NON-retryable, called exactly ONCE.
  {
    const calls = stubFetch(402, JSON.stringify({ detail: 'Insufficient balance. Available: 0.00 minutes' }));
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test', maxRetries: 3, retryDelayMs: 1 });
    const f = await faultOf(() => client.transcribe(pcm, 'en'));
    check('402 → a typed TranscriptionError (not a bare Error)', !!f);
    check('402 → attributed source=stt, kind=payment_required', f?.source === 'stt' && f?.kind === 'payment_required', JSON.stringify({ s: f?.source, k: f?.kind }));
    check('402 → non-retryable', f?.retryable === false);
    check('402 → STT called exactly once (no retry storm)', calls() === 1, `calls=${calls()}`);
    check('402 → balance detail preserved', !!f?.detail && /balance/i.test(f.detail), f?.detail);
  }
  // 503 — transient: unavailable, retryable, retried maxRetries+1 times.
  {
    const calls = stubFetch(503, 'upstream down');
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test', maxRetries: 2, retryDelayMs: 1 });
    const f = await faultOf(() => client.transcribe(pcm, 'en'));
    check('503 → kind=unavailable, retryable', f?.kind === 'unavailable' && f?.retryable === true);
    check('503 → retried (maxRetries+1 = 3 attempts)', calls() === 3, `calls=${calls()}`);
  }
  // 401 — bad token: unauthorized, non-retryable.
  {
    stubFetch(401, 'bad token');
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test', maxRetries: 1, retryDelayMs: 1 });
    const f = await faultOf(() => client.transcribe(pcm, 'en'));
    check('401 → kind=unauthorized, non-retryable', f?.kind === 'unauthorized' && f?.retryable === false);
  }
  // An unrelated 400 remains a non-retryable provider fault; only explicit verbose_json rejection negotiates.
  {
    const calls = stubFetch(400, 'unsupported audio encoding');
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test', maxRetries: 3, retryDelayMs: 1 });
    const f = await faultOf(() => client.transcribe(pcm, 'en'));
    check('unrelated 400 → bad_request without format fallback', f?.kind === 'bad_request' && calls() === 1, `calls=${calls()}`);
  }
  // P1 #28b: aborting timing.signal during retry backoff cancels immediately with AbortError.
  {
    let calls = 0;
    (globalThis as any).fetch = async () => { calls++; return new Response('busy', { status: 503 }); };
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test', maxRetries: 2, retryDelayMs: 5000 });
    const ac = new AbortController();
    const t0 = Date.now();
    const p = client.transcribe(pcm, 'en', undefined, { signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    let caught: any;
    try { await p; } catch (e) { caught = e; }
    const elapsed = Date.now() - t0;
    check('P1 #28: aborting during retry backoff rejects immediately with AbortError',
      caught?.name === 'AbortError' && calls === 1 && elapsed < 500, `name=${caught?.name} calls=${calls} elapsed=${elapsed}ms`);
  }
  // P1 #28b: Retry-After header is honored on 429/503.
  {
    let calls = 0;
    (globalThis as any).fetch = async () => {
      calls++;
      if (calls === 1) return new Response('slow down', { status: 429, headers: { 'Retry-After': '0.05' } });
      return new Response(JSON.stringify({ text: 'ok after retry-after', language: 'en', duration: 0.1, segments: [] }), { status: 200 });
    };
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test', maxRetries: 1, retryDelayMs: 1 });
    const t0 = Date.now();
    const res = await client.transcribe(pcm, 'en');
    const elapsed = Date.now() - t0;
    check('P1 #28: Retry-After header respected on 429',
      res.text === 'ok after retry-after' && calls === 2 && elapsed >= 35, `calls=${calls} elapsed=${elapsed}ms`);
  }
  // Gói B Review P1-4b: Retry-After: 0 must not cause a 0ms tight retry loop; falls back to bounded jittered backoff.
  {
    let calls = 0;
    (globalThis as any).fetch = async () => {
      calls++;
      if (calls === 1) return new Response('busy', { status: 503, headers: { 'Retry-After': '0' } });
      return new Response(JSON.stringify({ text: 'ok after zero retry-after', language: 'en', duration: 0.1, segments: [] }), { status: 200 });
    };
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test', maxRetries: 1, retryDelayMs: 50 });
    const t0 = Date.now();
    const res = await client.transcribe(pcm, 'en');
    const elapsed = Date.now() - t0;
    check('Gói B P1-4: Retry-After: 0 still backs off instead of tight-looping at 0ms',
      res.text === 'ok after zero retry-after' && calls === 2 && elapsed >= 25, `calls=${calls} elapsed=${elapsed}ms`);
  }

  (globalThis as any).fetch = realFetch;
  if (failed) { console.error(`\n❌ stt errors: ${failed} check(s) FAILED.`); process.exit(1); }
  console.log('\n✅ stt errors (P5/P18): HTTP failures become typed, attributable, correctly-retried faults — never swallowed.');
}
run().catch((e) => { console.error(e); process.exit(1); });
