import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {patchNodeFields} from './tree-node-patch.js';

test('incremental delivery does not create an unused outer candidate checkout',{timeout:30000},async t=>{
 for(const finalReviewOnly of [true,false]){
  const root=await mkdtemp(path.join(os.tmpdir(),'delivery-no-wrapper-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 真实交付\n- Problem: 合并两个独立成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const workspace=createGitWorkspaceManager({projectRoot:root}),outer=[];
  const createWorker=workspace.createWorker.bind(workspace);
  workspace.createWorker=async(runId,taskId,...rest)=>{
   if(taskId.startsWith('candidate-'))outer.push(taskId);
   return createWorker(runId,taskId,...rest);
  };
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,
   startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];
    await writeFile(path.join(options.cwd,id+'.txt'),id);
    return {status:'completed',output:'实际成果已落盘'};
   },reviewTurn:async()=>({status:'completed',output:JSON.stringify({verdict:'pass',reason:'成果实际存在'})})});
  const run=await coordinator.start(['a','b'].map(taskId=>({taskId,nodeId:'ROOT',instruction:'交付'+taskId,deliverables:[{path:taskId+'.txt',mode:'update'}]})),{nodeId:'ROOT',incremental:true,finalReviewOnly,ensureSourceTreeDelivery:false});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  for(const id of ['a','b'])assert.equal(await readFile(path.join(root,id+'.txt'),'utf8'),id);
  assert.deepEqual(outer,[],'finish owns its real candidate; a caller-only checkout is unused');
 }
});

test('delivery failure during the serial tail reaches supervision and launches overlapping repairs with one release successor',{timeout:30000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'continuous-parallel-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 实际交付\n- Problem: 登录、财务与页面均可用\n- CurrentResult: 初始开发中\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const workspace=createGitWorkspaceManager({projectRoot:root});
 const hold=setInterval(()=>{},1000);t.after(()=>clearInterval(hold));
 const guided=Promise.withResolvers(),both=Promise.withResolvers();t.after(()=>{guided.resolve();both.resolve();});
 const intervals=[],called=[];let active=0,reviews=0,sent=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,
  supervisorTurn:async options=>{
   if(!options.prompt.includes('财务接口失败'))return {status:'completed',output:'尚无需要调整的剩余任务证据'};
   if(!sent++)await options.toolHandler('task_tree_coordinate',{reason:'新阶段有两个独立返修，已有发布owner需交棒剩余工作',messages:[{taskId:'release',key:'tail-split',content:'拆分财务修复与页面修复，显式安排消费二者成果的唯一发布后继；复用登录成果。'}]});
   guided.resolve();return {status:'completed',output:'已指导原执行者并行返修'};
  },
  startTurn:async options=>{
   const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];called.push(id);
   await options.onAccepted?.({threadId:`test-${id}`,turnId:id});
   if(id==='release'){
    assert.equal(await readFile(path.join(options.cwd,'login.txt'),'utf8'),'完成');
    const file=path.join(options.cwd,'task-tree.md'),before=await readFile(file,'utf8'),after='登录通过，财务接口失败且页面有独立修正，尚未完成';
    await writeFile(file,patchNodeFields(before,'ROOT',{CurrentResult:after}).markdown);
    options.onNotification({method:'tool/completed',params:{toolCallId:'goal',toolName:'task_tree_write',result:{ok:true,file:'task-tree.md',receiptVerification:{readBack:true},changes:[{kind:'node-field',nodeId:'ROOT',field:'CurrentResult',before:'初始开发中',after}]}}});
    // A normal tree update is deliberately coalesced by the production observer.
    // Emulate the actual delivery guard's failure event for this urgent repair;
    // do not depend on the old assumption that every save buys immediate review.
    options.onNotification({method:'execution/delivery',params:{status:'missing',issues:[{path:'finance.txt',reason:'真实财务接口仍失败'}]}});
    await guided.promise;
    assert.match(JSON.stringify(await options.beforeModelRequest()),/唯一发布后继/,'guidance reaches the existing worker session');
    const result=await options.toolHandler('task_tree_split_work',{reason:'两个真实独立缺口及唯一发布后继',jobs:[
     {taskId:'api',title:'财务修复',instruction:'恢复真实财务列表加载及其测试',deliverables:[{path:'finance.txt',mode:'update'}]},
     {taskId:'layout',title:'页面修正',instruction:'修正页面布局并验证',deliverables:[{path:'layout.txt',mode:'update'}]},
     {taskId:'publish',title:'最终发布',instruction:'消费财务与页面修复，复用登录成果后唯一发布',dependsOn:['api','layout'],inputPaths:['finance.txt','layout.txt'],deliverables:[{path:'release.txt',mode:'update'}]}
    ]});assert.equal(result.hostCompletion.status,'completed');return {status:'completed',output:result.hostCompletion.output};
   }
   if(['release.api','release.layout'].includes(id)){
    const interval={id,start:performance.now()};intervals.push(interval);if(++active===2)both.resolve();await both.promise;
    await writeFile(path.join(options.cwd,id.endsWith('.api')?'finance.txt':'layout.txt'),'修复且已验证');active--;interval.end=performance.now();
   }else if(id==='release.publish'){
    for(const file of ['finance.txt','layout.txt'])assert.equal(await readFile(path.join(options.cwd,file),'utf8'),'修复且已验证');
    assert.equal(await readFile(path.join(options.cwd,'login.txt'),'utf8'),'完成');await writeFile(path.join(options.cwd,'release.txt'),'最终可用');
   }else await writeFile(path.join(options.cwd,id+'.txt'),'完成');
   return {status:'completed',output:'本支实际交付已保存'};
  },reviewTurn:async options=>{
   reviews++;assert.equal(await readFile(path.join(options.cwd,'release.txt'),'utf8'),'最终可用');return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'组合成果已落盘，唯一后继接入'})};
  }});
 const initial=await coordinator.start([
  {taskId:'login',nodeId:'ROOT',instruction:'交付登录功能',deliverables:[{path:'login.txt',mode:'update'}]},
  {taskId:'shell',nodeId:'ROOT',instruction:'交付公共壳层',deliverables:[{path:'shell.txt',mode:'update'}]},
  {taskId:'release',nodeId:'ROOT',instruction:'整合与发布剩余能力',dependsOn:['login','shell'],deliverables:[{path:'release.txt',mode:'update'}]}
 ],{nodeId:'ROOT',incremental:true,finalReviewOnly:true,ensureSourceTreeDelivery:false});
 const done=await coordinator.wait(initial.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(reviews,1);assert.equal(sent,1);
 assert.equal(called.filter(id=>id==='release').length,1,'parent does not restart to acknowledge descendants');
 assert.equal(called.filter(id=>id==='release.publish').length,1);assert.equal(intervals.length,2);
 assert.ok(Math.max(...intervals.map(x=>x.start))<Math.min(...intervals.map(x=>x.end)),'late repairs actually overlap');
 assert.equal(await readFile(path.join(root,'release.txt'),'utf8'),'最终可用');
 console.log(JSON.stringify({case:'continuous-tail',intervals,reviews,calls:called,status:done.status}));
});

test('worker retained-agent dispatch persists its real successor address for supervision',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'linked-agent-owner-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 原目标\n- Problem: 沿用原作者咨询后推进\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const workspace=createGitWorkspaceManager({projectRoot:root});let receipt,previousId;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];await options.onAccepted?.({threadId:'test-'+id,turnId:id});
  if(id==='owner')receipt=await options.toolHandler('agent_message',{agentId:previousId,content:'只读确认原财务接口契约，保留全部旧成果',clientMessageId:'linked-owner-test',intent:'consult'});
  return {status:'completed',output:'已保留原成果，本次只读咨询已答复'};
 }});
 const old=await coordinator.start(['original-a','original-b'].map(taskId=>({taskId,nodeId:'ROOT',instruction:'只读分析'+taskId})),{nodeId:'ROOT',finalReviewOnly:true});
 await coordinator.wait(old.id);await coordinator.drain();
 previousId=(await coordinator.listAgents()).find(agent=>agent.origin.runId===old.id&&agent.origin.taskId==='original-a').agentId;
 const current=await coordinator.start(['owner','independent'].map(taskId=>({taskId,nodeId:'ROOT',instruction:'本轮'+taskId})),{nodeId:'ROOT',incremental:true,finalReviewOnly:true,ensureSourceTreeDelivery:false});
 const done=await coordinator.wait(current.id);await coordinator.drain();assert.equal(done.status,'accepted',done.error);
 assert.equal(receipt.status,'accepted');
 const linked=done.jobs.find(job=>job.taskId==='owner').linkedExecutions;
 assert.deepEqual(linked,[{agentId:previousId,runId:receipt.runId,taskId:receipt.taskId,intent:'consult'}]);
 const persisted=JSON.parse(await readFile(path.join(root,'.task-tree-runs',current.id+'.json'),'utf8'));
 assert.deepEqual(persisted.jobs.find(job=>job.taskId==='owner').linkedExecutions,linked);
 assert.ok(persisted.jobs.find(job=>job.taskId==='owner').linkedExecutions[0].runId!==current.id);
});
