import test from 'node:test';
import assert from 'node:assert/strict';
import {parallelRecoveryGuidance,RECOVERY_SKILL_NAME} from './delivery-guidance.js';
import {createAgentRuntime} from './agent-runtime.js';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

test('repeated worker blockers get a five-direction parallel plan with an explicit repair successor',()=>{
 const hint=parallelRecoveryGuidance(['exec_command','task_tree_split_work'],{repeated:true});
 assert.match(hint,/5/);assert.match(hint,/task_tree_split_work/);assert.match(hint,/假设/);assert.match(hint,/证伪/);
 assert.match(hint,/后继/);assert.match(hint,/dependsOn/);assert.match(hint,/inputPaths/);assert.match(hint,/5路/);
 assert.match(hint,/已有.*证据/);assert.match(hint,/明确.*直接修/);assert.match(hint,/凑/);
 assert.match(hint,/不同预测/);assert.match(hint,/最小区分实验/);
});
test('first failures, reviewers and runtimes lacking delegation do not receive an unavailable fanout prescription',()=>{
 assert.equal(parallelRecoveryGuidance(['task_tree_split_work']), '');
 assert.equal(parallelRecoveryGuidance(['exec_command'],{repeated:true}), '');
 assert.equal(parallelRecoveryGuidance(['task_tree_plan_execute'],{repeated:true,completionReview:true}), '');
 assert.match(parallelRecoveryGuidance(['task_tree_plan_execute'],{repeated:true}),/task_tree_plan_execute/);
});

test('a solo worker can select methods without receiving tools it does not have',()=>{
 const hint=parallelRecoveryGuidance(['exec_command','skills_read'],{repeated:true});
 assert.ok(hint.includes(RECOVERY_SKILL_NAME));
 assert.doesNotMatch(hint,/task_tree_split_work|task_tree_plan_execute|skills_list/);
 assert.doesNotMatch(parallelRecoveryGuidance(['exec_command','task_tree_split_work'],{repeated:true}),/skills_read/);
 assert.equal(parallelRecoveryGuidance(['skills_read'],{repeated:true,completionReview:true}),'');
});

test('an isolated worker routes a repeated blocker to the readable bundled method without preloading its catalog or body',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'recovery-skill-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'.codex'),
  treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
 t.after(()=>runtime.close());
 const toolNames=runtime.tools.map(tool=>tool.function.name);
 assert.ok(toolNames.includes('skills_list'));assert.ok(toolNames.includes('skills_read'));
 assert.match(runtime.systemPrompt,/skills_list\(query\)/);
 assert.match(runtime.systemPrompt,/skills_read/);
 assert.ok(!runtime.systemPrompt.includes(RECOVERY_SKILL_NAME),'the startup prompt must not replay catalog entries');
 assert.equal(parallelRecoveryGuidance(toolNames),'','an ordinary first attempt needs no recovery method');
 const recovery=parallelRecoveryGuidance(toolNames,{repeated:true});
 assert.ok(recovery.includes(RECOVERY_SKILL_NAME),'a repeated blocker must receive the exact discoverable method name');
 assert.match(recovery,/skills_read/);
 const found=await runtime.call('skills_list',{query:RECOVERY_SKILL_NAME});
 const entry=found.skills.find(s=>s.name===RECOVERY_SKILL_NAME);assert.ok(entry);
 const actual=await runtime.call('skills_read',{name:entry.id});
 const source=await readFile(new URL('../skills/evidence-driven-recovery/SKILL.md',import.meta.url),'utf8');
 assert.equal(actual.content,source);
 assert.equal((await runtime.call('skills_read',{name:RECOVERY_SKILL_NAME})).content,source);
 assert.ok(!runtime.systemPrompt.includes('## 从失败中找能区分的方法'),'the method body is read on demand');
});
