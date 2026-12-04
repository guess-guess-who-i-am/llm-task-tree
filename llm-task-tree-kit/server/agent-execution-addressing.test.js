import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createAgentDirectory,retainedAgentId,AGENT_DIRECTORY_TOOLS} from './agent-directory.js';
import {createPeerMailbox} from './peer-mailbox.js';

async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'execution-address-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const original={id:'first',status:'running',createdAt:'2026-11-13T01:00:00Z',updatedAt:'1',jobs:[{taskId:'owner',nodeId:'ROOT',title:'唯一生产操作者',status:'running',contextThreadId:'owner-thread',output:'original report'}]};
  const continuation={id:'second',status:'running',createdAt:'2026-11-13T02:00:00Z',updatedAt:'2',parentExecution:{runId:'first',taskId:'owner'},jobs:[{taskId:'helper',nodeId:'ROOT',title:'只做隔离准备',status:'running',contextThreadId:'helper-thread',output:'helper report'}]};
  const runs=new Map([['first',original],['second',continuation]]),sent=[];
  const directory=createAgentDirectory({projectRoot:root,loadRun:async id=>runs.get(id),persistRun:async run=>runs.set(run.id,run),sendMessage:async(runId,body)=>{sent.push({runId,...body});return {run:{id:runId},message:{id:'receipt'}};}});
  directory.record(original);directory.record(continuation);
  return {directory,original,continuation,sent,id:retainedAgentId('first','owner')};
}

test('model wait contract contains no timed polling knob',()=>{
  assert.equal(Object.hasOwn(AGENT_DIRECTORY_TOOLS.find(t=>t.function.name==='agent_wait').function.parameters.properties,'waitMs'),false);
});

test('lineage directory exposes every concurrent execution rather than hiding the old active owner',async t=>{
  const f=await fixture(t),agents=await f.directory.list();
  assert.equal(agents.length,1);assert.equal(agents[0].turnCount,2);
  assert.deepEqual(agents[0].activeExecutions.map(({runId,taskId})=>({runId,taskId})),[{runId:'first',taskId:'owner'},{runId:'second',taskId:'helper'}]);
  const context=await f.directory.context({nodeId:'ROOT',runId:'second',taskId:'helper'});
  const text=context.map(m=>m.content).join('\n');assert.match(text,/first/);assert.match(text,/second/);assert.match(text,/helper/);
});

test('exact addressing reads and guides the owner, not the latest continuation',async t=>{
  const f=await fixture(t),execution={runId:'first',taskId:'owner'},caller={runId:'second',taskId:'helper',threadId:'helper-thread'};
  const read=await f.directory.tool('agent_read',{agentId:f.id,execution,detail:'latest'},caller);
  assert.equal(read.report,'original report');assert.equal(read.taskId,'owner');
  await f.directory.tool('agent_message',{agentId:f.id,execution,content:'只核对正式应用结果',clientMessageId:'owner-guidance',intent:'execute'},caller);
  assert.equal(f.sent.length,1);assert.equal(f.sent[0].runId,'first');assert.equal(f.sent[0].taskId,'owner');
  await assert.rejects(f.directory.tool('agent_read',{agentId:f.id,execution:{runId:'other',taskId:'owner'}}),{code:'AGENT_EXECUTION_NOT_FOUND'});
});

test('ambiguous lineage sends and waits cannot silently select a concurrent execution',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.directory.tool('agent_message',{agentId:f.id,content:'发给负责人',clientMessageId:'ambiguous',intent:'execute'}),{code:'AGENT_EXECUTION_AMBIGUOUS'});
  await assert.rejects(f.directory.tool('agent_wait',{targets:[{agentId:f.id}],waitMs:0}),{code:'AGENT_EXECUTION_AMBIGUOUS'});
  assert.equal(f.sent.length,0);
});

test('self messaging and waiting are rejected before dispatch and waiting capacity are acquired',async t=>{
  const f=await fixture(t),execution={runId:'second',taskId:'helper'},scope={...execution,threadId:'helper-thread'};
  await assert.rejects(f.directory.tool('agent_message',{agentId:f.id,execution,content:'自己等待自己',clientMessageId:'self',intent:'execute'},scope),{code:'AGENT_SELF_TARGET'});
  await assert.rejects(f.directory.tool('agent_wait',{targets:[{agentId:f.id,execution}],waitMs:1000},scope),{code:'AGENT_SELF_TARGET'});
  assert.equal(f.sent.length,0);
});

test('waiting is pinned to the requested execution and wakes when that old owner completes',async t=>{
  const f=await fixture(t),pending=f.directory.tool('agent_wait',{targets:[{agentId:f.id,execution:{runId:'first',taskId:'owner'}}],waitMs:1000},{runId:'second',taskId:'helper'});
  await new Promise(resolve=>setImmediate(resolve));f.original.jobs[0].status='completed';f.directory.record(f.original);
  const result=await pending;assert.equal(result.timedOut,false);assert.equal(result.agents[0].runId,'first');assert.equal(result.agents[0].status,'completed');
});

test('failed run with a queued job is settled, not an indefinitely runnable producer',async t=>{
  const f=await fixture(t);f.original.status='failed';f.original.jobs[0].status='queued';f.directory.record(f.original);
  const result=await f.directory.tool('agent_wait',{targets:[{agentId:f.id,execution:{runId:'first',taskId:'owner'}}],waitMs:1000});
  assert.equal(result.timedOut,false);assert.equal(result.agents[0].runStatus,'failed');
  assert.equal((await f.directory.list())[0].activeExecutions.length,1);
});

test('default event wait survives no-change saves and aborts promptly, without a timeout model round',async t=>{
  const f=await fixture(t),controller=new AbortController();let settled=false;
  const pending=f.directory.tool('agent_wait',{targets:[{agentId:f.id,execution:{runId:'first',taskId:'owner'}}]}, {signal:controller.signal}).finally(()=>{settled=true;});
  await new Promise(resolve=>setImmediate(resolve));
  for(let i=0;i<12;i++){f.original.updatedAt=String(i);f.directory.record(f.original);}
  await new Promise(resolve=>setTimeout(resolve,30));assert.equal(settled,false);
  controller.abort(new Error('new user instruction'));await assert.rejects(pending,/new user instruction/);
});

test('new guidance for the waiting caller wakes an event wait without pretending target completion',async t=>{
  const f=await fixture(t),controller=new AbortController();
  t.after(()=>controller.abort());
  const pending=f.directory.tool('agent_wait',{targets:[{agentId:f.id,execution:{runId:'first',taskId:'owner'}}]}, {runId:'second',taskId:'helper',signal:controller.signal});
  await new Promise(resolve=>setImmediate(resolve));
  f.continuation.userMessages=[{id:'new-guidance',taskId:'helper',status:'queued',content:'先推进独立验证，不要继续等待'}];f.directory.record(f.continuation);
  const watchdog=setTimeout(()=>controller.abort(new Error('guidance was not delivered')),300);t.after(()=>clearTimeout(watchdog));
  const result=await pending;clearTimeout(watchdog);assert.equal(result.reason,'caller-guidance');assert.deepEqual(result.changed,[]);assert.equal(result.timedOut,false);
});

test('mutual waits return the cycle to an executor instead of deadlocking two slots',async t=>{
  const f=await fixture(t),controller=new AbortController();t.after(()=>controller.abort());
  const first=f.directory.tool('agent_wait',{targets:[{agentId:f.id,execution:{runId:'first',taskId:'owner'}}]}, {runId:'second',taskId:'helper',signal:controller.signal});
  await new Promise(resolve=>setImmediate(resolve));
  await assert.rejects(f.directory.tool('agent_wait',{targets:[{agentId:f.id,execution:{runId:'second',taskId:'helper'}}],waitMs:10}, {runId:'first',taskId:'owner'}),{code:'AGENT_WAIT_CYCLE'});
  controller.abort(new Error('test cleanup'));await assert.rejects(first,/test cleanup/);
});

test('real mailbox coordination, questions and answers wake the waiting executor through captured saves',async t=>{
  for(const kind of ['coordination','question','answer']){
    const f=await fixture(t),controller=new AbortController();t.after(()=>controller.abort());
    f.continuation.jobs.push({taskId:'peer',status:'running',instruction:'推进独立分支'});
    const mailbox=createPeerMailbox(f.continuation,{persist:async run=>f.directory.record(f.directory.capture(run))});
    let requestId;
    if(kind==='answer')requestId=(await mailbox.exchange('helper',{resume:'继续当前任务',questions:[{toTaskId:'peer',question:'接口是否已确定'}]})).receipts[0].requestId;
    const waiting=f.directory.tool('agent_wait',{targets:[{agentId:f.id,execution:{runId:'first',taskId:'owner'}}]}, {runId:'second',taskId:'helper',signal:controller.signal});
    await new Promise(resolve=>setImmediate(resolve));
    if(kind==='coordination')await mailbox.sendCoordination([{taskId:'helper',key:'ready-work',content:'先推进已有独立工作'}]);
    if(kind==='question')await mailbox.exchange('peer',{resume:'继续独立分支',questions:[{toTaskId:'helper',question:'确认接口字段'}]});
    if(kind==='answer')await mailbox.exchange('peer',{resume:'继续独立分支',answers:[{requestId,answer:'接口字段已确定'}]});
    const watchdog=setTimeout(()=>controller.abort(new Error(`${kind} failed to wake`)),300);
    try{
      const result=await waiting;
      assert.equal(result.reason,'caller-guidance');assert.deepEqual(result.changed,[]);
      assert.equal((await mailbox.drain('helper')).length,1,'wake never consumes the actual message');
    }finally{clearTimeout(watchdog);}
  }
});
