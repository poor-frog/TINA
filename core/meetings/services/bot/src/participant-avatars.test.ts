import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Invocation } from './config.js';
import { createParticipantAvatarReporter, validGoogleAvatarUrl } from './participant-avatars.js';

const INV = {
  meetingApiCallbackUrl: 'http://meeting-api.internal/bots/internal/callback/lifecycle',
  internalSecret: 'secret-123',
  meeting_id: 114,
  connectionId: 'sess-114',
} as Invocation;

test('validGoogleAvatarUrl enforces https lh*.googleusercontent.com without creds or ports', () => {
  assert.equal(
    validGoogleAvatarUrl('https://lh3.googleusercontent.com/a/alice=s96-c'),
    'https://lh3.googleusercontent.com/a/alice=s96-c',
  );
  assert.equal(validGoogleAvatarUrl('http://lh3.googleusercontent.com/a/alice'), undefined);
  assert.equal(validGoogleAvatarUrl('https://lh3.googleusercontent.com.evil.test/a/alice'), undefined);
  assert.equal(validGoogleAvatarUrl('https://user:pass@lh3.googleusercontent.com/a/alice'), undefined);
  assert.equal(validGoogleAvatarUrl('https://lh3.googleusercontent.com:444/a/alice'), undefined);
  assert.equal(validGoogleAvatarUrl(''), undefined);
});

test('createParticipantAvatarReporter deduplicates, filters invalid URLs, and retries after non-2xx', async () => {
  const calls: Array<{ url: string; secret: string | null; body: any }> = [];
  let ok = false;
  const report = createParticipantAvatarReporter(INV, (async (url: any, init: any) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), secret: headers.get('x-internal-secret'), body: JSON.parse(String(init?.body)) });
    return new Response('{}', { status: ok ? 200 : 503 });
  }) as typeof fetch);

  const alice = 'https://lh3.googleusercontent.com/a/alice=s96-c';
  const bob = 'https://lh4.googleusercontent.com/a/bob=s96-c';

  // Non-Google URL is stripped; 503 does not mark as sent so next call retries.
  await report({ p1: alice, p2: 'https://evil.test/p2.png' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://meeting-api.internal/bots/internal/callback/participant-avatars');
  assert.equal(calls[0].secret, 'secret-123');
  assert.deepEqual(calls[0].body, { meeting_id: 114, session_uid: 'sess-114', avatars: { p1: alice } });

  ok = true;
  await report({ p1: alice });
  assert.equal(calls.length, 2);

  // Already sent unchanged → no duplicate POST.
  await report({ p1: alice });
  assert.equal(calls.length, 2);

  // Only the new participant is sent in delta.
  await report({ p1: alice, p2: bob });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].body.avatars, { p2: bob });
});

test('createParticipantAvatarReporter is a silent no-op without callback configuration', async () => {
  let called = false;
  const report = createParticipantAvatarReporter({} as Invocation, (async () => {
    called = true;
    return new Response('{}');
  }) as typeof fetch);
  await report({ p1: 'https://lh3.googleusercontent.com/a/alice=s96-c' });
  assert.equal(called, false);
});
