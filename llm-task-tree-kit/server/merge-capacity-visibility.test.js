import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createExecutionDiagnostics} from './execution-diagnostics.js';
import {recordIntegrationProgress,executionProgress} from './execution-progress.js';
import {recordAgentActivity} from './agent-activity.js';

test('capacity state and repeated merge observations are durable structural diagnostics',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'capacity-visible-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const log=createExecutionDiagnostics({projectRoot:root,id:'capacity'});
 log.record('execution/capacity-waiting',{limit:20,active:20,waiting:3,message:'PRIVATE'});
 log.record('execution/capacity-acquired',{limit:20,active:20,waiting:2,waitMs:90000});
 log.record('tool/completed',{toolName:'merge_conflict_read',result:{current:'PRIVATE',observation:{repeated:true,newInformation:false},hunk:{index:0,count:1}}});
 await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
 assert.equal(events.length,3);assert.equal(events[0].active,20);assert.equal(events[1].waitMs,90000);
 assert.equal(events[2].merge.repeated,true);assert.equal(events[2].merge.newInformation,false);assert.doesNotMatch(raw,/PRIVATE/);
});
test('review queue waiting is visible without pretending the model has started, then clears on acquisition',()=>{
 const run={status:'running',phase:'checking',output:'saved worker artifact'};
 recordIntegrationProgress(run,{method:'execution/capacity-waiting',params:{limit:20,active:20,waiting:3}});
 assert.match(run.reviewActivity.message,/排队.*额度/);assert.equal(run.reviewActivity.round,0);
 assert.match(executionProgress(run).label,/排队/);assert.equal(run.status,'running');
 recordIntegrationProgress(run,{method:'execution/capacity-acquired',params:{waitMs:90000}});
 assert.equal(run.reviewActivity.waitingForCapacity,false);assert.equal(run.reviewActivity.capacityWaitMs,90000);
 recordIntegrationProgress(run,{method:'model/request-started',params:{round:1}});
 assert.match(executionProgress(run).label,/最终验收/);assert.doesNotMatch(executionProgress(run).label,/排队/);
 assert.equal(run.output,'saved worker artifact');assert.equal(run.reviewActivity.round,1);
});
test('conflict runtime notifications have merge labels, never falsely called final review',()=>{
 const run={status:'running',phase:'merging'};
 recordIntegrationProgress(run,{method:'runtime/loading'});
 assert.match(run.reviewActivity.message,/合并/);assert.doesNotMatch(run.reviewActivity.message,/最后验收/);
 recordIntegrationProgress(run,{method:'tool/completed',params:{toolName:'merge_conflict_read',result:{observation:{repeated:true,newInformation:false}}}});
 assert.match(run.reviewActivity.message,/重复.*没有新信息/);assert.equal(run.phase,'merging');
});
test('worker live activity exposes waiting and repeated observations, preserving zero real progress',()=>{
 const job={};
 recordAgentActivity(job,{method:'execution/capacity-waiting',params:{limit:20,active:20,waiting:2}});
 assert.equal(job.capacityActivity.status,'waiting');assert.match(job.activity.label,/排队/);
 recordAgentActivity(job,{method:'tool/completed',params:{toolName:'merge_conflict_read',result:{observation:{repeated:true,newInformation:false}}}});
 assert.match(job.activity.label,/重复.*没有新信息/);assert.equal(job.substantiveToolCount||0,0);
 recordAgentActivity(job,{method:'execution/capacity-acquired',params:{waitMs:100}});
 assert.equal(job.capacityActivity.status,'acquired');
});

test('repair queue acquisition and next model event clear the waiting state without relabelling it review',()=>{
 const run={status:'running',phase:'repairing'};
 recordIntegrationProgress(run,{method:'execution/capacity-waiting',params:{active:20,waiting:1}});
 assert.match(executionProgress(run).label,/排队.*返修/);
 recordIntegrationProgress(run,{method:'execution/capacity-acquired',params:{waitMs:123}});
 assert.equal(run.reviewActivity.waitingForCapacity,false);assert.match(run.reviewActivity.message,/返修/);
 recordIntegrationProgress(run,{method:'model/request-started',params:{round:1}});
 assert.match(run.reviewActivity.message,/执行阶段修复/);assert.doesNotMatch(executionProgress(run).label,/排队/);
});
