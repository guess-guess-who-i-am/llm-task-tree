import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as location from './tree-node-location.js';

const markdown=(id,fields='')=>`# LLM Task Graph\n\n## ${id} - source\n\n- Problem: 来源\n${fields}\n# GraphState\n\n- Current: ${id}\n- Next: ${id}\n\n# Edges\n`;
async function fixture(t){const projectRoot=await mkdtemp(path.join(os.tmpdir(),'source-location-'));t.after(()=>rm(projectRoot,{recursive:true,force:true}));return projectRoot;}
test('source lookup failure retains exact selected tree, baseline and workspace without searching another ROOT',async t=>{
  const projectRoot=await fixture(t);
  await mkdir(path.join(projectRoot,'trees'));
  await writeFile(path.join(projectRoot,'trees/selected.md'),markdown('SELECTED'));
  await writeFile(path.join(projectRoot,'task-tree.md'),markdown('ROOT'));
  const options={projectRoot,treeFile:'trees/selected.md',treeId:'selected',sourceCommit:'a'.repeat(40),runId:'run-1',taskId:'task-1'};
  assert.equal(typeof location.resolveSourceTreeNode,'function');
  await assert.rejects(location.resolveSourceTreeNode(options,'ROOT'),error=>{
    assert.equal(error.code,'SOURCE_TREE_NODE_NOT_FOUND');
    assert.equal(error.sourceLocation.nodeId,'ROOT');assert.equal(error.sourceLocation.treeFile,options.treeFile);
    assert.equal(error.sourceLocation.sourceCommit,options.sourceCommit);assert.equal(error.sourceLocation.workspacePath,projectRoot);
    assert.deepEqual(error.sourceLocation.linkedPaths,['trees/selected.md']);
    assert.equal(error.sourceLocation.taskId,'task-1');return true;
  });
});
test('source recovery is verified by rereading the same linked contract, never trusting another tree location',async t=>{
  const projectRoot=await fixture(t);await writeFile(path.join(projectRoot,'task-tree.md'),markdown('ROOT'));
  const options={projectRoot,treeFile:'task-tree.md',sourceCommit:'b'.repeat(40)};
  assert.equal(typeof location.resolveSourceTreeNode,'function');
  await assert.rejects(location.resolveSourceTreeNode({...options,restore:async()=>({location:{path:'trees/other.md',node:{id:'MISSING'}},restoredPaths:[]})},'MISSING'),{code:'SOURCE_TREE_NODE_NOT_FOUND'});
  const result=await location.resolveSourceTreeNode({...options,restore:async()=>{
    await writeFile(path.join(projectRoot,'task-tree.md'),markdown('ROOT','- SubtreeFile: subtrees/detail.md'));
    await mkdir(path.join(projectRoot,'subtrees'));await writeFile(path.join(projectRoot,'subtrees/detail.md'),markdown('MISSING'));
    return {restoredPaths:['subtrees/detail.md']};
  }},'MISSING');
  assert.equal(result.location.path,'subtrees/detail.md');assert.equal(result.receipt.status,'restored');
  assert.deepEqual(result.receipt.linkedPaths,['task-tree.md','subtrees/detail.md']);
});

test('coordinator persists the failure locator after workspace cleanup without starting a model',async t=>{
  const {createParallelCodexCoordinator}=await import('./codex-coordinator.js');
  const projectRoot=await fixture(t),workerPath=await fixture(t);
  await writeFile(path.join(projectRoot,'task-tree.md'),markdown('ROOT'));
  await writeFile(path.join(workerPath,'task-tree.md'),markdown('OTHER'));
  let modelCalls=0;
  const workspace={
    async prepare(){return {integrationPath:'integration',snapshotCommit:'baseline-1'};},
    async head(){return 'baseline-1';},async createWorker(){return workerPath;},
    async inspectChanges(){return {changedFiles:[],violations:[]};},
    async removeWorker(){},async cleanup(){},
    async summarize(){return {changedFiles:[],stat:'',patchPreview:''};}
  };
  const coordinator=createParallelCodexCoordinator({projectRoot,workspace,startTurn:async()=>{modelCalls++;return {status:'completed',output:'unexpected'};}});
  t.after(()=>coordinator.drain());
  const started=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'完成当前任务'}]);
  const done=await coordinator.wait(started.id);await coordinator.drain();
  assert.equal(modelCalls,0);assert.equal(done.jobs[0].failure.code,'SOURCE_TREE_NODE_NOT_FOUND');
  const receipt=done.jobs[0].sourceLocation;
  assert.equal(receipt.workspacePath,workerPath);assert.equal(receipt.sourceCommit,'baseline-1');
  assert.equal(receipt.runId,started.id);assert.equal(receipt.taskId,'a');assert.equal(receipt.nodeId,'ROOT');
  assert.equal(done.jobs[0].workerPath,undefined);
  assert.deepEqual(done.events.find(event=>event.type==='worker_source_tree_lookup_failed').sourceLocation,receipt);
});

test('status reads refresh queued-message reasons after target blocks without changing task or delivery state',async t=>{
  const {createParallelCodexCoordinator}=await import('./codex-coordinator.js');
  const projectRoot=await fixture(t);await mkdir(path.join(projectRoot,'.task-tree-runs'));
  const run={id:'status-read',status:'running',jobs:[{taskId:'a',status:'completed'},{taskId:'b',status:'blocked',failure:{code:'DEPENDENCY_BLOCKED'}}],
    peerMessages:[{id:'message-1',kind:'notice',fromTaskId:'a',toTaskId:'b',status:'queued',waitReason:'delivery-boundary'}]};
  await writeFile(path.join(projectRoot,'.task-tree-runs/status-read.json'),JSON.stringify(run));
  const coordinator=createParallelCodexCoordinator({projectRoot});
  const snapshot=await coordinator.snapshot(run.id,{view:'progress'});
  assert.equal(snapshot.jobs[0].communication.waitingForRecovery,1);
  assert.match(snapshot.jobs[0].communication.label,/等待目标恢复/);
  const full=await coordinator.snapshot(run.id);
  assert.deepEqual(full.jobs.map(job=>job.status),['completed','blocked']);
  assert.equal(full.peerMessages[0].waitReason,'target-recovery');assert.equal(full.peerMessages[0].status,'queued');
});
