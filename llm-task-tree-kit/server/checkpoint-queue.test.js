import test from 'node:test';
import assert from 'node:assert/strict';
import {createCheckpointQueue} from './checkpoint-queue.js';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('writes only current generations, preserves owner fairness, and drain waits for updates arriving during IO',async()=>{
 const gates=[deferred(),deferred(),deferred()],started=[],saved=[];
 const queue=createCheckpointQueue(async value=>{
  const snapshot=structuredClone(value),i=started.length;started.push(snapshot);await gates[i].promise;saved.push(snapshot);
 });
 const a={id:'a',generation:0},b={id:'b',generation:0};
 let firstDone=false,lastDone=false,drained=false;
 const first=queue.enqueue(a).then(()=>firstDone=true);await tick();
 a.generation=1;const second=queue.enqueue(a);
 const other=queue.enqueue(b);a.generation=2;const last=queue.enqueue(a).then(()=>lastDone=true);
 const drain=queue.drain().then(()=>drained=true);
 assert.deepEqual(started,[{id:'a',generation:0}]);assert.equal(firstDone,false);
 gates[0].resolve();await tick();
 assert.equal(firstDone,true);assert.equal(lastDone,false);assert.equal(drained,false);
 assert.deepEqual(started.map(v=>v.id),['a','b']);
 gates[1].resolve();await tick();
 assert.deepEqual(started,[{id:'a',generation:0},{id:'b',generation:0},{id:'a',generation:2}]);
 assert.equal(lastDone,false);gates[2].resolve();
 await Promise.all([first,second,last,other,drain]);
 assert.equal(drained,true);assert.deepEqual(saved,started);
});

test('a failed write rejects its covered requests while later generations and other owners remain saveable',async()=>{
 const gate=deferred(),saved=[];let calls=0;
 const queue=createCheckpointQueue(async value=>{const snapshot=structuredClone(value);if(calls++===0){await gate.promise;throw Error('disk failed');}saved.push(snapshot);});
 const state={id:'a',generation:0},first=queue.enqueue(state);
 const failed=assert.rejects(first,/disk failed/);await tick();
 state.generation=1;const latest=queue.enqueue(state),other=queue.enqueue({id:'b',generation:0});
 gate.resolve();await Promise.all([failed,latest,other,queue.drain()]);
 assert.deepEqual(saved,[{id:'b',generation:0},{id:'a',generation:1}]);
});

test('failed idle state can be retried without poisoning the queue, including undefined rejection',async()=>{
 let failing=true;const saved=[];
 const queue=createCheckpointQueue(async value=>{if(failing)throw undefined;saved.push(structuredClone(value));});
 const state={id:'a',generation:0};
 await queue.enqueue(state).then(()=>assert.fail('must reject'),error=>assert.equal(error,undefined));
 await queue.drain();failing=false;state.generation=1;
 await queue.enqueue(state);await queue.drain();assert.deepEqual(saved,[state]);
});


test('checkpoint timing distinguishes owner queue wait from IO and observers cannot fail a save',async()=>{
 const gate=deferred(),samples=[];
 const queue=createCheckpointQueue(async value=>{if(value.id==='first')await gate.promise;},{onTiming:(value,timing)=>{
  samples.push({id:value.id,...timing});if(value.id==='second')throw Error('observer failed');
 }});
 const first=queue.enqueue({id:'first'});await tick();
 const second=queue.enqueue({id:'second'});await tick();gate.resolve();
 await Promise.all([first,second,queue.drain()]);
 assert.deepEqual(samples.map(s=>s.id),['first','second']);
 assert.ok(samples[1].waitMs>0);assert.ok(samples.every(s=>s.writeMs>=0&&s.requests===1&&s.status==='completed'));
});
