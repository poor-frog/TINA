import assert from 'node:assert/strict';
import { TranscriptionClient } from './transcription-client.js';

const realFetch = globalThis.fetch;
const pcm = new Float32Array(32000).fill(.01);
const client = new TranscriptionClient({ serviceUrl: 'http://asr.test', maxRetries: 0 });
try {
  const bodies: string[] = [];
  let results: any[] = [];
  globalThis.fetch = async (_url, options) => {
    bodies.push(Buffer.from(options!.body as Buffer).toString());
    const result = results.shift();
    return result instanceof Response ? result : Response.json(result);
  };
  results = [{ text: 'Xin chào, deadline is Friday.', language: 'Vietnamese', segments: [] }];
  assert.equal((await client.transcribe(pcm, 'vi-en')).text, 'Xin chào, deadline is Friday.');
  assert.ok(!bodies[0].includes('name="language"'));
  assert.ok(!bodies[0].includes('vi-en'));
  results = [{ text: '你说的什么', language: 'Chinese', segments: [] }, { text: 'Friday.', language: 'Vietnamese', segments: [] }];
  const held = await client.transcribe(pcm, 'vi-en', 'Nội dung trước đó');
  assert.equal(held.text, ''); assert.deepEqual(held.segments, []);
  assert.equal(held.language_review?.original.text, '你说的什么');
  assert.equal(held.language_review?.retry?.text, 'Friday.');
  assert.ok(bodies.at(-1)!.includes('\r\nvi\r\n'));
  assert.ok(!bodies.at(-1)!.includes('name="prompt"'));
  results = [{ text: '你好', language: 'unknown', segments: [] }, new Response('unavailable', { status: 503 })];
  const failedRetry = await client.transcribe(pcm, 'vi-en');
  assert.equal(failedRetry.text, '');
  assert.equal(failedRetry.language_review?.retry_error, 'unavailable');
  results = [{ text: '你好', language: 'Chinese', segments: [] }];
  assert.equal((await client.transcribe(pcm)).text, '你好');
  results = [{ text: '', language: 'unknown', segments: [] }];
  assert.equal((await client.transcribe(pcm, 'vi-en')).language_review, undefined);

  // P2 #1: Vietnamese prompts with ONLY Latin-1 accented vowels (à, á, í — e.g. "Xin chào, báo cáo tài chính")
  // must trigger Vietnamese ('vi') retry, not English ('en').
  results = [{ text: '你说的什么', language: 'Chinese', segments: [] }, { text: 'Xin chào', language: 'Vietnamese', segments: [] }];
  const viLatin1 = await client.transcribe(pcm, 'vi-en', 'Xin chào, báo cáo tài chính');
  assert.equal(viLatin1.language_review?.retry?.text, 'Xin chào');
  assert.ok(bodies.at(-1)!.includes('\r\nvi\r\n'), 'Latin-1 Vietnamese diacritics must route vi-en retry to vi');

  // P2 #1: caller AbortSignal during vi-en retry must rethrow AbortError instead of swallowing it.
  const ac = new AbortController();
  let callsInAbort = 0;
  globalThis.fetch = async () => {
    callsInAbort++;
    if (callsInAbort === 1) {
      ac.abort();
      return Response.json({ text: '你好', language: 'Chinese', segments: [] });
    }
    return Response.json({ text: 'should not run', language: 'en', segments: [] });
  };
  await assert.rejects(
    client.transcribe(pcm, 'vi-en', 'Xin chào', { signal: ac.signal }),
    (err: any) => err?.name === 'AbortError',
  );

  // P1 #24 & P2 #2: normalize "auto"/""/"vi-VN"/"en_US" and skip network on empty audio.
  const sentBodies: string[] = [];
  globalThis.fetch = async (_url, options) => {
    sentBodies.push(Buffer.from(options!.body as Buffer).toString());
    return Response.json({ text: 'ok', language: 'vi', segments: [] });
  };
  await client.transcribe(pcm, 'auto');
  assert.ok(!sentBodies.at(-1)!.includes('name="language"'), '"auto" must omit language part');
  await client.transcribe(pcm, 'vi-VN');
  assert.ok(sentBodies.at(-1)!.includes('name="language"\r\n\r\nvi\r\n'), '"vi-VN" must normalize to "vi"');
  await client.transcribe(pcm, 'en_US');
  assert.ok(sentBodies.at(-1)!.includes('name="language"\r\n\r\nen\r\n'), '"en_US" must normalize to "en"');
  const countBeforeEmpty = sentBodies.length;
  const emptyRes = await client.transcribe(new Float32Array(0), 'vi');
  assert.equal(emptyRes.text, '');
  assert.equal(sentBodies.length, countBeforeEmpty, 'empty audio must not invoke STT endpoint');

  console.log('PASS language policy: bilingual, non-Latin, raw preservation, held retry, normalization, auto unchanged');
} finally { globalThis.fetch = realFetch; }
