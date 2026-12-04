import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,rename} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {resolveContinuationWorkspace} from './retained-node-workspaces.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';

async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'workspace-recovery-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 恢复\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const workspace=createGitWorkspaceManager({projectRoot:root});
  return {root,workspace,state:await workspace.prepare('recover')};
}

test('continuation after moving the project restores exact cold files at the new location',async t=>{
  const {root,workspace,state}=await fixture(t);
  const worker=await workspace.createWorker('recover','node',state.snapshotCommit);
  await writeFile(path.join(worker,'unfinished.txt'),'latest dirty work must survive moving');
  const stored=await workspace.compactWorkspace(worker);
  const moved=root+'-moved';t.after(()=>rm(moved,{recursive:true,force:true}));
  await rename(root,moved);
  const run={id:'recover',projectRoot:root,status:'stopped',checkpoint:{...state,workerPath:worker}};
  const result=await resolveContinuationWorkspace({projectRoot:moved,run});
  assert.equal(result.workerPath,path.join(moved,path.relative(root,worker)));
  assert.equal(await readFile(path.join(result.workerPath,'unfinished.txt'),'utf8'),'latest dirty work must survive moving');
  assert.equal(await gitCommand(result.workerPath,['rev-parse','HEAD']),stored.originalHead+'\n');
  assert.equal(result.checkpoint.integrationPath,path.join(moved,path.relative(root,state.integrationPath)));
  assert.equal(result.checkpoint.runDir,path.join(moved,path.relative(root,state.runDir)));
});

test('moving a live checkout repairs Git backlinks and preserves dirty work and staging',async t=>{
  const {root,workspace,state}=await fixture(t),worker=await workspace.createWorker('recover','node',state.snapshotCommit);
  await writeFile(path.join(worker,'staged.txt'),'staged work');await gitCommand(worker,['add','staged.txt']);
  await writeFile(path.join(worker,'draft.txt'),'unstaged work');
  const status=await gitCommand(worker,['status','--porcelain']);
  const moved=root+'-moved';t.after(()=>rm(moved,{recursive:true,force:true}));await rename(root,moved);
  const result=await resolveContinuationWorkspace({projectRoot:moved,run:{projectRoot:root,checkpoint:{...state,workerPath:worker}}});
  assert.equal(await gitCommand(result.workerPath,['status','--porcelain']),status);
  assert.equal(await readFile(path.join(result.workerPath,'draft.txt'),'utf8'),'unstaged work');
});

test('a moved review candidate resumes its newest saved changes on the next continuation',async t=>{
  const {root,workspace,state}=await fixture(t),worker=await workspace.createWorker('recover','review',state.snapshotCommit);
  await writeFile(path.join(worker,'draft.txt'),'before moving');await workspace.compactWorkspace(worker);
  const moved=root+'-moved';t.after(()=>rm(moved,{recursive:true,force:true}));await rename(root,moved);
  const first=await resolveContinuationWorkspace({projectRoot:moved,run:{projectRoot:root,workspacePath:worker,
    checkpoint:{...state,workerPath:worker},retainedWorkspaces:[{workspacePath:worker,sourcePath:worker,role:'review-candidate'}]}});
  await writeFile(path.join(first.workerPath,'draft.txt'),'new work after moving');
  await createGitWorkspaceManager({projectRoot:moved}).compactWorkspace(first.workerPath);
  const second=await resolveContinuationWorkspace({projectRoot:moved,run:{projectRoot:moved,workspacePath:first.workerPath,
    checkpoint:first.checkpoint,retainedWorkspaces:first.retainedWorkspaces}});
  assert.equal(await readFile(path.join(second.workerPath,'draft.txt'),'utf8'),'new work after moving');
});

test('a copied receipt without the matching current-repository Git ref cannot claim moved work',async t=>{
  const {root,workspace,state}=await fixture(t),worker=await workspace.createWorker('recover','node',state.snapshotCommit);
  await writeFile(path.join(worker,'draft.txt'),'must not invent this work');await workspace.compactWorkspace(worker);
  const moved=root+'-moved';t.after(()=>rm(moved,{recursive:true,force:true}));await rename(root,moved);
  const hash=createHash('sha256').update(worker).digest('hex');
  await gitCommand(moved,['update-ref','-d','refs/task-tree/storage/'+hash]);
  await assert.rejects(resolveContinuationWorkspace({projectRoot:moved,run:{projectRoot:root,checkpoint:{...state,workerPath:worker}}}),
    error=>error.code==='CONTINUATION_WORKSPACE_UNAVAILABLE');
  await assert.rejects(readFile(path.join(moved,path.relative(root,worker),'draft.txt')),{code:'ENOENT'});
});

test('missing integration restores its latest checkpoint, including already integrated work',async t=>{
  const {root,workspace,state}=await fixture(t);
  state.integrationCommit=state.snapshotCommit; // stale JSON before checkpoint persistence
  await writeFile(path.join(state.integrationPath,'accepted.txt'),'accepted branch result');
  await workspace.checkpointWorkspace(state.integrationPath);
  await rm(state.integrationPath,{recursive:true});
  // Simulate stale registration pruning and an ordinary Git GC after reboot.
  await gitCommand(root,['worktree','prune']);
  await gitCommand(root,['gc','--prune=now']);
  const fresh=createGitWorkspaceManager({projectRoot:root});
  const receipt=await fresh.restoreIntegration(state,{hasIntegratedChanges:true});
  assert.equal(receipt.restored,true);
  assert.equal(await readFile(path.join(state.integrationPath,'accepted.txt'),'utf8'),'accepted branch result');
  assert.equal(await fresh.head(state.integrationPath),receipt.commit);
});

test('missing initial integration can use its recorded snapshot but never current project HEAD',async t=>{
  const {root,state}=await fixture(t);
  await rm(state.integrationPath,{recursive:true});
  await writeFile(path.join(root,'new-live.txt'),'must not silently enter the old run');
  const fresh=createGitWorkspaceManager({projectRoot:root});
  const receipt=await fresh.restoreIntegration(state);
  assert.equal(receipt.commit,state.snapshotCommit);
  await assert.rejects(readFile(path.join(state.integrationPath,'new-live.txt')),{code:'ENOENT'});
});

test('legacy integration with merged jobs and no exact checkpoint refuses rollback to its baseline',async t=>{
  const {root,state}=await fixture(t);
  const missing=path.join(state.runDir,'unknown-integration');
  const fresh=createGitWorkspaceManager({projectRoot:root});
  await assert.rejects(fresh.restoreIntegration({...state,integrationPath:missing},{hasIntegratedChanges:true}),
    e=>e.code==='WORKSPACE_CHECKPOINT_UNAVAILABLE');
});

test('retained dirty worker is recoverable without keeping a full directory copy',async t=>{
  const {root,workspace,state}=await fixture(t);
  const worker=await workspace.createWorker('recover','worker',state.snapshotCommit,{contextKey:'node',persistentContext:true});
  await writeFile(path.join(worker,'draft.txt'),'latest unfinished work');
  const before=await gitCommand(worker,['status','--porcelain']);
  await workspace.removeWorker(worker,{preserveContext:true});
  assert.equal(await gitCommand(worker,['status','--porcelain']),before,'checkpoint must not stage or modify original files');
  await rm(worker,{recursive:true});
  await gitCommand(root,['worktree','prune']);
  await gitCommand(root,['gc','--prune=now']);
  const fresh=createGitWorkspaceManager({projectRoot:root});
  assert.equal(await fresh.resumePersistentWorker('node'),worker);
  assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'latest unfinished work');
});

test('continuation restores the latest review checkpoint instead of choosing an older worker',async t=>{
  const {root,workspace,state}=await fixture(t);
  const review=await workspace.createWorker('recover','review',state.snapshotCommit);
  await writeFile(path.join(review,'review-result.txt'),'latest review fix');
  await workspace.checkpointWorkspace(review);
  await rm(review,{recursive:true});
  const receipt=await resolveContinuationWorkspace({projectRoot:root,run:{checkpoint:{workerPath:state.integrationPath},
    retainedWorkspaces:[{role:'review-candidate',workspacePath:review}]}});
  assert.equal(receipt.workerPath,review);
  assert.equal(await readFile(path.join(review,'review-result.txt'),'utf8'),'latest review fix');
});

test('recovery never writes through a symlink or outside managed storage',async t=>{
  const {root,workspace,state}=await fixture(t);
  await assert.rejects(workspace.restoreWorkspace(path.join(root,'not-managed'),{checkpointCommit:state.snapshotCommit}),
    e=>e.code==='WORKSPACE_RECOVERY_PATH_INVALID');
  await symlink(root,path.join(state.runDir,'redirect'));
  await assert.rejects(workspace.restoreWorkspace(path.join(state.runDir,'redirect','other'),{checkpointCommit:state.snapshotCommit}),
    e=>e.code==='WORKSPACE_RECOVERY_PATH_INVALID');
});

test('accepted context can release its directory and resume from Git; newer edits are never deleted',async t=>{
  const {root,workspace,state}=await fixture(t);
  const worker=await workspace.createWorker('recover','worker',state.snapshotCommit,{contextKey:'node',persistentContext:true});
  await writeFile(path.join(worker,'result.txt'),'accepted result');
  const saved=await workspace.removeWorker(worker,{preserveContext:true});
  await writeFile(path.join(worker,'new-edit.txt'),'edited after acceptance');
  assert.equal((await workspace.compactContext('node',saved.commit)).removed,false);
  assert.equal(await readFile(path.join(worker,'new-edit.txt'),'utf8'),'edited after acceptance');
  await rm(path.join(worker,'new-edit.txt'));
  const reverted=await workspace.checkpointWorkspace(worker);
  assert.equal((await workspace.compactContext('node',reverted.commit)).removed,true);
  await assert.rejects(readFile(path.join(worker,'result.txt')),{code:'ENOENT'});
  const fresh=createGitWorkspaceManager({projectRoot:root});
  assert.equal(await fresh.resumePersistentWorker('node'),worker);
  assert.equal(await readFile(path.join(worker,'result.txt'),'utf8'),'accepted result');
});

test('coordinator resumes a failed branch after both integration and worker checkouts disappear',async t=>{
  const {root}=await fixture(t);
  let calls=0;
  const startTurn=async options=>{
    calls++;
    if(calls===1){
      await writeFile(path.join(options.cwd,'draft.txt'),'resume this exact draft');
      return {status:'failed',threadId:'retained-session',error:{message:'simulated interruption'},output:'partial'};
    }
    assert.equal(await readFile(path.join(options.cwd,'draft.txt'),'utf8'),'resume this exact draft');
    await writeFile(path.join(options.cwd,'result.txt'),'finished using the saved draft');
    return {status:'completed',threadId:'retained-session',output:'已完成'};
  };
  const first=createParallelCodexCoordinator({projectRoot:root,startTurn});
  const run=await first.start([{taskId:'work',nodeId:'ROOT',instruction:'保存草稿并完成结果文件',writeSet:['draft.txt','result.txt'],dependsOn:[]}]);
  assert.equal((await first.wait(run.id)).status,'failed');
  await first.drain();
  const persisted=JSON.parse(await readFile(path.join(root,'.task-tree-runs',run.id+'.json')));
  assert.ok(persisted.jobs[0].workspaceCheckpoint?.commit);
  await rm(persisted.workspace.integrationPath,{recursive:true});
  await rm(persisted.jobs[0].workspaceCheckpoint.workspacePath,{recursive:true});
  const restarted=createParallelCodexCoordinator({projectRoot:root,startTurn});
  await restarted.resume(run.id);
  const finished=await restarted.wait(run.id);await restarted.drain();
  assert.equal(finished.status,'accepted',finished.error);
  assert.equal(calls,2);
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'finished using the saved draft');
  assert.ok(finished.events.some(e=>e.type==='integration_restored'));
});

test('a stopped direct execution saves its draft as a real recoverable product checkpoint',async t=>{
  const {root}=await fixture(t);
  const direct=createDirectNodeWorkspace({projectRoot:root});
  const state=await direct.prepare('stopped-direct');
  await writeFile(path.join(state.workerPath,'draft.txt'),'unfinished direct work');
  await direct.finish(state,{nodeId:'ROOT',status:'stopped'});
  await rm(state.workerPath,{recursive:true});
  const restored=await resolveContinuationWorkspace({projectRoot:root,run:{checkpoint:state}});
  assert.equal(await readFile(path.join(restored.workerPath,'draft.txt'),'utf8'),'unfinished direct work');
});

test('a surviving directory without its Git metadata never borrows the parent repository HEAD',async t=>{
  const {root,workspace,state}=await fixture(t);
  const ref='refs/task-tree/workspaces/'+createHash('sha256').update(path.resolve(state.integrationPath)).digest('hex');
  const original=String(await gitCommand(root,['rev-parse',ref])).trim();
  await rm(state.integrationPath,{recursive:true});
  await mkdir(state.integrationPath);
  await writeFile(path.join(state.integrationPath,'surviving-draft.txt'),'do not overwrite');
  await writeFile(path.join(root,'new-main-only.txt'),'not the original candidate');
  await workspace.prepare('new-main');
  await workspace.restoreIntegration(state);
  assert.equal(String(await gitCommand(state.integrationPath,['rev-parse','HEAD'])).trim(),original);
  assert.equal(await readFile(path.join(state.integrationPath,'surviving-draft.txt'),'utf8'),'do not overwrite');
  await assert.rejects(readFile(path.join(state.integrationPath,'new-main-only.txt')),{code:'ENOENT'});
});

test('reusing a context does not let GC delete an older unfinished run checkpoint',async t=>{
  const {root,workspace,state}=await fixture(t);
  const worker=await workspace.createWorker('recover','worker',state.snapshotCommit,{contextKey:'shared',persistentContext:true});
  await writeFile(path.join(worker,'draft.txt'),'unfinished task A');
  const a=await workspace.removeWorker(worker,{preserveContext:true,checkpointOwner:'run-a/task'});
  await writeFile(path.join(worker,'draft.txt'),'newer task B');
  await workspace.removeWorker(worker,{preserveContext:true,checkpointOwner:'run-b/task'});
  await rm(worker,{recursive:true});await gitCommand(root,['worktree','prune']);await gitCommand(root,['gc','--prune=now']);
  const fresh=createGitWorkspaceManager({projectRoot:root});
  await fresh.resumePersistentWorker('shared',{checkpointCommit:a.commit});
  assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'unfinished task A');
  await fresh.releaseCheckpoint(a);
  await fresh.releaseCheckpoint(a); // finalization can resume after process interruption
  await assert.rejects(gitCommand(root,['rev-parse','--verify',a.ownerRef]));
});
