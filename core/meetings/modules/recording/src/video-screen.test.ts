import { VideoRecordingService, resolveRecordingScreenSize } from './video-recording';

let failed = 0;
const check = (name: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond ? '' : ` — ${detail}`}`);
  if (!cond) failed++;
};

check('default unset env resolves to 1280x720', resolveRecordingScreenSize({}) === '1280x720');
check('TINA_BOT_SCREEN=720p resolves to 1280x720', resolveRecordingScreenSize({ TINA_BOT_SCREEN: '720p' }) === '1280x720');
check('TINA_BOT_SCREEN=1080P resolves to 1920x1080', resolveRecordingScreenSize({ TINA_BOT_SCREEN: ' 1080P ' }) === '1920x1080');
check('TINA_BOT_SCREEN=1600x900x24 strips depth to 1600x900', resolveRecordingScreenSize({ TINA_BOT_SCREEN: '1600x900x24' }) === '1600x900');
check('TINA_BOT_SCREEN_SIZE exported by entrypoint takes precedence',
  resolveRecordingScreenSize({ TINA_BOT_SCREEN_SIZE: '1920x1080', TINA_BOT_SCREEN: '720p' }) === '1920x1080');
check('invalid TINA_BOT_SCREEN_SIZE falls through to valid TINA_BOT_SCREEN',
  resolveRecordingScreenSize({ TINA_BOT_SCREEN_SIZE: 'bad', TINA_BOT_SCREEN: '1080p' }) === '1920x1080');
check('invalid depth, out-of-bounds, odd dims, leading zeros, internal spaces & overflow fall back to 1280x720',
  resolveRecordingScreenSize({ TINA_BOT_SCREEN: '1920x1080x8' }) === '1280x720'
  && resolveRecordingScreenSize({ TINA_BOT_SCREEN: '640x480' }) === '1280x720'
  && resolveRecordingScreenSize({ TINA_BOT_SCREEN: '1365x768' }) === '1280x720'
  && resolveRecordingScreenSize({ TINA_BOT_SCREEN: '1280x721' }) === '1280x720'
  && resolveRecordingScreenSize({ TINA_BOT_SCREEN: '0800x0600' }) === '1280x720'
  && resolveRecordingScreenSize({ TINA_BOT_SCREEN: '1280x720x024' }) === '1280x720'
  && resolveRecordingScreenSize({ TINA_BOT_SCREEN: '1920 x 1080' }) === '1280x720'
  && resolveRecordingScreenSize({ TINA_BOT_SCREEN: '720 p' }) === '1280x720'
  && resolveRecordingScreenSize({ TINA_BOT_SCREEN: '99999999999999999999x720' }) === '1280x720'
  && resolveRecordingScreenSize({ TINA_BOT_SCREEN: 'nonsense' }) === '1280x720');

// Verify VideoRecordingService.buildFfmpegArgs() wires -video_size from env instead of hardcoding 1920x1080.
const savedSize = process.env.TINA_BOT_SCREEN_SIZE;
const savedScreen = process.env.TINA_BOT_SCREEN;
try {
  const getVideoSizeArg = (): string | undefined => {
    const svc = new VideoRecordingService(42, 'screen-test');
    const args = (svc as unknown as { buildFfmpegArgs(): string[] }).buildFfmpegArgs();
    const idx = args.indexOf('-video_size');
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  delete process.env.TINA_BOT_SCREEN_SIZE;
  delete process.env.TINA_BOT_SCREEN;
  const defSize = getVideoSizeArg();
  check('VideoRecordingService.buildFfmpegArgs() defaults -video_size to 1280x720', defSize === '1280x720', `got=${defSize}`);

  process.env.TINA_BOT_SCREEN = '1080p';
  const fhdSize = getVideoSizeArg();
  check('VideoRecordingService.buildFfmpegArgs() passes -video_size 1920x1080 for TINA_BOT_SCREEN=1080p', fhdSize === '1920x1080', `got=${fhdSize}`);

  process.env.TINA_BOT_SCREEN_SIZE = '1600x900';
  const customSize = getVideoSizeArg();
  check('VideoRecordingService.buildFfmpegArgs() prefers TINA_BOT_SCREEN_SIZE over TINA_BOT_SCREEN', customSize === '1600x900', `got=${customSize}`);
} finally {
  if (savedSize === undefined) delete process.env.TINA_BOT_SCREEN_SIZE;
  else process.env.TINA_BOT_SCREEN_SIZE = savedSize;
  if (savedScreen === undefined) delete process.env.TINA_BOT_SCREEN;
  else process.env.TINA_BOT_SCREEN = savedScreen;
}

if (failed) {
  console.error(`\n❌ video-screen: ${failed} check(s) FAILED.`);
  process.exit(1);
}
console.log('\n✅ video-screen: resolveRecordingScreenSize & buildFfmpegArgs match entrypoint TINA_BOT_SCREEN contract.');
