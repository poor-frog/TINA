/**
 * Hallucination filter for post-transcription filtering.
 *
 * Catches known hallucination phrases, repetition loops, and junk output before it
 * reaches the transcript. Phrase files loaded from hallucinations/*.txt (shipped to
 * dist/ by the build). ESM: the dir is resolved from import.meta.url, so it works
 * the same run-from-src (tsx) and run-from-dist (built).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './log.js';

const here = dirname(fileURLToPath(import.meta.url));
let phrases: Set<string> | null = null;

/** Normalize both phrase-list entries and ASR output symmetrically (NFC, Turkish İ, Spanish ¡/¿, ASCII + CJK punctuation). */
function normalizePhrase(raw: string): string {
  return raw
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/i\u0307/g, 'i')
    .replace(/^[¡¿]+/g, '')
    .replace(/[.!?…。！？]+$/g, '')
    .trim();
}

function loadPhrases(): Set<string> {
  if (phrases) return phrases;
  phrases = new Set();

  const dir = resolve(here, 'hallucinations');   // src/hallucinations (tsx) ‖ dist/hallucinations (built)
  try {
    if (existsSync(dir)) {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.txt')) continue;
        const content = readFileSync(join(dir, file), 'utf-8');
        for (const line of content.split('\n')) {
          const t = line.trim();
          if (t && !t.startsWith('#')) {
            const norm = normalizePhrase(t);
            if (norm) phrases.add(norm);
          }
        }
      }
    }
  } catch { /* fall through to the empty-set warning */ }

  if (phrases.size > 0) log(`[HallucinationFilter] Loaded ${phrases.size} phrases from ${dir}`);
  else log('[HallucinationFilter] WARNING: No phrase files found');
  return phrases;
}

/**
 * Returns true if the text is a hallucination and should be dropped.
 */
export function isHallucination(text: string): boolean {
  if (!text?.trim()) return true;

  const trimmed = text.trim();

  // Length alone cannot distinguish a real short reply from ASR junk.
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return true;

  // Known phrase — symmetric normalization on both list entries and ASR text.
  const db = loadPhrases();
  const normalized = normalizePhrase(trimmed);
  if (normalized && db.has(normalized)) return true;

  const words = trimmed.split(/\s+/);

  // Repetition loop: same 3-6 word phrase repeated 3+ consecutive times starting at any offset.
  if (words.length >= 9) {
    const cleanWords = words
      .map((w) =>
        w.normalize('NFC').toLowerCase().replace(/i\u0307/g, 'i').replace(/^[¡¿,.!?…:;'"()[\]«»。！？]+|[,.!?…:;'"()[\]«»。！？]+$/g, ''),
      )
      .filter(Boolean);
    if (cleanWords.length >= 9) {
      for (let len = 3; len <= 6; len++) {
        for (let start = 0; start <= cleanWords.length - len * 3; start++) {
          const phrase = cleanWords.slice(start, start + len).join(' ');
          if (!phrase.trim()) continue;
          let count = 1;
          for (let i = start + len; i <= cleanWords.length - len; i += len) {
            if (cleanWords.slice(i, i + len).join(' ') === phrase) {
              count++;
              if (count >= 3) return true;
            } else {
              break;
            }
          }
        }
      }
    }
  }

  return false;
}

// The low-confidence STT-segment filter (isLowConfidenceSegment) lives in
// @tina/transcribe-whisper (src/confidence.ts) — it belongs at the stt.v1 egress,
// applied to Whisper's raw output before the confirm loop. This module keeps only
// the phrase-list hallucination filter (isHallucination), a downstream concern.
