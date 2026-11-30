import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TurnShadow, evaluateTurnDecision, TURN_HOLD_PAUSE_MS, TURN_PENDING_BUDGET_MS } from './turn-shadow.js';
import { VoiceTrigger } from './voice-trigger.js';
import type { WorkerFactory } from './meeting-voice.js';

function fixture(){
  let emit!:(value:Record<string,unknown>)=>void,failed!:()=>void;
  const sent:Record<string,unknown>[]=[],logs:string[]=[];let closed=0;
  const factory:WorkerFactory=(event,fail)=>{emit=event;failed=fail;return{
    send(value){sent.push(value as Record<string,unknown>);return true;},close(){closed++;}};};
  const shadow=new TurnShadow(factory,value=>logs.push(value));shadow.start();
  const ready=()=>emit({event:'turn-ready'});
  const result=()=>emit({event:'turn-result',id:sent.at(-1)?.id,smart_probability:.8,namo_probability:.9,smart_ms:20,namo_ms:30});
  return {shadow,ready,result,failed,sent,logs,emit,closed:()=>closed};
}

test('shadow observes bounded same-caller audio without exposing question or audio in logs',()=>{
  const f=fixture();
  try{
    for(let i=0;i<20;i++)f.shadow.feed(1,new Float32Array(16000).fill(.1),i*1000,'caller',i*16000);
    f.shadow.observe('private question',{channel:1,participant:'caller',startMs:10000},20000,'request');
    assert.equal(f.sent.length,0);f.ready();
    f.shadow.observe('private question',{channel:1,participant:'caller',startMs:10000},20000,'request');
    assert.equal(f.sent.length,1);
    assert.equal(Buffer.from(f.sent[0].audio as string,'base64').length,128000*4);
    f.result();
    const observed = f.logs.map(l => JSON.parse(l)).find(l => l.status === 'observed');
    assert(observed && observed.lexical_pause_ms === 0);
    assert(!f.logs.join('').includes('private question'));assert(!f.logs.join('').includes('audio'));
    f.shadow.observe('private question',{channel:1,participant:'caller',startMs:10000},20000,'request');
    assert.equal(f.sent.length,1);
    // Unfinished Vietnamese cue logs lexical_pause_ms === 2000 without leaking text.
    f.shadow.observe('giúp tôi phần backend và',{channel:1,participant:'caller',startMs:10000},20000,'request-2');
    assert.equal(f.sent.length,2);
    f.result();
    const unfinished = f.logs.map(l => JSON.parse(l)).filter(l => l.status === 'observed').at(-1);
    assert(unfinished && unfinished.lexical_pause_ms === 2000);
    assert(!f.logs.join('').includes('backend'));
  }finally{f.shadow.close();}
});

test('shadow tolerates small sample-counter jitter up to 160 samples without dropping ring buffer',()=>{
  const f=fixture();f.ready();
  try{
    f.shadow.feed(1,new Float32Array(1024).fill(.1),1000,'caller',0);
    f.shadow.feed(1,new Float32Array(1024).fill(.2),1064,'caller',1024+16); // +16 sample jitter (1ms)
    f.shadow.observe('xong chưa',{channel:1,participant:'caller',startMs:1000},1128,'req-jitter');
    assert.equal(f.sent.length,1);
    assert.equal(Buffer.from(f.sent[0].audio as string,'base64').length,2048*4);
  }finally{f.shadow.close();}
});

test('unknown/conflicting caller cannot borrow another channel audio',()=>{
  const f=fixture();f.ready();
  try{
    f.shadow.feed(1,new Float32Array(16000),1000,'alice',0);
    f.shadow.observe('question',{channel:1,participant:'bob'},2000,'request');
    f.shadow.observe('question',{channel:2,participant:'alice'},2000,'request');
    assert.equal(f.sent.length,0);
  }finally{f.shadow.close();}
});

test('Stop, source discontinuity and resumed speech fence late observations',()=>{
  for(const action of ['cancel','gap','resume'] as const){
    const f=fixture();f.ready();
    try{
      f.shadow.feed(1,new Float32Array(16000),1000,'alice',0);
      f.shadow.observe('question',{channel:1,participant:'alice'},2000,'request');
      if(action==='cancel')f.shadow.cancel();
      else if(action==='resume')f.shadow.resume(1);
      else f.shadow.feed(1,new Float32Array(16000),2100,'bob',32000);
      f.result();
      assert(!f.logs.some(l=>JSON.parse(l).status==='observed'));
    }finally{f.shadow.close();}
  }
});

test('optional inference failure and invalid score close only the observer',()=>{
  const f=fixture();f.ready();
  f.shadow.feed(1,new Float32Array(16000),1000,'alice');
  f.shadow.observe('question',{channel:1,participant:'alice'},2000,'request');
  f.emit({event:'turn-result',id:f.sent[0].id,smart_probability:NaN,namo_probability:.5,smart_ms:1,namo_ms:1});
  assert.equal(f.closed(),1);assert(f.logs.some(l=>JSON.parse(l).status==='invalid_result'));
  f.shadow.close();
});

test('observation may inspect an unfinished phrase without bypassing the baseline pause or ASR tail check',()=>{
  let now=1500;
  const trigger=new VoiceTrigger(()=>now);trigger.reset(0);
  trigger.feed({channel:1,speakerKey:'caller',startMs:1,endMs:1000,
    text:'TINA ơi, giúp tôi phần backend và',final:true});
  now+=350;
  assert.equal(trigger.question(1000),null);
  assert.equal(trigger.question(1000,true),'giúp tôi phần backend và');
  assert.equal(trigger.question(1200,true),null);
});

test('evaluateTurnDecision applies P1.2c thresholds for normal, grey-zone, lexical-cue, and high-confidence smart-turn utterances',()=>{
  // Normal sentence (lex=0): smart >= 0.60 dispatches even if namo < 0.5 (e.g. staging turn #5 namo=0.449).
  assert.deepEqual(evaluateTurnDecision(0.60, 0.35, 0), { action: 'dispatch_now', holdPauseMs: 0 });
  // Grey zone (0.45 <= smart < 0.60): namo >= 0.55 dispatches, namo < 0.55 holds.
  assert.deepEqual(evaluateTurnDecision(0.45, 0.55, 0), { action: 'dispatch_now', holdPauseMs: 0 });
  assert.deepEqual(evaluateTurnDecision(0.55, 0.54, 0), { action: 'hold_incomplete', holdPauseMs: TURN_HOLD_PAUSE_MS });
  // Low smart (< 0.45): always holds even if namo is high.
  assert.deepEqual(evaluateTurnDecision(0.44, 0.95, 0), { action: 'hold_incomplete', holdPauseMs: TURN_HOLD_PAUSE_MS });
  // High-confidence acoustic end (smart >= 0.90): dispatches immediately even with lexical cue & low namo (e.g. staging Turn #4 & #10).
  assert.deepEqual(evaluateTurnDecision(0.90, 0.35, 2000), { action: 'dispatch_now', holdPauseMs: 0 });
  assert.deepEqual(evaluateTurnDecision(0.9823, 0.3532, 2000), { action: 'dispatch_now', holdPauseMs: 0 });
  // Lexical continuation cue grey zone (0.75 <= smart < 0.90): requires namo >= 0.60 to dispatch immediately.
  assert.deepEqual(evaluateTurnDecision(0.75, 0.60, 2000), { action: 'dispatch_now', holdPauseMs: 0 });
  assert.deepEqual(evaluateTurnDecision(0.74, 0.95, 2000), { action: 'hold_incomplete', holdPauseMs: TURN_HOLD_PAUSE_MS });
  assert.deepEqual(evaluateTurnDecision(0.89, 0.59, 2000), { action: 'hold_incomplete', holdPauseMs: TURN_HOLD_PAUSE_MS });
});

test('TurnShadow caps audio tail at speech_end + 500ms, wakes onResult, and falls back cleanly on timeout/unavailable',()=>{
  let now = 3000;
  let emit!: (value: Record<string, unknown>) => void;
  let fail!: () => void;
  const sent: Record<string, unknown>[] = [];
  const logs: string[] = [];
  let wakeups = 0;
  const factory: WorkerFactory = (ev, fl) => {
    emit = ev; fail = fl;
    return { send(v) { sent.push(v as Record<string, unknown>); return true; }, close() {} };
  };
  const shadow = new TurnShadow(factory, l => logs.push(l), () => now, { control: true, onResult: () => { wakeups++; } });
  shadow.start();
  try {
    // Before ready -> fallback(not_ready).
    assert.deepEqual(shadow.verdict('xong chưa', { channel: 1, participant: 'a' }, 1500, 'req-1'), { status: 'fallback', reason: 'not_ready' });
    emit({ event: 'turn-ready' });
    // Feed 3 seconds of audio: speech from 1000..1500ms, followed by 2500ms of ASR-wait silence (1500..4000ms).
    for (let i = 0; i < 3; i++) shadow.feed(1, new Float32Array(16000).fill(i === 0 ? 0.2 : 0), 1000 + i * 1000, 'a', i * 16000);
    shadow.observe('xong chưa', { channel: 1, participant: 'a', startMs: 1000 }, 1500, 'req-1');
    assert.equal(sent.length, 1);
    // Audio slice must be capped at 1000..2000ms (endMs + 500ms = 1000ms = 16000 samples), NOT 3000ms (48000 samples).
    assert.equal(Buffer.from(sent[0].audio as string, 'base64').length, 16000 * 4);
    assert.equal(shadow.verdict('xong chưa', { channel: 1, participant: 'a' }, 1500, 'req-1').status, 'pending');

    // Past pending budget -> fallback(timeout) so a slow worker never stalls turns.
    now += TURN_PENDING_BUDGET_MS;
    assert.deepEqual(shadow.verdict('xong chưa', { channel: 1, participant: 'a' }, 1500, 'req-1'), { status: 'fallback', reason: 'timeout' });

    // When result arrives, decision is cached, logged with mode='control', and onResult wakes MeetingVoice.
    emit({ event: 'turn-result', id: sent[0].id, smart_probability: 0.82, namo_probability: 0.71, smart_ms: 68, namo_ms: 17 });
    assert.equal(wakeups, 1);
    const v = shadow.verdict('xong chưa', { channel: 1, participant: 'a' }, 1500, 'req-1');
    assert.equal(v.status, 'ready');
    assert.equal(v.decision.action, 'dispatch_now');
    const rec = logs.map(l => JSON.parse(l)).find(l => l.status === 'observed');
    assert.equal(rec.mode, 'control');
    assert.equal(rec.decision, 'dispatch_now');

    // Worker failure clears verdict and notifies fallback wakeup.
    fail();
    assert.equal(wakeups, 2);
    assert.deepEqual(shadow.verdict('xong chưa', { channel: 1, participant: 'a' }, 1500, 'req-1'), { status: 'fallback', reason: 'unavailable' });
  } finally {
    shadow.close();
  }
});
