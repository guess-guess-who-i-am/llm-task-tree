import test from 'node:test';
import assert from 'node:assert/strict';
import {recordAgentActivity} from './agent-activity.js';

test('governance reads cannot count as domain progress or leak arguments into persisted activity',()=>{
  const job={};
  for(const path of ['AGENTS.md','/Users/fixture/.agents/skills/debug/SKILL.md','llm-task-tree/AGENTS.node-writing.md']){
    recordAgentActivity(job,{method:'tool/started',params:{toolCallId:'read',toolName:'read_file',arguments:{path,private:'not-persisted'}}});
    recordAgentActivity(job,{method:'tool/completed',params:{toolCallId:'read',toolName:'read_file',result:{ok:true}}});
  }
  assert.equal(job.substantiveToolCount||0,0);
  assert.doesNotMatch(JSON.stringify(job),/not-persisted|SKILL.md/);
  recordAgentActivity(job,{method:'tool/started',params:{toolCallId:'domain',toolName:'read_file',arguments:{path:'src/service.js'}}});
  recordAgentActivity(job,{method:'tool/completed',params:{toolCallId:'domain',toolName:'read_file',result:{ok:true}}});
  assert.equal(job.substantiveToolCount,1,'read-only domain investigation is valid progress');
});

test('request accounting accumulates across rounds and retries, deduplicates receipts and keeps missing usage visible',()=>{
  const job={};
  const sent=id=>recordAgentActivity(job,{method:'model/request-sent',params:{requestId:id,round:1,attempt:1}});
  const used=(id,inputTokens,outputTokens)=>recordAgentActivity(job,{method:'model/usage',params:{requestId:id,usage:{inputTokens,outputTokens},secret:'not persisted'}});
  sent('a');sent('a');sent('b');used('b',100,8);used('b',100,8);
  sent('c');used('c',120,12);
  assert.deepEqual(job.modelUsage,{requests:3,reportedRequests:2,inputTokens:220,outputTokens:20});
  assert.doesNotMatch(JSON.stringify(job),/not persisted/);
  const resumed=JSON.parse(JSON.stringify(job));
  used('c',120,12);
  recordAgentActivity(resumed,{method:'model/usage',params:{requestId:'c',usage:{inputTokens:120,outputTokens:12}}});
  assert.deepEqual(resumed.modelUsage,job.modelUsage,'restart does not double count a delivered receipt');
});

test('actual model request records model and effort in branch progress', () => {
  const job = {};
  const trace = recordAgentActivity(job, { method: 'model/request-sent', params: {
    model: 'test-model', reasoningEffort: 'high', round: 2, attempt: 1, message: '请求 test-model · 推理强度 high', apiKey: 'not-copied'
  } });
  assert.equal(job.requestActivity.model, 'test-model');
  assert.equal(job.requestActivity.reasoningEffort, 'high');
  assert.equal(job.requestActivity.status, 'waiting');
  assert.equal(trace.reasoningEffort, 'high');
  assert.match(job.activity.label, /high/);
  assert.doesNotMatch(JSON.stringify(job), /not-copied/);
});

test('a yielded command is shown as running rather than a completed shell command',()=>{
  const job={};
  recordAgentActivity(job,{method:'tool/started',params:{toolCallId:'c',toolName:'exec_command'}});
  recordAgentActivity(job,{method:'tool/completed',params:{toolCallId:'c',toolName:'exec_command',result:{ok:true,running:true,sessionId:'session-a',elapsedMs:10000}}});
  assert.match(job.activity.label,/命令仍在运行/);
  recordAgentActivity(job,{method:'tool/completed',params:{toolCallId:'p',toolName:'command_session',result:{ok:false,running:false,sessionId:'session-a',cancelled:true}}});
  assert.match(job.activity.label,/已停止此命令/);
});

test('execution strategy reasons and checkpoints remain traceable after normal output overwrites current activity',()=>{
  const job={};
  const trace=recordAgentActivity(job,{method:'execution/strategy',params:{mode:'single',reason:'先发布公共ID映射',nextCheckpoint:'映射测试完成',message:'先发布公共ID映射'}});
  assert.equal(job.executionStrategy.reason,'先发布公共ID映射');
  assert.equal(job.executionStrategy.nextCheckpoint,'映射测试完成');
  assert.equal(job.strategyHistory.length,1);
  assert.equal(trace.method,'execution/strategy');
  recordAgentActivity(job,{method:'model/request-started',params:{round:4}});
  assert.equal(job.strategyHistory[0].reason,'先发布公共ID映射');
});

test('existing notification-only strategy messages preserve the complete decision without tool payloads',()=>{
  const job={};const message='继续单 Agent：先统一输入；下次成果检查点：输入核对后';
  recordAgentActivity(job,{method:'execution/strategy',params:{mode:'single',message,arguments:{secret:'not persisted'}}});
  assert.equal(job.executionStrategy.message,message);
  assert.equal(job.strategyHistory[0].message,message);
  assert.doesNotMatch(JSON.stringify(job),/secret|not persisted/);
});

test('branch compaction and retry activity are visible without copying summaries or reasoning',()=>{
  const job={};
  recordAgentActivity(job,{method:'context/compaction-started',params:{message:'正在整理上下文',inputTokens:40000,summary:'private summary'}});
  assert.equal(job.contextActivity.status,'started');assert.match(job.activity.label,/上下文/);
  recordAgentActivity(job,{method:'context/compaction-completed',params:{message:'上下文整理完成',beforeTokens:40000,afterTokens:3000}});
  assert.equal(job.contextActivity.afterTokens,3000);assert.equal(job.contextActivity.status,'completed');
  recordAgentActivity(job,{method:'model/request-retrying',params:{message:'连接恢复中',attempt:2}});
  assert.equal(job.requestActivity.attempt,2);
  assert.doesNotMatch(JSON.stringify(job),/private summary/);
});

test('completed compaction episodes accumulate across stopped turns independently of summary chunks',()=>{
  let job={};
  recordAgentActivity(job,{method:'context/compaction-started',params:{}});
  for(const startedAt of ['one','two'])recordAgentActivity(job,{method:'context/summary-completed',params:{startedAt,status:'completed',totalMs:10}});
  recordAgentActivity(job,{method:'context/compaction-completed',params:{durationMs:25}});
  assert.equal(job.contextCompactions,1);
  assert.equal(job.summaryTotals.requests,2);
  job=JSON.parse(JSON.stringify(job));
  recordAgentActivity(job,{method:'context/compaction-started',params:{}});
  recordAgentActivity(job,{method:'context/compaction-retrying',params:{attempt:1}});
  assert.equal(job.contextCompactions,1,'incomplete work and retries are not completed episodes');
  recordAgentActivity(job,{method:'context/compaction-completed',params:{durationMs:15}});
  assert.equal(job.contextCompactions,2,'completion is counted before any final turn result');
});

test('delivery blockers persist visibly across model requests and clear only on actual resolution',()=>{
  const job={};
  recordAgentActivity(job,{method:'execution/delivery',params:{status:'action-required',message:'交付无进展，正在要求实际工具动作',
    issues:[{path:'src/example.py',code:'DELIVERY_INVALID_TREE_TARGET',reason:'源码不能校验树节点',privatePayload:'not copied'}]}});
  recordAgentActivity(job,{method:'model/request-started',params:{round:100}});
  assert.equal(job.deliveryActivity.status,'action-required');
  assert.equal(job.deliveryActivity.issues[0].code,'DELIVERY_INVALID_TREE_TARGET');
  assert.equal(job.activity.label,'等待模型响应');
  assert.doesNotMatch(JSON.stringify(job),/privatePayload|not copied/);
  recordAgentActivity(job,{method:'execution/delivery',params:{status:'resolved',issues:[],message:'交付缺项已解决'}});
  assert.equal(job.deliveryActivity.status,'resolved');
  recordAgentActivity(job,{method:'model/request-started',params:{round:101}});
  assert.doesNotMatch(job.activity.label,/交付无进展/);
});

test('delivery status is not copied into every later activity label',()=>{
  const job={};
  recordAgentActivity(job,{method:'execution/delivery',params:{status:'waiting',message:'等待用户指导或产物变化：缺少目标文件'}});
  recordAgentActivity(job,{method:'tool/started',params:{toolCallId:'read',toolName:'read_file'}});
  assert.equal(job.deliveryActivity.status,'waiting');
  assert.equal(job.activity.label,'正在调用 read_file');
  assert.doesNotMatch(job.activity.label,/等待用户指导/);
});
