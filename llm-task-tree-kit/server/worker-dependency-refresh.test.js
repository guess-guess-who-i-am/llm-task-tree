import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';

async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'dependency-refresh-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'a.txt'),'旧输入\n');
 const workspace=createGitWorkspaceManager({projectRoot:root}),state=await workspace.prepare('test');
 const workerPath=await workspace.createWorker('test','consumer',state.snapshotCommit);
 await writeFile(path.join(workerPath,'b.txt'),'旧派生成果\n');
 const previousCommit=await workspace.commit(workerPath,'consumer',state.snapshotCommit);
 await workspace.integrate(state.integrationPath,previousCommit,state.snapshotCommit);
 await writeFile(path.join(state.integrationPath,'a.txt'),'新输入\n');
 const upstream=await workspace.commit(state.integrationPath,'revised upstream');
 return {workspace,workerPath,previousCommit,upstream};
}

test('refreshing dependency inputs keeps delivered output and late edits while exposing the new upstream',async t=>{
 const {workspace,workerPath,previousCommit,upstream}=await fixture(t);
 await writeFile(path.join(workerPath,'late-draft.txt'),'用户保留的补充\n');
 const receipt=await workspace.refreshWorkerInputs(workerPath,upstream,{previousCommit});
 assert.equal(await readFile(path.join(workerPath,'a.txt'),'utf8'),'新输入\n');
 assert.equal(await readFile(path.join(workerPath,'b.txt'),'utf8'),'旧派生成果\n');
 assert.equal(await readFile(path.join(workerPath,'late-draft.txt'),'utf8'),'用户保留的补充\n');
 assert.equal(await gitCommand(workerPath,['show',`${receipt.previousCheckpoint.commit}:a.txt`]),'旧输入\n');
 const delta=await workspace.inspectChanges(workerPath,upstream);
 assert.deepEqual(delta.changedFiles,['late-draft.txt'],'upstream changes must not be re-delivered as worker edits');
});

test('a real input conflict preserves the original checkpoint and releases derived refresh scratch',async t=>{
 const {workspace,workerPath,previousCommit,upstream}=await fixture(t);
 await writeFile(path.join(workerPath,'a.txt'),'另一个保留的输入修改\n');
 let failure;
 try {await workspace.refreshWorkerInputs(workerPath,upstream,{previousCommit});}catch(error){failure=error;}
 assert.equal(failure?.code,'CHERRY_PICK_CONFLICT');
 assert.equal(await readFile(path.join(workerPath,'a.txt'),'utf8'),'另一个保留的输入修改\n');
 const original=failure.retainedWorkspaces.find(item=>item.role==='original-candidate');
 assert.ok(original?.checkpoint?.commit);
 assert.equal(await gitCommand(workerPath,['show',`${original.checkpoint.commit}:a.txt`]),'另一个保留的输入修改\n');
 assert.deepEqual((await readdir(path.dirname(workerPath))).filter(name=>name.startsWith(path.basename(workerPath)+'.dependency-')),[],
  'failed deterministic merge scratch must not remain as another recoverable product');
 assert.equal(failure.retainedWorkspaces.some(item=>item.role==='dependency-refresh-candidate'),false);
});

test('interruption after refresh scratch creation preserves authored drafts without retaining another checkout',async t=>{
 const {workspace,workerPath,previousCommit,upstream}=await fixture(t);
 await writeFile(path.join(workerPath,'late-draft.txt'),'用户独有草稿\n');
 workspace.integrate=async()=>{throw Object.assign(new Error('cancelled'),{code:'ABORT_ERR'});};
 await assert.rejects(workspace.refreshWorkerInputs(workerPath,upstream,{previousCommit}),error=>{
  assert.equal(error.code,'ABORT_ERR');
  assert.ok(error.retainedWorkspaces.some(item=>item.role==='original-candidate'&&item.checkpoint?.commit));
  return true;
 });
 assert.equal(await readFile(path.join(workerPath,'late-draft.txt'),'utf8'),'用户独有草稿\n');
 assert.deepEqual((await readdir(path.dirname(workerPath))).filter(name=>name.startsWith(path.basename(workerPath)+'.dependency-')),[]);
});

test('a concurrent scratch consumer prevents deletion without masking the original failure',async t=>{
 const {workspace,workerPath,previousCommit,upstream}=await fixture(t);
 let protection,candidate;
 workspace.integrate=async cwd=>{
  candidate=cwd;protection=await workspace.protectWorkspace(cwd);
  await writeFile(path.join(cwd,'consumer-draft.txt'),'正在使用的独有内容\n');
  throw Object.assign(new Error('cancelled'),{code:'ABORT_ERR'});
 };
 try {
 await assert.rejects(workspace.refreshWorkerInputs(workerPath,upstream,{previousCommit}),error=>{
  assert.equal(error.code,'ABORT_ERR');
  assert.ok(error.cleanupErrors?.some(item=>item.code==='WORKSPACE_IN_USE'));
  assert.ok(error.retainedWorkspaces.some(item=>item.workspacePath===candidate));
  return true;
 });
 assert.equal(await readFile(path.join(candidate,'consumer-draft.txt'),'utf8'),'正在使用的独有内容\n');
 }finally{await protection?.release();}
});
