import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {executeReviewRepair} from './execution-review-repair.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {stageCoordinationEvidence} from './execution-coordination.js';

const tree='# LLM Task Graph\n## ROOT - 交付\n- Problem: 返回42\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'review-stage-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),tree);
 return root;
}

test('repair review builds only the real repair diff and keeps the initial branch archive unchanged',async t=>{
 const root=await fixture(t),manager=createGitWorkspaceManager({projectRoot:root});
 const summaries=[],stages=[];let calls=0,archive;
 const workspace=new Proxy(manager,{get(target,key){if(key==='summarize')return async(...args)=>{
  const result=await target.summarize(...args);summaries.push({base:args[1],files:result.changedFiles});return result;
 };return typeof target[key]==='function'?target[key].bind(target):target[key];}});
 const executor=createDirectNodeWorkspace({projectRoot:root,workspace,reviewTurn:async options=>{
  calls++;
  const file=path.join(options.cwd,'.task-tree-runs/coordination-execution-archive.json');
  if(calls===1){archive=await readFile(file,'utf8');return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'result is 0',issues:[{id:'value',problem:'result.txt must equal 42',files:['result.txt']}],evidence:['sibling outputs already checked']})};}
  const packet=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/review-candidate-evidence.json'),'utf8'));
  assert.deepEqual(packet.changedFiles,['result.txt']);
  assert.equal(await readFile(file,'utf8'),archive,'do not reconstruct the whole run archive for a repair');
  assert.equal(options.messages,undefined,'old conversation is not sent through the recheck stage');
  assert.match(options.prompt,/修复复验/);
  assert.equal(await readFile(path.join(options.cwd,'result.txt'),'utf8'),'42');
  return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'actual repaired value is 42',evidence:['read result.txt=42']})};
 },repairCandidate:null});
 const state=await executor.prepare('stages');
 await writeFile(path.join(state.workerPath,'result.txt'),'0');
 for(let i=0;i<12;i++)await writeFile(path.join(state.workerPath,`sibling-${i}.txt`),'complete');
 state.delegationReceipt={jobs:[{taskId:'done',instruction:'already completed sibling',changedFiles:['sibling-0.txt'],output:'old process'}]};
 const receipt=await executor.finish(state,{nodeId:'ROOT',status:'completed',objective:'交付结果42及其它分支',output:'initial answer',
  historyMessages:[{role:'user',content:'old distinct history'}],onTiming:x=>stages.push(x),
  repairCandidate:async({candidatePath})=>{await writeFile(path.join(candidatePath,'result.txt'),'42');
   // A fresh process report must not cause all branch archives to be rebuilt.
   return {output:'fixed result',changedFiles:['result.txt'],coordinationReceipt:{jobs:[{taskId:'done',instruction:'already completed sibling',output:'new process'}]}};
  }});
 assert.equal(receipt.review.verdict,'pass');assert.equal(calls,2);
 const reviewed=summaries.filter(x=>x.files.includes('result.txt'));
 assert.ok(reviewed.some(x=>x.files.length===13));
 assert.ok(reviewed.some(x=>x.files.length===1));
 assert.equal(stages.filter(x=>x.operation==='review.coordination-evidence'&&x.status==='completed').length,1);
});

test('evidence recovery uses the protected candidate directly and runs the real verification command',async t=>{
 const root=await fixture(t),workspace=createGitWorkspaceManager({projectRoot:root});
 const state=await workspace.prepare('in-place');
 const candidate=state.integrationPath;
 await writeFile(path.join(candidate,'value.txt'),'42');
 const stages=[];
 const result=await executeReviewRepair({candidatePath:candidate,attempt:1,
  review:{failureCategory:'verification-recovery',issues:[{id:'verify',problem:'缺原始验证输出'}]}},
 {nodeId:'ROOT',projectRoot:root,onTiming:x=>stages.push(x)},async options=>{
  assert.equal(options.cwd,candidate,'no second execution workspace for evidence-only recovery');
  const terminal={event:'completed',evidence:'actual value=42',verificationCommands:[{id:'value',command:`node -e "require('node:assert/strict').equal(require('node:fs').readFileSync('value.txt','utf8'),'42');console.log('actual=42')"`}]};
  assert.equal(await options.completionGuard({structuredOutput:JSON.stringify(terminal)}),undefined);
  return {status:'completed',structuredOutput:JSON.stringify(terminal),output:'actual value=42'};
 });
 assert.equal(result.verificationReceipt[0].exitCode,0);
 assert.match(await readFile(result.verificationReceipt[0].stdoutPath,'utf8'),/actual=42/);
 assert.deepEqual(result.changedFiles,['value.txt']);
 assert.ok(stages.some(x=>x.role==='repair-verification'));
});

test('recheck does not hide a real regression introduced outside the original issue file',async t=>{
 const root=await fixture(t);let calls=0,repairs=0;
 const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn:async options=>{
  calls++;
  const value=await readFile(path.join(options.cwd,'result.txt'),'utf8');
  if(calls===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'wrong value',issues:[{id:'value',problem:'result must be 42',files:['result.txt']}],evidence:['sibling was good']})};
  const packet=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/review-candidate-evidence.json'),'utf8'));
  const sibling=await readFile(path.join(options.cwd,'sibling.txt'),'utf8');
  if(sibling!=='good'){
   assert.deepEqual(packet.changedFiles,['result.txt','sibling.txt']);
   return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'repair broke sibling',issues:[{id:'regression',problem:'sibling must remain good',files:['sibling.txt']}],evidence:['value=42 but sibling broken']})};
  }
  assert.equal(value,'42');assert.deepEqual(packet.changedFiles,['sibling.txt']);
  return {status:'completed',output:'{"verdict":"pass","reason":"both actual behaviors correct"}'};
 }});
 const state=await executor.prepare('regression');
 await writeFile(path.join(state.workerPath,'result.txt'),'0');await writeFile(path.join(state.workerPath,'sibling.txt'),'good');
 const receipt=await executor.finish(state,{nodeId:'ROOT',status:'completed',objective:'result42 and working sibling',repairCandidate:async({candidatePath})=>{
  repairs++;
  if(repairs===1){await writeFile(path.join(candidatePath,'result.txt'),'42');await writeFile(path.join(candidatePath,'sibling.txt'),'broken');}
  else await writeFile(path.join(candidatePath,'sibling.txt'),'good');
  return {output:'attempted repair',changedFiles:['result.txt']}; // intentionally incomplete worker report
 }});
 assert.equal(receipt.review.verdict,'pass');assert.equal(calls,3);assert.equal(repairs,2);
});

test('rechecking a coordinator receipt preserves the initial evidence without rewriting all branch material',async t=>{
 const root=await fixture(t);
 const file=path.join(root,'.task-tree-runs/coordination-execution-archive.json');
 await stageCoordinationEvidence(root,{jobs:[{taskId:'A',output:'original'}]});
 const before=await readFile(file,'utf8');
 const hint=await stageCoordinationEvidence(root,{jobs:[{taskId:'A',output:'new process'}]},{previousReview:{issues:[{id:'R',problem:'fix value'}]}});
 assert.equal(await readFile(file,'utf8'),before);assert.match(hint,/修复复验/);
});

for(const incremental of [false,true])test(`coordinator evidence recovery removes clone and merge stages (incremental=${incremental})`,{timeout:30000},async t=>{
 const root=await fixture(t);let checks=0,recoveries=0,reviewPath;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  if(options.prompt.includes('【执行阶段修复回交】')){
   recoveries++;assert.equal(options.cwd,reviewPath);
   const terminal={event:'completed',evidence:'real value42',verificationCommands:[{id:'value',command:`node -e "require('node:assert/strict').equal(require('node:fs').readFileSync('value.txt','utf8'),'42');console.log('actual=42')"`}]};
   assert.equal(await options.completionGuard({structuredOutput:JSON.stringify(terminal)}),undefined);
   return {status:'completed',structuredOutput:JSON.stringify(terminal),output:'real value42'};
  }
  await writeFile(path.join(options.cwd,'value.txt'),'42');
  return {status:'completed',output:'saved value42'};
 },reviewTurn:async options=>{
  checks++;reviewPath=options.cwd;
  if(checks===1)return {status:'completed',output:JSON.stringify({verdict:'blocked',blockedBy:'review-capability',reason:'missing original output',evidence:['value.txt exists']})};
  assert.match(options.prompt,/修复复验/);
  assert.match(options.prompt,/value\.stdout\.txt/);
  if(!incremental){
   const delta=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/review-repair-diff.json'),'utf8'));
   assert.deepEqual(delta.changedFiles,[],'evidence-only recovery does not alter business files');
  }
  return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'actual original command passed',evidence:['actual=42 exit0']})};
 }});
 const run=await coordinator.start([{taskId:'value',nodeId:'ROOT',instruction:'write value42'}],{objective:'produce42',incremental,finalReviewOnly:true});
 const result=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(result.status,'accepted',result.error);assert.equal(checks,2);assert.equal(recoveries,1);
 assert.equal(result.reviewRepairs[0].workspacePath,reviewPath);
 assert.equal(result.reviewRepairs[0].verificationReceipt[0].exitCode,0);
});

for(const evidenceOnly of [false,true])test(`ordinary repair keeps a no-op completion in the same session (evidenceOnly=${evidenceOnly})`,async t=>{
 const root=await fixture(t),manager=createGitWorkspaceManager({projectRoot:root});
 const state=await manager.prepare('no-op-session'),candidate=state.integrationPath;
 await writeFile(path.join(candidate,'value.txt'),'42');
 let turns=0;const retained=[];
 const result=await executeReviewRepair({candidatePath:candidate,attempt:1,
  review:{issues:[{id:'value',problem:'核对并修复实际输出',files:['value.txt']}]}},
 {nodeId:'ROOT',projectRoot:root,onRetainedWorkspace:x=>retained.push(x)},async options=>{
  turns++;const terminal={event:'completed',evidence:'声称已解决'};
  const pending=await options.completionGuard({structuredOutput:JSON.stringify(terminal)});
  assert.equal(pending?.status,'repair-no-progress','no product or new verification must stay with this executor');
  if(evidenceOnly)terminal.verificationCommands=[{id:'value',command:`node -e "require('node:assert/strict').equal(require('node:fs').readFileSync('value.txt','utf8'),'42')"`}];
  else await writeFile(path.join(options.cwd,'value.txt'),'43');
  assert.equal(await options.completionGuard({structuredOutput:JSON.stringify(terminal)}),undefined);
  return {status:'completed',structuredOutput:JSON.stringify(terminal),output:terminal.evidence};
 });
 assert.equal(turns,1);assert.equal(retained.length,1);
 if(evidenceOnly){assert.equal(result.verificationReceipt[0].exitCode,0);assert.deepEqual(result.changedFiles,[]);}
 else assert.ok(result.changedFiles.includes('value.txt'));
});

test('coordinator repairs also keep no-op completion in their original execution session',async t=>{
 const root=await fixture(t);let checks=0,repairs=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  if(options.prompt.includes('【执行阶段修复回交】')){
   repairs++;const terminal={event:'completed',evidence:'fixed'};
   assert.equal((await options.completionGuard({structuredOutput:JSON.stringify(terminal)}))?.status,'repair-no-progress');
   await writeFile(path.join(options.cwd,'value.txt'),'42');
   assert.equal(await options.completionGuard({structuredOutput:JSON.stringify(terminal)}),undefined);
   return {status:'completed',structuredOutput:JSON.stringify(terminal),output:'fixed'};
  }
  await writeFile(path.join(options.cwd,'value.txt'),'0');return {status:'completed',output:'saved'};
 },reviewTurn:async options=>{
  checks++;
  if(checks===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'value is 0',issues:[{id:'value',problem:'must be42',files:['value.txt']}],evidence:['value=0']})};
  assert.equal(await readFile(path.join(options.cwd,'value.txt'),'utf8'),'42');
  return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'value42'})};
 }});
 const run=await coordinator.start([{taskId:'value',nodeId:'ROOT',instruction:'write value42'}],{objective:'value42',finalReviewOnly:true});
 const result=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(result.status,'accepted',result.error);assert.equal(checks,2);assert.equal(repairs,1);assert.equal(result.reviewRepairs.length,1);
});
