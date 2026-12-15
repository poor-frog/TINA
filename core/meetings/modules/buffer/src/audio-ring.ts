/** Fixed PCM storage; sample positions are source-local and never use network arrival time. */
export interface AudioFrame {
  session: string; source: string; samples: Float32Array; captureMs: number; startSample?: number;
}
export interface AudioRange { startSample: number; endSample: number }
export interface AudioTimelineEvent extends AudioRange {
  session: string; source: string;
  kind: 'gap' | 'overflow' | 'duplicate' | 'clock-discontinuity' | 'source-limit';
}
export interface TimedAudio extends AudioFrame {
  startSample: number; endSample: number; sourceCaptureMs: number; clock: 'samples' | 'legacy';
}

export class AudioRing {
  private pcm: Float32Array;
  private present: Uint8Array;
  private first = 0;
  private end = 0;
  private origin?: number;
  private clockRefOffset = 0;
  constructor(readonly capacity = 16000 * 30, readonly sampleRate = 16000) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || !Number.isSafeInteger(sampleRate) || sampleRate < 1) throw new Error('Invalid audio capacity');
    this.pcm = new Float32Array(capacity);
    this.present = new Uint8Array(Math.ceil(capacity / 8));
  }
  private mark(sample:number,value:boolean):void {
    const i=sample%this.capacity, bit=1<<(i%8), byte=i>>3;
    if(value)this.present[byte]|=bit;else this.present[byte]&=~bit;
  }
  private has(sample:number):boolean { const i=sample%this.capacity;return !!(this.present[i>>3] & (1<<(i%8))); }
  get range(): AudioRange { return { startSample: this.first, endSample: this.end }; }
  get bytes(): number { return this.pcm.byteLength + this.present.byteLength; }
  append(frame: AudioFrame): { frame: TimedAudio | null; events: AudioTimelineEvent[] } {
    if (!frame.session || !frame.source || !Number.isFinite(frame.captureMs) || frame.samples.length < 1 ||
        frame.samples.length > this.sampleRate * 90 || frame.samples.some(v => !Number.isFinite(v)) ||
        (frame.startSample !== undefined && (!Number.isSafeInteger(frame.startSample) || frame.startSample < 0))) throw new Error('Invalid audio timeline frame');
    const events: AudioTimelineEvent[] = [];
    const emit = (kind: AudioTimelineEvent['kind'], startSample: number, endSample: number) => events.push({session:frame.session,source:frame.source,kind,startSample,endSample});
    let start = frame.startSample;
    if (start === undefined) {
      const inferred = this.origin === undefined ? 0 : Math.round((frame.captureMs - this.origin) * this.sampleRate / 1000);
      // Legacy senders have no sample counter: tolerate callback jitter, but keep large gaps explicit.
      start = this.origin === undefined || Math.abs(inferred - this.end) <= this.sampleRate / 10 ? this.end : Math.max(this.end, inferred);
    }
    const originalStart = start;
    const stop = start + frame.samples.length;
    if (!Number.isSafeInteger(stop)) throw new Error('Audio sample index exceeds safe range');
    if (this.origin === undefined) {
      this.origin = frame.captureMs - start * 1000 / this.sampleRate;
      this.first = this.end = start;
    }
    const canonicalMs = this.origin + start * 1000 / this.sampleRate;
    // Detect clock jumps or >100 ms drift steps relative to the last observed live clock offset,
    // without mutating `this.origin` (preserving the fixed sample-rate canonical archive timeline)
    // and without re-emitting on every subsequent frame once steady drift crosses 100 ms.
    const clockOffset = frame.captureMs - canonicalMs;
    if (Math.abs(clockOffset - this.clockRefOffset) > 100) {
      emit('clock-discontinuity', start, stop);
      // Do not let a stale, fully-duplicated frame overwrite the live clock reference.
      if (stop > this.end) this.clockRefOffset = clockOffset;
    }
    if (start < this.end) {
      emit('duplicate', start, Math.min(stop, this.end));
      start = this.end;
      if (stop <= start) return {frame:null,events};
    }
    if (start > this.end) emit('gap', this.end, start);
    const nextFirst = Math.max(this.first, stop - this.capacity);
    if (nextFirst > this.first) emit('overflow', this.first, nextFirst);
    // Never iterate over a potentially hours-long missing range.
    if (start - this.end >= this.capacity) this.present.fill(0);
    else for (let i = this.end; i < start; i++) this.mark(i, false);
    for (let i = Math.max(start, nextFirst); i < stop; i++) {
      this.pcm[i % this.capacity] = frame.samples[i - originalStart];
      this.mark(i, true);
    }
    this.first = nextFirst; this.end = stop;
    return {frame:{...frame, samples:frame.samples.subarray(start-originalStart),startSample:start,endSample:stop,
      captureMs:this.origin + start * 1000 / this.sampleRate,sourceCaptureMs:frame.captureMs+(start-originalStart)*1000/this.sampleRate,clock:frame.startSample === undefined ? 'legacy' : 'samples'}, events};
  }
  read(start: number, end: number): { samples: Float32Array | null; missing: AudioRange[]; captureMs: number | null } {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end-start > this.capacity) throw new Error('Invalid audio read range');
    const missing: AudioRange[] = [];
    let open: number | null = null;
    for (let i = start; i < end; i++) {
      const absent = i < this.first || i >= this.end || !this.has(i);
      if (absent && open === null) open = i;
      if (!absent && open !== null) { missing.push({startSample:open,endSample:i});open=null; }
    }
    if (open !== null) missing.push({startSample:open,endSample:end});
    if (missing.length) return {samples:null,missing,captureMs:null};
    const samples = new Float32Array(end-start);
    for (let i=start;i<end;i++) samples[i-start]=this.pcm[i%this.capacity];
    return {samples,missing,captureMs:this.origin === undefined ? null : this.origin + start*1000/this.sampleRate};
  }
}

/** One host budget across sessions, not an unbounded map per socket. */
export class AudioTimelinePool {
  private sources = new Map<string, AudioRing>();
  private lastCaptureMs = new Map<string, number>();
  private lastSeq = new Map<string, number>();
  private touchSeq = 0;
  readonly idleEvictMs: number;
  constructor(readonly maxSources=16, readonly capacity=16000*30, readonly sampleRate=16000, idleEvictMs?: number) {
    if (!Number.isSafeInteger(maxSources) || maxSources<1) throw new Error('Invalid source limit');
    const resolvedIdle = idleEvictMs ?? Math.max(1000, Math.round((capacity / sampleRate) * 1000));
    if (!Number.isFinite(resolvedIdle) || resolvedIdle < 0) throw new Error('Invalid idle eviction window');
    this.idleEvictMs = resolvedIdle;
  }
  private key(session:string,source:string):string { return JSON.stringify([session,source]); }
  private findIdleVictim(nowCaptureMs: number): string | null {
    let victimKey: string | null = null;
    let victimCaptureMs = Infinity;
    let victimSeq = Infinity;
    for (const [k, lastMs] of this.lastCaptureMs) {
      if (Number.isFinite(nowCaptureMs) && Number.isFinite(lastMs) && nowCaptureMs - lastMs >= this.idleEvictMs) {
        const seq = this.lastSeq.get(k) ?? Infinity;
        if (lastMs < victimCaptureMs || (lastMs === victimCaptureMs && seq < victimSeq)) {
          victimKey = k;
          victimCaptureMs = lastMs;
          victimSeq = seq;
        }
      }
    }
    return victimKey;
  }
  append(frame:AudioFrame): {frame:TimedAudio|null;events:AudioTimelineEvent[]} {
    const key=this.key(frame.session,frame.source);
    let ring=this.sources.get(key);
    if (!ring) {
      let victimKey: string | null = null;
      if (this.sources.size >= this.maxSources) {
        victimKey = this.findIdleVictim(frame.captureMs);
        if (!victimKey) {
          return {frame:null,events:[{session:frame.session,source:frame.source,kind:'source-limit',startSample:frame.startSample??0,endSample:(frame.startSample??0)+frame.samples.length}]};
        }
      }
      // Validate the new frame before evicting any existing source so a malformed frame never destroys a healthy ring.
      ring=new AudioRing(this.capacity,this.sampleRate);
      const result=ring.append(frame);
      if (victimKey) {
        this.sources.delete(victimKey);
        this.lastCaptureMs.delete(victimKey);
        this.lastSeq.delete(victimKey);
      }
      this.sources.set(key,ring);
      this.lastCaptureMs.set(key,frame.captureMs);
      this.lastSeq.set(key,++this.touchSeq);
      return result;
    }
    const result=ring.append(frame);
    const prevMs=this.lastCaptureMs.get(key);
    this.lastCaptureMs.set(key,prevMs===undefined?frame.captureMs:Math.max(prevMs,frame.captureMs));
    this.lastSeq.set(key,++this.touchSeq);
    return result;
  }
  read(session:string,source:string,start:number,end:number) { return this.sources.get(this.key(session,source))?.read(start,end) ?? {samples:null,missing:[{startSample:start,endSample:end}],captureMs:null}; }
  releaseSource(session:string,source:string):void {
    const key=this.key(session,source);
    this.sources.delete(key);
    this.lastCaptureMs.delete(key);
    this.lastSeq.delete(key);
  }
  release(session:string):void {
    for (const key of Array.from(this.sources.keys())) {
      if (JSON.parse(key)[0]===session) {
        this.sources.delete(key);
        this.lastCaptureMs.delete(key);
        this.lastSeq.delete(key);
      }
    }
  }
  get stats() { return {sources:this.sources.size,maxSources:this.maxSources,capacitySamples:this.capacity,sampleRate:this.sampleRate,bytes:[...this.sources.values()].reduce((n,r)=>n+r.bytes,0)}; }
}
