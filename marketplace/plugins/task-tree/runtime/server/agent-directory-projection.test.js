import test from 'node:test';
import assert from 'node:assert/strict';
import {projectExecutionChoiceMessages} from './deepseek-run.js';

test('routing preserves a long retained-agent directory and its complete read receipt', () => {
  const directory = '【已保留的子 Agent 名录】' + '完整任务背景。'.repeat(2000) + '目录末尾事实 ZX-17';
  const report = '旧 Agent 完整交付。'.repeat(1000) + '报告末尾事实 AB-29';
  const messages = [
    {role:'system', content:'规则'},
    {role:'system', content:directory},
    {role:'system', content:'节点信息'},
    {role:'system', content:'执行方式'},
    {role:'system', content:'最新约束'},
    {role:'user', content:'原 Agent 做过什么？'},
    {role:'assistant', content:'', tool_calls:[{id:'lookup',type:'function',function:{name:'agent_read',arguments:'{"agentId":"agent-example"}'}}]},
    {role:'tool',tool_call_id:'lookup',name:'agent_read',content:report},
  ];
  const before = structuredClone(messages);
  for (const recovery of [false,true]) {
    const result = projectExecutionChoiceMessages(messages,{recovery});
    assert.equal(result.find(message=>message.content===directory)?.content,directory);
    assert.equal(result.find(message=>message.tool_call_id==='lookup')?.content,report);
    assert.equal(result.filter(message=>message.tool_call_id==='lookup').length,1);
    assert.ok(result.some(message=>message.tool_calls?.some(call=>call.id==='lookup')));
  }
  assert.deepEqual(messages,before);
});
