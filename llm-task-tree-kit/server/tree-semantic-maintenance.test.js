import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {auditTurnMaintenance} from './maintenance.js';
import {buildTaskTreeCheckpointContext} from './turn-context.js';
import {buildNextStepPrompt,CONTENT_TREE_WRITING_GUIDANCE,CONTENT_TREE_OWNERSHIP} from './codex-prompts.js';
import {buildWorkerPrompt,buildPlannerPrompt,buildBranchPlannerPrompt} from './codex-coordinator.js';
const tree='# LLM Task Graph\n\n## ROOT - 防止重复预约\n- Problem: 怎样避免两人约到同一时段？\n- Approach: 因为多人会同时提交，所以保存时原子占用时段，失败者重新选择。\n- CurrentResult: 已能避免重复预约；取消后重约尚待核验。\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n';
test('implementation activity never creates a requirement to mutate an accurate knowledge tree',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'semantic-tree-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),tree);
 for(const maintenanceOwner of ['host','worker']) for(const completionReview of [undefined,{verdict:'failed',reason:'取消后重约尚未通过'}]){
  const status=await auditTurnMaintenance({projectRoot:root,executionNodeId:'ROOT',changedFiles:['src/reservation.js','tests/reservation.test.js','docs/evidence.md'],maintenanceOwner,completionReview});
  assert.equal(status.ok,true,JSON.stringify(status.issues));
  assert.deepEqual(status.issues,[]);
  assert.ok(!JSON.stringify(status).includes('TREE_NOT_UPDATED'));
  assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),tree);
 }
});
test('all execution entry points explain causal knowledge rather than requiring work-unit diaries',()=>{
 const job={taskId:'leaf',nodeId:'ROOT',instruction:'实现取消后重新预约',writeSet:[],acceptanceCriteria:[]};
 const prompts=[buildTaskTreeCheckpointContext({markdown:tree}),buildNextStepPrompt({nodeId:'ROOT',nextIdea:job.instruction}).prompt,
 buildWorkerPrompt(job,'',[],{}),buildPlannerPrompt(tree,job.instruction),buildBranchPlannerPrompt(tree,'ROOT',job.instruction)];
 for(const prompt of prompts){
  assert.doesNotMatch(prompt,/After each coherent work unit|每得到一个可独立验证|before starting another unit/);
  // Each entry point must still explain the causal knowledge a node carries.
  // The exact wording is not the contract, and pinning a phrase makes an
  // ordinary prompt tightening look like a regression.
  assert.match(prompt,/understanding|问题理解|理由|因果/);
 }
 assert.doesNotMatch(CONTENT_TREE_WRITING_GUIDANCE,/测试流水和逐步操作留在底层子树/);
 assert.doesNotMatch(CONTENT_TREE_OWNERSHIP,/必要操作细节留在底层子树/);
});
test('actual tree writes still receive quality validation; removing diary duty does not validate a product',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'semantic-tree-quality-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),tree+'\n'+'流水'.repeat(150));
 const review={verdict:'failed',reason:'取消后重新预约的真实断言失败'};
 const status=await auditTurnMaintenance({projectRoot:root,changedFiles:['task-tree.md'],completionReview:review});
 assert.equal(status.ok,false);
 assert.ok(status.issues.some(i=>i.code==='TREE_LONG_LINES_AFTER_WRITE'));
 assert.equal(review.verdict,'failed');
});
