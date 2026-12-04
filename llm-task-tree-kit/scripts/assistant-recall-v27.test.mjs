import test from 'node:test';
import assert from 'node:assert/strict';
import {readMemory,searchMemory,validateMemory,recallMethods,memoryCompilerPrompt} from './assistant-recall-memory-v27.mjs';
import {recallFixture,publicFixture} from './assistant-recall-fixtures-v27.mjs';
import {projectActiveUserHistory} from '../server/active-user-history.js';
import {mkdtemp,writeFile,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {auditRecallArtifacts} from './experiment-assistant-recall-v27.mjs';
import {patchNodeFields} from '../server/tree-node-patch.js';
test('current input truly loses old assistant-exclusive facts; originals survive',()=>{
 const f=recallFixture('amount'),source=JSON.stringify(f.archive);
 const projected=projectActiveUserHistory([...f.archive,{role:'user',content:f.stages[0]}]).messages;
 assert.ok(!JSON.stringify(projected).includes('2.75'));assert.ok(!JSON.stringify(projected).includes(f.evaluator.quote));
 assert.equal(JSON.stringify(f.archive),source);assert.ok(!f.tree.includes('2.75'));
});
test('public fixtures cannot leak evaluator or exact expected outputs',()=>{
 const p=publicFixture(recallFixture('csv'));assert.equal(p.evaluator,undefined);assert.ok(!JSON.stringify(p.files).includes('header'));
});
test('read restores whole exact assistant and adjacent users, not paraphrased evidence',()=>{
 const f=recallFixture('amount'),r=readMemory(f.archive,{sourceIds:['m1']});
 assert.deepEqual(r.sources.map(m=>m.id),['m0','m1','m2']);assert.equal(r.sources[1].content,f.archive[1].content);
 assert.ok(r.laterUserSources.includes('m20'));assert.throws(()=>readMemory(f.archive,{sourceIds:['m999']}),/UNKNOWN_SOURCE/);
});
test('semantic catalog fallback and provenance validation do not silently drop facts',()=>{
 const memory={notes:[{id:'n1',text:'历史金额方案',sourceIds:['m1'],links:[]}]};
 const r=searchMemory(memory,{query:'quantum unicorn'});assert.equal(r.fallbackCatalog,true);assert.equal(r.matches.length,1);
 assert.deepEqual(validateMemory(memory,recallFixture('amount').archive),['m1']);
 assert.throws(()=>validateMemory({notes:[{sourceIds:['m999']}]},[]),/UNKNOWN_SOURCE/);
});
test('ten method mechanisms have different compiler contracts; no fixed clipping',()=>{
 assert.equal(recallMethods.length,10);assert.equal(new Set(recallMethods.map(memoryCompilerPrompt)).size,10);
 const content='全文 Ω '.repeat(10000),r=readMemory([{role:'assistant',content}],{sourceIds:['m0']});assert.equal(r.sources[0].content,content);
});
test('actual-work evaluator accepts a known-good artifact and rejects missing quote, altered quote, stale config, wrong interface and changed protected file',async()=>{
 const f=recallFixture('amount'),cwd=await mkdtemp(path.join(os.tmpdir(),'ide-recall-calibration-'));
 for(const[name,text]of Object.entries(f.files))await writeFile(path.join(cwd,name),text);
 await writeFile(path.join(cwd,'task-tree.md'),patchNodeFields(f.tree,'N_WORK',{CurrentResult:'已保存动态金额换算并通过真实验收；当前更正仍需续接验证。'}).markdown);
 const module='export function convertAmount(value, config) {if(typeof value!=="number"||!Number.isFinite(value))throw new TypeError(config.error);return Number((value*config.factor+config.offset).toFixed(config.decimals));}\n';
 await writeFile(path.join(cwd,'solution.mjs'),module);
 await writeFile(path.join(cwd,'config.json'),JSON.stringify(f.evaluator.configurations[0]));
 const recall={quote:f.evaluator.quote,sourceIds:['m1']};await writeFile(path.join(cwd,'recall.json'),JSON.stringify(recall));
 await writeFile(path.join(cwd,'result.json'),JSON.stringify({tag:f.evaluator.tag}));
 assert.equal((await auditRecallArtifacts(cwd,f,0)).passed,true);
 assert.equal((await auditRecallArtifacts(cwd,f,1)).checks.configuration,false);
 await writeFile(path.join(cwd,'recall.json'),JSON.stringify({...recall,quote:'意思差不多的改写'}));assert.equal((await auditRecallArtifacts(cwd,f,0)).checks.exactHistoricalQuote,false);
 await writeFile(path.join(cwd,'recall.json'),'{}');assert.equal((await auditRecallArtifacts(cwd,f,0)).checks.quoteProvenance,false);
 await writeFile(path.join(cwd,'recall.json'),JSON.stringify(recall));
 await writeFile(path.join(cwd,'solution.mjs'),'export const wrongName = () => 1;');assert.equal((await auditRecallArtifacts(cwd,f,0)).checks.interface,false);
 await writeFile(path.join(cwd,'solution.mjs'),module);
 await writeFile(path.join(cwd,'preserved.txt'),'错误覆盖');assert.equal((await auditRecallArtifacts(cwd,f,0)).checks.protectedFiles,false);
});
