import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecutionReassessment} from './execution-reassessment.js';
import {NODE_EXECUTION_TOOL} from './adaptive-node-execution.js';
import {validateParallelJobs,assignParallelDraftContexts,createParallelCodexCoordinator} from './codex-coordinator.js';

import {mkdtemp,writeFile,mkdir,readFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager} from './parallel-worktree.js';

const failure=(message,extra={})=>Object.assign(new Error(message),{
  code:'DELEGATION_PREPARATION_FAILED',stage:'delegation-start',...extra});

test('preparation advice uses the current cause without imposing a retry-count failure',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL]);
  policy.delegationFailed(failure('temporary source read failed'));
  for(let attempt=0;attempt<4;attempt++){
    assert.doesNotThrow(()=>policy.delegationFailed(failure('different worktree operation failed')));
    const hint=policy.request();
    assert.match(hint.message,/different worktree operation failed/);
    assert.doesNotMatch(hint.message,/temporary source read failed/);
    assert.equal(hint.exclusive,false);assert.equal(hint.toolChoice,'auto');
  }
});

test('fresh workspace failures preserve the actual path and keep repair tools available',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL]);
  policy.delegationFailed(failure('cannot read /tmp/worker-a/input',{workspacePath:'/tmp/worker-a'}));
  assert.doesNotThrow(()=>policy.delegationFailed(failure('cannot read /tmp/worker-b/input',{workspacePath:'/tmp/worker-b'})));
  const hint=policy.request();
  assert.match(hint.message,/cannot read \/tmp\/worker-b\/input/);
  assert.equal(hint.exclusive,false);assert.equal(hint.tools,undefined);
});

for(const graph of [
  {a:[],b:[],c:[],d:[],e:[],f:[],g:[],h:[],i:[],j:[],k:[],profileA:['a','b','c'],profileB:['d','e'],profileC:['f','g'],integrate:['profileA','profileB','profileC','h','i','j','k']},
  {pipeline:[],ui:[],integration:['pipeline','ui'],verification:['integration']}
])test(`saved ${Object.keys(graph).length}-task fan-out/fan-in plan stays acyclic through repeated context assignment`,()=>{
  let jobs=Object.entries(graph).map(([taskId,dependsOn])=>({taskId,nodeId:'ROOT',title:'交付 '+taskId,
    instruction:'实现本支独立业务成果 '+taskId,dependsOn,deliverables:[{path:`results/${taskId}.md`,mode:'update'}]}));
  for(let i=0;i<4;i++){
    jobs=validateParallelJobs(assignParallelDraftContexts(jobs));
    assert.deepEqual(Object.fromEntries(jobs.map(job=>[job.taskId,job.dependsOn])),graph);
  }
});


test('a recovered multi-stage plan dispatches, consumes merged dependencies and delivers through real Git',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'delegation-recovered-dag-'));
  const stateRoot=await mkdtemp(path.join(os.tmpdir(),'delegation-recovered-state-'));
  t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(stateRoot,{recursive:true,force:true});});
  const git=args=>promisify(execFile)('git',args,{cwd:root});
  await git(['init','--quiet']);await git(['config','user.name','Regression']);await git(['config','user.email','test@example.invalid']);
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 续跑验证\n- Problem: 完成各分支交付\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await git(['add','task-tree.md']);await git(['commit','-qm','fixture']);
  const graph={pipeline:[],ui:[],integration:['pipeline','ui'],verification:['integration']};
  const seen=[];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,
    workspace:createGitWorkspaceManager({projectRoot:root,tempRoot:stateRoot}),
    startTurn:async options=>{
      const id=options.prompt.match(/Task id: ([^\n]+)/)?.[1];assert.ok(graph[id]);seen.push(id);
      for(const dep of graph[id])assert.equal(await readFile(path.join(options.cwd,`results/${dep}.md`),'utf8'),dep);
      await mkdir(path.join(options.cwd,'results'),{recursive:true});
      await writeFile(path.join(options.cwd,`results/${id}.md`),id);
      return {status:'completed',threadId:`deepseek-fixture-${id}`,output:'完成本支交付'};
    },reviewTurn:async options=>{
      for(const id of Object.keys(graph))assert.equal(await readFile(path.join(options.cwd,`results/${id}.md`),'utf8'),id);
      return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'独立产物和依赖输入均已落盘',evidence:['四个分支产物完整']})};
    }});
  const run=await coordinator.start(Object.entries(graph).map(([taskId,dependsOn])=>({taskId,nodeId:'ROOT',
    instruction:'实现独立业务成果 '+taskId,dependsOn,deliverables:[{path:`results/${taskId}.md`,mode:'update'}]})),
    {incremental:true,finalReviewOnly:true,nodeId:'ROOT'});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(seen.length,4);assert.equal(new Set(seen).size,4);
  for(const id of Object.keys(graph))assert.equal(await readFile(path.join(root,`results/${id}.md`),'utf8'),id);
});


test('a nonexistent planned node is correctable input feedback before any checkout or worker',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'delegation-invalid-node-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 校验节点\n- Problem: 完成独立任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const coordinator=createParallelCodexCoordinator({projectRoot:root,
    workspace:{async prepare(){assert.fail('invalid plan must not checkout');}},
    startTurn:async()=>assert.fail('invalid plan must not request a model')});
  await assert.rejects(coordinator.start([{taskId:'a',nodeId:'MISSING',instruction:'实现业务成果甲'},
    {taskId:'b',nodeId:'ROOT',instruction:'实现业务成果乙'}],{incremental:true,nodeId:'ROOT'}),error=>{
    assert.equal(error.code,'PARALLEL_PLAN_INVALID');
    assert.match(error.message,/不存在的节点/);return true;
  });
});
