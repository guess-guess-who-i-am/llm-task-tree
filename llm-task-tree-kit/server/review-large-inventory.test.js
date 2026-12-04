import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';

test('large candidate inventories remain fully addressable without burying review evidence in paths',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-large-inventory-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 交付\n- Problem: 返回42\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const manager=createGitWorkspaceManager({projectRoot:root});
 const deferred=Array.from({length:33000},(_,i)=>`.runtime/vendor/${i}/source.js`);
 const files=['result.txt',...deferred];
 const workspace=new Proxy(manager,{get(target,key){
  if(key==='summarize')return async(...args)=>({...await target.summarize(...args),changedFiles:files,
   deferredEvidence:{baseCommit:args[1],candidateCommit:'candidate',files:deferred}});
  return typeof target[key]==='function'?target[key].bind(target):target[key];
 }});
 let packetBytes;
 const executor=createDirectNodeWorkspace({projectRoot:root,workspace,reviewTurn:async options=>{
  const text=await readFile(path.join(options.cwd,'.task-tree-runs/review-candidate-evidence.json'),'utf8');
  packetBytes=Buffer.byteLength(text);
  assert.ok(packetBytes<16384,`review entry consumed ${packetBytes} bytes before useful evidence`);
  const packet=JSON.parse(text);
  assert.equal(packet.verificationReceipt[0].exitCode,0);
  assert.equal(packet.changedFiles.count,files.length);
  assert.equal(packet.deferredFiles.count,deferred.length);
  const index=JSON.parse(await readFile(path.join(options.cwd,packet.fileInventory),'utf8'));
  assert.deepEqual(index.changedFiles,files);
  assert.deepEqual(index.deferredFiles,deferred);
  t.diagnostic(`entryBytes=${packetBytes}; fullChangedPaths=${index.changedFiles.length}; fullDeferredPaths=${index.deferredFiles.length}`);
  assert.equal(await readFile(path.join(options.cwd,'result.txt'),'utf8'),'42');
  return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'实际结果42且完整索引可读'})};
 }});
 const state=await executor.prepare('large');
 await writeFile(path.join(state.workerPath,'result.txt'),'42');
 const result=await executor.finish(state,{nodeId:'ROOT',objective:'返回42',status:'completed',
  verificationReceipt:[{command:'verify result',ok:true,exitCode:0,stdoutPath:'result.stdout'}]});
 assert.equal(result.review.verdict,'pass');
 assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'42');
});

test('final review reports snapshot and checkout time before starting the model',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-prepare-timing-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'result.txt'),'42');
 const events=[];
 const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async()=>{
  events.push({operation:'model'});
  return {status:'completed',output:'{"verdict":"pass","reason":"结果42"}'};
 }});
 const state=await executor.prepare('timing');
 await executor.reviewIntegrated(state,{nodeId:'ROOT',objective:'返回42',onTiming:e=>events.push(e)});
 for(const operation of ['review.prepare-snapshot','review.create-worker']){
  const index=events.findIndex(e=>e.operation===operation&&e.status==='completed');
  assert.ok(index>=0,`${operation} missing: preparation would appear as unexplained waiting`);
  assert.ok(events[index].durationMs>=0);
  assert.ok(index<events.findIndex(e=>e.operation==='model'));
 }
 await executor.abandon(state);
});
