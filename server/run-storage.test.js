import test from 'node:test';
import assert from 'node:assert/strict';
import {storedRunEvent,runStorageSnapshot} from './run-storage.js';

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
