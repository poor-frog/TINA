import assert from 'node:assert/strict';
import {
  DEFAULT_GATEWAY,
  DEFAULT_TERMINAL,
  isLoopbackEndpoint,
  resolveEndpoint,
  sessionEndpoints,
} from './extension-session';

assert.equal(DEFAULT_TERMINAL, 'https://meettina.site');
assert.equal(DEFAULT_GATEWAY, 'https://meettina.site/extension-api');

assert.equal(isLoopbackEndpoint('http://127.0.0.1:23000'), true);
assert.equal(isLoopbackEndpoint('http://localhost:23000/extension-api'), true);
assert.equal(isLoopbackEndpoint('http://[::1]:23000'), true);
assert.equal(isLoopbackEndpoint('https://meettina.site'), false);
assert.equal(isLoopbackEndpoint('javascript:alert(1)'), false);
assert.equal(isLoopbackEndpoint('not-a-url'), false);

// Local build default overrides stale cloud storage, while preserving explicit loopback overrides.
assert.equal(resolveEndpoint(undefined, 'http://127.0.0.1:23000'), 'http://127.0.0.1:23000');
assert.equal(resolveEndpoint('   ', 'http://127.0.0.1:23000'), 'http://127.0.0.1:23000');
assert.equal(resolveEndpoint('https://meettina.site', 'http://127.0.0.1:23000'), 'http://127.0.0.1:23000');
assert.equal(resolveEndpoint('https://meettina.site/extension-api', 'http://127.0.0.1:23000/extension-api'), 'http://127.0.0.1:23000/extension-api');
assert.equal(resolveEndpoint('http://127.0.0.1:13000', 'http://127.0.0.1:23000'), 'http://127.0.0.1:13000');
assert.equal(resolveEndpoint('http://127.0.0.1:28056', 'http://127.0.0.1:23000/extension-api'), 'http://127.0.0.1:28056');

// Release/cloud build default preserves stored values when unlocked, and pins fallback when locked.
assert.equal(resolveEndpoint('https://meettina.site', 'https://meettina.site'), 'https://meettina.site');
assert.equal(resolveEndpoint('http://127.0.0.1:23000', 'https://meettina.site'), 'http://127.0.0.1:23000');
assert.equal(resolveEndpoint('', 'https://meettina.site'), 'https://meettina.site');
assert.equal(resolveEndpoint('http://127.0.0.1:23000', 'https://meettina.site', true), 'https://meettina.site');
assert.equal(resolveEndpoint('http://127.0.0.1:23000/extension-api', 'https://meettina.site/extension-api', true), 'https://meettina.site/extension-api');

// Loopback session endpoint validation accepts same-host local URLs and rejects host mismatches.
assert.deepEqual(
  sessionEndpoints('http://127.0.0.1:23000/', 'http://127.0.0.1:23000/extension-api/'),
  { terminal: 'http://127.0.0.1:23000', gateway: 'http://127.0.0.1:23000/extension-api' },
);
assert.deepEqual(
  sessionEndpoints('http://127.0.0.1:23000', 'http://127.0.0.1:28056'),
  { terminal: 'http://127.0.0.1:23000', gateway: 'http://127.0.0.1:28056' },
);
assert.throws(() => sessionEndpoints('http://localhost:23000', 'http://127.0.0.1:23000/extension-api'));
assert.throws(() => sessionEndpoints('http://example.com', 'http://example.com/extension-api'));

console.log('PASS extension-session: build defaults, loopback detection, stale-cloud fallback, and endpoint checks');
