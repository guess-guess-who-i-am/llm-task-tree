import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

for(const archive of [false,true])test(`parallel final repair cannot count a new apology${archive?' with host-only archive':''} as a product fix`, {timeout:30000}, async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'parallel-no-product-progress-'));
 const tempRoot=await mkdtemp(path.join(os.tmpdir(),'parallel-no-product-state-'));
 t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 修复真实结果\n- Problem: 原入口返回42\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const controller=new AbortController();let repairs=0,reviews=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
  startTurn:async options=>{await writeFile(path.join(options.cwd,'result.txt'),'broken');await options.onAccepted?.({threadId:'original-owner',turnId:'first'});return {status:'completed',threadId:'original-owner',output:'保存了待修复结果'};},
  reviewTurn:async options=>{reviews++;const value=await readFile(path.join(options.cwd,'result.txt'),'utf8');return {status:'completed',output:JSON.stringify(value==='42'?{verdict:'pass',reason:'真实结果已为42'}:{verdict:'failed',reason:'真实结果仍错误',issues:[{id:'R',problem:'result.txt必须为42',files:['result.txt'],acceptanceCriteria:'实际文件内容42'}]})};},
  repairTurn:async options=>{
   assert.match(options.routingPrompt,/result.txt必须为42/);
   repairs++;if(repairs===2){assert.match(options.prompt,/没有新增有效结果/);await writeFile(path.join(options.cwd,'result.txt'),'42');}
   if(archive)await writeFile(path.join(options.cwd,'.task-tree-apology.json'),JSON.stringify({attempt:repairs}));
   return {status:'completed',output:`第${repairs}次说明，尚未修复`,structuredOutput:JSON.stringify({event:'completed',evidence:`第${repairs}次说明，尚未修复`})};
  }});
 const started=await coordinator.start([{taskId:'product',nodeId:'ROOT',instruction:'在result.txt交付42',deliverables:[{path:'result.txt',mode:'update'}],writeSet:['result.txt'],dependsOn:[]}],{signal:controller.signal,finalReviewOnly:true,incremental:true});
 const done=await coordinator.wait(started.id);await coordinator.drain();
 assert.equal(done.review?.verdict,'pass',done.error);
 assert.equal(repairs,2);assert.equal(reviews,2,'unchanged apology must not buy another checker');
 assert.equal(done.status,'accepted');assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'42');
});
