import { spawn } from 'node:child_process';

export type NoiseState = 'off' | 'starting' | 'low' | 'failed';
export interface NoiseFrame { channel:number; pcm:Float32Array; stamp:number; participant?:string|null; startSample?:number }
interface Worker { send(value:object):boolean; close():void }
type Event = {ready?:boolean;seq?:number;audio?:string};
export type NoiseFactory = (event:(value:Event)=>void, failed:(permanent?:boolean)=>void) => Worker;

/** Private LiveKit audio preprocessing. Credentials travel in handshake headers, never URL query. */
export function livekitNoiseFactory(base:string,token:string):NoiseFactory {
  return (event,failed)=>{
    const url=new URL(base+'/noise');url.protocol=url.protocol==='https:'?'wss:':'ws:';
    const socket=new WebSocket(url,['tina-audio-v1','cap.'+token]);
    let closed=false;const queued:string[]=[];
    const close=()=>{if(closed)return;closed=true;queued.length=0;try{socket.close();}catch{/* ignore */}};
    const fail=(permanent=false)=>{if(!closed){close();failed(permanent);}};
    socket.addEventListener('error',()=>fail(false));
    socket.addEventListener('close',(ev:any)=>fail(ev?.code===1008));
    socket.addEventListener('open',()=>{
      if(closed)return;
      try{for(const line of queued)socket.send(line);queued.length=0;}catch{fail();}
    });
    socket.addEventListener('message',message=>{
      if(closed)return;
      try{
        if(typeof message.data!=='string'||message.data.length>100000)throw Error('Invalid filter reply');
        event(JSON.parse(message.data));
      }catch{fail();}
    });
    return {close,send(value){
      if(closed||queued.length>=64||socket.bufferedAmount>128000)return false;
      const line=JSON.stringify(value);
      if(socket.readyState===WebSocket.OPEN)socket.send(line);
      else if(socket.readyState===WebSocket.CONNECTING)queued.push(line);
      else return false;
      return true;
    }};
  };
}

function safeStderrErrorClass(chunk:string):string|undefined {
  for(const line of chunk.split('\n')){
    const m=/^([A-Z][A-Za-z0-9_]*(?:Error|Exception))\b/.exec(line.trim());
    if(m)return m[1];
  }
  return undefined;
}

export const nativeNoiseWorker: NoiseFactory = (event, failed) => {
  const child=spawn(process.env.TINA_VOICE_PYTHON||'/opt/tina-voice/bin/python', ['-m','tina_meeting_voice.denoise_worker'],
    {stdio:['pipe','pipe','pipe'],env:{PATH:process.env.PATH,PYTHONUNBUFFERED:'1'}});
  let closed=false,buffer='',lastErrClass:string|undefined,stderrBytes=0;
  const close=()=>{if(closed)return;closed=true;child.stdin.end();child.kill('SIGKILL');};
  const fail=(reason?:string)=>{
    if(!closed){
      if(reason)console.error(JSON.stringify({type:'denoise_worker_failed',reason,error_class:lastErrClass,stderr_bytes:stderrBytes,at_ms:Date.now()}));
      close();failed();
    }
  };
  child.on('error',()=>fail('spawn_error'));
  child.on('close',(code,sig)=>fail(`exit:${code??'null'}:${sig??'none'}`));
  child.stdin.on('error',()=>fail('stdin_error'));
  child.stderr.on('data',(chunk:Buffer)=>{
    stderrBytes+=chunk.length;
    const cls=safeStderrErrorClass(chunk.toString('utf8'));
    if(cls)lastErrClass=cls;
  });
  child.stdout.on('data',(chunk:Buffer)=>{
    buffer+=chunk.toString('utf8');if(buffer.length>1_000_000){fail('output_overflow');return;}
    let index:number;while((index=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,index);buffer=buffer.slice(index+1);
      try{event(JSON.parse(line));}catch{fail('invalid_output');return;}}
  });
  return {close,send(value){if(closed||child.stdin.writableLength>128000)return false;
    child.stdin.write(JSON.stringify(value)+'\n');return true;}};
};

/** Off is an exact synchronous bypass. Failure drains only unacknowledged raw frames, once. */
export class NoiseSuppressor {
  state:NoiseState='off';
  private enabled=false;
  private closing=false;
  private worker?:Worker;
  private generation=0;
  private seq=0;
  private retryAt=0;
  private timer?:ReturnType<typeof setInterval>;
  private finish?:()=>void;
  private pending=new Map<number,{frame:NoiseFrame;deliver:(pcm:Float32Array)=>void;at:number;flushed?:boolean}>();
  private channelOrder=new Map<number,number[]>();
  constructor(private factory:NoiseFactory=nativeNoiseWorker,
    private log:(state:NoiseState)=>void=state=>console.log(JSON.stringify({type:'noise_suppression',state,at_ms:Date.now()})),
    private frameTimeoutMs=1500, private startupTimeoutMs=5000){}
  private mode(state:NoiseState){if(this.state!==state){this.state=state;try{this.log(state);}catch{ /* Metrics cannot block audio. */ }}}
  private drain(state:NoiseState, permanent=false){
    this.retryAt=state==='failed'?(permanent?Number.POSITIVE_INFINITY:Date.now()+5000):0;
    this.generation++;this.worker?.close();this.worker=undefined;clearInterval(this.timer);this.mode(state);
    const frames=[...this.pending.values()];this.pending.clear();this.channelOrder.clear();
    for(const item of frames){try{item.deliver(item.frame.pcm);}catch{console.error('[bot] audio delivery failed');}}
    this.finish?.();this.finish=undefined;
  }
  setEnabled(enabled:boolean){
    if(enabled===this.enabled)return;
    this.enabled=enabled;
    if(!enabled)this.drain('off');else {this.retryAt=0;this.mode('starting');}
  }
  feed(frame:NoiseFrame,deliver:(pcm:Float32Array)=>void){
    if(!this.enabled||this.state==='failed'&&Date.now()<this.retryAt){deliver(frame.pcm);return;}
    if(!Number.isInteger(frame.channel)||frame.channel<0||frame.channel>=65536||!Number.isFinite(frame.stamp)
      ||!frame.pcm.length||frame.pcm.length>16000||!frame.pcm.every(Number.isFinite)){deliver(frame.pcm);return;}
    if(!this.worker){
      this.mode('starting');
      const generation=++this.generation;
      try { this.worker=this.factory(event=>{
        if(generation!==this.generation)return;
        if(event.ready===true){
          // Refresh startup-queued timestamps so a valid slow cold-start doesn't expire immediately on 'low'.
          const readyAt=Date.now();
          for(const item of this.pending.values())item.at=readyAt;
          this.mode('low');return;
        }
        const item=this.pending.get(event.seq!);
        if(!item||typeof event.audio!=='string'||event.audio.length>90000){this.drain('failed');return;}
        const bytes=Buffer.from(event.audio,'base64');
        if(bytes.length!==item.frame.pcm.byteLength){this.drain('failed');return;}
        const pcm=new Float32Array(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength));
        if(!pcm.every(Number.isFinite)){this.drain('failed');return;}
        // The native worker emits complete original frames in source order on each channel (O(1) FIFO check).
        const chQueue=this.channelOrder.get(item.frame.channel);
        if(!chQueue||chQueue[0]!==event.seq!){this.drain('failed');return;}
        chQueue.shift();
        if(!chQueue.length)this.channelOrder.delete(item.frame.channel);
        this.pending.delete(event.seq!);item.deliver(pcm);
        if(!this.pending.size){this.finish?.();this.finish=undefined;}
      },(permanent)=>{
        if(generation!==this.generation)return;
        if(this.closing){this.finish?.();this.finish=undefined;return;}
        this.drain('failed',Boolean(permanent));
      }); }
      catch { this.drain('failed');deliver(frame.pcm);return; }
      const tickMs=Math.min(100,Math.max(15,Math.floor(this.frameTimeoutMs/4)));
      const idleFlushMs=Math.max(20,Math.min(350,Math.floor(this.frameTimeoutMs/3)));
      this.timer=setInterval(()=>{
        if(this.closing)return;
        const now=Date.now();
        const limit=this.state==='starting'?this.startupTimeoutMs:this.frameTimeoutMs;
        // Group pending packets per channel so an idle speaker triggers a targeted flush_channel
        // (supporting both 1-packet WebRTC NS and multi-packet DTLN lookahead) instead of killing the worker.
        const perChannel=new Map<number,Array<{frame:NoiseFrame;deliver:(pcm:Float32Array)=>void;at:number;flushed?:boolean}>>();
        for(const item of this.pending.values()){
          let list=perChannel.get(item.frame.channel);
          if(!list){list=[];perChannel.set(item.frame.channel,list);}
          list.push(item);
        }
        for(const [channel,items] of perChannel){
          const head=items[0];
          const tail=items[items.length-1];
          const headAge=now-head.at;
          const idleAge=now-tail.at;
          if(this.state==='low'&&!tail.flushed&&idleAge>=idleFlushMs){
            tail.flushed=true;
            try{
              if(!this.worker?.send({type:'flush_channel',channel})){this.drain('failed');return;}
            }catch{this.drain('failed');return;}
          }
          if(headAge>limit){this.drain('failed');return;}
        }
      },tickMs);this.timer.unref();
    }
    if(this.pending.size>=64){this.drain('failed');deliver(frame.pcm);return;}
    const seq=++this.seq;this.pending.set(seq,{frame,deliver,at:Date.now()});
    const chQueue=this.channelOrder.get(frame.channel);
    if(chQueue)chQueue.push(seq);else this.channelOrder.set(frame.channel,[seq]);
    try { if(!this.worker.send({type:'audio',seq,channel:frame.channel,stamp:frame.stamp,startSample:frame.startSample,
      participant:typeof frame.participant==='string'&&frame.participant.length<=512?frame.participant:null,
      audio:Buffer.from(frame.pcm.buffer,frame.pcm.byteOffset,frame.pcm.byteLength).toString('base64')}))this.drain('failed'); }
    catch {this.drain('failed');}
  }
  async close(){
    // Disable new intake and stop the watchdog immediately so late frames bypass synchronously
    // and the flush wait cannot race with frameTimeoutMs.
    this.enabled=false;
    this.closing=true;
    clearInterval(this.timer);
    this.timer=undefined;
    try{
      if(this.worker&&this.pending.size){
        let timer:ReturnType<typeof setTimeout>|undefined;
        await new Promise<void>(resolve=>{
          this.finish=resolve;timer=setTimeout(resolve,2000);
          try{if(!this.worker?.send({type:'flush'}))resolve();}catch{resolve();}
        });clearTimeout(timer);
      }
      this.drain('off');
    }finally{
      this.closing=false;
    }
  }
}
