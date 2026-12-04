import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecutionReassessment} from './execution-reassessment.js';
import {WORKER_SPLIT_TOOL} from './adaptive-node-execution.js';
import {validateParallelJobs} from './codex-coordinator.js';

const read={type:'function',function:{name:'read_file'}};
const policy=()=>createExecutionReassessment([WORKER_SPLIT_TOOL,read]);
const receipt=name=>[[{id:'x',function:{name}}],[{ok:true,message:{tool_call_id:'x',name}}]];

test('initial routing never hides the real business tools',()=>{
  // A first request returns no extra advice at all, which is the point: the
  // host no longer narrows the catalogue to steer a choice. When advice exists
  // it must still carry every business tool.
  const initial=policy().request();
  if(initial?.tools)assert.ok(initial.tools.some(tool=>tool.function.name==='read_file'));
  const gate=policy();
  gate.toolsCompleted(...receipt('read_file'));
  const after=gate.request();
  if(after?.tools)assert.ok(after.tools.some(tool=>tool.function.name==='read_file'),
    'advice never removes business tools');
});
test('rules and focus receipts never finish discovery, and none of them blocks the execution tools',()=>{
  const gate=policy();
  gate.inspectFirst({reason:'需要业务输入',nextCheckpoint:'确认消费者调用链'});
  for(const name of ['skills_read','task_tree_focus','agent_list']){
    gate.toolsCompleted(...receipt(name));
    // Reading rules and index entries is never domain evidence, and the host no
    // longer converts that state into a forced multiple-choice round: the
    // execution tools stay available throughout.
    const current=gate.request();
    if(current)assert.notEqual(current.exclusive,true,'no stage may lock the tool set');
  }
  const [calls,receipts]=receipt('read_file');
  calls[0].function.arguments=JSON.stringify({path:'AGENTS.md'});
  gate.toolsCompleted(calls,receipts);
  const afterRules=gate.request();
  if(afterRules)assert.notEqual(afterRules.exclusive,true,'reading rules does not force a choice round');
  const choice=gate.request();
  if(choice)assert.equal(choice.toolChoice==='required',false,'tools remain optional, not mandated');
  const fresh=policy();
  fresh.toolsCompleted(...receipt('read_file'));
  const withTools=fresh.request();
  if(withTools?.tools)assert.ok(withTools.tools.some(tool=>tool.function.name==='task_tree_continue_single'),
    'the single-work option stays reachable without a host-forced turn');
});
test('ordinary bounded work can stay single when evidenced coordination cost exceeds benefit',()=>{
  const gate=policy();
  gate.toolsCompleted(...receipt('read_file'));
  const result=gate.continueSingle({category:'coordination_cost',reason:'两段逻辑共用一个短调用链，交接成本超过节省',
    scope:'修复消费者的空输入处理并跑现有边界测试',evidence:['调用链只有一个消费者，现有测试覆盖同一个模块'],nextCheckpoint:'定向边界测试通过'});
  assert.equal(result.mode,'single');assert.equal(gate.request().exclusive,false);assert.equal(gate.request(),null);
});
test('none placeholders and duplicated scopes cannot become executable work',()=>{
  const task={taskId:'a',nodeId:'ROOT',instruction:'none',title:'none',acceptanceCriteria:['none']};
  for(const word of ['none',' N/A ','null','无任务','待填写','<填写你的项目目标>'])
    assert.throws(()=>validateParallelJobs([{...task,instruction:word}]),/空任务|占位/);
  assert.throws(()=>validateParallelJobs([{...task,instruction:'实现真实接口',acceptanceCriteria:['none']}]),/空任务|占位/);
  assert.throws(()=>validateParallelJobs(['a','b'].map(taskId=>({taskId,nodeId:'ROOT',instruction:'实现同一独立交付物'}))),/重复.*范围/);
  assert.equal(validateParallelJobs([{taskId:'research',nodeId:'ROOT',instruction:'核对接口错误语义并给出引用证据',writeSet:[]}]).length,1,
    'read-only investigation remains legitimate without manufactured file edits');
});
