import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {bindPlannerSourceNodes,createParallelCodexCoordinator} from './codex-coordinator.js';

test('new delivery topics use the real selected source without altering delivery targets',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'planner-source-binding-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 根\n## BENCH - 任务\n# GraphState\n- Current: BENCH\n- Next: BENCH\n# Edges\n');
  const jobs=[{taskId:'new',nodeId:'D1',instruction:'建立 D1 业务节点',deliverables:[{path:'task-tree.md',mode:'update',nodeIds:['D1']}]},
    {taskId:'existing',nodeId:'ROOT',instruction:'处理现有根节点'}];
  const result=await bindPlannerSourceNodes(root,'task-tree.md','BENCH',jobs);
  assert.deepEqual(result.jobs.map(j=>j.nodeId),['BENCH','ROOT']);
  assert.deepEqual(result.jobs[0].deliverables,jobs[0].deliverables);
  assert.equal(result.jobs[0].instruction,jobs[0].instruction);
  assert.deepEqual(result.repairs,[{taskId:'new',requestedNodeId:'D1',sourceNodeId:'BENCH'}]);
  assert.equal(jobs[0].nodeId,'D1');
  await assert.rejects(bindPlannerSourceNodes(root,'task-tree.md','BENCH',[{taskId:'typo',nodeId:'WRONG'}]),{code:'PARALLEL_PLAN_INVALID'});
  await assert.rejects(bindPlannerSourceNodes(root,'task-tree.md','MISSING',jobs),/来源.*MISSING/);
});

test('existing folded nodes stay bound and unrelated tree nodes are not borrowed',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'planner-linked-source-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,'subtrees'));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 根\n## BENCH - 任务\n- SubtreeFile: subtrees/bench.md\n# GraphState\n- Current: BENCH\n- Next: BENCH\n# Edges\n');
  await writeFile(path.join(root,'subtrees/bench.md'),'# LLM Task Graph\n## BENCH - 任务\n## CHILD - 已有子节点\n# GraphState\n- Current: BENCH\n- Next: CHILD\n# Edges\n');
  await writeFile(path.join(root,'other.md'),'# LLM Task Graph\n## ALIEN - 其它树\n# GraphState\n- Current: ALIEN\n- Next: ALIEN\n# Edges\n');
  const known={taskId:'known',nodeId:'CHILD'};
  const result=await bindPlannerSourceNodes(root,'task-tree.md','BENCH',[known]);
  assert.equal(result.jobs[0],known);assert.deepEqual(result.repairs,[]);
  await assert.rejects(bindPlannerSourceNodes(root,'task-tree.md','BENCH',[{taskId:'alien',nodeId:'ALIEN',deliverables:[{path:'other.md',mode:'update',nodeIds:['ALIEN']}]}]),{code:'PARALLEL_PLAN_INVALID'});
});

test('automatic planner binds new topic before workers are staged without another planning call',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'planner-source-entry-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 根\n## BENCH - 任务\n# GraphState\n- Current: BENCH\n- Next: BENCH\n# Edges\n');
  let calls=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,
    workspace:{async prepare(){throw Error('fixture-stop-after-source-binding');}},
    startTurn:async()=>{calls++;return {status:'completed',output:JSON.stringify({jobs:[{taskId:'new-topic',nodeId:'D1',instruction:'实现新业务并建立 D1 节点',deliverables:[{path:'task-tree.md',mode:'update',nodeIds:['D1']}]}]})};}});
  const run=await coordinator.plan({nodeId:'BENCH',objective:'实现新业务'});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(calls,1);assert.match(done.error,/fixture-stop-after-source-binding/);
  assert.equal(done.jobs[0].nodeId,'BENCH');
  assert.deepEqual(done.jobs[0].deliverables[0].nodeIds,['D1']);
  assert.ok(done.events.some(e=>e.type==='planner_source_binding_repaired'));
});
