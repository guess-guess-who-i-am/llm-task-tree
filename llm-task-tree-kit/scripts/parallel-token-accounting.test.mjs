import test from 'node:test';
import assert from 'node:assert/strict';
import {accountParallelTokens} from './parallel-token-accounting.mjs';
const timing=n=>({rounds:[{tokenUsage:{inputTokens:n,outputTokens:1,totalTokens:n+1}}]});
test('includes parent, each worker, each checker, summaries once; does not use delegation time as usage',()=>{
  const run={timing:{...timing(10),tools:[{toolName:'task_tree_plan_execute',durationMs:900}],summaryRequests:[{tokenUsage:{inputTokens:2,outputTokens:1,totalTokens:3}}]},integrationTimings:[{role:'review',timing:timing(20)}]};
  const p={events:[{type:'worker_turn_timing',taskId:'a',timing:timing(30)}, {type:'worker_integration_timing',taskId:'a',role:'review',timing:timing(40)}]};
  const cost=accountParallelTokens(run,p);
  assert.equal(cost.totalTokens,107); assert.equal(cost.countedRequests,5);assert.equal(cost.complete,true);
});
test('missing usage remains unknown, not zero-token success',()=>{
  const cost=accountParallelTokens({timing:{rounds:[{},...timing(10).rounds]}},null);
  assert.equal(cost.complete,false);assert.equal(cost.missingUsage,1);assert.equal(cost.totalTokens,11);
});
test('coordinator conflict resolver is included and uninstrumented standalone review makes the total incomplete',()=>{
  const p={review:{status:'passed'},events:[{type:'merge_resolver_turn_timing',taskId:'a',timing:timing(50)}]};
  const cost=accountParallelTokens({timing:timing(10)},p);
  assert.equal(cost.totalTokens,62);assert.ok(cost.roles.includes('a-resolve'));
  assert.equal(cost.complete,false);assert.equal(cost.missingUsage,1);
});
test('current final review counts model usage once and ignores scope/stage diagnostics',()=>{
  const p={review:{status:'passed'},events:[
    {type:'worker_turn_timing',taskId:'a',timing:timing(30)},
    {type:'final_review_timing',role:'review-stage',timing:timing(999)},
    {type:'final_review_timing',role:'review-scope',timing:timing(999)},
    {type:'final_review_timing',role:'review',timing:{...timing(20),summaryRequests:timing(2).rounds}}
  ]};
  const cost=accountParallelTokens({timing:timing(10)},p);
  assert.equal(cost.totalTokens,66);
  assert.equal(cost.countedRequests,4);
  assert.equal(cost.missingUsage,0);
  assert.equal(cost.complete,true);
  assert.ok(cost.roles.includes('integration-review'));
});
test('wrapped current review is counted while stage-only evidence remains incomplete',()=>{
  const p={review:{status:'passed'},events:[
    {type:'final_review_timing',detail:{role:'review',timing:timing(20)}}
  ]};
  assert.equal(accountParallelTokens({timing:timing(10)},p).totalTokens,32);
  assert.equal(accountParallelTokens({timing:timing(10)},p).complete,true);
  p.events=[{type:'final_review_timing',role:'review-stage',durationMs:200}];
  assert.equal(accountParallelTokens({timing:timing(10)},p).complete,false);
});
test('review without request timing cannot turn incomplete accounting into complete',()=>{
  const p={review:{status:'passed'},events:[{type:'final_review_timing',role:'review'}]};
  assert.equal(accountParallelTokens({timing:timing(10)},p).complete,false);
});
