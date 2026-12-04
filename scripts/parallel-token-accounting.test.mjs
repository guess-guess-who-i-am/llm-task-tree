import test from 'node:test';
import assert from 'node:assert/strict';
import {accountParallelTokens,accountParallelModelRounds} from './parallel-token-accounting.mjs';

test('round accounting does not count a usage projection or duplicated timing as another inference',()=>{
 const measured={rounds:[{round:1,totalMs:2000,attempts:[{requestId:'retry',status:502},{requestId:'accepted',status:200}]}]};
 const summary=accountParallelModelRounds({timing:measured},{events:[{type:'worker_turn_timing',timing:structuredClone(measured)}],
  supervision:{modelUsageReceipts:{accepted:{sent:true},untimed:{sent:true}}}});
 assert.equal(summary.modelRounds,1);assert.equal(summary.modelSeconds,2);
 assert.equal(summary.duplicateTimedProjections,1);assert.equal(summary.observedApiRequests,3);
 assert.equal(summary.untimedRequests,1);assert.equal(summary.identityUnknownRounds,0);
});
test('unidentified rounds remain explicit and are not collapsed merely for equal durations',()=>{
 const summary=accountParallelModelRounds({timing:{rounds:[{totalMs:1000},{totalMs:1000}]}},null);
 assert.equal(summary.modelRounds,2);assert.equal(summary.identityUnknownRounds,2);assert.equal(summary.modelSeconds,2);
 assert.equal(summary.observedApiRequests,0);
});
test('missing durations stay explicit and standalone summaries are requests, not business iterations',()=>{
 const summary=accountParallelModelRounds({timing:{rounds:[{requestId:'unmeasured'}],summaryRequests:[{requestId:'compaction'}]}},null);
 assert.equal(summary.modelRounds,1);assert.equal(summary.timingUnknownRounds,1);
 assert.equal(summary.modelSeconds,0);assert.equal(summary.observedApiRequests,2);
 assert.equal(summary.untimedRequests,0);
});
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
test('review repair agents count as real requests, and missing repair timing stays unknown',()=>{
  const p={reviewRepairs:[{taskId:'repair-a',timing:timing(50)}],events:[]};
  const cost=accountParallelTokens({timing:timing(10)},p);
  assert.equal(cost.totalTokens,62);
  assert.equal(cost.countedRequests,2);
  assert.ok(cost.roles.includes('repair-a-repair'));
  p.reviewRepairs.push({taskId:'repair-b',status:'failed'});
  const missing=accountParallelTokens({timing:timing(10)},p);
  assert.equal(missing.totalTokens,62);assert.equal(missing.complete,false);assert.equal(missing.missingUsage,1);
});
test('a model request projected at both parent and review boundaries is charged once by identity',()=>{
  const t={rounds:[{attempts:[{requestId:'same-actual-request',status:200}],...timing(20).rounds[0]}]};
  const p={events:[{type:'final_review_timing',role:'review',timing:structuredClone(t)}]};
  const cost=accountParallelTokens({integrationTimings:[{role:'review',timing:t}]},p);
  assert.equal(cost.totalTokens,21);assert.equal(cost.countedRequests,1);assert.equal(cost.deduplicatedRequests,1);
});
test('a retry without usage is unknown billed work even if the final accepted response has usage',()=>{
  const cost=accountParallelTokens({timing:{rounds:[{attempts:[{requestId:'timed-out',status:null},{requestId:'accepted',status:200}],...timing(20).rounds[0]}]}},null);
  assert.equal(cost.totalTokens,21);assert.equal(cost.unreportedAttempts,1);assert.equal(cost.complete,false);
});
test('legacy standalone repair without execution usage cannot be reported as complete',()=>{
  const cost=accountParallelTokens({timing:timing(10),events:[{type:'repairing'}]},null);
  assert.equal(cost.totalTokens,11);assert.equal(cost.complete,false);assert.equal(cost.missingUsage,1);
  const reported=accountParallelTokens({timing:timing(10),events:[{type:'repairing'}],integrationTimings:[{role:'repair',timing:timing(20)}]},null);
  assert.equal(reported.totalTokens,32);assert.equal(reported.complete,true);
});

const receipt=(input,output,cached)=>({sent:true,reported:true,usage:{inputTokens:input,outputTokens:output,...(cached===undefined?{}:{cachedInputTokens:cached})}});
test('supervision receipts include each paid request and preserve missing usage as unknown',()=>{
  const p={supervision:{modelUsageReceipts:{a:receipt(100,5,80),b:receipt(20,2,0),pending:{sent:true}}}};
  const cost=accountParallelTokens({},p);
  assert.equal(cost.totalTokens,127);assert.equal(cost.countedRequests,2);
  assert.equal(cost.missingUsage,1);assert.equal(cost.complete,false);
  assert.ok(cost.roles.includes('supervision'));
  assert.equal(cost.cache.cachedInputTokens,80);assert.equal(cost.cache.uncachedInputTokens,40);
  assert.equal(cost.cache.reportedRequests,2);
});
test('request IDs deduplicate receipts globally across timing, supervision and peer roles',()=>{
  const t={rounds:[{attempts:[{requestId:'a',status:200}],tokenUsage:{inputTokens:100,outputTokens:5,totalTokens:105}}]};
  const p={events:[{type:'peer_answer_turn_timing',taskId:'peer-b',timing:t}],supervision:{modelUsageReceipts:{a:receipt(100,5,80)}},peerMessages:[{modelUsageReceipts:{a:receipt(100,5,80),b:receipt(20,2)}}]};
  const cost=accountParallelTokens({timing:t},p);
  assert.equal(cost.totalTokens,127);assert.equal(cost.countedRequests,2);assert.equal(cost.complete,true);
  assert.equal(cost.deduplicatedRequests,3);assert.equal(cost.cache.cachedInputTokens,80);
  assert.equal(cost.cache.unknownRequests,1);
  assert.ok(cost.roles.some(role=>role.includes('peer')));
});
test('each retry is keyed separately so receipts can recover a formerly unknown billed attempt',()=>{
  const t={rounds:[{attempts:[{requestId:'retry',status:502},{requestId:'accepted',status:200}],tokenUsage:{inputTokens:20,outputTokens:1,totalTokens:21}}]};
  const p={supervision:{modelUsageReceipts:{retry:receipt(10,2),accepted:receipt(20,1)}}};
  const cost=accountParallelTokens({timing:t},p);
  assert.equal(cost.totalTokens,33);assert.equal(cost.countedRequests,2);
  assert.equal(cost.unreportedAttempts,0);assert.equal(cost.missingUsage,0);assert.equal(cost.complete,true);
});
test('unknown timing usage is recovered by a later receipt instead of becoming a duplicate zero',()=>{
  const cost=accountParallelTokens({timing:{rounds:[{attempts:[{requestId:'a',status:200}]}]}},{supervision:{modelUsageReceipts:{a:receipt(10,2)}}});
  assert.equal(cost.totalTokens,12);assert.equal(cost.missingUsage,0);assert.equal(cost.complete,true);
});
test('unmeasured peer answer and continuation calls keep accounting incomplete',()=>{
  const p={peerMessages:[{id:'peer-request',status:'answered'}],events:[{type:'peer_answered',requestId:'peer-request'},{type:'peer_continued',requestId:'peer-request'}]};
  const cost=accountParallelTokens({timing:timing(10)},p);
  assert.equal(cost.totalTokens,11);assert.equal(cost.missingUsage,2);assert.equal(cost.complete,false);
});
test('a total without input/output detail does not claim zero input, output or complete coverage',()=>{
  const cost=accountParallelTokens({timing:{rounds:[{tokenUsage:{totalTokens:12}}]}},null);
  assert.equal(cost.totalTokens,12);assert.equal(cost.complete,false);assert.equal(cost.missingTokenDetails,1);
});
test('measuring one peer call does not hide unknown usage for other peer calls',()=>{
  const p={events:[
    {type:'peer_answer_turn_timing',requestId:'first',timing:timing(20)},
    {type:'peer_answered',requestId:'first'},
    {type:'peer_continued',requestId:'first'},
    {type:'peer_answered',requestId:'second'}
  ]};
  const cost=accountParallelTokens({timing:timing(10)},p);
  assert.equal(cost.totalTokens,32);assert.equal(cost.missingUsage,2);assert.equal(cost.complete,false);
});
