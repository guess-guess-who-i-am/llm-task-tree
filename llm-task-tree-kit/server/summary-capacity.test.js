import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createDeepSeekContext} from './deepseek-context.js';
import {serveAgentCapacity,acquireAgentSlot,runWithAgentSlot,withSuspendedAgentSlot} from './agent-capacity.js';

for(const limit of [1,3])test(`ten summary lanes obey a ${limit}-slot host and return the parent lease`,{timeout:10000},async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'summary-capacity-'));
  const socketPath=path.join(dir,'slots.sock');
  const broker=await serveAgentCapacity(socketPath,{limit,idleGraceMs:0});
  const parent={options:{socketPath,limit},lease:await acquireAgentSlot({socketPath,limit})};
  t.after(async()=>{await parent.lease?.release();await broker.close();await rm(dir,{recursive:true,force:true});});
  // A separate worker retains one slot throughout the batch on the larger host.
  const other=limit>1?await acquireAgentSlot({socketPath,limit}):null;
  t.after(async()=>{await other?.release();});
  let active=0,peak=0,maps=0;
  const context=createDeepSeekContext({windowTokens:64000,summaryConcurrency:10,
    runSummaryBatch:withSuspendedAgentSlot,summarize:async(batch,prior,options)=>{
      const lease=await acquireAgentSlot({socketPath,limit});
      try{
        peak=Math.max(peak,++active);if(options.purpose==='history-map')maps++;
        await delay(8);return '保留事实和候选；只验收。';
      }finally{active--;await lease.release();}
    }});
  await runWithAgentSlot(parent,()=>context.prepare([{role:'assistant',content:'x'.repeat(1300000)},{role:'user',content:'继续'}],{force:true}));
  assert.ok(maps>10);assert.equal(peak,limit-(other?1:0));assert.ok(parent.lease);
  assert.equal(broker.stats().active,other?2:1);assert.equal(broker.stats().waiting,0);
  assert.ok(context.cache.summary.includes('保留事实'));
});
