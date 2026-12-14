/**
 * Compact PCM wire codec for crossing the Playwright page→Node boundary (`page.exposeFunction`).
 *
 * Legacy frames crossed as JSON-serialized `number[]` (`Array.from(Float32Array)`): ~75–85 KB of
 * ASCII text + 4096 boxed numbers per 256 ms frame. Int16LE + base64 (`i16:<b64>`) cuts each
 * 4096-sample frame to ~10.9 KB (~7× smaller, 96 dB SNR — matching WebRTC Opus / Whisper 16-bit
 * dynamic range) while avoiding per-sample JSON serialization and GC churn on both sides.
 *
 * Decoder stays backward-compatible with:
 *   • `'i16:<base64>'` — little-endian signed 16-bit PCM (default live wire format)
 *   • `'f32:<base64>'` — little-endian IEEE-754 32-bit float PCM (optional bit-exact format)
 *   • `number[]`       — legacy JSON float array (kept for older bundles & unit-test callers)
 */

export const PCM_WIRE_I16_PREFIX = 'i16:';
export const PCM_WIRE_F32_PREFIX = 'f32:';

export type PcmWirePayload = string | number[];

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  const CHUNK = 0x2000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const end = Math.min(i + CHUNK, bytes.length);
    bin += String.fromCharCode(...bytes.subarray(i, end));
  }
  return btoa(bin);
}

/** Encode a 16 kHz mono Float32Array into compact `'i16:<base64>'` (little-endian Int16 PCM). */
export function encodePcmInt16Base64(pcm: Float32Array): string {
  const bytes = new Uint8Array(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) {
    const raw = pcm[i];
    const s = Number.isFinite(raw) ? (raw < -1 ? -1 : raw > 1 ? 1 : raw) : 0;
    const q = s < 0 ? Math.max(-32768, Math.round(s * 0x8000)) : Math.min(32767, Math.round(s * 0x7fff));
    bytes[i * 2] = q & 0xff;
    bytes[i * 2 + 1] = (q >> 8) & 0xff;
  }
  return PCM_WIRE_I16_PREFIX + bytesToBase64(bytes);
}

/** Encode a Float32Array losslessly into `'f32:<base64>'` (little-endian Float32 PCM). */
export function encodePcmFloat32Base64(pcm: Float32Array): string {
  const bytes = new Uint8Array(pcm.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < pcm.length; i++) {
    const raw = pcm[i];
    view.setFloat32(i * 4, Number.isFinite(raw) ? raw : 0, true);
  }
  return PCM_WIRE_F32_PREFIX + bytesToBase64(bytes);
}

const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeStrictBase64(b64: string, kind: 'i16' | 'f32'): Buffer {
  if (!CANONICAL_BASE64_RE.test(b64)) {
    throw new Error(`Invalid ${kind} PCM wire base64 payload`);
  }
  return Buffer.from(b64, 'base64');
}

/** Decode a Playwright bridge PCM payload (`'i16:...'`, `'f32:...'`, or legacy `number[]`) into Float32Array. */
export function decodePcmWire(payload: PcmWirePayload): Float32Array {
  if (Array.isArray(payload)) {
    const out = new Float32Array(payload.length);
    for (let i = 0; i < payload.length; i++) {
      const v = Number(payload[i]);
      out[i] = Number.isFinite(v) ? v : 0;
    }
    return out;
  }
  if (typeof payload !== 'string') {
    throw new TypeError(`Unsupported PCM wire payload type: ${typeof payload}`);
  }
  if (payload.startsWith(PCM_WIRE_I16_PREFIX)) {
    const buf = decodeStrictBase64(payload.slice(PCM_WIRE_I16_PREFIX.length), 'i16');
    if (buf.byteLength % 2 !== 0) {
      throw new Error(`Invalid i16 PCM wire byte length: ${buf.byteLength}`);
    }
    const count = buf.byteLength / 2;
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const q = buf.readInt16LE(i * 2);
      out[i] = q < 0 ? q / 0x8000 : q / 0x7fff;
    }
    return out;
  }
  if (payload.startsWith(PCM_WIRE_F32_PREFIX)) {
    const buf = decodeStrictBase64(payload.slice(PCM_WIRE_F32_PREFIX.length), 'f32');
    if (buf.byteLength % 4 !== 0) {
      throw new Error(`Invalid f32 PCM wire byte length: ${buf.byteLength}`);
    }
    const count = buf.byteLength / 4;
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const v = buf.readFloatLE(i * 4);
      out[i] = Number.isFinite(v) ? v : 0;
    }
    return out;
  }
  throw new Error(`Unsupported PCM wire prefix: ${payload.slice(0, 8)}`);
}
