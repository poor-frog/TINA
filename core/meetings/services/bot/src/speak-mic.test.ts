import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSpeakController } from './capture-bridge.js';
import {createTtsPlayback} from './tts-playback.js';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('cleanup before first playback stops the audio sink without looking for a meeting microphone', async () => {
  let stopped=0;
  const page={evaluate(){throw new Error('No admitted meeting page');}};
  const controller=createSpeakController(page as never,{platform:'google_meet',voiceAgentEnabled:true} as never,
    ()=>({async speak(){return 'completed';},stop(){stopped++;}}));
  await controller.stop();
  await controller.stop();
  assert.equal(stopped,2);
});

test('a stalled renderer bounds Stop and fences late unmute until mute is verified', async context => {
  context.mock.timers.enable({apis:['setTimeout']});
  let release!: (on:boolean)=>void, evaluations=0, played=0, stopped=0;
  const page={evaluate(_fn:unknown,args:{desiredOn:boolean}){
    evaluations++;
    return evaluations===1 ? new Promise<boolean>(resolve=>{release=resolve;}) : Promise.resolve(args.desiredOn);
  }};
  const controller=createSpeakController(page as never,{platform:'google_meet',voiceAgentEnabled:true} as never,
    ()=>({async speak(){played++;return 'completed';},stop(){stopped++;}}));
  const speaking=controller.speak('Synthetic probe');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(evaluations,1);
  const stop=assert.rejects(controller.stop(),/mute could not be verified/);
  await new Promise(resolve=>setImmediate(resolve));
  context.mock.timers.tick(5000);
  await stop;
  assert.equal(await speaking,'stopped');
  assert(stopped>0);assert.equal(played,0);
  assert.equal(evaluations,1,'timed-out evaluations stay serialized');
  release(true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(evaluations,2,'the queued mute runs after the old evaluate resolves');
  assert.equal(played,0,'late unmute cannot start the cancelled audio');
  assert.equal(await controller.speak('Fresh request'),'completed');
  assert.equal(played,1);
});

test('stopping TTS mutes its sink but keeps the system microphone available to Meet', async () => {
  if (process.platform === 'win32') {
    const calls: string[] = [];
    await createTtsPlayback(undefined, { execPactl: async args => { calls.push(args.join(' ')); } }).stop();
    assert.deepEqual(calls, ['set-sink-mute tts_sink 1', 'set-source-mute virtual_mic 0']);
    return;
  }
  const dir=mkdtempSync(join(tmpdir(),'tina-mic-gate-')),before=process.env.PATH;
  const log=join(dir,'calls');
  writeFileSync(join(dir,'pactl'),'#!/bin/sh\nprintf "%s\\n" "$*" >> "$TINA_TEST_PACTL_LOG"\n',{mode:0o700});
  const previousLog=process.env.TINA_TEST_PACTL_LOG;
  try {
    process.env.PATH=dir+':'+before;process.env.TINA_TEST_PACTL_LOG=log;
    await createTtsPlayback().stop();
    assert.deepEqual(readFileSync(log,'utf8').trim().split('\n'),['set-sink-mute tts_sink 1','set-source-mute virtual_mic 0']);
  } finally {
    process.env.PATH=before;
    if(previousLog===undefined)delete process.env.TINA_TEST_PACTL_LOG;else process.env.TINA_TEST_PACTL_LOG=previousLog;
    rmSync(dir,{recursive:true,force:true});
  }
});

test('playback requires observed mic state, including delayed UI changes and rejected clicks', async () => {
  const previous = (globalThis as any).document;
  try {
    for (const mode of ['normal', 'delayed', 'device-recovery', 'decoy', 'disabled', 'refused', 'unknown', 'mute-refused']) {
      let on = false, calls = 0, started = 0, clicks = 0;
      let deviceReady=mode!=='device-recovery';
      if(!deviceReady)setTimeout(()=>{deviceReady=true;},70);
      const button = { disabled: mode === 'disabled',
        getAttribute(name: string) { return name === 'aria-label' ? !deviceReady ? 'Microphone problem. Show more info' : mode === 'unknown' ? 'Toggle microphone' : on ? 'Mute microphone' : 'Unmute microphone' : null; },
        click() {
          clicks++;
          if (mode === 'refused' || mode === 'disabled' || mode === 'mute-refused' && on) return;
          if (mode === 'delayed') setTimeout(() => { on = !on; }, 70);
          else on = !on;
        } };
      const decoy={getAttribute:()=> 'Microphone settings'};
      (globalThis as any).document = { querySelectorAll: () => mode==='decoy'?[decoy,button]:[button] };
      const page = { async evaluate(fn: any, arg: any) { return fn(arg); } };
      const controller = createSpeakController(page as any, {platform:'google_meet',voiceAgentEnabled:true} as any,
        () => ({ async speak(_, __, notify) { assert(on); calls++; notify?.(); return 'completed'; }, stop() {} }));
      const outcome = await controller.speak('Synthetic reply', 'auto', () => { started++; });
      const valid = ['normal', 'delayed', 'device-recovery', 'decoy'].includes(mode);
      assert.equal(outcome, valid ? 'completed' : 'failed', mode);
      assert.equal(started, valid || mode === 'mute-refused' ? 1 : 0, mode);
      assert.equal(calls, started, mode);
      if (valid) assert.equal(on, false);
      if (mode === 'disabled' || mode === 'unknown') assert.equal(clicks, 0);
      if (mode === 'mute-refused') await assert.rejects(controller.stop());
    }
  } finally { (globalThis as any).document = previous; }
});

test('Google Meet remote participant mute controls cannot establish the bot microphone state',async()=>{
  const previous=(globalThis as any).document;
  let on=false,remoteClicks=0,localClicks=0,spoken=0;
  const remote=(label:string)=>({getAttribute:(key:string)=>key==='aria-label'?label:null,click(){remoteClicks++;}});
  const local={disabled:false,getAttribute(key:string){
    if(key==='aria-label')return on?'Turn off microphone':'Turn on microphone';
    if(key==='data-is-muted')return String(!on);
    return null;
  },click(){localClicks++;on=!on;}};
  (globalThis as any).document={querySelectorAll:()=>[
    remote("You can't remotely mute a participant's microphone"),remote("Mute another participant's microphone"),local]};
  const page={async evaluate(fn:any,arg:any){return fn(arg);}};
  try{
    const controller=createSpeakController(page as any,{platform:'google_meet',voiceAgentEnabled:true} as any,
      ()=>({async speak(){assert(on);spoken++;return 'completed';},stop(){}}));
    assert.equal(await controller.speak('Synthetic reply'),'completed');
    assert.equal(spoken,1);assert.equal(remoteClicks,0);assert.equal(localClicks,2);assert.equal(on,false);
    await controller.stop();assert.equal(localClicks,2);
  }finally{(globalThis as any).document=previous;}
});

test('consecutive prepared sentences with keepOpen hold meeting mic open without toggling between sentences', async () => {
  const micTransitions: boolean[] = [];
  const page = { async evaluate(_fn: unknown, arg: { desiredOn: boolean }) { micTransitions.push(arg.desiredOn); return arg.desiredOn; } };
  const controller = createSpeakController(
    page as never,
    { platform: 'google_meet', voiceAgentEnabled: true } as never,
    () => ({
      async speak() { return 'completed'; },
      stop() {},
      prepare() {
        return {
          ready: Promise.resolve(true),
          cancel() {},
          async play(onStarted) { onStarted?.(); return 'completed'; },
        };
      },
    }),
  );
  const s1 = controller.prepare!('Câu một.');
  const s2 = controller.prepare!('Câu hai.');
  assert.equal(await s1.play(undefined, true), 'completed');
  assert.deepEqual(micTransitions, [true], 'mic stays open between consecutive sentences');
  assert.equal(await s2.play(undefined, false), 'completed');
  assert.deepEqual(micTransitions, [true, false], 'mic closes cleanly after final sentence');

  // If sentence 2 fails before playback after keepOpen=true, mic is cleanly muted.
  micTransitions.length = 0;
  let calls = 0;
  const controller2 = createSpeakController(
    page as never,
    { platform: 'google_meet', voiceAgentEnabled: true } as never,
    () => ({
      async speak() { return 'completed'; },
      stop() {},
      prepare() {
        const idx = ++calls;
        return {
          ready: Promise.resolve(idx === 1),
          cancel() {},
          async play() { return idx === 1 ? 'completed' : 'failed'; },
        };
      },
    }),
  );
  const a1 = controller2.prepare!('Câu một.');
  const a2 = controller2.prepare!('Câu hai lỗi.');
  assert.equal(await a1.play(undefined, true), 'completed');
  assert.equal(await a2.play(undefined, false), 'failed');
  assert.deepEqual(micTransitions, [true, false]);
});

test('speak() with dynamic keepOpen callback skips UI mic toggle into prepared playback and records micUnmute timing', async () => {
  const micTransitions: boolean[] = [];
  const timings: Array<Record<string, number | undefined> | undefined> = [];
  let holdOpen = false;
  const page = {
    async evaluate(_fn: unknown, arg: { desiredOn: boolean }) {
      micTransitions.push(arg.desiredOn);
      if (arg.desiredOn) await new Promise(resolve => setTimeout(resolve, 15));
      return arg.desiredOn;
    },
  };
  const controller = createSpeakController(
    page as never,
    { platform: 'google_meet', voiceAgentEnabled: true } as never,
    () => ({
      async speak() { return 'completed'; },
      stop() {},
      prepare() {
        const timing = { requestedAtMs: Date.now(), firstPcmAtMs: Date.now(), readyAtMs: Date.now() };
        return {
          ready: Promise.resolve(true),
          timing,
          cancel() {},
          async play(onStarted) {
            onStarted?.({ ...timing, playbackAtMs: Date.now() });
            return 'completed';
          },
        };
      },
    }),
  );
  const answer = controller.prepare!('Câu trả lời.');
  assert.equal(await answer.ready, true);
  const noticePlay = controller.speak('Đợi chút.', 'auto', t => timings.push({ ...t }), undefined, () => holdOpen);
  holdOpen = true;
  assert.equal(await noticePlay, 'completed');
  assert.deepEqual(micTransitions, [true]);
  assert.equal(await answer.play(t => timings.push({ ...t }), false), 'completed');
  assert.deepEqual(micTransitions, [true, false]);
  assert(timings[0]!.micUnmutedAtMs! - timings[0]!.micUnmuteStartedAtMs! >= 10);
  assert.equal(timings[1]!.micUnmutedAtMs! - timings[1]!.micUnmuteStartedAtMs!, 0);
});

test('Teams microphone control handles #microphone-button, data-tid toggle-mute, Vietnamese labels, and ignores decoys/disabled', async () => {
  const previous = (globalThis as any).document;
  try {
    // 1. Teams English shortcut labels on #microphone-button
    {
      let on = false, clicks = 0, spoken = 0;
      const btn = {
        disabled: false,
        getAttribute(name: string) { return name === 'aria-label' ? (on ? 'Mute mic (Ctrl+Shift+M)' : 'Unmute mic (Ctrl+Shift+M)') : null; },
        click() { clicks++; on = !on; },
      };
      (globalThis as any).document = { querySelector: (sel: string) => (sel === '#microphone-button' ? btn : null), querySelectorAll: () => [btn] };
      const page = { async evaluate(fn: any, arg: any) { return fn(arg); } };
      const controller = createSpeakController(page as any, { platform: 'teams', voiceAgentEnabled: true } as any,
        () => ({ async speak() { assert(on); spoken++; return 'completed'; }, stop() {} }));
      assert.equal(await controller.speak('Hello Teams'), 'completed');
      assert.equal(spoken, 1);
      assert.equal(clicks, 2);
      assert.equal(on, false);
    }

    // 2. Teams Vietnamese UI on [data-tid="toggle-mute"] while ignoring settings & mute-all decoys
    {
      let on = false, clicks = 0, decoyClicks = 0, spoken = 0;
      const decoySettings = {
        disabled: false,
        getAttribute: (name: string) => (name === 'aria-label' ? 'Cài đặt thiết bị micrô' : null),
        click() { decoyClicks++; },
      };
      const decoyAll = {
        disabled: false,
        getAttribute: (name: string) => (name === 'aria-label' ? 'Tắt tiếng tất cả mọi người' : null),
        click() { decoyClicks++; },
      };
      const viBtn = {
        disabled: false,
        getAttribute(name: string) { return name === 'aria-label' ? (on ? 'Tắt tiếng micrô (Ctrl+Shift+M)' : 'Bật tiếng micrô (Ctrl+Shift+M)') : null; },
        click() { clicks++; on = !on; },
      };
      (globalThis as any).document = {
        querySelector: (sel: string) => (sel === '[data-tid="toggle-mute"]' ? viBtn : null),
        querySelectorAll: () => [decoySettings, decoyAll, viBtn],
      };
      const page = { async evaluate(fn: any, arg: any) { return fn(arg); } };
      const controller = createSpeakController(page as any, { platform: 'teams', voiceAgentEnabled: true } as any,
        () => ({ async speak() { assert(on); spoken++; return 'completed'; }, stop() {} }));
      assert.equal(await controller.speak('Xin chào Teams'), 'completed');
      assert.equal(spoken, 1);
      assert.equal(clicks, 2);
      assert.equal(decoyClicks, 0);
      assert.equal(on, false);
    }

    // 3. Teams hard-muted (disabled by organizer) fails closed without clicking
    {
      let clicks = 0, spoken = 0;
      const disabledBtn = {
        disabled: false,
        getAttribute(name: string) {
          if (name === 'aria-disabled') return 'true';
          if (name === 'aria-label') return 'Unmute';
          return null;
        },
        click() { clicks++; },
      };
      (globalThis as any).document = { querySelector: (sel: string) => (sel === '#microphone-button' ? disabledBtn : null), querySelectorAll: () => [disabledBtn] };
      const page = { async evaluate(fn: any, arg: any) { return fn(arg); } };
      const controller = createSpeakController(page as any, { platform: 'teams', voiceAgentEnabled: true } as any,
        () => ({ async speak() { spoken++; return 'completed'; }, stop() {} }));
      assert.equal(await controller.speak('Blocked reply'), 'failed');
      assert.equal(clicks, 0);
      assert.equal(spoken, 0);
    }

    // 4. Teams ignores remote participant / speaker mute controls and handles "Bỏ tắt tiếng"
    {
      let on = false, clicks = 0, decoyClicks = 0, spoken = 0;
      const remoteMute = {
        disabled: false,
        getAttribute: (name: string) => (name === 'aria-label' ? 'Mute Alice Smith' : null),
        click() { decoyClicks++; },
      };
      const speakerMute = {
        disabled: false,
        getAttribute: (name: string) => (name === 'aria-label' ? 'Mute speaker' : null),
        click() { decoyClicks++; },
      };
      const hiddenDirect = {
        disabled: false,
        getAttribute: () => null,
        click() { decoyClicks++; },
      };
      const viUnmute = {
        disabled: false,
        getAttribute(name: string) { return name === 'aria-label' ? (on ? 'Tắt tiếng micrô' : 'Bỏ tắt tiếng micrô') : null; },
        click() { clicks++; on = !on; },
      };
      (globalThis as any).document = {
        querySelector: (sel: string) => (sel === '#microphone-button' ? hiddenDirect : null),
        querySelectorAll: () => [remoteMute, speakerMute, viUnmute],
      };
      const page = { async evaluate(fn: any, arg: any) { return fn(arg); } };
      const controller = createSpeakController(page as any, { platform: 'teams', voiceAgentEnabled: true } as any,
        () => ({ async speak() { assert(on); spoken++; return 'completed'; }, stop() {} }));
      assert.equal(await controller.speak('Chào Teams'), 'completed');
      assert.equal(spoken, 1);
      assert.equal(clicks, 2);
      assert.equal(decoyClicks, 0);
      assert.equal(on, false);
    }

    // 5. Teams fallback accepts "Mute (Ctrl+Shift+M)" and matching aria-label+title, while rejecting "Mute Michael" / "Mute Amy"
    {
      let on = false, clicks = 0, decoyClicks = 0, spoken = 0;
      const decoyMichael = {
        disabled: false,
        getAttribute: (name: string) => (name === 'aria-label' ? 'Mute Michael' : null),
        click() { decoyClicks++; },
      };
      const decoyAmy = {
        disabled: false,
        getAttribute: (name: string) => (name === 'aria-label' ? 'Mute Amy' : null),
        click() { decoyClicks++; },
      };
      const shortcutSelf = {
        disabled: false,
        getAttribute(name: string) {
          if (name === 'aria-label') return on ? 'Mute (Ctrl+Shift+M)' : 'Unmute (Ctrl+Shift+M)';
          if (name === 'title') return on ? 'Mute' : 'Unmute';
          return null;
        },
        click() { clicks++; on = !on; },
      };
      (globalThis as any).document = {
        querySelector: () => null,
        querySelectorAll: (sel?: string) => (sel === '[role="button"],button' ? [decoyMichael, decoyAmy, shortcutSelf] : []),
      };
      const page = { async evaluate(fn: any, arg: any) { return fn(arg); } };
      const controller = createSpeakController(page as any, { platform: 'teams', voiceAgentEnabled: true } as any,
        () => ({ async speak() { assert(on); spoken++; return 'completed'; }, stop() {} }));
      assert.equal(await controller.speak('Hello Teams shortcut'), 'completed');
      assert.equal(spoken, 1);
      assert.equal(clicks, 2);
      assert.equal(decoyClicks, 0);
      assert.equal(on, false);
    }

    // 6. Teams handles "Turn on mic"/"Turn off mic", skips 0x0 hidden direct button, and traverses same-origin iframes
    {
      let on = false, clicks = 0, hiddenClicks = 0, spoken = 0;
      const hiddenPrejoin = {
        disabled: false,
        getBoundingClientRect: () => ({ width: 0, height: 0 }),
        getAttribute: (name: string) => (name === 'aria-label' ? 'Unmute mic' : null),
        click() { hiddenClicks++; },
      };
      const iframeMic = {
        disabled: false,
        getBoundingClientRect: () => ({ width: 40, height: 40 }),
        getAttribute(name: string) { return name === 'aria-label' ? (on ? 'Turn off mic' : 'Turn on mic') : null; },
        click() { clicks++; on = !on; },
      };
      const iframeDoc = {
        querySelectorAll: (sel?: string) => (sel === '#microphone-button' || sel === '[role="button"],button,[role="switch"],[role="checkbox"]' ? [iframeMic] : []),
      };
      (globalThis as any).document = {
        querySelectorAll: (sel?: string) => {
          if (sel === 'iframe') return [{ contentDocument: iframeDoc }];
          if (sel === '#microphone-button') return [hiddenPrejoin];
          return [];
        },
      };
      const page = { async evaluate(fn: any, arg: any) { return fn(arg); } };
      const controller = createSpeakController(page as any, { platform: 'teams', voiceAgentEnabled: true } as any,
        () => ({ async speak() { assert(on); spoken++; return 'completed'; }, stop() {} }));
      assert.equal(await controller.speak('Hello Teams iframe'), 'completed');
      assert.equal(spoken, 1);
      assert.equal(clicks, 2);
      assert.equal(hiddenClicks, 0);
      assert.equal(on, false);
    }

    // 7. Google Meet Vietnamese self-mic labels work while remote participant Vietnamese labels are ignored
    {
      let on = false, localClicks = 0, remoteClicks = 0, spoken = 0;
      const remoteVi = {
        disabled: false,
        getAttribute: (name: string) => (name === 'aria-label' ? 'Tắt tiếng micrô của người tham gia khác' : null),
        click() { remoteClicks++; },
      };
      const remoteNamedVi = {
        disabled: false,
        getAttribute: (name: string) => (name === 'aria-label' ? 'Tắt micrô của Alice' : null),
        click() { remoteClicks++; },
      };
      const remoteNamedEn = {
        disabled: false,
        getAttribute: (name: string) => (name === 'aria-label' ? 'Turn off microphone for Alice' : null),
        click() { remoteClicks++; },
      };
      const localVi = {
        disabled: false,
        getAttribute(name: string) {
          if (name === 'aria-label') return on ? 'Tắt micrô (ctrl + d)' : 'Bật micrô (ctrl + d)';
          return null;
        },
        click() { localClicks++; on = !on; },
      };
      (globalThis as any).document = {
        querySelectorAll: (sel?: string) => (sel === 'iframe' ? [] : [remoteVi, remoteNamedVi, remoteNamedEn, localVi]),
      };
      const page = { async evaluate(fn: any, arg: any) { return fn(arg); } };
      const controller = createSpeakController(page as any, { platform: 'google_meet', voiceAgentEnabled: true } as any,
        () => ({ async speak() { assert(on); spoken++; return 'completed'; }, stop() {} }));
      assert.equal(await controller.speak('Xin chào Meet'), 'completed');
      assert.equal(spoken, 1);
      assert.equal(localClicks, 2);
      assert.equal(remoteClicks, 0);
      assert.equal(on, false);
    }
  } finally {
    (globalThis as any).document = previous;
  }
});

test('preempting speech whose ready fails still mutes an already-open microphone (no hot-mic race)', async () => {
  const micTransitions: boolean[] = [];
  let releaseFirstPlay!: () => void;
  const firstPlayGate = new Promise<void>(resolve => { releaseFirstPlay = resolve; });
  let releaseSecondReady!: (ok: boolean) => void;
  const secondReadyGate = new Promise<boolean>(resolve => { releaseSecondReady = resolve; });
  let prepareIndex = 0;
  const page = {
    async evaluate(_fn: unknown, arg: { desiredOn: boolean }) {
      micTransitions.push(arg.desiredOn);
      return arg.desiredOn;
    },
  };
  const controller = createSpeakController(
    page as never,
    { platform: 'google_meet', voiceAgentEnabled: true } as never,
    () => ({
      async speak() { return 'completed'; },
      stop() {},
      prepare() {
        const idx = ++prepareIndex;
        return {
          ready: idx === 1 ? Promise.resolve(true) : secondReadyGate,
          cancel() {},
          async play() {
            if (idx === 1) await firstPlayGate;
            return idx === 1 ? 'stopped' : 'failed';
          },
        };
      },
    }),
  );

  const first = controller.prepare!('Câu đầu');
  const second = controller.prepare!('Câu hai lỗi');
  const p1 = first.play(undefined, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(micTransitions, [true], 'first speech opened the mic');

  // Preempt while speech 1 is still active, then let speech 1 finish its finally block before speech 2 ready fails.
  const p2 = second.play(undefined, false);
  releaseFirstPlay();
  assert.equal(await p1, 'stopped');
  releaseSecondReady(false);
  assert.equal(await p2, 'failed');
  assert.deepEqual(micTransitions, [true, false], 'preempting failure must close the hot mic');
});

test('overlapping setMic(true) generations keep micPendingOpenCount > 0 so a third failed generation still mutes', async () => {
  const micTransitions: boolean[] = [];
  let releaseEval1!: (v: boolean | undefined) => void;
  let releaseEval2!: (v: boolean | undefined) => void;
  let evalCount = 0;
  let physicalMicOn = false;
  const page = {
    evaluate(_fn: unknown, arg: { desiredOn: boolean }) {
      micTransitions.push(arg.desiredOn);
      evalCount += 1;
      if (evalCount === 1) {
        return new Promise<boolean | undefined>(resolve => { releaseEval1 = resolve; });
      }
      if (evalCount === 2) {
        return new Promise<boolean | undefined>(resolve => {
          releaseEval2 = (v) => { if (v === true) physicalMicOn = true; resolve(v); };
        });
      }
      physicalMicOn = arg.desiredOn;
      return Promise.resolve(arg.desiredOn);
    },
  };
  let prepareIdx = 0;
  const controller = createSpeakController(
    page as never,
    { platform: 'teams', voiceAgentEnabled: true } as never,
    () => ({
      async speak() { return 'completed'; },
      stop() {},
      prepare() {
        const idx = ++prepareIdx;
        return {
          ready: Promise.resolve(idx !== 3),
          cancel() {},
          async play() { return idx === 3 ? 'failed' : 'completed'; },
        };
      },
    }),
  );

  const g1 = controller.prepare!('Gen 1');
  const g2 = controller.prepare!('Gen 2');
  const g3 = controller.prepare!('Gen 3 fails ready');

  const p1 = g1.play(undefined, false);
  await new Promise(resolve => setImmediate(resolve));
  const p2 = g2.play(undefined, false);
  await new Promise(resolve => setImmediate(resolve));

  // Gen 1 unmute fails so micOpen stays false, while Gen 2 unmute starts running in micQueue.
  releaseEval1(undefined);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(evalCount, 2, 'Gen 2 setMic(true) is now actively evaluating');

  // Gen 3 preempts with ready=false while Gen 2 is mid-unmute; it must queue setMic(false) behind Gen 2.
  const p3 = g3.play(undefined, false);
  await new Promise(resolve => setImmediate(resolve));
  releaseEval2(true);

  assert.equal(await p1, 'stopped');
  assert.equal(await p2, 'stopped');
  assert.equal(await p3, 'failed');
  assert.deepEqual(micTransitions, [true, true, false]);
  assert.equal(physicalMicOn, false, 'physical microphone must not stay hot after Gen 2 + Gen 3 race');
});

test('unverified setMic(false) marks micUncertain so next turn never skips unmute and recovers after mute verifies', async () => {
  const micTransitions: Array<{ desiredOn: boolean; result: boolean | undefined }> = [];
  let failNextMute = true;
  let played = 0;
  const page = {
    async evaluate(_fn: unknown, arg: { desiredOn: boolean }) {
      if (!arg.desiredOn && failNextMute) {
        failNextMute = false;
        micTransitions.push({ desiredOn: false, result: undefined });
        return undefined;
      }
      micTransitions.push({ desiredOn: arg.desiredOn, result: arg.desiredOn });
      return arg.desiredOn;
    },
  };
  const controller = createSpeakController(
    page as never,
    { platform: 'teams', voiceAgentEnabled: true } as never,
    () => ({
      async speak() { played += 1; return 'completed'; },
      stop() {},
    }),
  );

  // Turn 1: unmutes, speaks, then mute verification fails -> returns 'failed' and marks micUncertain=true.
  assert.equal(await controller.speak('Lượt 1'), 'failed');
  assert.equal(played, 1);

  // Turn 2: must NOT skip unmuting; fails closed while micUncertain=true, then retries mute in finally (clearing micUncertain).
  assert.equal(await controller.speak('Lượt 2'), 'failed');
  assert.equal(played, 1, 'must not play audio into an unverified microphone');

  // Turn 3: mic is verified muted again -> unmutes, speaks, and mutes cleanly.
  assert.equal(await controller.speak('Lượt 3'), 'completed');
  assert.equal(played, 2);
  assert.deepEqual(
    micTransitions.map(t => [t.desiredOn, t.result]),
    [
      [true, true],
      [false, undefined],
      [false, false],
      [true, true],
      [false, false],
    ],
  );
});

test('Teams hidden 0x0 #microphone-button falls through to visible [data-tid="toggle-mute"] instead of clicking hidden pre-join remnant', async () => {
  const previous = (globalThis as any).document;
  try {
    let on = false, visibleClicks = 0, hiddenClicks = 0, spoken = 0;
    const hiddenPrejoin = {
      disabled: false,
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      getAttribute: (name: string) => (name === 'aria-label' ? 'Unmute mic' : null),
      click() { hiddenClicks++; },
    };
    const visibleToolbarBtn = {
      disabled: false,
      getBoundingClientRect: () => ({ width: 40, height: 40 }),
      getAttribute: (name: string) => (name === 'aria-label' ? (on ? 'Mute mic' : 'Unmute mic') : null),
      click() { visibleClicks++; on = !on; },
    };
    (globalThis as any).document = {
      querySelectorAll: (sel?: string) => {
        if (sel === '#microphone-button') return [hiddenPrejoin];
        if (sel === '[data-tid="toggle-mute"]') return [visibleToolbarBtn];
        return [];
      },
    };
    const page = { async evaluate(fn: any, arg: any) { return fn(arg); } };
    const controller = createSpeakController(page as any, { platform: 'teams', voiceAgentEnabled: true } as any,
      () => ({ async speak() { assert(on); spoken++; return 'completed'; }, stop() {} }));
    assert.equal(await controller.speak('Xin chào Teams'), 'completed');
    assert.equal(spoken, 1);
    assert.equal(visibleClicks, 2);
    assert.equal(hiddenClicks, 0);
    assert.equal(on, false);
  } finally {
    (globalThis as any).document = previous;
  }
});
