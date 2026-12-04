import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {projectActiveUserHistory} from './active-user-history.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {readStoredRun} from './shared-context-storage.js';

const tree='# LLM Task Graph\n## ROOT - 当前任务\n- Problem: 实现约定\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
test('confirmed assistant source survives an unrelated exchange without restoring unrelated narration',()=>{
 const source=[{role:'user',content:'建议去重方案'},{role:'assistant',content:'id=0有效；保留首条完整对象'},
 {role:'user',content:'同意，就按你这一版。先说空数组长度'},{role:'assistant',content:'空数组长0'},
 {role:'user',content:'另一个话题'},{role:'assistant',content:'无关过程'},
 {role:'user',content:'继续实现已确认方案'}];
 const before=JSON.stringify(source),input=projectActiveUserHistory(source).messages;
 assert.ok(input.includes(source[1]));assert.ok(!input.includes(source[3]));assert.equal(JSON.stringify(source),before);
});
test('reference and amendment keep their source even when the referenced plan is not accepted',()=>{
 for(const reference of ['不同意你这个方案，改用另一种','Use option 2','按这个做','第二种可以','可以','好的','yes','你刚才说的按顺序做']){
  const source=[{role:'assistant',content:'方案一CSV；方案二JSON'},{role:'user',content:reference},
   {role:'assistant',content:'已收到'},{role:'user',content:'继续'}];
  assert.ok(projectActiveUserHistory(source).messages.includes(source[0]),reference);
 }
});
test('independent objects and unscoped corrections never cause destructive user text rewriting',()=>{
 const messages=[{role:'user',content:'医生 doctor.json 配置完整JSON：{"port":4317,"retry":2}'},
 {role:'user',content:'独立患者 patient.json 配置完整JSON：{"port":8429,"retry":5}。两个保留'},
 {role:'user',content:'最新更正：{"port":3}'}];
 assert.deepEqual(projectActiveUserHistory(messages).messages,messages);
});
test('direct review receives every supplemental requirement including the late withdrawal',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-guidance-integrity-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),tree);
 const marker='撤回部署：只需本地实验结果',guidance=Array.from({length:10},(_,i)=>({content:`要求${i}：`+'完整背景。'.repeat(120)+(i===0?'保留独立配置':marker)}));
 let captured;
 const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async o=>{captured=o;return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'capture'})};}});
 const state=await executor.prepare('guidance-integrity');state.delegationReceipt={schema:'task-tree-coordination/v1',userGuidance:guidance,jobs:[]};
 await executor.finish(state,{status:'completed',nodeId:'ROOT',objective:'按要求完成',output:'已交付',userGuidance:guidance});
 for(const m of guidance)assert.ok(captured.prompt.includes(m.content),m.content.slice(0,10));
});
test('worker gets parent sources for lazy retrieval without injecting parent transcript into its task',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'branch-source-integrity-'));t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,'task-tree.md'),tree);
 const marker='id=0必须有效；缺失id逐行保留',archive=[{role:'user',content:'建议方案'},{role:'assistant',content:marker},{role:'user',content:'同意'}];
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},async inspectChanges(){return {changedFiles:[],violations:[]};},async commit(){return 'commit';},async integrate(){},async removeWorker(){},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async accept(){return {appliedFiles:[]};},async cleanup(){}};
 let captured;const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async o=>{captured=o;return {status:'completed',output:'capture'};}});
 const run=await coordinator.start([{taskId:'implement',nodeId:'ROOT',instruction:'实现已确认方案',writeSet:[],dependsOn:[]}],{objective:'实现已确认方案',historyMessages:archive,incremental:true});
 await coordinator.wait(run.id);await coordinator.drain();
 assert.ok(JSON.stringify(captured.historySourceMessages||[]).includes(marker),'parent source must be reachable');
 assert.ok(!JSON.stringify(captured.messages||[]).includes(marker));assert.ok(!captured.prompt.includes(marker));
 assert.deepEqual(archive[1],{role:'assistant',content:marker});
 const checkpoint=path.join(root,'.task-tree-runs',run.id+'.json');
 assert.ok(!(await readFile(checkpoint,'utf8')).includes(marker),'parent source body is not copied into each run checkpoint');
 assert.equal((await readStoredRun(checkpoint)).historySourceMessages[1].content,marker,'parent source survives process restart');
});

test('direct reviewer sees the same accepted source as the executor',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-accepted-source-'));t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,'task-tree.md'),tree);
 const marker='按精确规则保留id=0',history=[{role:'user',content:'提出方案'},{role:'assistant',content:marker},{role:'user',content:'同意，就按这版'},{role:'assistant',content:'其他答复'},{role:'user',content:'实施'}];
 let captured;const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async o=>{captured=o;return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'capture'})};}});
 const state=await executor.prepare('review-source-integrity');await executor.finish(state,{status:'completed',nodeId:'ROOT',objective:'实施',output:'完成',historyMessages:history});
 assert.ok(JSON.stringify(captured.messages||[]).includes(marker));
});

for(const changedFiles of [[],['result.txt']])test(`coordinator final reviewer receives complete guidance and retrievable parent sources (${changedFiles.length?'candidate':'integrated'})`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'coordinator-review-source-'));t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(path.join(root,'task-tree.md'),tree);
 const marker='按精确规则保留id=0',history=[{role:'assistant',content:marker},{role:'user',content:'同意'}];
 const guidance='完整要求：'+'背景。'.repeat(900)+'最后更正：只需本地结果，撤回部署';let captured;
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},async inspectChanges(){return {changedFiles:[],violations:[]};},async commit(){return 'commit';},async integrate(){},async removeWorker(){},async summarize(){return {changedFiles,stat:'',patchPreview:''};},async accept({validateCandidate}){await validateCandidate(root,'base',{});return {appliedFiles:[]};},async cleanup(){}};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async()=>({status:'completed',output:'已交付'}),reviewTurn:async options=>{captured=options;return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'capture'})};}});
 const run=await coordinator.start([{taskId:'implement',nodeId:'ROOT',instruction:'实现约定',writeSet:[],dependsOn:[]}],{objective:'实现约定',historyMessages:history,initialUserMessage:{role:'user',content:guidance},finalReviewOnly:true});
 const result=await coordinator.wait(run.id);await coordinator.drain();assert.equal(result.status,'accepted',result.error);
 assert.ok(captured.prompt.includes(guidance));assert.equal(captured.historySourceMessages[0].content,marker);
 assert.equal(captured.messages,undefined,'parent source remains retrieval-only for the independent checker');
});
