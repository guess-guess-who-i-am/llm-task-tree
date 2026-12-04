import test from 'node:test';
import assert from 'node:assert/strict';
import {compareCompletedPairs,analyzeTreeHistoryParallel} from './analyze-tree-history-parallel.mjs';
const sample=(width,wallMs,totalTokens,extra={})=>({id:`s-w${width}`,family:'small',repeat:0,width,
  wallMs,finishedAt:'2026-10-12',eligible:true,modelMatched:true,tokens:{complete:true,totalTokens},...extra});
test('wall-clock compares elapsed, tokens add all roles; faster may cost more',()=>{
  const [pair]=compareCompletedPairs([sample(1,100,1000),sample(4,60,2000)]);
  assert.equal(pair.speedup,100/60);assert.equal(pair.tokenRatio,2);
  assert.equal(pair.tokenSavedPercent,-100);assert.equal(pair.bothImproved,false);
});
test('missing usage never proves token savings',()=>{
  const [pair]=compareCompletedPairs([sample(1,100,1000),sample(8,50,100,{tokens:{complete:false,totalTokens:100}})]);
  assert.equal(pair.tokenSavedPercent,null);assert.equal(pair.bothImproved,false);
});
test('failed quality, different models, repeat mismatch and unfinished rows never produce speed claims',()=>{
  for(const extra of [{eligible:false},{modelMatched:false},{repeat:1},{finishedAt:undefined}])
    assert.deepEqual(compareCompletedPairs([sample(1,100,1000),sample(4,10,100,extra)]),[]);
});
test('small experiment reports its configured count, not the old twelve-case matrix',()=>{
  const result=analyzeTreeHistoryParallel({design:{families:['small','medium'],widths:[1,4],repeats:1,model:'glm-5.3'},cases:[]});
  assert.equal(result.planned,4);
  assert.equal(result.finished,0);
});
