import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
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

test('a real input conflict retains both original edits and the refresh candidate',async t=>{
 const {workspace,workerPath,previousCommit,upstream}=await fixture(t);
 await writeFile(path.join(workerPath,'a.txt'),'另一个保留的输入修改\n');
 let failure;
 try {await workspace.refreshWorkerInputs(workerPath,upstream,{previousCommit});}catch(error){failure=error;}
 assert.equal(failure?.code,'CHERRY_PICK_CONFLICT');
 assert.equal(await readFile(path.join(workerPath,'a.txt'),'utf8'),'另一个保留的输入修改\n');
 const candidate=failure.retainedWorkspaces.find(item=>item.role==='dependency-refresh-candidate');
 assert.ok(candidate);assert.match(await readFile(path.join(candidate.workspacePath,'a.txt'),'utf8'),/新输入/);
});
