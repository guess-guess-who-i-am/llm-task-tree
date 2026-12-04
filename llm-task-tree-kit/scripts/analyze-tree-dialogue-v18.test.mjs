import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeRepairStudy } from './analyze-tree-dialogue-v18.mjs';
const base={taskId:'task',trial:1,status:'completed',state:3,resumeAttempts:[],tokenUsageComplete:true,reportedTokens:100,totalMs:100,
  calls:[{timing:{rounds:[{},{}]}}],qualityAxes:{functionalSuccess:true},memoryReads:[],stageAudits:[]};
const analyze=(a,b)=>analyzeRepairStudy(JSON.stringify({schema:'tree-dialogue-continuation/v18',rows:[{...base,method:'full',...a},{...base,method:'user-anchors',...b}]}));
test('compares accumulated cost only on fresh contract-correct pairs',()=>{
  assert.equal(analyze({}, {reportedTokens:60,totalMs:80}).pairs[0].tokenRatio,.6);
  for(const change of [{status:'running'},{status:'failed',failureKind:'transport'},{qualityAxes:{functionalSuccess:false}},
    {tokenUsageComplete:false},{resumeAttempts:[{}]},{totalMs:0}]){
    const p=analyze({},change).pairs[0];assert.equal(p.comparable,false);assert.equal(p.tokenRatio,null);
  }
});
test('qualitative quality stays unknown instead of being inferred from passing code or short text',()=>{
  const result=analyze({},{});assert.equal(result.rows[0].readability,null);assert.equal(result.pairs[0].fullyAcceptedPair,false);
  assert.throws(()=>analyzeRepairStudy('{"schema":"old"}'),/V18_REQUIRED/);
});
