import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';import path from 'node:path';import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';import {promisify} from 'node:util';
const exec=promisify(execFile);
import {createParallelCodexCoordinator} from './codex-coordinator.js';

for(const scenario of ['direct','evidence','stalled-direct','stalled-coordinator'])test(`completed parallel workers ${scenario} resolve real shared output and release the dependent`, {timeout:30000},async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'merge-hunk-pipeline-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 保留双方成果\n- Problem: 并行交付\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await writeFile(path.join(root,'shared.txt'),'base\n');
 let started=0,release;const both=new Promise(resolve=>{release=resolve;});let resolverCalls=0,consumerRuns=0,recoveryCalls=0,conflictPath;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  if(options.executionMode==='merge-recovery'){
   recoveryCalls++;assert.equal(options.cwd,conflictPath);assert.equal(options.runtimeToolNames,undefined,'full execution capabilities must be restored');
   assert.equal(options.tools,undefined,'do not restart the same conflict-only tool loop');
   assert.match(options.prompt,/science|双方|合并/);
   await writeFile(path.join(options.cwd,'shared.txt'),'A\nB\n');
   await exec('git',['add','--','shared.txt'],{cwd:options.cwd});
   assert.equal(await options.completionGuard(),null);
   return {status:'completed',output:'在保留候选中完成真实Git解决'};
  }
  if(options.executionMode==='merge-conflict'){
   conflictPath=options.cwd;
   resolverCalls++;options.onNotification({method:'execution/capacity-waiting',params:{active:20,waiting:1}});options.onNotification({method:'execution/capacity-acquired',params:{waitMs:10}});assert.equal(options.forkThreadId,undefined);assert.deepEqual(options.runtimeToolNames,[]);
   if(scenario.startsWith('stalled')){
    try{for(let n=0;n<6;n++)await options.toolHandler('merge_conflict_read',{path:'shared.txt',hunk:0});}
    catch(error){return {status:'failed',error:{code:error.code,message:error.message}};}
    assert.fail('fixture must reproduce repeated-read handoff');
   }
   if(scenario==='evidence'){
    const prepared=await options.toolHandler('merge_conflict_blocked',{reason:'缺少原版本，不能直接猜测'});
    assert.equal(prepared.status,'evidence-prepared');assert.equal(prepared.evidence.base,'base\n');
    assert.deepEqual([prepared.evidence.current,prepared.evidence.incoming].sort(),['A\n','B\n']);
   }
   const read=await options.toolHandler('merge_conflict_read',{path:'shared.txt',hunk:0});
   const receipt=await options.toolHandler('merge_conflict_write_hunk',{path:'shared.txt',hunkId:read.hunk.id,content:'A\nB\n',reason:'两项独立交付均需保留'});
   assert.equal(receipt.staged,true);assert.equal(await options.completionGuard(),null);
   return {status:'completed',output:'真实索引已清空'};
  }
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];assert.ok(id);
  if(id==='consumer'){
   consumerRuns++;assert.equal(await readFile(path.join(options.cwd,'shared.txt'),'utf8'),'A\nB\n');
   await writeFile(path.join(options.cwd,'delivered.txt'),'both delivered\n');
  }else{
   if(++started===2)release();await both;
   await writeFile(path.join(options.cwd,'shared.txt'),id+'\n');
  }
  return {status:'completed',output:id+' 已完成'};
 },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"隔离实验交付均已核对"}'})});
 try{
  const run=await coordinator.start([{taskId:'A',nodeId:'ROOT',instruction:'交付A'},{taskId:'B',nodeId:'ROOT',instruction:'交付B'},{taskId:'consumer',nodeId:'ROOT',instruction:'使用双方成果',dependsOn:['A','B']}],{nodeId:'ROOT',incremental:scenario!=='stalled-coordinator',objective:'保留A与B再交付'});
  const done=await coordinator.wait(run.id);assert.equal(done.status,'accepted',done.error);assert.equal(resolverCalls,1);assert.equal(recoveryCalls,scenario.startsWith('stalled')?1:0);assert.equal(consumerRuns,1);
  const progress=done.events.filter(e=>e.type==='merge_conflict_progress');assert.ok(progress.some(e=>e.notification.method==='execution/capacity-waiting'));assert.ok(progress.some(e=>e.notification.method==='execution/capacity-acquired')); 
  assert.equal(await readFile(path.join(root,'shared.txt'),'utf8'),'A\nB\n');assert.equal(await readFile(path.join(root,'delivered.txt'),'utf8'),'both delivered\n');
 }finally{release();await coordinator.drain();}
});
