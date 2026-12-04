import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {analyze} from './analyze-assistant-recall-v31.mjs';
import {sha} from './assistant-recall-memory-v27.mjs';
test('failed arms stay in denominator and cost; only matched successful cases form cost pairs',async()=>{
 const workspace=await mkdtemp(path.join(os.tmpdir(),'recall-analysis-')),tree='当前树';await writeFile(path.join(workspace,'task-tree.md'),tree);
 const make=(method,trial,success,tokens,ms)=>({caseId:'a',method,trial,workspace,status:success?'completed':'failed',success,reportedTokens:tokens,activeMs:ms,tokenUsageComplete:true,functionTimings:[],projections:[],calls:[{stage:'work-0',timing:{rounds:[{requestMs:1,streamMs:2,tokenUsage:{inputTokens:10,totalTokens:tokens}}],hooks:[]}}]});
 const input=path.join(workspace,'report.json'),qfile=path.join(workspace,'quality.json');
 await writeFile(input,JSON.stringify({rows:[make('full',1,true,100,100),make('small',1,true,80,80),make('full',2,false,50,30),make('small',2,true,90,90)]}));
 const axes=Object.fromEntries(['readability','deduplication','currentState'].map(k=>[k,{outcome:'pass'}]));
 await writeFile(qfile,JSON.stringify({calibrated:true,rows:[{caseId:'a',method:'small',trial:1,treeHash:sha(tree),valid:true,value:{axes}}]}));
 const r=await analyze(input,qfile),full=r.summaries.find(x=>x.method==='full'),small=r.summaries.find(x=>x.method==='small');
 assert.equal(full.planned,2);assert.equal(full.success,1);assert.equal(full.observedTokensPerSuccess,150);assert.equal(r.paired.filter(x=>x.functionalPair).length,1);assert.equal(small.qualitySuccess,1);assert.equal(small.qualityUnknown,1);assert.equal(r.paired[0].qualityPair,false);
});
