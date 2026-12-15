import assert from 'node:assert/strict';
import {createGmeetPipeline} from './gmeet-pipeline.js';
import {SpeakerStreamManager} from './speaker-streams.js';
import {AudioTimelinePool} from '@tina/transcribe-buffer';
const sr=100,epoch=1800000000000;
const timeline=new AudioTimelinePool(2,3000,sr),archived:any[]=[],faults:any[]=[],submitted:Float32Array[]=[];
const pipe=createGmeetPipeline({timeline,sessionId:'capture',config:{sampleRate:sr,minAudioDuration:0,submitInterval:100,confirmThreshold:1},onAudioFrame:f=>archived.push(f),onError:e=>faults.push(e),
 transcribe:async audio=>{submitted.push(audio);return {text:'heard',duration:audio.length/sr,language:'en',segments:[{text:'heard',start:0,end:audio.length/sr}]};},sink:{segment:()=>{},finalize:()=>{}}});
pipe.feedAudio(1000,'You',new Float32Array(100),epoch,undefined,0);
pipe.feedAudio(1000,'You',new Float32Array(100).fill(.2),epoch+99999,undefined,100);
await pipe.flush();
assert.equal(archived[1].captureMs,epoch+1000,'arrival/source jitter must not rewrite indexed time');
assert(submitted.some(pcm=>pcm.length===120&&pcm[0]===0&&pcm[20]!==0),'ASR receives 200ms pre-roll from the ring');
assert.equal(timeline.stats.sources,1);await pipe.dispose();assert.equal(timeline.stats.sources,0);
const manager=new SpeakerStreamManager({sampleRate:sr,maxRetainedDuration:30,submitInterval:999});
manager.addSpeaker('voice','Voice');let overflow=0;manager.onOverflow=n=>overflow+=n;
for(let i=0;i<40;i++)manager.feedAudio('voice',new Float32Array(100).fill(.1),epoch+i*1000);
assert(overflow>0);assert((manager as any).buffers.get('voice').totalSamples<=sr*30);manager.removeAll();
const limiting=new SpeakerStreamManager();let limit=0;limiting.onLimit=n=>limit=n;
for(let i=0;i<33;i++)limiting.addSpeaker(String(i),'Voice');assert.equal(limit,32);assert.equal((limiting as any).buffers.size,32);limiting.removeAll();
console.log('PASS ASR ring integration: source clock, archived PCM, onset pre-roll, bounded pending audio and active turns');

// A stalled backend and rapid name rotations must have bounded live requests and still drain.
{
 let release=false;const held:Array<()=>void>=[];let calls=0;
 const pool=new AudioTimelinePool(2,3000,100);
 const stress=createGmeetPipeline({timeline:pool,config:{sampleRate:100,submitInterval:999},onError:()=>{},
  transcribe:async audio=>{calls++;if(!release)await new Promise<void>(resolve=>held.push(resolve));return {text:'voice',duration:audio.length/100,language:'en',segments:[{text:'voice',start:0,end:audio.length/100}]};},
  sink:{segment:()=>{},finalize:()=>{}}});
 for(let i=0;i<200;i++)stress.feedAudio(0,i%2?'A':'B',new Float32Array(10).fill(.1),epoch+i*100,undefined,i*10);
 assert(calls<=32);release=true;for(const resolve of held)resolve();await stress.dispose();assert.equal(pool.stats.sources,0);
 console.log('PASS source overload: stalled ASR, rapid rotations, bounded requests and clean drain');
}

// P0 #2 / P2 #5 regression: feedAudio after dispose() must not leak AudioRing sources or trigger STT calls.
{
 let lateStt=0;
 const pool=new AudioTimelinePool(4,3000,100);
 const p=createGmeetPipeline({timeline:pool,sessionId:'post-dispose',config:{sampleRate:100,minAudioDuration:0,submitInterval:100},
  transcribe:async()=>{lateStt++;return {text:'late',duration:1,language:'en',segments:[{text:'late',start:0,end:1}]};},
  sink:{segment:()=>{},finalize:()=>{}}});
 await p.dispose();
 p.feedAudio(0,'Alice',new Float32Array(100).fill(.2),epoch,undefined,0);
 assert.equal(pool.stats.sources,0,'feedAudio after dispose must not re-allocate an AudioRing');
 assert.equal(lateStt,0,'feedAudio after dispose must not invoke STT');
 console.log('PASS post-dispose guard: late feedAudio is a clean no-op');
}

// P0 #5 regression: preemptForEndpoint must NEVER deadlock buffer.inFlight=true when replacement window is silent or throws.
{
 // 5a: Trailing silence drops combined RMS below silenceRmsThreshold → preemptForEndpoint declines BEFORE calling onPreempt.
 const mgr1=new SpeakerStreamManager({sampleRate:100,minAudioDuration:0.5,submitInterval:100,confirmThreshold:1,silenceRmsThreshold:0.05});
 let preemptCalls=0,submits=0;
 const confirmed1:string[]=[];
 mgr1.onSegmentReady=()=>{submits++;};
 mgr1.onSegmentConfirmed=(_id,_n,text)=>confirmed1.push(text);
 mgr1.addSpeaker('s1','Alice');
 // Feed 1s speech just above threshold (RMS 0.06), trigger a non-idle in-flight submission (idleSubmitted=false).
 mgr1.feedAudio('s1',new Float32Array(100).fill(0.06),epoch);
 mgr1.requestEarlySubmit('s1');
 assert.equal(submits,1);
 // Append 2s of silence so combined 3s RMS (~0.0346) falls below 0.05.
 mgr1.feedAudio('s1',new Float32Array(200).fill(0),epoch+1000);
 const preemptedSilent=mgr1.preemptForEndpoint('s1',epoch+3000,()=>{preemptCalls++;});
 assert.equal(preemptedSilent,false,'silent combined window declines preemption');
 assert.equal(preemptCalls,0,'onPreempt must NOT abort the live request when replacement would silent-skip');
 // Original in-flight request still resolves normally and unlocks the turn!
 const seq1=mgr1.getActiveRequestSeq('s1');
 assert.notEqual(seq1,undefined,'original in-flight request seq stays active');
 mgr1.handleTranscriptionResult('s1','hello world',1.0,[{text:'hello world',start:0,end:1.0}],'en',seq1);
 assert.deepEqual(confirmed1,['hello world']);
 mgr1.removeAll();

 // 5b: If onSegmentReady throws synchronously after onPreempt aborted the prior request, inFlight must remain false (no deadlock).
 const mgr2=new SpeakerStreamManager({sampleRate:100,minAudioDuration:0.5,submitInterval:100,confirmThreshold:1,silenceRmsThreshold:0.01});
 let throwNext=false,submits2=0,preemptCalls2=0;
 const confirmed2:string[]=[];
 mgr2.onSegmentReady=()=>{submits2++;if(throwNext){throwNext=false;throw new Error('sync submit fail');}};
 mgr2.onSegmentConfirmed=(_id,_n,text)=>confirmed2.push(text);
 mgr2.addSpeaker('s2','Bob');
 mgr2.feedAudio('s2',new Float32Array(100).fill(0.2),epoch);
 mgr2.requestEarlySubmit('s2');
 assert.equal(submits2,1);
 mgr2.feedAudio('s2',new Float32Array(100).fill(0.2),epoch+1000);
 throwNext=true;
 const preemptedThrow=mgr2.preemptForEndpoint('s2',epoch+2000,()=>{preemptCalls2++;});
 assert.equal(preemptCalls2,1,'onPreempt genuinely fired to abort the prior request');
 assert.equal(preemptedThrow,false);
 assert.equal(submits2,2,'preempt attempted the replacement submit that threw synchronously');
 // Next submission MUST proceed (not deadlocked with inFlight=true!).
 mgr2.feedAudio('s2',new Float32Array(100).fill(0.2),epoch+2000);
 await mgr2.flushSpeaker('s2',false);
 assert.equal(submits2,3,'subsequent audio still submits after sync-throw during preemption');
 const seq2=mgr2.getActiveRequestSeq('s2');
 assert.notEqual(seq2,undefined);
 mgr2.handleTranscriptionResult('s2','recovered speech',3.0,[{text:'recovered speech',start:0,end:3.0}],'en',seq2);
 assert.deepEqual(confirmed2,['recovered speech']);
 mgr2.removeAll();

 // 5c (Gói A Review P1-2): sync-throw over a >maxBufferDuration window must reset capCutSample=undefined so subsequent turns are not poisoned.
 const mgr3=new SpeakerStreamManager({sampleRate:100,minAudioDuration:0.5,maxBufferDuration:5,maxRetainedDuration:10,submitInterval:100,confirmThreshold:1,silenceRmsThreshold:0.01});
 let throwCap=false,submits3=0;
 mgr3.onSegmentReady=()=>{submits3++;if(throwCap){throwCap=false;throw new Error('cap submit throw');}};
 mgr3.addSpeaker('s3','Carol');
 mgr3.feedAudio('s3',new Float32Array(100).fill(0.2),epoch);
 mgr3.requestEarlySubmit('s3');
 // Grow buffer beyond maxBufferDuration (5s = 500 samples) so submitBuffer sets capCutSample.
 mgr3.feedAudio('s3',new Float32Array(500).fill(0.2),epoch+1000);
 throwCap=true;
 const preemptedCap=mgr3.preemptForEndpoint('s3',epoch+6000,()=>{});
 assert.equal(preemptedCap,false);
 assert.equal((mgr3 as any).buffers.get('s3').capCutSample,undefined,'capCutSample must be cleared when submitBuffer throws synchronously');
 mgr3.removeAll();
 console.log('PASS P0 #5 + P1-2 preemption: no abort on silent-skip, no inFlight deadlock, capCutSample cleared on sync throw');
}
