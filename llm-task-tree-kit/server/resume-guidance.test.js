import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

test('resume guidance is atomic, durable before scheduling, idempotent and never replays successful siblings',{timeout:30000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'resume-guidance-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 恢复\n- Problem: 保留原成果与最新指导\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 let failing=true;const calls=[];
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root}),startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];calls.push(id);
  if(id==='repair'&&failing)throw Error('fixture interrupted');
  if(id==='repair'){
   const files=await import('node:fs/promises');const names=await files.readdir(path.join(root,'.task-tree-runs'));
   const saved=JSON.parse(await readFile(path.join(root,'.task-tree-runs',names.find(n=>n.endsWith('.json')&&n!=='context-index.json')),'utf8'));
   assert.ok(saved.userMessages.some(m=>m.clientMessageId==='guidance-1'&&m.content==='保留原代码，落实最新指导'));
   const mail=await options.beforeModelRequest();assert.ok(mail.some(m=>m.content.includes('落实最新指导')));
  }
  await writeFile(path.join(options.cwd,id+'.txt'),'delivered '+id);return {status:'completed',output:'已完成实际交付'};
 },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"文件已验证"}'})});
 const started=await coordinator.start(['success','repair'].map(taskId=>({taskId,nodeId:'ROOT',instruction:taskId,writeSet:[taskId+'.txt'],dependsOn:[]})),{incremental:true});
 await coordinator.wait(started.id);await coordinator.drain();
 const before=await coordinator.snapshot(started.id);
 const guidance={taskId:'repair',clientMessageId:'guidance-1',content:'保留原代码，落实最新指导'};
 await assert.rejects(coordinator.resume(started.id,{resumeGuidance:[guidance,{...guidance,taskId:'missing',clientMessageId:'invalid'}]}));
 assert.deepEqual((await coordinator.snapshot(started.id)).userMessages,before.userMessages);
 assert.deepEqual(calls.slice().sort(),['repair','success']);
 failing=false;
 const concurrent=await Promise.allSettled([
  coordinator.resume(started.id,{resumeGuidance:[guidance,guidance]}),
  coordinator.resume(started.id,{resumeGuidance:[guidance]})
 ]);
 assert.equal(concurrent.filter(result=>result.status==='fulfilled').length,1);
 assert.equal(concurrent.find(result=>result.status==='rejected').reason.code,'AGENT_RESUME_PENDING');
 const done=await coordinator.wait(started.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(calls.filter(x=>x==='success').length,1);assert.equal(calls.filter(x=>x==='repair').length,2);
 const oldRepair=before.jobs.find(job=>job.taskId==='repair');
 const newRepair=(await coordinator.snapshot(started.id,{view:'progress'})).jobs.find(job=>job.taskId==='repair');
 assert.equal(newRepair.startedAt,oldRepair.startedAt,'first start remains available for history');
 assert.ok(oldRepair.finishedAt&&newRepair.attemptStartedAt>oldRepair.finishedAt,'live clock starts after the failed attempt, not before it');
 assert.equal(done.userMessages.filter(m=>m.clientMessageId==='guidance-1').length,1);
 await assert.rejects(coordinator.resume(started.id,{resumeGuidance:[{...guidance,content:'conflicting'}]}),{code:'MESSAGE_ID_CONFLICT'});
});

import {validateResumeGuidance} from './resume-guidance.js';
import {createAdaptiveNodeExecution,NODE_EXECUTION_TOOL} from './adaptive-node-execution.js';

test('guidance rejects malformed batches and conflicts without partial acceptance',()=>{
 const run={jobs:[{taskId:'repair',status:'failed'},{taskId:'done',status:'completed'}],userMessages:[]};
 const valid={taskId:'repair',clientMessageId:'one',content:'落实指导'};
 for(const batch of [null,{},[],[{}],[{...valid,extra:true}],[{...valid,taskId:'done'}],[valid,{...valid,content:'冲突'}]])assert.throws(()=>validateResumeGuidance(run,batch));
 assert.deepEqual(run.userMessages,[]);
 assert.deepEqual(validateResumeGuidance(run,[valid,valid]),[valid]);
 assert.deepEqual(validateResumeGuidance({...run,userMessages:[valid]},[valid]),[]);
});

test('adaptive recovery forwards guidance only to the original execution contract',async()=>{
 const jobs=['a','b'].map(taskId=>({taskId,title:taskId,instruction:'完成'+taskId,dependsOn:[],writeSet:[taskId+'.txt'],status:'failed',nodeId:'ROOT'}));
 const guidance=[{taskId:'a',clientMessageId:'guidance',content:'继续原成果'}];let resumes=0,starts=0;
 const coordinator={snapshot:async()=>({id:'old',objective:'原目标',jobs}),resume:async(id,options)=>{resumes++;assert.deepEqual(options.resumeGuidance,guidance);return{id,jobs};},start:async()=>{starts++;},wait:async()=>({status:'accepted',jobs:[]})};
 const make=objective=>createAdaptiveNodeExecution({coordinator,workspace:{hasChanges:async()=>false},state:{},nodeId:'ROOT',treeScope:{tree:{id:'method',path:'task-tree.md'}},objective,resumeRunId:'old',resumeGuidance:guidance});
 const args={reason:'保留原成果',jobs:jobs.map(({status,...job})=>job)};
 await make('原目标')(NODE_EXECUTION_TOOL.function.name,args);
 await assert.rejects(make('新目标')(NODE_EXECUTION_TOOL.function.name,args),{code:'INVALID_RESUME_GUIDANCE'});
 assert.equal(resumes,1);assert.equal(starts,0);
});
