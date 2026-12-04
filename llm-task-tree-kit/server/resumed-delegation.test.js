import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createAdaptiveNodeExecution,NODE_EXECUTION_TOOL} from './adaptive-node-execution.js';

test('new jobs after a blocked retained plan run concurrently and deliver new files rather than rechecking old results',{timeout:30000},async t=>{
 const projectRoot=await mkdtemp(path.join(os.tmpdir(),'new-plan-delivery-'));t.after(()=>rm(projectRoot,{recursive:true,force:true}));
 await writeFile(path.join(projectRoot,'task-tree.md'),'# LLM Task Graph\n## ROOT - 新目标\n- Problem: 复用旧成果并交付新能力\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const workspace=createGitWorkspaceManager({projectRoot});
 let starts=[],active=0,peak=0;const both=Promise.withResolvers();
 const coordinator=createParallelCodexCoordinator({projectRoot,workspace,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];starts.push(id);
  // This test resumes a retained execution blocker. A review-only missing-input
  // finding now correctly returns to execution for attempted recovery.
  if(id==='old-a')return {status:'completed',output:JSON.stringify({event:'blocked',evidence:'旧路线的必要外部输入不可用，保留已有成果'})};
  if(id==='source-tree-delivery'){
   const {patchNodeFields}=await import('./tree-node-patch.js');const file=path.join(options.cwd,'task-tree.md');
   await writeFile(file,patchNodeFields(await readFile(file,'utf8'),'ROOT',{CurrentResult:'旧成果保留，新两支已交付。'}).markdown);
  }else{
   if(id.startsWith('new-')){assert.equal(await readFile(path.join(options.cwd,'prior.txt'),'utf8'),'已完成旧成果');active++;peak=Math.max(peak,active);if(active===2)both.resolve();await both.promise;active--;}
   await writeFile(path.join(options.cwd,`${id}.txt`),`真实交付${id}`);
  }
  return {status:'completed',output:`已交付${id}`};
 },reviewTurn:async()=>({status:'completed',output:JSON.stringify({verdict:'pass',reason:'新交付核验通过'})})});
 const old=await coordinator.start(['old-a','old-b'].map(taskId=>({taskId,nodeId:'ROOT',instruction:`旧任务${taskId}`,writeSet:[],dependsOn:[]})),{objective:'原目标',finalReviewOnly:true});
 const oldDone=await coordinator.wait(old.id);
 assert.equal(oldDone.status,'blocked',oldDone.error);
 const executor=createDirectNodeWorkspace({projectRoot,workspace,reviewTurn:null});const state=await executor.prepare('new-request');
 await writeFile(path.join(state.workerPath,'prior.txt'),'已完成旧成果');
 const handler=createAdaptiveNodeExecution({coordinator,workspace:executor,state,nodeId:'ROOT',treeScope:{tree:{id:'method',path:'task-tree.md'}},objective:'改用新路线',resumeRunId:old.id});
 const result=await handler(NODE_EXECUTION_TOOL.function.name,{reason:'两支新能力独立交付',jobs:['new-a','new-b'].map(taskId=>({taskId,title:taskId,instruction:`新任务${taskId}`,deliverables:[{path:`${taskId}.txt`,mode:'update'}]}))});
 await coordinator.drain();assert.equal(result.ok,true,result.error);assert.notEqual(result.runId,old.id);assert.equal(peak,2);
 assert.equal(starts.filter(id=>id==='old-a').length,1);assert.equal(starts.filter(id=>id==='old-b').length,1);
 for(const id of ['new-a','new-b'])assert.equal(await readFile(path.join(projectRoot,`${id}.txt`),'utf8'),`真实交付${id}`);
 assert.equal(await readFile(path.join(projectRoot,'prior.txt'),'utf8'),'已完成旧成果');
});

test('retained legacy worker checkpoints then delegates overlapping children and integrates without losing prior results',{timeout:30000},async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'resumed-delegation-project-'));
  const legacy=await mkdtemp(path.join(os.tmpdir(),'resumed-delegation-workspaces-'));
  t.after(async()=>{await rm(projectRoot,{recursive:true,force:true});await rm(legacy,{recursive:true,force:true});});
  await writeFile(path.join(projectRoot,'task-tree.md'),'# LLM Task Graph\n## ROOT - 续接分工\n- Problem: 复用成果后完成两个独立部分\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const old=createDirectNodeWorkspace({projectRoot,workspace:createGitWorkspaceManager({projectRoot,tempRoot:legacy}),reviewTurn:null});
  const state=await old.prepare('original');
  await writeFile(path.join(state.workerPath,'preserved.txt'),'already completed');
  const workerStatus=await gitCommand(state.workerPath,['status','--porcelain']);
  const workspace=createGitWorkspaceManager({projectRoot});
  const executor=createDirectNodeWorkspace({projectRoot,workspace,reviewTurn:null});
  let active=0,peak=0,reviews=0,release;
  const bothStarted=new Promise(resolve=>{release=resolve;});t.after(()=>release());
  const intervals=[];
  const coordinator=createParallelCodexCoordinator({projectRoot,workspace,startTurn:async options=>{
    if(options.prompt.includes('Task id: source-tree-delivery')){
      for(const name of ['preserved','left','right'])await readFile(path.join(options.cwd,`${name}.txt`));
      const {patchNodeFields}=await import('./tree-node-patch.js');
      const file=path.join(options.cwd,'task-tree.md');
      await writeFile(file,patchNodeFields(await readFile(file,'utf8'),'ROOT',{CurrentResult:'原成果和左右两部分均已完成。'}).markdown);
      return {status:'completed',output:'已根据保留成果完成来源节点回写'};
    }
    const id=options.prompt.match(/^Task id: (left|right)$/m)?.[1];assert.ok(id);
    assert.equal(await readFile(path.join(options.cwd,'preserved.txt'),'utf8'),'already completed');
    const interval={id,started:performance.now()};intervals.push(interval);
    active++;peak=Math.max(peak,active);if(active===2)release();await bothStarted;
    await writeFile(path.join(options.cwd,`${id}.txt`),`${id} completed`);
    assert.equal(await options.completionGuard(),undefined);
    active--;interval.ended=performance.now();
    return {status:'completed',output:`${id} completed`};
  },reviewTurn:async options=>{
    reviews++;
    for(const name of ['preserved','left','right'])assert.match(await readFile(path.join(options.cwd,`${name}.txt`),'utf8'),/completed/);
    return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'prior result and both independent outputs verified'})};
  }});
  const handler=createAdaptiveNodeExecution({coordinator,workspace:executor,state,nodeId:'ROOT',treeScope:{tree:{id:'method',path:'task-tree.md'}},objective:'复用成果并完成左右两部分'});
  const result=await handler(NODE_EXECUTION_TOOL.function.name,{reason:'两个独立成果可以重叠执行',jobs:['left','right'].map(taskId=>({taskId,title:taskId,instruction:`完成${taskId}独立产物`,deliverables:[{path:`${taskId}.txt`,mode:'update'}]}))});
  await coordinator.drain();
  assert.equal(result.ok,true,result.error);assert.equal(peak,2);assert.equal(reviews,1);
  assert.match(await readFile(path.join(projectRoot,'task-tree.md'),'utf8'),/原成果和左右两部分均已完成/);
  assert.ok(Math.max(...intervals.map(i=>i.started))<Math.min(...intervals.map(i=>i.ended)),'children actually overlap');
  for(const name of ['preserved','left','right'])assert.match(await readFile(path.join(projectRoot,`${name}.txt`),'utf8'),/completed/);
  assert.equal(await gitCommand(state.workerPath,['status','--porcelain']),workerStatus,'original worker files and staging stay unchanged');
  console.log(JSON.stringify({case:'retained-delegation',peak,reviews,intervals,status:result.status}));
});
