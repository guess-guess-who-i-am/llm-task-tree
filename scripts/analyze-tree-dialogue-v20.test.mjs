import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeEpisodicStudy} from './analyze-tree-dialogue-v20.mjs';
const row=(method,tokens,time)=>({taskId:'t',method,trial:1,status:'completed',state:3,qualityAxes:{functionalSuccess:true,readability:null,fieldRules:[],writingRules:[],totalLimit:{exceeded:false}},reportedTokens:tokens,totalMs:time,tokenUsageComplete:true,resumeAttempts:[],calls:[],selectorCalls:[],memoryReads:[]});
test('compare total cost not warm work only; unknown readability never counts as all-quality pass',()=>{
  const x=analyzeEpisodicStudy(JSON.stringify({schema:'tree-dialogue-continuation/v20',rows:[row('full',100,200),{...row('index-evidence',80,100),selectorCalls:[{timing:{totalMs:40,rounds:[{tokenUsage:{totalTokens:30}}]}}]}]}));
  assert.equal(x.pairs[0].comparable,true);assert.equal(x.pairs[0].fullyAccepted,false);
  assert.equal(x.pairs[0].tokenRatio,0.8);assert.equal(x.rows[1].buildTokens,30);
});
test('interrupted cost or failed work cannot make a winning pair',()=>{
  const a=row('full',100,200),b={...row('index-summary',1,1),resumeAttempts:[{}]};
  const x=analyzeEpisodicStudy(JSON.stringify({schema:'tree-dialogue-continuation/v20',rows:[a,b]}));
  assert.equal(x.pairs[0].comparable,false);assert.equal(x.pairs[0].tokenRatio,null);
});
