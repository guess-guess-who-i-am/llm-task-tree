import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,copyFile,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

async function setup(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'worker-baseline-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 完成交付\n- Problem: 保留成果并恢复执行\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  return root;
}

test('a dependency-blocked task that never started initializes on latest upstream, not a previous context',async t=>{
  const root=await setup(t);
  let retry=false,staleResumes=0;
  const created=[],seenBases=[],persistentPaths=new Map();
  const workspace={
    async prepare(){return {integrationPath:'integration',snapshotCommit:'initial'};},
    async head(){return retry?'upstream-delivered':'initial';},
    async createWorker(_run,taskId,base,{contextKey}={}){
      created.push({taskId,base});
      const workerPath=path.join(root,taskId);
      await mkdir(workerPath,{recursive:true});
      await copyFile(path.join(root,'task-tree.md'),path.join(workerPath,'task-tree.md'));
      if(contextKey)persistentPaths.set(contextKey,workerPath);
      return workerPath;
    },
    async resumePersistentWorker(key){if(key==='old-downstream')staleResumes++;return persistentPaths.get(key)||'';},
    async resumeWorker(){},async removeWorker(){},
    async inspectChanges(_cwd,base){seenBases.push(base);assert.ok(base);return {changedFiles:[]};},
    async commit(){return 'product';},async integrate(){},
    async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},
    async accept(){return {appliedFiles:[]};},async cleanup(){}
  };
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
    return id==='upstream'&&!retry?{status:'failed',error:new Error('provider unavailable')}:{status:'completed',output:'完成'};
  }});
  const run=await coordinator.start([
    {taskId:'upstream',nodeId:'ROOT',instruction:'完成上游'},
    {taskId:'downstream',nodeId:'ROOT',instruction:'使用上游结果',dependsOn:['upstream'],contextKey:'old-downstream'}
  ]);
  assert.equal((await coordinator.wait(run.id)).status,'failed');await coordinator.drain();
  retry=true;await coordinator.resume(run.id);
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(staleResumes,0,'blocked is not proof this task owns an old context');
  assert.ok(created.some(x=>x.taskId==='downstream'&&x.base==='upstream-delivered'));
  assert.ok(seenBases.every(Boolean));
});

for(const missing of [false,true])test(`completed worker ${missing?'with missing baseline stops before model/diff':'keeps original baseline and resumes integration without a model'}`,async t=>{
  const root=await setup(t);let turns=0,inspections=0,integrations=0;
  const workspace={
    async prepare(){return {integrationPath:'integration',snapshotCommit:'original-base'};},
    async head(){return turns?'new-integration-head':'original-base';},
    async createWorker(){return root;},async resumePersistentWorker(){return root;},async resumeWorker(){},
    async inspectChanges(_cwd,base){inspections++;assert.equal(base,'original-base');return {changedFiles:['result.txt']};},
    async commit(){return 'product';},async integrate(){if(++integrations===1)throw Error('merge temporarily unavailable');},
    async removeWorker(){},async summarize(){return {changedFiles:['result.txt'],stat:'',patchPreview:''};},
    async accept(){return {appliedFiles:['result.txt']};},async cleanup(){}
  };
  const startTurn=async()=>{turns++;return {status:'completed',output:'完成',timing:{rounds:[{finishReason:'stop'}]}};};
  const original=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn});
  const run=await original.start([{taskId:'task',nodeId:'ROOT',instruction:'完成文件'}]);
  assert.equal((await original.wait(run.id)).status,'failed');await original.drain();
  const file=path.join(root,'.task-tree-runs',run.id+'.json');
  const saved=JSON.parse(await readFile(file,'utf8'));assert.equal(saved.jobs[0].workerCompleted,true);
  if(missing){delete saved.jobs[0].sourceCommit;await writeFile(file,JSON.stringify(saved));}
  const before=inspections;
  const resumed=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn});await resumed.resume(run.id);
  const done=await resumed.wait(run.id);await resumed.drain();
  assert.equal(turns,1,'successful execution must never be replayed');
  if(missing){assert.equal(done.status,'failed');assert.match(done.jobs[0].error,/基线/);assert.equal(inspections,before);}
  else{assert.equal(done.status,'accepted',done.error);assert.equal(integrations,2);}
});

test('Git inventory rejects missing baseline before any Git command and never substitutes HEAD',async t=>{
  const root=await setup(t);let commands=0;
  const manager=createGitWorkspaceManager({projectRoot:root});
  manager.setTimingObserver(()=>{commands++;});
  for(const baseline of [undefined,null,'',' ','undefined','null',' undefined '])await assert.rejects(
    manager.inspectChanges(root,baseline),error=>error.code==='WORKER_BASELINE_MISSING');
  assert.equal(commands,0);
});

test('new work cannot start a model when the workspace producer has no baseline',async t=>{
  const root=await setup(t);let models=0,inspected=0;
  const workspace={
    async prepare(){return {integrationPath:'integration',snapshotCommit:'base'};},async head(){return undefined;},
    async createWorker(){return root;},async removeWorker(){},async cleanup(){},
    async inspectChanges(){inspected++;throw Error('must not inspect');},
    async summarize(){return {changedFiles:[],stat:'',patchPreview:''};}
  };
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async()=>{models++;return {status:'completed',output:'完成'};}});
  const run=await coordinator.start([{taskId:'task',nodeId:'ROOT',instruction:'执行任务'}]);
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'failed');assert.match(done.jobs[0].error,/基线/);
  assert.equal(models,0);assert.equal(inspected,0);
});

test('real Git retry delivers upstream changes to a never-started blocked task with an old context',async t=>{
  const root=await setup(t),workspace=createGitWorkspaceManager({projectRoot:root});
  const seed=await workspace.prepare('old-context');
  const stale=await workspace.createWorker('old-context','old',seed.snapshotCommit,{contextKey:'downstream',persistentContext:true});
  await writeFile(path.join(stale,'old-context-only.txt'),'old project contents');
  await workspace.removeWorker(stale,{preserveContext:true});await workspace.cleanup({...seed,runId:'old-context'});
  let recovered=false;const calls=[];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);
    if(id==='upstream'&&!recovered)return {status:'failed',error:new Error('temporary provider failure')};
    if(id==='upstream')await writeFile(path.join(options.cwd,'upstream.txt'),'current upstream result');
    else{
      assert.equal(await readFile(path.join(options.cwd,'upstream.txt'),'utf8'),'current upstream result');
      await assert.rejects(readFile(path.join(options.cwd,'old-context-only.txt')),{code:'ENOENT'});
      await writeFile(path.join(options.cwd,'joined.txt'),'uses current upstream result');
    }
    return {status:'completed',output:'文件已写入'};
  }});
  const run=await coordinator.start([
    {taskId:'upstream',nodeId:'ROOT',instruction:'写入上游文件'},
    {taskId:'downstream',nodeId:'ROOT',instruction:'根据上游结果交付',dependsOn:['upstream'],contextKey:'downstream'}
  ]);
  assert.equal((await coordinator.wait(run.id)).status,'failed');await coordinator.drain();
  recovered=true;await coordinator.resume(run.id);
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(await readFile(path.join(root,'joined.txt'),'utf8'),'uses current upstream result');
  assert.deepEqual(calls,['upstream','upstream','downstream']);
});
