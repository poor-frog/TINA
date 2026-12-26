import assert from 'node:assert/strict';
import vm from 'node:vm';
import {WORKLET_SRC,createPcmCaptureNode} from './pcm-capture.js';
let Processor:any;
const messages:any[]=[];
const sandbox:any={AudioWorkletProcessor:class{port={postMessage:(x:any)=>messages.push(x)}},Float32Array,currentFrame:0,registerProcessor:(_name:string,p:any)=>{Processor=p}};
vm.runInNewContext(WORKLET_SRC,sandbox);
const processor=new Processor();
for(let i=0;i<64;i++){sandbox.currentFrame=i*128;processor.process([[new Float32Array(128).fill(.1)]]);}
assert.deepEqual(messages.map(m=>m.startFrame),[0,4096]);
sandbox.currentFrame=12000;
for(let i=0;i<32;i++){sandbox.currentFrame=12000+i*128;processor.process([[new Float32Array(128).fill(.2)]]);}
assert.equal(messages[2].startFrame,12000);
let node:any;
(globalThis as any).AudioWorkletNode=class{port:any={};constructor(){node=this}};
const received:any[]=[];
const old=Date.now;Date.now=()=>10000;
const context:any={currentTime:0,sampleRate:16000,audioWorklet:{addModule:async()=>{}}};
await createPcmCaptureNode(context,(pcm,timeline)=>received.push({pcm,timeline}),'local-worklet');
for(const data of messages){Date.now=()=>999999;node.port.onmessage({data});}
Date.now=old;
assert.deepEqual(received.map(r=>r.timeline.startSample),[0,4096,12000]);
assert.equal(received[1].timeline.captureMs,10256);
assert.equal(received[2].timeline.captureMs,10750);
assert.deepEqual(received[0].pcm,new Float32Array(4096).fill(.1));
console.log('worklet sample clock: callbacks delayed, frame gaps and source timestamps OK');

const originalPerformance=globalThis.performance;
let performanceMs=500;
Object.defineProperty(globalThis,'performance',{configurable:true,value:{now:()=>performanceMs}});
try {
  Date.now=()=>10000;
  const output={contextTime:0,performanceTime:0};
  const clockContext:any={currentTime:0,sampleRate:16000,audioWorklet:{addModule:async()=>{}},
    getOutputTimestamp:()=>output};
  const timed:any[]=[];
  await createPcmCaptureNode(clockContext,(_pcm,timeline)=>timed.push(timeline),'local-worklet');
  output.contextTime=60;
  output.performanceTime=70500;
  performanceMs=70500;
  Date.now=()=>80000;
  node.port.onmessage({data:{pcm:new Float32Array(1024),startFrame:60*16000}});
  assert.equal(timed[0].captureMs,80000,'device correlation corrects a ten-second audio clock lag');
  output.contextTime=66;
  output.performanceTime=76500;
  performanceMs=76500;
  Date.now=()=>86000;
  node.port.onmessage({data:{pcm:new Float32Array(1024),startFrame:60*16000+1024}});
  assert.equal(timed[1].captureMs,80064,'a queued frame retains its capture time instead of becoming fresh');
  assert.equal(timed[1].startSample,1024,'clock correction preserves source sample positions');
  // P1.3: a brief backward getOutputTimestamp() regression must clamp monotonically rather than reversing captureMs.
  output.contextTime=66.2;
  output.performanceTime=76500;
  node.port.onmessage({data:{pcm:new Float32Array(1024),startFrame:60*16000+2048}});
  assert.equal(timed[2].captureMs,80064,'backward getOutputTimestamp() jitter clamps monotonically instead of reversing clock');
  assert.equal(timed[2].startSample,2048,'clamped frame preserves exact sample offset');
} finally {
  Date.now=old;
  Object.defineProperty(globalThis,'performance',{configurable:true,value:originalPerformance});
}
console.log('device audio clock: drift correction preserves delayed frames and sample offsets');

for (const bufferSize of [1024, 4096]) {
  const outputs: any[] = [];
  const scope: any = { AudioWorkletProcessor: class { port = { postMessage: (value: any) => outputs.push(value) }; },
    Float32Array, currentFrame: 0, registerProcessor: (_: string, ctor: any) => { scope.Processor = ctor; } };
  vm.runInNewContext(WORKLET_SRC, scope);
  const worklet = new scope.Processor({processorOptions:{bufferSize}});
  const input = Float32Array.from({length: 16384}, (_, i) => Math.sin(i / 33));
  for (let start = 0; start < input.length; start += 128) {
    scope.currentFrame = start; worklet.process([[input.subarray(start, start + 128)]]);
  }
  assert.equal(outputs.length, input.length / bufferSize);
  const restored = new Float32Array(input.length);
  for (const value of outputs) { assert.equal(value.pcm.length, bufferSize); restored.set(value.pcm, value.startFrame); }
  assert.deepEqual(restored, input, 'both sizes preserve exact samples, order and source offsets');
  scope.currentFrame = 20000; worklet.process([[new Float32Array(128).fill(0.42)]]);
  for (let start = 21024; start < 21024 + bufferSize; start += 128) {
    scope.currentFrame = start; worklet.process([[new Float32Array(128)]]);
  }
  assert.equal(outputs.at(-2).startFrame, 20000, 'P1.3: discontinuity flushes partial pre-gap block instead of discarding it');
  assert.equal(outputs.at(-2).pcm.length, 128, 'P1.3: flushed partial block carries exact buffered length');
  assert.equal(outputs.at(-1).startFrame, 21024, 'a discontinuity cannot merge stale partial audio');
  assert.throws(() => new scope.Processor({processorOptions:{bufferSize: 513}}));
}
console.log('PCM frame A/B: 64/256 ms preserve samples and timestamps without duplication');

// Zero-copy transfer list + single-flight addModule on concurrent shared-context nodes + retry after failure.
{
  const transferLists: unknown[][] = [];
  const scope: any = {
    AudioWorkletProcessor: class {
      port = { postMessage: (_value: any, transfer?: unknown[]) => transferLists.push(transfer ?? []) };
    },
    Float32Array,
    currentFrame: 0,
    registerProcessor: (_: string, ctor: any) => { scope.Processor = ctor; },
  };
  vm.runInNewContext(WORKLET_SRC, scope);
  const worklet = new scope.Processor({ processorOptions: { bufferSize: 1024 } });
  for (let i = 0; i < 8; i++) {
    scope.currentFrame = i * 128;
    worklet.process([[new Float32Array(128).fill(0.25)]]);
  }
  assert.equal(transferLists.length, 1);
  assert.equal(transferLists[0].length, 1, 'postMessage passes [buf.buffer] transfer list for zero-copy handoff');
  assert.ok(transferLists[0][0] instanceof ArrayBuffer);

  let addCalls = 0;
  let releaseAdd!: () => void;
  const sharedCtx: any = {
    currentTime: 0,
    sampleRate: 16000,
    audioWorklet: {
      addModule: () => {
        addCalls++;
        return new Promise<void>((resolve) => { releaseAdd = resolve; });
      },
    },
  };
  const pending = [
    createPcmCaptureNode(sharedCtx, () => {}, 'shared-worklet'),
    createPcmCaptureNode(sharedCtx, () => {}, 'shared-worklet'),
    createPcmCaptureNode(sharedCtx, () => {}, 'shared-worklet'),
  ];
  releaseAdd();
  await Promise.all(pending);
  assert.equal(addCalls, 1, 'concurrent createPcmCaptureNode calls on one AudioContext register the module exactly once');

  let failFirst = true;
  let retryCalls = 0;
  const retryCtx: any = {
    currentTime: 0,
    sampleRate: 16000,
    audioWorklet: {
      addModule: async () => {
        retryCalls++;
        if (failFirst) { failFirst = false; throw new Error('transient CSP/load error'); }
      },
    },
  };
  await assert.rejects(() => createPcmCaptureNode(retryCtx, () => {}, 'retry-worklet'));
  await createPcmCaptureNode(retryCtx, () => {}, 'retry-worklet');
  assert.equal(retryCalls, 2, 'failed addModule clears single-flight slot so subsequent retry succeeds');

  // Regression (round-2 P2): worklet resets _buf/_n before postMessage so a transient postMessage throw never wedges capture.
  let throwOnce = true;
  const deliveredAfterThrow: Float32Array[] = [];
  const throwScope: any = {
    AudioWorkletProcessor: class {
      port = {
        postMessage: (value: any) => {
          if (throwOnce) { throwOnce = false; throw new Error('transient port error'); }
          deliveredAfterThrow.push(value.pcm);
        },
      };
    },
    Float32Array,
    currentFrame: 0,
    registerProcessor: (_: string, ctor: any) => { throwScope.Processor = ctor; },
  };
  vm.runInNewContext(WORKLET_SRC, throwScope);
  const resilient = new throwScope.Processor({ processorOptions: { bufferSize: 1024 } });
  let threw = false;
  for (let i = 0; i < 8; i++) {
    throwScope.currentFrame = i * 128;
    try { resilient.process([[new Float32Array(128).fill(0.1)]]); } catch { threw = true; }
  }
  assert.equal(threw, true);
  for (let i = 8; i < 16; i++) {
    throwScope.currentFrame = i * 128;
    resilient.process([[new Float32Array(128).fill(0.3)]]);
  }
  assert.equal(deliveredAfterThrow.length, 1, 'next frame still emits after a postMessage throw');
  assert.equal(deliveredAfterThrow[0].length, 1024);
}
console.log('worklet zero-copy transfer + single-flight addModule OK');

// Regression: +0.96% Docker/PulseAudio fast audio clock (fallback branch, getOutputTimestamp -> 0)
// slews monotonically back within <= 250ms of wall clock instead of drifting past +1000ms/+5000ms fences.
{
  let driftNode: any;
  const PrevNode = (globalThis as any).AudioWorkletNode;
  (globalThis as any).AudioWorkletNode = class { port: any = {}; constructor() { driftNode = this; } };
  const origNow = Date.now;
  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;
  try {
    const frames: number[] = [];
    const driftCtx: any = {
      currentTime: 0,
      sampleRate: 16000,
      audioWorklet: { addModule: async () => {} },
      getOutputTimestamp: () => ({ contextTime: 0, performanceTime: 0 }),
    };
    await createPcmCaptureNode(driftCtx, (_pcm, timeline) => { if (timeline) frames.push(timeline.captureMs); }, 'drift-worklet', 1024);
    // Simulate 3 minutes of 64ms frames running +0.96% faster than wall time (~2800 frames).
    for (let i = 0; i < 2800; i++) {
      fakeNow += 64 / 1.0096;
      driftNode.port.onmessage({ data: { pcm: new Float32Array(1024), startFrame: i * 1024 } });
    }
    let strictlyMonotonic = true;
    for (let i = 1; i < frames.length; i++) {
      if (frames[i] < frames[i - 1]) strictlyMonotonic = false;
    }
    const maxLeadMs = frames.at(-1)! - (fakeNow - 64);
    assert.equal(strictlyMonotonic, true, 'slewed fallback capture clock must never rewind');
    assert.ok(maxLeadMs <= 255, `fast fallback clock must stay within 250ms of wall clock, got ${maxLeadMs}ms`);
  } finally {
    Date.now = origNow;
    (globalThis as any).AudioWorkletNode = PrevNode;
  }
}
console.log('fallback capture clock: monotonic drift slewing prevents +0.96% future drift');

// P2-3: useOutputTimestamp=true slews monotonically without over-slewing after a short partial flush.
{
  let driftNode: any;
  const PrevNode = (globalThis as any).AudioWorkletNode;
  const origPerf = globalThis.performance;
  const origNow = Date.now;
  let fakeNow = 2_000_000;
  let fakePerf = 1_000;
  (globalThis as any).AudioWorkletNode = class { port: any = {}; constructor() { driftNode = this; } };
  Date.now = () => fakeNow;
  Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => fakePerf } });
  try {
    const out = { contextTime: 0.064, performanceTime: fakePerf };
    const frames: number[] = [];
    const ctx: any = {
      currentTime: 0,
      sampleRate: 16000,
      audioWorklet: { addModule: async () => {} },
      getOutputTimestamp: () => out,
    };
    await createPcmCaptureNode(ctx, (_pcm, timeline) => { if (timeline) frames.push(timeline.captureMs); }, 'output-slew-worklet', 1024);
    // Advance output clock ahead of wall clock so futureLeadMs > 500ms, then emit a 128-sample partial flush followed by 1024-sample frame.
    let sample = 0;
    for (let i = 0; i < 60; i++) {
      fakeNow += 50;
      fakePerf += 64;
      out.contextTime += 0.064;
      out.performanceTime = fakePerf;
      driftNode.port.onmessage({ data: { pcm: new Float32Array(1024), startFrame: sample } });
      sample += 1024;
    }
    const beforePartial = frames.at(-1)!;
    fakeNow += 8;
    fakePerf += 8;
    out.contextTime += 0.008;
    out.performanceTime = fakePerf;
    driftNode.port.onmessage({ data: { pcm: new Float32Array(128), startFrame: sample } });
    sample += 128;
    const atPartial = frames.at(-1)!;
    fakeNow += 50;
    fakePerf += 64;
    out.contextTime += 0.064;
    out.performanceTime = fakePerf;
    driftNode.port.onmessage({ data: { pcm: new Float32Array(1024), startFrame: sample } });
    const afterPartial = frames.at(-1)!;
    assert.ok(atPartial >= beforePartial, 'partial flush remains monotonic');
    assert.ok(afterPartial >= atPartial, 'frame after partial flush never over-slews backward');
    const leadMs = afterPartial - (fakeNow - 64);
    assert.ok(leadMs <= 520, `slewed outputTimestamp clock stays bounded near 500ms lead, got ${leadMs}ms`);
  } finally {
    Date.now = origNow;
    Object.defineProperty(globalThis, 'performance', { configurable: true, value: origPerf });
    (globalThis as any).AudioWorkletNode = PrevNode;
  }
}
console.log('outputTimestamp capture clock: monotonic slewing & partial-flush guard OK');
