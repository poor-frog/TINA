import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startCaptureBridge } from './capture-bridge.js';

test('64 ms is limited to voice-enabled Google Meet and Teams; the bridge keeps sample clocks and both audio branches', async () => {
  for (const [platform, voiceAgentEnabled, expected] of [
    ['google_meet', true, 1024], ['google_meet', false, 4096], ['zoom', true, 4096], ['teams', true, 1024], ['teams', false, 4096],
  ] as const) {
    let selected: number | undefined;
    const callbacks = new Map<string, (...args: any[]) => void>();
    const captured: any[][] = [], voice: any[][] = [];
    const page = { async exposeFunction(name: string, fn: (...args: any[]) => void) { callbacks.set(name, fn); },
      async evaluate(_: unknown, args: any) { if (args?.captureBufferSize) selected = args.captureBufferSize; } };
    const stop = await startCaptureBridge(page as any,
      {platform, voiceAgentEnabled, botName:'TINA', transcribeEnabled:true} as any,
      {feedAudio(...args: any[]) { captured.push(args); }} as any, undefined, undefined, undefined,
      (...args) => { voice.push(args); });
    try {
      assert.equal(selected, expected);
      if (platform === 'google_meet') {
        callbacks.get('__tinaNamedAudioData')!(2, 'Speaker', Array(1024).fill(.1), 1800000000000, null, 2048);
        assert.equal(captured[0][2].length, 1024); assert.equal(captured[0][3], 1800000000000);
        assert.equal(captured[0][5], 2048); assert.equal(voice[0][1].length, 1024);
        assert.equal(voice[0][4],2048, 'sample clocks reach diagnostics without changing transcript audio');
      }
    } finally { await stop(); }
  }
});

test('experimental filter receives a copy path after raw archive and feeds identical cleaned PCM to ASR/VAD',async()=>{
  const callbacks=new Map<string,(...args:any[])=>void>(),raw:any[]=[],asr:Float32Array[]=[],vad:Float32Array[]=[];
  const page={async exposeFunction(name:string,fn:(...args:any[])=>void){callbacks.set(name,fn);},async evaluate(){}};
  const stop=await startCaptureBridge(page as any,{platform:'google_meet',botName:'TINA',voiceAgentEnabled:true} as any,
    {feedAudio(_:number,__:unknown,pcm:Float32Array){asr.push(pcm);}} as any,
    {captureFrame(value:any){raw.push(value);}} as any,undefined,undefined,
    (_,pcm)=>{vad.push(pcm);},(frame,deliver)=>deliver(frame.pcm.map(v=>v*.5)));
  try{
    callbacks.get('__tinaNamedAudioData')!(0,'Speaker',Array(1024).fill(.1),1800000000000,null,0);
    const archived=Buffer.from(raw[0].pcm,'base64');assert.equal(archived.readFloatLE(0),Math.fround(.1));
    assert.equal(asr[0][0],Math.fround(.05));assert.equal(vad[0],asr[0]);
  }finally{await stop();}
});

test('gmeet page bridge uses resolvedSpeaker (including sole-participant) and logs audible-unresolved diagnostics', async () => {
  const callbacks = new Map<string, (...args: any[]) => void>();
  const fed: any[][] = [];
  const observations: any[] = [];
  const botLogs: string[] = [];
  const resolvedNowArgs: Array<number | undefined> = [];
  let onAudioCb: ((index: number, pcm: Float32Array, timeline?: { captureMs: number; startSample: number }) => void) | undefined;
  let currentResolved: { name: string; participantId?: string; via: 'glow' | 'linger' | 'sole-participant' } | undefined = {
    name: 'JKY LEE',
    participantId: 'spaces/x/devices/348',
    via: 'sole-participant',
  };
  let speakersDestroyed = false;

  const prevGlobal = {
    TinaBrowserUtils: (globalThis as any).TinaBrowserUtils,
    logBot: (globalThis as any).logBot,
    __tinaGmeetCapture: (globalThis as any).__tinaGmeetCapture,
    __tinaGmeetSpeakers: (globalThis as any).__tinaGmeetSpeakers,
    __tinaGmeetHealthTimer: (globalThis as any).__tinaGmeetHealthTimer,
    __tinaNamedAudioData: (globalThis as any).__tinaNamedAudioData,
    __tinaPerSpeakerAudioData: (globalThis as any).__tinaPerSpeakerAudioData,
    __tinaObservation: (globalThis as any).__tinaObservation,
    __tinaRemoteAudioReady: (globalThis as any).__tinaRemoteAudioReady,
  };

  try {
    (globalThis as any).logBot = (m: string) => botLogs.push(m);
    (globalThis as any).TinaBrowserUtils = {
      createGmeetSpeakers: () => ({
        resolvedSpeaker: (nowMs?: number) => { resolvedNowArgs.push(nowMs); return currentResolved; },
        litNames: () => [],
        participantForName: () => undefined,
        getState: () => ({
          tiles: [{ id: 'spaces/x/devices/348', name: 'JKY LEE', self: false, speaking: false }],
          speakingNow: [],
          participantCount: 1,
          selectorStats: { knownClassHits: {}, lastKnownHitMs: 0 },
        }),
        destroy: () => { speakersDestroyed = true; },
      }),
      createGmeetCapture: (opts: any) => {
        onAudioCb = opts.onAudio;
        return { async start() {}, stop() {} };
      },
    };

    const page = {
      async exposeFunction(name: string, fn: (...args: any[]) => void) {
        callbacks.set(name, fn);
        (globalThis as any)[name] = fn;
      },
      async evaluate(fn: (arg?: any) => any, arg?: any) {
        return await fn(arg);
      },
    };

    const stop = await startCaptureBridge(
      page as any,
      { platform: 'google_meet', voiceAgentEnabled: true, botName: 'TINA', transcribeEnabled: true } as any,
      { feedAudio(...args: any[]) { fed.push(args); } } as any,
      { captureFrame() {}, captureObservation(rec: any) { observations.push(rec); } } as any,
    );

    try {
      assert.ok(onAudioCb, 'capture bridge registered gmeet onAudio callback');
      // 1) Sole-participant fallback carries speaker name + participant_id into pipeline.feedAudio,
      //    and resolvedSpeaker receives wall-clock Date.now() instead of drifted AudioContext captureMs.
      const wallBefore = Date.now();
      onAudioCb!(3, new Float32Array(1024).fill(0.1), { captureMs: 1800000000100, startSample: 0 });
      const wallAfter = Date.now();
      assert.equal(fed.length, 1);
      assert.equal(fed[0][0], 3);
      assert.equal(fed[0][1], 'JKY LEE');
      assert.equal(fed[0][3], 1800000000100, 'audio timeline still carries source captureMs');
      assert.equal(fed[0][4], 'spaces/x/devices/348');
      assert.ok(resolvedNowArgs[0] !== undefined && resolvedNowArgs[0] >= wallBefore && resolvedNowArgs[0] <= wallAfter,
        `resolvedSpeaker must receive Date.now() wall clock, not drifted captureMs (got ${resolvedNowArgs[0]})`);

      // 2) Audible frame with unresolved speaker emits gmeet-speakers diagnostic observation
      currentResolved = undefined;
      onAudioCb!(3, new Float32Array(1024).fill(0.1), { captureMs: 1800000000200, startSample: 1024 });
      assert.equal(fed.length, 2);
      assert.equal(fed[1][1], undefined);
      const diag = observations.find((o) => o.source === 'gmeet-speakers' && o.observation?.type === 'audible-unresolved');
      assert.ok(diag, 'audible-unresolved diagnostic observation emitted');
      assert.equal(diag.observation.channel, 3);
      assert.ok(botLogs.some((m) => m.includes('gmeet-speakers audible-unresolved')));
    } finally {
      await stop();
    }
    assert.equal(speakersDestroyed, true);
    assert.equal((globalThis as any).__tinaGmeetHealthTimer, null);
  } finally {
    Object.assign(globalThis as any, prevGlobal);
  }
});

test('page bridge transmits compact i16 base64 across exposeFunction and uses AudioWorklet with fallback on Zoom per-track & Teams mixed', async () => {
  const wirePayloads: unknown[] = [];
  const fed: Array<{ ch: number; pcm: Float32Array; ts: number; startSample?: number }> = [];
  const mixedFed: Array<{ pcm: Float32Array; ts: number }> = [];
  const observations: any[] = [];
  let workletCb: ((pcm: Float32Array, tl?: { captureMs: number; startSample: number }) => void) | undefined;
  let mixedOptsSeen: any;
  let failNextWorklet = false;
  let workletDisconnected = false;

  const savedKeys = [
    'TinaBrowserUtils', 'logBot', 'AudioContext', 'AudioWorkletNode',
    '__tinaCapturedRemoteAudioStreams', '__tinaTrackCaps', '__tinaTrackCtx', '__tinaTrackNextCh',
    '__tinaTrackEpochMs', '__tinaTrackNamer', '__tinaTrackBound', '__tinaTrackTopology',
    '__tinaMixRescan', '__tinaMixCtx', '__tinaMixDest', '__tinaMixSeen', '__tinaMixStreamRefs',
    '__tinaMixedCapture', '__tinaMixTopology', '__tinaMixCaptureStartedMs', '__tinaMixFrames',
    '__tinaMixEnergeticMs', '__tinaPerSpeakerAudioData', '__tinaNamedAudioData', '__tinaObservation',
    '__tinaRemoteAudioReady', '__tinaStreamPresence', '__tinaSpeakerHint', '__tinaTeamsCaption',
    '__tinaCsrc', '__tinaChatMessage', '__tinaZoomSpeakers', '__tinaCsrcPoll', '__tinaTeamsSpeakers',
    '__tinaTeamsCaptions', '__tinaTeamsHealthTimer',
  ] as const;
  const saved: Record<string, unknown> = {};
  for (const k of savedKeys) saved[k] = (globalThis as any)[k];

  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  (globalThis as any).setInterval = () => 1;
  (globalThis as any).clearInterval = () => {};

  try {
    // 1) Zoom per-track: AudioWorklet succeeds on stream-1, rejects on stream-2 -> falls back to ScriptProcessor
    let lastFallbackProc: any = null;
    (globalThis as any).AudioWorkletNode = class {};
    (globalThis as any).AudioContext = class {
      sampleRate = 16000;
      destination = {};
      audioWorklet = { addModule: async () => {} };
      resume() { return Promise.resolve(); }
      close() { return Promise.resolve(); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createMediaStreamDestination() { return { stream: { id: 'mix-dest', getAudioTracks: () => [] } }; }
      createScriptProcessor() {
        lastFallbackProc = { onaudioprocess: null, connect() {}, disconnect() {} };
        return lastFallbackProc;
      }
    };
    (globalThis as any).__tinaCapturedRemoteAudioStreams = [
      { id: 'zoom-s1', getAudioTracks: () => [{ id: 't1', readyState: 'live', muted: false }] },
      { id: 'zoom-s2', getAudioTracks: () => [{ id: 't2', readyState: 'live', muted: false }] },
    ];
    (globalThis as any).TinaBrowserUtils = {
      createPcmCaptureNode: async (_ctx: any, onPcm: any) => {
        if (failNextWorklet) {
          throw new Error('CSP blocked blob worklet');
        }
        failNextWorklet = true;
        workletCb = onPcm;
        return { port: { onmessage: null }, connect() {}, disconnect() { workletDisconnected = true; } };
      },
      createMixedAudioCapture: async (_stream: any, onPcm: any, opts: any) => {
        mixedOptsSeen = opts;
        onPcm(new Float32Array(4096).fill(0.25), 1800000001000, 0);
        return { stop() {} };
      },
    };

    const page = {
      async exposeFunction(name: string, fn: (...args: any[]) => void) {
        if (name === '__tinaPerSpeakerAudioData' || name === '__tinaNamedAudioData') {
          (globalThis as any)[name] = (...args: any[]) => {
            wirePayloads.push(name === '__tinaNamedAudioData' ? args[2] : args[1]);
            return fn(...args);
          };
        } else {
          (globalThis as any)[name] = fn;
        }
      },
      async evaluate(fn: (arg?: any) => any, arg?: any) {
        return await fn(arg);
      },
    };

    const stopZoom = await startCaptureBridge(
      page as any,
      { platform: 'zoom', botName: 'TINA', transcribeEnabled: true } as any,
      { feedAudio(ch: number, _n: unknown, pcm: Float32Array, ts: number, _p: unknown, startSample?: number) { fed.push({ ch, pcm, ts, startSample }); } } as any,
      { captureFrame() {}, captureObservation(rec: any) { observations.push(rec); } } as any,
    );
    await new Promise((r) => setTimeout(r, 10));

    assert.ok(workletCb, 'Zoom track 0 attached via AudioWorklet');
    workletCb!(new Float32Array(4096).fill(0.5), { captureMs: 1800000000500, startSample: 4096 });
    assert.equal(fed.length, 1);
    assert.equal(typeof wirePayloads[0], 'string');
    assert.ok(String(wirePayloads[0]).startsWith('i16:'), 'Zoom AudioWorklet frame crosses as i16 base64');
    assert.ok(Math.abs(fed[0].pcm[0] - 0.5) < 2e-4);
    assert.equal(fed[0].ts, 1800000000500);
    assert.equal(fed[0].startSample, 4096);

    assert.ok(lastFallbackProc, 'Zoom track 1 fell back to ScriptProcessor when AudioWorklet rejected');
    assert.ok(
      observations.some((o) => o.source === 'pertrack' && o.observation?.type === 'pertrack-worklet-fallback'),
      'pertrack-worklet-fallback observation emitted on worklet rejection',
    );
    lastFallbackProc.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.25) } });
    assert.equal(fed.length, 2);
    assert.ok(String(wirePayloads[1]).startsWith('i16:'), 'ScriptProcessor fallback also crosses as i16 base64');

    await stopZoom();
    assert.equal(workletDisconnected, true, 'teardown disconnects AudioWorklet node');

    // 2) Teams mixed lane passes createCaptureNode + replay:false and encodes frames as i16 base64
    const stopTeams = await startCaptureBridge(
      page as any,
      { platform: 'teams', botName: 'TINA', transcribeEnabled: true } as any,
      { feedAudio() {}, feedMixedAudio(pcm: Float32Array, ts: number) { mixedFed.push({ pcm, ts }); } } as any,
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mixedOptsSeen?.replay, false, 'bot mixed capture disables redundant native replay AudioContext');
    assert.equal(typeof mixedOptsSeen?.createCaptureNode, 'function', 'bot mixed capture injects AudioWorklet factory');
    assert.equal(mixedFed.length, 1);
    assert.ok(String(wirePayloads[2]).startsWith('i16:'), 'mixed lane frame crosses as i16 base64');
    assert.ok(Math.abs(mixedFed[0].pcm[0] - 0.25) < 2e-4);
    await stopTeams();
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    for (const k of savedKeys) {
      if (saved[k] === undefined) delete (globalThis as any)[k];
      else (globalThis as any)[k] = saved[k];
    }
  }
});

test('regression (Mục 1 review): cancels in-flight mixed capture on stop(), cleans Zoom double-failure stream ID, and drops malformed/empty wire frames safely', async () => {
  const savedKeys = [
    'TinaBrowserUtils', 'logBot', 'AudioContext', 'AudioWorkletNode',
    '__tinaCapturedRemoteAudioStreams', '__tinaTrackCaps', '__tinaTrackCtx', '__tinaTrackNextCh',
    '__tinaTrackEpochMs', '__tinaTrackNamer', '__tinaTrackBound', '__tinaTrackTopology',
    '__tinaMixRescan', '__tinaMixCtx', '__tinaMixDest', '__tinaMixSeen', '__tinaMixStreamRefs',
    '__tinaMixedCapture', '__tinaMixGen', '__tinaMixTopology', '__tinaMixCaptureStartedMs',
    '__tinaMixFrames', '__tinaMixEnergeticMs', '__tinaPerSpeakerAudioData', '__tinaNamedAudioData',
    '__tinaObservation', '__tinaRemoteAudioReady', '__tinaStreamPresence', '__tinaSpeakerHint',
    '__tinaTeamsCaption', '__tinaCsrc', '__tinaChatMessage', '__tinaZoomSpeakers', '__tinaCsrcPoll',
    '__tinaTeamsSpeakers', '__tinaTeamsCaptions', '__tinaTeamsHealthTimer',
  ] as const;
  const saved: Record<string, unknown> = {};
  for (const k of savedKeys) saved[k] = (globalThis as any)[k];
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  (globalThis as any).setInterval = () => 1;
  (globalThis as any).clearInterval = () => {};

  try {
    const callbacks = new Map<string, (...args: any[]) => void>();
    const page = {
      async exposeFunction(name: string, fn: (...args: any[]) => void) {
        callbacks.set(name, fn);
        (globalThis as any)[name] = fn;
      },
      async evaluate(fn: (arg?: any) => any, arg?: any) {
        return await fn(arg);
      },
    };

    // 1) P0 #1: stop() while async createMixedAudioCapture is still pending immediately tears down late capture
    let resolvePendingMix!: (cap: { stop(): void }) => void;
    let lateCapStopped = false;
    let readyCount = 0;
    const mixedFed: Float32Array[] = [];
    (globalThis as any).AudioWorkletNode = class {};
    (globalThis as any).AudioContext = class {
      sampleRate = 16000;
      destination = {};
      audioWorklet = { addModule: async () => {} };
      resume() { return Promise.resolve(); }
      close() { return Promise.resolve(); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createMediaStreamDestination() { return { stream: { id: 'mix-dest', getAudioTracks: () => [] } }; }
      createScriptProcessor() { throw new Error('ScriptProcessor unavailable'); }
    };
    (globalThis as any).__tinaCapturedRemoteAudioStreams = [
      { id: 'teams-s1', getAudioTracks: () => [{ id: 'mainAudio-1', readyState: 'live', muted: false }] },
    ];
    (globalThis as any).TinaBrowserUtils = {
      createPcmCaptureNode: async () => { throw new Error('CSP blocked blob worklet'); },
      createMixedAudioCapture: () => new Promise<{ stop(): void }>((resolve) => { resolvePendingMix = resolve; }),
    };

    const stopMix = await startCaptureBridge(
      page as any,
      { platform: 'teams', botName: 'TINA', transcribeEnabled: true } as any,
      { feedAudio() {}, feedMixedAudio(pcm: Float32Array) { mixedFed.push(pcm); } } as any,
      undefined,
      undefined,
      { observeRemoteEnergy() {}, ready() { readyCount++; }, unavailable() {} },
    );
    await stopMix();
    resolvePendingMix({ stop() { lateCapStopped = true; } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateCapStopped, true, 'late-resolving mixed capture is stopped immediately after stop()');
    assert.equal((globalThis as any).__tinaMixedCapture, null, '__tinaMixedCapture cleared on stop()');
    assert.equal(readyCount, 0, 'remoteAudioReady never fires for a cancelled capture');

    // 2) P1 #2: Zoom double failure (Worklet rejects + ScriptProcessor throws) removes stream ID & never signals ready
    let zoomReady = 0;
    const zoomObs: any[] = [];
    const zoomFed: Float32Array[] = [];
    (globalThis as any).__tinaCapturedRemoteAudioStreams = [
      { id: 'zoom-bad-1', getAudioTracks: () => [{ id: 'zt1', readyState: 'live', muted: false }] },
    ];
    const stopZoom = await startCaptureBridge(
      page as any,
      { platform: 'zoom', botName: 'TINA', transcribeEnabled: true } as any,
      { feedAudio(_ch: number, _n: unknown, pcm: Float32Array) { zoomFed.push(pcm); }, feedMixedAudio() {} } as any,
      { captureFrame() {}, captureObservation(rec: any) { zoomObs.push(rec); } } as any,
      undefined,
      { observeRemoteEnergy() {}, ready() { zoomReady++; }, unavailable() {} },
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(zoomReady, 0, 'remoteAudioReady must not fire when both Worklet and ScriptProcessor fail');
    assert.equal(((globalThis as any).__tinaTrackCaps as Map<string, unknown>).size, 0, 'failed stream ID evicted so rescan can retry');
    assert.ok(zoomObs.some((o) => o.observation?.type === 'pertrack-capture-failed'));

    // 3) P1 #3: Malformed / empty wire frames are dropped cleanly without throwing or poisoning subsequent valid frames
    assert.doesNotThrow(() => {
      callbacks.get('__tinaPerSpeakerAudioData')!(0, 'bad:corrupt', 1800000000000, 0);
      callbacks.get('__tinaPerSpeakerAudioData')!(0, 'i16:', 1800000000000, 0);
      callbacks.get('__tinaNamedAudioData')!(0, 'Alice', 'i16:AQ==', 1800000000000, null, 0);
    });
    assert.equal(zoomFed.length, 0, 'malformed and empty PCM wire frames are dropped');
    callbacks.get('__tinaPerSpeakerAudioData')!(0, [0.2, 0.3], 1800000000100, 0);
    assert.equal(zoomFed.length, 1, 'subsequent valid PCM frame still delivers cleanly');
    await stopZoom();

    // 4) Round-2 P1 #1: Zoom sync else-branch throw evicts stream ID & disconnects src;
    //    Worklet connect() throw detaches node before fallback; topology counts attached tracks only.
    let srcDisconnected = 0;
    delete (globalThis as any).AudioWorkletNode;
    (globalThis as any).AudioContext = class {
      sampleRate = 16000;
      destination = {};
      resume() { return Promise.resolve(); }
      close() { return Promise.resolve(); }
      createMediaStreamSource() { return { connect() {}, disconnect() { srcDisconnected++; } }; }
      createScriptProcessor() { throw new Error('sync ScriptProcessor fail'); }
    };
    (globalThis as any).__tinaCapturedRemoteAudioStreams = [
      { id: 'zoom-sync-fail', getAudioTracks: () => [{ id: 'zsf1', readyState: 'live', muted: false }] },
    ];
    const stopSyncFail = await startCaptureBridge(
      page as any,
      { platform: 'zoom', botName: 'TINA', transcribeEnabled: true } as any,
      { feedAudio() {}, feedMixedAudio() {} } as any,
    );
    assert.equal(((globalThis as any).__tinaTrackCaps as Map<string, unknown>).size, 0, 'sync else-branch throw evicts failed stream ID');
    assert.equal(srcDisconnected, 1, 'sync else-branch throw disconnects MediaStreamAudioSourceNode');
    await stopSyncFail();

    // Worklet connect() throw detaches node & falls back cleanly; pending tracks excluded from topology count.
    let resolveSecondWorklet!: (node: any) => void;
    let firstConnectThrows = true;
    let detachedBadNode = false;
    const badNodePort: { onmessage: (() => void) | null } = { onmessage: () => {} };
    const topoObs: number[] = [];
    (globalThis as any).AudioWorkletNode = class {};
    (globalThis as any).AudioContext = class {
      sampleRate = 16000;
      destination = {};
      audioWorklet = { addModule: async () => {} };
      resume() { return Promise.resolve(); }
      close() { return Promise.resolve(); }
      createMediaStreamSource() {
        return {
          connect(target: any) {
            if (target?.isBadWorklet && firstConnectThrows) { firstConnectThrows = false; throw new Error('connect rejected'); }
          },
          disconnect() {},
        };
      }
      createScriptProcessor() { return { onaudioprocess: null, connect() {}, disconnect() {} }; }
    };
    (globalThis as any).__tinaCapturedRemoteAudioStreams = [
      { id: 'zoom-t1', getAudioTracks: () => [{ id: 't1', readyState: 'live', muted: false }] },
      { id: 'zoom-t2', getAudioTracks: () => [{ id: 't2', readyState: 'live', muted: false }] },
    ];
    let workletCall = 0;
    (globalThis as any).TinaBrowserUtils = {
      createPcmCaptureNode: () => {
        workletCall++;
        if (workletCall === 1) {
          return Promise.resolve({
            isBadWorklet: true,
            port: badNodePort,
            connect() {},
            disconnect() { detachedBadNode = true; },
          });
        }
        return new Promise((resolve) => { resolveSecondWorklet = resolve; });
      },
    };
    const stopTopo = await startCaptureBridge(
      page as any,
      { platform: 'zoom', botName: 'TINA', transcribeEnabled: true } as any,
      { feedAudio() {}, feedMixedAudio() {} } as any,
      { captureFrame() {}, captureObservation(rec: any) { if (rec.observation?.type === 'pertrack-topology') topoObs.push(rec.observation.streams); } } as any,
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(detachedBadNode, true, 'worklet node disconnected when src.connect(node) throws');
    assert.equal(badNodePort.onmessage, null, 'worklet port.onmessage cleared when src.connect(node) throws');
    assert.deepEqual(topoObs, [1], 'topology counts only attached tracks (excludes pending track 2)');
    resolveSecondWorklet({ port: { onmessage: null }, connect() {}, disconnect() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(topoObs, [1, 2], 'topology updates to 2 once second track attaches');
    await stopTopo();

    // 5) Round-2 P2 #5: Mixed-lane .catch() stops cap if cap.start() rejects after cap creation.
    let capStoppedOnStartFail = false;
    (globalThis as any).AudioContext = class {
      sampleRate = 16000;
      destination = {};
      resume() { return Promise.resolve(); }
      close() { return Promise.resolve(); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createMediaStreamDestination() { return { stream: { id: 'mix-dest', getAudioTracks: () => [] } }; }
    };
    (globalThis as any).__tinaCapturedRemoteAudioStreams = [
      { id: 'teams-start-fail', getAudioTracks: () => [{ id: 'mainAudio-sf', readyState: 'live', muted: false }] },
    ];
    (globalThis as any).TinaBrowserUtils = {
      createMixedAudioCapture: async () => ({
        start: async () => { throw new Error('start boom'); },
        stop() { capStoppedOnStartFail = true; },
      }),
    };
    const stopMixCatch = await startCaptureBridge(
      page as any,
      { platform: 'teams', botName: 'TINA', transcribeEnabled: true } as any,
      { feedAudio() {}, feedMixedAudio() {} } as any,
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(capStoppedOnStartFail, true, 'mixed-lane .catch() stops cap when cap.start() fails');
    assert.equal((globalThis as any).__tinaMixedCapture, null, 'mixed-lane .catch() resets __tinaMixedCapture to null');
    await stopMixCatch();

    // 6) Gói A Review P0-1: Zoom per-track evicts on live-track 'ended' and 2s rescan NEVER re-attaches dead streams.
    let rescanFn: (() => void) | null = null;
    (globalThis as any).setInterval = (fn: () => void) => { rescanFn = fn; return 99; };
    let createdSources = 0;
    let disconnectedSources = 0;
    const endedListeners = new Map<string, () => void>();
    const deadTrack = {
      id: 'zt-old-ended',
      readyState: 'ended',
      muted: false,
      addEventListener(ev: string, fn: () => void) { if (ev === 'ended') endedListeners.set(this.id, fn); },
    };
    const liveTrack = {
      id: 'zt-live-1',
      readyState: 'live',
      muted: false,
      addEventListener(ev: string, fn: () => void) { if (ev === 'ended') endedListeners.set(this.id, fn); },
    };
    (globalThis as any).AudioContext = class {
      sampleRate = 16000;
      destination = {};
      audioWorklet = { addModule: async () => {} };
      resume() { return Promise.resolve(); }
      close() { return Promise.resolve(); }
      createMediaStreamSource() {
        createdSources++;
        return { connect() {}, disconnect() { disconnectedSources++; } };
      }
      createScriptProcessor() { return { onaudioprocess: null, connect() {}, disconnect() {} }; }
    };
    (globalThis as any).TinaBrowserUtils = {
      createPcmCaptureNode: async () => ({ port: { onmessage: null }, connect() {}, disconnect() {} }),
    };
    (globalThis as any).__tinaCapturedRemoteAudioStreams = [
      // Stream starts with an already-ended track[0] plus a live track[1] (renegotiation).
      { id: 'zoom-reneg-1', getAudioTracks: () => [deadTrack, liveTrack] },
    ];
    const stopZoomEvict = await startCaptureBridge(
      page as any,
      { platform: 'zoom', botName: 'TINA', transcribeEnabled: true } as any,
      { feedAudio() {}, feedMixedAudio() {} } as any,
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(createdSources, 1, 'attaches stream once');
    assert.equal(endedListeners.has('zt-old-ended'), false, 'must not bind ended listener on already-ended track[0]');
    assert.equal(endedListeners.has('zt-live-1'), true, 'binds ended listener on live track[1]');
    const chBeforeEnd = (globalThis as any).__tinaTrackNextCh;

    // Simulate live track ending; entry is evicted and subsequent 2s rescan ticks MUST NOT re-attach it.
    liveTrack.readyState = 'ended';
    endedListeners.get('zt-live-1')!();
    assert.equal(((globalThis as any).__tinaTrackCaps as Map<string, unknown>).size, 0, 'ended Zoom stream evicted');
    assert.equal(disconnectedSources, 1, 'source disconnected on track end');
    rescanFn?.();
    rescanFn?.();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(createdSources, 1, '2s rescan does NOT re-attach dead Zoom stream');
    assert.equal((globalThis as any).__tinaTrackNextCh, chBeforeEnd, 'channel counter does not burn on dead stream rescan');
    await stopZoomEvict();
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    for (const k of savedKeys) {
      if (saved[k] === undefined) delete (globalThis as any)[k];
      else (globalThis as any)[k] = saved[k];
    }
  }
});
