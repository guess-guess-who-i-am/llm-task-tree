import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {acquireAgentSlot,serveAgentCapacity,MAX_ACTIVE_AGENTS} from './agent-capacity.js';

// A real worker is a git worktree of the project root, so its checkout
// already contains the selected tree. Stubs must seed it too, otherwise the
// source-node lookup has nothing to resolve and the job fails before its turn.
const FIXTURE_TREE='# LLM Task Graph\n## ROOT - 真实就绪任务及时启动\n- Problem: 已退出执行的分支不能挡住就绪任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
async function signalled(promise,ms=5000){let timer;try{return await Promise.race([promise.then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),ms);})]);}finally{clearTimeout(timer);}}
async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'frontier-lifetime-'));
  await writeFile(path.join(root,'task-tree.md'),FIXTURE_TREE);
  const socketPath=path.join(root,'capacity.sock'),broker=await serveAgentCapacity(socketPath,{limit:MAX_ACTIVE_AGENTS,idleGraceMs:0});
  t.after(async()=>{await broker.close();await rm(root,{recursive:true,force:true});});
  return {root,socketPath,broker};
}

test('released execution leases admit another ready worker while earlier results await slow integration',{timeout:30000},async t=>{
  const {root,socketPath,broker}=await fixture(t);
  const full=deferred(),releaseModels=deferred(),mergeEntered=deferred(),releaseMerge=deferred(),extraStarted=deferred();
  t.after(()=>{releaseModels.resolve();releaseMerge.resolve();});
  const integrated=new Set();let started=0,consumerStarted=false;
  const workspace={
    async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},
    async createWorker(_run,id){const dir=path.join(root,'workers',id);await mkdir(dir,{recursive:true});await writeFile(path.join(dir,'task-tree.md'),FIXTURE_TREE);if(integrated.has('worker-0'))await writeFile(path.join(dir,'upstream.txt'),'integrated output');return dir;},
    async inspectChanges(dir){return {changedFiles:[`${path.basename(dir)}.txt`]};},
    async commit(dir){return path.basename(dir);},
    async integrate(_dir,id){mergeEntered.resolve();await releaseMerge.promise;integrated.add(id);},
    async removeWorker(){},async summarize(){return {changedFiles:['result.txt'],stat:'',patchPreview:''};},
    async accept(){return {appliedFiles:['result.txt']};},async cleanup(){}
  };
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
    const lease=await acquireAgentSlot({socketPath,signal:options.signal});
    try{
      if(id==='consumer'){
        consumerStarted=true;
        assert.equal(await readFile(path.join(options.cwd,'upstream.txt'),'utf8'),'integrated output');
      }else{
        started++;if(started===MAX_ACTIVE_AGENTS)full.resolve();
        if(id==='extra')extraStarted.resolve();
        else await releaseModels.promise;
      }
      return {status:'completed',output:`${id} result`};
    }finally{await lease.release();}
  }});
  const jobs=Array.from({length:MAX_ACTIVE_AGENTS},(_,i)=>({taskId:`worker-${i}`,nodeId:'ROOT',instruction:`交付独立结果${i}`,dependsOn:[]}));
  jobs.push({taskId:'extra',nodeId:'ROOT',instruction:'交付另一个独立结果',dependsOn:[]},
    {taskId:'consumer',nodeId:'ROOT',instruction:'消费worker-0已合入结果',dependsOn:['worker-0']});
  const run=await coordinator.start(jobs);const finish=coordinator.wait(run.id);
  assert.equal(await signalled(full.promise),true,'fixture occupies the actual twenty execution leases');
  releaseModels.resolve();await mergeEntered.promise;
  const admitted=await signalled(extraStarted.promise);
  assert.equal(consumerStarted,false,'a consumer must still wait for actual integration');
  const beforeRelease=broker.stats();releaseMerge.resolve();
  const done=await finish;await coordinator.drain();
  console.log(JSON.stringify({kind:'slow-integration-frontier',admittedBeforeMergeRelease:admitted,leaseStateBeforeRelease:beforeRelease,consumerAfterIntegration:consumerStarted,peak:broker.stats().peak}));
  assert.equal(admitted,true,'ready work must start after a model releases its lease, before unrelated slow integrations finish');
  assert.equal(done.status,'accepted',done.error);assert.equal(consumerStarted,true);
  assert.equal(broker.stats().peak,MAX_ACTIVE_AGENTS);assert.equal(broker.stats().active,0);
});

test('multiple handed-off parents and nested children release local admission while their cleanup waits',{timeout:30000},async t=>{
  const {root,socketPath,broker}=await fixture(t);
  const cleanupEntered=deferred(),releaseCleanup=deferred(),childStarted=deferred();
  t.after(()=>releaseCleanup.resolve());let childCount=0;
  const workspace={
    async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},
    async createWorker(_run,id){const dir=path.join(root,'workers',id);await mkdir(dir,{recursive:true});await writeFile(path.join(dir,'task-tree.md'),FIXTURE_TREE);return dir;},
    async inspectChanges(){return {changedFiles:[]};},async seedWorkerBaseline(){return {commit:'base'};},async commit(){return 'base';},async integrate(){},
    async removeWorker(dir){if(!path.basename(dir).includes('.')||path.basename(dir)==='parent-0.left'){cleanupEntered.resolve();await releaseCleanup.promise;}},
    async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async accept(){return {appliedFiles:[]};},async cleanup(){}
  };
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
    const lease=await acquireAgentSlot({socketPath,signal:options.signal});
    try{
      if(['parent-0','parent-1','parent-0.left'].includes(id)){
        await options.toolHandler('task_tree_split_work',{reason:'输入明确的两个独立交付',jobs:['left','right'].map(name=>({taskId:name,title:name,instruction:`交付${id}-${name}子范围的最终答案`,writeSet:[],dependsOn:[]}))});
      }else if(id.startsWith('parent-')){childCount++;childStarted.resolve();}
      return {status:'completed',output:`${id} verified answer`};
    }finally{await lease.release();}
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"全部独立答案已交付"}'})});
  const jobs=[...Array.from({length:2},(_,i)=>({taskId:`parent-${i}`,nodeId:'ROOT',instruction:`完成第${i}组左右两份独立结果`,writeSet:[],dependsOn:[]})),
    ...Array.from({length:MAX_ACTIVE_AGENTS-2},(_,i)=>({taskId:`other-${i}`,nodeId:'ROOT',instruction:`完成旁路答案${i}`,writeSet:[],dependsOn:[]}))];
  const run=await coordinator.start(jobs,{incremental:true,finalReviewOnly:true});const finish=coordinator.wait(run.id);
  await cleanupEntered.promise;const admitted=await signalled(childStarted.promise);
  releaseCleanup.resolve();const done=await finish;await coordinator.drain();
  console.log(JSON.stringify({kind:'handed-off-parent-frontier',admittedBeforeCleanupRelease:admitted,children:childCount,peak:broker.stats().peak,status:done.status,error:done.error}));
  assert.equal(admitted,true,'child work must not wait for handed-off parent and finished sibling cleanup');
  assert.equal(childCount,5);assert.equal(done.status,'accepted',done.error);assert.ok(broker.stats().peak<=MAX_ACTIVE_AGENTS);
});

test('one hundred ready jobs keep preparation and execution bounded while completed cleanup is pending',{timeout:30000},async t=>{
  const {root,socketPath,broker}=await fixture(t);
  const full=deferred(),releaseTurns=deferred(),allStarted=deferred(),releaseCleanup=deferred();
  t.after(()=>{releaseTurns.resolve();releaseCleanup.resolve();});
  let created=0,preparingOrExecuting=0,peakPrepared=0,started=0;
  const workspace={
    async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},
    async createWorker(_run,id){created++;preparingOrExecuting++;peakPrepared=Math.max(peakPrepared,preparingOrExecuting);const dir=path.join(root,'workers',id);await mkdir(dir,{recursive:true});await writeFile(path.join(dir,'task-tree.md'),FIXTURE_TREE);return dir;},
    async inspectChanges(){return {changedFiles:[]};},async commit(){return 'base';},async integrate(){},
    async removeWorker(){await releaseCleanup.promise;},
    async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async accept(){return {appliedFiles:[]};},async cleanup(){}
  };
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
    const lease=await acquireAgentSlot({socketPath,signal:options.signal});
    try{started++;if(started===MAX_ACTIVE_AGENTS)full.resolve();if(started===100)allStarted.resolve();await releaseTurns.promise;return {status:'completed',output:'独立结果'};}
    finally{preparingOrExecuting--;await lease.release();}
  }});
  const run=await coordinator.start(Array.from({length:100},(_,i)=>({taskId:`job-${i}`,nodeId:'ROOT',instruction:`完成独立最终结果${i}`,writeSet:[],dependsOn:[]})));
  const finish=coordinator.wait(run.id);
  assert.equal(await signalled(full.promise),true);assert.equal(created,MAX_ACTIVE_AGENTS,'pending queue must not eagerly create all worktrees');
  releaseTurns.resolve();const admitted=await signalled(allStarted.promise);
  releaseCleanup.resolve();const done=await finish;await coordinator.drain();
  console.log(JSON.stringify({kind:'bounded-hundred-frontier',startedBeforeCleanupRelease:admitted,created,peakPrepared,peakLeases:broker.stats().peak}));
  assert.equal(admitted,true,'each finished turn must admit more work without awaiting cleanup');
  assert.equal(created,100);assert.equal(started,100);assert.ok(peakPrepared<=MAX_ACTIVE_AGENTS);assert.equal(broker.stats().peak,MAX_ACTIVE_AGENTS);assert.equal(done.status,'accepted',done.error);
});

test('preparation failures return admission so later independent jobs still execute',{timeout:30000},async t=>{
  const {root}=await fixture(t);const started=[];
  const workspace={
    async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},
    async createWorker(_run,id){if(id.startsWith('failed-'))throw new Error('fixture preparation failure');const dir=path.join(root,'workers',id);await mkdir(dir,{recursive:true});await writeFile(path.join(dir,'task-tree.md'),FIXTURE_TREE);return dir;},
    async inspectChanges(){return {changedFiles:[]};},async commit(){return 'base';},async integrate(){},async removeWorker(){},
    async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async accept(){return {appliedFiles:[]};},async cleanup(){}
  };
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
    started.push(options.prompt.match(/^Task id: (.+)$/m)?.[1]);return {status:'completed',output:'独立结果'};
  }});
  const jobs=[...Array.from({length:MAX_ACTIVE_AGENTS},(_,i)=>({taskId:`failed-${i}`,nodeId:'ROOT',instruction:`准备独立结果${i}`,dependsOn:[]})),
    ...Array.from({length:3},(_,i)=>({taskId:`later-${i}`,nodeId:'ROOT',instruction:`交付后续独立答案${i}`,dependsOn:[]}))];
  const run=await coordinator.start(jobs);const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'failed');assert.deepEqual([...started].sort(),['later-0','later-1','later-2']);
  assert.equal(done.jobs.filter(job=>job.status==='completed').length,3);
});
