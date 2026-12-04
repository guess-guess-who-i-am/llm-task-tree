import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,mkdir,chmod} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';

async function fixture(t) {
  const root=await mkdtemp(path.join(os.tmpdir(),'workspace-lock-lifecycle-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 测试\n- Problem: 工作区不能丢失\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('locked');
  const worker=await manager.createWorker('locked','review',state.snapshotCommit);
  await writeFile(path.join(worker,'draft.txt'),'retained draft');
  return {root,manager,state,worker};
}

test('ordinary cleanup preserves a user Git lock and the candidate draft',async t=>{
  const {root,manager,worker}=await fixture(t);
  await gitCommand(root,['worktree','lock',worker]);
  await assert.rejects(manager.removeWorker(worker));
  assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'retained draft');
  await gitCommand(root,['worktree','unlock',worker]);
  await manager.removeWorker(worker);
});

test('refresh waits for the reviewer lease and can be cancelled without replacing its checkout',async t=>{
  const {manager,state,worker}=await fixture(t),lease=await manager.protectWorkspace(worker);
  const control=new AbortController();
  try {
    // Use a clean integration to exercise the incremental refresh, not the
    // unrelated dirty-worker replacement path.
    await rm(path.join(worker,'draft.txt'));
    const pending=manager.syncIntegration(worker,state.snapshotCommit,{signal:control.signal});
    const outcome=pending.then(()=> 'finished',error=>error.code);
    assert.equal(await Promise.race([outcome,new Promise(resolve=>setTimeout(()=>resolve('waiting'),100))]),'waiting');
    control.abort();await assert.rejects(pending,error=>error.name==='AbortError'||error.code==='ABORT_ERR');
    await writeFile(path.join(worker,'draft.txt'),'retained draft');
    assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'retained draft');
  } finally {await lease.release();}
  await manager.syncIntegration(worker,state.snapshotCommit);
});

test('integration refresh resumes when a transient active lease is released',async t=>{
 const {root,manager,state}=await fixture(t),lease=await manager.protectWorkspace(state.integrationPath);
 const control=new AbortController();
 const pending=manager.syncIntegration(state.integrationPath,state.snapshotCommit,{signal:control.signal});
 t.after(async()=>{control.abort();await lease.release();await pending.catch(()=>{});});
 const outcome=pending.then(()=> 'finished',error=>error.code);
 assert.equal(await Promise.race([outcome,new Promise(resolve=>setTimeout(()=>resolve('waiting'),100))]),'waiting');
 await lease.release();await pending;
 assert.equal(await manager.head(state.integrationPath),state.snapshotCommit);
 assert.doesNotMatch(await gitCommand(root,['worktree','list','--porcelain']),/locked task-tree-active/);
});

test('integration refresh preserves an explicit user Git lock',async t=>{
 const {root,manager,state}=await fixture(t),cwd=state.integrationPath;
 await gitCommand(root,['worktree','lock','--reason','reserved by user',cwd]);
 await assert.rejects(manager.syncIntegration(cwd,state.snapshotCommit),error=>
   error.code==='WORKSPACE_IN_USE'&&error.lockReason==='reserved by user');
 assert.equal(await manager.head(cwd),state.snapshotCommit);
 assert.match(await gitCommand(root,['worktree','list','--porcelain']),/locked reserved by user/);
 await gitCommand(root,['worktree','unlock',cwd]);
});

test('dirty integration also waits for its active reader and cancelling preserves its draft',async t=>{
 const {root,manager,state,worker}=await fixture(t),lease=await manager.protectWorkspace(worker);
 const control=new AbortController();
 const pending=manager.syncIntegration(worker,state.snapshotCommit,{signal:control.signal});
 const observed=pending.then(()=> 'finished',error=>error.code);
 try {
  assert.equal(await Promise.race([observed,new Promise(r=>setTimeout(()=>r('waiting'),100))]),'waiting');
  control.abort();await assert.rejects(pending,error=>error.name==='AbortError'||error.code==='ABORT_ERR');
  assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'retained draft');
  assert.match(await gitCommand(root,['worktree','list','--porcelain']),/locked task-tree-active/);
 } finally {control.abort();await pending.catch(()=>{});await lease.release();}
});

test('a lock acquired after cleanup preflight still prevents Git removal',async t=>{
  const {root,manager,worker}=await fixture(t);
  const bin=path.join(root,'bin');await mkdir(bin);
  // Inject the other reader exactly at the process boundary, after the IDE's
  // lock inspection. Native Git must enforce the lock at deletion itself.
  const wrapper=path.join(bin,'git');
  const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
  await writeFile(wrapper,'#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = remove ]; then\n /usr/bin/git -C '+quote(root)+' worktree lock --reason "task-tree-active '+process.pid+' late-reader" '+quote(worker)+' || exit $?\nfi\nexec /usr/bin/git "$@"\n');
  await chmod(wrapper,0o755);
  const original=process.env.PATH;process.env.PATH=bin+path.delimiter+original;
  try {
    await assert.rejects(manager.removeWorker(worker));
    assert.equal(await readFile(path.join(worker,'draft.txt'),'utf8'),'retained draft');
  } finally {process.env.PATH=original;await gitCommand(root,['worktree','unlock',worker]).catch(()=>{});}
});

test('run directory cleanup leaves an unfinished checkout and unknown draft intact',async t=>{
  const {manager,state}=await fixture(t);
  const pending=path.join(state.runDir,'checkout-being-created');await mkdir(pending);
  await writeFile(path.join(pending,'draft.txt'),'not registered as a Git worktree yet');
  await manager.cleanup({...state,runId:'locked'});
  assert.equal(await readFile(path.join(pending,'draft.txt'),'utf8'),'not registered as a Git worktree yet');
});

test('lease release works from main Git metadata after the checkout directory disappears',async t=>{
  const {root,manager,worker}=await fixture(t),lease=await manager.protectWorkspace(worker);
  await rm(worker,{recursive:true});
  await lease.release();await lease.release();
  const records=await gitCommand(root,['worktree','list','--porcelain']);
  assert.doesNotMatch(records,/locked task-tree-active/);
});
