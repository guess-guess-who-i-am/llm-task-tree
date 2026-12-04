import test from 'node:test';
import assert from 'node:assert/strict';
import {chmod,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';

test('real workspace phases distinguish queued admin wait, checkout, context lock, input overlay and integration',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'workspace-phases-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const project=path.join(root,'project');await mkdir(project);
  const manager=createGitWorkspaceManager({projectRoot:project}),state=await manager.prepare('phases');
  const bin=path.join(root,'bin');await mkdir(bin);
  await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = add ]; then sleep 0.12; fi\nexec /usr/bin/git "$@"\n');
  await chmod(path.join(bin,'git'),0o755);
  const events=[];manager.setTimingObserver(detail=>events.push(detail));
  const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
  let workers;
  try{workers=await Promise.all(['a','b'].map(id=>manager.createWorker('phases',id,state.snapshotCommit,{contextKey:id})));}
  finally{process.env.PATH=prior;}
  await mkdir(path.join(project,'reference'));await writeFile(path.join(project,'reference','input.txt'),'read-only input');
  const receipt=await manager.captureReviewInputs(project,{paths:['reference']});
  await manager.materializeReviewInputs(workers[0],[receipt]);
  await writeFile(path.join(workers[0],'result.txt'),'phase product');
  const commit=await manager.commit(workers[0],'phase product',state.snapshotCommit);
  await manager.integrate(state.integrationPath,commit,state.snapshotCommit);
  await manager.syncIntegration(state.integrationPath,state.snapshotCommit);
  await manager.cleanup({...state,runId:'phases'});
  await assert.rejects(manager.integrate(state.integrationPath,'invalid-commit',state.snapshotCommit));
  const phases=events.filter(detail=>detail.kind==='workspace-phase');
  for(const phase of ['worktree-admin-wait','worktree-registration','worktree-checkout','context-lock','input-overlay','integration','workspace-activation','workspace-cleanup'])
    assert.ok(phases.some(detail=>detail.phase===phase),`missing ${phase}`);
  assert.ok(phases.some(detail=>detail.phase==='worktree-admin-wait'&&detail.durationMs>=100),'second checkout must measure real registry wait');
  assert.ok(phases.some(detail=>detail.phase==='worktree-registration'&&detail.durationMs>=100),'delayed metadata registration is distinct from checkout');
  for(const detail of phases){assert.ok(detail.endedAt>=detail.startedAt);assert.ok(detail.durationMs>=0);}
  const checkout=phases.find(detail=>detail.phase==='worktree-checkout'&&detail.workspacePath===workers[0]);
  const waiting=phases.find(detail=>detail.phase==='worktree-admin-wait'&&detail.workspacePath===workers[0]);
  const lock=phases.find(detail=>detail.phase==='context-lock'&&detail.workspacePath===workers[0]);
  assert.ok(waiting.endedAt<=checkout.startedAt,'queue wait excludes checkout');
  assert.ok(lock.endedAt<=checkout.startedAt,'context acquisition precedes checkout');
  assert.ok(phases.some(detail=>detail.phase==='integration'&&detail.failed));
});

test('coordinator persists phase timing separately without inflating Git command totals',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'coordinator-workspace-phases-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 计时\n- Problem: 区分准备排队与Git执行\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let observe;
  const workspace={setTimingObserver(callback){observe=callback;},async prepare(){
    observe({kind:'workspace-phase',phase:'worktree-admin-wait',workspacePath:root,startedAt:100,endedAt:117,durationMs:17,failed:false,args:[]});
    observe({command:'worktree',args:['worktree','add'],durationMs:3,failed:false});
    throw new Error('stop after timing evidence');
  }};
  const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async()=>{throw Error('model must not run');}});
  const run=await coordinator.start([{taskId:'one',nodeId:'ROOT',instruction:'验证计时'}]);
  await coordinator.wait(run.id);await coordinator.drain();
  const finished=await coordinator.get(run.id);
  assert.equal(finished.gitCommandTimings.calls,1);
  assert.equal(finished.gitCommandTimings.totalMs,3);
  assert.equal(finished.workspacePhaseTimings.byPhase['worktree-admin-wait'].totalMs,17);
  const detail=finished.events.find(event=>event.type==='workspace_phase_timing');
  assert.equal(detail.phase,'worktree-admin-wait');
  assert.equal(detail.startedAt,100);assert.equal(detail.endedAt,117);
});

test('integration records real reader lock wait separately from activation',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'workspace-reader-phase-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('original');
  await writeFile(path.join(state.integrationPath,'draft.txt'),'exercise isolated replacement');
  await writeFile(path.join(root,'new.txt'),'upstream change');const fresh=await manager.prepare('fresh');
  const bin=path.join(root,'bin'),marker=path.join(root,'reading'),release=path.join(root,'release');await mkdir(bin);
  const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
  await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = rev-parse ] && [ "$2" = HEAD ]; then touch '+quote(marker)+'; while [ ! -f '+quote(release)+' ]; do sleep 0.01; done; fi\nexec /usr/bin/git "$@"\n');
  await chmod(path.join(bin,'git'),0o755);
  const events=[];manager.setTimingObserver(detail=>events.push(detail));
  const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
  let reading,swapping;
  try{
    reading=gitCommand(state.integrationPath,['rev-parse','HEAD']);
    for(let n=0;n<500&&!await readFile(marker).then(()=>true,()=>false);n++)await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(await readFile(marker).then(()=>true,()=>false));
    swapping=manager.syncIntegration(state.integrationPath,fresh.snapshotCommit);
    for(let n=0;n<500&&!events.some(detail=>detail.phase==='worktree-checkout');n++)await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(events.some(detail=>detail.phase==='worktree-checkout'),'checkout must finish while the original reader is still holding its directory');
    await new Promise(resolve=>setTimeout(resolve,50));
    await writeFile(release,'release');await reading;await swapping;
  }finally{
    process.env.PATH=prior;await writeFile(release,'release');await Promise.allSettled([reading,swapping]);
  }
  const wait=events.find(detail=>detail.phase==='workspace-reader-wait');
  const activation=events.find(detail=>detail.phase==='workspace-activation');
  assert.ok(wait?.durationMs>=40,'record the held reader delay');
  assert.ok(wait.endedAt<=activation.startedAt,'activation excludes reader lock wait');
});
