import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';

test('missing historical evidence reaches the worker and can be replaced by real validation', {timeout:30000}, async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'input-investigation-'));let api;
  t.after(async()=>{await api?.drain();await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 修复实现\n- Problem: 修复实际行为\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'implementation.js'),'export const value = 1;\n');
  const missing='docs/evidence/baseline-reuse.json',calls=[];
  api=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];calls.push(id);
    if(id==='repair'){
      assert.match(options.prompt,/输入待调查/);
      assert.ok(options.prompt.includes(missing));
      assert.match(options.prompt,/不能伪造/);
      assert.equal(await readFile(path.join(options.cwd,'implementation.js'),'utf8'),'export const value = 1;\n');
      await assert.rejects(readFile(path.join(options.cwd,missing)),{code:'ENOENT'});
      await writeFile(path.join(options.cwd,'implementation.js'),'export const value = 2;\n');
      await mkdir(path.join(options.cwd,'docs/evidence'),{recursive:true});
      await writeFile(path.join(options.cwd,'docs/evidence/current-validation.json'),JSON.stringify({observed:2}));
    }else await writeFile(path.join(options.cwd,'sibling.txt'),'independent result');
    return {status:'completed',output:'完成实际修复与新验证，历史基线仍不存在'};
  },reviewTurn:async options=>{
    assert.equal(await readFile(path.join(options.cwd,'implementation.js'),'utf8'),'export const value = 2;\n');
    assert.deepEqual(JSON.parse(await readFile(path.join(options.cwd,'docs/evidence/current-validation.json'),'utf8')),{observed:2});
    await assert.rejects(readFile(path.join(options.cwd,missing)),{code:'ENOENT'});
    return {status:'completed',output:'{"verdict":"pass","reason":"已核对当前实现和新验证，不冒充历史证据"}'};
  }});
  const run=await api.start([{taskId:'repair',nodeId:'ROOT',instruction:'修复实现并重新验证；缺失历史报告不阻止新的验证',inputPaths:['implementation.js',missing]},
    {taskId:'sibling',nodeId:'ROOT',instruction:'保存独立结果'}],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
  const done=await api.wait(run.id);
  assert.equal(done.status,'accepted',done.error);
  assert.deepEqual(calls.slice().sort(),['repair','sibling']);
  assert.equal(done.jobs.find(j=>j.taskId==='repair').inputHandoff.status,'needs-investigation');
  assert.deepEqual(done.jobs.find(j=>j.taskId==='repair').inputHandoff.missingPaths,[missing]);
  assert.equal(await readFile(path.join(root,'sibling.txt'),'utf8'),'independent result');
});

for(const externalMissing of [false,true])test(`repair worker investigates missing input before ${externalMissing?'reporting an external blocker':'revalidating the implementation'}`, {timeout:30000}, async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'repair-input-investigation-'));let api;
  t.after(async()=>{await api?.drain();await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 返修\n- Problem: 完成真实修复\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let reviews=0,repairs=0;
  const missing=externalMissing?'intake/original.txt':'docs/evidence/old-baseline.json';
  api=createParallelCodexCoordinator({projectRoot:root,
    startTurn:async options=>{
      await writeFile(path.join(options.cwd,'analysis.md'),'needs validation');
      return {status:'completed',output:'已保存实现，等待验证'};
    },
    repairTurn:async options=>{
      repairs++;
      assert.match(options.prompt,/输入待调查|缺文件本身不证明需用户补充/);assert.ok(options.prompt.includes(missing));
      assert.ok(options.tools.some(tool=>tool.function?.name==='task_tree_delivery_blocked'));
      await assert.rejects(readFile(path.join(options.cwd,missing)),{code:'ENOENT'});
      if(externalMissing)return options.toolHandler('task_tree_delivery_blocked',{
        kind:'external-dependency',recovery:{condition:'原始用户记录可读取',action:'请补充原始用户记录，然后继续原分支'},reason:'未提供原始用户记录，不能推导其内容',
        evidence:['当前修复工作区读取 intake/original.txt 返回 ENOENT'],
        attempts:[{approach:'读取指定原始记录',result:'记录不存在，当前实现无法代替原始内容'}]
      });
      await writeFile(path.join(options.cwd,'analysis.md'),'fresh validation complete');
      return {status:'completed',output:'已重新验证当前实现，无需伪造旧报告'};
    },
    reviewTurn:async options=>{
      reviews++;
      if(reviews===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'验证尚未完成',
        issues:[{id:'validation',problem:'补齐真实验证',files:['analysis.md'],inputPaths:[missing],acceptanceCriteria:'验证当前实现'}],evidence:['当前报告未提供验证']})};
      assert.equal(await readFile(path.join(options.cwd,'analysis.md'),'utf8'),'fresh validation complete');
      return {status:'completed',output:'{"verdict":"pass","reason":"已核对修复后的真实验证"}'};
    }
  });
  const run=await api.start([{taskId:'repair-owner',nodeId:'ROOT',instruction:'完成实现和验证',writeSet:['analysis.md']}],
    {nodeId:'ROOT',incremental:true,finalReviewOnly:true});
  const done=await api.wait(run.id);await api.drain();
  assert.equal(repairs,1);
  assert.equal(done.status,externalMissing?'blocked':'accepted',done.error);
  assert.equal(reviews,externalMissing?1:2);
  assert.equal(done.reviewRepairs[0].status,externalMissing?'blocked':'completed');
});


test('real conflicting snapshots reach the original executor as investigation rather than a host failure', {timeout:30000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'input-conflict-consumer-'));let api;
 t.after(async()=>{await api?.drain();await rm(root,{recursive:true,force:true});});
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 完成交付\n- Problem: 交付结果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await writeFile(path.join(root,'.gitignore'),'corpus/\n');
 const {createGitWorkspaceManager}=await import('./parallel-worktree.js');
 const {captureReviewInputs}=await import('./review-input-materials.js');
 const source=path.join(root,'corpus');await mkdir(source);await writeFile(path.join(source,'input.txt'),'first');
 const one=await captureReviewInputs({sourceRoot:root,paths:['corpus']});
 await writeFile(path.join(source,'input.txt'),'second');
 const two=await captureReviewInputs({sourceRoot:root,paths:['corpus']});
 const workspace=createGitWorkspaceManager({projectRoot:root}),prepare=workspace.prepare.bind(workspace);
 workspace.prepare=async(...args)=>({...await prepare(...args),reviewInputs:[one,two]});
 let calls=0;
 api=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
  calls++;assert.match(options.prompt,/输入版本待调查/);assert.match(options.prompt,/宿主未覆盖或选择版本/);
  const state=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-review-input-state.json'),'utf8'));
  assert.deepEqual(state.conflicts.map(c=>c.path),['corpus/input.txt']);
  assert.equal(state.conflicts[0].manifestPaths.length,2);
  await assert.rejects(readFile(path.join(options.cwd,'corpus/input.txt')),{code:'ENOENT'});
  await writeFile(path.join(options.cwd,'result.txt'),'validated from current implementation; conflicting historical corpus not needed');
  return {status:'completed',output:'核对当前实现完成交付，冲突历史输入不影响本目标'};
 }});
 const run=await api.start([{taskId:'executor',nodeId:'ROOT',instruction:'核对当前实现交付结果',writeSet:['result.txt']}],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
 const done=await api.wait(run.id);
 assert.equal(done.status,'accepted',done.error);assert.equal(calls,1);
 assert.equal(done.jobs[0].inputHandoff.status,'needs-investigation');
 assert.ok(done.events.some(e=>e.type==='task_inputs_need_investigation'));
 assert.match(await readFile(path.join(root,'result.txt'),'utf8'),/validated/);
});
