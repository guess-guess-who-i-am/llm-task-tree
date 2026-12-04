import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {createCandidateDelivery} from './candidate-delivery.js';

const tree=value=>`# LLM Task Graph\n## ROOT - 可预览的真实树\n- Problem: 保留成果\n- CurrentResult: ${value}\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n`;
async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'user-delivery-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree('原始结果'));
  await writeFile(path.join(root,'code.txt'),'before\n');
  await writeFile(path.join(root,'delete.txt'),'delete me\n');
  const manager=createGitWorkspaceManager({projectRoot:root}),base=await manager.prepare('fixture');
  const workerPath=await manager.createWorker('fixture','node',base.snapshotCommit);
  await writeFile(path.join(workerPath,'task-tree.md'),tree('候选的实际结果'));
  await writeFile(path.join(workerPath,'code.txt'),'candidate\n');
  await writeFile(path.join(workerPath,'new.txt'),'new artifact\n');
  await rm(path.join(workerPath,'delete.txt'));
  const run={id:'run',status:'failed',review:{verdict:'failed',reason:'一个分支仍未完成'},checkpoint:{workerPath,snapshotCommit:base.snapshotCommit}};
  const readRun=async(kind,id)=>id==='run'?run:{...run,id};
  return {root,manager,base,workerPath,run,readRun,service:createCandidateDelivery({projectRoot:root,readRun})};
}

test('real Git preview selects only chosen files; preserves unsent work and verdict; repeat and restart are safe',async t=>{
  const f=await fixture(t),listing=await f.service.list('run','run'),candidate=listing.candidates[0];
  assert.ok(candidate.previewToken);assert.equal(candidate.files.length,4);
  const preview=await f.service.preview('run','run',{previewToken:candidate.previewToken,file:'task-tree.md'});
  assert.equal(preview.nodes[0].fields.CurrentResult,'候选的实际结果');
  assert.match(preview.patch,/原始结果/);
  assert.match(await readFile(path.join(f.root,'task-tree.md'),'utf8'),/原始结果/,'preview cannot change live tree');
  // Live unrelated changes and staged user edits must survive manual apply.
  await writeFile(path.join(f.root,'personal.txt'),'personal\n');
  await gitCommand(f.root,['add','personal.txt']);
  const indexBefore=await gitCommand(f.root,['diff','--cached']);
  const result=await f.service.apply('run','run',{previewToken:candidate.previewToken,files:['task-tree.md','delete.txt']});
  assert.deepEqual(result.receipt.appliedFiles.sort(),['delete.txt','task-tree.md']);
  assert.match(await readFile(path.join(f.root,'task-tree.md'),'utf8'),/候选的实际结果/);
  assert.equal(result.receipt.treeChanges[0].changes[0].after,'候选的实际结果');
  await assert.rejects(readFile(path.join(f.root,'delete.txt')),e=>e.code==='ENOENT');
  assert.equal(await readFile(path.join(f.root,'code.txt'),'utf8'),'before\n');
  await assert.rejects(readFile(path.join(f.root,'new.txt')),e=>e.code==='ENOENT');
  assert.equal(await readFile(path.join(f.workerPath,'new.txt'),'utf8'),'new artifact\n');
  assert.equal(f.run.status,'failed');assert.equal(f.run.review.verdict,'failed');
  assert.equal(await gitCommand(f.root,['diff','--cached']),indexBefore);
  const restarted=createCandidateDelivery({projectRoot:f.root,readRun:f.readRun});
  const repeat=await restarted.apply('run','run',{previewToken:candidate.previewToken,files:['task-tree.md','delete.txt']});
  assert.deepEqual(repeat.receipt.appliedFiles,[]);
  const later=await restarted.apply('run','run',{previewToken:candidate.previewToken,files:['code.txt']});
  assert.deepEqual(later.receipt.appliedFiles,['code.txt']);
  assert.equal((await restarted.list('run','run')).receipts.length,3);
});

test('a selected conflicting file changes nothing; deselecting it allows independent delivery',async t=>{
  const f=await fixture(t),candidate=(await f.service.list('run','run')).candidates[0];
  await writeFile(path.join(f.root,'code.txt'),'user concurrent change\n');
  await assert.rejects(f.service.apply('run','run',{previewToken:candidate.previewToken,files:['code.txt','new.txt']}),e=>e.code==='DELIVERY_CONFLICT'&&e.files.includes('code.txt'));
  assert.equal(await readFile(path.join(f.root,'code.txt'),'utf8'),'user concurrent change\n');
  await assert.rejects(readFile(path.join(f.root,'new.txt')),e=>e.code==='ENOENT');
  await f.service.apply('run','run',{previewToken:candidate.previewToken,files:['new.txt']});
  assert.equal(await readFile(path.join(f.root,'new.txt'),'utf8'),'new artifact\n');
});

test('preview is immutable even if a later candidate changes or its checkout disappears',async t=>{
  const f=await fixture(t),candidate=(await f.service.list('run','run')).candidates[0];
  await writeFile(path.join(f.workerPath,'new.txt'),'newer version not previewed\n');
  await rm(f.workerPath,{recursive:true,force:true});
  const again=await f.service.list('run','run');assert.equal(again.candidates[0].commit,candidate.commit);
  await assert.rejects(readFile(path.join(f.workerPath,'new.txt')),e=>e.code==='ENOENT','listing must not recreate removed checkouts');
  const preview=await f.service.preview('run','run',{previewToken:candidate.previewToken,file:'new.txt'});
  assert.equal(preview.after.text,'new artifact\n');
  await f.service.apply('run','run',{previewToken:candidate.previewToken,files:['new.txt']});
  assert.equal(await readFile(path.join(f.root,'new.txt'),'utf8'),'new artifact\n');
});

test('finished branch immutable commits are available while other agents run, without replaying them',async t=>{
  const f=await fixture(t),commit=await f.manager.commit(f.workerPath,'worker complete',f.base.snapshotCommit);
  f.run.status='running';f.run.jobs=[{taskId:'good',status:'completed',sourceCommit:f.base.snapshotCommit,commit,workerPath:f.workerPath},{taskId:'busy',status:'running',workerPath:f.workerPath}];
  await writeFile(path.join(f.workerPath,'new.txt'),'later reused context\n');
  const listing=await f.service.list('parallel','run');assert.equal(listing.candidates.length,1);
  const candidate=listing.candidates[0];
  assert.equal((await f.service.preview('parallel','run',{previewToken:candidate.previewToken,file:'new.txt'})).after.text,'new artifact\n');
  await f.service.apply('parallel','run',{previewToken:candidate.previewToken,files:['new.txt']});
  assert.equal(f.run.status,'running');
});

test('invalid selections, foreign previews, runtime metadata and missing baselines are rejected',async t=>{
  const f=await fixture(t);
  await writeFile(path.join(f.workerPath,'.task-tree-manual-deliveries.json'),'do not merge');
  await writeFile(path.join(f.workerPath,'.task-tree-direct-state.json'),'do not merge');
  const candidate=(await f.service.list('run','run')).candidates[0];assert.equal(candidate.files.length,4);
  for(const files of [[],['../escape'],['not-listed'],['.task-tree-direct-state.json']])
    await assert.rejects(f.service.apply('run','run',{previewToken:candidate.previewToken,files}),e=>e.code==='INVALID_DELIVERY');
  await assert.rejects(f.service.apply('run','another',{previewToken:candidate.previewToken,files:['new.txt']}),e=>e.code==='PREVIEW_NOT_FOUND');
  f.run.checkpoint.snapshotCommit='';
  const missing=(await f.service.list('run','run')).candidates[0];assert.equal(missing.code,'CANDIDATE_BASE_MISSING');
});

test('later review candidate must not silently inherit the original worker baseline',async t=>{
  const f=await fixture(t);
  f.run.workspacePath=path.join(f.root,'备用/IDE分支/工作区/later/worker-review');
  f.run.retainedWorkspaces=[{workspacePath:f.run.workspacePath,role:'review-candidate'}];
  const listing=await f.service.list('run','run');
  assert.equal(listing.candidates.find(item=>item.label==='最后保留候选').code,'CANDIDATE_BASE_MISSING');
  assert.equal(listing.candidates[0].files.length,4);
});

test('non-overlapping concurrent tree edits merge without losing either node field',async t=>{
  const f=await fixture(t),candidate=(await f.service.list('run','run')).candidates[0];
  await writeFile(path.join(f.root,'task-tree.md'),tree('原始结果').replace('保留成果','用户新目标'));
  await f.service.apply('run','run',{previewToken:candidate.previewToken,files:['task-tree.md']});
  const result=await readFile(path.join(f.root,'task-tree.md'),'utf8');
  assert.match(result,/用户新目标/);assert.match(result,/候选的实际结果/);
});

test('delivery status distinguishes recorded integration, identical content without evidence, and no candidate changes',async t=>{
  const f=await fixture(t),commit=await f.manager.commit(f.workerPath,'worker complete',f.base.snapshotCommit);
  f.run.jobs=[{taskId:'source',title:'source',status:'completed',workerPath:f.workerPath,sourceCommit:f.base.snapshotCommit,commit,appliedFiles:['code.txt','new.txt','delete.txt']}];
  // Same bytes alone cannot prove integration; a receipt alone cannot prove current content.
  await writeFile(path.join(f.root,'code.txt'),'candidate\n');
  await writeFile(path.join(f.root,'task-tree.md'),tree('候选的实际结果'));
  await rm(path.join(f.root,'delete.txt'));
  const listing=await f.service.list('parallel','run'),candidate=listing.candidates[0];
  const byPath=Object.fromEntries(candidate.files.map(file=>[file.path,file]));
  assert.equal(candidate.baseCommit,f.base.snapshotCommit);
  assert.equal(byPath['code.txt'].integrationStatus,'recorded-current');
  assert.deepEqual(byPath['code.txt'].mergeEvidence,['run']);
  assert.equal(byPath['delete.txt'].integrationStatus,'recorded-current');
  assert.equal(byPath['task-tree.md'].integrationStatus,'identical-unconfirmed');
  assert.deepEqual(byPath['task-tree.md'].mergeEvidence,[]);
  assert.equal(byPath['new.txt'].integrationStatus,'recorded-different');
  assert.deepEqual(candidate.summary,{changedFiles:4,matchesCurrent:3,remainingFiles:1,recordedCurrentFiles:2,recordedDifferentFiles:1,identicalWithoutReceipt:1});
  f.run.jobs[0].sourceCommit=commit;
  const unchanged=(await f.service.list('parallel','run')).candidates[0];
  assert.equal(unchanged.summary.changedFiles,0);
  assert.equal(unchanged.summary.remainingFiles,0);
});

test('manual integration evidence survives restart and is restricted to its candidate version',async t=>{
  const f=await fixture(t),candidate=(await f.service.list('run','run')).candidates[0];
  assert.equal(candidate.files.find(file=>file.path==='new.txt').integrationStatus,'pending');
  await f.service.apply('run','run',{previewToken:candidate.previewToken,files:['new.txt']});
  const restarted=createCandidateDelivery({projectRoot:f.root,readRun:f.readRun});
  let item=(await restarted.list('run','run')).candidates[0].files.find(file=>file.path==='new.txt');
  assert.equal(item.integrationStatus,'recorded-current');assert.deepEqual(item.mergeEvidence,['manual']);
  await writeFile(path.join(f.root,'new.txt'),'later project change\n');
  item=(await restarted.list('run','run')).candidates[0].files.find(file=>file.path==='new.txt');
  assert.equal(item.integrationStatus,'recorded-different');
  await writeFile(path.join(f.workerPath,'new.txt'),'newer unmerged candidate\n');
  item=(await restarted.list('run','run')).candidates[0].files.find(file=>file.path==='new.txt');
  assert.equal(item.integrationStatus,'pending');assert.deepEqual(item.mergeEvidence,[]);
});

test('another branch receipt cannot prove this branch integrated; interrupted review stays pending',async t=>{
  const f=await fixture(t),commit=await f.manager.commit(f.workerPath,'worker complete',f.base.snapshotCommit);
  f.run.jobs=[
    {taskId:'applied',status:'completed',sourceCommit:f.base.snapshotCommit,commit,workerPath:f.workerPath,appliedFiles:['new.txt']},
    {taskId:'other',status:'completed',sourceCommit:f.base.snapshotCommit,commit,workerPath:f.workerPath+'-other'}
  ];
  f.run.result={appliedFiles:['new.txt']};
  f.run.review={verdict:'failed',status:'pending',failureCategory:'model-quota',reason:'账户额度不足，验收中断'};
  await writeFile(path.join(f.root,'new.txt'),'new artifact\n');
  const listing=await f.service.list('parallel','run');
  assert.equal(listing.candidates[0].files.find(file=>file.path==='new.txt').integrationStatus,'recorded-current');
  assert.equal(listing.candidates[1].files.find(file=>file.path==='new.txt').integrationStatus,'identical-unconfirmed');
  assert.equal(listing.review.status,'pending');assert.equal(f.run.status,'failed');
});
