import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,lstat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager} from './parallel-worktree.js';

const project=async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'snapshot-reuse-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'assets'));
 for(let index=0;index<40;index++)await writeFile(path.join(root,'assets',`${index}.txt`),`file ${index}`);
 return root;
};

test('an unchanged project snapshots to the same commit, so its checkout template is reused',async t=>{
 const root=await project(t);
 const manager=createGitWorkspaceManager({projectRoot:root});
 const first=await manager.prepare('run-one',{materialize:false});
 const second=await manager.prepare('run-two',{materialize:false});
 assert.equal(second.snapshotCommit,first.snapshotCommit,
   'identical content must not produce a new commit; a new commit forces a new 15 GB template build');
 await manager.close?.();
});

test('a real content change still produces a new snapshot commit',async t=>{
 const root=await project(t);
 const manager=createGitWorkspaceManager({projectRoot:root});
 const first=await manager.prepare('run-a',{materialize:false});
 await writeFile(path.join(root,'assets','new.txt'),'new product');
 const second=await manager.prepare('run-b',{materialize:false});
 assert.notEqual(second.snapshotCommit,first.snapshotCommit);
 assert.equal(second.snapshotPaths,first.snapshotPaths+1);
 await manager.close?.();
});

test('the private snapshot index survives the process that built it',async t=>{
 const root=await project(t);
 const first=createGitWorkspaceManager({projectRoot:root});
 const state=await first.prepare('run-cache-a',{materialize:false});
 const baseCommit=state.baseCommit;
 await first.close?.();
 // A second manager stands for a fresh process: it may not rely on in-memory
 // state, so the durable index has to exist on disk for it to be reused.
 const index=path.join(root,'备用','IDE分支','工作区','.task-tree-snapshot-index',`${baseCommit}.index`);
 const info=await lstat(index).catch(()=>null);
 assert.ok(info?.isFile(),`expected a durable private index at ${index}`);
 const second=createGitWorkspaceManager({projectRoot:root});
 const reused=await second.prepare('run-cache-b',{materialize:false});
 assert.equal(reused.snapshotCommit,state.snapshotCommit);
 await second.close?.();
});
