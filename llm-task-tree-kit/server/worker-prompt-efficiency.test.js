import test from 'node:test';
import assert from 'node:assert/strict';
import {buildWorkerPrompt,buildPlannerPrompt,buildBranchPlannerPrompt} from './codex-coordinator.js';
const job={taskId:'leaf',parentTaskId:'parent',nodeId:'N1',instruction:'独立实现目标，不删除患者原始资料。',writeSet:[],acceptanceCriteria:['保持授权范围','验收返回 {"code":"a  b"}']};
test('peer roster is a lookup index rather than replaying every peer delivery and input contract',()=>{
 const peer={taskId:'sibling',parentTaskId:'parent',title:'页面负责人',status:'running',deliverables:Array.from({length:500},(_,i)=>({path:`peer-only/private-${i}.js`,mode:'update'})),inputPaths:['PRIVATE_PEER_SOURCE']};
 const prompt=buildWorkerPrompt(job,'',[peer],{jobs:[job,peer]});
 assert.match(prompt,/sibling.*页面负责人/);
 assert.doesNotMatch(prompt,/peer-only\/private-|PRIVATE_PEER_SOURCE/);
 assert.match(prompt,/agent_list|agent_read/);
});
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

test('direct, delegated and recursive work share stable topic ownership rather than editing-round containers',async()=>{
 const {CONTENT_TREE_OWNERSHIP,buildNextStepPrompt}=await import('./codex-prompts.js');
 const tree='# LLM Task Graph\n## ROOT - 医生需求\n- Problem: 完善随访\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
 const worker=buildWorkerPrompt({...job,subtreeFile:'subtrees/P_run_leaf.md',executionNodeId:'P_run_leaf'},'',[],{sourceTree:{path:'task-tree.md'},sourceSelection:{nodeId:'ROOT'}});
 for(const prompt of [worker,buildPlannerPrompt(tree,'整体修改随访'),buildBranchPlannerPrompt(tree,'ROOT','完善随访'),buildNextStepPrompt({nodeId:'ROOT',nextIdea:'完善随访'}).prompt])assert.ok(prompt.includes(CONTENT_TREE_OWNERSHIP));
 assert.match(CONTENT_TREE_OWNERSHIP,/即使只由一个Agent执行/);
 assert.match(CONTENT_TREE_OWNERSHIP,/children:/);
 assert.match(CONTENT_TREE_OWNERSHIP,/不能仅叫子树/);
 assert.doesNotMatch(worker,/新增细化内容放在本分支下|此子树已连接到该原节点/);
 assert.match(worker,/执行子树仅供运行窗口查看/);
});
