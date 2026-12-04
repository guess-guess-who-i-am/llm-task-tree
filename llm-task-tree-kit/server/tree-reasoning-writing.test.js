import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createAgentRuntime} from './agent-runtime.js';
import {CONTENT_TREE_WRITING_GUIDANCE,CONTENT_TREE_OWNERSHIP,buildNextStepPrompt,buildPresetPrompt} from './codex-prompts.js';
import {addSourceTreeDeliveryJob,buildWorkerPrompt,buildPlannerPrompt,buildBranchPlannerPrompt} from './codex-coordinator.js';
import {buildTreeSummary,projectExecutionTreeSummary} from './tree-context.js';
import {patchNodeFields} from './tree-node-patch.js';
import {inspectTreeMarkdown} from './tree-quality.js';

test('all executing roles receive one writing contract after legacy project instructions',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'tree-reasoning-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'AGENTS.md'),'旧规则：父节点只留文件索引。');
 const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),
  treeBridgeFactory:async()=>({tools:[],instructions:'工作区任务树工具说明',close:async()=>{}})});
 t.after(()=>runtime.close());
 assert.equal(runtime.systemPrompt.split(CONTENT_TREE_WRITING_GUIDANCE).length-1,1);
 assert.ok(runtime.systemPrompt.indexOf(CONTENT_TREE_WRITING_GUIDANCE)>runtime.systemPrompt.indexOf('父节点只留文件索引'));
 assert.match(CONTENT_TREE_WRITING_GUIDANCE,/Approach.*因果理由/);
 assert.match(CONTENT_TREE_WRITING_GUIDANCE,/重要背景.*直接写在节点里/);
 assert.match(CONTENT_TREE_WRITING_GUIDANCE,/写法示例.*不是本项目事实/);
 assert.match(CONTENT_TREE_WRITING_GUIDANCE,/底层子树/);
 assert.match(CONTENT_TREE_WRITING_GUIDANCE,/不必与执行流程.*一致/);
 assert.match(CONTENT_TREE_WRITING_GUIDANCE,/不要生成或补写步骤记录/);
});

test('external next-step presets carry the same contract while open remains a single action',()=>{
 const next=buildNextStepPrompt({nodeId:'ROOT',nextIdea:'解释预约冲突的解决思路'});
 assert.equal(next.prompt.split(CONTENT_TREE_WRITING_GUIDANCE).length-1,1);
 assert.doesNotMatch(buildPresetPrompt('open').prompt,/任务树写作/);
});

test('direct, recursive and parallel topic ownership retains reasoning instead of only pointers',()=>{
 const tree='# LLM Task Graph\n## ROOT - 预约冲突\n- Problem: 怎样避免重复预约？\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
 const worker=buildWorkerPrompt({taskId:'one',nodeId:'ROOT',instruction:'解释解决思路',writeSet:[]});
 for(const prompt of [worker,buildPlannerPrompt(tree),buildBranchPlannerPrompt(tree,'ROOT')]){
  assert.ok(prompt.includes(CONTENT_TREE_OWNERSHIP));
  assert.doesNotMatch(prompt,/父节点只留总思路和子问题索引|具体条件、执行步骤、结果和证据写正文/);
 }
 assert.match(CONTENT_TREE_OWNERSHIP,/评价标准和当前结论/);
});

for(const terminals of [1,2])test(`source delivery with ${terminals} terminal branches preserves explanations without adding work`,()=>{
 const jobs=Array.from({length:terminals},(_,i)=>({taskId:'branch'+i,nodeId:'ROOT',instruction:'完成预约',dependsOn:[]}));
 const planned=addSourceTreeDeliveryJob(jobs,{tree:{id:'method',path:'task-tree.md'},nodeId:'ROOT'});
 assert.equal(planned.length,terminals===1?1:3,'single owner remains the writer; independent branches still use the existing summary');
 const owner=planned.at(-1);
 assert.match(owner.instruction,/解决思路及理由.*评价标准/);
 const prompt=buildWorkerPrompt(owner);
 assert.match(prompt,/Notes、Approach、Metrics/);
 assert.match(prompt,/在节点内看懂/);
});

test('meaningful parent content survives writing and focused context without expanding descendants',()=>{
 const initial='# LLM Task Graph\n## ROOT - 避免重复预约\n- Problem: 怎样避免两人约到同一时段？\n- SubtreeFile: subtrees/appointments.md\n## OTHER - 其它问题\n- Notes: 不应投入执行上下文\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
 const fields={Notes:'医生同一时段只能接诊一人。',Approach:'因为两人可能同时提交，所以保存时原子占用时段；只有一人成功，另一人重新选时段。',Input:'医生、时段、患者。',Output:'预约确认或可重选的提示。',Metrics:'同时预约不能重复占用，失败者能继续选。',CurrentResult:'已能防重复预约；取消后能否重新预约尚待验证。'};
 const saved=patchNodeFields(initial,'ROOT',fields);
 assert.equal(inspectTreeMarkdown(saved.markdown).styleViolations,0);
 const focused=projectExecutionTreeSummary(buildTreeSummary(saved.markdown),{nodeIds:['ROOT']});
 assert.equal(focused.nodes[0].fields.Approach,fields.Approach);
 assert.equal(focused.nodes[0].fields.Metrics,fields.Metrics);
 assert.equal(focused.nodes[0].fields.CurrentResult,fields.CurrentResult);
 assert.ok(!JSON.stringify(focused).includes('不应投入执行上下文'));
 assert.ok(!JSON.stringify(focused).includes('医生同一时段只能接诊一人'),'background remains in the readable node, not duplicated automatically into every context');
});

import {buildCompletionReviewPrompt} from './node-completion-review.js';
test('research writing and its existing review require the explanation rather than a delivery receipt',()=>{
 assert.match(CONTENT_TREE_WRITING_GUIDANCE,/研究过程.*方法本身/);
 assert.match(CONTENT_TREE_WRITING_GUIDANCE,/人工.*对错.*续跑.*模型.*预算/);
 assert.match(buildCompletionReviewPrompt('解释过程评价器'),/节点.*实际答案.*报告.*存在/);
});
