import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {buildCompletionReviewPrompt} from './node-completion-review.js';
import {stageCoordinationEvidence} from './execution-coordination.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
const tree='# LLM Task Graph\n## ROOT - 目标\n- Problem: 返回42\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
test('normal final review has no forced tree read or dependency paperwork',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-slim-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),tree);let calls=0;
 const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
  calls++;assert.equal(options.initialToolCalls,undefined);
  assert.equal(options.reviewDependencyReceipt,undefined);
  assert.equal(options.routingPrompt,'验收当前候选是否完成用户目标：返回42');
  const evidence=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/review-candidate-evidence.json'),'utf8'));
  assert.equal(evidence.baseCommit,undefined);assert.equal(evidence.deferredEvidence,undefined);
  assert.equal(evidence.workerOutput,undefined);assert.equal(evidence.workerPresentation,undefined);
  assert.equal(evidence.verificationReceipt[0].exitCode,0);
  assert.equal(evidence.verificationReceipt[0].stdoutPath,'test.stdout');
  const archive=JSON.parse(await readFile(path.join(options.cwd,evidence.executionArchive),'utf8'));
  assert.match(archive.workerOutput,/LONG_PROCESS/);
  assert.ok(Buffer.byteLength(JSON.stringify(evidence))<5000);
  return {status:'completed',structuredOutput:JSON.stringify({verdict:'pass',reason:'真实结果42',evidence:['原命令退出0且stdout为42']})};
 }});
 const state=await executor.prepare('slim');await writeFile(path.join(state.workerPath,'result.txt'),'42');
 const result=await executor.finish(state,{nodeId:'ROOT',objective:'返回42',status:'completed',output:'LONG_PROCESS'.repeat(10000),presentation:{process:'LONG_PROCESS'.repeat(10000),answer:'结果42已交付'},verificationReceipt:[{command:'node test.mjs',ok:true,exitCode:0,stdoutPath:'test.stdout'}]});
 assert.ok(!result.appliedFiles.some(file=>file.startsWith('.task-tree-runs/')));
 assert.equal(calls,1);assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'42');
});
test('coordination overview omits branch transcripts and retains goals, products and real verification',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-slim-coordination-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const receipt={objective:'交付可用结果',coverage:['R1'],jobs:[{taskId:'A',instruction:'返回42',output:'LONG_PROCESS'.repeat(10000),preMaintenanceReports:[{text:'OBSOLETE_REPORT'}],changedFiles:['result.txt'],acceptanceCriteria:['值为42'],verificationReceipt:[{command:'node test.mjs',ok:true,exitCode:0,stdoutPath:'test.stdout'}]}]};
 const manifest=await stageCoordinationEvidence(root,receipt);
 assert.match(manifest,/coordination-evidence.json/);
 const overview=JSON.parse(await readFile(path.join(root,'.task-tree-runs/coordination-evidence.json'),'utf8'));
 assert.equal(overview.jobs[0].output,undefined);assert.equal(overview.jobs[0].preMaintenanceReports,undefined);
 assert.equal(overview.jobs[0].instruction,'返回42');assert.equal(overview.jobs[0].verificationReceipt[0].exitCode,0);
 assert.deepEqual(JSON.parse(await readFile(path.join(root,overview.executionArchive),'utf8')),receipt);
 assert.ok(Buffer.byteLength(JSON.stringify(overview))<5000);
});
test('functional final-review instructions are short and keep decisive defect checks',()=>{
 const prompt=buildCompletionReviewPrompt('目标：返回42');
 assert.ok(Buffer.byteLength(prompt)<2500,Buffer.byteLength(prompt));
 assert.match(prompt,/跨分支/);assert.match(prompt,/复用/);assert.match(prompt,/只读/);assert.match(prompt,/completion_review_submit/);
 assert.match(prompt,/failed/);assert.match(prompt,/blocked/);assert.match(prompt,/advisories/);
});

test('an unused blocker routing hint never turns a valid pass into repeated model turns',async()=>{
 const {parseCompletionReview}=await import('./node-completion-review.js');
 const core={verdict:'pass',reason:'实际实现与成功验证一致',goalSatisfied:true,issues:[],evidence:['实际返回42']};
 const parsed=parseCompletionReview(JSON.stringify({...core,blockedBy:'review-capability'}));
 assert.deepEqual(parsed,core);
 assert.throws(()=>parseCompletionReview(JSON.stringify({...core,goalSatisfied:false,blockedBy:'review-capability'})),/goalSatisfied/);
 assert.throws(()=>parseCompletionReview(JSON.stringify({...core,issues:[{id:'bad',problem:'实际返回0'}],blockedBy:'review-capability'})),/issues/);
 const blocked={verdict:'blocked',blockedBy:'review-capability',reason:'无验证能力',evidence:['命令未执行']};
 assert.deepEqual(parseCompletionReview(JSON.stringify(blocked)),blocked);
});
