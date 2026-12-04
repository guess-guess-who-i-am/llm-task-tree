import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';

async function fixture(t,{pin=true}={}){
 const root=await mkdtemp(path.join(os.tmpdir(),'unborn-recovery-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'implementation.txt'),'baseline');
 await writeFile(path.join(root,'removed.txt'),'remove this');
 const workspace=createGitWorkspaceManager({projectRoot:root});
 const state=await workspace.prepare('unborn');
 const worker=await workspace.createWorker('unborn','worker',state.snapshotCommit,{contextKey:'original'});
 await writeFile(path.join(worker,'implementation.txt'),'retained implementation');
 const checkpoint=await workspace.removeWorker(worker,{preserveContext:true});
 if(!pin){
  const {createHash}=await import('node:crypto');
  const hash=createHash('sha256').update(path.resolve(worker)).digest('hex');
  await gitCommand(root,['update-ref','-d',`refs/task-tree/workspaces/${hash}`]);
 }
 const discardedAdmin=String(await gitCommand(worker,['rev-parse','--absolute-git-dir'])).trim();
 await rm(path.join(worker,'.git'));
 await rm(discardedAdmin,{recursive:true});
 await gitCommand(worker,['init','-q']);
 return {root,worker,state,checkpoint};
}

test('resume repairs an unborn candidate from its path checkpoint without checking out over edits or deletions',async t=>{
 const {root,worker,state,checkpoint}=await fixture(t);
 await writeFile(path.join(worker,'implementation.txt'),'newer dirty implementation');
 await rm(path.join(worker,'removed.txt'));
 await writeFile(path.join(worker,'draft.txt'),'uncommitted draft');
 await writeFile(path.join(root,'unrelated.txt'),'new main work must stay outside');
 const workspace=createGitWorkspaceManager({projectRoot:root});
 assert.equal(await workspace.resumePersistentWorker('original'),worker);
 await workspace.resumeWorker(worker,{contextKey:'original'});
 assert.equal((await gitCommand(worker,['rev-parse','HEAD'])).trim(),checkpoint.commit);
 assert.equal(await readFile(path.join(worker,'implementation.txt'),'utf8'),'newer dirty implementation');
 assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'uncommitted draft');
 await assert.rejects(readFile(path.join(worker,'removed.txt')),{code:'ENOENT'});
 await assert.rejects(readFile(path.join(worker,'unrelated.txt')),{code:'ENOENT'});
 await workspace.materializeReviewInputs(worker,[]);
 const result=await workspace.commit(worker,'deliver resumed work',state.snapshotCommit);
 const consumer=await workspace.createWorker('unborn','consumer',result);
 assert.equal(await readFile(path.join(consumer,'implementation.txt'),'utf8'),'newer dirty implementation');
 assert.equal(await readFile(path.join(consumer,'draft.txt'),'utf8'),'uncommitted draft');
 await assert.rejects(readFile(path.join(consumer,'removed.txt')),{code:'ENOENT'});
 await workspace.removeWorker(worker,{preserveContext:true});
});

test('an unborn candidate without a path-owned checkpoint is retained rather than substituted with project HEAD',async t=>{
 const {root,worker}=await fixture(t,{pin:false});
 const workspace=createGitWorkspaceManager({projectRoot:root});
 await assert.rejects(workspace.resumeWorker(worker,{contextKey:'original'}),{code:'WORKSPACE_CHECKPOINT_UNAVAILABLE'});
 assert.equal(await readFile(path.join(worker,'implementation.txt'),'utf8'),'retained implementation');
 await assert.rejects(gitCommand(worker,['rev-parse','--verify','HEAD']));
});

test('unborn recovery preserves an existing staged index and refuses to reinterpret its ownership',async t=>{
 const {root,worker}=await fixture(t);
 await gitCommand(worker,['add','implementation.txt']);
 const before=await gitCommand(worker,['ls-files','--stage','-z']);
 const workspace=createGitWorkspaceManager({projectRoot:root});
 await assert.rejects(workspace.resumeWorker(worker,{contextKey:'original'}),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
 assert.equal(await gitCommand(worker,['ls-files','--stage','-z']),before);
 await assert.rejects(gitCommand(worker,['rev-parse','--verify','HEAD']));
});

for(const phase of ['fetch','read-tree','update-ref'])test(`recovery resumes after a real process exit following ${phase}`,async t=>{
 const {root,worker,checkpoint}=await fixture(t);
 await rm(path.join(worker,'removed.txt'));
 const source=`import {createGitWorkspaceManager} from ${JSON.stringify(new URL('./parallel-worktree.js',import.meta.url).href)};
 const workspace=createGitWorkspaceManager({projectRoot:${JSON.stringify(root)}});
 workspace.setTimingObserver(event=>{if(!event.failed&&event.command===${JSON.stringify(phase)})process.exit(73);});
 await workspace.resumePersistentWorker('original');`;
 await assert.rejects(promisify(execFile)(process.execPath,['--input-type=module','-e',source]),error=>error.code===73);
 const journal=path.join(worker,'.git/task-tree-head-recovery.json');
 assert.equal(JSON.parse(await readFile(journal,'utf8')).commit,checkpoint.commit);
 const workspace=createGitWorkspaceManager({projectRoot:root});
 await workspace.resumePersistentWorker('original');
 assert.equal((await gitCommand(worker,['rev-parse','HEAD'])).trim(),checkpoint.commit);
 assert.equal(await readFile(path.join(worker,'implementation.txt'),'utf8'),'retained implementation');
 await assert.rejects(readFile(path.join(worker,'removed.txt')),{code:'ENOENT'});
 await assert.rejects(readFile(journal),{code:'ENOENT'});
 await workspace.removeWorker(worker,{preserveContext:true});
});

test('a resumed recovery never replaces user staging added after interruption',async t=>{
 const {root,worker}=await fixture(t);
 const source=`import {createGitWorkspaceManager} from ${JSON.stringify(new URL('./parallel-worktree.js',import.meta.url).href)};
 const workspace=createGitWorkspaceManager({projectRoot:${JSON.stringify(root)}});
 workspace.setTimingObserver(event=>{if(!event.failed&&event.command==='read-tree')process.exit(73);});
 await workspace.resumePersistentWorker('original');`;
 await assert.rejects(promisify(execFile)(process.execPath,['--input-type=module','-e',source]),error=>error.code===73);
 await writeFile(path.join(worker,'implementation.txt'),'user staged edit');
 await gitCommand(worker,['add','implementation.txt']);
 const before=await gitCommand(worker,['ls-files','--stage','-z']);
 const workspace=createGitWorkspaceManager({projectRoot:root});
 await assert.rejects(workspace.resumePersistentWorker('original'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
 assert.equal(await gitCommand(worker,['ls-files','--stage','-z']),before);
 assert.equal(await readFile(path.join(worker,'implementation.txt'),'utf8'),'user staged edit');
});

test('a damaged branch ref is retained and never interpreted as an unborn repository',async t=>{
 const {root,worker}=await fixture(t);
 await mkdir(path.join(worker,'.git/refs/heads'),{recursive:true});
 await writeFile(path.join(worker,'.git/refs/heads/master'),'not-an-object\n');
 await assert.rejects(createGitWorkspaceManager({projectRoot:root}).resumeWorker(worker,{contextKey:'original'}));
 assert.equal(await readFile(path.join(worker,'.git/refs/heads/master'),'utf8'),'not-an-object\n');
 assert.equal(await readFile(path.join(worker,'implementation.txt'),'utf8'),'retained implementation');
});

test('direct workspace recovery uses the same path-owned repair and preserves dirty files',async t=>{
 const {root,worker,checkpoint}=await fixture(t);
 const receipt=await createGitWorkspaceManager({projectRoot:root}).restoreWorkspace(worker);
 assert.equal(receipt.commit,checkpoint.commit);
 assert.equal(await readFile(path.join(worker,'implementation.txt'),'utf8'),'retained implementation');
});

test('a damaged non-HEAD ref cannot be hidden by Git for-each-ref warnings',async t=>{
 const {root,worker}=await fixture(t);
 await writeFile(path.join(worker,'.git/refs/heads/broken-other'),'not-an-object\n');
 await assert.rejects(createGitWorkspaceManager({projectRoot:root}).resumeWorker(worker,{contextKey:'original'}));
 await assert.rejects(gitCommand(worker,['rev-parse','--verify','HEAD']));
 assert.equal(await readFile(path.join(worker,'.git/refs/heads/broken-other'),'utf8'),'not-an-object\n');
});

test('user staging of all deletions after interrupted index recovery is preserved',async t=>{
 const {root,worker}=await fixture(t);
 const source=`import {createGitWorkspaceManager} from ${JSON.stringify(new URL('./parallel-worktree.js',import.meta.url).href)};
 const workspace=createGitWorkspaceManager({projectRoot:${JSON.stringify(root)}});
 workspace.setTimingObserver(event=>{if(!event.failed&&event.command==='read-tree')process.exit(73);});
 await workspace.resumePersistentWorker('original');`;
 await assert.rejects(promisify(execFile)(process.execPath,['--input-type=module','-e',source]),error=>error.code===73);
 await gitCommand(worker,['rm','--cached','-r','.']);
 const index=await readFile(path.join(worker,'.git/index'));
 await assert.rejects(createGitWorkspaceManager({projectRoot:root}).resumePersistentWorker('original'),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
 assert.deepEqual(await readFile(path.join(worker,'.git/index')),index);
 assert.equal(await gitCommand(worker,['ls-files','-z']),'');
});


test('a missing Git entry restores only metadata from the exact path checkpoint and delivers retained work',async t=>{
 const {root,worker,state,checkpoint}=await fixture(t);
 await rm(path.join(worker,'.git'),{recursive:true});
 await writeFile(path.join(worker,'implementation.txt'),'new dirty work after metadata loss');
 await rm(path.join(worker,'removed.txt'));
 await writeFile(path.join(worker,'draft.txt'),'keep draft');
 const workspace=createGitWorkspaceManager({projectRoot:root});
 assert.equal(await workspace.resumePersistentWorker('original'),worker);
 assert.equal((await gitCommand(worker,['rev-parse','HEAD'])).trim(),checkpoint.commit);
 assert.equal(await readFile(path.join(worker,'implementation.txt'),'utf8'),'new dirty work after metadata loss');
 await assert.rejects(readFile(path.join(worker,'removed.txt')),{code:'ENOENT'});
 const product=await workspace.commit(worker,'deliver retained metadata-less candidate',state.snapshotCommit);
 const consumer=await workspace.createWorker('unborn','consumer',product);
 assert.equal(await readFile(path.join(consumer,'draft.txt'),'utf8'),'keep draft');
 assert.equal(await readFile(path.join(consumer,'implementation.txt'),'utf8'),'new dirty work after metadata loss');
 await assert.rejects(readFile(path.join(consumer,'removed.txt')),{code:'ENOENT'});
 await workspace.removeWorker(worker,{preserveContext:true});
});

test('missing metadata without a path checkpoint remains untouched',async t=>{
 const {root,worker}=await fixture(t,{pin:false});
 await rm(path.join(worker,'.git'),{recursive:true});
 const workspace=createGitWorkspaceManager({projectRoot:root});
 await assert.rejects(workspace.resumePersistentWorker('original'),{code:'WORKSPACE_CHECKPOINT_UNAVAILABLE'});
 await assert.rejects(readFile(path.join(worker,'.git')),{code:'ENOENT'});
 assert.equal(await readFile(path.join(worker,'implementation.txt'),'utf8'),'retained implementation');
});

for(const phase of ['read-tree','repair'])test(`missing entry recovery survives process exit after ${phase}`,async t=>{
 const {root,worker,checkpoint}=await fixture(t);
 await rm(path.join(worker,'.git'),{recursive:true});
 await rm(path.join(worker,'removed.txt'));
 const source=`import {createGitWorkspaceManager} from ${JSON.stringify(new URL('./parallel-worktree.js',import.meta.url).href)};
 const workspace=createGitWorkspaceManager({projectRoot:${JSON.stringify(root)}});
 workspace.setTimingObserver(event=>{if(!event.failed&&(event.command===${JSON.stringify(phase)}||(event.command==='worktree'&&event.args[1]===${JSON.stringify(phase)})))process.exit(73);});
 await workspace.resumePersistentWorker('original');`;
 await assert.rejects(promisify(execFile)(process.execPath,['--input-type=module','-e',source]),error=>error.code===73);
 const workspace=createGitWorkspaceManager({projectRoot:root});
 await workspace.resumePersistentWorker('original');
 assert.equal(String(await gitCommand(worker,['rev-parse','HEAD'])).trim(),checkpoint.commit);
 assert.equal(await readFile(path.join(worker,'implementation.txt'),'utf8'),'retained implementation');
 await assert.rejects(readFile(path.join(worker,'removed.txt')),{code:'ENOENT'});
 const gitdir=path.resolve(worker,String(await gitCommand(worker,['rev-parse','--git-dir'])).trim());
 assert.equal(await realpath((await readFile(path.join(gitdir,'gitdir'),'utf8')).trim()),await realpath(path.join(worker,'.git')));
 await workspace.removeWorker(worker,{preserveContext:true});
});

test('missing linked Git entry preserves staging added after publication interruption',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'missing-linked-entry-staging-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'implementation.txt'),'checkpoint');
 const workspace=createGitWorkspaceManager({projectRoot:root});
 const state=await workspace.prepare('missing-linked-entry');
 const worker=await workspace.createWorker('missing-linked-entry','worker',state.snapshotCommit,{contextKey:'original'});
 await workspace.removeWorker(worker,{preserveContext:true});
 // Lose only the entry: the original linked admin, including its index, remains.
 const originalGitdir=String(await gitCommand(worker,['rev-parse','--absolute-git-dir'])).trim();
 await rm(path.join(worker,'.git'));
 const source=`import fs from 'node:fs/promises';
 import {createGitWorkspaceManager} from ${JSON.stringify(new URL('./parallel-worktree.js',import.meta.url).href)};
 const realLink=fs.link;
 fs.link=async(source,target)=>{await realLink(source,target);if(target===${JSON.stringify(path.join(worker,'.git'))})process.exit(73);};
 await createGitWorkspaceManager({projectRoot:${JSON.stringify(root)}}).resumePersistentWorker('original');`;
 await assert.rejects(promisify(execFile)(process.execPath,['--input-type=module','-e',source]),error=>error.code===73);
 await readFile(path.join(originalGitdir,'index'));
 await writeFile(path.join(worker,'implementation.txt'),'staged after publication');
 await gitCommand(worker,['add','implementation.txt']);
 await writeFile(path.join(worker,'implementation.txt'),'unstaged after publication');
 const activeIndex=()=>gitCommand(worker,['rev-parse','--git-path','index']).then(file=>path.resolve(worker,String(file).trim()));
 const index=await readFile(await activeIndex());
 assert.equal(await gitCommand(worker,['show',':implementation.txt']),'staged after publication');
 await createGitWorkspaceManager({projectRoot:root}).resumePersistentWorker('original');
 assert.deepEqual(await readFile(await activeIndex()),index);
 assert.equal(await gitCommand(worker,['show',':implementation.txt']),'staged after publication');
 assert.equal(await readFile(path.join(worker,'implementation.txt'),'utf8'),'unstaged after publication');
});

// Recovery publishes an alias to Git metadata before it reconnects the backlink.
// A second owner must never collect that temporary registration in this gap.
test('metadata publication is leased against concurrent owner maintenance',async t=>{
 const {root,worker,checkpoint}=await fixture(t);
 await rm(path.join(worker,'.git'),{recursive:true});
 const source=`import fs from 'node:fs/promises';
 import {createGitWorkspaceManager} from ${JSON.stringify(new URL('./parallel-worktree.js',import.meta.url).href)};
 const root=${JSON.stringify(root)},worker=${JSON.stringify(worker)};
 const realLink=fs.link;let result;
 fs.link=async(source,target)=>{await realLink(source,target);if(target===worker+'/.git'){
   result=await createGitWorkspaceManager({projectRoot:root}).compactWorkspace(source.slice(0,-5));
 }};
 await createGitWorkspaceManager({projectRoot:root}).resumePersistentWorker('original');
 console.log(JSON.stringify(result));`;
 const result=await promisify(execFile)(process.execPath,['--input-type=module','-e',source]);
 assert.equal(JSON.parse(result.stdout).removed,false);
 assert.equal((await gitCommand(worker,['rev-parse','HEAD'])).trim(),checkpoint.commit);
 await createGitWorkspaceManager({projectRoot:root}).removeWorker(worker,{preserveContext:true});
});

test('a dangling owned Git pointer restores metadata while preserving dirty work',async t=>{
 const {root,worker,checkpoint}=await fixture(t);
 await rm(path.join(worker,'.git'),{recursive:true});
 await writeFile(path.join(worker,'.git'),'gitdir: '+path.join(root,'.git/worktrees/vanished-entry')+'\n');
 await writeFile(path.join(worker,'draft.txt'),'dirty work retained');
 const manager=createGitWorkspaceManager({projectRoot:root});
 await manager.resumePersistentWorker('original');
 assert.equal(await manager.head(worker),checkpoint.commit);
 assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'dirty work retained');
 await manager.removeWorker(worker,{preserveContext:true});
});

for(const foreign of [false,true])test(`metadata repair retains ${foreign?'a foreign dangling pointer':'a different checkpoint payload'} without overwriting`,async t=>{
 const {root,worker,state}=await fixture(t);
 await rm(path.join(worker,'.git'),{recursive:true});
 const raw='gitdir: '+path.join(foreign?path.dirname(root):root,'.git/worktrees/vanished-entry')+'\n';
 if(foreign)await writeFile(path.join(worker,'.git'),raw);
 const manager=createGitWorkspaceManager({projectRoot:root});
 await assert.rejects(manager.resumePersistentWorker('original',foreign?{}:{checkpointCommit:state.snapshotCommit}),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
 if(foreign)assert.equal(await readFile(path.join(worker,'.git'),'utf8'),raw);
 else await assert.rejects(readFile(path.join(worker,'.git')),{code:'ENOENT'});
 assert.equal(await readFile(path.join(worker,'implementation.txt'),'utf8'),'retained implementation');
});
