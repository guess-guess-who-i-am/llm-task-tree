import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,mkdir} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {deriveParallelGoal,addSourceTreeDeliveryJob,createParallelCodexCoordinator,buildWorkerPrompt} from './codex-coordinator.js';
import {readStoredRun} from './shared-context-storage.js';

const tree='# LLM Task Graph\n## HS_ROOT - 医院系统\n- Problem: 分析原有代码\n- Metrics: 每项功能定位代码\n# GraphState\n- Current: HS_ROOT\n- Next: HS_ROOT\n# Edges\n';

test('the latest request owns run acceptance while custom root goals remain background',()=>{
  const goal=deriveParallelGoal(tree,'按医生步骤重写需求，直接保存在节点内');
  assert.equal(goal.root,'分析原有代码');
  assert.equal(goal.success,'按医生步骤重写需求，直接保存在节点内');
  assert.equal(deriveParallelGoal(tree).success,'每项功能定位代码');
});

test('manual parallel workers receive the same current objective as the run and checker',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'run-goal-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await mkdir(path.join(root,'.task-tree-runs'));
  for(const [id,source,node] of [['same','task-tree.md','HS_ROOT'],['other-tree','trees/people.md','HS_ROOT'],['other-node','task-tree.md','OTHER']]){
    await writeFile(path.join(root,'.task-tree-runs',id+'.json'),JSON.stringify({id,status:'accepted',sourceTree:{path:source},sourceSelection:{nodeId:node},
      goal:{immediate:id+'-goal',stageNodeId:node},jobs:[],createdAt:'2026-01-01T00:00:00Z'}));
  }
  let observed;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    observed=options.prompt;return {status:'completed',output:'已按要求说明'};
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","goalSatisfied":true,"reason":"满足最新要求","evidence":["最新用户要求已按分工解释"]}'})});
  const run=await coordinator.start([{taskId:'doctor',nodeId:'HS_ROOT',instruction:'解释医生需求'}],{objective:'不列源码，直接解释医生每一步的需求',nodeId:'HS_ROOT'});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.match(observed,/本轮目标：不列源码，直接解释医生每一步的需求/);
  assert.match(observed,/本轮完成依据：见上方本轮目标（全部要求仍是完成依据）/);
  assert.equal(done.review.goalSatisfied,true);
  assert.equal((await readStoredRun(path.join(root,'.task-tree-runs',run.id+'.json'))).review.goalSatisfied,true);
  assert.match(observed,/same-goal/);
  assert.doesNotMatch(observed,/other-tree-goal|other-node-goal/,'unrelated tree/node history is not current guidance');
});

test('a terminal delivery owner performs its own source-node update without another Agent',()=>{
  const jobs=[{taskId:'a',nodeId:'HS_ROOT',instruction:'分析接口',dependsOn:[],deliverables:[]},
    {taskId:'b',nodeId:'HS_ROOT',instruction:'完成最终需求树',dependsOn:['a'],deliverables:[{path:'trees/requirements.md',mode:'update',nodeIds:['REQ']}]}];
  const result=addSourceTreeDeliveryJob(jobs,{tree:{id:'hospital',path:'task-tree.md'},nodeId:'HS_ROOT',objective:'完成需求树'});
  assert.equal(result.length,2);
  assert.equal(result[1].taskId,'b');
  assert.deepEqual(result[1].dependsOn,['a']);
  assert.ok(result[1].deliverables.some(d=>d.path==='task-tree.md'&&d.nodeIds.includes('HS_ROOT')));
  assert.match(result[1].instruction,/treeId=hospital/);
  assert.equal(jobs[1].deliverables.length,1,'do not mutate the submitted plan');
});

test('retained failed runs replace obsolete acceptance before continuing without replaying completed workers',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'retained-run-goal-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await mkdir(path.join(root,'.task-tree-runs'));
  const id='retained';
  await writeFile(path.join(root,'.task-tree-runs',id+'.json'),JSON.stringify({id,status:'failed',objective:'直接解释医生步骤，不列源码',
    sourceTree:{id:'method',path:'task-tree.md'},sourceSelection:{nodeId:'HS_ROOT'},
    goal:{immediate:'直接解释医生步骤，不列源码',success:'每项功能定位代码',history:[]},
    jobs:[{taskId:'done',nodeId:'HS_ROOT',status:'completed',branchContext:'原已完成工作'},
      {taskId:'todo',nodeId:'HS_ROOT',status:'failed',instruction:'继续未完成需求',branchContext:'旧目标'}],events:[]}));
  const coordinator=createParallelCodexCoordinator({projectRoot:root});
  await coordinator.get(id);
  const persisted=await readStoredRun(path.join(root,'.task-tree-runs',id+'.json'));
  assert.equal(persisted.goal.success,persisted.objective);
  assert.match(persisted.jobs[1].branchContext,/本轮目标：直接解释医生步骤，不列源码/);
  assert.match(persisted.jobs[1].branchContext,/本轮完成依据：见上方本轮目标（全部要求仍是完成依据）/);
  assert.equal(persisted.jobs[0].branchContext,'原已完成工作');
  assert.equal(persisted.status,'failed','reading a failed run must not automatically restart business work');
});

test('independent terminal branches still need a truthful source summary after their actual results',()=>{
  const result=addSourceTreeDeliveryJob([{taskId:'a',nodeId:'HS_ROOT',instruction:'分析接口',dependsOn:[]},
    {taskId:'b',nodeId:'HS_ROOT',instruction:'分析药房',dependsOn:[]}],{tree:{id:'hospital',path:'task-tree.md'},nodeId:'HS_ROOT'});
  assert.equal(result.length,3);
  assert.deepEqual(result[2].dependsOn,['a','b']);
});

test('a terminal implementation owner receives integrated dependency results without becoming summary-only',()=>{
  const prompt=buildWorkerPrompt({taskId:'b',nodeId:'ROOT',sourceTreePath:'task-tree.md',sourceTreeId:'method',
    instruction:'实现最终选择接口，并回写来源节点',dependsOn:['a'],writeSet:[]},'',[],{jobs:[
    {taskId:'a',status:'completed',output:'目录实测18/20；尚未验证长期质量。',appliedFiles:['experiments.md']},
    {taskId:'other',status:'completed',output:'不要携带无关结果'}]});
  assert.match(prompt,/目录实测18\/20；尚未验证长期质量/);
  assert.match(prompt,/experiments.md/);
  assert.doesNotMatch(prompt,/不要携带无关结果/);
  assert.match(prompt,/先完成下方 Task/);
  assert.doesNotMatch(prompt,/你的任务是把这些真实结果提炼到指定来源节点/);
});
