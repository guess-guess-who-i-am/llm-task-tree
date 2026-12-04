import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecutionReassessment,isExecutionAdvice} from './execution-reassessment.js';
import {COMPLETION_REVIEW_TOOL,parseCompletionReview,buildCompletionReviewPrompt} from './node-completion-review.js';
import {NODE_EXECUTION_TOOL} from './adaptive-node-execution.js';

const response=(finishReason='tool_calls')=>({finishReason,text:'继续实际验证',toolCalls:[]});
test('review keeps its original optional goal field and rejects explicit contradictions',()=>{
  assert.ok(!COMPLETION_REVIEW_TOOL.function.parameters.required.includes('goalSatisfied'));
  const pass={verdict:'pass',reason:'本轮同步入口已实测恢复，历史积压不属于本轮',evidence:['用户入口新增任务']};
  assert.deepEqual(parseCompletionReview(JSON.stringify(pass)),pass);
  assert.throws(()=>parseCompletionReview(JSON.stringify({...pass,goalSatisfied:false})),{code:'COMPLETION_REVIEW_FAILED'});
  assert.ok(!buildCompletionReviewPrompt('修复同步入口').includes('必须显式判断goalSatisfied'));
});
test('workers get one replaceable goal notice initially and after three normal responses without allocation tools',()=>{
  const policy=createExecutionReassessment([],{goalContinuation:true});
  assert.deepEqual(policy.tools,[]);assert.deepEqual(policy.choiceTools,[]);
  assert.match(policy.request().message,/目标续进核对/);
  assert.equal(policy.request(),null);
  for(let cycle=0;cycle<3;cycle++){
    for(let n=0;n<3;n++){policy.observe(response());assert.equal(!!policy.request(),n===2);}
  }
  assert.equal(policy.request(),null);
  assert.ok(isExecutionAdvice({role:'system',content:'【目标续进核对】实际验证'}));
});
test('length, empty, filtered recovery and tool receipts do not advance the normal response counter',()=>{
  const policy=createExecutionReassessment([],{goalContinuation:true});policy.request();
  for(const r of [response('length'),response(''),{finishReason:'stop',text:'',toolCalls:[]},response('error')])policy.observe(r);
  for(let n=0;n<20;n++)policy.toolsCompleted([],[]);
  policy.observe(response(),{recovery:true});
  assert.equal(policy.request(),null);
  for(let n=0;n<3;n++)policy.observe(response());
  assert.match(policy.request().message,/目标续进核对/);
  const disabled=createExecutionReassessment([]);disabled.observe(response());assert.equal(disabled.request(),null);
});
test('a new user objective resets cadence; a resumed turn starts fresh and does not inherit paid reminders',()=>{
  const policy=createExecutionReassessment([],{goalContinuation:true});policy.request();
  policy.observe(response());policy.observe(response());
  assert.match(policy.request({newUser:true}).message,/最新用户/);
  policy.observe(response());assert.equal(policy.request(),null);
  const resumed=createExecutionReassessment([],{goalContinuation:true});
  assert.match(resumed.request().message,/目标续进核对/);
  assert.equal(resumed.request(),null);
});

test('a preparation notice is cleared only by success of its own task contract, not a reused ID',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL],{now:()=>0,goalContinuation:true});policy.request();
  const operation=(id,instruction,reason='original')=>({id,function:{name:NODE_EXECUTION_TOOL.function.name,arguments:JSON.stringify({reason,jobs:[{taskId:'same',instruction}]})}});
  const failed=operation('lost','implement sync');
  policy.delegationFailed({code:'DELEGATION_PREPARATION_FAILED',message:'original preparation unavailable'},failed);policy.request();
  const succeed=call=>policy.toolsCompleted([call],[{ok:true,message:{tool_call_id:call.id,name:call.function.name,content:'{"ok":true}'}}]);
  succeed(operation('unrelated','implement pharmacy'));
  for(let n=0;n<3;n++)policy.observe(response());
  assert.match(policy.request().message,/original preparation unavailable/);
  succeed(operation('retry','implement sync','retry rationale'));
  const cleared=policy.request();assert.ok(cleared,'the next existing request must replace the now-obsolete fault notice');
  assert.doesNotMatch(cleared.message,/original preparation unavailable/);
  for(let n=0;n<3;n++)policy.observe(response());
  assert.doesNotMatch(policy.request().message,/original preparation unavailable/);
});

test('an unidentified operation cannot match a success; a new user goal drops its obsolete notice',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL],{now:()=>0,goalContinuation:true});policy.request();
  const unknown={id:'unknown',function:{name:NODE_EXECUTION_TOOL.function.name,arguments:'{"jobs":[{"instruction":"unknown task"}]}'}};
  policy.delegationFailed({code:'DELEGATION_PREPARATION_FAILED',message:'unknown preparation'},unknown);policy.request();
  policy.toolsCompleted([unknown],[{ok:true,message:{tool_call_id:'unknown',name:unknown.function.name,content:'{"ok":true}'}}]);
  for(let n=0;n<3;n++)policy.observe(response());assert.match(policy.request().message,/unknown preparation/);
  assert.doesNotMatch(policy.request({newUser:true}).message,/unknown preparation/);
  const worker=createExecutionReassessment([],{goalContinuation:true});worker.delegationFailed({code:'DELEGATION_PREPARATION_FAILED',message:'irrelevant'},unknown);
  assert.doesNotMatch(worker.request().message,/irrelevant/);
});
