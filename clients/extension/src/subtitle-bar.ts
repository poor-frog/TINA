/** Cicada-inspired Floating Subtitle Bar pure state, formatting, hotkey, and screen-share helpers. */
import type { TranscriptSegment } from './transcript-rendering';
import { translationSegments, type TranscriptLanguage, type TranslationGroup } from './translation';

export const SUBTITLE_BAR_ENABLED_KEY = 'meetFloatingSubtitleBarEnabled';
export const SILENCE_HIDE_MS = 6000;

export interface FloatingSubtitle {
  stt: string;
  speaker: string;
  translation: string | null;
  isDraft: boolean;
}

export interface RenderedSubtitleLines {
  speaker: string;
  primary: string;
  secondary: string;
  isDraft: boolean;
  isFallbackOriginal: boolean;
}

const SUBTITLE_TARGET_WORDS = 28;
const SUBTITLE_MAX_CHARS = 280;

const MODE_ORDER: readonly TranscriptLanguage[] = ['bilingual', 'en', 'vi'];

/** Cycle display mode: Song ngữ (bilingual) -> Dịch (en) -> Gốc (vi) -> Song ngữ. */
export function cycleSubtitleMode(current: TranscriptLanguage): TranscriptLanguage {
  const index = MODE_ORDER.indexOf(current);
  return MODE_ORDER[(index + 1) % MODE_ORDER.length];
}

export function subtitleModeLabel(mode: TranscriptLanguage): string {
  if (mode === 'en') return 'Dịch';
  if (mode === 'vi') return 'Gốc';
  return 'Song ngữ';
}

/** Extract the latest live utterance + paired translation for the floating bottom bar. */
export function latestFloatingSubtitle(
  segments: TranscriptSegment[],
  groups: TranslationGroup[],
): FloatingSubtitle | null {
  const items = translationSegments(segments, groups).filter(item => item.text?.trim());
  if (!items.length) return null;
  const last = items[items.length - 1];
  const speakerKey = (row: TranscriptSegment) => row.speaker_id || row.speaker || '';
  const targetKey = speakerKey(last);

  const window: typeof items = [last];
  let totalWords = last.text.trim().split(/\s+/).length;
  let totalChars = last.text.trim().length;
  for (let i = items.length - 2; i >= 0 && window.length < 4; i--) {
    if (totalWords >= SUBTITLE_TARGET_WORDS || totalChars >= SUBTITLE_MAX_CHARS) break;
    const candidate = items[i];
    if (targetKey && speakerKey(candidate) && speakerKey(candidate) !== targetKey) break;
    const nextText = candidate.text.trim();
    const nextWords = nextText.split(/\s+/).length;
    if (totalChars + nextText.length + 1 > SUBTITLE_MAX_CHARS) break;
    window.unshift(candidate);
    totalWords += nextWords;
    totalChars += nextText.length + 1;
  }

  const stt = window.map(item => item.text.trim()).join(' ').slice(0, 1000);
  const translatedParts = window
    .map(item => item.translation?.text?.trim() || '')
    .filter(Boolean);
  const translation = translatedParts.length
    ? translatedParts.join(' ').slice(0, 1000)
    : null;
  const lastTranslated = [...window].reverse().find(item => !!item.translation?.text?.trim());
  const isDraft = !!lastTranslated && (
    lastTranslated.translation?.ready === false
    || (lastTranslated.translation?.status !== undefined && lastTranslated.translation.status !== 'complete')
  );
  const speaker = (last.speaker || '').trim().slice(0, 80);

  return { stt, speaker, translation, isDraft };
}

/** Resolve primary/secondary caption lines according to Gốc / Dịch / Song ngữ mode. */
export function formatFloatingLines(
  caption: FloatingSubtitle | null,
  mode: TranscriptLanguage,
): RenderedSubtitleLines | null {
  if (!caption || !caption.stt.trim()) return null;
  const original = caption.stt.trim();
  const translated = caption.translation?.trim() || '';

  if (mode === 'vi') {
    return {
      speaker: caption.speaker,
      primary: original,
      secondary: '',
      isDraft: false,
      isFallbackOriginal: false,
    };
  }
  if (mode === 'en') {
    if (translated) {
      return {
        speaker: caption.speaker,
        primary: translated,
        secondary: '',
        isDraft: caption.isDraft,
        isFallbackOriginal: false,
      };
    }
    return {
      speaker: caption.speaker,
      primary: original,
      secondary: '',
      isDraft: true,
      isFallbackOriginal: true,
    };
  }
  // Bilingual: show translated text prominently with original above/below; if translation pending, show original cleanly.
  if (translated) {
    return {
      speaker: caption.speaker,
      primary: translated,
      secondary: original,
      isDraft: caption.isDraft,
      isFallbackOriginal: false,
    };
  }
  return {
    speaker: caption.speaker,
    primary: original,
    secondary: '',
    isDraft: false,
    isFallbackOriginal: true,
  };
}

export interface ShortcutKeyLike {
  ctrlKey: boolean;
  altKey: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  code?: string;
  key?: string;
  target?: EventTarget | null;
}

function isEditableTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean; closest?: (s: string) => unknown };
  if (el.isContentEditable) return true;
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (typeof el.closest === 'function') {
    return Boolean(el.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]'));
  }
  return false;
}

/** Recognize Cicada-style Ctrl+Alt+S (cycle mode) and Ctrl+Alt+H (toggle bar) outside text inputs. */
export function matchSubtitleShortcut(event: ShortcutKeyLike): 'cycle-mode' | 'toggle-bar' | null {
  if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) return null;
  if (isEditableTarget(event.target)) return null;
  const code = (event.code || '').toLowerCase();
  const key = (event.key || '').toLowerCase();
  if (code === 'keys' || key === 's') return 'cycle-mode';
  if (code === 'keyh' || key === 'h') return 'toggle-bar';
  return null;
}

const PRESENTING_STOP_RE = /(?<![\p{L}\p{N}_])(?:stop presenting|stop sharing|dừng trình bày|ngừng trình bày|dừng chia sẻ)(?![\p{L}\p{N}_])/iu;

/** Best-effort detection of active Google Meet screen sharing so the bar hides itself during presentation. */
export function isMeetPresenting(root: Pick<Document, 'querySelectorAll'> | null | undefined): boolean {
  if (!root || typeof root.querySelectorAll !== 'function') return false;
  const nodes = root.querySelectorAll('button, [role="button"]');
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i] as Element;
    const label = `${el.getAttribute('aria-label') || ''} ${el.textContent || ''}`.normalize('NFC').trim();
    if (label && PRESENTING_STOP_RE.test(label)) return true;
  }
  return false;
}
