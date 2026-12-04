import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import {registerReviewInputs,captureReviewInputs,materializeReviewInputs,missingTaskInputs} from './review-input-materials.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
async function fixture(t){const root=await mkdtemp(path.join(os.tmpdir(),'template-recovery-'));t.after(()=>rm(root,{recursive:true,force:true}));await mkdir(path.join(root,'workbench'));await writeFile(path.join(root,'workbench/.env.example'),'API_URL=https://example.invalid\nAPI_KEY=\n');return root;}
test('configuration example survives registration, required-input lookup and immutable handoff',async t=>{
 const root=await fixture(t),candidate=path.join(root,'candidate');await mkdir(candidate);
 assert.deepEqual(await missingTaskInputs(root,['workbench/.env.example']),[]);
 await registerReviewInputs(root,{action:'register',paths:['workbench/.env.example']});
 const receipt=await captureReviewInputs({sourceRoot:root,snapshotRoot:path.join(root,'snapshots')});
 const result=await materializeReviewInputs({candidatePath:candidate,receipts:[receipt]});
 assert.deepEqual(result.copiedPaths,['workbench/.env.example']);
 assert.equal(await readFile(path.join(candidate,'workbench/.env.example'),'utf8'),'API_URL=https://example.invalid\nAPI_KEY=\n');
});
test('directory handoff keeps public template but omits actual private configuration',async t=>{
 const root=await fixture(t);
 for(const name of ['.env','.env.local','.env.production','credentials.json'])await writeFile(path.join(root,'workbench',name),'synthetic private fixture');
 const receipt=await captureReviewInputs({sourceRoot:root,snapshotRoot:path.join(root,'snapshots'),paths:['workbench']});
 const manifest=JSON.parse(await readFile(receipt.manifestPath,'utf8'));
 assert.deepEqual(manifest.files.map(f=>f.path),['workbench/.env.example']);
 for(const name of ['.env','.env.local','.env.production','credentials.json']){
  assert.ok(receipt.excluded.includes('workbench/'+name));
  await assert.rejects(captureReviewInputs({sourceRoot:root,paths:['workbench/'+name]}),{code:'REVIEW_INPUT_PATH_INVALID'});
 }
});
test('resume with user guidance starts original worker using its template input and preserves successful siblings',{timeout:30000},async t=>{
 const root=await fixture(t);let api,interrupt=true;const calls=[];
 t.after(async()=>{await api?.drain();});
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 完成接口适配\n- Problem: 完成可配置接口\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await writeFile(path.join(root,'.gitignore'),'workbench/.env.example\n');
 api=createParallelCodexCoordinator({projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root}),startTurn:async options=>{
  const taskId=options.prompt.match(/^Task id: (.+)$/m)[1];calls.push(taskId);
  if(taskId==='adapter-source'){
   assert.equal(await readFile(path.join(options.cwd,'workbench/.env.example'),'utf8'),'API_URL=https://example.invalid\nAPI_KEY=\n');
   if(interrupt)throw new Error('controlled provider interruption');
   const mail=await options.beforeModelRequest();assert.ok(mail.some(m=>m.content.includes('按新指导实现公开接口')));
  }
  await writeFile(path.join(options.cwd,taskId+'.txt'),'real branch artifact');return {status:'completed',output:'已按指导修改并保存成果'};
 },reviewTurn:async()=>({status:'completed',output:JSON.stringify({verdict:'pass',reason:'实际文件存在'})})});
 const started=await api.start([{taskId:'adapter-source',nodeId:'ROOT',instruction:'实现公开接口',inputPaths:['workbench/.env.example'],writeSet:['adapter-source.txt']},{taskId:'sibling',nodeId:'ROOT',instruction:'独立工作',writeSet:['sibling.txt']}],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
 const failed=await api.wait(started.id);await api.drain();
 assert.equal(calls.filter(id=>id==='adapter-source').length,1,'input preparation must reach the actual executor');
 assert.match(failed.jobs.find(j=>j.taskId==='adapter-source').error,/controlled provider interruption/);
 interrupt=false;
 await api.resume(started.id,{taskIds:['adapter-source'],resumeGuidance:[{taskId:'adapter-source',clientMessageId:'template-guidance',content:'按新指导实现公开接口'}]});
 const done=await api.wait(started.id);await api.drain();
 assert.equal(done.status,'accepted',done.error);assert.deepEqual(calls.sort(),['adapter-source','adapter-source','sibling']);
 assert.equal(await readFile(path.join(root,'adapter-source.txt'),'utf8'),'real branch artifact');
 assert.ok(done.userMessages.some(m=>m.clientMessageId==='template-guidance'&&m.status!=='queued'));
});
