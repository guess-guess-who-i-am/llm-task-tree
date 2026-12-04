import test from 'node:test';
import assert from 'node:assert/strict';
import {recordWorkerIntegrationPhase} from './execution-progress.js';

test('restored phase keeps closed timings without including process downtime',()=>{
 const at=Date.now(),before={workerCompleted:true};
 recordWorkerIntegrationPhase(before,'integrating','准备整合',at);
 recordWorkerIntegrationPhase(before,'merging','合并中',at+1000);
 const restored=JSON.parse(JSON.stringify(before));
 recordWorkerIntegrationPhase(restored,'merging','恢复合并',at+3600000);
 recordWorkerIntegrationPhase(restored,'completed','合并完成',at+3600300);
 assert.deepEqual(restored.integrationPhase.durationsMs,{integrating:1000,merging:300});
});

test('integration closes stale model activity while preserving total execution and integration timing',()=>{
 const job={status:'running',workerCompleted:true,startedAt:'2026-11-17T00:00:00.000Z',
  requestActivity:{status:'generating',round:4,at:'2026-11-17T00:00:01.000Z'}};
 const at=Date.parse('2026-11-17T00:00:20.000Z');
 recordWorkerIntegrationPhase(job,'integrating','准备整合',at);
 assert.equal(job.status,'running','publishing remains unfinished');
 assert.equal(job.startedAt,'2026-11-17T00:00:00.000Z','total wall time remains truthful');
 assert.equal(job.requestActivity.status,'completed','a finished model must not stay generating');
 assert.equal(job.workerCompletedAt,new Date(at).toISOString());
 recordWorkerIntegrationPhase(job,'merging','合并中',at+3000);
 recordWorkerIntegrationPhase(job,'completed','合并完成',at+8000);
 assert.deepEqual(job.integrationPhase.durationsMs,{integrating:3000,merging:5000});
 assert.equal(job.workerCompletedAt,new Date(at).toISOString(),'subphases must not reset the execution finish');
});

test('split checkpoint while the parent is still in a tool does not pretend the model turn has ended',()=>{
 const job={status:'running',requestActivity:{status:'generating'}};
 recordWorkerIntegrationPhase(job,'integrating','父任务检查点');
 assert.equal(job.workerCompletedAt,undefined);
 assert.equal(job.requestActivity.status,'generating');
});
