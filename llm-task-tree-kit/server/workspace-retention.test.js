import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,rm,lstat,utimes,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager} from './parallel-worktree.js';

const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
const exists=file=>lstat(file).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'retention-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 git(root,'init','-q');git(root,'config','user.name','T');git(root,'config','user.email','t@local');
 await writeFile(path.join(root,'a.txt'),'a\n');
 git(root,'add','.');git(root,'commit','-qm','base');
 return {root,commit:git(root,'rev-parse','HEAD')};
}

test('idle template retention reclaims expired templates while keeping the recent floor and never an old run directory',async t=>{
 const {root,commit}=await fixture(t),manager=createGitWorkspaceManager({projectRoot:root});
 const base=path.join(root,'备用/IDE分支/工作区');
 const run=path.join(base,'finished-run','integration');
 const templates=path.join(base,'.task-tree-checkout-templates');
 const template=path.join(templates,commit);
 await mkdir(run,{recursive:true});await writeFile(path.join(run,'unique.txt'),'only result');
 await mkdir(template,{recursive:true});await writeFile(path.join(template,'a.txt'),'cached');
 await writeFile(template+'.ready',JSON.stringify({commit,bytes:6}));
 const old=new Date(Date.now()-8*86400000);
 await utimes(template+'.ready',old,old);
 // Three recent templates fill the retention floor; the expired one is the
 // only template the sweep may reclaim, and it must not touch run results.
 const recent=[];
 for(const name of [`${commit}-recent-1`,`${commit}-recent-2`,`${commit}-recent-3`]){
  const directory=path.join(templates,name);
  await mkdir(directory,{recursive:true});await writeFile(path.join(directory,'a.txt'),'new cached');
  await writeFile(directory+'.ready',JSON.stringify({commit,bytes:10}));
  recent.push(directory);
 }
 await utimes(path.dirname(run),old,old);
 const result=await manager.pruneStaleContexts({now:Date.now()+1000});
 assert.equal(await exists(run),true,'retention deleted a result directory outside the template cache');
 assert.equal(await readFile(path.join(run,'unique.txt'),'utf8'),'only result');
 assert.equal(await exists(template),false,'expired template beyond the floor was not reclaimed');
 for(const directory of recent)assert.equal(await readFile(path.join(directory,'a.txt'),'utf8'),'new cached');
 assert.equal(result.removedCheckoutTemplates,1);
});

test('compacting a checkout with a missing git pointer restores its owner before saving',async t=>{
 const {root,commit}=await fixture(t),manager=createGitWorkspaceManager({projectRoot:root});
 const worker=await manager.createWorker('pointer-missing','worker',commit);
 await writeFile(path.join(worker,'a.txt'),'candidate edit');
 await rm(path.join(worker,'.git'));
 const saved=await manager.compactWorkspace(worker);
 assert.equal(saved.removed,true);
 await manager.restoreWorkspace(worker);
 assert.equal(await readFile(path.join(worker,'a.txt'),'utf8'),'candidate edit');
 assert.equal(git(root,'rev-parse','HEAD'),commit);
 assert.equal(await readFile(path.join(root,'a.txt'),'utf8'),'a\n');
});

test('a stale unlocked context is reclaimed while a referenced one and a live worker survive',async t=>{
 const {root,commit}=await fixture(t);
 const manager=createGitWorkspaceManager({projectRoot:root});
 const worker=await manager.createWorker('run-1','a',commit);
 const stale=path.join(root,'备用/IDE分支/工作区/contexts','stale');
 const kept=path.join(root,'备用/IDE分支/工作区/contexts','kept');
 git(root,'worktree','add','--detach',stale,commit);
 git(root,'worktree','add','--detach',kept,commit);
 const result=await manager.pruneStaleContexts({maxAgeMs:0,now:Date.now()+1000,referenced:new Set([path.resolve(kept)])});
 assert.ok(result.removedContexts>=1,JSON.stringify(result));
 assert.equal(await exists(stale),false);
 assert.equal(await exists(kept),true);
 assert.equal(await exists(worker),true);
});

test('a published ancestor workspace ref is dropped without touching a live ref',async t=>{
 const {root,commit:orphan}=await fixture(t);
 await writeFile(path.join(root,'a.txt'),'published successor');git(root,'add','.');git(root,'commit','-qm','successor');
 const manager=createGitWorkspaceManager({projectRoot:root});
 const worker=await manager.createWorker('run-1','a',git(root,'rev-parse','HEAD'));
 git(root,'update-ref','refs/task-tree/workspaces/0000000000000000000000000000000000000000000000000000000000000000',orphan);
 const liveRefsBefore=git(root,'for-each-ref','--format=%(refname)','refs/task-tree/workspaces').split('\n').filter(Boolean);
 const result=await manager.collectGarbage({refMaxAgeMs:0,runGc:true});
 assert.ok(result.removedWorkspaceRefs>=1,JSON.stringify(result));
 assert.equal(result.gcRan,true);
 const refsAfter=git(root,'for-each-ref','--format=%(refname)','refs/task-tree/workspaces').split('\n').filter(Boolean);
 assert.equal(refsAfter.includes('refs/task-tree/workspaces/0000000000000000000000000000000000000000000000000000000000000000'),false);
 for(const ref of liveRefsBefore)if(ref!=='refs/task-tree/workspaces/0000000000000000000000000000000000000000000000000000000000000000')assert.ok(refsAfter.includes(ref),ref);
 assert.equal(await exists(worker),true);
});

test('a run ref protects its checkpoint commit from workspace ref expiry',async t=>{
 const {root}=await fixture(t);
 const manager=createGitWorkspaceManager({projectRoot:root});
 const tree=git(root,'rev-parse','HEAD^{tree}');
 const protectedCommit=git(root,'commit-tree',tree,'-m','protected');
 const orphan=git(root,'rev-parse','HEAD');
 await writeFile(path.join(root,'a.txt'),'successor');git(root,'add','.');git(root,'commit','-qm','successor');
 git(root,'update-ref','refs/task-tree/runs/'+ 'a'.repeat(64),protectedCommit);
 git(root,'update-ref','refs/task-tree/workspaces/'+'b'.repeat(64),protectedCommit);
 git(root,'update-ref','refs/task-tree/workspaces/'+'c'.repeat(64),orphan);
 await manager.collectGarbage({refMaxAgeMs:0,runGc:false});
 const refs=git(root,'for-each-ref','--format=%(refname)','refs/task-tree/workspaces').split('\n').filter(Boolean);
 assert.ok(refs.includes('refs/task-tree/workspaces/'+'b'.repeat(64)));
 assert.equal(refs.includes('refs/task-tree/workspaces/'+'c'.repeat(64)),false);
});

for(const namespace of ['runs','workspaces','storage']){
 test(`unique ${namespace} results survive age and real Git garbage collection`,async t=>{
  const {root}=await fixture(t),manager=createGitWorkspaceManager({projectRoot:root});
  await writeFile(path.join(root,'unique.txt'),'finished result not yet merged');git(root,'add','.');
  const tree=git(root,'write-tree'),commit=git(root,'commit-tree',tree,'-m','unique result');
  git(root,'reset','--hard','HEAD');
  const ref=`refs/task-tree/${namespace}/`+'d'.repeat(64);git(root,'update-ref',ref,commit);
  await manager.collectGarbage({now:Date.now()+90*86400000,runGc:true});
  assert.equal(git(root,'for-each-ref','--format=%(objectname)',ref),commit);
  // Prove the last recovery handle works even after reflogs and dangling objects expire.
  git(root,'reflog','expire','--expire=now','--all');git(root,'gc','--prune=now');
  assert.equal(git(root,'show',ref+':unique.txt'),'finished result not yet merged');
 });
 test(`redundant ${namespace} history covered by a branch can expire`,async t=>{
  const {root,commit}=await fixture(t),manager=createGitWorkspaceManager({projectRoot:root});
  const ref=`refs/task-tree/${namespace}/`+'f'.repeat(64);git(root,'update-ref',ref,commit);
  // The current checkout is newer, but its published ancestry covers the old result.
  await writeFile(path.join(root,'a.txt'),'new published result');git(root,'add','.');git(root,'commit','-qm','next');
  await manager.collectGarbage({now:Date.now()+90*86400000});
  assert.equal(git(root,'for-each-ref','--format=%(refname)',ref),'');
  assert.equal(git(root,'show',commit+':a.txt'),'a');
 });
}

test('age does not expire a cold recovery record or a checkpoint still referenced by current run state',async t=>{
 const {root,commit}=await fixture(t),manager=createGitWorkspaceManager({projectRoot:root});
 const worker=await manager.createWorker('retained','worker',commit);
 await writeFile(path.join(worker,'a.txt'),'unique retained result');
 const record=await manager.compactWorkspace(worker);assert.equal(record.removed,true);
 const tree=git(root,'rev-parse','HEAD^{tree}'),active=git(root,'commit-tree',tree,'-m','active');
 const ref='refs/task-tree/runs/'+'e'.repeat(64);git(root,'update-ref',ref,active);
 await writeFile(path.join(root,'.task-tree-direct-state.json'),JSON.stringify({runs:[{status:'running',integrationCommit:active}]}));
 await manager.collectGarbage({now:Date.now()+46*86400000});
 assert.equal(git(root,'rev-parse',ref),active);
 assert.equal((await manager.storedWorkspace(worker)).storageCommit,record.storageCommit);
 await manager.restoreWorkspace(worker);
 assert.equal(await (await import('node:fs/promises')).readFile(path.join(worker,'a.txt'),'utf8'),'unique retained result');
});

test('an old context with unique authored output is saved before its checkout is reclaimed',async t=>{
 const {root,commit}=await fixture(t),manager=createGitWorkspaceManager({projectRoot:root});
 const context=path.join(root,'备用/IDE分支/工作区/contexts','unique-output');
 git(root,'worktree','add','--detach',context,commit);
 await writeFile(path.join(context,'result.txt'),'useful future result');
 const result=await manager.pruneStaleContexts({maxAgeMs:0,now:Date.now()+1000});
 assert.equal(result.removedContexts,1,JSON.stringify(result));
 assert.equal(await exists(context),false);
 await manager.collectGarbage({now:Date.now()+90*86400000});
 await manager.restoreWorkspace(context);
 assert.equal(await (await import('node:fs/promises')).readFile(path.join(context,'result.txt'),'utf8'),'useful future result');
});
