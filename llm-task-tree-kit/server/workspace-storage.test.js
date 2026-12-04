import test from 'node:test';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,readdir,mkdir,rm,lstat,realpath,rename} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {retainedNodeWorkspaces,resolveContinuationWorkspace} from './retained-node-workspaces.js';
import {createWorkspaceMaintenance} from './workspace-maintenance.js';

async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'compact-storage-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 保存\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const manager=createGitWorkspaceManager({projectRoot:root});
 const state=await manager.prepare('test');
 return {root,manager,state};
}
test('maintenance finds moved project workspaces, repairs both Git links and recovers their actual bytes',async t=>{
 const {root,manager,state}=await fixture(t);
 const worker=await manager.createWorker('test','moved',state.snapshotCommit);
 await writeFile(path.join(worker,'draft.txt'),'unique moved draft');
 const moved=root+'-moved';await rename(root,moved);t.after(()=>rm(moved,{recursive:true,force:true}));
 const actual=path.join(moved,path.relative(root,worker));
 const fresh=createGitWorkspaceManager({projectRoot:moved});
 assert.ok((await fresh.managedWorkspaces()).includes(actual),'sweep must find existing relocated directories');
 assert.equal((await fresh.compactWorkspace(actual)).removed,true);
 await fresh.restoreWorkspace(actual);
 assert.equal(await readFile(path.join(actual,'draft.txt'),'utf8'),'unique moved draft');
 assert.equal((await gitCommand(actual,['rev-parse','--show-toplevel'])).trim(),await realpath(actual));
});
test('cold storage omits rebuildable skill and maintenance caches while retaining authored resources',async t=>{
 const {manager,state}=await fixture(t),worker=await manager.createWorker('test','cache',state.snapshotCommit);
 for(const name of ['.agents/skills/demo/.runtime/clone','.task-tree-maintenance/turns']){
  await mkdir(path.join(worker,name),{recursive:true});await writeFile(path.join(worker,name,'cache.bin'),'rebuild');
 }
 await writeFile(path.join(worker,'.agents/skills/demo/guide.md'),'authored resource');
 assert.equal((await manager.compactWorkspace(worker)).removed,true);await manager.restoreWorkspace(worker);
 await assert.rejects(lstat(path.join(worker,'.agents/skills/demo/.runtime')),{code:'ENOENT'});
 await assert.rejects(lstat(path.join(worker,'.task-tree-maintenance')),{code:'ENOENT'});
 assert.equal(await readFile(path.join(worker,'.agents/skills/demo/guide.md'),'utf8'),'authored resource');
});
test('maintenance skips uninitialized projects rather than failing and reports no missing checkouts',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'storage-empty-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const manager=createGitWorkspaceManager({projectRoot:root});assert.deepEqual(await manager.managedWorkspaces(),[]);
 const {root:populated,manager:owned,state}=await fixture(t);
 await rm(state.integrationPath,{recursive:true,force:true});
 assert.deepEqual(await owned.managedWorkspaces(),[]);
});
test('a completely unstaged checkout can be reclaimed and restores its empty index',async t=>{
 const {manager,state}=await fixture(t),worker=await manager.createWorker('test','empty-index',state.snapshotCommit);
 await gitCommand(worker,['read-tree','--empty']);await writeFile(path.join(worker,'draft.txt'),'untracked draft');
 assert.equal((await manager.compactWorkspace(worker)).removed,true);await manager.restoreWorkspace(worker);
 assert.equal(await gitCommand(worker,['ls-files']),'');
 assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'untracked draft');
});
test('preempting a cold snapshot keeps real files and permits a later complete reclaim',async t=>{
 const {manager,state}=await fixture(t),worker=await manager.createWorker('test','preempted',state.snapshotCommit);
 await writeFile(path.join(worker,'draft.txt'),'unfinished real result');
 const controller=new AbortController();
 manager.setTimingObserver(sample=>{
  if(sample.args[0]==='update-index'&&sample.args.includes('--stdin'))
   controller.abort(Object.assign(new Error('foreground request'),{code:'MAINTENANCE_PREEMPTED'}));
 });
 await assert.rejects(manager.compactWorkspace(worker,{signal:controller.signal}),{code:'MAINTENANCE_PREEMPTED'});
 assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'unfinished real result');
 assert.equal(await manager.storedWorkspace(worker),null);
 manager.setTimingObserver(null);
 assert.equal((await manager.compactWorkspace(worker)).removed,true);
 await manager.restoreWorkspace(worker);
 assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'unfinished real result');
});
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
test('compaction refuses active contexts and foreign paths without deleting them',async t=>{
 const {root,manager,state}=await fixture(t);
 const active=await manager.createWorker('test','active',state.snapshotCommit,{contextKey:'active'});
 assert.equal((await manager.compactWorkspace(active)).removed,false);
 const secret=await manager.createWorker('test','secret',state.snapshotCommit);
 await writeFile(path.join(secret,'.env'),'do not read or copy this');
 const info=await lstat(path.join(secret,'.env'));
 const saved=await manager.compactWorkspace(secret);assert.equal(saved.removed,true);
 await assert.rejects(lstat(secret),{code:'ENOENT'});
 const fresh=createGitWorkspaceManager({projectRoot:root});await fresh.restoreWorkspace(secret);
 assert.equal((await lstat(path.join(secret,'.env'))).ino,info.ino,'opaque input is moved, never copied or committed');
 assert.equal(await readFile(path.join(secret,'.env'),'utf8'),'do not read or copy this');
 assert.equal(await gitCommand(root,['ls-tree',saved.storageCommit,'--','.env']),'');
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
test('compaction keeps conflicted indexes and populated nested gitlinks in place',async t=>{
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
 await mkdir(path.join(nested,'nested-module'));
 await writeFile(path.join(nested,'nested-module','unique.txt'),'unrecorded nested content');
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

test('owner maintenance reclaims every managed location and restores archived results without touching manual worktrees',async t=>{
 const {root,manager,state}=await fixture(t);
 const temporary=createGitWorkspaceManager({projectRoot:root,tempRoot:os.tmpdir()});
 const old=await temporary.prepare('temporary');
 t.after(()=>rm(path.dirname(old.runDir),{recursive:true,force:true}));
 const tempWorker=await temporary.createWorker('temporary','kept',old.snapshotCommit);
 const worker=await manager.createWorker('test','archive',state.snapshotCommit);
 const archive=path.join(root,'备用/IDE分支/归档/test/worker-archive');
 await mkdir(path.dirname(archive),{recursive:true});
 await gitCommand(root,['worktree','move',worker,archive]);
 const previousTemporary=path.join(os.tmpdir(),'llm-task-tree-worktrees','old-'+path.basename(root),'run','worker-old');
 t.after(()=>rm(path.dirname(path.dirname(previousTemporary)),{recursive:true,force:true}));
 await mkdir(path.dirname(previousTemporary),{recursive:true});
 await gitCommand(root,['worktree','add','--detach',previousTemporary,state.snapshotCommit]);
 const manual=path.join(root,'manual-worktree');
 await gitCommand(root,['worktree','add','--detach',manual,state.snapshotCommit]);
 for(const file of [tempWorker,previousTemporary,archive,manual])await writeFile(path.join(file,'result.txt'),'recoverable result');
 const locked=await manager.createWorker('test','active',state.snapshotCommit);
 const protection=await manager.protectWorkspace(locked);t.after(()=>protection.release().catch(()=>{}));
 const owned=await manager.managedWorkspaces();
 assert.ok(owned.includes(tempWorker),`temporary candidates must reach automatic maintenance: ${JSON.stringify({owned,tempWorker})}`);
 assert.ok(owned.includes(archive),'archived candidates must reach automatic maintenance');
 assert.ok(owned.includes(previousTemporary),'registered candidates from an earlier project path remain owned by the same repository');
 assert.ok(!owned.includes(manual),'manual worktrees are not IDE storage');
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>true,manager,limit:20});
 const sweep=await maintenance.sweep();assert.deepEqual(sweep.errors,[]);
 for(const file of [tempWorker,previousTemporary,archive])await assert.rejects(lstat(file),{code:'ENOENT'});
 assert.equal(await readFile(path.join(manual,'result.txt'),'utf8'),'recoverable result');
 assert.ok(await lstat(locked),'active worktree remains materialized');
 const fresh=createGitWorkspaceManager({projectRoot:root});
 for(const file of [tempWorker,previousTemporary,archive]){
  await fresh.restoreWorkspace(file);
  assert.equal(await readFile(path.join(file,'result.txt'),'utf8'),'recoverable result');
 }
});

test('repeated restore and idle maintenance keep one payload and one recovery record per candidate',async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','repeat',state.snapshotCommit);
 await writeFile(path.join(worker,'payload.dat'),'unique payload'.repeat(10000));
 const maintenance=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>true,manager});
 const blobIds=[];
 for(let cycle=0;cycle<3;cycle++){
  const result=await maintenance.sweep();assert.deepEqual(result.errors,[]);
  assert.ok(result.removed>0,JSON.stringify({result,paths:await manager.managedWorkspaces(),worker}));
  await assert.rejects(lstat(worker),{code:'ENOENT'});
  const record=await manager.storedWorkspace(worker);
  blobIds.push(String(await gitCommand(root,['rev-parse',record.storageCommit+':payload.dat'])).trim());
  assert.equal((await maintenance.sweep()).removed,0,'a cold workspace is not copied again');
  await manager.restoreWorkspace(worker);
  assert.equal(await readFile(path.join(worker,'payload.dat'),'utf8'),'unique payload'.repeat(10000));
 }
 assert.equal(new Set(blobIds).size,1);
 const refs=String(await gitCommand(root,['for-each-ref','--format=%(refname)','refs/task-tree/storage/'])).trim().split('\n');
 assert.equal(refs.length,2,'only integration and candidate recovery references are retained');
 const records=await readdir(path.join(root,'备用/IDE分支/恢复索引'));
 assert.equal(records.filter(file=>file.endsWith('.json')).length,2,'recovery records are replaced, not accumulated');
});

for(const location of ['reserve','temporary'])test(`candidate managers enumerate only their own scope (${location})`,async t=>{
 const {root,manager,state}=await fixture(t);
 const parent=location==='temporary'?createGitWorkspaceManager({projectRoot:root,tempRoot:os.tmpdir()}):manager;
 const candidate=await parent.createWorker('test','parent',state.snapshotCommit);
 if(location==='temporary')t.after(()=>rm(path.dirname(path.dirname(candidate)),{recursive:true,force:true}));
 const sibling=await manager.createWorker('test','sibling',state.snapshotCommit);
 const scoped=createGitWorkspaceManager({projectRoot:candidate});
 const childState=await scoped.prepare('child');
 const child=await scoped.createWorker('child','nested',childState.snapshotCommit);
 assert.ok(child.startsWith(path.join(await realpath(root),'备用/IDE分支/工作区')+path.sep)||child.startsWith(path.join(root,'备用/IDE分支/工作区')+path.sep),'children live in owner storage rather than nesting inside a temporary candidate');
 const scopedPaths=await scoped.managedWorkspaces();
 assert.ok(scopedPaths.includes(child));assert.ok(!scopedPaths.includes(candidate));assert.ok(!scopedPaths.includes(sibling));
 const ownerPaths=await manager.managedWorkspaces();assert.ok(ownerPaths.includes(child));
 const maintenance=createWorkspaceMaintenance({projectRoot:candidate,isIdle:()=>true,manager:scoped});
 assert.equal((await maintenance.sweep()).skipped,'non-owner');
 await assert.doesNotReject(lstat(sibling));await assert.doesNotReject(lstat(candidate));
});

test('existing cold files recover exact metadata despite an equivalent newer checkpoint receipt',async t=>{
 const {root,manager,state}=await fixture(t);
 const worker=await manager.createWorker('test','checkpoint-race',state.snapshotCommit,{contextKey:'cold'});
 await writeFile(path.join(worker,'staged.txt'),'staged content');await gitCommand(worker,['add','staged.txt']);
 await writeFile(path.join(worker,'staged.txt'),'unstaged content');
 await writeFile(path.join(worker,'draft.txt'),'saved product');
 const original=await manager.removeWorker(worker,{preserveContext:true});
 original.commit=String(await gitCommand(root,['-c','user.name=Fixture','-c','user.email=fixture@local','commit-tree',original.commit+'^{tree}','-p',state.snapshotCommit,'-m','Earlier equivalent receipt'])).trim();
 const stored=await manager.compactWorkspace(worker);
 assert.notEqual(stored.productCommit,original.commit);
 assert.equal((await gitCommand(root,['rev-parse',stored.productCommit+'^{tree}'])).trim(),
   (await gitCommand(root,['rev-parse',original.commit+'^{tree}'])).trim());
 // An interrupted/external restore left the payload but lost the Git entry.
 await manager.restoreWorkspace(worker);
 const before=await gitCommand(worker,['status','--porcelain']);
 const target=String(await gitCommand(worker,['rev-parse','--absolute-git-dir'])).trim();
 await rm(path.join(worker,'.git'));await rm(target,{recursive:true});
 await writeFile(path.join(worker,'draft.txt'),'newer dirty payload');
 const fresh=createGitWorkspaceManager({projectRoot:root});
 await fresh.resumePersistentWorker('cold',{checkpointCommit:original.commit});
 assert.equal(await fresh.head(worker),stored.originalHead);
 assert.equal(await gitCommand(worker,['show',':staged.txt']),'staged content');
 assert.equal(await readFile(path.join(worker,'staged.txt'),'utf8'),'unstaged content');
 assert.equal(await gitCommand(worker,['status','--porcelain']),before);
 assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'newer dirty payload');
 assert.equal(await gitCommand(worker,['show',':task-tree.md']),await readFile(path.join(worker,'task-tree.md'),'utf8'));
 await fresh.removeWorker(worker,{preserveContext:true});
});

for(const shape of ['empty','missing'])test(`cold storage reclaims an unpopulated gitlink (${shape}) and retains its exact index`,async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','empty-link',state.snapshotCommit);
 const head=String(await gitCommand(worker,['rev-parse','HEAD'])).trim();
 await gitCommand(worker,['update-index','--add','--cacheinfo',`160000,${head},nested-module`]);
 if(shape==='empty')await mkdir(path.join(worker,'nested-module'));
 await writeFile(path.join(worker,'result.txt'),'unique completed result');
 const index=await gitCommand(worker,['ls-files','-s']);
 const receipt=await manager.compactWorkspace(worker);assert.equal(receipt.removed,true);
 await assert.rejects(lstat(worker),{code:'ENOENT'});
 await gitCommand(root,['gc','--prune=now']);
 await createGitWorkspaceManager({projectRoot:root}).restoreWorkspace(worker);
 assert.equal(await readFile(path.join(worker,'result.txt'),'utf8'),'unique completed result');
 assert.equal(await gitCommand(worker,['ls-files','-s']),index);
 if(shape==='empty')assert.deepEqual(await readdir(path.join(worker,'nested-module')),[]);
 else await assert.rejects(lstat(path.join(worker,'nested-module')),{code:'ENOENT'});
});

test('cold private inputs roll back when removal fails and are moved again on repeated reuse',async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','private-retry',state.snapshotCommit);
 const file=path.join(worker,'.env');await writeFile(file,'fixture only');const original=await lstat(file);
 manager.setTimingObserver(sample=>{
  if(sample.args[0]==='worktree'&&sample.args[1]==='remove')throw Error('observer ignored');
 });
 // Inject the failure at the actual destructive boundary, after opaque moves.
 const {createWorkspaceStorage}=await import('./workspace-storage.js');
 const storage=createWorkspaceStorage({projectRoot:root,managedRoots:[path.join(root,'备用/IDE分支/工作区')],git:async(cwd,args,options)=>{
  if(args[0]==='worktree'&&args[1]==='remove')throw Object.assign(Error('keep checkout'),{code:'INJECTED_REMOVE_FAILURE'});
  return gitCommand(cwd,args,options);
 }});
 await assert.rejects(storage.compact(worker,{productCommit:await manager.head(worker)}),{code:'INJECTED_REMOVE_FAILURE'});
 assert.equal((await lstat(file)).ino,original.ino);
 manager.setTimingObserver(null);
 for(let i=0;i<2;i++){
  await manager.compactWorkspace(worker);await createGitWorkspaceManager({projectRoot:root}).restoreWorkspace(worker);
  assert.equal((await lstat(file)).ino,original.ino);
 }
});

test('a missing opaque input cannot be silently reported as restored',async t=>{
 const {manager,state}=await fixture(t),worker=await manager.createWorker('test','private-missing',state.snapshotCommit);
 await writeFile(path.join(worker,'.env'),'fixture only');
 const receipt=await manager.compactWorkspace(worker);
 const {createHash}=await import('node:crypto');
 const key=createHash('sha256').update(path.resolve(worker)).digest('hex');
 await rm(path.join(path.dirname(receipt.recordPath),'private',key,'.env'));
 await assert.rejects(manager.restoreWorkspace(worker),{code:'WORKSPACE_PRIVATE_INPUT_MISSING'});
 await assert.rejects(manager.restoreWorkspace(worker),{code:'WORKSPACE_PRIVATE_INPUT_MISSING'},'partial restoration must not hide missing input on retry');
});

test('compaction holds a cross-process Git lease while saving the candidate',async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','saving',state.snapshotCommit);
 await writeFile(path.join(worker,'result.txt'),'unique result');
 const original=manager.commit;
 manager.commit=async function(...args){
  const {spawnSync}=await import('node:child_process');
  const probe=spawnSync('git',['worktree','remove','--force',worker],{cwd:root,encoding:'utf8'});
  assert.notEqual(probe.status,0,'another process must not remove a snapshot being saved');
  assert.match(probe.stderr,/locked/);
  return original.apply(this,args);
 };
 const receipt=await manager.compactWorkspace(worker);assert.equal(receipt.removed,true);
 await manager.restoreWorkspace(worker);
 assert.equal(await readFile(path.join(worker,'result.txt'),'utf8'),'unique result');
});

test('cold storage snapshots the index without writing to the original index lock',async t=>{
 const {manager,state}=await fixture(t),worker=await manager.createWorker('test','read-index',state.snapshotCommit);
 await writeFile(path.join(worker,'staged.txt'),'staged');await gitCommand(worker,['add','staged.txt']);
 await writeFile(path.join(worker,'staged.txt'),'dirty result');
 const index=await gitCommand(worker,['ls-files','-s']);
 const indexPath=String(await gitCommand(worker,['rev-parse','--git-path','index'])).trim();
 await writeFile(path.resolve(worker,indexPath)+'.lock','');
 const saved=await manager.compactWorkspace(worker);assert.equal(saved.removed,true);
 await manager.restoreWorkspace(worker);
 assert.equal(await gitCommand(worker,['ls-files','-s']),index);
 assert.equal(await readFile(path.join(worker,'staged.txt'),'utf8'),'dirty result');
});

test('only a previous-boot host checkout lock is reclaimed; same-boot and manual locks remain',async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','orphan-checkout',state.snapshotCommit);
 await writeFile(path.join(worker,'result.txt'),'saved result');
 await gitCommand(root,['worktree','lock','--reason','task-tree-checkout',worker]);
 assert.equal((await manager.compactWorkspace(worker)).reason,'locked-workspace');
 t.mock.method(os,'uptime',()=>0); // Simulate a reboot after this host-owned lock was written.
 assert.equal((await manager.compactWorkspace(worker)).removed,true);
 await manager.restoreWorkspace(worker);
 assert.equal(await readFile(path.join(worker,'result.txt'),'utf8'),'saved result');
 await gitCommand(root,['worktree','lock','--reason','manual review',worker]);
 assert.equal((await manager.compactWorkspace(worker)).reason,'locked-workspace');
});

test('a live runtime in another process prevents reclaim; a crashed runtime releases ownership',{timeout:20000},async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','cross-process',state.snapshotCommit);
 await writeFile(path.join(worker,'unique.txt'),'preserve cross-process');
 const moduleUrl=new URL('./parallel-worktree.js',import.meta.url).href;
 const code=`import {createGitWorkspaceManager} from ${JSON.stringify(moduleUrl)};const m=createGitWorkspaceManager({projectRoot:${JSON.stringify(root)}});await m.acquireWorkspaceAccess(${JSON.stringify(worker)});console.log('ready');setInterval(()=>{},1000);`;
 const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['ignore','pipe','pipe']});
 t.after(()=>child.kill('SIGKILL'));
 await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('error',reject);child.once('exit',code=>reject(new Error('lease child exited '+code)));});
 assert.equal((await manager.compactWorkspace(worker)).reason,'active-runtime');
 const closed=once(child,'close');child.kill('SIGKILL');await closed;
 assert.equal((await manager.compactWorkspace(worker)).removed,true);
 await manager.restoreWorkspace(worker);assert.equal(await readFile(path.join(worker,'unique.txt'),'utf8'),'preserve cross-process');
});
test('runtime opening during a snapshot cannot deadlock or read a removed checkout',{timeout:20000},async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','opening-race',state.snapshotCommit);
 await writeFile(path.join(worker,'unique.txt'),'exact candidate');
 const other=createGitWorkspaceManager({projectRoot:root});let opening;
 manager.setTimingObserver(sample=>{
  if(!opening&&sample.args[0]==='write-tree')opening=other.acquireWorkspaceAccess(worker);
 });
 const result=await manager.compactWorkspace(worker);assert.ok(opening);
 const lease=await opening;t.after(()=>lease.release());
 assert.equal(await readFile(path.join(worker,'unique.txt'),'utf8'),'exact candidate');
 assert.equal((await other.compactWorkspace(worker)).reason,'active-runtime');
 await lease.release();manager.setTimingObserver(null);assert.equal((await manager.compactWorkspace(worker)).removed,true);
});

for(const changed of [false,true])test(`private input restoration reuses an occupied candidate and retains saved input (${changed})`,async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','private-occupied',state.snapshotCommit);
 const relative='fixtures/auth.json';await mkdir(path.join(worker,'fixtures'));await writeFile(path.join(worker,relative),'saved fixture');
 const receipt=await manager.compactWorkspace(worker);
 // Materialize the saved Git filesystem before private restoration, as when a
 // restore was interrupted and another input producer populated this path.
 await gitCommand(root,['worktree','add','--force','--detach',worker,receipt.storageCommit]);
 await mkdir(path.dirname(path.join(worker,relative)),{recursive:true});await writeFile(path.join(worker,relative),changed?'current fixture':'saved fixture');
 const fresh=createGitWorkspaceManager({projectRoot:root});
 await fresh.restoreWorkspace(worker);
 assert.equal(await readFile(path.join(worker,relative),'utf8'),changed?'current fixture':'saved fixture');
 await fresh.restoreWorkspace(worker); // Replaying recovery is a no-op.
 const {createHash}=await import('node:crypto');const key=createHash('sha256').update(path.resolve(worker)).digest('hex');
 const retained=path.join(path.dirname(receipt.recordPath),'private-retained',key);
 const generations=await readdir(retained);assert.equal(generations.length,1);
 assert.equal(await readFile(path.join(retained,generations[0],relative),'utf8'),'saved fixture');
 await fresh.compactWorkspace(worker);await fresh.restoreWorkspace(worker);
 assert.equal(await readFile(path.join(worker,relative),'utf8'),changed?'current fixture':'saved fixture');
 assert.equal((await readdir(retained)).length,1,'no new copies on normal reuse');
});

test('private recovery rejects redirected checkout parents before moving saved input',async t=>{
 const {root,manager,state}=await fixture(t),worker=await manager.createWorker('test','private-redirect',state.snapshotCommit);
 await mkdir(path.join(worker,'nested'));await writeFile(path.join(worker,'nested/auth.json'),'saved fixture');
 const receipt=await manager.compactWorkspace(worker);
 await gitCommand(root,['worktree','add','--force','--detach',worker,receipt.storageCommit]);
 const outside=path.join(root,'outside');await mkdir(outside);await writeFile(path.join(outside,'auth.json'),'outside fixture');
 const {symlink}=await import('node:fs/promises');await symlink(outside,path.join(worker,'nested'));
 await assert.rejects(manager.restoreWorkspace(worker),{code:'WORKSPACE_STORAGE_PATH_INVALID'});
 assert.equal(await readFile(path.join(outside,'auth.json'),'utf8'),'outside fixture');
 await rm(path.join(worker,'nested'));await manager.restoreWorkspace(worker);
 assert.equal(await readFile(path.join(worker,'nested/auth.json'),'utf8'),'saved fixture');
});

test('a failed agent resumes through the real coordinator with occupied private input and keeps completed siblings',async t=>{
 const {root,manager}=await fixture(t);
 const {createParallelCodexCoordinator}=await import('./codex-coordinator.js');
 const calls=new Map();let parentPath;
 const make=()=>createParallelCodexCoordinator({projectRoot:root,workspace:manager,startTurn:async options=>{
  const task=options.prompt.match(/^Task id: (.+)$/m)?.[1];const count=(calls.get(task)||0)+1;calls.set(task,count);
  if(task==='parent'&&count===1){parentPath=options.cwd;await mkdir(path.join(options.cwd,'fixtures'));await writeFile(path.join(options.cwd,'fixtures/auth.json'),'old fixture');return {status:'failed',error:{message:'fixture interrupted'}};}
  if(task==='parent')assert.equal(await readFile(path.join(options.cwd,'fixtures/auth.json'),'utf8'),'current fixture');
  await writeFile(path.join(options.cwd,task+'.txt'),'completed '+task);
  return {status:'completed',output:JSON.stringify({event:'completed',evidence:'saved '+task})};
 }});
 let coordinator=make();const started=await coordinator.start([
 {taskId:'parent',nodeId:'ROOT',instruction:'write parent.txt',writeSet:['parent.txt'],dependsOn:[]},
 {taskId:'child',nodeId:'ROOT',instruction:'write child.txt',writeSet:['child.txt'],dependsOn:['parent']},
 {taskId:'sibling',nodeId:'ROOT',instruction:'write sibling.txt',writeSet:['sibling.txt'],dependsOn:[]}
 ]);
 const failed=await coordinator.wait(started.id);await coordinator.drain();assert.equal(failed.status,'failed');
 const receipt=await manager.compactWorkspace(parentPath);
 await gitCommand(root,['worktree','add','--force','--detach',parentPath,receipt.storageCommit]);
 await mkdir(path.join(parentPath,'fixtures'),{recursive:true});await writeFile(path.join(parentPath,'fixtures/auth.json'),'current fixture');
 coordinator=make();await coordinator.resume(started.id);const finished=await coordinator.wait(started.id);await coordinator.drain();
 assert.equal(finished.status,'accepted',finished.error);assert.deepEqual(Object.fromEntries(calls),{parent:2,sibling:1,child:1});
 for(const task of ['parent','child','sibling'])assert.equal(await readFile(path.join(root,task+'.txt'),'utf8'),'completed '+task);
});
