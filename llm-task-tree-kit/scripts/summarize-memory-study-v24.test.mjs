import test from 'node:test';import assert from 'node:assert/strict';import {summarizeMemoryStudy} from './summarize-memory-study-v24.mjs';
const r=(method,tokens,timeMs)=>({taskId:'t',method,trial:1,status:'completed',state:3,reportedTokens:tokens,totalMs:timeMs,tokenUsageComplete:true,calls:[],selectorCalls:[],qualityAxes:{functionalSuccess:true,readability:null,semanticDeduplication:null,fieldRules:[],writingRules:[],totalLimit:{exceeded:false}}});
test('functional comparisons exclude unknown qualitative acceptance and interrupted usage',()=>{
  const a=r('full',100,200),b=r('tree-index',80,100);let x=summarizeMemoryStudy(JSON.stringify({schema:'tree-dialogue-continuation/v22',rows:[a,b]}));
  assert.equal(x.pairs[0].comparable,true);assert.ok(Math.abs(x.pairs[0].tokenReduction-.2)<1e-10);assert.equal(x.pairs[0].allQualityAccepted,false);
  b.tokenUsageComplete=false;x=summarizeMemoryStudy(JSON.stringify({schema:'tree-dialogue-continuation/v22',rows:[a,b]}));assert.equal(x.pairs[0].comparable,false);
});
test('running groups do not invent complete costs and projection counts measure actual messages',()=>{
  const b={...r('tree-index',null,null),status:'running',state:1,sessionObservedMs:50,checkpoints:[{stage:'s',projection:[{role:'user',content:'当前'}],archive:[{role:'user',content:'以前'},{role:'user',content:'当前'}]}]};
  const x=summarizeMemoryStudy(JSON.stringify({schema:'tree-dialogue-continuation/v22',rows:[r('full',100,200),b]}));assert.equal(x.pairs[0].comparable,false);assert.equal(x.rows[1].projection[0].actualMessages,1);assert.equal(x.rows[1].runningObservedMs,50);
});
