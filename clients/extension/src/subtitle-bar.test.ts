import assert from 'node:assert/strict';
import {
  cycleSubtitleMode,
  formatFloatingLines,
  isMeetPresenting,
  latestFloatingSubtitle,
  matchSubtitleShortcut,
  subtitleModeLabel,
} from './subtitle-bar';
import type { TranslationGroup } from './translation';

// 1. Mode cycling: Song ngữ -> Dịch -> Gốc -> Song ngữ
assert.equal(cycleSubtitleMode('bilingual'), 'en');
assert.equal(cycleSubtitleMode('en'), 'vi');
assert.equal(cycleSubtitleMode('vi'), 'bilingual');
assert.equal(subtitleModeLabel('bilingual'), 'Song ngữ');
assert.equal(subtitleModeLabel('en'), 'Dịch');
assert.equal(subtitleModeLabel('vi'), 'Gốc');

// 2. latestFloatingSubtitle pairs speaker, translation, and draft state without breaking on speaker switches
assert.equal(latestFloatingSubtitle([], []), null);

const segments = [
  { segment_id: 's1', speaker: 'Nam', speaker_id: 'p1', text: 'Câu của Nam.', absolute_start_time: '2026-12-03T10:00:00Z', completed: true },
  { segment_id: 's2', speaker: 'Lan', speaker_id: 'p2', text: 'Ti na đang chạy.', absolute_start_time: '2026-12-03T10:00:03Z', completed: true },
  { segment_id: 's3', speaker: 'Lan', speaker_id: 'p2', text: 'Rất ổn định.', absolute_start_time: '2026-12-03T10:00:06Z', completed: true },
];
const draftGroups: TranslationGroup[] = [
  {
    group_id: 'g2',
    members: [{ segment_id: 's2', source_text: 'Ti na đang chạy.' }],
    source_text: 'Ti na đang chạy.',
    translated_text: 'TINA is running.',
    ready: true,
    status: 'complete',
    speaker_id: 'p2',
    speaker_name: 'Lan',
    start_ms: 3000,
    end_ms: 5000,
  },
  {
    group_id: 'g3',
    members: [{ segment_id: 's3', source_text: 'Rất ổn định.' }],
    source_text: 'Rất ổn định.',
    translated_text: 'Very stable',
    ready: false,
    status: 'waiting',
    speaker_id: 'p2',
    speaker_name: 'Lan',
    start_ms: 6000,
    end_ms: 7000,
  },
];

const subDraft = latestFloatingSubtitle(segments, draftGroups)!;
assert.equal(subDraft.speaker, 'Lan');
assert.equal(subDraft.stt, 'Ti na đang chạy. Rất ổn định.');
assert.equal(subDraft.translation, 'TINA is running. Very stable');
assert.equal(subDraft.isDraft, true);

const finalGroups: TranslationGroup[] = [
  draftGroups[0],
  { ...draftGroups[1], ready: true, status: 'complete', translated_text: 'Very stable.' },
];
const subFinal = latestFloatingSubtitle(segments, finalGroups)!;
assert.equal(subFinal.isDraft, false);
assert.equal(subFinal.translation, 'TINA is running. Very stable.');

// 3. formatFloatingLines for all 3 modes + pending-translation fallback
assert.deepEqual(formatFloatingLines(subFinal, 'vi'), {
  speaker: 'Lan',
  primary: 'Ti na đang chạy. Rất ổn định.',
  secondary: '',
  isDraft: false,
  isFallbackOriginal: false,
});
assert.deepEqual(formatFloatingLines(subFinal, 'en'), {
  speaker: 'Lan',
  primary: 'TINA is running. Very stable.',
  secondary: '',
  isDraft: false,
  isFallbackOriginal: false,
});
assert.deepEqual(formatFloatingLines(subDraft, 'bilingual'), {
  speaker: 'Lan',
  primary: 'TINA is running. Very stable',
  secondary: 'Ti na đang chạy. Rất ổn định.',
  isDraft: true,
  isFallbackOriginal: false,
});
const pendingOnly = formatFloatingLines({ stt: 'Đang nói tiếp', speaker: 'Lan', translation: null, isDraft: false }, 'en')!;
assert.equal(pendingOnly.primary, 'Đang nói tiếp');
assert.equal(pendingOnly.isFallbackOriginal, true);

// 4. Keyboard shortcuts (Ctrl+Alt+S / Ctrl+Alt+H) ignored inside inputs / Meet chat box
assert.equal(matchSubtitleShortcut({ ctrlKey: true, altKey: true, code: 'KeyS', key: 'ß' }), 'cycle-mode');
assert.equal(matchSubtitleShortcut({ ctrlKey: true, altKey: true, code: 'KeyH', key: '˙' }), 'toggle-bar');
assert.equal(matchSubtitleShortcut({ ctrlKey: true, altKey: true, shiftKey: true, code: 'KeyS', key: 'S' }), null);
assert.equal(matchSubtitleShortcut({ ctrlKey: false, altKey: true, code: 'KeyS', key: 's' }), null);
assert.equal(
  matchSubtitleShortcut({ ctrlKey: true, altKey: true, code: 'KeyS', key: 's', target: { tagName: 'TEXTAREA' } as unknown as EventTarget }),
  null,
);
assert.equal(
  matchSubtitleShortcut({
    ctrlKey: true,
    altKey: true,
    code: 'KeyS',
    key: 's',
    target: { tagName: 'DIV', closest: (sel: string) => sel.includes('textbox') } as unknown as EventTarget,
  }),
  null,
);

// 5. Google Meet presenting / screen-share detection (EN + VI)
const fakeDoc = (buttons: Array<{ label?: string; text?: string }>) => ({
  querySelectorAll: () => buttons.map(b => ({
    getAttribute: (name: string) => (name === 'aria-label' ? b.label ?? null : null),
    textContent: b.text ?? '',
  })) as unknown as NodeListOf<Element>,
});
assert.equal(isMeetPresenting(fakeDoc([{ label: 'Turn off microphone' }, { text: 'Chat with everyone' }])), false);
assert.equal(isMeetPresenting(fakeDoc([{ label: 'Stop presenting' }])), true);
assert.equal(isMeetPresenting(fakeDoc([{ text: 'Dừng trình bày' }])), true);
assert.equal(isMeetPresenting(fakeDoc([{ label: 'Dừng chia sẻ màn hình' }])), true);

console.log('✅ subtitle-bar: floating subtitle modes, draft pairing, hotkeys, and Meet screen-share detection passed');
