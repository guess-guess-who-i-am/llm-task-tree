import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,mkdir,rm,lstat} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {retainedNodeWorkspaces,resolveContinuationWorkspace} from './retained-node-workspaces.js';

async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'compact-storage-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 保存\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const manager=createGitWorkspaceManager({projectRoot:root});
 const state=await manager.prepare('test');
 return {root,manager,state};
}
test('Git-locked review remains readable to a second manager while compaction is attempted',async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','review',state.snapshotCommit);
 await writeFile(path.join(worker,'candidate.txt'),'actual candidate');
 await gitCommand(root,['worktree','lock','--reason','active independent review',worker]);
 const other=createGitWorkspaceManager({projectRoot:root});
 const result=await other.compactWorkspace(worker);
 assert.equal(result.removed,false);assert.equal(result.reason,'locked-workspace');
 assert.equal(await readFile(path.join(worker,'candidate.txt'),'utf8'),'actual candidate');
 await gitCommand(root,['worktree','unlock',worker]);
 assert.equal((await other.compactWorkspace(worker)).removed,true);
});
test('a reasonless user Git lock is preserved through review protection',async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','manual-lock',state.snapshotCommit);
 await gitCommand(root,['worktree','lock',worker]);
 const protection=await manager.protectWorkspace(worker);
 await protection.release();
 assert.equal((await manager.compactWorkspace(worker)).reason,'locked-workspace');
 await gitCommand(root,['worktree','unlock',worker]);
 assert.equal((await manager.compactWorkspace(worker)).removed,true);
});
test('a cold candidate releases its checkout and exactly restores staged, dirty and ignored business inputs',async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','draft',state.snapshotCommit);
 await writeFile(path.join(worker,'.gitignore'),'input/\nnode_modules/\n');
 await writeFile(path.join(worker,'staged.txt'),'staged');await gitCommand(worker,['add','staged.txt']);
 await writeFile(path.join(worker,'staged.txt'),'unstaged after staging');
 await writeFile(path.join(worker,'draft.txt'),'unfinished business result');
 await mkdir(path.join(worker,'input'));await writeFile(path.join(worker,'input','source.txt'),'required ignored input');
 await mkdir(path.join(worker,'node_modules'));await writeFile(path.join(worker,'node_modules','cache.bin'),'disposable');
 const before=await gitCommand(worker,['status','--porcelain']);
 const receipt=await manager.compactWorkspace(worker);
 assert.equal(receipt.removed,true);
 await assert.rejects(lstat(worker),{code:'ENOENT'});
 await gitCommand(root,['gc','--prune=now']);
 const fresh=createGitWorkspaceManager({projectRoot:root});await fresh.restoreWorkspace(worker);
 assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'unfinished business result');
 assert.equal(await readFile(path.join(worker,'input','source.txt'),'utf8'),'required ignored input');
 assert.equal(await readFile(path.join(worker,'staged.txt'),'utf8'),'unstaged after staging');
 assert.equal(await gitCommand(worker,['show',':staged.txt']),'staged');
 assert.equal(await gitCommand(worker,['status','--porcelain']),before);
 await assert.rejects(lstat(path.join(worker,'node_modules')),{code:'ENOENT'});
});
test('compaction refuses active contexts, secrets and foreign paths without deleting them',async t=>{
 const {root,manager,state}=await fixture(t);
 const active=await manager.createWorker('test','active',state.snapshotCommit,{contextKey:'active'});
 assert.equal((await manager.compactWorkspace(active)).removed,false);
 const secret=await manager.createWorker('test','secret',state.snapshotCommit);
 await writeFile(path.join(secret,'.env'),'do not read or copy this');
 await assert.rejects(manager.compactWorkspace(secret),{code:'WORKSPACE_SECRET_PRESENT'});
 assert.ok(await lstat(secret));
 await assert.rejects(manager.compactWorkspace(root),{code:'WORKSPACE_STORAGE_PATH_INVALID'});
 await manager.removeWorker(active).catch(()=>{});
});
test('cold candidates remain visible to the retained index and continue at the original path',async t=>{
 const {root,manager,state}=await fixture(t);
 const worker=await manager.createWorker('test','last-review',state.snapshotCommit);
 await writeFile(path.join(worker,'review-fix.txt'),'latest repair');
 await manager.compactWorkspace(worker);
 const run={id:'test',treeId:'method',nodeId:'ROOT',status:'failed',workspacePath:worker};
 await mkdir(path.join(root,'.task-tree-dialogue-backups'));
 await writeFile(path.join(root,'.task-tree-dialogue-backups','1794032000000-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-before-next-turn.json'),JSON.stringify({runs:[run]}));
 const found=await retainedNodeWorkspaces({projectRoot:root,treeId:'method',nodeId:'ROOT'});
 assert.equal(found.sources[0]?.workerPath,worker);
 await assert.rejects(lstat(worker),{code:'ENOENT'},'listing must not expand the cold checkout');
 const restored=await resolveContinuationWorkspace({projectRoot:root,run});
 assert.equal(restored.workerPath,worker);
 assert.equal(await readFile(path.join(worker,'review-fix.txt'),'utf8'),'latest repair');
});
test('two cold checkouts reference a single Git blob instead of keeping full copies',async t=>{
 const {root,manager,state}=await fixture(t),receipts=[];
 for(const id of ['a','b']){
  const worker=await manager.createWorker('test',id,state.snapshotCommit);
  await writeFile(path.join(worker,'large.dat'),'shared data'.repeat(10000));
  receipts.push(await manager.compactWorkspace(worker));
 }
 const blobs=await Promise.all(receipts.map(r=>gitCommand(root,['rev-parse',r.storageCommit+':large.dat'])));
 assert.equal(blobs[0],blobs[1]);
 assert.equal((await gitCommand(root,['worktree','list','--porcelain'])).includes('worker-a'),false);
 for(const r of receipts)await assert.rejects(lstat(r.workspacePath),{code:'ENOENT'});
});
test('compaction keeps conflicted indexes and nested gitlinks in place',async t=>{
 const {root,manager,state}=await fixture(t);
 const conflict=await manager.createWorker('test','conflict',state.snapshotCommit);
 const oid=String(await gitCommand(conflict,['hash-object','-w','--stdin'],{input:'conflict'})).trim();
 await gitCommand(conflict,['update-index','--add','--cacheinfo',`100644,${oid},conflict.txt`]);
 await gitCommand(conflict,['update-index','--index-info'],{input:`100644 ${oid} 1\tconflict.txt\n100644 ${oid} 2\tconflict.txt\n`});
 await assert.rejects(manager.compactWorkspace(conflict),{code:'WORKSPACE_UNMERGED_INDEX'});
 await assert.doesNotReject(lstat(conflict));
 const nested=await manager.createWorker('test','nested',state.snapshotCommit);
 const head=String(await gitCommand(nested,['rev-parse','HEAD'])).trim();
 await gitCommand(nested,['update-index','--add','--cacheinfo',`160000,${head},nested-module`]);
 await assert.rejects(manager.compactWorkspace(nested),{code:'WORKSPACE_NESTED_REPOSITORY'});
 await assert.doesNotReject(lstat(nested));
});
test('unignored dependency folders are omitted from cold storage rather than accidentally re-added',async t=>{
 const {manager,state}=await fixture(t),worker=await manager.createWorker('test','unignored-deps',state.snapshotCommit);
 await mkdir(path.join(worker,'node_modules'));await writeFile(path.join(worker,'node_modules','download.bin'),'rebuildable');
 await mkdir(path.join(worker,'.venv'));await writeFile(path.join(worker,'.venv','python.bin'),'rebuildable');
 await writeFile(path.join(worker,'result.txt'),'keep business result');
 await manager.compactWorkspace(worker);await manager.restoreWorkspace(worker);
 await assert.rejects(lstat(path.join(worker,'node_modules')),{code:'ENOENT'});
 await assert.rejects(lstat(path.join(worker,'.venv')),{code:'ENOENT'});
 assert.equal(await readFile(path.join(worker,'result.txt'),'utf8'),'keep business result');
});
