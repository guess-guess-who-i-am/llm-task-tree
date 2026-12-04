import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

for(const incremental of [false,true])test(`real Git ${incremental?'incremental':'aggregate'} review skips narration-only repairs before accepting actual code`,{timeout:30000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'candidate-progress-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'candidate-progress-git-'));
  let coordinator;
  t.after(async()=>{await coordinator?.drain();await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 修复入口\n- Problem: 原入口输出2\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'app.mjs'),'export const value=0;\n');
  let reviews=0,repairs=0;
  coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{
      if(options.executionMode==='supervision')return {status:'completed',output:'无需干预'};
      await writeFile(path.join(options.cwd,'app.mjs'),'export const value=1;\n');
      await options.onAccepted?.({threadId:'progress-owner',turnId:'initial'});
      return {status:'completed',threadId:'progress-owner',output:'原初代码已落盘'};
    },
    repairTurn:async options=>{
      repairs++;
      if(repairs===3)await writeFile(path.join(options.cwd,'app.mjs'),'export const value=2;\n');
      return {status:'completed',output:JSON.stringify({event:'completed',evidence:`第${repairs}次返修说明`})};
    },
    reviewTurn:async options=>{
      reviews++;
      const fixed=(await readFile(path.join(options.cwd,'app.mjs'),'utf8')).includes('value=2');
      return {status:'completed',output:JSON.stringify(fixed?{verdict:'pass',reason:'实际入口已修复'}:{verdict:'failed',reason:'原入口错误',issues:[{id:'entry',problem:'app.mjs应输出2',files:['app.mjs'],acceptanceCriteria:'原入口输出2'}]})};
    }});
  const started=await coordinator.start([{taskId:'entry',nodeId:'ROOT',instruction:'完成app.mjs',deliverables:[{path:'app.mjs',mode:'update'}]}],{incremental,finalReviewOnly:true,objective:'原入口输出2'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(repairs,3);
  assert.equal(reviews,2,'only the rejected product and the actual fix need independent review');
  assert.deepEqual(done.reviewRepairs.map(item=>item.changedFiles),[[],[],['app.mjs']]);
  assert.equal(done.reviewRepairs.length,3,'no-progress attempts remain recoverable');
  assert.equal(await readFile(path.join(root,'app.mjs'),'utf8'),'export const value=2;\n');
});

for(const evidencePath of ['verification.txt','.task-tree-verification.txt','.task-tree-runs/verification.txt'])test(`aggregate review counts new test evidence ${evidencePath} even if the named implementation is unchanged`,{timeout:30000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'candidate-test-evidence-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'candidate-test-evidence-git-'));
  let coordinator;
  t.after(async()=>{await coordinator?.drain();await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 验证证据\n- Problem: 验证实际入口\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let reviews=0,repairs=0;
  coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{await writeFile(path.join(options.cwd,'app.mjs'),'console.log(42);\n');return {status:'completed',output:'入口已实现'};},
    repairTurn:async options=>{
      repairs++;assert.equal(repairs,1,'new test evidence must immediately reach a fresh checker');
      const {execFile}=await import('node:child_process');
      const {promisify}=await import('node:util');
      const evidence=await promisify(execFile)(process.execPath,['app.mjs'],{cwd:options.cwd});
      await mkdir(path.dirname(path.join(options.cwd,evidencePath)),{recursive:true});
      await writeFile(path.join(options.cwd,evidencePath),evidence.stdout);
      return {status:'completed',output:JSON.stringify({event:'completed',evidence:'实际入口运行通过，证据已保存'})};
    },
    reviewTurn:async options=>{
      reviews++;
      if(reviews===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'缺少必要的实测证据',issues:[{id:'verification',problem:'需实际运行 app.mjs 并保存验证结果',files:['app.mjs'],acceptanceCriteria:'verification.txt 为实际运行输出42'}]})};
      assert.equal(await readFile(path.join(options.cwd,'app.mjs'),'utf8'),'console.log(42);\n');
      assert.equal(await readFile(path.join(options.cwd,evidencePath),'utf8'),'42\n');
      return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'实际测试证据已核对'})};
    }});
  const started=await coordinator.start([{taskId:'entry',nodeId:'ROOT',instruction:'交付app.mjs及必要验证',writeSet:['app.mjs']}],{incremental:false,finalReviewOnly:true,objective:'交付已实际运行验证的入口'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(reviews,2);assert.equal(repairs,1);
  assert.deepEqual(done.reviewRepairs[0].changedFiles,[evidencePath]);
});

test('aggregate review preserves necessary answer corrections alongside a remaining file finding',{timeout:30000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'candidate-answer-progress-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'candidate-answer-progress-git-'));
  let coordinator;
  t.after(async()=>{await coordinator?.drain();await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 代码和答案\n- Problem: 修复入口并回答算术\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let reviews=0,repairs=0;
  coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
    startTurn:async options=>{await writeFile(path.join(options.cwd,'app.mjs'),'export const value=1;\n');return {status:'completed',output:'2+2=5'};},
    repairTurn:async options=>{
      repairs++;
      if(repairs===2)await writeFile(path.join(options.cwd,'app.mjs'),'export const value=2;\n');
      return {status:'completed',output:JSON.stringify({event:'completed',evidence:'2+2=4'})};
    },
    reviewTurn:async options=>{
      reviews++;
      if(reviews===3){assert.equal(await readFile(path.join(options.cwd,'app.mjs'),'utf8'),'export const value=2;\n');return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'代码与答案均正确'})};}
      const issues=[{id:'entry',problem:'app.mjs应输出2',files:['app.mjs']}];
      if(reviews===1)issues.push({id:'arithmetic',problem:'答案2+2应为4'});
      else {assert.match(options.prompt,/2\+2=4/);assert.equal(await readFile(path.join(options.cwd,'app.mjs'),'utf8'),'export const value=1;\n');}
      return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'仍有未修复问题',issues})};
    }});
  const started=await coordinator.start([{taskId:'entry',nodeId:'ROOT',instruction:'修复app.mjs并回答2+2',writeSet:['app.mjs']}],{incremental:false,finalReviewOnly:true,objective:'入口输出2，回答2+2'});
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(reviews,3);assert.equal(repairs,2);
  assert.deepEqual(done.reviewRepairs.map(item=>item.changedFiles),[[],['app.mjs']]);
});
