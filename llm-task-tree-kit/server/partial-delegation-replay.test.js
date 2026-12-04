import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {mkdirSync,renameSync,rmSync} from 'node:fs';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

const exec=promisify(execFile);
for(const mode of ['lost-reply','in-flight','restart','recursive-overlap','save-failure'])test(`partial delegation replays ${mode} without creating another task`,{timeout:60000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'delegation-replay-project-'));
 const tempRoot=await mkdtemp(path.join(os.tmpdir(),'delegation-replay-state-'));
 t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(tempRoot,{recursive:true,force:true});});
 const git=args=>exec('git',args,{cwd:root});
 await git(['init']);await git(['config','user.name','Test']);await git(['config','user.email','test@test.local']);
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 交付\n- Problem: 父子成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await git(['add','.']);await git(['commit','-m','fixture']);
 const request={reason:'辅助与主线并行',retained:{instruction:'完成主线parent.txt',deliverables:[{path:'parent.txt',mode:'update'}]},jobs:[{taskId:'helper',instruction:'读取seed.txt生成helper.txt',inputPaths:['seed.txt'],deliverables:[{path:'helper.txt',mode:'update'}]}]};
 if(mode==='recursive-overlap')for(const suffix of ['b','c'])request.jobs.push({taskId:'helper-'+suffix,instruction:`使用seed.txt生成独立${suffix}.txt成果`,inputPaths:['seed.txt'],deliverables:[{path:suffix+'.txt',mode:'update'}]});
 const calls=[];const receipts=[];let first=true,run,coordinator,releaseFrontier,blockedCheckpoint;
 const frontier=new Map();const allRunning=new Promise(resolve=>releaseFrontier=resolve);
 const arrive=async id=>{const interval={startedAt:performance.now()};frontier.set(id,interval);if(frontier.size===5)releaseFrontier();await allRunning;interval.endedAt=performance.now();};
 const startTurn=async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);
  if(id==='parent'){
   const call=args=>options.toolHandler('task_tree_delegate_work',structuredClone(args));
   if(first){
    await writeFile(path.join(options.cwd,'seed.txt'),'stable preprocessing');
    const pending=call(request);
    // The second request arrives before the first accepted reply is delivered.
    if(mode==='save-failure'){
     const results=await Promise.allSettled([pending,call(request)]);
     assert.ok(blockedCheckpoint,'exercise a real atomic checkpoint failure');
     for(const result of results){assert.equal(result.status,'rejected','neither duplicate caller can receive false acceptance');assert.ok(result.reason.code);}
     rmSync(blockedCheckpoint,{recursive:true});renameSync(blockedCheckpoint+'.saved',blockedCheckpoint);
     receipts.push(await call(request));
    }else if(mode==='in-flight')receipts.push(...await Promise.all([pending,call(request)]));
    else receipts.push(await pending);
    first=false;
    if(mode==='restart')throw Object.assign(new Error('fixture: reply lost before parent could continue'),{code:'FIXTURE_REPLY_LOST'});
   }
   const replay=await call({...request,reason:'原回执丢失，核对已提交的同一操作'});
   assert.deepEqual(replay,receipts[0],'retry returns the original input commit and retained scope');
   // Object property ordering and mutations of a caller-owned reply cannot
   // change the durable contract or receipt.
   replay.taskIds.push('caller-only');
   const reordered={jobs:request.jobs.map(child=>Object.fromEntries(Object.entries(child).reverse())),retained:request.retained,reason:'同一操作'};
   assert.deepEqual(await call(reordered),receipts[0]);
   await assert.rejects(call({...request,jobs:[{...request.jobs[0],instruction:'改为另一份不同的业务成果'}]}),error=>error.code==='DELEGATION_REPLAY_CONFLICT');
   if(mode!=='restart'){
    const next={reason:'发现另一个独立成果',retained:{instruction:'完成新的主线parent.txt',deliverables:[{path:'parent.txt',mode:'update'}]},jobs:[{taskId:'second',instruction:'读取seed.txt生成second.txt',inputPaths:['seed.txt'],deliverables:[{path:'second.txt',mode:'update'}]}]};
    await call(next);
    assert.deepEqual(await call(request),receipts[0],'older retry remains available after a new delegation');
    const state=await coordinator.snapshot(run.id);
    assert.equal(state.jobs.find(job=>job.taskId==='parent').instruction,next.retained.instruction,'replay cannot rewind current retained work');
    assert.equal(state.jobs.find(job=>job.taskId==='parent').delegationReceipts,undefined,'internal receipts are excluded from public job context');
   }
   if(mode==='recursive-overlap')await arrive(id);
   await writeFile(path.join(options.cwd,'parent.txt'),'parent');
  }else if(id==='parent.helper'||id==='parent.second'){
   assert.equal(await readFile(path.join(options.cwd,'seed.txt'),'utf8'),'stable preprocessing');
   if(mode==='recursive-overlap'&&id==='parent.helper'){
    await options.toolHandler('task_tree_delegate_work',{reason:'细节明细独立处理，自己继续主报告',retained:{instruction:'完成辅助主报告helper.txt',deliverables:[{path:'helper.txt',mode:'update'}]},jobs:[{taskId:'detail',instruction:'使用seed.txt生成独立明细grandchild.txt',inputPaths:['seed.txt'],deliverables:[{path:'grandchild.txt',mode:'update'}]}]});
    await arrive(id);
   }
   await writeFile(path.join(options.cwd,id==='parent.helper'?'helper.txt':'second.txt'),id);
  }else if(['parent.helper-b','parent.helper-c','parent.helper.detail'].includes(id)){
   await arrive(id);
   await writeFile(path.join(options.cwd,id==='parent.helper.detail'?'grandchild.txt':id.endsWith('-b')?'b.txt':'c.txt'),id);
  }else if(id==='consumer'){
   for(const file of ['parent.txt','helper.txt',...(mode==='restart'?[]:['second.txt']),...(mode==='recursive-overlap'?['grandchild.txt','b.txt','c.txt']:[])])await readFile(path.join(options.cwd,file),'utf8');
   await writeFile(path.join(options.cwd,'delivery.txt'),'all actual outputs joined');
  }else throw Error('unexpected work '+id);
  return {status:'completed',threadId:'fixture-'+id,output:'实际完成分配成果'};
 };
 const create=()=>createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),startTurn});
 coordinator=create();
 run=await coordinator.start([{taskId:'parent',nodeId:'ROOT',instruction:'交付主线parent.txt和独立helper.txt',deliverables:[{path:'parent.txt',mode:'update'},{path:'helper.txt',mode:'update'}]},{taskId:'consumer',nodeId:'ROOT',instruction:'整合完整父子成果',dependsOn:['parent'],dependencyReason:'消费主线与助手成果'}],{incremental:true,finalReviewOnly:true,nodeId:'ROOT',onProgress:progress=>{
  if(mode==='save-failure'&&progress.event==='branches_appended'&&!blockedCheckpoint){
   blockedCheckpoint=path.join(root,'.task-tree-runs',progress.id+'.json');
   renameSync(blockedCheckpoint,blockedCheckpoint+'.saved');mkdirSync(blockedCheckpoint);
  }
 }});
 let done=await coordinator.wait(run.id);await coordinator.drain();
 if(mode==='restart'){
  assert.notEqual(done.status,'accepted');
  const persisted=JSON.parse(await readFile(path.join(root,'.task-tree-runs',run.id+'.json'),'utf8'));
  assert.ok(persisted.jobs.some(job=>job.taskId==='parent.helper'),'accepted helper survived the lost reply');
  coordinator=create();
  await coordinator.resume(run.id,{taskIds:['parent']});
  done=await coordinator.wait(run.id);await coordinator.drain();
 }
 assert.equal(done.status,'accepted',done.error);
 assert.equal(done.jobs.filter(job=>job.taskId==='parent.helper').length,1);
 assert.equal(await readFile(path.join(root,'delivery.txt'),'utf8'),'all actual outputs joined');
 if(mode!=='restart')assert.deepEqual([...calls].sort(),['parent','parent.helper','parent.second','consumer',...(mode==='recursive-overlap'?['parent.helper-b','parent.helper-c','parent.helper.detail']:[])].sort(),'no extra model work or duplicated helpers');
 if(mode==='recursive-overlap')assert.equal(frontier.size,5,'five real host worker intervals overlap across two delegation levels');
 if(mode==='in-flight')assert.deepEqual(receipts[0],receipts[1]);
 const intervals=[...frontier].map(([taskId,interval])=>({taskId,...interval}));
 const overlapMs=intervals.length?Math.min(...intervals.map(item=>item.endedAt))-Math.max(...intervals.map(item=>item.startedAt)):0;
 if(mode==='recursive-overlap')assert.ok(overlapMs>0,'record actual overlapping intervals, not configured capacity');
 t.diagnostic(JSON.stringify({mode,status:done.status,modelStarts:calls.length,taskIds:calls,intervals,overlapMs}));
});
