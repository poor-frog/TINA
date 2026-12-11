/** Pure Unicode-safe helpers for batch finding/replacing misheard ASR terms across a meeting transcript. */

export interface BatchReplaceSegment {
  segment_id: string;
  speaker: string;
  text: string;
  revision: number;
}

export interface BatchReplaceOptions {
  matchCase?: boolean;
  wholeWord?: boolean;
}

export interface BatchReplaceMatch {
  segment_id: string;
  speaker: string;
  revision: number;
  before: string;
  after: string;
  occurrences: number;
}

export interface BatchReplacePlan {
  matches: BatchReplaceMatch[];
  totalOccurrences: number;
}

const WORD_CHAR_START = /^[\p{L}\p{N}_]/u;
const WORD_CHAR_END = /[\p{L}\p{N}_]$/u;

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSearchPattern(find: string, options: BatchReplaceOptions): RegExp {
  const escaped = escapeRegExp(find);
  const wholeWord = options.wholeWord !== false;
  const prefix = wholeWord && WORD_CHAR_START.test(find) ? "(?<![\\p{L}\\p{N}_])" : "";
  const suffix = wholeWord && WORD_CHAR_END.test(find) ? "(?![\\p{L}\\p{N}_])" : "";
  const flags = options.matchCase ? "gu" : "giu";
  return new RegExp(`${prefix}${escaped}${suffix}`, flags);
}

/** Preview every segment whose text would change if `find` were replaced by `replace`. */
export function planBatchReplace(
  segments: readonly BatchReplaceSegment[],
  rawFind: string,
  rawReplace: string,
  options: BatchReplaceOptions = {},
): BatchReplacePlan {
  const find = rawFind.normalize("NFC").trim();
  if (!find) return { matches: [], totalOccurrences: 0 };
  const replacement = rawReplace.normalize("NFC").trim();
  const pattern = buildSearchPattern(find, options);
  const matches: BatchReplaceMatch[] = [];
  let totalOccurrences = 0;

  for (const segment of segments) {
    if (!segment.text) continue;
    const normalizedText = segment.text.normalize("NFC");
    pattern.lastIndex = 0;
    let count = 0;
    // Use function replacer so literal `$` sequences in replacement are never treated as regex tokens.
    const replaced = normalizedText.replace(pattern, () => {
      count += 1;
      return replacement || find;
    });
    if (count === 0) continue;
    const after = replacement ? replaced.replace(/\s+/g, " ").trim() : normalizedText;
    if (replacement && (!after || after === normalizedText)) continue;
    matches.push({
      segment_id: segment.segment_id,
      speaker: segment.speaker,
      revision: segment.revision,
      before: normalizedText,
      after,
      occurrences: count,
    });
    totalOccurrences += count;
  }

  return { matches, totalOccurrences };
}

/** Parse multiline or comma/semicolon-separated glossary input into unique trimmed terms (max 64). */
export function parseWordListInput(raw: string, maxTerms = 64): string[] {
  const out: string[] = [];
  const seen = new Map<string, true>();
  for (const piece of raw.normalize("NFC").split(/[,;\r\n]+/)) {
    const clean = piece.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
    if (clean.length < 2 || clean.length > 64) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.set(key, true);
    out.push(clean);
    if (out.length >= maxTerms) break;
  }
  return out;
}
