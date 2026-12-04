import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp,readFile,writeFile,rm,mkdir} from 'node:fs/promises';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {planQueuedDependencyUpdates} from './queued-dependency-updates.js';

const exec=promisify(execFile);
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
async function observed(promise,label){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(`gate not reached: ${label}`)),10000);})]);}
  finally{clearTimeout(timer);}
}
async function fixture(t,{failedSource=false,keepRunning=true}={}){
  const root=await mkdtemp(path.join(os.tmpdir(),'queued-edges-project-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'queued-edges-state-'));
  const sourceStarted=deferred(),prepStarted=deferred(),releaseSource=deferred();
  const releaseKeeper=deferred();
  let coordinator,sourceFinished=false,consumerStarted=false,requireEarlyPrep=false;
  const calls=[];
  t.after(async()=>{releaseKeeper.resolve();releaseSource.resolve();await coordinator?.drain();await rm(root,{recursive:true,force:true});await rm(tempRoot,{recursive:true,force:true});});
  const git=args=>exec('git',args,{cwd:root});
  await git(['init','-q']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 在线释放独立准备\n- Problem: 准备工作先做，最终接入仍等待真实输入\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','.']);await git(['-c','user.name=Test','-c','user.email=test@local','commit','-qm','fixture']);
  coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);
      if(id==='source'){
        sourceStarted.resolve();await releaseSource.promise;
        if(failedSource)throw new Error('source execution failed');
        await writeFile(path.join(options.cwd,'source.txt'),'source-result');sourceFinished=true;
      }else if(id==='keeper'){await releaseKeeper.promise;
      }else if(id==='extra-prep'){assert.equal(failedSource,true);
      }else if(id==='prep'){
        if(requireEarlyPrep)assert.equal(sourceFinished,false,'independent preparation starts before the slow source finishes');
        prepStarted.resolve();await writeFile(path.join(options.cwd,'prep.txt'),'prepared-interface');
      }else if(id==='consumer'){
        assert.equal(sourceFinished,true,'the true result consumer must wait');
        assert.equal(await readFile(path.join(options.cwd,'source.txt'),'utf8'),'source-result');
        assert.equal(await readFile(path.join(options.cwd,'prep.txt'),'utf8'),'prepared-interface');
        consumerStarted=true;await writeFile(path.join(options.cwd,'final.txt'),'source-result + prepared-interface');
      }else assert.fail(`unexpected worker ${id}`);
      return {status:'completed',output:`交付${id}`};
    },reviewTurn:async options=>{
      assert.equal(await readFile(path.join(options.cwd,'final.txt'),'utf8'),'source-result + prepared-interface');
      return {status:'completed',output:'{"verdict":"pass","reason":"最终消费者读取了两份真实合入产物"}'};
    }});
  assert.equal(typeof coordinator.updateDependencies,'function','coordinator must expose queued dependency correction instead of append-only plans');
  const run=await coordinator.start([
    ...(failedSource?[...(keepRunning?[{taskId:'keeper',nodeId:'ROOT',instruction:'保持独立任务运行',writeSet:[],dependsOn:[]}]:[]),{taskId:'extra-prep',nodeId:'ROOT',instruction:'独立的相邻准备',writeSet:[],dependsOn:['prep']}]:[]),
    {taskId:'source',nodeId:'ROOT',instruction:'生成source.txt',deliverables:[{path:'source.txt',mode:'update'}],dependsOn:[]},
    {taskId:'prep',nodeId:'ROOT',instruction:'独立生成prep.txt',deliverables:[{path:'prep.txt',mode:'update'}],dependsOn:['source']},
    {taskId:'consumer',nodeId:'ROOT',instruction:'读取两个真实结果生成final.txt',inputPaths:['source.txt','prep.txt'],deliverables:[{path:'final.txt',mode:'update'}],dependsOn:['source','prep']}
  ],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
  await observed(sourceStarted.promise,'slow source running');
  return {root,tempRoot,coordinator,run,calls,prepStarted,releaseSource,releaseKeeper,early(){requireEarlyPrep=true;},get consumerStarted(){return consumerStarted;}};
}
const update=(taskId,expectedDependsOn,dependsOn)=>({taskId,expectedDependsOn,dependsOn,reason:'已核对实际文件合同，准备输出不消费慢结果，最终接入仍等待真实输入'});

test('queued dependency proposals protect source summaries, reject combined cycles and never mutate on validation',()=>{
  const run={jobs:[
    {taskId:'a',status:'planned',dependsOn:[]},
    {taskId:'b',status:'queued',dependsOn:[]},
    {taskId:'summary',status:'queued',deliveryRole:'source-tree-summary',dependsOn:['a','b']}
  ]};
  const original=structuredClone(run);
  const proposal=planQueuedDependencyUpdates(run,[update('a',[],['b'])]);
  assert.deepEqual(proposal,[{taskId:'a',before:[],after:['b'],reason:update('a',[],['b']).reason}]);
  assert.deepEqual(run,original,'a successful proposal remains a pure computation');
  for(const changes of [
    [],{},'[]',null,
    [{...update('a',[],[]),dependsOn:'b'}],
    [update('summary',['a','b'],[])],
    [update('a',[],['b']),update('b',[],['a'])],
    [update('a',[],['b']),update('a',[],[])],
    [{...update('a',[],[]),reason:''}],
    [{...update('a',[],[]),reason:'   '}]
  ]){
    assert.throws(()=>planQueuedDependencyUpdates(run,changes));assert.deepEqual(run,original);
  }
  for(const state of [
    {status:'running'},{status:'completed'},{status:'failed'},
    {status:'queued',workerCompleted:true},{status:'queued',splitChildren:['a.child']}
  ]){
    const started={jobs:[{...run.jobs[0],...state},run.jobs[1]]};
    const before=structuredClone(started);
    assert.throws(()=>planQueuedDependencyUpdates(started,[update('a',[],['b'])]));assert.deepEqual(started,before);
  }
});

test('queued dependency correction starts independent preparation before a running producer while the true consumer still waits',{timeout:60000},async t=>{
  const f=await fixture(t);f.early();
  await assert.rejects(f.coordinator.updateDependencies(f.run.id,{updates:[update('source',[],['prep'])]}),{code:'DEPENDENCY_TASK_STARTED'});
  const revised=await f.coordinator.updateDependencies(f.run.id,{updates:[update('prep',['source'],[])]});
  assert.deepEqual(revised.jobs.find(j=>j.taskId==='prep').dependsOn,[]);
  assert.deepEqual(revised.jobs.find(j=>j.taskId==='consumer').dependsOn.slice().sort(),['prep','source']);
  const receipt=revised.events.find(e=>e.type==='dependencies_updated');
  assert.deepEqual(receipt?.changes,[{taskId:'prep',before:['source'],after:[],reason:update('prep',['source'],[]).reason}]);
  await observed(f.prepStarted.promise,'prep must start while source gate is closed');
  assert.equal(f.consumerStarted,false,'removing a preparation edge must not bypass the final input join');
  f.releaseSource.resolve();
  const done=await f.coordinator.wait(f.run.id);await f.coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(f.consumerStarted,true);
  assert.deepEqual(f.calls.slice().sort(),['consumer','prep','source']);
  assert.equal(await readFile(path.join(f.root,'final.txt'),'utf8'),'source-result + prepared-interface');
  await assert.rejects(f.coordinator.updateDependencies(f.run.id,{updates:[update('prep',[],['source'])]}));
  let replayed=0;
  const reloaded=createParallelCodexCoordinator({projectRoot:f.root,startTurn:async()=>{replayed++;throw new Error('a read must not replay business execution');}});
  const retained=await reloaded.get(f.run.id);await reloaded.drain();
  assert.equal(retained.status,'accepted');assert.equal(replayed,0);
  assert.deepEqual(retained.jobs.find(j=>j.taskId==='prep').dependsOn,[]);
  assert.deepEqual(retained.events.find(e=>e.type==='dependencies_updated')?.changes,receipt.changes);
});

test('queued dependency correction rejects stale and invalid batches atomically without changing the waiting DAG',{timeout:60000},async t=>{
  const f=await fixture(t);
  const original=async()=>{
    const current=await f.coordinator.get(f.run.id);
    assert.deepEqual(current.jobs.find(j=>j.taskId==='prep').dependsOn,['source']);
    assert.deepEqual(current.jobs.find(j=>j.taskId==='consumer').dependsOn.slice().sort(),['prep','source']);
    assert.deepEqual(f.calls,['source'],'invalid changes cannot start a queued worker');
  };
  for(const updates of [
    [update('prep',[],[])],
    [update('prep',['source'],['missing'])],
    [update('prep',['source'],['prep'])],
    [update('prep',['source'],['consumer'])],
    [update('prep',['source'],[]),update('consumer',['source','prep'],['missing'])],
    [update('prep',['source'],[]),update('missing',[],[])]
  ]){
    await assert.rejects(f.coordinator.updateDependencies(f.run.id,{updates}));
    await original();
  }
  f.releaseSource.resolve();const done=await f.coordinator.wait(f.run.id);await f.coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.deepEqual(f.calls,['source','prep','consumer']);
});


test('dependency revisions referencing a delegated parent wait for its unfinished leaves',()=>{
 const run={jobs:[{taskId:'parent',status:'completed',dependsOn:[],splitChildren:['child']},
  {taskId:'child',status:'running',dependsOn:[]},{taskId:'consumer',status:'queued',dependsOn:['child']}]};
 const proposal=planQueuedDependencyUpdates(run,[update('consumer',['child'],['parent'])]);
 assert.deepEqual(proposal,[],'the normalized leaf edge already exists; a delegated parent is not a delivered product');
 assert.deepEqual(run.jobs[2].dependsOn,['child']);
});

test('a failed dependency materialization retains the original waiting graph and no success event',{timeout:60000},async t=>{
 const f=await fixture(t);
 const current=await f.coordinator.get(f.run.id);
 const plan=path.join(f.root,current.branchTree.planPath);
 await rm(plan);await mkdir(plan);
 await assert.rejects(f.coordinator.updateDependencies(f.run.id,{updates:[update('prep',['source'],[])]}));
 const unchanged=await f.coordinator.get(f.run.id);
 assert.deepEqual(unchanged.jobs.find(j=>j.taskId==='prep').dependsOn,['source']);
 assert.equal(unchanged.events.some(e=>e.type==='dependencies_updated'),false);
 assert.deepEqual(f.calls,['source']);
 await rm(plan,{recursive:true});
 f.releaseSource.resolve();const done=await f.coordinator.wait(f.run.id);await f.coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.deepEqual(f.calls,['source','prep','consumer']);
});


test('never-started upstream-blocked jobs may correct stale dependencies without reviving other terminal states',()=>{
  const run={jobs:[{taskId:'producer',status:'failed',dependsOn:[],deliverables:[{path:'new.txt'}]},
    {taskId:'consumer',status:'blocked',dependsOn:['producer'],error:'依赖任务未完成，待恢复整合'}]};
  assert.equal(planQueuedDependencyUpdates(run,[update('consumer',['producer'],[])]).length,1);
  for(const state of [
    {startedAt:'2026-11-17'},{threadId:'thread'},{turnId:'turn'},{workerPath:'/saved/worker'},
    {workspaceCheckpoint:{commit:'saved'}},{commit:'saved'},{workerCompletedAt:'2026-11-17'},
    {pauseRequested:true},{status:'paused'},{workerCompleted:true},
    {failure:{code:'INPUT_MISSING'}},{inputHandoff:{status:'needs-investigation',missingPaths:['required.csv']}},
    {error:'缺少必需输入文件'},{status:'failed'},
    {inputPaths:['new.txt']}
  ]){
    const blocked={jobs:[run.jobs[0],{...run.jobs[1],...state}]};
    assert.throws(()=>planQueuedDependencyUpdates(blocked,[update('consumer',['producer'],[])]),JSON.stringify(state));
  }
  assert.throws(()=>planQueuedDependencyUpdates(run,[update('consumer',[],[])]),{code:'DEPENDENCY_PLAN_STALE'});
  assert.throws(()=>planQueuedDependencyUpdates({jobs:[...run.jobs,{taskId:'loop',status:'queued',dependsOn:['consumer']}]},[update('consumer',['producer'],['loop'])]),/环/);
});


test('dependency correction requeues only the never-started upstream-blocked task in the live scheduler',{timeout:60000},async t=>{
  const f=await fixture(t,{failedSource:true});
  f.releaseSource.resolve();
  let current;
  await observed((async()=>{do{current=await f.coordinator.get(f.run.id);if(['prep','extra-prep'].every(id=>current.jobs.find(j=>j.taskId===id).status==='blocked'))return;await new Promise(resolve=>setTimeout(resolve,10));}while(true);})(),'upstream failure blocks never-started prep');
  const prep=current.jobs.find(j=>j.taskId==='prep');
  assert.equal(prep.startedAt,undefined);
  await assert.rejects(f.coordinator.updateDependencies(f.run.id,{updates:[update('consumer',['source','prep'],['prep'])]}),/输入|产物/,'a real missing source input remains required');
  const revised=await f.coordinator.updateDependencies(f.run.id,{updates:[update('prep',['source'],[]),update('extra-prep',['prep'],[])]});
  assert.equal(revised.jobs.find(j=>j.taskId==='extra-prep').status,'queued','batch eligibility must use the original blocked graph');
  assert.equal(revised.jobs.find(j=>j.taskId==='prep').status,'queued');
  assert.equal(revised.jobs.find(j=>j.taskId==='prep').error,'');
  await observed(f.prepStarted.promise,'corrected prep starts');
  assert.equal(f.consumerStarted,false);
  assert.equal(f.calls.filter(id=>id==='source').length,1,'failed producer is not restarted');
  f.releaseKeeper.resolve();
  const done=await f.coordinator.wait(f.run.id);await f.coordinator.drain();
  assert.equal(done.jobs.find(j=>j.taskId==='prep').status,'completed');
  assert.equal(done.jobs.find(j=>j.taskId==='extra-prep').status,'completed');
  assert.equal(done.jobs.find(j=>j.taskId==='source').status,'failed');
  assert.equal(done.jobs.find(j=>j.taskId==='consumer').status,'blocked');
});


test('after restart a terminal failed run corrects only never-started dependency blocks without replaying failed work',{timeout:60000},async t=>{
  const f=await fixture(t,{failedSource:true,keepRunning:false});
  f.releaseSource.resolve();const stopped=await f.coordinator.wait(f.run.id);await f.coordinator.drain();
  assert.equal(stopped.status,'failed');
  assert.equal(stopped.jobs.find(job=>job.taskId==='prep').status,'blocked');
  const calls=[];
  const fresh=createParallelCodexCoordinator({projectRoot:f.root,workspace:createGitWorkspaceManager({projectRoot:f.root,tempRoot:f.tempRoot}),startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);
    assert.ok(['prep','extra-prep'].includes(id),'correction never replays a failed producer or missing-input consumer');
    if(id==='prep')await writeFile(path.join(options.cwd,'prep.txt'),'independent preparation after restart');
    return {status:'completed',output:'完成独立准备'};
  }});
  t.after(()=>fresh.drain());
  const revised=await fresh.updateDependencies(f.run.id,{updates:[update('prep',['source'],[]),update('extra-prep',['prep'],[])]});
  assert.equal(revised.jobs.find(job=>job.taskId==='source').status,'failed');
  const done=await fresh.wait(f.run.id);await fresh.drain();
  assert.deepEqual(calls.slice().sort(),['extra-prep','prep']);
  assert.equal(done.jobs.find(job=>job.taskId==='prep').status,'completed');
  assert.equal(done.jobs.find(job=>job.taskId==='source').status,'failed');
  assert.equal(done.jobs.find(job=>job.taskId==='consumer').status,'blocked');
});
