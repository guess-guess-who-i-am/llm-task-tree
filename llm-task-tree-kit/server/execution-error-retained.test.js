import test from 'node:test';
import assert from 'node:assert/strict';
import {executionErrorDetails} from './execution-error.js';
test('execution error boundaries retain all recoverable stage locations',()=>{
  const retainedWorkspaces=[{workspacePath:'/reserve/candidate',role:'review-candidate'},{workspacePath:'/reserve/repair',role:'repair-worker'}];
  assert.deepEqual(executionErrorDetails(Object.assign(new Error('stopped repair'),{retainedWorkspaces})).retainedWorkspaces,retainedWorkspaces);
});

test('verified recovery survives nested error serialization without certifying unverified errors',()=>{
 const cause=Object.assign(new Error('真实五方案仍受阻'),{recoveryVerified:true,code:'DELIVERY_BLOCKED'});
 const outer=Object.assign(new Error('执行修复受阻'),{recoveryVerified:true,cause,
  review:{verdict:'blocked',recoveryVerified:true}});
 const saved=JSON.parse(JSON.stringify(executionErrorDetails(outer)));
 assert.equal(saved.recoveryVerified,true);assert.equal(saved.review.recoveryVerified,true);
 assert.equal(saved.cause.recoveryVerified,true);assert.equal(saved.cause.code,'DELIVERY_BLOCKED');
 assert.equal(executionErrorDetails(Object.assign(new Error('仅自称受阻'),{
  review:{verdict:'blocked'}})).recoveryVerified,undefined);
});
