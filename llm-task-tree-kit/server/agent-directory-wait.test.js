import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createAgentDirectory,AGENT_DIRECTORY_TOOLS} from './agent-directory.js';
import {startDeepSeekTurn} from './deepseek-run.js';
import {serveAgentCapacity,acquireAgentSlot,runWithAgentSlot} from './agent-capacity.js';
import {readRequestText} from './test-request-body.js';

async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'agent-wait-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  let loads=0;
  const run={id:'run',status:'running',createdAt:'2026-11-11',updatedAt:'1',jobs:
    ['a','b'].map(taskId=>({taskId,status:'running',output:'large report '.repeat(1000)}))};
  const directory=createAgentDirectory({projectRoot:root,loadRun:async()=>{loads++;return run;}});
  directory.record(run);
  const agents=await directory.list();
  const wait=(targets=agents.map(({agentId})=>({agentId})),extra={},scope={})=>directory.tool('agent_wait',{targets,waitMs:1000,...extra},scope);
  return {root,run,directory,agents,wait,loads:()=>loads};
}

test('native multi-agent wait ignores token updates and wakes on first delivery without loading reports',async t=>{
  const f=await fixture(t);let settled=false;
  const pending=f.wait().then(value=>{settled=true;return value;});
  await new Promise(resolve=>setImmediate(resolve));
  for(let i=0;i<45;i++){f.run.updatedAt=String(i+2);f.run.jobs[0].output+='token';f.directory.record(f.run);}
  await new Promise(resolve=>setImmediate(resolve));assert.equal(settled,false);
  f.run.jobs[1].status='completed';f.directory.record(f.run);
  const result=await pending;
  assert.equal(result.timedOut,false);assert.equal(result.changed.length,1);
  assert.equal(result.agents.find(a=>a.taskId==='b').status,'completed');
  assert.equal(f.loads(),0);assert.ok(!JSON.stringify(result).includes('large report'));
  assert.ok(result.agents.every(a=>a.cursor));
});

test('cursor acknowledges an old completion, timeout does not stop work, and cancellation releases wait',async t=>{
  const f=await fixture(t);f.run.jobs[0].status='completed';f.directory.record(f.run);
  const initial=await f.wait();assert.equal(initial.timedOut,false);
  const targets=initial.agents.map(({agentId,cursor})=>({agentId,afterCursor:cursor}));
  const same=await f.wait(targets,{waitMs:15});assert.equal(same.timedOut,true);assert.deepEqual(same.changed,[]);
  assert.equal(f.run.jobs[1].status,'running');
  const controller=new AbortController();
  const pending=f.wait(targets,{}, {signal:controller.signal});
  controller.abort(new Error('user stopped'));
  await assert.rejects(pending,/user stopped/);
  f.run.jobs[1].status='failed';f.directory.record(f.run);
  const changed=await f.wait(targets);assert.equal(changed.timedOut,false);
  assert.equal(changed.changed.length,1);
});

test('independent waiters and restart snapshots observe the same saved agent state',async t=>{
  const f=await fixture(t),a=f.wait(),b=f.wait();
  await new Promise(resolve=>setImmediate(resolve));
  f.run.jobs[0].status='paused';f.directory.record(f.run);
  assert.equal((await a).changed[0],(await b).changed[0]);
  const restarted=createAgentDirectory({projectRoot:f.root});
  restarted.record(f.run);
  const result=await restarted.tool('agent_wait',{targets:[{agentId:f.agents[0].agentId}],waitMs:0});
  assert.equal(result.agents[0].status,'paused');assert.equal(result.timedOut,false);
});

test('wait validates unknown targets, duration and aborted calls before installing a timer',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.wait([]),{code:'INVALID_AGENT_MESSAGE'});
  await assert.rejects(f.wait([{agentId:'absent'}]),{code:'AGENT_NOT_FOUND'});
  for(const waitMs of [-1,Infinity,60001,'20'])await assert.rejects(f.wait(undefined,{waitMs}),{code:'INVALID_AGENT_MESSAGE'});
  const controller=new AbortController();controller.abort(new Error('already stopped'));
  await assert.rejects(f.wait(undefined,{}, {signal:controller.signal}),/already stopped/);
  assert.ok(AGENT_DIRECTORY_TOOLS.some(t=>t.function.name==='agent_wait'));
});

test('native wait releases the parent slot so a queued child can finish even at capacity one',async t=>{
  const f=await fixture(t),socketPath=path.join(f.root,'capacity.sock');
  const broker=await serveAgentCapacity(socketPath,{limit:1,idleGraceMs:0});t.after(()=>broker.close());
  const state={options:{socketPath},lease:await acquireAgentSlot({socketPath})};
  const pending=runWithAgentSlot(state,()=>f.wait());
  const child=await acquireAgentSlot({socketPath});
  f.run.jobs[0].status='completed';f.directory.record(f.run);await child.release();
  assert.equal((await pending).timedOut,false);
  assert.ok(state.lease);assert.equal(broker.stats().active,1);await state.lease.release();
});

test('real model transport waits through 45 updates in one tool call then reads the delivery once',async t=>{
  const f=await fixture(t),bodies=[];let toolCalls=0;
  const provider=http.createServer(async(req,res)=>{
    const raw=await readRequestText(req);const body=JSON.parse(raw);bodies.push(body);
    const receipt=body.messages.find(m=>m.role==='tool'&&m.name==='agent_wait');
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{message:receipt?{content:'子Agent已完成，可以继续整合。'}:{tool_calls:[{
      id:'wait-one',type:'function',function:{name:'agent_wait',arguments:JSON.stringify({targets:[{agentId:f.agents[0].agentId}]})}}]},finish_reason:receipt?'stop':'tool_calls'}]}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const result=await startDeepSeekTurn({cwd:f.root,prompt:'等子Agent交付后继续',waitForCompletion:true,
    tools:AGENT_DIRECTORY_TOOLS,
    toolHandler:async(name,args,scope)=>{
      toolCalls++;
      const timer=setImmediate(()=>{
        for(let i=0;i<45;i++){f.run.updatedAt=String(i);f.directory.record(f.run);}
        f.run.jobs[0].status='completed';f.directory.record(f.run);
      });
      try{return await f.directory.tool(name,args,scope);}finally{clearImmediate(timer);}
    },
    environment:{CODEX_HOME:f.root,TASK_TREE_GLOBAL_ENV_FILE:path.join(f.root,'none.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(f.root,'none.json'),
      MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
    runtimeFactory:async()=>({systemPrompt:'执行已给定的工具。',skillCount:0,hookSources:[],tools:[],hooks:async()=>({blocked:false,context:''}),close:async()=>{}})});
  assert.equal(result.status,'completed',result.error?.message);assert.equal(toolCalls,1);assert.equal(bodies.length,2);
  const receipt=bodies[1].messages.find(m=>m.role==='tool'&&m.name==='agent_wait');
  assert.equal(JSON.parse(receipt.content).timedOut,false);assert.equal(f.loads(),0);
  assert.ok(!receipt.content.includes('large report'));
  const latest=await f.directory.tool('agent_read',{agentId:f.agents[0].agentId,detail:'latest'});
  assert.equal(latest.report,f.run.jobs[0].output);assert.equal(f.loads(),1);
});
