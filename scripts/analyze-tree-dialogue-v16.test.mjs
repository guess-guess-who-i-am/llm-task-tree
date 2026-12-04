import test from 'node:test';import assert from 'node:assert/strict';
import { analyzeContinuation } from './analyze-tree-dialogue-v16.mjs';
const row=(method,extra={})=>({taskId:'csv-import',trial:1,method,status:'completed',state:3,calls:[],selectorCalls:[],stageAudits:[],checkpoints:[],resumeAttempts:[],qualityAxes:{functionalSuccess:true},totalMs:100,reportedTokens:100,tokenUsageComplete:true,...extra});
test('paired costs include total work/selector, never add parallel arms or call footprint billed tokens',()=>{
  const report={schema:'tree-dialogue-continuation/v16',jobs:[{method:'full'},{method:'tree-semantic'}],rows:[row('full'),row('tree-semantic',{totalMs:120,reportedTokens:140,selectorCalls:[{timing:{totalMs:40,rounds:[{tokenUsage:{totalTokens:60}}]}}],checkpoints:[{archive:[1,2],projection:[1],fullEstimatedTokens:100,projectionEstimatedTokens:50}]})]};
  const before=JSON.stringify(report),a=analyzeContinuation(report);assert.equal(a.pairs[0].timeRatio,1.2);assert.equal(a.pairs[0].tokenRatio,1.4);assert.equal(a.rows[1].selectorTokens,60);assert.equal(a.rows[1].checkpoints[0].estimatedContextRatio,.5);assert.equal(a.winner,null);assert.equal(JSON.stringify(report),before);
});
test('failed/resumed/missing-usage/unfinished baselines cannot produce a winning exact pair',()=>{
  for(const extra of [{status:'running'},{status:'failed'},{resumeAttempts:[{}]},{tokenUsageComplete:false},{qualityAxes:{functionalSuccess:false}}]){const a=analyzeContinuation({schema:'tree-dialogue-continuation/v16',jobs:[{method:'full'},{method:'recent-1'}],rows:[row('full'),row('recent-1',extra)]});assert.equal(a.pairs[0].freshFunctionalPair,false);assert.equal(a.pairs[0].timeRatio,null);assert.equal(a.winner,null);}
});
