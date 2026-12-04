import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecutionReassessment,CONTINUE_SINGLE_TOOL,INSPECT_FIRST_TOOL,ANSWER_ONLY_TOOL} from './execution-reassessment.js';
import {NODE_EXECUTION_TOOL,WORKER_SPLIT_TOOL} from './adaptive-node-execution.js';
import {ALLOCATION_GUIDANCE,COMPARE_EXECUTION_TOOL,compareExecutionPlans} from './execution-allocation.js';
const single={reason:'两个机械替换的交接开销超过节省',nextCheckpoint:'现有标签用例通过'};
const r=n=>({low:n,high:n});
const estimate={basis:'两个独立改动整体10秒，分工35秒',candidates:[
  {id:'whole',agents:1,readiness:'ready',tasks:[{id:'solve',seconds:r(10),tokens:r(100)}]},
  {id:'split',agents:2,readiness:'ready',tasks:[{id:'a',seconds:r(10),tokens:r(100)},{id:'b',seconds:r(10),tokens:r(100)},{id:'check',seconds:r(25),tokens:r(100),dependsOn:['a','b']}]}
]};

test('initial advice leaves business tools available without a required routing round',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL]);
  const hint=policy.request();
  assert.equal(hint.phase,'opportunity');assert.equal(hint.exclusive,false);assert.equal(hint.toolChoice,'auto');
  assert.equal(hint.tools,undefined);assert.equal(hint.message.split(ALLOCATION_GUIDANCE).length-1,1);
  assert.deepEqual(policy.tools,[INSPECT_FIRST_TOOL]);
  assert.deepEqual(policy.choiceTools,[COMPARE_EXECUTION_TOOL,CONTINUE_SINGLE_TOOL,ANSWER_ONLY_TOOL]);
  assert.equal(policy.continueSingle(single).mode,'single');
});
test('a caller already supplying the policy does not pay for another copy in advice',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL],{allocationGuidancePresent:true});
  assert.ok(!policy.request().message.includes(ALLOCATION_GUIDANCE));
});
test('comparison is local and optional for both initial and recursive agents',()=>{
  for(const tool of [NODE_EXECUTION_TOOL,WORKER_SPLIT_TOOL]){
    const policy=createExecutionReassessment([tool]);const result=compareExecutionPlans(estimate);
    assert.deepEqual(result.conditionalFastestPlanIds,['whole']);
    assert.equal(policy.inspectFirst({reason:'需核对输入',nextCheckpoint:'读取业务文件'}).mode,'discovery');
    assert.equal(policy.continueSingle(single).mode,'single');
    assert.equal(policy.request().toolChoice,'auto');
    assert.throws(()=>compareExecutionPlans({...estimate,candidates:[]}),/至少/);
  }
});
test('no split or structured review role gets extra allocation tools',()=>{
  const policy=createExecutionReassessment([]);assert.equal(policy.request(),null);
  assert.deepEqual(policy.tools,[]);assert.deepEqual(policy.choiceTools,[]);
  assert.ok(!createExecutionReassessment([NODE_EXECUTION_TOOL],{allowAnswerOnly:false}).choiceTools.includes(ANSWER_ONLY_TOOL));
});
test('advice is not repeated on every read, failure or model round',()=>{
  let now=0;const policy=createExecutionReassessment([NODE_EXECUTION_TOOL],{now:()=>now});
  policy.request();
  for(let i=0;i<50;i++){policy.toolsCompleted([{function:{name:'read_file'}}],[]);assert.equal(policy.request(),null);}
  now=600001;const hint=policy.request();assert.equal(hint.exclusive,false);assert.equal(hint.toolChoice,'auto');
  assert.equal(policy.request(),null);
});
test('preparation faults retain diagnostics without hiding repair or business tools',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL]);
  policy.delegationFailed({code:'DELEGATION_PREPARATION_FAILED',stage:'delegation-checkpoint',message:'EACCES fixture'});
  const hint=policy.request();assert.equal(hint.exclusive,false);assert.equal(hint.toolChoice,'auto');assert.equal(hint.tools,undefined);
  assert.match(hint.message,/EACCES fixture/);assert.match(hint.message,/delegation-checkpoint/);
  assert.equal(policy.continueSingle(single).mode,'single');
});
test('successful delegation clears stale preparation advice',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL],{now:()=>0});policy.request();
  policy.delegationFailed({code:'DELEGATION_PREPARATION_FAILED',message:'stale'});
  const call={id:'split',function:{name:NODE_EXECUTION_TOOL.function.name}};
  policy.toolsCompleted([call],[{ok:true,message:{tool_call_id:'split',name:call.function.name}}]);
  assert.equal(policy.request(),null);
});
