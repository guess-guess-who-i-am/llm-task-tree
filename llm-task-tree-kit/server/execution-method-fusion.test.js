import test from 'node:test';
import assert from 'node:assert/strict';
import {ALLOCATION_GUIDANCE,FUSION_METHOD_GUIDANCE} from './execution-allocation.js';
import {ADAPTIVE_NODE_INSTRUCTIONS} from './adaptive-node-execution.js';
import {buildPlannerPrompt,buildBranchPlannerPrompt,buildWorkerPrompt} from './codex-coordinator.js';

test('the adopted fusion method is default once for direct, planner, branch and recursive workers',()=>{
 const tree='# LLM Task Graph\n## ROOT - 实现完整目标\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
 const job={taskId:'child',parentTaskId:'parent',nodeId:'ROOT',instruction:'实现独立完整能力',dependsOn:[],writeSet:[]};
 const prompts={allocation:ALLOCATION_GUIDANCE,direct:ADAPTIVE_NODE_INSTRUCTIONS,planner:buildPlannerPrompt(tree,'实现完整目标'),branch:buildBranchPlannerPrompt(tree,'ROOT','实现新范围'),recursiveWorker:buildWorkerPrompt(job,'',[],{jobs:[{taskId:'parent',nodeId:'ROOT',instruction:'原父目标'},job]})};
 for(const [entry,prompt] of Object.entries(prompts)){
  assert.equal(prompt.split(FUSION_METHOD_GUIDANCE).length-1,1,`${entry}: fusion guidance must occur once`);
  assert.match(prompt,/在同一正常回合重划尚未完成的范围/);
  assert.match(prompt,/不额外开规划、监督或协调会话/);
  assert.match(prompt,/不为了人数或层数递归/);
 }
 assert.ok(ALLOCATION_GUIDANCE.endsWith(FUSION_METHOD_GUIDANCE));
});
