import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {auditTreeSnapshot} from './audit-continuation-quality-v23.mjs';
import {calibrationCases} from './tree-memory-gate-v16.mjs';
const root=path.resolve(import.meta.dirname,'..'),cases=calibrationCases().filter(c=>c.kind==='reviewer');
const sourceText=JSON.stringify({schema:'tree-dialogue-continuation/v22',version:'mock',rows:[{status:'completed',taskId:'t',method:'BLIND_TREATMENT_Z',trial:1,archive:[{role:'user',content:'完成解析并验证'}],stageAudits:[{stage:'continue-3',tree:'## N_WORK - 解析\n- Problem: 如何解析？\n- CurrentResult: 解析验证通过。\n- NextIdea: 检查新输入。',configValid:true,reportValid:true,verification:{contractValid:true,dynamicConfig:true},evidence:{supported:true}}]}]});
function verdict(input,expected={}){const p=input.tree[0];return JSON.stringify({axes:Object.fromEntries(['readability','deduplication','currentState'].map(k=>[k,{outcome:expected[k]||'pass',reason:'mock wiring only',citations:[{source:'tree',id:p.id,quote:p.content}]}]))});}
test('review calibration precedes blinded actual review; quality cost stays separate',async()=>{
  const tmp=await mkdtemp(path.join(os.tmpdir(),'quality-v23-')),called=[];
  const turn=async args=>{const input=JSON.parse(args.messages.at(-1).content);called.push(input);assert.ok(!JSON.stringify(input).includes('BLIND_TREATMENT_Z'));const c=cases.find(c=>JSON.stringify(c.input)===JSON.stringify(input));return{status:'completed',output:verdict(input,c?.expected),timing:{totalMs:3,rounds:[{model:'glm-5.3',tokenUsage:{totalTokens:5}}]}}};
  try{const x=await auditTreeSnapshot({sourceText,root,out:path.join(tmp,'audit.json'),run:true,concurrency:100,turn});assert.equal(x.calibrated,true);assert.equal(called.length,5);assert.equal(x.rows.length,1);assert.equal(x.rows[0].valid,true);assert.equal(x.cost.reportedTokens,25);assert.equal(x.cost.excludedFromTreatment,true);}finally{await rm(tmp,{recursive:true,force:true})}
});
test('uncalibrated reviewer never evaluates treatment rows',async()=>{
  const tmp=await mkdtemp(path.join(os.tmpdir(),'quality-v23-'));
  try{const x=await auditTreeSnapshot({sourceText,root,out:path.join(tmp,'audit.json'),run:true,concurrency:100,turn:async args=>({status:'completed',output:verdict(JSON.parse(args.messages.at(-1).content)),timing:{rounds:[{model:'glm-5.3',tokenUsage:{totalTokens:1}}]}})});assert.equal(x.calibrated,false);assert.equal(x.rows.length,0);}finally{await rm(tmp,{recursive:true,force:true})}
});
