import test from 'node:test';
import assert from 'node:assert/strict';
import {assignReviewRepairJobs} from './codex-coordinator.js';
import {executionProgress} from './execution-progress.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const jobs=[
 {taskId:'api',changedFiles:['api.js'],deliverables:[{path:'api.js',mode:'update'}],dependsOn:[]},
 {taskId:'ui',changedFiles:['ui.js'],deliverables:[{path:'ui.js',mode:'update'}],dependsOn:[]},
 {taskId:'delivery',changedFiles:['api.js','ui.js','README.md'],deliverables:[{path:'README.md',mode:'update'}],dependsOn:['api','ui']}
];
const issues=[{id:'A',problem:'接口返回值错误',files:['api.js']},{id:'B',problem:'页面按钮失效',files:['ui.js']}];

test('incidental integration edits do not collapse separate specialist defects into one repair lane',()=>{
 for(const order of [jobs,[jobs[2],jobs[1],jobs[0]]]){
  const assigned=assignReviewRepairJobs(order,{issues});
  assert.deepEqual(assigned.map(x=>[x.owner.taskId,x.issues.map(i=>i.id)]).sort(),[['api',['A']],['ui',['B']]]);
 }
});

test('an explicit shared implementation contract or a cross-module finding still has one coordination owner',()=>{
 const shared=jobs.map(j=>j.taskId==='delivery'?{...j,deliverables:[...j.deliverables,{path:'api.js',mode:'update'},{path:'ui.js',mode:'update'}]}:j);
 assert.equal(assignReviewRepairJobs(shared,{issues}).length,1);
 const assigned=assignReviewRepairJobs(jobs,{issues:[{id:'C',problem:'接口和页面衔接错误',files:['api.js','ui.js']}]});
 assert.equal(assigned.length,1);assert.equal(assigned[0].owner.taskId,'delivery');
});

test('an unowned or unrelated competing writer cannot be dropped to manufacture parallelism',()=>{
 const other={taskId:'other',changedFiles:['api.js','ui.js'],dependsOn:[],deliverables:[]};
 assert.equal(assignReviewRepairJobs([...jobs,other],{issues}).length,1);
});

test('progress counts active repair leaves and queued repair children without replaying completed original jobs',()=>{
 const run={status:'running',phase:'repairing',createdAt:'2026-11-16T00:00:00Z',
  reviewActivity:{message:'正在修复',at:'2026-11-16T00:00:01Z'},
  parallel:{jobs:jobs.map(j=>({...j,status:'completed'})),repairJobs:[
   {taskId:'repair-parent',status:'delegated',splitChildren:['repair-api','repair-ui','repair-delivery']},
   {taskId:'repair-api',status:'running'},
   {taskId:'repair-ui',status:'completed'},
   {taskId:'repair-delivery',status:'queued'}]}};
 const p=executionProgress(run,[],Date.parse('2026-11-16T00:00:02Z'));
 assert.equal(p.runningBranches,1);assert.equal(p.waitingBranches,1);
 assert.equal(p.repairingBranches,1);
 assert.match(p.label,/返修.*1\/3.*1.*进行中.*1.*等待/);
 // A new round supersedes old failed receipts; count the live frontier only.
 run.parallel.repairJobs.push({taskId:'old-failed',status:'failed',attempt:1});
 for(const j of run.parallel.repairJobs.slice(0,4))j.attempt=2;
 const next=executionProgress(run,[],Date.parse('2026-11-16T00:00:03Z'));
 assert.match(next.label,/1\/3/);
});

test('two independent repair owners really overlap and their corrected products survive final application',{timeout:30000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'repair-locality-live-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 真实交付\n- Problem: 接口与页面可用\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 let reviews=0,release;const bothStarted=new Promise(r=>release=r),intervals=[];
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root}),
  startTurn:async o=>{
   const id=o.prompt.match(/^Task id: (.+)$/m)?.[1];
   if(id==='delivery'){
    await Promise.all(['api.js','ui.js'].map(file=>writeFile(path.join(o.cwd,file),'bad integration')));
    await writeFile(path.join(o.cwd,'README.md'),'current entry');
   }else await writeFile(path.join(o.cwd,id+'.js'),'initial implementation');
   if(id!=='delivery')await o.completionGuard({structuredOutput:JSON.stringify({verificationCommands:[{id:'initial-check',command:'echo initial-verified'}]})});
   await o.onAccepted?.({threadId:id+'-original',turnId:id+'-turn'});
   return {status:'completed',threadId:id+'-original',output:'result saved'};
  },
  repairTurn:async o=>{
   const id=o.threadId.replace('-original','');
   assert.ok(['api','ui'].includes(id),'local issues must return directly to the actual scoped producers');
   const interval={id,start:performance.now()};intervals.push(interval);
   if(intervals.length===2)release();
   await bothStarted;
   await writeFile(path.join(o.cwd,id+'.js'),'fixed-'+id);interval.end=performance.now();
   await o.completionGuard({structuredOutput:JSON.stringify({verificationCommands:[{id:'repair-check',command:'echo repair-verified'}]})});
   return {status:'completed',output:'fixed '+id};
  },
  reviewTurn:async o=>{
   reviews++;
   if(reviews===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'two local defects',issues})};
   assert.deepEqual(await Promise.all(['api','ui'].map(id=>readFile(path.join(o.cwd,id+'.js'),'utf8'))),['fixed-api','fixed-ui']);
   const evidence=JSON.parse(await readFile(path.join(o.cwd,'.task-tree-runs/coordination-evidence.json'),'utf8'));
   for(const job of evidence.jobs.filter(job=>['api','ui'].includes(job.taskId))){
    assert.deepEqual(job.verificationReceipt.map(receipt=>receipt.command),['echo initial-verified','echo repair-verified']);
    for(const receipt of job.verificationReceipt){
     assert.equal(receipt.exitCode,0);
     assert.match(await readFile(receipt.stdoutPath,'utf8'),/verified/);
    }
   }
   return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'two corrected real products'})};
  }
 });
 const run=await coordinator.start(jobs.map(j=>({...j,nodeId:'ROOT',changedFiles:undefined,instruction:'deliver '+j.taskId})),{finalReviewOnly:true,objective:'API and UI work'});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(reviews,2);
 assert.equal(intervals.length,2);
 assert.ok(Math.max(...intervals.map(x=>x.start))<Math.min(...intervals.map(x=>x.end)),'actual repair execution intervals must overlap');
 assert.deepEqual(await Promise.all(['api','ui'].map(id=>readFile(path.join(root,id+'.js'),'utf8'))),['fixed-api','fixed-ui']);
 const restored=await coordinator.snapshot(run.id,{view:'progress'});
 assert.ok(restored.repairJobs.every(j=>j.attempt===1),'projection preserves repair attempt identity');
});
