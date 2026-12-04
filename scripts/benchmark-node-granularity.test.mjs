import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import {readFile} from 'node:fs/promises';
import {loadDeepSeekConfig} from '../server/deepseek-run.js';
import path from 'node:path';
import {verifyFixture, createExperimentQueue, freezeBenchmarkConnection, validateBenchmarkModel, shouldBlockBenchmark, benchmarkWorkerCounts, benchmarkPartition} from './benchmark-node-granularity.mjs';

test('partition experiment preserves the old control and requires complete unique ownership',()=>{
  assert.deepEqual(benchmarkPartition(8,2),[[0,2,4,6],[1,3,5,7]]);
  const groups=[[0,1,3],[2,4,5,6,7]];
  assert.deepEqual(benchmarkPartition(8,2,groups),groups);
  for(const invalid of [[[0,1],[1,2,3,4,5,6,7]],[[0,1],[2,3]],[[0,1,2,3,4,5,6,7],[]],[[0,1,2,3],[4,5,6,8]]])assert.throws(()=>benchmarkPartition(8,2,invalid));
  assert.throws(()=>benchmarkPartition(8,9));
});

test('business headcount excludes mandatory source summary without hiding its Agent cost',()=>{
  assert.deepEqual(benchmarkWorkerCounts({parallel:{jobs:[{taskId:'a'},{taskId:'b'},{taskId:'receipt',deliveryRole:'source-tree-summary'}]}}),
    {businessWorkers:2,sourceSummaryWorkers:1,totalScheduledWorkers:3});
  assert.deepEqual(benchmarkWorkerCounts({}),{businessWorkers:1,sourceSummaryWorkers:0,totalScheduledWorkers:1});
});

test('resume preserves completed and interrupted observations, scheduling only never-started cases',()=>{
  const cases=[{id:'small-w1-r0',finishedAt:'done',eligible:true},
    {id:'small-w2-r0',lastStatus:'running'},
    {id:'small-w4-r0',interruption:{reason:'shutdown'}}];
  const before=JSON.stringify(cases);
  const queue=createExperimentQueue({families:['small'],widths:[1,2,4,8],repeats:2,excludedCases:['small-w8-r1']},cases);
  assert.deepEqual(queue.map(c=>c.id),['small-w8-r0','small-w4-r1','small-w2-r1','small-w1-r1']);
  assert.equal(JSON.stringify(cases),before);
});

test('explicit setup recovery retries only failures before a model run exists',()=>{
  const cases=[{id:'small-w1-r0',finishedAt:'done',error:'git add failed'},
    {id:'small-w2-r0',finishedAt:'done',error:'model failed',runId:'real-run'}];
  assert.deepEqual(createExperimentQueue({families:['small'],widths:[1,2],repeats:1,retrySetup:true},cases).map(c=>c.id),['small-w1-r0']);
});

test('granularity quality gate accepts full correct outputs and rejects one defective module',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'granularity-gate-'));await mkdir(path.join(root,'lib'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const sources=[
    's=>s.trim()', 's=>s.toLowerCase()', 's=>s.toUpperCase()', "s=>s.trim().replace(/\\s+/g,' ')",
    "s=>s.trim().toLowerCase().replace(/\\s+/g,'-')", "s=>s.replace(/-([a-z])/g,(_,c)=>c.toUpperCase())",
    "([s,n])=>[...s].slice(0,Math.max(0,n)).join('')", "s=>s.split(/\\r?\\n/).filter(l=>l.trim()).length"
  ];
  for(const[i,s]of sources.entries())await writeFile(path.join(root,'lib',`part${i}.mjs`),'export default '+s+';\n');
  assert.equal((await verifyFixture(root,'small')).ok,true);
  await writeFile(path.join(root,'lib','part5.mjs'),"export default s=>s.split('-').map((p,i)=>i?p[0].toUpperCase()+p.slice(1).toLowerCase():p.toLowerCase()).join('');\n");
  assert.equal((await verifyFixture(root,'small')).ok,true,'lowercase hyphen words are the declared domain; unspecified mixed-case prose cannot cause a failure');
  await writeFile(path.join(root,'lib','part0.mjs'),'export default (s,unused)=>s.trim();\n');
  assert.equal((await verifyFixture(root,'small')).ok,true,'one-input observable behavior must not be replaced by reflection arity');
  await writeFile(path.join(root,'lib','part6.mjs'),"export default ([s,n])=>s.slice(0,n);\n");
  const bad=await verifyFixture(root,'small');assert.equal(bad.ok,false);assert.equal(bad.passed,7);assert.equal(bad.results[6].ok,false);
});


test('benchmark freezes the requested model outside the project even when saved configuration differs',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'benchmark-config-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const connectionFile=path.join(root,'shared.json');
  await writeFile(connectionFile,JSON.stringify({execution:{baseUrl:'https://example.com/v1',apiKey:'test-only-secret',model:'old-model',reasoningEffort:'high'}}));
  const frozen=await freezeBenchmarkConnection(root,{model:'new-model',globalEnvFile:path.join(root,'.env'),connectionFile});
  const cfg=loadDeepSeekConfig(root,{environment:frozen.environment});
  assert.equal(cfg.model,'new-model');
  assert.equal(cfg.apiKey,'test-only-secret');
  assert.equal(cfg.baseUrl,'https://example.com/v1');
  assert.deepEqual(cfg.fallbackModels,[]);
  assert.equal(JSON.stringify(frozen.public).includes('test-only-secret'),false);
  assert.equal(frozen.public.model,'new-model');
  assert.equal(JSON.parse(await readFile(connectionFile,'utf8')).execution.model,'old-model');
});

test('benchmark rejects mixed models including reviewer and repair model changes',()=>{
  const timing=model=>({rounds:[{model,tokenUsage:{totalTokens:3}}]});
  const run={timing:timing('expected'),integrationTimings:[{role:'review',timing:timing('expected')}]};
  assert.equal(validateBenchmarkModel(run,null,'expected').matched,true);
  assert.equal(validateBenchmarkModel({...run,integrationTimings:[{role:'review',timing:timing('other')}]},null,'expected').matched,false);
  assert.equal(validateBenchmarkModel(run,{events:[{type:'worker_turn_timing',timing:timing('other')}]},'expected').matched,false);
  assert.equal(validateBenchmarkModel({},null,'expected').matched,false);
});

test('benchmark model checks do not treat usage-only projections as unidentified model turns',()=>{
  const run={timing:{rounds:[{requestId:'real-request',model:'gpt-6.1-sol'}]},modelUsageReceipts:{'real-request':{usage:{totalTokens:3}}}};
  assert.equal(validateBenchmarkModel(run,null,'gpt-6.1-sol').matched,true);
  assert.equal(validateBenchmarkModel({modelUsageReceipts:run.modelUsageReceipts},null,'gpt-6.1-sol').matched,false,'receipts alone do not prove a model identity');
  assert.equal(validateBenchmarkModel({timing:{rounds:[{}]}},null,'gpt-6.1-sol').matched,false,'a genuine unlabelled model turn remains unknown');
});

test('exhausted first model request blocks new experiments but a semantic failure does not',()=>{
  const failed={status:'failed',error:'MODEL_REQUEST_EXHAUSTED HTTP 503',timing:{rounds:[{errorCode:'MODEL_REQUEST_EXHAUSTED'},{errorCode:'MODEL_REQUEST_EXHAUSTED'}]}};
  assert.equal(shouldBlockBenchmark(failed),true);
  assert.equal(shouldBlockBenchmark({...failed,error:'MODEL_PROVIDER_BLOCKED quota'}),true);
  assert.equal(shouldBlockBenchmark({...failed,error:'同一模型账户已发生额度不足；暂停新增请求，已有成果和候选保留。'}),true);
  assert.equal(shouldBlockBenchmark({...failed,error:'同一模型账户已发生鉴权失效；暂停新增请求。'}),true);
  assert.equal(shouldBlockBenchmark({status:'failed',error:'test assertion failed',timing:{rounds:[{model:'expected'}]}}),false);
});
