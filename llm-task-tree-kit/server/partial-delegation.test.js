import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

const exec=promisify(execFile);
for(const order of ['parent-first','helper-first','helper-failed','cancelled','late-consumer','overlapping-handoffs','inherited-business'])test(`partial delegation ${order} retains responsibility and joins real outputs`,{timeout:60000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'partial-project-'));
 const tempRoot=await mkdtemp(path.join(os.tmpdir(),'partial-state-'));
 t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(tempRoot,{recursive:true,force:true});});
 const git=args=>exec('git',args,{cwd:root});
 await git(['init']);await git(['config','user.name','Test']);await git(['config','user.email','test@test.local']);
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 交付\n- Problem: 交付父子结果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await git(['add','.']);await git(['commit','-m','fixture']);
 let parentDone,helperDone,helperStarted;
 const parentFinished=new Promise(r=>parentDone=r),helperFinished=new Promise(r=>helperDone=r),helperRunning=new Promise(r=>helperStarted=r);
 const controller=new AbortController();const calls=[];let receipt;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);
  if(id==='parent'){
   await writeFile(path.join(options.cwd,'seed.txt'),'verified input v1');
   const pending=options.toolHandler('task_tree_delegate_work',{reason:'独立辅助成果与主线并行',retained:{instruction:'完成父成果，不重复helper',deliverables:[{path:'parent.txt',mode:'update'}],acceptanceCriteria:['父成果可用']},jobs:[{taskId:'helper',title:'辅助成果',instruction:'使用seed.txt完成helper.txt',inputPaths:['seed.txt'],deliverables:[{path:'helper.txt',mode:'update'}]}]});
   if(order==='overlapping-handoffs')await assert.rejects(async()=>options.toolHandler('task_tree_split_work',{reason:'另一个交棒',jobs:[]}),/分工正在保存/);
   receipt=await pending;
   assert.equal(receipt.ok,true);assert.equal(receipt.hostCompletion,undefined);
   await helperRunning;
   if(order==='late-consumer')await coordinator.append(run.id,{jobs:[{taskId:'late',nodeId:'ROOT',instruction:'使用完整父子成果生成late.txt',dependsOn:['parent'],dependencyReason:'需要父子完整成果'}]});
   if(order==='helper-first')await helperFinished;
   if(order==='cancelled'){controller.abort();parentDone();return {status:'stopped',output:'cancelled'};}
   await writeFile(path.join(options.cwd,'parent.txt'),'parent');parentDone();
  }else if(id==='parent.helper'){
   helperStarted();
   if(order==='inherited-business'){
    assert.ok(options.prompt.includes('保留正式报告的分析依据'),'helper inherits real business behavior');
    assert.ok(options.prompt.includes('替换旧的.profile-chart结构'),'helper inherits explicitly replaced implementation');
   }
   assert.equal(await readFile(path.join(options.cwd,'seed.txt'),'utf8'),'verified input v1','helper receives checkpoint, not only original integration');
   if(order!=='helper-first')await parentFinished;
   if(order==='helper-failed')throw Object.assign(new Error('fixture helper failure'),{code:'FIXTURE_FAILURE'});
   if(order==='cancelled')return {status:'stopped',output:'cancelled'};
   await writeFile(path.join(options.cwd,'helper.txt'),'helper');helperDone();
  }else if(id==='consumer'||id==='late'){
   assert.equal(await readFile(path.join(options.cwd,'parent.txt'),'utf8'),'parent');
   assert.equal(await readFile(path.join(options.cwd,'helper.txt'),'utf8'),'helper');
   await writeFile(path.join(options.cwd,id==='late'?'late.txt':'delivery.txt'),'parent+helper');
  }else throw Error('unexpected model work '+id);
  return {status:'completed',threadId:'deepseek-'+id,output:'实际完成分配成果'};
 }});
 const run=await coordinator.start([{taskId:'parent',nodeId:'ROOT',instruction:'交付parent.txt和helper.txt',behaviorContract:{preserve:['保留正式报告的分析依据'],replace:['替换旧的.profile-chart结构']},deliverables:[{path:'parent.txt',mode:'update'},{path:'helper.txt',mode:'update'}]},{taskId:'consumer',nodeId:'ROOT',instruction:'整合parent与helper成果',dependsOn:['parent'],dependencyReason:'需要完整父子结果'}],{incremental:true,finalReviewOnly:true,nodeId:'ROOT',signal:controller.signal});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 const consumer=done.jobs.find(j=>j.taskId==='consumer');
 assert.deepEqual(new Set(consumer.dependsOn),new Set(['parent','parent.helper']));
 assert.equal(done.jobs.find(j=>j.taskId==='parent').splitChildren,undefined);
 assert.equal(new Set(calls).size,calls.length,'parent is never restarted to acknowledge its helper');
 if(order==='helper-failed'||order==='cancelled'){
  assert.notEqual(done.status,'accepted');assert.ok(!calls.includes('consumer'),'failed/cancelled helper cannot release consumer');
 }else{
  assert.equal(done.status,'accepted',done.error);
  assert.equal(await readFile(path.join(root,'delivery.txt'),'utf8'),'parent+helper');
  assert.equal(receipt.inputCommit.length,40);
  if(order==='late-consumer'){assert.equal(await readFile(path.join(root,'late.txt'),'utf8'),'parent+helper');assert.deepEqual(new Set(done.jobs.find(j=>j.taskId==='late').dependsOn),new Set(['parent','parent.helper']));}
 }
});
