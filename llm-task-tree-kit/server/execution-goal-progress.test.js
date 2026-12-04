import test from 'node:test';
import assert from 'node:assert/strict';
import {recordExecutionGoalProgress} from './execution-goal-progress.js';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createCommandSessions} from './command-sessions.js';
import {createCodexPortableTools} from './codex-portable-tools.js';
import {codexExecutable} from './global-mcp.js';
import {recordSupervisionToolEvent} from './execution-supervision.js';
import {createExecutionReassessment} from './execution-reassessment.js';
import {WORKER_SPLIT_TOOL} from './adaptive-node-execution.js';

const changed={path:'/project/src/login.js',action:'update',verified:true,bytes:80,sha256:'a'.repeat(64)};
const patched=changes=>({ok:true,running:false,exitCode:0,implementation:'codex-standalone-apply-patch',changes});

test('verified native patch changes are durable progress without worker tree writes',()=>{
 const state={};
 const progress=recordExecutionGoalProgress(state,'apply_patch',patched([changed]));
 assert.equal(progress?.kind,'artifact-update');
 assert.deepEqual(progress.files,[{path:changed.path,action:'update',sha256:changed.sha256}]);
 assert.equal(recordExecutionGoalProgress(state,'apply_patch',patched([changed])),null,'readback replay is not another milestone');
 assert.equal(recordExecutionGoalProgress(state,'apply_patch',patched([{...changed,sha256:'b'.repeat(64)}]))?.kind,'artifact-update');
});

test('failed, running, unverifiable and administrative patches never imply product progress',()=>{
 for(const receipt of [
  {...patched([changed]),ok:false}, {...patched([changed]),running:true}, {...patched([changed]),exitCode:1},
  patched([{...changed,verified:false}]),patched([{...changed,sha256:'not-a-hash'}]),
  patched([{...changed,path:'/project/task-tree.md'}]),patched([{...changed,path:'/project/subtrees/work.md'}]),
  patched([{...changed,path:'/project/scripts/steps/ROOT/latest/step.json'}])
 ]) assert.equal(recordExecutionGoalProgress({},'apply_patch',receipt),null);
 assert.equal(recordExecutionGoalProgress({},'exec_command',{ok:true,exitCode:0,stdout:'PASS'}),null,'stdout alone does not verify goal progress');
});

test('verified deletion and mixed code/tree patch retain only the actual product delta',()=>{
 const progress=recordExecutionGoalProgress({},'apply_patch',patched([
  {...changed,path:'/project/subtrees/administration.md'},
  {path:'/project/src/obsolete.js',action:'delete',verified:true}
 ]));
 assert.deepEqual(progress?.files,[{path:'/project/src/obsolete.js',action:'delete'}]);
});

test('real native patch readback reaches both existing progress consumers without tree writes',async t=>{
 const cwd=await mkdtemp(path.join(os.tmpdir(),'execution-milestone-'));
 const commands=createCommandSessions({cwd,env:process.env});
 t.after(async()=>{commands.close();await rm(cwd,{recursive:true,force:true});});
 const portable=createCodexPortableTools({cwd,commands,codexExecutable:codexExecutable(process.env)});
 const args={patch:'*** Begin Patch\n*** Add File: feature.js\n+export const ready=true;\n*** End Patch'};
 const job={},id='actual-patch';
 recordSupervisionToolEvent(job,{method:'tool/started',params:{toolCallId:id,toolName:'apply_patch',arguments:args}});
 const receipt=await portable.call('apply_patch',args);assert.equal(receipt.ok,true,JSON.stringify(receipt));
 assert.equal(await readFile(path.join(cwd,'feature.js'),'utf8'),'export const ready=true;\n');
 assert.equal(recordSupervisionToolEvent(job,{method:'tool/completed',params:{toolCallId:id,toolName:'apply_patch',result:receipt}}),true);
 assert.equal(job.goalProgress.files[0].path,path.join(cwd,'feature.js'));
 const policy=createExecutionReassessment([WORKER_SPLIT_TOOL],{now:()=>0,allocationGuidancePresent:true});policy.request();
 policy.toolsCompleted([{id,function:{name:'apply_patch',arguments:JSON.stringify(args)}}],[{ok:true,message:{tool_call_id:id,name:'apply_patch',content:JSON.stringify(receipt)}}]);
 assert.match(policy.request()?.message||'',/文件改动/);assert.equal(policy.request(),null);
});
