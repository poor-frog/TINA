import assert from 'node:assert/strict';
import {AudioRing,AudioTimelinePool} from './audio-ring.js';
const frame=(start:number,samples:number[],captureMs=1000+start*100)=>({session:'session',source:'mic',startSample:start,captureMs,samples:Float32Array.from(samples)});
const ring=new AudioRing(5,10);
ring.append(frame(0,[0,1,2]));ring.append(frame(3,[3,4]));
assert.deepEqual([...ring.read(0,5).samples!],[0,1,2,3,4]);
const wrapped=ring.append(frame(5,[5,6]));assert.equal(wrapped.events[0].kind,'overflow');
assert.deepEqual([...ring.read(2,7).samples!],[2,3,4,5,6]);
assert.equal(ring.read(0,2).samples,null);
const duplicate=ring.append(frame(5,[500,600]));assert.equal(duplicate.frame,null);
assert.deepEqual([...ring.read(2,7).samples!],[2,3,4,5,6]);
assert.equal(ring.append(frame(6,[600,7])).frame!.sourceCaptureMs,1700);assert.deepEqual([...ring.read(3,8).samples!],[3,4,5,6,7]);
const gap=ring.append(frame(10,[10,11]));assert(gap.events.some(e=>e.kind==='gap'&&e.startSample===8&&e.endSample===10));
assert.deepEqual(ring.read(7,12).missing,[{startSample:8,endSample:10}]);
ring.append(frame(100000,[9]));assert.equal(ring.read(99996,100001).samples,null);
assert.throws(()=>ring.append(frame(NaN,[1])));assert.throws(()=>ring.append(frame(1,[Infinity])));
assert.throws(()=>ring.read(0,6));
const delayed=new AudioRing(10,10);delayed.append(frame(0,[1,2]));
const time=delayed.append(frame(2,[3],999999));assert.equal(time.frame!.captureMs,1200);assert(time.events.some(e=>e.kind==='clock-discontinuity'));
// Subsequent steady frames on the shifted clock must NOT re-emit clock-discontinuity on every frame,
// while preserving the fixed sample-derived canonical captureMs and raw sourceCaptureMs.
const afterShift=delayed.append(frame(3,[4],1000099));
assert.equal(afterShift.frame!.captureMs,1300);
assert.equal(afterShift.frame!.sourceCaptureMs,1000099);
assert.equal(afterShift.events.filter(e=>e.kind==='clock-discontinuity').length,0,'steady shifted clock emits once, not per-frame');
// A subsequent jump back (or another >100 ms step) still fires clock-discontinuity once.
const jumpBack=delayed.append(frame(4,[5],1400));
assert.equal(jumpBack.frame!.captureMs,1400);
assert.equal(jumpBack.events.filter(e=>e.kind==='clock-discontinuity').length,1,'jump back emits clock-discontinuity once');
// Steady monotonic drift (e.g. PulseAudio null-sink +0.22%) emits at most once per 100 ms step instead of every frame.
const drifter=new AudioRing(100,10);drifter.append(frame(0,[1],1000));
let driftDisc=0;
for(let i=1;i<=12;i++){
  const res=drifter.append(frame(i,[1],1000+i*100+i*20)); // +20 ms cumulative drift per frame (+240 ms total)
  if(res.events.some(e=>e.kind==='clock-discontinuity'))driftDisc++;
}
assert.equal(driftDisc,2,'monotonic +240 ms drift emits once per >100 ms step (2 total, not 7)');
// A stale full duplicate with a wild captureMs must NOT corrupt the live clock reference.
const dupRing=new AudioRing(10,10);dupRing.append(frame(0,[1,2],1000));dupRing.append(frame(2,[3,4],1200));
const staleDup=dupRing.append(frame(0,[1,2],999999));
assert.equal(staleDup.frame,null);
assert(staleDup.events.some(e=>e.kind==='duplicate'));
const afterDup=dupRing.append(frame(4,[5,6],1400));
assert.equal(afterDup.events.filter(e=>e.kind==='clock-discontinuity').length,0,'stale duplicate cannot poison live clock reference');
const pool=new AudioTimelinePool(2,5,10);pool.append(frame(0,[1]));pool.append({...frame(0,[9]),source:'system'});
assert.equal(pool.append({...frame(0,[7]),session:'other'}).events[0].kind,'source-limit');
assert.deepEqual([...pool.read('session','mic',0,1).samples!],[1]);
assert.deepEqual([...pool.read('session','system',0,1).samples!],[9]);
assert.equal(pool.stats.bytes,42);pool.release('session');assert.equal(pool.stats.sources,0);
assert.equal(pool.append({...frame(0,[7]),session:'other'}).frame!.samples[0],7);
// P0 #2 regression: idle source eviction frees slots for new channels after idleEvictMs while active sources stay protected.
const churnPool=new AudioTimelinePool(2,5,10,1000);
churnPool.append(frame(0,[1],1000));
churnPool.append({...frame(0,[2],1200),source:'ch-1'});
// Active concurrent 3rd source within idleEvictMs still emits source-limit.
assert.equal(churnPool.append({...frame(0,[3],1500),source:'ch-2'}).events[0].kind,'source-limit');
// After 'mic' has been idle >= 1000 ms (2100 - 1000 >= 1000), 'ch-2' evicts 'mic' and is accepted!
const evictedIn=churnPool.append({...frame(0,[3],2100),source:'ch-2'});
assert.equal(evictedIn.frame!.samples[0],3);
assert.equal(churnPool.stats.sources,2);
assert.equal(churnPool.read('session','mic',0,1).samples,null,'oldest idle source was evicted');
assert.deepEqual([...churnPool.read('session','ch-1',0,1).samples!],[2],'newer source survived');
assert.deepEqual([...churnPool.read('session','ch-2',0,1).samples!],[3],'new source stored');
// Explicit releaseSource frees one channel without disturbing sibling channels.
churnPool.releaseSource('session','ch-1');
assert.equal(churnPool.stats.sources,1);
assert.deepEqual([...churnPool.read('session','ch-2',0,1).samples!],[3]);
// Gói A Review P1-4: invalid idleEvictMs rejected; malformed new-source frame must NOT evict a healthy idle ring.
assert.throws(()=>new AudioTimelinePool(2,5,10,-1));
assert.throws(()=>new AudioTimelinePool(2,5,10,Number.NaN));
const safePool=new AudioTimelinePool(1,5,10,500);
safePool.append(frame(0,[4],1000));
assert.throws(()=>safePool.append({...frame(0,[],2000),source:'bad-empty'}));
assert.equal(safePool.stats.sources,1,'malformed frame must not evict existing idle ring');
assert.deepEqual([...safePool.read('session','mic',0,1).samples!],[4],'healthy idle ring preserved after malformed append');
// Independent readers can replay the same onset/overlap without moving each other's position.
const context=new AudioRing(10,10);context.append(frame(0,[0,1,2,3,4,5,6,7,8,9]));
assert.deepEqual([...context.read(0,6).samples!],[0,1,2,3,4,5]);
assert.deepEqual([...context.read(4,10).samples!],[4,5,6,7,8,9]);
console.log('audio ring: bounds, wrap, gap, duplicate, source isolation, clocks, independent overlap reads OK');
