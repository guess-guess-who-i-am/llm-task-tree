import {readFile,writeFile,mkdtemp,mkdir} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createDirectNodeWorkspace} from '../server/direct-node-workspace.js';
import {parseCompletionReview} from '../server/node-completion-review.js';
const exec=promisify(execFile),folder=path.resolve('docs/review-efficiency-20261013');
const data=JSON.parse(await readFile(path.join(folder,'packet-results.json'),'utf8')),checks=[];
for(const id of ['good-full','shared-contract']){
 const response=data.cases.find(c=>c.id==='packet-'+id);
 assert.ok(response?.status==='completed'&&response.unchanged,'requires real completed unchanged model output');
 const verdict=parseCompletionReview(response.finalOutput),root=await mkdtemp(path.join(os.tmpdir(),'review-real-receipt-'));
 const original='# LLM Task Graph\n## ROOT - 验收\n- Problem: 实现模块\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
 await writeFile(path.join(root,'task-tree.md'),original);
 let reviewCalls=0;
 const manager=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async()=>{
  reviewCalls++;return{status:'completed',output:'中间说明'+response.finalOutput,messages:[{role:'assistant',content:response.finalOutput}]};
 }});
 const state=await manager.prepare('real-receipt-'+id);
 const fixture=path.join(folder,'workspaces',response.id+'--'+id);
 for(const file of ['lib.mjs','task-tree.md'])await writeFile(path.join(state.workerPath,file),await readFile(path.join(fixture,file)));
 let accepted=false,error;
 try{await manager.finish(state,{nodeId:'ROOT',status:'completed',objective:'按保存的完整目标验收',output:'真实模型证据包原产物'});accepted=true;}catch(e){error=e.code;}
 assert.equal(reviewCalls,1);
 if(id==='good-full'){
  assert.equal(accepted,true);
  await exec(process.execPath,['--input-type=module','-e',"import assert from 'node:assert/strict';import * as m from './lib.mjs';assert.equal(m.lower('ABC'),'abc');assert.equal(m.prefix('a😀b',2),'a😀');assert.equal(m.prefix('abc',-1),'');assert.deepEqual(m.packet('Z'),{value:'z',kind:'text'});"],{cwd:root});
 }else{
  assert.equal(accepted,false);assert.equal(error,'COMPLETION_REVIEW_FAILED');
  await assert.rejects(readFile(path.join(root,'lib.mjs')),{code:'ENOENT'});
  assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),original);
 }
 checks.push({id,root,actualModelVerdict:verdict.verdict,accepted,reviewCalls,additionalModelRequests:0,error,
  limitation:'Replay of real fixed-candidate final response into actual IDE Git pipeline, not a new live semantic review of different content.'});
}
await writeFile(path.join(folder,'artifact-verification.json'),JSON.stringify({observedAt:new Date().toISOString(),checks},null,2)+'\n');
console.log(JSON.stringify(checks,null,2));
