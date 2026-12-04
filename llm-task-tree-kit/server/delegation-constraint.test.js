import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {scopeRepairIssues} from './repair-task-context.js';
import * as errors from './execution-error.js';

test('nested repair context preserves the defect once instead of copying every ancestor instruction',()=>{
 const original={id:'R',problem:'预算预检在模型调用前误拒绝',acceptanceCriteria:'实际原入口通过'};
 let issues=[original];
 for(let i=0;i<6;i++)issues=scopeRepairIssues({instruction:`第${i}层仅修复计量`,acceptanceCriteria:['保持固定总预算']},issues);
 assert.equal(issues[0].problem,original.problem);
 assert.equal(issues[0].parentAcceptanceReference,original.acceptanceCriteria);
 assert.equal(issues[0].acceptanceCriteria,'保持固定总预算');
});

test('execution error rendering does not multiply an already carried diagnostic code',()=>{
 assert.equal(typeof errors.executionErrorMessage,'function');
 let error={message:'真实预算问题',code:'DELIVERY_BLOCKED'};
 for(let i=0;i<5;i++)error={message:errors.executionErrorMessage(new Error(error.message,{cause:error})),code:error.code};
 assert.equal(error.message,'真实预算问题（DELIVERY_BLOCKED）');
 assert.equal(errors.executionErrorMessage(new Error('连接失败',{cause:{code:'ECONNRESET'}})),'连接失败（ECONNRESET）');
});

for(const kind of ['delegation-constraint','external-dependency'])test(`repair blocker ${kind} ${kind==='delegation-constraint'?'returns to its owner and can finish':'preserves the real external boundary'}`, {timeout:30000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'delegation-constraint-'));
 const tempRoot=await mkdtemp(path.join(os.tmpdir(),'delegation-constraint-git-'));
 let coordinator,childCalls=0,parentCalls=0,reviews=0;
 t.after(async()=>{await coordinator?.drain();await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 用户入口\n- Problem: 修好预算检查并保留资料\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await writeFile(path.join(root,'runner.txt'),'broken');
 coordinator=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
  startTurn:async o=>{await writeFile(path.join(o.cwd,'notes.txt'),'已有成果');return {status:'completed',output:'已有成果已保存'};},
  repairTurn:async o=>{
   if(o.prompt.includes('本子分支只执行：诊断冻结范围')){
    childCalls++;
    if(kind==='delegation-constraint')await assert.rejects(o.toolHandler('task_tree_delivery_blocked',{
     kind,reason:'仅声称受限',evidence:['真实原因尚需定位']}),/constraint及requestedChange/);
    return o.toolHandler('task_tree_delivery_blocked',{kind,reason:kind==='delegation-constraint'?'当前子任务禁止修改首个失败处':'用户明确禁止修改首个失败处',
     constraint:'本次分工要求runner不可改',requestedChange:'由父执行者核对用户授权后修复runner，保留旧实验',
     // An external blocker must hand over who can restore it; the schema requires it.
     ...(kind==='external-dependency'?{recovery:{condition:'runner.txt 恢复为可写且用户解除该文件的修改禁令',action:'由用户确认授权后由父执行者修改 runner.txt'}}:{}),
     evidence:['runner.txt实际为broken；服务可用']});
   }
   if(o.prompt.includes('本子分支只执行：保存独立资料')){
    childCalls++;await writeFile(path.join(o.cwd,'reference.txt'),'有效资料');
    return {status:'completed',output:'资料已交付'};
   }
   parentCalls++;
   const receipt=await o.toolHandler('task_tree_split_work',{jobs:[
    {taskId:'diagnosis',title:'诊断',instruction:'诊断冻结范围',acceptanceCriteria:['定位计量问题']},
    {taskId:'reference',title:'资料',instruction:'保存独立资料',deliverables:[{path:'reference.txt',mode:'present'}],acceptanceCriteria:['资料存在']}
   ]});
   assert.equal(kind,'delegation-constraint','a real external blocker must not silently become permission');
   assert.equal(receipt.ok,false);
   assert.equal(receipt.code,'DELEGATION_CONSTRAINT');
   assert.equal(receipt.deliveryBlocker.constraint,'本次分工要求runner不可改');
   assert.match(receipt.recovery,/用户|上层/);
   assert.equal(await readFile(path.join(o.cwd,'reference.txt'),'utf8'),'有效资料');
   await writeFile(path.join(o.cwd,'runner.txt'),'fixed');
   assert.ok(o.completionGuard,'parent retains its completion guard after failed subdivision');
   return {status:'completed',output:JSON.stringify({event:'completed',evidence:'父执行者已修复入口并复用资料'})};
  },
  reviewTurn:async o=>{
   reviews++;
   const fixed=await readFile(path.join(o.cwd,'runner.txt'),'utf8')==='fixed';
   return {status:'completed',output:JSON.stringify(fixed?{verdict:'pass',reason:'实际产物已核对'}:
    {verdict:'failed',reason:'入口未修',issues:[{id:'R',problem:'修复真实runner入口',files:['runner.txt'],acceptanceCriteria:'runner为fixed'}]})};
  }
 });
 const run=await coordinator.start([{taskId:'implementation',nodeId:'ROOT',instruction:'修复入口'}],{incremental:true,finalReviewOnly:true,objective:'修复入口，保留已有成果'});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,kind==='delegation-constraint'?'accepted':'blocked',done.error);
 assert.equal(await readFile(path.join(root,'runner.txt'),'utf8'),kind==='delegation-constraint'?'fixed':'broken');
 if(kind==='delegation-constraint')assert.equal(await readFile(path.join(root,'reference.txt'),'utf8'),'有效资料');
 assert.equal(parentCalls,1);assert.equal(childCalls,2);assert.equal(reviews,kind==='delegation-constraint'?2:1);
 assert.ok(done.reviewRepairs.some(r=>r.status==='blocked'&&r.deliveryBlocker?.kind===kind));
});
