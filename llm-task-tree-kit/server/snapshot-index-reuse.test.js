import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,utimes} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';

test('repeated live snapshots retain Git stat cache without rehashing unchanged local products',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'snapshot-stat-cache-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await gitCommand(root,['init','-q']);
 await writeFile(path.join(root,'tracked.txt'),'HEAD original\n');
 await gitCommand(root,['add','tracked.txt']);
 await gitCommand(root,['-c','user.name=Test','-c','user.email=t@local','commit','-qm','baseline']);
 // Count actual clean-filter invocations, not an implementation call count.
 await writeFile(path.join(root,'.git','count-clean.sh'),'echo clean >> "$PWD/.git/clean-count"\ncat\n');
 await gitCommand(root,['config','filter.count.clean','sh .git/count-clean.sh']);
 await writeFile(path.join(root,'.gitattributes'),'local.txt filter=count\n');
 await writeFile(path.join(root,'local.txt'),'local product\n');
 await writeFile(path.join(root,'tracked.txt'),'working change\n');
 const old=new Date(Date.now()-10000);
 for(const file of ['local.txt','tracked.txt','.gitattributes'])await utimes(path.join(root,file),old,old);
 const indexBefore=await readFile(path.join(root,'.git','index'));
 const count=async()=> (await readFile(path.join(root,'.git','clean-count'),'utf8')).trim().split('\n').length;
 const workspace=createGitWorkspaceManager({projectRoot:root});
 const first=await workspace.prepare('one',{materialize:false});
 const firstCount=await count();assert.ok(firstCount>0);
 const second=await workspace.prepare('two',{materialize:false});
 assert.equal(await count(),firstCount,'unchanged file must reuse native Git cached stat information');
 assert.equal(await gitCommand(root,['rev-parse',`${second.snapshotCommit}^{tree}`]),await gitCommand(root,['rev-parse',`${first.snapshotCommit}^{tree}`]));
 await createGitWorkspaceManager({projectRoot:root}).prepare('recursive-manager',{materialize:false});
 assert.equal(await count(),firstCount,'recursive coordinators must share the project stat cache');
 // Changed bytes, deletion and a tracked path restored to HEAD must all be
 // staged from live state, even when absent from diff HEAD's current list.
 await writeFile(path.join(root,'local.txt'),'new local product\n');
 await writeFile(path.join(root,'tracked.txt'),'HEAD original\n');
 const third=await workspace.prepare('three',{materialize:false});
 assert.ok(await count()>firstCount);
 assert.equal(await gitCommand(root,['show',`${third.snapshotCommit}:local.txt`]),'new local product\n');
 assert.equal(await gitCommand(root,['show',`${third.snapshotCommit}:tracked.txt`]),'HEAD original\n');
 await rm(path.join(root,'local.txt'));
 const fourth=await workspace.prepare('four',{materialize:false});
 await assert.rejects(gitCommand(root,['show',`${fourth.snapshotCommit}:local.txt`]));
 assert.deepEqual(await readFile(path.join(root,'.git','index')),indexBefore,'private snapshot must not touch user staging');
});

test('snapshot cache handles overlapping preparations, removed cache storage and a new HEAD',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'snapshot-cache-lifecycle-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await gitCommand(root,['init','-q']);
 await writeFile(path.join(root,'tracked.txt'),'base\n');
 await gitCommand(root,['add','tracked.txt']);
 const commit=()=>gitCommand(root,['-c','user.name=Test','-c','user.email=t@local','commit','-qam','baseline']);
 await commit();
 const workspace=createGitWorkspaceManager({projectRoot:root});
 await writeFile(path.join(root,'product.txt'),'product\n');
 const seed=await workspace.prepare('seed',{materialize:false});
 const snapshots=await Promise.all(['overlap-a','overlap-b'].map(id=>workspace.prepare(id,{materialize:false})));
 const tree=async snap=>(await gitCommand(root,['rev-parse',`${snap.snapshotCommit}^{tree}`])).trim();
 assert.deepEqual(await Promise.all(snapshots.map(tree)),[await tree(seed),await tree(seed)]);
 // Normal run cleanup can remove the cached private index. The next snapshot
 // must still capture the real files, not depend on that disposable cache.
 await Promise.all(snapshots.map(snap=>rm(snap.runDir,{recursive:true,force:true})));
 const restored=await workspace.prepare('after-cleanup',{materialize:false});
 assert.equal(await tree(restored),await tree(seed));
 await writeFile(path.join(root,'tracked.txt'),'new committed base\n');
 await commit();
 await rm(path.join(root,'product.txt'));
 const changed=await workspace.prepare('new-head',{materialize:false});
 assert.equal(await gitCommand(root,['show',`${changed.snapshotCommit}:tracked.txt`]),'new committed base\n');
 await assert.rejects(gitCommand(root,['show',`${changed.snapshotCommit}:product.txt`]));
 assert.equal(changed.snapshotCommit,changed.baseCommit);
});
