import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';

async function fixture(t){
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'repair-index-project-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'repair-index-state-'));
  t.after(async()=>{await rm(projectRoot,{recursive:true,force:true});await rm(tempRoot,{recursive:true,force:true});});
  await writeFile(path.join(projectRoot,'tracked.txt'),'base product\n');
  await writeFile(path.join(projectRoot,'task-tree.md'),'# LLM Task Graph\n## ROOT - 先修改再拆分\n- Problem: 已保存的父成果可以继续接收孩子成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const manager=createGitWorkspaceManager({projectRoot,tempRoot});
  const state=await manager.prepare('repair-index');
  const parent=await manager.createWorker('repair-index','parent',state.snapshotCommit);
  return {manager,state,parent,projectRoot};
}

test('a candidate checkpoint leaves its ordinary index ready for a child cherry-pick',{timeout:30000},async t=>{
  const {manager,parent}=await fixture(t);
  await writeFile(path.join(parent,'repair-analysis.md'),'confirmed split inputs and interface\n');
  const checkpoint=await manager.commitCandidateRepairs(parent);
  assert.equal(checkpoint,true);
  const parentHead=await manager.head(parent);
  assert.equal(await gitCommand(parent,['status','--porcelain']),'', 'checkpoint should leave no ordinary-index drift');
  const child=await manager.createWorker('repair-index','child',parentHead);
  await writeFile(path.join(child,'child-result.txt'),'child product\n');
  const childCommit=await manager.commit(child,'child result',parentHead);
  await manager.integrate(parent,childCommit,parentHead);
  assert.equal(await readFile(path.join(parent,'repair-analysis.md'),'utf8'),'confirmed split inputs and interface\n');
  assert.equal(await readFile(path.join(parent,'child-result.txt'),'utf8'),'child product\n');
  assert.equal(await gitCommand(parent,['status','--porcelain']),'');
});

test('checkpoint preserves staged, unstaged, and untracked candidate bytes while making the staged product coherent',{timeout:30000},async t=>{
  const {manager,parent,projectRoot}=await fixture(t);
  await writeFile(path.join(projectRoot,'user-staged.txt'),'user staged bytes\n');
  await gitCommand(projectRoot,['add','user-staged.txt']);
  await writeFile(path.join(projectRoot,'user-staged.txt'),'user unstaged bytes\n');
  await writeFile(path.join(projectRoot,'user-untracked.txt'),'user untracked bytes\n');
  const liveIndex=await gitCommand(projectRoot,['ls-files','--stage']);
  const liveStatus=await gitCommand(projectRoot,['status','--porcelain']);
  await writeFile(path.join(parent,'staged.txt'),'staged product\n');
  await gitCommand(parent,['add','staged.txt']);
  await writeFile(path.join(parent,'staged.txt'),'staged product revised\n');
  await writeFile(path.join(parent,'unstaged.txt'),'unstaged product\n');
  await writeFile(path.join(parent,'untracked.txt'),'untracked product\n');
  await writeFile(path.join(parent,'tracked.txt'),'repaired tracked product\n');
  await mkdir(path.join(parent,'.task-tree-runs'),{recursive:true});
  await writeFile(path.join(parent,'.task-tree-runs/context-index.json'),'staged host state\n');
  await gitCommand(parent,['add','-f','.task-tree-runs/context-index.json']);
  await writeFile(path.join(parent,'.task-tree-runs/context-index.json'),'unstaged host state\n');
  await manager.commitCandidateRepairs(parent);
  assert.equal(await readFile(path.join(parent,'staged.txt'),'utf8'),'staged product revised\n');
  assert.equal(await readFile(path.join(parent,'unstaged.txt'),'utf8'),'unstaged product\n');
  assert.equal(await readFile(path.join(parent,'untracked.txt'),'utf8'),'untracked product\n');
  assert.equal(await readFile(path.join(parent,'tracked.txt'),'utf8'),'repaired tracked product\n');
  assert.equal(await gitCommand(parent,['diff','--cached','--name-only']),'.task-tree-runs/context-index.json\n','excluded staged entries remain untouched');
  assert.equal(await gitCommand(parent,['show',':.task-tree-runs/context-index.json']),'staged host state\n');
  assert.equal(await readFile(path.join(parent,'.task-tree-runs/context-index.json'),'utf8'),'unstaged host state\n');
  assert.equal(await gitCommand(projectRoot,['ls-files','--stage']),liveIndex,'candidate checkpoint must not alter the live user index');
  assert.equal(await gitCommand(projectRoot,['status','--porcelain']),liveStatus);
  assert.equal(await readFile(path.join(projectRoot,'user-staged.txt'),'utf8'),'user unstaged bytes\n');
  assert.equal(await readFile(path.join(projectRoot,'user-untracked.txt'),'utf8'),'user untracked bytes\n');
});

test('a repair author can save parent analysis then split and receive real child products',{timeout:30000},async t=>{
  const {manager,projectRoot}=await fixture(t);let checks=0;
  const coordinator=createParallelCodexCoordinator({projectRoot,workspace:manager,
    startTurn:async options=>{
      for(const id of ['a','b'])await writeFile(path.join(options.cwd,`${id}.txt`),'bad');
      await options.onAccepted?.({threadId:'original-author',turnId:'first'});
      return {status:'completed',threadId:'original-author',output:'两个结果待检查'};
    },
    repairTurn:async options=>{
      if(options.threadId==='original-author'){
        await writeFile(path.join(options.cwd,'repair-analysis.md'),'保存已确认的修复输入与边界');
        const result=await options.toolHandler('task_tree_split_work',{reason:'两份独立最终修复',jobs:['a','b'].map(id=>({taskId:id,title:`修复${id}`,instruction:`只修复${id}.txt`,writeSet:[`${id}.txt`],deliverables:[{path:`${id}.txt`,mode:'update'}],dependsOn:[]}))});
        assert.equal(result.hostCompletion.status,'completed');
      }else{
        const id=options.prompt.match(/本子分支只执行：只修复([ab])\.txt/)?.[1];assert.ok(id);
        assert.equal(await readFile(path.join(options.cwd,'repair-analysis.md'),'utf8'),'保存已确认的修复输入与边界');
        await writeFile(path.join(options.cwd,`${id}.txt`),'fixed');
      }
      return {status:'completed',output:'修复成果已保存'};
    },
    reviewTurn:async options=>{
      checks++;
      if(checks===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'两份结果错误',issues:['a','b'].map(id=>({id,problem:'内容错误',files:[`${id}.txt`]}))})};
      assert.equal(await readFile(path.join(options.cwd,'repair-analysis.md'),'utf8'),'保存已确认的修复输入与边界');
      for(const id of ['a','b'])assert.equal(await readFile(path.join(options.cwd,`${id}.txt`),'utf8'),'fixed');
      return {status:'completed',output:'{"verdict":"pass","reason":"父分析和两个最终修复都已落盘"}'};
    }
  });
  const run=await coordinator.start([{taskId:'author',nodeId:'ROOT',instruction:'完成两个文件',writeSet:['a.txt','b.txt'],dependsOn:[]}],{finalReviewOnly:true});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(checks,2);
  assert.ok(done.reviewRepairs.every(receipt=>receipt.status==='completed'));
  assert.equal(await readFile(path.join(projectRoot,'repair-analysis.md'),'utf8'),'保存已确认的修复输入与边界');
  for(const id of ['a','b'])assert.equal(await readFile(path.join(projectRoot,`${id}.txt`),'utf8'),'fixed');
});

test('a checkpoint with no working product changes preserves a deliberately different staged version',{timeout:30000},async t=>{
  const {manager,parent}=await fixture(t);
  await writeFile(path.join(parent,'tracked.txt'),'staged alternate version\n');
  await gitCommand(parent,['add','tracked.txt']);
  await writeFile(path.join(parent,'tracked.txt'),'base product\n');
  const beforeHead=await manager.head(parent),beforeIndex=await gitCommand(parent,['ls-files','--stage']);
  assert.equal(await manager.commitCandidateRepairs(parent),false);
  assert.equal(await manager.head(parent),beforeHead);
  assert.equal(await gitCommand(parent,['ls-files','--stage']),beforeIndex);
  assert.equal(await gitCommand(parent,['show',':tracked.txt']),'staged alternate version\n');
  assert.equal(await readFile(path.join(parent,'tracked.txt'),'utf8'),'base product\n');
});
