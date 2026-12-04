import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,stat,rm,utimes} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {copyGitIndex} from './git-index-copy.js';
import {gitCommand} from './parallel-worktree.js';

test('copying a Git index never advances its racy-file detection timestamp',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'git-index-time-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'),destination=path.join(root,'destination');
 await writeFile(source,'index bytes');await utimes(source,1577836800.875,1577836800.875);
 await copyGitIndex(source,destination);
 assert.ok((await stat(destination)).mtimeMs<=(await stat(source)).mtimeMs);
});

test('a same-size edit with identical stat time remains visible after copying the private index',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'git-index-racy-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await gitCommand(root,['init','-q']);await gitCommand(root,['config','core.trustctime','false']);
 const source=path.join(root,'.git','source.index'),destination=path.join(root,'.git','destination.index');
 const file=path.join(root,'product.txt'),old=1577836800;
 await writeFile(file,'old product');await utimes(file,old,old);
 await gitCommand(root,['read-tree','--empty'],{env:{GIT_INDEX_FILE:source}});
 await gitCommand(root,['update-index','--add','product.txt'],{env:{GIT_INDEX_FILE:source}});
 await utimes(source,old,old);
 await writeFile(file,'new product');await utimes(file,old,old);
 await copyGitIndex(source,destination);
 const env={GIT_INDEX_FILE:destination};
 await gitCommand(root,['update-index','--add','product.txt'],{env});
 assert.equal(await gitCommand(root,['show',':product.txt'],{env}),'new product');
});
