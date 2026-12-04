import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {spawn} from 'node:child_process';
import {acquireAgentSlot,serveAgentCapacity,runWithAgentSlot,withSuspendedAgentSlot,MAX_ACTIVE_AGENTS} from './agent-capacity.js';

async function fixture(t,limit=20){
  const dir=await mkdtemp(path.join(os.tmpdir(),'agent-slots-'));
  const socketPath=path.join(dir,'budget.sock');
  const broker=await serveAgentCapacity(socketPath,{limit,idleGraceMs:0});
  t.after(async()=>{await broker.close();await rm(dir,{recursive:true,force:true});});
  return {broker,socketPath};
}
test('100 sessions share one hard host budget and release capacity on success or failure',async t=>{
  const {broker,socketPath}=await fixture(t);let active=0,peak=0,completed=0,queued=0;
  await Promise.all(Array.from({length:100},async(_,i)=>{
    const lease=await acquireAgentSlot({socketPath,onQueued:()=>queued++});active++;peak=Math.max(peak,active);
    try{await delay(5);if(i%7===0)throw Error('fixture failure');}catch{}finally{active--;completed++;await lease.release();}
  }));
  assert.equal(completed,100);assert.equal(peak,MAX_ACTIVE_AGENTS);assert.ok(queued>0);assert.equal(broker.stats().active,0);
});
test('a cancelled waiter never takes a later slot and does not block the next waiter',async t=>{
  const {broker,socketPath}=await fixture(t,1),first=await acquireAgentSlot({socketPath});
  const controller=new AbortController();let queued;
  const waiting=new Promise(resolve=>{queued=resolve;});
  const cancelled=acquireAgentSlot({socketPath,signal:controller.signal,onQueued:queued});
  await waiting;controller.abort();await assert.rejects(cancelled,/abort/i);
  await first.release();const next=await acquireAgentSlot({socketPath});await next.release();
  assert.equal(broker.stats().active,0);
});
test('a parent returns its slot while recursively awaiting children and reacquires before resuming',async t=>{
  const {broker,socketPath}=await fixture(t,1),state={options:{socketPath},lease:await acquireAgentSlot({socketPath})};
  await runWithAgentSlot(state,()=>withSuspendedAgentSlot(async()=>{
    const child=await acquireAgentSlot({socketPath});
    await child.release();
  }));
  assert.equal(broker.stats().active,1);assert.ok(state.lease);await state.lease.release();
});
test('unexpected broker loss fails closed rather than silently admitting extra agents',async t=>{
  const {broker,socketPath}=await fixture(t);let lost;
  const notice=new Promise(resolve=>{lost=resolve;});
  await acquireAgentSlot({socketPath,onLost:lost});await broker.close();
  assert.equal((await notice).code,'AGENT_CAPACITY_LOST');
});
test('global agent configuration sets a lower effective limit without crossing the host cap',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'agent-profile-')),home=path.join(dir,'.codex');
  await (await import('node:fs/promises')).mkdir(home);
  await (await import('node:fs/promises')).writeFile(path.join(home,'config.toml'),'[agents]\nenabled = true\nmax_concurrent_threads_per_session = 2\n');
  const original=process.env.CODEX_HOME;process.env.CODEX_HOME=home;
  let broker;
  t.after(async()=>{await broker?.close();await rm(dir,{recursive:true,force:true});});
  try{const socketPath=path.join(dir,'profile.sock');broker=await serveAgentCapacity(socketPath,{idleGraceMs:0});
    assert.equal(broker.stats().limit,2);
    const first=await acquireAgentSlot({socketPath});const second=await acquireAgentSlot({socketPath});
    assert.equal(broker.stats().active,2);await Promise.all([first.release(),second.release()]);
  }finally{if(original===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=original;}
});

test('six real processes share the same twenty slots; child process exit releases leases',async t=>{
  const {broker,socketPath}=await fixture(t);
  const moduleUrl=new URL('./agent-capacity.js',import.meta.url).href;
  const processes=Array.from({length:6},()=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['--input-type=module','-e',
      `import {acquireAgentSlot} from ${JSON.stringify(moduleUrl)}; await Promise.all(Array.from({length:12},async()=>{const lease=await acquireAgentSlot({socketPath:${JSON.stringify(socketPath)}});await new Promise(r=>setTimeout(r,25));await lease.release();}));`],{stdio:['ignore','ignore','pipe']});
    let diagnostic='';child.stderr.on('data',chunk=>diagnostic+=chunk);
    child.on('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error(diagnostic)));
    t.after(()=>{if(child.exitCode===null)child.kill();});
  }));
  await Promise.all(processes);
  assert.equal(broker.stats().peak,20);assert.equal(broker.stats().active,0);assert.equal(broker.stats().waiting,0);
});
