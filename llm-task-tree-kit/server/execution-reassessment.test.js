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

test('event command waits reopen a business checkpoint only after actual successful completion',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL],{now:()=>0});policy.request();policy.continueSingle(single);
  const call={id:'wait',function:{name:'command_session',arguments:JSON.stringify({sessionId:'actual-test',action:'wait'})}};
  const receipt=result=>[{ok:true,message:{tool_call_id:call.id,name:call.function.name,content:JSON.stringify(result)}}];
  for(const result of [{running:true,wakeReason:'output'},{running:true,wakeReason:'guidance'},{running:false,exitCode:1},{running:false,cancelled:true,exitCode:0}]){
    policy.toolsCompleted([call],receipt(result));assert.equal(policy.request(),null);
  }
  policy.toolsCompleted([call],receipt({running:false,exitCode:0,wakeReason:'exit'}));
  assert.ok(policy.request());assert.equal(policy.request(),null);
});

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
  const call={id:'split',function:{name:NODE_EXECUTION_TOOL.function.name,arguments:JSON.stringify({jobs:[{taskId:'original',instruction:'resume original contract'}]})}};
  policy.delegationFailed({code:'DELEGATION_PREPARATION_FAILED',message:'stale'},call);
  policy.toolsCompleted([call],[{ok:true,message:{tool_call_id:'split',name:call.function.name}}]);
  assert.equal(policy.request(),null);
});

test('a completed investigation checkpoint reopens allocation before the timer without forcing a routing round',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL],{now:()=>0,allocationGuidancePresent:true});
  policy.request();policy.inspectFirst({reason:'查明模块接口',nextCheckpoint:'接口资料读取完成'});
  assert.equal(policy.request(),null);
  const call={id:'business',function:{name:'read_file',arguments:JSON.stringify({path:'src/contracts.js'})}};
  policy.toolsCompleted([call],[{ok:true,message:{tool_call_id:call.id,name:call.function.name}}]);
  const hint=policy.request();assert.ok(hint,'successful business evidence must reopen a pending checkpoint');
  assert.equal(hint.toolChoice,'auto');assert.equal(hint.exclusive,false);
  assert.match(hint.message,/接口资料读取完成/);assert.ok(!hint.message.includes(ALLOCATION_GUIDANCE));
  for(let i=0;i<10;i++){policy.toolsCompleted([call],[{ok:true,message:{tool_call_id:call.id,name:call.function.name}}]);assert.equal(policy.request(),null);}
});

test('single-stage checkpoints reopen once after evidence, never on failed or instruction-only tools',()=>{
  const policy=createExecutionReassessment([WORKER_SPLIT_TOOL],{now:()=>0});policy.request();policy.continueSingle(single);
  const call={id:'e',function:{name:'read_file',arguments:JSON.stringify({path:'AGENTS.md'})}};
  const receipt=ok=>[{ok,message:{tool_call_id:call.id,name:call.function.name}}];
  policy.toolsCompleted([call],receipt(true));assert.equal(policy.request(),null);
  call.function.arguments=JSON.stringify({path:'src/module.js'});
  policy.toolsCompleted([call],receipt(false));assert.equal(policy.request(),null);
  policy.toolsCompleted([call],receipt(true));assert.ok(policy.request());assert.equal(policy.request(),null);
});


test('batched business reads reopen checkpoints but rule-only batches do not',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL],{now:()=>0});policy.request();policy.inspectFirst({reason:'读取接口',nextCheckpoint:'接口已知'});
  const call={id:'batch',function:{name:'read_files',arguments:JSON.stringify({files:[{path:'AGENTS.md'},{path:'.agents/skills/a/SKILL.md'}]})}};
  const receipts=[{ok:true,message:{tool_call_id:call.id,name:call.function.name}}];
  policy.toolsCompleted([call],receipts);assert.equal(policy.request(),null);
  call.function.arguments=JSON.stringify({files:[{path:'AGENTS.md'},{path:'src/api.js'}]});
  policy.toolsCompleted([call],receipts);assert.ok(policy.request());assert.equal(policy.request(),null);
});

test('a checkpoint choice cannot reuse business evidence from the same tool batch',()=>{
  const policy=createExecutionReassessment([NODE_EXECUTION_TOOL],{now:()=>0});policy.request();
  const read={id:'read',function:{name:'read_file',arguments:JSON.stringify({path:'src/api.js'})}};
  const choice={id:'choice',function:{name:'task_tree_continue_single'}};
  policy.continueSingle(single);
  const receipts=[read,choice].map(call=>({ok:true,message:{tool_call_id:call.id,name:call.function.name}}));
  policy.toolsCompleted([read,choice],receipts);assert.equal(policy.request(),null);
  policy.toolsCompleted([read],receipts.slice(0,1));assert.ok(policy.request());
});


test('a yielded command only reopens a checkpoint after successful completion, not control acknowledgements',()=>{
 const policy=createExecutionReassessment([WORKER_SPLIT_TOOL],{now:()=>0});policy.request();policy.continueSingle(single);
 const call={id:'cmd',function:{name:'exec_command',arguments:JSON.stringify({command:'long-build'})}};
 const receive=result=>policy.toolsCompleted([call],[{ok:true,message:{tool_call_id:call.id,name:call.function.name,content:JSON.stringify(result)}}]);
 receive({ok:true,running:true,sessionId:'s',stdout:''});assert.equal(policy.request(),null,'starting is not completed evidence');
 call.function={name:'command_session',arguments:JSON.stringify({sessionId:'s',action:'poll'})};
 receive({ok:true,running:true,sessionId:'s',stdout:'still working'});assert.equal(policy.request(),null);
 call.function.arguments=JSON.stringify({sessionId:'s',action:'stop'});
 receive({ok:true,running:false,exitCode:0});assert.equal(policy.request(),null,'stopping is not completed business evidence');
 call.function.arguments=JSON.stringify({sessionId:'s',action:'write',input:'go'});
 receive({ok:true,running:false,exitCode:0});assert.equal(policy.request(),null);
 call.function.arguments=JSON.stringify({sessionId:'s',action:'poll'});
 receive({ok:true,running:false,exitCode:0,stdout:'PASS'});assert.ok(policy.request());assert.equal(policy.request(),null);
});


test('a command batch with only running children does not consume a pending checkpoint',()=>{
 const policy=createExecutionReassessment([NODE_EXECUTION_TOOL],{now:()=>0});policy.request();policy.inspectFirst({reason:'检查构建结果',nextCheckpoint:'构建完成'});
 const call={id:'batch',function:{name:'exec_commands',arguments:JSON.stringify({commands:[{id:'a',command:'a'},{id:'b',command:'b'}]})}};
 const receive=results=>policy.toolsCompleted([call],[{ok:true,message:{tool_call_id:call.id,name:call.function.name,content:JSON.stringify({ok:true,results})}}]);
 receive([{running:true},{running:true}]);assert.equal(policy.request(),null);
 receive([{running:true},{running:false,exitCode:0}]);assert.ok(policy.request());
});


test('a persisted goal transition reopens remaining-work allocation without a prior checkpoint ritual',()=>{
 const policy=createExecutionReassessment([WORKER_SPLIT_TOOL],{now:()=>0,allocationGuidancePresent:true});policy.request();
 const call={id:'goal',function:{name:'task_tree_write',arguments:'{}'}};
 const change={kind:'node-field',nodeId:'ROOT',field:'CurrentResult',before:'构建中',after:'构建完成，尚需接口修复和独立页面修正'};
 const receive=value=>policy.toolsCompleted([call],[{ok:true,message:{tool_call_id:call.id,name:call.function.name,content:JSON.stringify(value)}}]);
 receive({ok:true,changes:[change]});assert.equal(policy.request(),null,'unverified intent is not a persisted transition');
 const persisted={ok:true,file:'trees/project.md',receiptVerification:{readBack:true},changes:[change]};
 receive(persisted);const hint=policy.request();assert.ok(hint);assert.match(hint.message,/直接复用本轮写树回执/);assert.doesNotMatch(hint.message,/接口修复和独立页面修正/);assert.equal(hint.toolChoice,'auto');
 assert.equal(policy.request(),null);receive(persisted);assert.equal(policy.request(),null);
 receive({...persisted,changes:[{...change,field:'Notes',after:'format only'}]});assert.equal(policy.request(),null);
});

test('a verified product patch reopens allocation on an existing request without a tree-write ritual',()=>{
 const policy=createExecutionReassessment([WORKER_SPLIT_TOOL],{now:()=>0,allocationGuidancePresent:true});policy.request();
 const call={id:'patch',function:{name:'apply_patch',arguments:'{}'}};
 const result={ok:true,running:false,exitCode:0,implementation:'codex-standalone-apply-patch',changes:[
  {path:'/project/src/login.js',action:'update',verified:true,sha256:'a'.repeat(64)}
 ]};
 const receive=()=>policy.toolsCompleted([call],[{ok:true,message:{tool_call_id:call.id,name:call.function.name,content:JSON.stringify(result)}}]);
 receive();const hint=policy.request();assert.ok(hint);assert.match(hint.message,/文件改动/);assert.doesNotMatch(hint.message,/目标状态刚发生已落盘变化/);
 assert.equal(hint.toolChoice,'auto');assert.equal(hint.exclusive,false);assert.equal(policy.request(),null);
 receive();assert.equal(policy.request(),null,'same persisted bytes do not buy another allocation opportunity');
});
