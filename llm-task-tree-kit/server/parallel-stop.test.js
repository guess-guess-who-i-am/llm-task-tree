import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';

async function fixture(t,startTurn){
  const root=await mkdtemp(path.join(os.tmpdir(),'parallel-stop-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 停止全部分支\n- Problem: 保留成果并取消执行\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const workspace={
    async prepare(){return {integrationPath:root,snapshotCommit:'baseline'};},
    async head(){return 'baseline';},
    async createWorker(id,taskId){const dir=path.join(root,id,taskId);await mkdir(dir,{recursive:true});await writeFile(path.join(dir,'task-tree.md'),await readFile(path.join(root,'task-tree.md')));return dir;},
    async inspectChanges(){return {changedFiles:[],violations:[]};},
    async runTests(){return [];},async commit(){return 'commit';},async integrate(){},
    async removeWorker(){},async summarize(){return {changedFiles:[],patchPreview:''};},
    async accept(){return {appliedFiles:[]};},async cleanup(){}
  };
  return {root,workspace,coordinator:createParallelCodexCoordinator({projectRoot:root,startTurn,workspace})};
}
const job=taskId=>({taskId,nodeId:'ROOT',title:taskId,instruction:`保留已有成果，只完成${taskId}的独立文件`,writeSet:[],dependsOn:[]});
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};

test('a resumed run preserves its NEW parent cancellation signal and never restarts stopped workers',{timeout:10000},async t=>{
  const old=new AbortController(),current=new AbortController();let calls=0,secondSignal;
  const {coordinator}=await fixture(t,async options=>{
    calls++;
    if(calls===1){old.abort(new DOMException('第一次停止','AbortError'));throw old.signal.reason;}
    secondSignal=options.signal;current.abort(new DOMException('恢复后再次停止','AbortError'));
    return {status:options.signal?.aborted?'stopped':'failed',error:{message:'停止信号没有到达恢复分支'},output:'未合入的成果'};
  });
  const run=await coordinator.start([job('worker')],{signal:old.signal});
  await coordinator.wait(run.id);
  await coordinator.resume(run.id,{signal:current.signal});
  const stopped=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(secondSignal?.aborted,true,'the previous aborted signal must not erase the new parent signal');
  assert.equal(stopped.status,'stopped');assert.equal(calls,2,'Stop must not become an automatic retry');
});

test('explicit stop owns standalone recovered workers, preserves candidates, and survives polling/restart',{timeout:10000},async t=>{
  const started=deferred();let calls=0,candidate;
  const {root,coordinator}=await fixture(t,async options=>{
    calls++;candidate=options.cwd;await writeFile(path.join(candidate,'partial.txt'),'必须保留');started.resolve();
    return new Promise(resolve=>{
      const done=()=>resolve({status:'stopped',output:'已停止'});
      if(options.signal?.aborted)done();else options.signal?.addEventListener('abort',done,{once:true});
    });
  });
  assert.equal(typeof coordinator.stop,'function','the coordinator needs its own cancellation owner, not just a transient parent');
  const run=await coordinator.start([job('active'),{...job('later'),dependsOn:['active']}]);
  await started.promise;
  await coordinator.stop(run.id);
  const stopped=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(stopped.status,'stopped');assert.equal(calls,1,'dependent work must not start after Stop');
  assert.equal(await readFile(path.join(candidate,'partial.txt'),'utf8'),'必须保留');
  assert.equal((await coordinator.get(run.id)).status,'stopped');
  const restarted=createParallelCodexCoordinator({projectRoot:root,startTurn:async()=>assert.fail('polling must not revive a stopped run')});
  assert.equal((await restarted.get(run.id)).status,'stopped');
});

test('Stop cancels planning itself and polling cannot restart its request',{timeout:10000},async t=>{
  const started=deferred();let calls=0;
  const {coordinator}=await fixture(t,async options=>{
    calls++;started.resolve();
    return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}));
  });
  const run=await coordinator.plan({objective:'规划独立成果'});
  await started.promise;await coordinator.stop(run.id);
  assert.equal((await coordinator.wait(run.id)).status,'stopped');
  assert.equal((await coordinator.get(run.id)).status,'stopped');assert.equal(calls,1);
});

test('Stop before recovering an abandoned planner creates a durable cancelled owner',{timeout:10000},async t=>{
  const {root,coordinator}=await fixture(t,async()=>assert.fail('a stopped abandoned planner must not start a request'));
  await mkdir(path.join(root,'.task-tree-runs'),{recursive:true});
  await writeFile(path.join(root,'.task-tree-runs','abandoned.json'),JSON.stringify({id:'abandoned',status:'planning',jobs:[],events:[]}));
  assert.equal((await coordinator.stop('abandoned')).status,'stopped');
  assert.equal((await coordinator.get('abandoned')).status,'stopped');
  const saved=JSON.parse(await readFile(path.join(root,'.task-tree-runs','abandoned.json'),'utf8'));
  assert.equal(saved.stopRequested,true);
});

test('project-wide stop cancels independent runs, not only a parent-linked run',{timeout:10000},async t=>{
  let count=0;const ready=deferred();
  const {coordinator}=await fixture(t,options=>{
    if(++count===2)ready.resolve();
    return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}));
  });
  const a=await coordinator.start([job('a')]),b=await coordinator.start([job('b')]);
  await ready.promise;await coordinator.stopActive();
  assert.equal((await coordinator.wait(a.id)).status,'stopped');
  assert.equal((await coordinator.wait(b.id)).status,'stopped');
  await coordinator.drain();assert.equal(count,2);
});

test('startup recovery preserves stopping and paused intent, and excludes direct-owned runs',{timeout:10000},async t=>{
  const {root,coordinator}=await fixture(t,async()=>assert.fail('cancelled, paused and parent-owned tasks must not start'));
  await mkdir(path.join(root,'.task-tree-runs'),{recursive:true});
  for(const [id,status,stopRequested] of [['cancelled','stopping',true],['paused','paused',false],['owned','running',false]])
    await writeFile(path.join(root,'.task-tree-runs',id+'.json'),JSON.stringify({id,status,stopRequested,jobs:[],events:[]}));
  await coordinator.recoverInterrupted({ownedRunIds:new Set(['owned'])});
  for(const [id,status] of [['cancelled','stopped'],['paused','paused'],['owned','running']])
    assert.equal((await coordinator.snapshot(id)).status,status);
  const persisted=JSON.parse(await readFile(path.join(root,'.task-tree-runs','cancelled.json'),'utf8'));
  assert.equal(persisted.stopRequested,true);
});

test('service shutdown retains its actual reason instead of attributing it to a user Stop',{timeout:10000},async t=>{
 const started=deferred();let actual;
 const {root,coordinator}=await fixture(t,options=>{started.resolve();return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>{actual=options.signal.reason.message;reject(options.signal.reason);},{once:true}));});
 const run=await coordinator.start([job('active')]);await started.promise;
 await coordinator.stopActive(new DOMException('IDE服务正在关闭；执行已停止，已有成果保留','AbortError'));
 await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(actual,'IDE服务正在关闭；执行已停止，已有成果保留');
 const saved=JSON.parse(await readFile(path.join(root,'.task-tree-runs',run.id+'.json'),'utf8'));
 const event=saved.events.find(e=>e.type==='run_stop_requested');
 assert.equal(event.message,'IDE服务正在关闭；执行已停止，已有成果保留');
});

for(const paused of [false,true])test(`startup resumes dirty branches once and preserves completed siblings${paused?' and paused work':''}`,{timeout:10000},async t=>{
  let originalCalls=0,workerPath;
  const {root,workspace,coordinator}=await fixture(t,async options=>{
    originalCalls++;
    if(options.prompt.includes('Task id: completed'))return {status:'completed',output:'已完成'};
    workerPath=options.cwd;await writeFile(path.join(workerPath,'partial.txt'),'已完成前半段');
    return {status:'failed',error:{message:'模拟执行进程丢失'},output:'已有部分成果'};
  });
  const original=await coordinator.start([job('completed'),{...job('interrupted'),dependsOn:['completed']}]);
  await coordinator.wait(original.id);await coordinator.drain();
  assert.equal(originalCalls,2);
  const file=path.join(root,'.task-tree-runs',original.id+'.json');
  const state=JSON.parse(await readFile(file,'utf8'));
  state.status='running';state.error='';state.stopRequested=false;
  state.jobs.find(j=>j.taskId==='interrupted').status='running';
  if(paused)state.jobs.push({...job('paused'),status:'paused',pauseRequested:true});
  await writeFile(file,JSON.stringify(state));
  let resumed=0;
  const recovered=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
    resumed++;assert.match(options.prompt,/Task id: interrupted/);
    assert.equal(options.cwd,workerPath);
    assert.equal(await readFile(path.join(options.cwd,'partial.txt'),'utf8'),'已完成前半段');
    await writeFile(path.join(options.cwd,'final.txt'),'完成剩余部分');
    return {status:'completed',output:'续跑完成'};
  }});
  await Promise.all([recovered.recoverInterrupted(),recovered.recoverInterrupted()]);
  const result=await recovered.wait(original.id);await recovered.drain();
  assert.equal(resumed,1,'startup races must share one scheduler owner');
  assert.equal(result.jobs.find(j=>j.taskId==='completed').status,'completed');
  assert.equal(result.jobs.find(j=>j.taskId==='interrupted').status,'completed');
  if(paused)assert.equal(result.jobs.find(j=>j.taskId==='paused').status,'paused');
  else assert.equal(result.status,'accepted',result.error);
  assert.equal(await readFile(path.join(workerPath,'final.txt'),'utf8'),'完成剩余部分');
});
