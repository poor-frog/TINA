import assert from 'node:assert/strict';
import {
  currentGoogleMeetBot,
  isOwnedActiveBot,
  isOwnedBotInRoom,
  isOwnedBotJoining,
  isPreActiveBotStatus,
  isTerminalBotStatus,
  latestMiniCaption,
  ownedBotStage,
} from './meet-panel-state';
import type { BotMeeting } from './bot-transcript';
import { pinScope, pinSource, pinsFromStorage } from './meet-pins';
import { findTranscriptMatches } from './meet-transcript-search';

const meeting = (id: number, nativeMeetingId: string, status: string, startMs: number, platform = 'google_meet'): BotMeeting => ({
  id, nativeMeetingId, status, startMs, platform, title: `Meet ${id}`, shared: false,
});

assert.equal(isTerminalBotStatus('stopped'), true);
assert.equal(isTerminalBotStatus('active'), false);
assert.equal(currentGoogleMeetBot([
  meeting(1, 'abc-defg-hij', 'completed', 300),
  meeting(2, 'ABC-DEFG-HIJ', 'active', 200),
  meeting(3, 'abc-defg-hij', 'active', 100, 'zoom'),
], 'abc-defg-hij')?.id, 2, 'active run for the exact Google Meet room wins over terminal and other-platform rows');
assert.equal(currentGoogleMeetBot([
  meeting(1, 'abc-defg-hij', 'completed', 200),
  meeting(2, 'abc-defg-hij', 'stopped', 300),
], 'abc-defg-hij')?.id, 2, 'latest saved run is available when no Bot is active');
assert.equal(currentGoogleMeetBot([meeting(1, 'other-room', 'active', 300)], 'abc-defg-hij'), null);

const owned = meeting(4, 'abc-defg-hij', 'active', 200);
const shared = { ...meeting(5, 'abc-defg-hij', 'active', 300), shared: true };
assert.equal(currentGoogleMeetBot([shared, owned], 'abc-defg-hij'), owned);
assert.equal(currentGoogleMeetBot([shared], 'abc-defg-hij'), shared);
assert.equal(isOwnedActiveBot(owned), true);
assert.equal(isOwnedActiveBot(shared), false);
assert.equal(isOwnedActiveBot({ ...owned, shared: undefined }), false);
assert.equal(isOwnedActiveBot({ ...owned, status: 'completed' }), false);

// Pre-active vs in-room bot lifecycle classification
assert.equal(isPreActiveBotStatus('requested'), true);
assert.equal(isPreActiveBotStatus('joining'), true);
assert.equal(isPreActiveBotStatus('awaiting_admission'), true);
assert.equal(isPreActiveBotStatus('needs_help'), true);
assert.equal(isPreActiveBotStatus('needs_human_help'), true);
assert.equal(isPreActiveBotStatus('active'), false);
assert.equal(isPreActiveBotStatus('completed'), false);

assert.equal(ownedBotStage(null), 'none');
assert.equal(ownedBotStage(shared), 'none');
assert.equal(ownedBotStage(meeting(6, 'abc-defg-hij', 'requested', 200)), 'joining');
assert.equal(ownedBotStage(meeting(6, 'abc-defg-hij', 'joining', 200)), 'joining');
assert.equal(ownedBotStage(meeting(6, 'abc-defg-hij', 'awaiting_admission', 200)), 'waiting');
assert.equal(ownedBotStage(meeting(6, 'abc-defg-hij', 'needs_help', 200)), 'needs_help');
assert.equal(ownedBotStage(meeting(6, 'abc-defg-hij', 'needs_human_help', 200)), 'needs_help');
assert.equal(ownedBotStage(meeting(6, 'abc-defg-hij', 'active', 200)), 'in_room');
assert.equal(ownedBotStage(meeting(6, 'abc-defg-hij', 'stopping', 200)), 'stopping');
assert.equal(ownedBotStage(meeting(6, 'abc-defg-hij', 'failed', 200)), 'none');

assert.equal(isOwnedBotJoining(meeting(6, 'abc-defg-hij', 'joining', 200)), true);
assert.equal(isOwnedBotJoining(meeting(6, 'abc-defg-hij', 'awaiting_admission', 200)), true);
assert.equal(isOwnedBotJoining(meeting(6, 'abc-defg-hij', 'active', 200)), false);
assert.equal(isOwnedBotInRoom(meeting(6, 'abc-defg-hij', 'joining', 200)), false);
assert.equal(isOwnedBotInRoom(meeting(6, 'abc-defg-hij', 'awaiting_admission', 200)), false);
assert.equal(isOwnedBotInRoom(meeting(6, 'abc-defg-hij', 'active', 200)), true);
assert.equal(isOwnedBotInRoom(meeting(6, 'abc-defg-hij', 'stopping', 200)), true);
assert.equal(isOwnedBotInRoom(shared), false);

const gateway = 'http://127.0.0.1:28056';
const cfg = { botGatewayUrl: gateway, account: { id: '7', email: 'fixture@example.test',
  key: 'a'.repeat(43), gateway, terminal: 'http://127.0.0.1:23000' } };
const run = meeting(12, 'abc-defg-hij', 'active', 400);
const prefix = await pinScope(cfg, run);
const anotherRun = await pinScope(cfg, { ...run, id: 13 });
assert.notEqual(prefix, anotherRun);
assert.notEqual(prefix, await pinScope({ ...cfg, account: { ...cfg.account, id: '8' } }, run));
assert.notEqual(prefix, await pinScope({ ...cfg, botGatewayUrl: 'http://127.0.0.1:28057' }, run));
assert.equal(prefix.includes(cfg.account.key), false);
const source = { segment_id: 's1', text: 'Đã chốt.', absolute_start_time: '2026-11-21T10:00:01Z',
  absolute_end_time: '2026-11-21T10:00:02Z', completed: true };
const pin = pinSource(source)!;
assert.equal(pinSource({ ...source, completed: false }), undefined);
assert.equal(pinSource({ ...source, segment_id: 'legacy:12:0' }), undefined);
assert.deepEqual(pinsFromStorage(prefix, {
  [prefix + 's1']: { ...pin, label: 'Kết luận' },
  [anotherRun + 's1']: pin,
  [prefix + 'bad']: pin,
}), [{ segmentId: 's1', timeMs: Date.parse(source.absolute_start_time), label: 'Kết luận' }]);

console.log('Meet panel: exact Bot/room matching and lifecycle status passed');

assert.equal(prefix, await pinScope({ ...cfg, account: { ...cfg.account, key: 'b'.repeat(43) } }, run));

assert.equal(latestMiniCaption([], []), null);
const liveSegs = [
  { segment_id: 's1', text: 'Xin chào mọi người.', absolute_start_time: '2026-11-23T10:00:00Z', completed: true },
  { segment_id: 's2', text: 'Hôm nay chúng ta họp nhanh', absolute_start_time: '2026-11-23T10:00:04Z', completed: false },
];
const liveGroups = [
  {
    group_id: 'g1',
    members: [{ segment_id: 's1', source_text: 'Xin chào mọi người.' }],
    source_text: 'Xin chào mọi người.',
    translated_text: 'Hello everyone.',
    ready: true,
    speaker_id: 'p1',
    speaker_name: 'Nam',
    start_ms: 0,
    end_ms: 1000,
    status: 'complete' as const,
  },
];
assert.deepEqual(
  latestMiniCaption(liveSegs.slice(0, 1), liveGroups),
  { stt: 'Xin chào mọi người.' },
);
assert.deepEqual(
  latestMiniCaption(liveSegs, liveGroups),
  { stt: 'Xin chào mọi người. Hôm nay chúng ta họp nhanh' },
);

const searchRows = [
  { id: 'phrase', text: 'Đã chốt bản phát hành.', speaker: 'Nguyễn Đạt', timestamp: '2026-11-23T10:00:00Z' },
  { id: 'phrase', text: 'Release confirmed.', speaker: 'Nguyễn Đạt', timestamp: '2026-11-23T10:00:00Z' },
  ...Array.from({ length: 5 }, (_, id) => ({ id: `line-${id}`, text: 'Bản phát hành.', speaker: '', timestamp: '' })),
];
assert.deepEqual(findTranscriptMatches(searchRows, ' da chot ').map(row => row.id), ['phrase']);
assert.deepEqual(findTranscriptMatches(searchRows, 'nguyen dat'), [searchRows[0]]);
assert.deepEqual(findTranscriptMatches(searchRows, 'release'), [searchRows[1]]);
assert.deepEqual(findTranscriptMatches(searchRows, 'phat hanh').map(row => row.id), ['phrase', 'line-0', 'line-1', 'line-2']);
assert.deepEqual(findTranscriptMatches(searchRows, '   '), []);
