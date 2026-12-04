import test from 'node:test';
import assert from 'node:assert/strict';
import {storedRunEvent,runStorageSnapshot} from './run-storage.js';

test('merge and summary requests retain paired transport receipts without payloads',()=>{
  const notification=(method,params)=>({type:'merge_conflict_progress',taskId:'A',
    notification:{method,params:{requestId:'request-a',stage:'context-summary',secret:'PRIVATE',...params}}});
  for(const method of ['model/request-sent','model/request-finished']){
    assert.deepEqual(storedRunEvent(notification(method)).notification,
      {method,params:{stage:'context-summary',requestId:'request-a'}});
  }
  assert.deepEqual(storedRunEvent(notification('context/summary-completed',{purpose:'history-reduce',totalMs:80000,inputBytes:123})).notification.params,
    {stage:'context-summary',requestId:'request-a',purpose:'history-reduce',totalMs:80000,inputBytes:123});
});

test('token and tool payloads never enter durable parallel progress, recovery and timings stay intact',()=>{
  const token={type:'final_review_progress',notification:{method:'item/updated',params:{item:{delta:'token'.repeat(1000)}}}};
  const tool={type:'review_repair_progress',notification:{method:'tool/completed',params:{result:{stdout:'raw tool body'}}}};
  assert.equal(storedRunEvent(token),null);assert.equal(storedRunEvent(tool),null);
  const timing={type:'worker_turn_timing',taskId:'A',timing:{rounds:[{totalMs:4}]}};
  const run={status:'failed',jobs:[{taskId:'A',workerPath:'/saved',output:'final answer'}],workspace:{integrationPath:'/candidate'},events:[token,tool,timing,{type:'worker_stopped',output:'duplicate report'}]};
  const compact=runStorageSnapshot(run);
  assert.deepEqual(compact.events,[timing,{type:'worker_stopped'}]);
  assert.deepEqual(compact.jobs,run.jobs);assert.deepEqual(compact.workspace,run.workspace);
  assert.equal(run.events[0],token,'live state is not mutated');
});

test('acceptance retains final answer, tree changes and timings instead of the regenerable full diff',()=>{
  const result={patchPreview:'diff body'.repeat(100000),appliedFiles:['module.js'],treeChanges:[{nodeId:'N1'}],summary:'已完成'};
  const run={status:'accepted',result,events:[{type:'final_review_progress',notification:{method:'model/round-completed',params:{round:2,totalMs:400,prompt:'do not persist'}}}]};
  const compact=runStorageSnapshot(run);
  assert.equal(compact.result.patchPreview,undefined);assert.deepEqual(compact.result.treeChanges,result.treeChanges);
  assert.equal(compact.events[0].notification.params.totalMs,400);
  assert.doesNotMatch(JSON.stringify(compact),/prompt|diff body/);
  assert.equal(run.result.patchPreview,result.patchPreview);
});

test('durable capacity transitions preserve queue timing without private metadata',()=>{
 const saved=storedRunEvent({type:'merge_conflict_progress',taskId:'A',notification:{method:'execution/capacity-acquired',params:{waitMs:90,limit:20,active:20,waiting:2,secret:'PRIVATE'}}});
 assert.equal(saved.notification.params.waitMs,90);assert.equal(saved.notification.params.limit,20);assert.doesNotMatch(JSON.stringify(saved),/PRIVATE/);
});

test('flattened worker progress stays live while checkpoint keeps transport, compaction and business evidence',()=>{
 const worker=(method,extra={})=>({type:'worker_execution',taskId:'A',at:'2026-11-18T04:52:00Z',method,...extra});
 const transient=[worker('model/stream-progress',{reasoningChars:192}),worker('hook/started',{event:'PreToolUse'}),worker('hook/completed',{event:'PostToolUse'})];
 const retained=[worker('model/request-sent',{requestId:'r'}),worker('model/request-finished',{requestId:'r'}),
   worker('context/compaction-completed',{durationMs:35}),worker('execution/delivery',{status:'missing'}),
   {type:'completed',taskId:'A',files:['product.js']}];
 const run={jobs:[{taskId:'A',streamActivity:{reasoningChars:192},hookActivity:{status:'completed'}}],events:[...transient,...retained]};
 for(const progress of transient)assert.equal(storedRunEvent(progress),null);
 const stored=runStorageSnapshot(run);
 assert.deepEqual(stored.events,retained);
 assert.deepEqual(stored.jobs,run.jobs);
 assert.equal(run.events.length,8);
});

test('large timing diagnostics retain recovery, latency and token evidence without raw payloads',()=>{
 const raw='raw diagnostic '.repeat(1024);
 const timing={totalMs:400,rounds:[{round:1,finishReason:'stop',totalMs:300,requestBytes:800,
   tokenUsage:{prompt_tokens:220,completion_tokens:35,providerRaw:raw},
   attempts:[{requestId:'r1',durationMs:70,errorCode:'503',endpoint:raw}],
   components:{messages:raw}}],tools:[{name:'read',durationMs:30,raw}],readWaves:[{raw}],hooks:[{raw}],functions:[{raw}]};
 const run={events:[{type:'worker_turn_timing',timing},{type:'worker_integration_timing',role:'resolve',timing},
   {type:'git_command_timing',command:'diff',durationMs:123,args:['diff',raw],failed:false}]};
 const result=runStorageSnapshot(run);
 for(const event of result.events.slice(0,2)){
   const round=event.timing.rounds[0];
   assert.equal(round.finishReason,'stop');assert.equal(round.requestBytes,800);
   assert.equal(round.tokenUsage.prompt_tokens,220);
   assert.equal(round.attempts[0].errorCode,'503');
   assert.equal(event.timing.totalMs,400);
 }
 assert.deepEqual(result.events[2],{type:'git_command_timing',command:'diff',durationMs:123,failed:false,argumentCount:2});
 assert.doesNotMatch(JSON.stringify(result),/raw diagnostic/);
 assert.deepEqual(runStorageSnapshot(result),result);
});
