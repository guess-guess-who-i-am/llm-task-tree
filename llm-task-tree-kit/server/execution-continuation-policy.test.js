import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCompletionReview,COMPLETION_REVIEW_TOOL,buildCompletionReviewPrompt} from './node-completion-review.js';

test('review retains the original contract without a new mandatory goal declaration',()=>{
  assert.ok(!COMPLETION_REVIEW_TOOL.function.parameters.required.includes('goalSatisfied'));
  const original={verdict:'pass',reason:'实际入口符合本次要求',evidence:['入口已验证']};
  assert.equal(parseCompletionReview(JSON.stringify(original)).verdict,'pass');
  assert.throws(()=>parseCompletionReview(JSON.stringify({...original,goalSatisfied:false})),/矛盾/);
  assert.ok(!buildCompletionReviewPrompt('本次同步修复').includes('必须显式判断goalSatisfied'));
});

import {initialExecutionDecision,createExecutionReassessment} from './execution-reassessment.js';
import {WORKER_SPLIT_TOOL} from './adaptive-node-execution.js';
test('authorized repair advice keeps solvable work with its executor',()=>{
  const message=initialExecutionDecision('task_tree_split_work',true,false);
  assert.doesNotMatch(message,/仍未解决时直接如实报告未完成|由宿主保留候选并重新验收/);
  assert.match(message,/当前会话.*(?:解决|修复)/);
  assert.match(message,/确实.*(?:不可|无法)/);
});
test('structured recovery clears resolved faults on the next existing request without planning tools or a cadence dependency',()=>{
  const policy=createExecutionReassessment([WORKER_SPLIT_TOOL],{allowAllocation:false});
  assert.deepEqual(policy.tools,[]);assert.deepEqual(policy.choiceTools,[]);assert.equal(policy.request(),null);
  const call={id:'attempt',function:{name:WORKER_SPLIT_TOOL.function.name,arguments:JSON.stringify({jobs:[{taskId:'helper',instruction:'parse input'}]})}};
  policy.delegationFailed({code:'DELEGATION_PREPARATION_FAILED',stage:'checkpoint',message:'fixture preparation failure'},call);
  assert.match(policy.request().message,/fixture preparation failure/);
  policy.toolsCompleted([call],[{ok:true,message:{tool_call_id:call.id,name:call.function.name}}]);
  assert.equal(policy.request().message,'');assert.equal(policy.request(),null);
});
