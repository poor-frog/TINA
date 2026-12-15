/**
 * P5 gate (the #522 fixture the STT seam lacked): the request the wire actually sees carries the
 * DEPLOYMENT'S model id — a validating OpenAI-compatible backend (Groq, vLLM, LiteLLM) rejects a
 * wrong `model` form part with 404 model_not_found, so the adapter must send the configured id and
 * default to `whisper-1` byte-for-byte when none is configured. Stubs global fetch and inspects
 * the multipart body ("validating backend" edge — D-A2).
 * Run: npm test (chained)  or  npx tsx src/model.test.ts
 */
import { TranscriptionClient } from './index.js';

let failed = 0;
const check = (name: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond ? '' : '  — ' + detail}`);
  if (!cond) failed++;
};

const realFetch = globalThis.fetch;
/** Replace global fetch with a 200 stub that CAPTURES the multipart body. */
function captureFetch(): () => string {
  let body = '';
  (globalThis as any).fetch = async (_url: unknown, init: { body: Buffer }) => {
    body = Buffer.from(init.body).toString('latin1');
    return new Response(JSON.stringify({ text: 'ok', language: 'en', duration: 0.1, segments: [] }), { status: 200 });
  };
  return () => body;
}
/** The value of the `model` form part in a captured multipart body (null if absent). */
function modelPartOf(body: string): string | null {
  const m = body.match(/name="model"\r\n\r\n([^\r]*)\r\n/);
  return m ? m[1] : null;
}
/** The value of the `response_format` form part in a captured multipart body. */
function responseFormatPartOf(body: string): string | null {
  const m = body.match(/name="response_format"\r\n\r\n([^\r]*)\r\n/);
  return m ? m[1] : null;
}

async function run() {
  const pcm = new Float32Array(1600).fill(0.05); // 0.1s of audio

  // Configured model → the wire carries exactly that id.
  {
    const body = captureFetch();
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test', model: 'whisper-large-v3-turbo' });
    await client.transcribe(pcm, 'en');
    check('configured model rides the model form part', modelPartOf(body()) === 'whisper-large-v3-turbo', `got ${JSON.stringify(modelPartOf(body()))}`);
  }
  // ASR instrumentation is bounded, content-free metadata independent of the model body.
  {
    let headers: Record<string, string> = {};
    (globalThis as any).fetch = async (_url: unknown, init: { headers: Record<string, string> }) => {
      headers = init.headers;
      return Response.json({ text: '', segments: [] });
    };
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test', source: 'meeting-bot' });
    await client.transcribe(pcm, 'en', undefined, { capture_ms: 42 });
    check('ASR diagnostics carry a UUID, bounded source and capture duration',
      /^[0-9a-f-]{36}$/i.test(headers['X-ASR-Request-ID']) && headers['X-ASR-Source'] === 'meeting-bot' && headers['X-ASR-Capture-Ms'] === '42');
    await client.transcribe(pcm, 'en', undefined, { capture_ms: NaN });
    check('invalid capture timing is omitted rather than reported as zero', !('X-ASR-Capture-Ms' in headers));
  }
  // No model configured → today's wire, byte-for-byte: whisper-1.
  {
    const body = captureFetch();
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test' });
    await client.transcribe(pcm, 'en');
    check('unconfigured → default whisper-1 (no behavior change)', modelPartOf(body()) === 'whisper-1', `got ${JSON.stringify(modelPartOf(body()))}`);
  }
  // Backends such as Voxtral reject verbose_json but accept the same OpenAI endpoint with json.
  {
    const formats: Array<string | null> = [];
    (globalThis as any).fetch = async (_url: unknown, init: { body: Buffer }) => {
      formats.push(responseFormatPartOf(Buffer.from(init.body).toString('latin1')));
      if (formats.length === 1) {
        return new Response(JSON.stringify({ message: 'Currently do not support verbose_json for Voxtral' }), { status: 400 });
      }
      return new Response(JSON.stringify({ text: 'voxtral ok' }), { status: 200 });
    };
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test', model: 'voxtral', maxRetries: 0 });
    const first = await client.transcribe(pcm, 'en');
    await client.transcribe(pcm, 'en');
    check('verbose_json rejection falls back once, then caches json',
      JSON.stringify(formats) === JSON.stringify(['verbose_json', 'json', 'json']),
      `formats=${JSON.stringify(formats)}`);
    check('json-only response remains a valid transcription result', first.text === 'voxtral ok', `text=${JSON.stringify(first.text)}`);
  }

  // P1 #21: concurrent requests sent with verbose_json BOTH retry cleanly with json (no race failure on request B).
  {
    const seen: Array<string | null> = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    (globalThis as any).fetch = async (_url: unknown, init: { body: Buffer }) => {
      const fmt = responseFormatPartOf(Buffer.from(init.body).toString('latin1'));
      seen.push(fmt);
      if (fmt === 'verbose_json') {
        if (seen.length === 2) releaseFirst();
        await gate;
        return new Response(JSON.stringify({ message: 'verbose_json not supported' }), { status: 400 });
      }
      return new Response(JSON.stringify({ text: 'concurrent ok' }), { status: 200 });
    };
    const client = new TranscriptionClient({ serviceUrl: 'http://stt.test', model: 'voxtral', maxRetries: 0 });
    const [r1, r2] = await Promise.all([client.transcribe(pcm, 'en'), client.transcribe(pcm, 'en')]);
    check('P1 #21: concurrent verbose_json requests both recover via json fallback',
      r1.text === 'concurrent ok' && r2.text === 'concurrent ok' && seen.filter((f) => f === 'json').length === 2,
      `seen=${JSON.stringify(seen)}`);
  }

  // P1 #28a: base URLs ending in /v1 must NOT double-append /v1/v1/audio/transcriptions.
  {
    const urls: string[] = [];
    (globalThis as any).fetch = async (url: unknown) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ text: 'ok', language: 'en', segments: [] }), { status: 200 });
    };
    await new TranscriptionClient({ serviceUrl: 'https://api.openai.com/v1' }).transcribe(pcm, 'en');
    await new TranscriptionClient({ serviceUrl: 'https://api.groq.com/openai/v1/' }).transcribe(pcm, 'en');
    await new TranscriptionClient({ serviceUrl: 'http://stt.test:8083' }).transcribe(pcm, 'en');
    check('P1 #28: serviceUrl ending in /v1 avoids /v1/v1 duplication',
      JSON.stringify(urls) === JSON.stringify([
        'https://api.openai.com/v1/audio/transcriptions',
        'https://api.groq.com/openai/v1/audio/transcriptions',
        'http://stt.test:8083/v1/audio/transcriptions',
      ]),
      `urls=${JSON.stringify(urls)}`);
  }

  (globalThis as any).fetch = realFetch;
  if (failed) { console.error(`\n❌ stt model: ${failed} check(s) FAILED.`); process.exit(1); }
  console.log('\n✅ stt model (P5, #522): configured model ids reach the wire; json-only OpenAI-compatible backends negotiate once.');
}
run().catch((e) => { console.error(e); process.exit(1); });
