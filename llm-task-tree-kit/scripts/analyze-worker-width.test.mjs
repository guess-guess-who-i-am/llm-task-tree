import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeWorkerWidth} from './analyze-worker-width.mjs';
const timing=(n,model='same')=>({totalMs:20,rounds:[{model,tokenUsage:{inputTokens:n,outputTokens:1,totalTokens:n+1}}]});
const raw=()=>({finishedAt:'done',sourceUnchanged:true,design:{families:['complex'],widths:[1,8],repeats:1,model:'same'},cases:[
  {id:'single',family:'complex',width:1,repeat:0,status:'completed',eligible:true,wallMs:100,quality:{ok:true},run:{timing:timing(10)}},
  {id:'multi',family:'complex',width:8,repeat:0,status:'completed',eligible:true,wallMs:60,quality:{ok:true},run:{timing:timing(10)},parallelRun:{review:{status:'passed'},events:[
    {type:'worker_turn_timing',taskId:'a',timing:timing(30)},
    {type:'final_review_timing',role:'review',timing:timing(20)}
  ]}}
]});
test('offline correction counts final review, keeps node wall time, and does not mutate the raw observations',()=>{
  const input=raw(),before=JSON.stringify(input),r=analyzeWorkerWidth(input);
  assert.equal(JSON.stringify(input),before);
  assert.equal(r.samples[1].tokens.totalTokens,63);
  assert.equal(r.samples[1].tokens.complete,true);
  assert.equal(r.samples[1].finalReviewCount,1);
  assert.equal(r.pairs[0].speedup,100/60);
  assert.equal(r.pairs[0].tokenRatio,63/11);
});
test('a different final-review model excludes an otherwise passing speed pair',()=>{
  const input=raw();input.cases[1].parallelRun.events[1].timing=timing(20,'fallback');
  const r=analyzeWorkerWidth(input);
  assert.equal(r.samples[1].modelMatched,false);
  assert.equal(r.pairs[0].eligible,false);
  assert.equal(r.pairs[0].speedup,null);
});
test('width-only trials compare 8 against 3 within the same repeat, never an older single-agent run',()=>{
  const input=raw();input.design.widths=[3,8];input.cases[0].width=3;
  const r=analyzeWorkerWidth(input);
  assert.equal(r.widthPairs.length,1);
  assert.equal(r.widthPairs[0].reference,'single');
  assert.equal(r.widthPairs[0].speedup,100/60);
});
