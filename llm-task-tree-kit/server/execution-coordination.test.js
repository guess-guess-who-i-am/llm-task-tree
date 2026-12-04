import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm,symlink,utimes,rename} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {hasParallelFrontier,normalizeDeliveryContract,createWorkerDeliveryGuard,recoveryDecision,stageCoordinationEvidence,startCoordinatedNodeTurn} from './execution-coordination.js';
import {NODE_EXECUTION_TOOL,WORKER_SPLIT_TOOL} from './adaptive-node-execution.js';
import {buildWorkerPrompt} from './codex-coordinator.js';

async function fixture(t) {
  const root=await mkdtemp(path.join(os.tmpdir(),'execution-coordination-'));
  t.after(()=>rm(root,{recursive:true,force:true}));return root;
}

test('delivery contract validates exact container types and remains optional for old runs',()=>{
  assert.deepEqual(normalizeDeliveryContract({}),{deliverables:[],acceptanceCriteria:[]});
  for(const contract of [{deliverables:{}},{deliverables:[{path:'a',mode:'invented'}]},{deliverables:[{path:'a',mode:'present',nodeIds:'A'}]},{acceptanceCriteria:[null]}])
    assert.throws(()=>normalizeDeliveryContract(contract));
  const properties=NODE_EXECUTION_TOOL.function.parameters.properties.jobs.items.properties;
  assert.deepEqual(properties.deliverables,WORKER_SPLIT_TOOL.function.parameters.properties.jobs.items.properties.deliverables);
});

test('execution reports cannot replace requested business-tree edits or prohibit them in the worker prompt',()=>{
  const prompt=buildWorkerPrompt({taskId:'A',nodeId:'BUSINESS',executionNodeId:'P_A',subtreeFile:'subtrees/P_A.md',instruction:'更新业务节点',writeSet:[],
    deliverables:[{path:'trees/business.md',mode:'update',nodeIds:['BUSINESS']}],singleFinalReview:true});
  assert.doesNotMatch(prompt,/来源树仅作背景|不要把不同分支的结果写到同一个来源节点/);
  assert.match(prompt,/宿主根据实际合入回执同步执行汇报节点/);
  assert.match(prompt,/业务树仍是实际交付，直接修改其所属文件和节点/);
  assert.match(prompt,/trees\/business\.md/);
});

test('recovery uses cause identity, respects Stop and final rejection, and stops repeating an unchanged failed remedy',()=>{
  const error=Object.assign(new Error('summary failed'),{cause:{code:'CONTEXT_SUMMARY_NO_PROGRESS'}});
  const recovery=recoveryDecision({},error);assert.equal(recovery.action,'fresh-context');
  assert.equal(recoveryDecision({recoveryHistory:[recovery]},error),null);
  assert.equal(recoveryDecision({},error,{aborted:true}),null);
  assert.equal(recoveryDecision({},Object.assign(new Error('验收失败'),{code:'COMPLETION_REVIEW_FAILED',cause:error})),null);
  assert.equal(recoveryDecision({},new DOMException('user stop','AbortError')),null);
  assert.equal(recoveryDecision({},Object.assign(new Error('bad permissions'),{code:'EACCES'})),null);
  assert.equal(recoveryDecision({workerCompleted:true},Object.assign(new Error('temporary git lock'),{code:'EBUSY'})).action,'integrate-only');
  assert.equal(recoveryDecision({workerCompleted:true},Object.assign(new Error('Git 成果对象交接失败'),{code:'GIT_OBJECT_TRANSFER_FAILED',stage:'git-object-transfer'})).action,'integrate-only');
});

test('missing delivery is not an attempt-limited failure; only a confirmed blocker ends supplementation',()=>{
  const job={deliveryReceipt:[{path:'tests/module.test.js',status:'missing',reason:'文件不存在'}]};
  const error=Object.assign(new Error('补齐测试'),{code:'DELIVERY_CONTRACT_UNSATISFIED'});
  const first=recoveryDecision(job,error);
  assert.equal(first.action,'complete-delivery');
  assert.equal(recoveryDecision({...job,recoveryHistory:[first,first,first]},error)?.action,'complete-delivery');
  assert.equal(recoveryDecision(job,Object.assign(new Error('已证实缺少必需输入'),{code:'DELIVERY_BLOCKED'})),null);
});

test('the evidence manifest is lossless and read on demand, never a copied conversation',async t=>{
  const root=await fixture(t);await mkdir(path.join(root,'.task-tree-runs'));
  const receipt={jobs:[{taskId:'A',instruction:'完整任务'.repeat(2000),evidence:'完整证据'.repeat(2000)}]};
  const prompt=await stageCoordinationEvidence(root,receipt);
  assert.ok(prompt.length<300);
  const overview=JSON.parse(await readFile(path.join(root,'.task-tree-runs/coordination-evidence.json'),'utf8'));
  assert.equal(overview.jobs[0].instruction,receipt.jobs[0].instruction);
  assert.equal(overview.jobs[0].evidence,undefined);
  assert.deepEqual(JSON.parse(await readFile(path.join(root,overview.executionArchive),'utf8')),receipt);
});

test('repair recheck refreshes the host evidence manifest while preserving the original execution archive',async t=>{
  const root=await fixture(t);
  const receipt={jobs:[{taskId:'A',changedFiles:['a.js'],verificationReceipt:[]}]};
  await stageCoordinationEvidence(root,receipt);
  const archive=await readFile(path.join(root,'.task-tree-runs/coordination-execution-archive.json'),'utf8');
  receipt.jobs[0].verificationReceipt=[{id:'fixed',ok:true,exitCode:0,stdoutPath:'/host/fixed.stdout'}];
  receipt.jobs[0].changedFiles=['a.js','test-a.js'];
  const prompt=await stageCoordinationEvidence(root,receipt,{previousReview:{issues:[{id:'A',problem:'a broken'}]}});
  const overview=JSON.parse(await readFile(path.join(root,'.task-tree-runs/coordination-evidence.json'),'utf8'));
  assert.deepEqual(overview.jobs[0].verificationReceipt,receipt.jobs[0].verificationReceipt);
  assert.deepEqual(overview.jobs[0].changedFiles,['a.js','test-a.js']);
  assert.equal(await readFile(path.join(root,'.task-tree-runs/coordination-execution-archive.json'),'utf8'),archive);
  assert.match(prompt,/复验/);
});

test('a direct node uses the same checkpoint recovery and publishes completion only after the recovered turn',async t=>{
  const root=await fixture(t),state={threadId:'old'};let calls=0,recoveries=0,completions=0;
  await startCoordinatedNodeTurn(async options=>{
    calls++;
    if(calls===1)return options.onCompleted({status:'failed',threadId:'old',output:'已写文件',error:{code:'CONTEXT_SUMMARY_NO_PROGRESS',message:'重复草稿'}});
    assert.equal(options.cwd,root);assert.equal(options.threadId,'');assert.equal(options.forceNewThread,true);
    assert.ok(!options.messages.some(message=>message.role==='assistant'));
    const saved=JSON.parse(await readFile(path.join(root,'.task-tree-runs/direct-test.coordination-checkpoint.json'),'utf8'));
    assert.equal(saved.output,'已写文件');assert.equal(saved.messages[1].content,'旧决定应能按需找回');
    return options.onCompleted({status:'completed',output:'继续完成'});
  },{cwd:root,prompt:'实际原任务',messages:[{role:'user',content:'有效用户要求'},{role:'assistant',content:'旧决定应能按需找回'}],
    onCompleted:result=>{completions++;assert.equal(result.status,'completed');}},
    {state,runId:'direct-test',onRecovery:()=>{recoveries++;}});
  assert.equal(calls,2);assert.equal(recoveries,1);assert.equal(completions,1);
});

test('repeated direct-context failure is not an infinite loop and an explicit Stop is never recovered',async t=>{
  const root=await fixture(t);
  for(const stopped of [false,true]){
    let calls=0,completions=0;
    await startCoordinatedNodeTurn(async options=>{calls++;return options.onCompleted({status:stopped?'stopped':'failed',error:{code:'CONTEXT_SUMMARY_NO_PROGRESS',message:'same'}});},
      {cwd:root,prompt:'原任务',onCompleted:()=>{completions++;}}, {state:{},runId:'same-test'});
    assert.equal(calls,stopped?1:2);assert.equal(completions,1);
  }
});

test('only timeouts in mandatory context summarization request a fresh-context recovery',()=>{
  const timeout=Object.assign(new Error('headers timeout'),{code:'MODEL_HEADERS_TIMEOUT'});
  assert.equal(recoveryDecision({},timeout),null);
  const summaryError=Object.assign(new Error('mandatory summary failed'),{stage:'context-summary',code:timeout.code,cause:timeout});
  assert.equal(recoveryDecision({},summaryError)?.action,'fresh-context');
});

test('explicit restart resume preserves the old thread and partial answer without retrying old context',async t=>{
  const root=await fixture(t),resumeState={threadId:'old-persisted-thread',output:'重启前未完成的答复'};
  let calls=0;
  await startCoordinatedNodeTurn(async options=>{
    calls++;
    assert.equal(options.forceNewThread,true);
    const saved=JSON.parse(await readFile(path.join(root,'.task-tree-runs/explicit-test.coordination-checkpoint.json'),'utf8'));
    assert.equal(saved.previousThreadId,resumeState.threadId);
    assert.equal(saved.output,resumeState.output);
    return options.onCompleted({status:'completed',output:'完成'});
  },{cwd:root,prompt:'原任务',onCompleted:()=>{}},{state:{},runId:'explicit-test',resumeFromCheckpoint:true,resumeState});
  assert.equal(calls,1);
});

test('a common input producer can unlock a useful parallel frontier, while pure chains and unresolved external inputs cannot',()=>{
  const jobs=[{taskId:'input',dependsOn:[]},{taskId:'api',dependsOn:['input']},{taskId:'ui',dependsOn:['input']}];
  assert.equal(hasParallelFrontier(jobs),true);
  assert.equal(hasParallelFrontier([{taskId:'a',dependsOn:[]},{taskId:'b',dependsOn:['a']},{taskId:'c',dependsOn:['b']}]),false);
  assert.equal(hasParallelFrontier(jobs.map(job=>({...job,dependsOn:[...job.dependsOn,'missing']}))),false);
  assert.equal(hasParallelFrontier(jobs.map(job=>({...job,dependsOn:[...job.dependsOn,'upstream']})),new Set(['upstream'])),true);
  assert.equal(hasParallelFrontier([{taskId:'a',dependsOn:['b']},{taskId:'b',dependsOn:['a']}]),false);
});


test('recursive frontier includes registered upstream completion without inventing missing inputs',()=>{
  const jobs=[{taskId:'a',dependsOn:['upstream']},{taskId:'b',dependsOn:['upstream']}];
  const existingJobs=[{taskId:'upstream',dependsOn:['source']},{taskId:'source',dependsOn:[]}];
  assert.equal(hasParallelFrontier(jobs,new Set(),{existingJobs}),true);
  assert.equal(hasParallelFrontier([{taskId:'a',dependsOn:['upstream']},{taskId:'b',dependsOn:['a']}],new Set(),{existingJobs}),false);
  assert.equal(hasParallelFrontier(jobs,new Set(),{existingJobs:[{taskId:'upstream',dependsOn:['missing']}]}),false);
  assert.equal(hasParallelFrontier(jobs,new Set(),{existingJobs:[{taskId:'upstream',dependsOn:['a']}]}),false);
});


test('coordination evidence preserves the original planner estimates and dependency contract without inventing estimates', async () => {
  const {coordinationEvidence}=await import('./execution-coordination.js');
  const job={taskId:'a',instruction:'完成算法',workEstimate:'自估8：实现5、验证3；不是实测',dependsOn:['input'],inputPaths:['contract.md'],startedAt:'2026-11-14T00:00:00Z',status:'completed'};
  const receipt=coordinationEvidence({id:'r',jobs:[job,{taskId:'unknown'}]});
  assert.equal(receipt.jobs[0].workEstimate,job.workEstimate);
  assert.deepEqual(receipt.jobs[0].dependsOn,['input']);
  assert.deepEqual(receipt.jobs[0].inputPaths,['contract.md']);
  assert.equal(receipt.jobs[0].startedAt,job.startedAt);
  assert.equal(receipt.jobs[1].workEstimate,'');
});
