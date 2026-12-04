import test from 'node:test';
import assert from 'node:assert/strict';
import {buildWorkerPrompt} from './codex-coordinator.js';
const job={taskId:'leaf',parentTaskId:'parent',nodeId:'N1',instruction:'独立实现目标，不删除患者原始资料。',writeSet:[],acceptanceCriteria:['保持授权范围','验收返回 {"code":"a  b"}']};
test('worker sends identical completion text once across assigned, inherited and global contexts',()=>{
 const run={coverage:[{goal:job.instruction,taskIds:['parent']}],jobs:[{taskId:'parent',acceptanceCriteria:['保持授权范围','只读来源文件']}],acceptanceCriteria:['保持授权范围','只读来源文件','错误恢复必须保留原输入']};
 const prompt=buildWorkerPrompt(job,'',[],run);
 for(const text of [job.instruction,'保持授权范围','只读来源文件','错误恢复必须保留原输入'])assert.equal(prompt.split(text).length-1,1,text);
 assert.ok(prompt.includes(JSON.stringify('验收返回 {"code":"a  b"}')));
});
test('worker keeps distinct protocol, dependency and acceptance details and only injects populated context',()=>{
 const prompt=buildWorkerPrompt({...job,instruction:'验收返回 {"code":"a b"}',dependencyPrompt:'独立的输入约束',acceptancePrompt:'独立的质量约束'},'',[],{});
 for(const text of ['验收返回 {"code":"a b"}','验收返回 {"code":"a  b"}','独立的输入约束','独立的质量约束','task_tree_review_inputs']){
  assert.ok(prompt.includes(text)||prompt.includes(JSON.stringify(text)),text);
 }
 assert.doesNotMatch(prompt,/Work estimate.*未估计|Dependencies: none|Prior branch description:.*none|not available|Branch context generation: 1/);
});
