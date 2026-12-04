import test from 'node:test';
import assert from 'node:assert/strict';
import {syncParallelRecoveryOwner} from './parallel-recovery-owner.js';
import {serializeDialogueState,restoreDialogueState} from './dialogue-state.js';

test('recovery projection keeps live repair owners, descendants and their request activity',()=>{
 const owner={status:'running',parallel:{id:'p',recoveryRequestedAt:'requested',repairJobs:[]}};
 const repairs=[{taskId:'repair-a',sourceTaskId:'a',status:'running',activity:{label:'正在调用模型',at:'now'},modelUsage:{requests:7}}];
 const jobs=[{taskId:'a',status:'delegated',splitChildren:['child'],modelUsage:{requests:2}},{taskId:'child',parentTaskId:'a',status:'running'}];
 syncParallelRecoveryOwner(owner,{id:'p',status:'checking',jobs,repairJobs:repairs,coordination:{phase:'repairing'}});
 assert.deepEqual(owner.parallel.repairJobs,repairs);
 assert.deepEqual(owner.parallel.jobs[0].splitChildren,['child']);
 assert.equal(owner.parallel.jobs[0].modelUsage.requests,2);
 assert.equal(owner.phase,'repairing');
});

test('recovered owner remains stopping until all parallel children unwind',()=>{
  const owner={status:'stopped',parallel:{id:'p',recoveryRequestedAt:'requested'}};
  syncParallelRecoveryOwner(owner,{id:'p',status:'stopping',jobs:[{taskId:'a',status:'running'}]});
  assert.equal(owner.status,'stopping');assert.equal(owner.phase,'stopping');assert.equal(owner.finishedAt,'');
  syncParallelRecoveryOwner(owner,{id:'p',status:'stopped',jobs:[{taskId:'a',status:'stopped'}]});
  assert.equal(owner.status,'stopped');assert.ok(owner.finishedAt);
});

test('original conversation follows explicit child recovery through acceptance without changing history or old output',()=>{
  const owner={id:'direct',status:'failed',error:'old failure',output:'原执行报告',messages:[{role:'user',content:'原任务'}],parallel:{id:'p',status:'failed',ownerMessageIndex:0,recoveryRequestedAt:'requested'}};
  const history=JSON.stringify(owner.messages);
  assert.equal(syncParallelRecoveryOwner(owner,{id:'other',status:'accepted'}),false);
  assert.equal(syncParallelRecoveryOwner(owner,{id:'p',status:'running',jobs:[]}),true);
  assert.equal(owner.status,'running');assert.equal(owner.error,'');assert.equal(owner.parallel.ownerMessageIndex,0);
  const restored=restoreDialogueState(serializeDialogueState({runs:[owner]})).runs[0];
  assert.equal(restored.parallel.recoveryRequestedAt,'requested');
  syncParallelRecoveryOwner(owner,{id:'p',status:'checking',jobs:[]});assert.equal(owner.phase,'checking');assert.equal(owner.status,'running');
  syncParallelRecoveryOwner(owner,{id:'p',status:'accepted',review:{verdict:'pass',reason:'通过'},result:{appliedFiles:['a.txt'],treeChanges:[]},jobs:[]});
  assert.equal(owner.status,'completed');assert.equal(owner.review.verdict,'pass');assert.deepEqual(owner.appliedFiles,['a.txt']);
  assert.equal(JSON.stringify(owner.messages),history);assert.equal(owner.output,'原执行报告');
});

test('an old parallel success cannot erase an unrelated outer failure without explicit recovery',()=>{
  const owner={status:'failed',error:'outer merge failed',parallel:{id:'p'}};
  assert.equal(syncParallelRecoveryOwner(owner,{id:'p',status:'accepted'}),false);assert.equal(owner.status,'failed');
  owner.parallel.recoveryRequestedAt='requested';
  syncParallelRecoveryOwner(owner,{id:'p',status:'failed',error:'new integration failure',jobs:[]});
  assert.equal(owner.status,'failed');assert.equal(owner.error,'new integration failure');
});

test('a recovered owner stops its clock and persists external blockers without calling them failure',()=>{
  const owner={id:'direct',status:'running',parallel:{id:'p',recoveryRequestedAt:'requested'}};
  syncParallelRecoveryOwner(owner,{id:'p',status:'blocked',error:'待提供真人输入',review:{verdict:'blocked',reason:'缺真人输入'},jobs:[]});
  assert.equal(owner.status,'blocked');assert.ok(owner.finishedAt);assert.equal(owner.review.verdict,'blocked');
  const restored=restoreDialogueState(serializeDialogueState({runs:[owner]})).runs[0];
  assert.equal(restored.status,'blocked');assert.equal(restored.error,'待提供真人输入');
});
