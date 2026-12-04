import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeCapability} from './analyze-capability-granularity.mjs';
const c=(width,repeat,wallMs,totalTokens,extra={})=>({family:'medium',width,repeat,wallMs,status:'completed',eligible:true,quality:{ok:true,passed:8,total:8},tokens:{complete:true,totalTokens},...extra});
const data=cases=>({design:{families:['medium'],widths:[1,2],repeats:2,allocation:'controlled'},cases});
test('speed uses complete node wall time, not worker elapsed-time sums',()=>{
 const r=analyzeCapability(data([c(1,0,100,10),c(2,0,60,18)]));assert.equal(r.pairs[0].speedup,100/60);
});
test('a fast partial or failed multi-worker task cannot be called a speedup',()=>{
 const r=analyzeCapability(data([c(1,0,100,10),c(2,0,20,18,{status:'failed',eligible:false,quality:{ok:false,passed:4,total:8}})]));
 assert.equal(r.pairs[0].eligible,false);assert.equal(r.pairs[0].speedup,null);assert.equal(r.groups[1].successRate,0);
 assert.equal(r.groups[1].reportedAttemptTokens,18);
});
test('missing model usage is unknown, not zero or a cost advantage',()=>{
 const r=analyzeCapability(data([c(1,0,100,10),c(2,0,60,18,{tokens:{complete:false,totalTokens:18}})]));
 assert.equal(r.pairs[0].tokenRatio,null);assert.equal(r.groups[1].qualifiedTokenMedian,null);
});
test('a slower and more expensive configuration is dominated only after all repeats qualify',()=>{
 const r=analyzeCapability(data([c(1,0,100,10),c(1,1,100,10),c(2,0,120,20),c(2,1,120,20)]));
 assert.deepEqual(r.frontier[0].observedNonDominated.map(x=>x.width),[1]);
});
test('an incomplete matrix is not presented as a validated best configuration',()=>{
 const r=analyzeCapability(data([c(1,0,100,10),c(2,0,60,20)]));assert.equal(r.frontier[0].qualifiedConfigurations,0);
});
test('an automatic allocation is not falsely compared as requested one worker',()=>{
 const d=data([c(1,0,100,10,{actualWorkers:4})]);d.design.allocation='automatic';
 const r=analyzeCapability(d);assert.equal(r.pairs.length,0);assert.deepEqual(r.groups[0].actualWorkers,[4]);
});
test('successful fallback delivery is not mislabeled as a task failure',()=>{
 const r=analyzeCapability(data([c(1,0,100,10),c(2,0,60,18,{eligible:false,modelMatched:false})]));
 assert.equal(r.groups[1].deliverySuccesses,1);assert.equal(r.groups[1].deliverySuccessRate,1);
 assert.equal(r.groups[1].successes,0);assert.equal(r.pairs[0].eligible,false);
});
test('a changed production fingerprint invalidates speed pairs and frontier',()=>{
 const d=data([c(1,0,100,10),c(1,1,100,10),c(2,0,60,18),c(2,1,60,18)]);d.sourceUnchanged=false;
 const r=analyzeCapability(d);assert.equal(r.pairs[0].eligible,false);assert.equal(r.pairs[0].speedup,null);
 assert.deepEqual(r.frontier[0].observedNonDominated,[]);
 assert.equal(r.groups[1].deliverySuccesses,2);
});
test('a width-only comparison does not label successful tasks as failed when no single-agent baseline was requested',()=>{
 const d=data([c(2,0,60,18)]);d.design.widths=[2];
 const r=analyzeCapability(d);
 assert.equal(r.groups[0].successes,1);
 assert.equal(r.pairs[0].reason,'single-agent-baseline-not-in-design');
});
