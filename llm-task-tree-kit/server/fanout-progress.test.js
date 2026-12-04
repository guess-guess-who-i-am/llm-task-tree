import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager,gitCommand,projectChanges} from './parallel-worktree.js';
import {createProviderCircuit} from './provider-circuit.js';

const tree='# LLM Task Graph\n## ROOT - 并行交付\n- Problem: 收齐真实成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'fanout-progress-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),tree);
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},
  async createWorker(_run,id){const cwd=path.join(root,'workers',id);await mkdir(cwd,{recursive:true});await writeFile(path.join(cwd,'task-tree.md'),tree);return cwd;},
  async seedWorkerBaseline(){return {commit:'base'};},async inspectChanges(){return {changedFiles:[],violations:[]};},async commit(){return 'base';},
  async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}};
 return {root,workspace};
}

test('browser profiles stay out of snapshots and deliveries while authored media survives',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'browser-profile-products-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const caches=['research/.runtime/chrome/Default/Cache/data','research/.runtime/chrome/Local State'];
 const products=['research/originals/movie.webm','research/.runtime/report.pdf','research/chrome/source.js'];
 for(const file of [...caches,...products]){await mkdir(path.dirname(path.join(root,file)),{recursive:true});await writeFile(path.join(root,file),file);}
 await gitCommand(root,['init','-q']);await gitCommand(root,['add','.']);
 await gitCommand(root,['-c','user.name=Test','-c','user.email=test@local','commit','-qm','old snapshot']);
 assert.deepEqual(projectChanges([...caches,...products]),products,'Chrome runtime is not authored delivery');
 const workspace=createGitWorkspaceManager({projectRoot:root}),state=await workspace.prepare('browser',{materialize:false});
 const paths=String(await gitCommand(root,['ls-tree','-r','--name-only',state.snapshotCommit])).trim().split('\n');
 for(const file of caches){assert.ok(!paths.includes(file));assert.equal(await readFile(path.join(root,file),'utf8'),file);}
 for(const file of products)assert.ok(paths.includes(file));
});

test('waiting for one shared recovery probe does not emit repeated unchanged retry notifications',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-probe-notices-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const config={apiKey:'fixture-no-secret',baseUrls:['https://fixture.invalid']},opts={directory,cooldownMs:0};
 const owner=createProviderCircuit(config,opts),waiter=createProviderCircuit(config,opts);
 await owner.failure({status:503});const ticket=await owner.beforeRequest();
 const controller=new AbortController(),notices=[];
 const waiting=waiter.waitForRecovery(controller.signal,state=>notices.push(state)).catch(error=>error);
 await new Promise(resolve=>setTimeout(resolve,800));controller.abort(new Error('fixture cancelled'));
 assert.equal(await waiting,controller.signal.reason);await owner.release(ticket);
 assert.equal(notices.length,1,'unchanged fault/probe wait has one notification, not one per poll');
});

for(const outcome of ['completed','helper-failed','cancelled'])test(`a full frontier of parents yields scheduler admission while waiting for helpers: ${outcome}`,{timeout:20000},async t=>{
 const {root,workspace}=await fixture(t);const controller=new AbortController();
 let helpers=0;const parentsReady=Promise.withResolvers();let ready=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
  await options.onAccepted?.({threadId:'fixture-'+id,turnId:'turn-'+id});
  if(id.includes('.helper')){
   helpers++;
   if(id==='parent-0.helper'&&outcome==='helper-failed')throw new Error('fixture helper failed');
   if(id==='parent-0.helper'&&outcome==='cancelled')controller.abort(new Error('fixture user stop'));
   await writeFile(path.join(options.cwd,'helper.txt'),id);
  }
  else {
   const receipt=await options.toolHandler('task_tree_delegate_work',{reason:'独立页面子组已有完整输入',retained:{instruction:'汇总'+id+'主线结果',deliverables:[{path:id+'.txt',mode:'update'}]},jobs:[{taskId:'helper',title:id+'独立页面',instruction:'采集'+id+'的独立页面',deliverables:[{path:'helper.txt',mode:'update'}]}]});
   assert.equal(receipt.ok,true);if(++ready===20)parentsReady.resolve();await parentsReady.promise;
   const {agents}=await options.toolHandler('agent_list',{}),helper=agents.find(agent=>agent.taskId===id+'.helper');assert.ok(helper);
   const result=await options.toolHandler('agent_wait',{targets:[{agentId:helper.agentId}]});
   assert.ok(result.agents.length);await writeFile(path.join(options.cwd,id+'.txt'),'parent');
  }
  return {status:'completed',threadId:'fixture-'+id,output:'完成自己的实际交付'};
 }});
 const deadline=setTimeout(()=>controller.abort(new Error('helpers starved behind waiting parents')),4500);t.after(()=>clearTimeout(deadline));
 const run=await coordinator.start(Array.from({length:20},(_,i)=>({taskId:'parent-'+i,nodeId:'ROOT',instruction:'交付页面主线'+i,deliverables:[{path:'parent-'+i+'.txt',mode:'update'}]})),{incremental:true,finalReviewOnly:true,nodeId:'ROOT',signal:controller.signal});
 const result=await coordinator.wait(run.id);await coordinator.drain();clearTimeout(deadline);
 assert.ok(result.jobs.every(job=>!job.executionAdmission),'terminal workers must not retain waiting admission state');
 if(outcome==='cancelled'){assert.ok(helpers>0);assert.equal(result.status,'stopped',result.error);}
 else {assert.equal(helpers,20,result.error);assert.equal(result.status,outcome==='completed'?'accepted':'failed',result.error);}
});

test('resuming a partial parent does not turn its immutable-input helper into a parent-dependent task',{timeout:15000},async t=>{
 const {root,workspace}=await fixture(t);let phase=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
  if(id==='parent'){
   if(!phase)await options.toolHandler('task_tree_delegate_work',{reason:'助手读取已就绪独立输入',retained:{instruction:'交付父主线',deliverables:[{path:'parent.txt',mode:'update'}]},jobs:[{taskId:'helper',title:'辅助交付',instruction:'交付辅助结果',deliverables:[{path:'helper.txt',mode:'update'}]}]});
   if(!phase)throw new Error('fixture parent interrupted');
   await writeFile(path.join(options.cwd,'parent.txt'),'done');
  }else if(id==='parent.helper'){
   if(!phase)throw new Error('fixture helper interrupted');
   await writeFile(path.join(options.cwd,'helper.txt'),'done');
  }
  return {status:'completed',output:'实际完成自己的任务'};
 }});
 const run=await coordinator.start([{taskId:'parent',nodeId:'ROOT',instruction:'完成父子成果',deliverables:[{path:'parent.txt',mode:'update'},{path:'helper.txt',mode:'update'}]}],{incremental:true,finalReviewOnly:true,nodeId:'ROOT'});
 await coordinator.wait(run.id);phase=1;await coordinator.resume(run.id);const result=await coordinator.wait(run.id);await coordinator.drain();
 const helper=result.jobs.find(job=>job.taskId==='parent.helper');assert.ok(helper);assert.deepEqual(helper.dependsOn,[],'parent ownership must not become an unfinished input dependency');
 assert.equal(result.status,'accepted',result.error);
});
