import test from 'node:test';
import assert from 'node:assert/strict';
import {auditRecent, replayRepeatSelection, allSuccessBounds} from './audit-allocation-evidence.mjs';

test('incomplete usage and unknown repaired count cannot become paired training labels', () => {
  const make = (n, extra = {}) => ({id:`task-w${n}`, requestedWorkers:n, countVerified:true,
    modeMatched:true, completeDelivery:true, validation:{ok:true}, tokens:{complete:true}, ...extra});
  const good = [make(1), make(2)];
  assert.equal(auditRecent(good).fullCostPairs, 1);
  assert.equal(auditRecent([make(1,{tokens:{complete:false}}),make(2)]).fullCostPairs, 0);
  const unknown = auditRecent([make(1),make(2,{countVerified:false})]);
  assert.equal(unknown.fullCostPairs, 0);
  assert(unknown.fixedPairs[0].reasons.includes('unverified-execution-count'));
});
test('all-one automatic selections do not test count discrimination', () => {
  const rows=['a','b','c'].map(x=>({id:x+'-wauto',requestedWorkers:'auto',observedInitialWorkers:1,
    completeDelivery:true,validation:{ok:true},status:'completed'}));
  assert.equal(auditRecent(rows).automatic.delivered, 3);
  assert.equal(auditRecent(rows).automatic.selectionDiscriminationTested, false);
  assert.throws(()=>auditRecent([...rows,rows[0]]),/Duplicate/);
});
test('repeat replay cannot peek at evaluation results or discard failures and missing costs', () => {
  const c=(width,repeat,wallMs,extra={})=>({id:`x-w${width}-r${repeat}`,family:'x',width,repeat,
    wallMs,status:'completed',quality:{ok:true},eligible:true,modelMatched:true,
    tokens:{complete:true,totalTokens:10*width},...extra});
  const cases=[c(1,0,100),c(2,0,200),c(1,1,50,{status:'failed',eligible:false,tokens:{complete:false,totalTokens:3}}),c(2,1,10)];
  const p=replayRepeatSelection(cases).policies.find(p=>p.id==='repeat0-fastest-success');
  assert.equal(p.selections[0].width,1);
  assert.equal(p.denominator,1);assert.equal(p.qualified,0);
  assert.equal(p.allAttemptMeanSeconds,0.05);assert.equal(p.allAttemptMeanTokens,null);
  assert.throws(()=>replayRepeatSelection(cases.slice(1)),/Expected one/);
});
test('a model switch is visible as delivered but not same-model qualified', () => {
  const cases=[0,1].flatMap(repeat=>[1,2].map(width=>({id:`x-${width}-${repeat}`,family:'x',width,repeat,
    wallMs:100*width,status:'completed',quality:{ok:true},eligible:true,
    modelMatched:!(repeat===1&&width===1),tokens:{complete:true,totalTokens:width}})));
  const p=replayRepeatSelection(cases).policies[0];
  assert.equal(p.delivered,1);assert.equal(p.qualified,0);
});
test('three successes do not establish population accuracy of one', () => {
  const b=allSuccessBounds(3);
  assert(Math.abs(b.twoSidedLower-0.2924017738212866)<1e-12);
  assert.throws(()=>allSuccessBounds(0));assert.throws(()=>allSuccessBounds(3,1));
});
