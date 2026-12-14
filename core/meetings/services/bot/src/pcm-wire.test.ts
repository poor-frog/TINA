import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodePcmWire,
  encodePcmFloat32Base64,
  encodePcmInt16Base64,
  PCM_WIRE_F32_PREFIX,
  PCM_WIRE_I16_PREFIX,
} from './pcm-wire.js';

test('i16 base64 round-trips 4096-sample speech PCM within 16-bit precision and cuts wire size by >5x vs JSON', () => {
  const input = Float32Array.from({ length: 4096 }, (_, i) => 0.75 * Math.sin((2 * Math.PI * 440 * i) / 16000));
  const wire = encodePcmInt16Base64(input);
  assert.ok(wire.startsWith(PCM_WIRE_I16_PREFIX));

  const legacyJsonBytes = Buffer.byteLength(JSON.stringify(Array.from(input)), 'utf8');
  const wireBytes = Buffer.byteLength(wire, 'utf8');
  assert.ok(wireBytes < 12000, `expected <12KB wire payload, got ${wireBytes}`);
  assert.ok(legacyJsonBytes / wireBytes >= 5, `expected >=5x shrink vs JSON (${legacyJsonBytes} vs ${wireBytes})`);

  const decoded = decodePcmWire(wire);
  assert.equal(decoded.length, input.length);
  let maxErr = 0;
  for (let i = 0; i < input.length; i++) {
    maxErr = Math.max(maxErr, Math.abs(decoded[i] - input[i]));
  }
  assert.ok(maxErr < 2e-5, `max quantization error ${maxErr} exceeded 2e-5`);
});

test('i16 wire clamps out-of-range/non-finite samples and preserves silence-gate thresholds', () => {
  const edge = new Float32Array([-2.5, -1, 0, 1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]);
  const decoded = decodePcmWire(encodePcmInt16Base64(edge));
  assert.deepEqual(Array.from(decoded), [-1, -1, 0, 1, 1, 0, 0]);

  const quiet = decodePcmWire(encodePcmInt16Base64(new Float32Array(1024).fill(0.0005)));
  let quietEnergy = 0;
  for (const v of quiet) quietEnergy += v * v;
  assert.ok(Math.sqrt(quietEnergy / quiet.length) >= 0.0001, 'quiet speech stays above 0.0001 RMS gate');

  const residue = decodePcmWire(encodePcmInt16Base64(new Float32Array(1024).fill(1 / 32768)));
  let resEnergy = 0;
  for (const v of residue) resEnergy += v * v;
  assert.ok(Math.sqrt(resEnergy / residue.length) < 0.0001, 'PCM16 residue stays below 0.0001 RMS gate');
});

test('f32 base64 is bit-exact and legacy number[] arrays stay backward-compatible', () => {
  const input = Float32Array.from([0, -0.1234567, 0.9876543, -1, 1]);
  const f32Wire = encodePcmFloat32Base64(input);
  assert.ok(f32Wire.startsWith(PCM_WIRE_F32_PREFIX));
  assert.deepEqual(decodePcmWire(f32Wire), input);

  const legacy = decodePcmWire([0.1, -0.2, 0.3]);
  assert.deepEqual(legacy, Float32Array.from([0.1, -0.2, 0.3]));
});

test('decodePcmWire handles empty frames cleanly and rejects malformed payloads loudly', () => {
  assert.equal(encodePcmInt16Base64(new Float32Array(0)), PCM_WIRE_I16_PREFIX);
  assert.equal(decodePcmWire(PCM_WIRE_I16_PREFIX).length, 0);
  assert.equal(decodePcmWire([]).length, 0);
  assert.throws(() => decodePcmWire('bad:AAAA'), /Unsupported PCM wire prefix/);
  assert.throws(() => decodePcmWire('i16:AQ=='), /Invalid i16 PCM wire byte length/);
  assert.throws(() => decodePcmWire('f32:AQID'), /Invalid f32 PCM wire byte length/);
  assert.throws(() => decodePcmWire('i16:not!!valid@@base64!!'), /Invalid i16 PCM wire base64 payload/);
  assert.throws(() => decodePcmWire('i16:!!!'), /Invalid i16 PCM wire base64 payload/);
  assert.throws(() => decodePcmWire('i16:abc'), /Invalid i16 PCM wire base64 payload/);
  assert.throws(() => decodePcmWire('f32:bad!data'), /Invalid f32 PCM wire base64 payload/);
  assert.throws(() => decodePcmWire(123 as unknown as number[]), /Unsupported PCM wire payload type/);

  // Non-finite floats in legacy number[] or f32: payloads sanitize to 0 instead of poisoning RMS.
  assert.deepEqual(Array.from(decodePcmWire([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.25])), [0, 0, 0, 0.25]);
  const nanBuf = Buffer.alloc(8);
  nanBuf.writeFloatLE(Number.NaN, 0);
  nanBuf.writeFloatLE(0.5, 4);
  assert.deepEqual(Array.from(decodePcmWire(PCM_WIRE_F32_PREFIX + nanBuf.toString('base64'))), [0, 0.5]);
});
