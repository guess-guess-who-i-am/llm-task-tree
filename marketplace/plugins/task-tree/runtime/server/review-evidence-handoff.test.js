import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {stageDependencyInventories} from './worker-delivery-context.js';
import {createWorkerDeliveryGuard} from './execution-coordination.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {buildCompletionReviewPrompt} from './node-completion-review.js';

const tree='# LLM Task Graph\n## ROOT - 返回42\n- Problem: 实际入口返回42\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'review-evidence-handoff-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),tree);
 await writeFile(path.join(root,'result.txt'),'0');
 await writeFile(path.join(root,'verify.cjs'),`const fs=require('node:fs');require('node:assert/strict').equal(fs.readFileSync('result.txt','utf8'),'42');fs.appendFileSync('checks-count.txt','checked\\n');console.log('ENTRYPOINT_VERIFIED_42');`);
 return root;
}

test('integration consumer can read actual upstream verification without repeating the command',async t=>{
 const root=await fixture(t);await writeFile(path.join(root,'result.txt'),'42');
 const producer={taskId:'producer',status:'completed',workerPath:root,appliedFiles:['result.txt'],
  verificationCommands:[{id:'entry',command:`${JSON.stringify(process.execPath)} verify.cjs`}]};
 assert.equal(await createWorkerDeliveryGuard(producer,{projectRoot:root})({structuredOutput:JSON.stringify({verificationCommands:producer.verificationCommands})}),undefined);
 const inventories=await stageDependencyInventories(root,{id:'run',jobs:[producer]},{dependsOn:['producer']});
 const inventory=JSON.parse(await readFile(inventories.producer.path,'utf8'));
 assert.deepEqual(inventory.verificationReceipt,producer.verificationReceipt);
 assert.match(await readFile(inventory.verificationReceipt[0].stdoutPath,'utf8'),/ENTRYPOINT_VERIFIED_42/);
 assert.equal(await readFile(path.join(root,'checks-count.txt'),'utf8'),'checked\n');
});

test('dependency handoff does not revisit saved version scopes',async t=>{
 const root=await fixture(t);
 const producer={taskId:'producer',status:'completed',verificationBasis:{inputs:[{path:'missing-input'}],outputs:[{path:'missing-output'}]},verificationReceipt:[{ok:true,exitCode:0}]};
 const inventories=await stageDependencyInventories(root,{id:'run',jobs:[producer]},{dependsOn:['producer']});
 const inventory=JSON.parse(await readFile(inventories.producer.path,'utf8'));
 assert.deepEqual(inventory.verificationReceipt,producer.verificationReceipt);
 assert.equal(inventory.verificationBasis,undefined);
 assert.equal(inventories.producer.verificationApplicability,undefined);
});

test('targeted recheck receives prior evidence and optional findings without replaying the repair history',()=>{
 const prompt=buildCompletionReviewPrompt('原目标：两个入口均可用',{previousReview:{
  reason:'一个入口仍有缺陷',evidence:['入口A实际返回42，未被本次改动影响'],
  issues:[{id:'B',problem:'入口B返回0'}],advisories:[{id:'optional',problem:'附录不是必需交付'}],
  repairDelta:{known:true,changedFiles:['b.js']},repairHistory:[{output:'DO_NOT_REPLAY_FULL_HISTORY'}]}});
 assert.ok(prompt.includes('入口A实际返回42，未被本次改动影响'));
 assert.ok(prompt.includes('附录不是必需交付'));
 assert.ok(prompt.includes('b.js'));assert.ok(!prompt.includes('DO_NOT_REPLAY_FULL_HISTORY'));
});

test('direct repair host verification reaches the rechecker and runs just once',async t=>{
 const root=await fixture(t);let reviews=0,repairs=0;
 const executor=createDirectNodeWorkspace({projectRoot:root,repairTurn:async options=>{
  repairs++;await writeFile(path.join(options.cwd,'result.txt'),'42');
  const structuredOutput=JSON.stringify({event:'completed',evidence:'修复入口并验证',
   verificationCommands:[{id:'entry',command:`${JSON.stringify(process.execPath)} verify.cjs`}]});
  assert.equal(await options.completionGuard({structuredOutput}),undefined);
  return {status:'completed',structuredOutput,output:'修复入口并验证'};
 },reviewTurn:async options=>{
  reviews++;
  if(reviews===1)return {status:'completed',structuredOutput:JSON.stringify({verdict:'failed',reason:'入口返回0',
   evidence:['实际读取result.txt为0'],issues:[{id:'R1',problem:'返回42',files:['result.txt']}]})};
  const evidence=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/review-candidate-evidence.json'),'utf8'));
  assert.equal(evidence.verificationReceipt.length,1);
  assert.equal(evidence.verificationReceipt[0].exitCode,0);
  assert.match(await readFile(evidence.verificationReceipt[0].stdoutPath,'utf8'),/ENTRYPOINT_VERIFIED_42/);
  assert.equal(await readFile(path.join(options.cwd,'result.txt'),'utf8'),'42');
  return {status:'completed',structuredOutput:JSON.stringify({verdict:'pass',reason:'入口已修复且验证仍适用',evidence:['宿主实际执行入口验证通过']})};
 }});
 const state=await executor.prepare('entry-repair');
 const done=await executor.finish(state,{nodeId:'ROOT',status:'completed',objective:'result.txt必须返回42'});
 assert.equal(done.status,'completed');assert.equal(repairs,1);assert.equal(reviews,2);
 assert.equal(await readFile(path.join(root,'checks-count.txt'),'utf8'),'checked\n');
});


test('receipt-only repair rechecks the unchanged report instead of repeating repair',async t=>{
 const root=await fixture(t);await writeFile(path.join(root,'result.txt'),'42');
 let reviews=0,repairs=0;
 const executor=createDirectNodeWorkspace({projectRoot:root,repairTurn:async options=>{
  assert.equal(++repairs,1,'one evidence collection must not become a business repair loop');
  const structuredOutput=JSON.stringify({event:'completed',evidence:'补齐真实验证回执',verificationCommands:[{id:'entry',command:`${JSON.stringify(process.execPath)} -e 'require("node:assert/strict").equal(require("node:fs").readFileSync("result.txt","utf8"),"42");console.log("ENTRYPOINT_VERIFIED_42")'`}]});
  assert.equal(await options.completionGuard({structuredOutput}),undefined);
  return {status:'completed',structuredOutput,output:'补齐真实验证回执'};
 },reviewTurn:async options=>{
  if(++reviews===1)return {status:'completed',structuredOutput:JSON.stringify({verdict:'failed',reason:'尚缺入口实际验证',evidence:['报告内容正确'],issues:[{id:'V',problem:'提供实际入口验证',files:['result.txt']}]})};
  const evidence=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/review-candidate-evidence.json'),'utf8'));
  assert.equal(evidence.verificationReceipt[0].exitCode,0);
  return {status:'completed',structuredOutput:JSON.stringify({verdict:'pass',reason:'报告与真实验证匹配',evidence:['执行验证成功']})};
 }});
 const state=await executor.prepare('receipt-only');
 const done=await executor.finish(state,{nodeId:'ROOT',status:'completed',objective:'result.txt返回42并实际验证'});
 assert.equal(done.status,'completed');assert.equal(repairs,1);assert.equal(reviews,2);
});

test('capability recovery narration alone cannot buy another checker or endless business repairs',async t=>{
 const root=await fixture(t);let reviews=0,repairs=0;
 const executor=createDirectNodeWorkspace({projectRoot:root,repairTurn:async()=>{
  assert.equal(++repairs,1);return {status:'completed',structuredOutput:JSON.stringify({event:'completed',evidence:'换了一种文字声明，仍没有命令回执'}),output:'换了一种文字声明'};
 },reviewTurn:async()=>{reviews++;return {status:'completed',structuredOutput:JSON.stringify({verdict:'blocked',blockedBy:'review-capability',reason:'缺决定性命令回执',evidence:['当前验收无命令能力']})};}});
 const state=await executor.prepare('no-evidence');
 await assert.rejects(executor.finish(state,{nodeId:'ROOT',status:'completed',objective:'实际核验入口'}),e=>e.review?.failureCategory==='review-capability'&&e.review?.repairStatus==='evidence-unavailable');
 assert.equal(reviews,1);assert.equal(repairs,1);
});

test('direct delegated recheck reads the refreshed coordination manifest and keeps its original archive',async t=>{
 const root=await fixture(t);let reviews=0,archive;
 const original={jobs:[{taskId:'entry',instruction:'返回42',changedFiles:['result.txt'],verificationReceipt:[]}]};
 const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
  reviews++;
  const overview=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/coordination-evidence.json'),'utf8'));
  const currentArchive=await readFile(path.join(options.cwd,overview.executionArchive),'utf8');
  if(reviews===1){archive=currentArchive;return {status:'completed',structuredOutput:JSON.stringify({verdict:'failed',reason:'返回0',evidence:['实际值0'],issues:[{id:'R',problem:'返回42',files:['result.txt']}]})};}
  assert.equal(currentArchive,archive);
  assert.equal(overview.jobs[0].verificationReceipt.length,1);
  assert.equal(overview.jobs[0].verificationReceipt[0].exitCode,0);
  assert.match(await readFile(overview.jobs[0].verificationReceipt[0].stdoutPath,'utf8'),/ENTRYPOINT_VERIFIED_42/);
  return {status:'completed',structuredOutput:JSON.stringify({verdict:'pass',reason:'真实返回42',evidence:['读取最新命令回执及产物']})};
 }});
 const state=await executor.prepare('delegated-manifest');
 state.delegationReceipt=original;
 const done=await executor.finish(state,{nodeId:'ROOT',status:'completed',objective:'返回42',delegationReceipt:original,
  repairCandidate:async({candidatePath})=>{
   await writeFile(path.join(candidatePath,'result.txt'),'42');
   const job={workerPath:candidatePath,verificationCommands:[{id:'entry',command:`${JSON.stringify(process.execPath)} verify.cjs`}]};
   assert.equal(await createWorkerDeliveryGuard(job,{projectRoot:root})({structuredOutput:JSON.stringify({verificationCommands:job.verificationCommands})}),undefined);
   return {output:'已修复',changedFiles:['result.txt'],coordinationReceipt:{jobs:[{...original.jobs[0],verificationReceipt:job.verificationReceipt}]}};
  }});
 assert.equal(done.status,'completed');assert.equal(reviews,2);
});

test('plain evidence recovery narration without a host command receipt cannot pass acceptance',async t=>{
 const root=await fixture(t);let reviews=0,repairs=0;
 const executor=createDirectNodeWorkspace({projectRoot:root,repairTurn:async()=>{
  repairs++;return {status:'completed',output:'全部验证成功'};
 },reviewTurn:async()=>{
  reviews++;return {status:'completed',structuredOutput:JSON.stringify({verdict:'blocked',blockedBy:'review-capability',reason:'需要实际入口验证',evidence:['没有命令回执']})};
 }});
 const state=await executor.prepare('plain-no-receipt');
 await assert.rejects(executor.finish(state,{nodeId:'ROOT',status:'completed',objective:'实际验证入口'}),error=>error.failureCategory==='review-capability');
 assert.equal(reviews,1);assert.equal(repairs,1);
 assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'0');
});
