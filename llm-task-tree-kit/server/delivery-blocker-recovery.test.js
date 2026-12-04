import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {coordinationEvidence,stageCoordinationEvidence} from './execution-coordination.js';

const recovery={condition:'目标账号的收藏页面已打开并可读取',action:'在微信中打开目标账号的“赞和收藏”页面，然后在原分支回复继续'};
const blocker={kind:'external-dependency',reason:'当前可读来源没有收藏归属',evidence:['实际页面查询无文章上下文；导出确认收藏0条，非真实空列表'],recovery};
async function fixture(t,startTurn){
  const root=await mkdtemp(path.join(os.tmpdir(),'blocker-recovery-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 收藏导出\n- Problem: 导出真实收藏\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const workspace={async seedWorkerBaseline(cwd,base,files){await Promise.all(files.map(file=>readFile(path.join(cwd,file))));return {commit:base};},
    async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},
    async createWorker(){return root;},async resumePersistentWorker(){return root;},async resumeWorker(){},
    async inspectChanges(){return {changedFiles:[],violations:[]};},async removeWorker(){},async commit(){return 'commit';},
    async integrate(){},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async accept(){return {appliedFiles:[]};},async cleanup(){}};
  return {root,coordinator:createParallelCodexCoordinator({projectRoot:root,workspace,startTurn})};
}

test('external blocker returns actionable recovery through persistence, progress and review handoff',async t=>{
  let calls=0;
  const {root,coordinator}=await fixture(t,async options=>{
    calls++;
    const {recovery:ignored,...incomplete}=blocker;
    await assert.rejects(options.toolHandler('task_tree_delivery_blocked',incomplete),error=>!error.code&&/recovery/.test(error.message),'an incomplete handoff is a correctable tool error, not termination');
    await options.toolHandler('task_tree_delivery_blocked',blocker);
  });
  const started=await coordinator.start([{taskId:'export',nodeId:'ROOT',instruction:'导出真实收藏',dependsOn:[]}],{incremental:true,finalReviewOnly:true,ensureSourceTreeDelivery:false});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'blocked');assert.equal(calls,1,'do not retry an unchanged external condition');
  assert.match(done.error,/在微信中打开目标账号/);
  const disk=JSON.parse(await readFile(path.join(root,'.task-tree-runs',started.id+'.json'),'utf8'));
  assert.deepEqual(disk.jobs[0].deliveryBlocker.recovery,recovery);
  const progress=await coordinator.snapshot(started.id,{view:'progress'});
  assert.deepEqual(progress.jobs[0].deliveryBlocker.recovery,recovery);
  const receipt=coordinationEvidence(disk);
  assert.deepEqual(receipt.jobs[0].deliveryBlocker.recovery,recovery);
  await stageCoordinationEvidence(root,receipt);
  const overview=JSON.parse(await readFile(path.join(root,'.task-tree-runs/coordination-evidence.json'),'utf8'));
  assert.deepEqual(overview.jobs[0].deliveryBlocker.recovery,recovery);
});

test('explicit resume reuses saved work and clears the current blocker without replaying completed siblings',async t=>{
  const calls=new Map();let coordinator,priorPath;
  ({coordinator}=await fixture(t,async options=>{
    const task=options.prompt.match(/^Task id: (.+)$/m)[1];
    const count=(calls.get(task)||0)+1;calls.set(task,count);
    await options.onAccepted?.({threadId:`deepseek-${task}`,turnId:`turn-${count}`});
    if(task==='export'&&count===1){priorPath=options.cwd;await writeFile(path.join(options.cwd,'saved-product.txt'),'已完成的解析成果');await options.toolHandler('task_tree_delivery_blocked',blocker);}
    if(task==='export'){
      assert.equal(options.cwd,priorPath);
      assert.equal(await readFile(path.join(options.cwd,'saved-product.txt'),'utf8'),'已完成的解析成果');
      const live=await coordinator.snapshot(options.runId||started.id,{view:'progress'});
      assert.equal(live.jobs.find(job=>job.taskId==='export').deliveryBlocker,undefined,'old blocker must not describe the running attempt');
    }
    return {status:'completed',threadId:`deepseek-${task}`,output:'已完成真实成果'};
  }));
  const started=await coordinator.start(['sibling','export'].map(taskId=>({taskId,nodeId:'ROOT',instruction:taskId==='export'?'导出真实收藏文章':'实现独立的正文解析器',dependsOn:[]})),{incremental:true,finalReviewOnly:true,ensureSourceTreeDelivery:false});
  assert.equal((await coordinator.wait(started.id)).status,'blocked');await coordinator.drain();
  await coordinator.resume(started.id,{taskIds:['export']});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(calls.get('sibling'),1);assert.equal(calls.get('export'),2);
  assert.equal(done.jobs.find(job=>job.taskId==='export').deliveryBlocker,undefined);
  assert.equal(done.events.filter(event=>event.type==='worker_delivery_blocked').length,1,'original evidence remains in the existing event archive');
});

test('blocked screen shows the recovery action directly and ignores historical blockers on active branches',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const fn=source.slice(source.indexOf('function directRunVisibleError('),source.indexOf('\nfunction directRunEventsHtml('));
  const ui=vm.createContext({});vm.runInContext(fn,ui);
  const run={status:'blocked',error:'技术调查长回执',parallel:{jobs:[{taskId:'export',status:'blocked',deliveryBlocker:blocker},{taskId:'old',status:'running',deliveryBlocker:{...blocker,recovery:{condition:'旧条件',action:'不要显示旧操作'}}}]}};
  const text=ui.directRunVisibleError(run);
  assert.match(text,/在微信中打开目标账号/);assert.match(text,/目标账号的收藏页面已打开并可读取/);
  assert.doesNotMatch(text,/不要显示旧操作|补齐条件后可留空/);
  assert.equal(ui.directRunVisibleError({...run,status:'running'}),'');
});
