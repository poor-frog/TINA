/** Content-free turn-end evaluation: smart-turn + Namo decide complete vs thought-pause with safe fallback. */
import { randomUUID } from 'node:crypto';
import type { VoiceWorker, WorkerFactory } from './meeting-voice.js';
import { turnPauseMs } from './voice-trigger.js';

export const TURN_HOLD_PAUSE_MS = 1300;
export const TURN_FALLBACK_MIN_SILENCE_MS = 800;
export const TURN_PENDING_BUDGET_MS = 250;
export const TURN_AUDIO_TAIL_MS = 500;

export interface TurnDecision {
  action: 'dispatch_now' | 'hold_incomplete';
  holdPauseMs: number;
}

export type TurnVerdict =
  | { status: 'ready'; decision: TurnDecision; smart: number; namo: number; lexicalPauseMs: number }
  | { status: 'pending'; started: number }
  | { status: 'fallback'; reason: 'not_ready' | 'unavailable' | 'timeout' | 'audio_unavailable' };

export function evaluateTurnDecision(
  smartProb: number,
  namoProb: number,
  lexicalPauseMs: number,
): TurnDecision {
  const complete = smartProb >= 0.90
    || (lexicalPauseMs > 0
      ? smartProb >= 0.75 && namoProb >= 0.60
      : smartProb >= 0.60 || (smartProb >= 0.45 && namoProb >= 0.55));
  return complete
    ? { action: 'dispatch_now', holdPauseMs: 0 }
    : { action: 'hold_incomplete', holdPauseMs: TURN_HOLD_PAUSE_MS };
}

type AudioRow = {participant?: string | null; end: number; nextSample?: number;
  blocks: Float32Array[]; samples: number};

export class TurnShadow {
  private worker?: VoiceWorker;
  private ready = false;
  private serial = 0;
  private rows = new Map<number, AudioRow>();
  private pending?: {id: string; key: string; request: string; channel: number; started: number; endMs: number; epoch: number; lexicalPauseMs: number};
  private completed?: {key: string; epoch: number; decision: TurnDecision; smart: number; namo: number; lexicalPauseMs: number};
  private lastKey?: string;
  private epoch = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly control: boolean;
  private readonly onResult?: () => void;

  constructor(private factory: WorkerFactory, private log: (value: string) => void,
    private now: () => number = Date.now, options?: { control?: boolean; onResult?: () => void }) {
    this.control = options?.control === true;
    this.onResult = options?.onResult;
  }

  private record(value: object) {
    try { this.log(JSON.stringify({type:'voice_turn_shadow',mode:this.control?'control':'shadow',...value})); }
    catch { /* Observations cannot affect capture or voice. */ }
  }
  start() {
    if (this.worker) return;
    const serial = ++this.serial;
    try {
      this.worker = this.factory(event => {
        if (serial !== this.serial) return;
        if (event.event === 'turn-ready') { this.ready = true; this.record({status:'ready'}); return; }
        const pending = this.pending;
        if (event.event !== 'turn-result' || !pending || event.id !== pending.id) return;
        clearTimeout(this.timer); this.pending = undefined;
        if (pending.epoch !== this.epoch) return;
        const values = [event.smart_probability,event.namo_probability,event.smart_ms,event.namo_ms];
        if (values.some(v => typeof v !== 'number' || !Number.isFinite(v) || v < 0)
            || (event.smart_probability as number)>1 || (event.namo_probability as number)>1) {
          this.disable('invalid_result'); return;
        }
        const smart = event.smart_probability as number;
        const namo = event.namo_probability as number;
        const decision = evaluateTurnDecision(smart, namo, pending.lexicalPauseMs);
        this.completed = {
          key: pending.key, epoch: pending.epoch, decision, smart, namo,
          lexicalPauseMs: pending.lexicalPauseMs,
        };
        this.record({status:'observed',request_id:pending.request,channel:pending.channel,
          speech_end_ms:pending.endMs,candidate_at_ms:pending.started,
          lexical_pause_ms:pending.lexicalPauseMs,
          decision:decision.action,hold_pause_ms:decision.holdPauseMs,
          smart_probability:smart,namo_probability:namo,
          smart_ms:event.smart_ms,namo_ms:event.namo_ms,elapsed_ms:this.now()-pending.started,
          agree:(smart>=.5)===(namo>=.5)});
        try { this.onResult?.(); } catch { /* Turn wakeup cannot destabilize observer. */ }
      }, () => { if (serial === this.serial) this.disable('unavailable'); });
    } catch { this.disable('unavailable'); }
  }
  private disable(reason: string) {
    const worker=this.worker; this.worker=undefined; this.serial++; this.ready=false;
    clearTimeout(this.timer); this.pending=undefined; this.completed=undefined; worker?.close();
    this.clearAudio();
    this.record({status:reason});
    try { this.onResult?.(); } catch { /* Turn fallback wakeup cannot destabilize observer. */ }
  }
  feed(channel: number, pcm: Float32Array, stamp: number, participant?: string | null, startSample?: number) {
    if (!this.worker || !Number.isInteger(channel) || channel<0 || channel>=65536
        || !Number.isFinite(stamp) || !pcm.length || pcm.length>16000 || !pcm.every(Number.isFinite)) return;
    for (const [key,row] of this.rows) if(stamp-row.end>20000) this.rows.delete(key);
    let row=this.rows.get(channel);
    if (row && (Math.abs(stamp-row.end)>80 || participant && row.participant && participant!==row.participant
        || startSample!==undefined && row.nextSample!==undefined && Math.abs(startSample-row.nextSample)>160)) {
      this.rows.delete(channel); row=undefined;
      if(this.pending?.channel===channel) this.epoch++;
      this.completed=undefined;
    }
    if (!row) {
      if(this.rows.size>=32)return;
      row={participant,end:stamp,blocks:[],samples:0}; this.rows.set(channel,row);
    }
    row.participant=participant??row.participant; row.end=stamp+pcm.length/16;
    row.nextSample=startSample===undefined?undefined:startSample+pcm.length;
    row.blocks.push(pcm.slice()); row.samples+=pcm.length;
    while(row.samples>128000) {
      const first=row.blocks[0], excess=row.samples-128000;
      if(excess>=first.length){row.blocks.shift();row.samples-=first.length;}
      else {row.blocks[0]=first.slice(excess);row.samples-=excess;}
    }
  }
  private keyFor(text: string, caller: {channel:number;participant?:string|null}, endMs: number, request: string) {
    return JSON.stringify([request,caller.channel,caller.participant,endMs,text]);
  }
  observe(text: string, caller: {channel:number;participant?:string|null;startMs?:number}, endMs: number, request: string) {
    if(!this.ready || this.pending || !text || text.length>2000 || !Number.isFinite(endMs))return;
    const row=this.rows.get(caller.channel);
    if(!row || !row.samples || caller.participant && row.participant!==caller.participant
        || row.end<endMs-2 || row.end-endMs>3000)return;
    // A key is retained privately for deduplication; it is never included in diagnostics.
    const key=this.keyFor(text,caller,endMs,request);
    if(key===this.lastKey)return;
    const audio=new Float32Array(row.samples);let at=0;
    for(const block of row.blocks){audio.set(block,at);at+=block.length;}
    const sourceStart=row.end-row.samples/16;
    const offset=Math.max(0,Math.floor(((caller.startMs??sourceStart)-500-sourceStart)*16));
    // Cap audio tail at speech_end + 500ms so smart-turn scores the true turn boundary, not multi-second ASR wait silence.
    const endOffset=Math.min(audio.length,Math.max(offset+160,Math.ceil((endMs+TURN_AUDIO_TAIL_MS-sourceStart)*16)));
    if(offset>=endOffset)return;
    const selected=audio.subarray(offset,endOffset);
    const pending={id:randomUUID(),key,request,channel:caller.channel,started:this.now(),endMs,epoch:this.epoch,
      lexicalPauseMs:turnPauseMs(text)};
    this.pending=pending;this.lastKey=key;
    try {
      if(this.worker?.send({id:pending.id,text,audio:Buffer.from(selected.buffer,selected.byteOffset,selected.byteLength).toString('base64')})!==true) {
        this.disable('unavailable');return;
      }
      // A slow optional model is retired; VAD/ASR and turn control keep running independently.
      this.timer=setTimeout(()=>this.disable('timeout'),3000);this.timer.unref();
    }catch {this.disable('unavailable');}
  }
  verdict(text: string, caller: {channel:number;participant?:string|null}, endMs: number, request: string): TurnVerdict {
    const key=this.keyFor(text,caller,endMs,request);
    if(this.completed && this.completed.key===key && this.completed.epoch===this.epoch) {
      return {status:'ready',decision:this.completed.decision,smart:this.completed.smart,
        namo:this.completed.namo,lexicalPauseMs:this.completed.lexicalPauseMs};
    }
    if(!this.worker) return {status:'fallback',reason:'unavailable'};
    if(!this.ready) return {status:'fallback',reason:'not_ready'};
    if(this.pending && this.pending.epoch===this.epoch) {
      if(this.now()-this.pending.started < TURN_PENDING_BUDGET_MS) {
        return {status:'pending',started:this.pending.started};
      }
      return {status:'fallback',reason:'timeout'};
    }
    return {status:'fallback',reason:'audio_unavailable'};
  }
  clearAudio(){this.rows.clear();this.lastKey=undefined;this.completed=undefined;}
  resume(channel:number){if(this.pending?.channel===channel){this.epoch++;}this.lastKey=undefined;this.completed=undefined;}
  cancel(){this.epoch++;this.clearAudio();}
  close(){this.cancel();this.serial++;this.ready=false;clearTimeout(this.timer);
    this.worker?.close();this.worker=undefined;this.pending=undefined;}
}
