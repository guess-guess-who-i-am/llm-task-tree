import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,lstat,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';

test('new snapshots omit historical runtime compiler caches while retaining reports, source and original checkout',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'workspace-compiler-cache-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const caches=['.runtime-desktop/native/module-cache/Swift.swiftmodule','tools/.runtime-build/ModuleCache.noindex/UIKit.pcm',
  '.runtime-front-end/pdf-cache/Swift.swiftmodule','.runtime-front-end/pdf-cache/ABC/UIKit.pcm'];
 const products=['.runtime-desktop/smoke/report-print.pdf','.runtime-desktop/native/src/Reader.swift','research/module-cache/source.txt',
  '.runtime-front-end/pdf-cache/report.pdf','.runtime-front-end/pdf-cache/Reader.swift','research/pdf-cache/prebuilt.swiftmodule'];
 for(const file of [...caches,...products]){await mkdir(path.dirname(path.join(root,file)),{recursive:true});await writeFile(path.join(root,file),file+'\n');}
 await gitCommand(root,['init','-q']);await gitCommand(root,['add','.']);
 await gitCommand(root,['-c','user.name=Test','-c','user.email=test@local','commit','-qm','historical project with caches']);
 const head=await gitCommand(root,['rev-parse','HEAD']),index=await gitCommand(root,['write-tree']);
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('compiler-cache',{materialize:false});
 const worker=await manager.createWorker('compiler-cache','worker',state.snapshotCommit);
 for(const file of caches){
  await assert.rejects(lstat(path.join(worker,file)),{code:'ENOENT'},'rebuildable runtime cache must not enter another branch');
  assert.equal(await readFile(path.join(root,file),'utf8'),file+'\n','source files remain at their original path');
 }
 for(const file of products)assert.equal(await readFile(path.join(worker,file),'utf8'),file+'\n');
 assert.equal(await gitCommand(root,['rev-parse','HEAD']),head);assert.equal(await gitCommand(root,['write-tree']),index);
 assert.equal(String(await gitCommand(worker,['status','--porcelain'])).trim(),'');
});
