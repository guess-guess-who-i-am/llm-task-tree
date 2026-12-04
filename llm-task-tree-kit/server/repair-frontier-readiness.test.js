import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

const exec=promisify(execFile);
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

async function fixture(t,{mode='complete'}={}){
  const root=await mkdtemp(path.join(os.tmpdir(),'repair-ready-project-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'repair-ready-state-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init','-q']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 及时启动修复后继\n- Problem: 独立慢任务不能挡住已就绪的消费者\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','.']);await git(['-c','user.name=Test','-c','user.email=test@local','commit','-qm','fixture']);
  const bStarted=deferred(),aFinished=deferred(),cStarted=deferred(),releaseB=deferred();
  const controller=new AbortController(),calls=[];let reviews=0;
  t.after(()=>releaseB.resolve());
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      await Promise.all(['a','b','c'].map(id=>writeFile(path.join(options.cwd,`${id}.txt`),'bad')));
      await options.onAccepted?.({threadId:'original-owner',turnId:'first'});
      return {status:'completed',threadId:'original-owner',output:'保存了三个待修复结果'};
    },
    repairTurn:async options=>{
      if(options.threadId==='original-owner'){
        options.onNotification?.({method:'tool/started',params:{toolCallId:'inspect',toolName:'read_file',arguments:{path:'a.txt'}}});
        await readFile(path.join(options.cwd,'a.txt'),'utf8');
        options.onNotification?.({method:'tool/completed',params:{toolCallId:'inspect',toolName:'read_file',result:{ok:true}}});
        const receipt=await options.toolHandler('task_tree_split_work',{reason:'A供C消费，B可独立修复',jobs:[
          {taskId:'a',title:'修复A',instruction:'只修复a.txt',writeSet:['a.txt'],deliverables:[{path:'a.txt',mode:'update'}],dependsOn:[]},
          {taskId:'b',title:'修复B',instruction:'只修复b.txt',writeSet:['b.txt'],deliverables:[{path:'b.txt',mode:'update'}],dependsOn:[]},
          {taskId:'c',title:'修复C',instruction:'读取a.txt最新结果修复c.txt',inputPaths:['a.txt'],writeSet:['c.txt'],deliverables:[{path:'c.txt',mode:'update'}],dependsOn:['a']}
        ]});
        assert.equal(receipt.hostCompletion.status,'completed');
        return {status:'completed',output:'子任务修复已整合'};
      }
      const id=options.prompt.match(/本子分支只执行：(只修复|读取)([abc])\.txt/)?.[2];
      // C consumes a.txt, so identify it by the actual scoped instruction.
      const child=options.prompt.includes('本子分支只执行：读取a.txt')?'c':id;
      assert.ok(child,'repair child must have a concrete scoped instruction');calls.push(child);
      if(child==='a'){
        await bStarted.promise;
        if(mode==='failure'){aFinished.resolve();throw new Error('fixture A repair failure');}
        await writeFile(path.join(options.cwd,'a.txt'),'fixed-a');aFinished.resolve();
      }else if(child==='b'){
        bStarted.resolve();await releaseB.promise;
        options.signal?.throwIfAborted();
        await writeFile(path.join(options.cwd,'b.txt'),'fixed-b');
      }else{
        assert.equal(await readFile(path.join(options.cwd,'a.txt'),'utf8'),'fixed-a','consumer reads the integrated producer artifact');
        cStarted.resolve();await writeFile(path.join(options.cwd,'c.txt'),'fixed-c');
      }
      return {status:'completed',output:`${child}修复完成`};
    },
    reviewTurn:async options=>{
      reviews++;
      if(reviews===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'三个结果待修复',issues:['a','b','c'].map(id=>({id,problem:'结果错误',files:[`${id}.txt`]}))})};
      assert.deepEqual(await Promise.all(['a','b','c'].map(id=>readFile(path.join(options.cwd,`${id}.txt`),'utf8'))),['fixed-a','fixed-b','fixed-c']);
      return {status:'completed',output:'{"verdict":"pass","reason":"三个真实结果通过"}'};
    }
  });
  const run=await coordinator.start([{taskId:'owner',nodeId:'ROOT',instruction:'保存三个文件',writeSet:['a.txt','b.txt','c.txt'],dependsOn:[]}],{finalReviewOnly:true,signal:controller.signal});
  return {root,coordinator,run,controller,calls,aFinished,bStarted,cStarted,releaseB,get reviews(){return reviews;}};
}

test('a repair consumer starts after its producer integrates while an independent sibling is still running',{timeout:30000},async t=>{
  const state=await fixture(t);const finishing=state.coordinator.wait(state.run.id);
  let timer;
  const ready=await Promise.race([state.cStarted.promise.then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),5000);})]);
  clearTimeout(timer);
  let progress;
  try{if(ready)progress=await state.coordinator.snapshot(state.run.id,{view:'progress'});}
  finally{state.releaseB.resolve();}
  const done=await finishing;await state.coordinator.drain();
  assert.equal(ready,true,'C is ready after A; independent unfinished B must not form a frontier barrier');
  assert.equal(done.status,'accepted',done.error);assert.equal(state.reviews,2);
  const parent=progress.repairJobs.find(job=>job.sourceTaskId==='owner');
  assert.equal(parent.status,'delegated','parent is supervising children, not another running leaf');
  assert.equal(parent.splitChildren.length,3);
  const children=progress.repairJobs.filter(job=>job.parentRepairTaskId===parent.taskId);
  assert.deepEqual(children.map(job=>job.taskId).sort(),parent.splitChildren.slice().sort());
  assert.ok(children.every(job=>job.parentTaskId===parent.taskId));
  assert.equal(done.repairJobs.find(job=>job.taskId===parent.taskId).status,'completed');
  const restored=createParallelCodexCoordinator({projectRoot:state.root});
  const retained=await restored.get(state.run.id);
  assert.deepEqual(retained.repairJobs.find(job=>job.taskId===parent.taskId).splitChildren,parent.splitChildren);
  assert.ok(retained.repairJobs.filter(job=>parent.splitChildren.includes(job.taskId)).every(job=>job.parentRepairTaskId===parent.taskId));
  const status=await restored.agentTool('agent_read',{agentId:'unknown-cached-id',execution:{runId:state.run.id,taskId:parent.taskId}});
  assert.equal(status.deliveryStatus,'delivered','agent directory uses actual repair children rather than missing scheduler jobs');
  assert.deepEqual([...state.calls].sort(),['a','b','c']);
});

test('a failed repair producer never launches its consumer and retains a successful independent sibling',{timeout:30000},async t=>{
  const state=await fixture(t,{mode:'failure'});const finishing=state.coordinator.wait(state.run.id);
  await state.aFinished.promise;state.releaseB.resolve();
  const done=await finishing;await state.coordinator.drain();
  assert.equal(done.status,'failed');assert.deepEqual([...state.calls].sort(),['a','b']);assert.equal(state.reviews,1);
  const parent=done.reviewRepairs.find(receipt=>receipt.sourceTaskId==='owner');
  assert.equal(await readFile(path.join(parent.workspacePath,'b.txt'),'utf8'),'fixed-b','successful sibling stays in the retained repair parent');
});

test('cancelling repair children drains their receipts without launching a waiting consumer',{timeout:30000},async t=>{
  const state=await fixture(t);const finishing=state.coordinator.wait(state.run.id);
  await state.bStarted.promise;state.controller.abort();state.releaseB.resolve();
  const done=await finishing;await state.coordinator.drain();
  assert.equal(done.status,'stopped');assert.ok(!state.calls.includes('c'));assert.equal(state.reviews,1);
  assert.ok(done.reviewRepairs.every(receipt=>receipt.status!=='running'),'terminal run cannot leave child receipts running');
});
