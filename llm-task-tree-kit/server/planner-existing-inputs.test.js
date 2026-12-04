import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {normalizeParallelPlan,createParallelCodexCoordinator} from './codex-coordinator.js';

const tree='# LLM Task Graph\n## ROOT - 并行读取\n- Problem: 使用既有输入\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
const jobs=()=>[
  {taskId:'source',nodeId:'ROOT',instruction:'更新现有来源',deliverables:[{path:'schema.json',mode:'update'}],dependsOn:[]},
  {taskId:'read',nodeId:'ROOT',instruction:'使用既有schema完成独立交付',inputPaths:['schema.json'],dependsOn:[]},
  {taskId:'new-result',nodeId:'ROOT',instruction:'等待来源更新后的schema',inputPaths:['schema.json'],dependsOn:['source'],dependencyReason:'需要上游更新后的字段，旧版本不满足本任务'}
];

test('planner normalization uses available inputs before inferring edges but keeps an explicit fresh-result dependency',()=>{
  const normalized=normalizeParallelPlan(JSON.stringify({jobs:jobs()}),tree,'',{availableInputPaths:['schema.json']});
  assert.deepEqual(normalized.jobs.map(job=>job.dependsOn),[[],[],['source']]);
  const missing=normalizeParallelPlan(JSON.stringify({jobs:jobs()}),tree);
  assert.deepEqual(missing.jobs.map(job=>job.dependsOn),[[],['source'],['source']]);
});

test('real automatic planning checks existing inputs before saving its runnable DAG',{timeout:15000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'planner-existing-inputs-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await writeFile(path.join(root,'schema.json'),'{}');
  let calls=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,
    workspace:{async prepare(){throw new Error('fixture-stop-after-planning');}},
    startTurn:async()=>{calls++;return {status:'completed',output:JSON.stringify({jobs:jobs()})};}
  });
  const started=await coordinator.plan({nodeId:'ROOT',objective:'按接口并行交付'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(calls,1);assert.match(done.error,/fixture-stop-after-planning/);
  assert.deepEqual(done.jobs.map(job=>job.dependsOn),[[],[],['source']]);
});
