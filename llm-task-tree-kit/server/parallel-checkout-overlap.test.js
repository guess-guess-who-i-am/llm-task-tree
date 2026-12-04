import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,chmod,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';

test('independent real Git checkouts overlap outside the shared registration lock',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'checkout-overlap-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const project=path.join(root,'project'),bin=path.join(root,'bin');
  await mkdir(project);await mkdir(bin);
  await writeFile(path.join(project,'source.txt'),'original source');
  const manager=createGitWorkspaceManager({projectRoot:project});
  const baseline=await manager.prepare('overlap');
  // Delay file materialization, whether performed by old worktree add or by
  // reset after metadata registration. Real Git still owns every operation.
  await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = add ]; then\n case " $* " in *" --no-checkout "*) ;; *) sleep 0.3 ;; esac\nfi\nif [ "$1" = reset ] && [ "$2" = --hard ]; then sleep 0.3; fi\nexec /usr/bin/git "$@"\n');
  await chmod(path.join(bin,'git'),0o755);
  const events=[];manager.setTimingObserver(event=>events.push(event));
  const previous=process.env.PATH;process.env.PATH=bin+path.delimiter+previous;
  let workers;
  try{workers=await Promise.all(['a','b'].map(id=>manager.createWorker('overlap',id,baseline.snapshotCommit)));}
  finally{process.env.PATH=previous;}
  const checkouts=events.filter(e=>e.kind==='workspace-phase'&&e.phase==='worktree-checkout'&&workers.includes(e.workspacePath));
  assert.equal(checkouts.length,2);
  assert.ok(Math.max(...checkouts.map(e=>e.startedAt))<Math.min(...checkouts.map(e=>e.endedAt)),JSON.stringify(checkouts));
  for(const worker of workers){
    assert.equal(await readFile(path.join(worker,'source.txt'),'utf8'),'original source');
    assert.equal(String(await gitCommand(worker,['status','--porcelain'])).trim(),'');
  }
  await writeFile(path.join(workers[0],'source.txt'),'worker a');
  assert.equal(await readFile(path.join(workers[1],'source.txt'),'utf8'),'original source');
  assert.equal(await readFile(path.join(project,'source.txt'),'utf8'),'original source');
  assert.doesNotMatch(String(await gitCommand(project,['worktree','list','--porcelain'])),/^locked/m);
});

test('parallel checkout admission reserves capacity across manager instances and releases it on failure',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'checkout-reserve-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const project=path.join(root,'project'),bin=path.join(root,'bin');await mkdir(project);await mkdir(bin);
  await writeFile(path.join(project,'source.txt'),'retained source');
  const first=createGitWorkspaceManager({projectRoot:project}),baseline=await first.prepare('reserve');
  const second=createGitWorkspaceManager({projectRoot:project});
  // One materialization fits, two promised materializations do not. No real
  // disk is filled and the global capacity mock never enters a product path.
  t.mock.method(fs,'statfs',async()=>({bavail:1200,bsize:4096,ffree:1000}));
  const marker=path.join(root,'materializing'),release=path.join(root,'release');
  const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
  // A templated checkout materializes with a kernel clone and read-tree, so the
  // fault has to hit the install step inside the reservation window rather than
  // the reset --hard that only an untemplated checkout runs.
  await writeFile(path.join(bin,'git'),'#!/bin/sh\ncase "$PWD" in\n *worker-*) case "$*" in *read-tree*) touch '+quote(marker)+'\n  while [ ! -f '+quote(release)+' ]; do sleep 0.01; done\n  echo "fatal: injected checkout error" >&2; exit 128;; esac;;\nesac\nexec /usr/bin/git "$@"\n');await chmod(path.join(bin,'git'),0o755);
  const previous=process.env.PATH;process.env.PATH=bin+path.delimiter+previous;
  const pending=first.createWorker('reserve','a',baseline.snapshotCommit).then(value=>({value}),error=>({error}));
  try{
    for(let n=0;n<500&&!await readFile(marker).then(()=>true,()=>false);n++)await new Promise(r=>setTimeout(r,10));
    assert.ok(await readFile(marker).then(()=>true,()=>false),'first checkout must hold its reservation');
    await assert.rejects(second.createWorker('reserve','b',baseline.snapshotCommit),e=>e.code==='ENOSPC');
  }finally{await writeFile(release,'go');await pending;process.env.PATH=previous;}
  assert.ok((await pending).error,'fault must reach real Git materialization');
  const recovered=await second.createWorker('reserve','b',baseline.snapshotCommit);
  assert.equal(await readFile(path.join(recovered,'source.txt'),'utf8'),'retained source');
  assert.equal(await readFile(path.join(project,'source.txt'),'utf8'),'retained source');
  assert.doesNotMatch(String(await gitCommand(project,['worktree','list','--porcelain'])),/^locked/m);
});

test('caller-owned worktree protection survives split registration and checkout',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'checkout-protection-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'source.txt'),'source');
  const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('protected',{protect:true});
  assert.equal(await readFile(path.join(state.integrationPath,'source.txt'),'utf8'),'source');
  assert.match(String(await gitCommand(root,['worktree','list','--porcelain'])),/^locked task-tree-active /m);
  await state.protection.release();
  assert.doesNotMatch(String(await gitCommand(root,['worktree','list','--porcelain'])),/^locked/m);
});
