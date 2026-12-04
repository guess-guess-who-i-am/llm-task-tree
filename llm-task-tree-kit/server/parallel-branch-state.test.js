import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {recordParallelBranchResults} from './parallel-branch-tree.js';
import {parseTreeNodeFields} from './tree-quality.js';

test('host branch index distinguishes implemented pending acceptance from failed and accepted',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'parallel-state-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file='index.md';
  await writeFile(path.join(root,file),'# LLM Task Graph\n## P_run - 本轮\n- Completion: 进行中\n## worker - 分支\n- Completion: 未开始\n# GraphState\n- Current: P_run\n- Next: P_run\n# Edges\n');
  const run={id:'run',status:'checking',finalReviewOnly:true,branchTree:{path:file},jobs:[{executionNodeId:'worker',status:'completed',acceptanceStatus:'pending'}]};
  const fields=async()=>Object.fromEntries(parseTreeNodeFields(await readFile(path.join(root,file),'utf8')).map(node=>[node.id,node.fields]));
  await recordParallelBranchResults(root,run);
  let current=await fields();
  assert.equal(current.worker.Completion,'进行中');assert.match(current.worker.CurrentResult,/已实施.*待.*验收/);
  assert.equal(current.P_run.Completion,'进行中');assert.match(current.P_run.CurrentResult,/待.*验收/);
  run.status='accepted';run.review={verdict:'pass'};await recordParallelBranchResults(root,run);
  current=await fields();assert.equal(current.worker.Completion,'已完成');assert.equal(current.P_run.Completion,'已完成');
  run.status='failed';run.review={verdict:'failed'};await recordParallelBranchResults(root,run);
  current=await fields();assert.equal(current.worker.Completion,'进行中');assert.match(current.worker.CurrentResult,/成果已保留/);assert.equal(current.P_run.Completion,'需重做');
});

test('original workload estimates survive both worker task files and the shared plan unchanged',async t=>{
 const {materializeParallelBranches}=await import('./parallel-branch-tree.js');
 const root=await mkdtemp(path.join(os.tmpdir(),'parallel-estimate-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 项目\n- Problem: 完成交付\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const job={taskId:'a',nodeId:'ROOT',title:'独立完整成果',instruction:'实现并验证',workEstimate:'自估13：实现8、边界验证5；非实测',inputPaths:['requirements/a.md'],dependsOn:[],writeSet:[]};
 const run={id:'estimate-run',objective:'完整交付',sourceTree:{id:'method',path:'task-tree.md'},jobs:[job]};
 await materializeParallelBranches(root,run);
 const task=JSON.parse(await readFile(path.join(root,job.taskFile),'utf8'));
 const plan=JSON.parse(await readFile(path.join(root,run.branchTree.planPath),'utf8'));
 assert.equal(task.workEstimate,job.workEstimate);assert.equal(plan.jobs[0].workEstimate,job.workEstimate);
 assert.deepEqual(plan.jobs[0].inputPaths,job.inputPaths);
});


test('failed execution updates its index without rewriting the unmerged worker tree or manufacturing resume conflicts',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'parallel-failed-owner-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const index='# LLM Task Graph\n## P_run - 本轮\n## worker - 分支\n# GraphState\n- Current: P_run\n- Next: P_run\n# Edges\n';
 const subtree='# LLM Task Graph\n## worker - 分支\n- Completion: 未开始\n- CurrentResult: 尚未执行，结果待工作分支完成后合入。\n# GraphState\n- Current: worker\n- Next: worker\n# Edges\n';
 await writeFile(path.join(root,'index.md'),index);await writeFile(path.join(root,'worker.md'),subtree);
 const run={id:'run',status:'failed',branchTree:{path:'index.md'},jobs:[{taskId:'a',executionNodeId:'worker',subtreeFile:'worker.md',status:'failed'}]};
 await recordParallelBranchResults(root,run);
 assert.equal(await readFile(path.join(root,'worker.md'),'utf8'),subtree);
 assert.match(await readFile(path.join(root,'index.md'),'utf8'),/未获验收/);
 run.jobs[0].status='completed';run.jobs[0].workerCompleted=true;
 await recordParallelBranchResults(root,run);
 assert.equal(await readFile(path.join(root,'worker.md'),'utf8'),subtree,'an overall failed run must not overwrite a successful preserved branch either');
});
