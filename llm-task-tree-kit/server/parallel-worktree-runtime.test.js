import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import { createGitWorkspaceManager, gitCommand, gitCommandToFile, writeGitInput } from './parallel-worktree.js';
import { reviewEvidence } from './review-evidence.js';
import fs from 'node:fs/promises';

test('legacy delivery containing Finder metadata publishes business changes without an invalidation loop',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'worker-finder-metadata-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  await writeFile(path.join(projectRoot,'.gitignore'),'.DS_Store\n');
  await writeFile(path.join(projectRoot,'result.txt'),'before');
  const workspace=createGitWorkspaceManager({projectRoot}),state=await workspace.prepare('finder');
  const gitSamples=[];workspace.setTimingObserver(sample=>gitSamples.push(sample));
  const cwd=await workspace.createWorker('finder','worker',state.snapshotCommit);
  await writeFile(path.join(cwd,'result.txt'),'delivered');
  await mkdir(path.join(cwd,'exports'));
  await writeFile(path.join(cwd,'exports/.DS_Store'),'worker folder settings');
  await gitCommand(cwd,['add','-f','--','result.txt','exports/.DS_Store']);
  await gitCommand(cwd,['-c','user.name=Test','-c','user.email=test@local','commit','-qm','old frozen delivery']);
  const commit=String(await gitCommand(cwd,['rev-parse','HEAD'])).trim();
  await mkdir(path.join(projectRoot,'exports'));
  await writeFile(path.join(projectRoot,'exports/.DS_Store'),'live folder settings');
  let validations=0;
  const receipt=await workspace.accept({deliveryCommit:commit,snapshotCommit:state.snapshotCommit,
    changedFiles:['result.txt','exports/.DS_Store'],validateCandidate:async()=>{validations++;},
    onInvalidated:event=>{throw new Error('unexpected invalidation: '+event.file);}});
  assert.ok(gitSamples.some(sample=>sample.command==='update-index'&&sample.args?.includes('--index-info')), 'private index restores exact entries');
  assert.equal(gitSamples.filter(sample=>sample.command==='reset'&&sample.args?.includes('--pathspec-from-file=-')).length,0,'filtering must not repeat pathspec matching through the whole tree');
  assert.equal(validations,1);
  assert.deepEqual(receipt.appliedFiles,['result.txt']);
  assert.equal(await readFile(path.join(projectRoot,'result.txt'),'utf8'),'delivered');
  assert.equal(await readFile(path.join(projectRoot,'exports/.DS_Store'),'utf8'),'live folder settings');
});

for(const related of [false,true])test(`publication race reuses finished resolution unless its own inputs changed (related=${related})`,async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'worker-merge-retry-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const write=(cwd,file,body)=>writeFile(path.join(cwd,file),body+'\n');
  await write(projectRoot,'service.txt','original service');
  await write(projectRoot,'registry.txt','setting a: original\nsetting b: original\nsetting c: original\nsetting d: original');
  const workspace=createGitWorkspaceManager({projectRoot}), state=await workspace.prepare('merge-retry');
  const cwd=await workspace.createWorker('merge-retry','worker',state.snapshotCommit);
  await write(cwd,'service.txt','incoming service');
  await write(cwd,'registry.txt','setting a: incoming\nsetting b: original\nsetting c: original\nsetting d: original');
  const delivery=await workspace.captureWorkerDelivery(cwd,'frozen',state.snapshotCommit,{owner:'merge-retry/frozen'});
  await write(projectRoot,'service.txt','live service');
  let resolutions=0;
  const invalidations=[];
  const receipt=await workspace.accept({deliveryCommit:delivery.commit,snapshotCommit:delivery.baseCommit,
    changedFiles:delivery.changedFiles,onInvalidated:event=>invalidations.push(event.file),
    resolveConflict:async (candidate,files)=>{
      assert.deepEqual(files,['service.txt']);
      if(++resolutions===1) {
        if(related)await write(projectRoot,'service.txt','newer live service');
        else await write(projectRoot,'registry.txt','setting a: original\nsetting b: original\nsetting c: original\nsetting d: newer live');
      }
      await write(candidate,'service.txt',resolutions===1?'live and incoming service':'newer live and incoming service');
      await gitCommand(candidate,['add','--','service.txt']);
      await workspace.continueIntegration(candidate);
    }});
  assert.deepEqual(invalidations,[related?'service.txt':'registry.txt']);
  assert.deepEqual(receipt.appliedFiles,['registry.txt','service.txt']);
  assert.equal(await readFile(path.join(projectRoot,'service.txt'),'utf8'),related?'newer live and incoming service\n':'live and incoming service\n');
  assert.equal(await readFile(path.join(projectRoot,'registry.txt'),'utf8'),`setting a: incoming\nsetting b: original\nsetting c: original\nsetting d: ${related?'original':'newer live'}\n`);
  assert.equal(resolutions,related?2:1);
  assert.equal(String(await gitCommand(projectRoot,['for-each-ref','refs/task-tree/merge-retries/'])).trim(),'');
});

test('parallel delivery cannot drop the registration of a user tree that still exists',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'worker-user-tree-registry-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  await mkdir(path.join(projectRoot,'trees'));
  await writeFile(path.join(projectRoot,'trees/comparison.md'),'user-owned tree');
  const method={id:'method',path:'task-tree.md',role:'method'};
  const user={id:'comparison',path:'trees/comparison.md',role:'reference',userRequested:true};
  const existing={id:'hospital',path:'trees/hospital.md',role:'reference'};
  const registry={schema:'task-tree-registry/v1',activeMethod:'method',trees:[method,user,existing]};
  await writeFile(path.join(projectRoot,'task-trees.json'),JSON.stringify(registry));
  const workspace=createGitWorkspaceManager({projectRoot}), state=await workspace.prepare('registry-boundary');
  const cwd=await workspace.createWorker('registry-boundary','worker',state.snapshotCommit);
  const added={id:'requested',path:'trees/requested.md',role:'reference',userRequested:true};
  await writeFile(path.join(cwd,'task-trees.json'),JSON.stringify({...registry,trees:[method,existing,added]}));
  await writeFile(path.join(cwd,'trees/requested.md'),'new tree');
  const delivery=await workspace.captureWorkerDelivery(cwd,'stale registry',state.snapshotCommit,{owner:'registry-boundary/raw'});
  const scoped=await workspace.scopeWorkerDelivery(delivery,[],{owner:'registry-boundary/filtered'});
  const readRegistry=async commit=>JSON.parse(await gitCommand(projectRoot,['show',`${commit}:task-trees.json`]));
  assert.deepEqual((await readRegistry(scoped.commit)).trees,[method,user,existing,added]);
  assert.deepEqual((await readRegistry(delivery.commit)).trees,[method,existing,added]);

  await rm(path.join(cwd,'trees/comparison.md'));
  const removal=await workspace.captureWorkerDelivery(cwd,'authorized removal',state.snapshotCommit,{owner:'registry-boundary/remove'});
  const authorized=await workspace.scopeWorkerDelivery(removal,[{path:user.path,mode:'delete'}],{owner:'registry-boundary/remove'});
  assert.deepEqual((await readRegistry(authorized.commit)).trees,[method,existing,added]);
});

test('parallel publication keeps undeclared absent paths from an old frozen checkout without losing real changes',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'worker-delivery-deletions-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  await mkdir(path.join(projectRoot,'reference'),{recursive:true});
  await mkdir(path.join(projectRoot,'old-output'),{recursive:true});
  for(const file of ['reference/original.txt','reference/committed.txt','old-output/remove.txt','keep.txt'])
    await writeFile(path.join(projectRoot,file),file);
  const workspace=createGitWorkspaceManager({projectRoot}),state=await workspace.prepare('deletion-boundary');
  const base=state.snapshotCommit;
  const cwd=await workspace.createWorker('deletion-boundary','worker',base);
  await gitCommand(cwd,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','rm','--','reference/committed.txt']);
  await gitCommand(cwd,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','old damaged save']);
  const oldHead=await workspace.head(cwd);
  for(const file of ['reference/original.txt','old-output/remove.txt'])await rm(path.join(cwd,file));
  await writeFile(path.join(cwd,'keep.txt'),'real update');
  await writeFile(path.join(cwd,'written.txt'),'real addition');
  const old=await workspace.captureWorkerDelivery(cwd,'old frozen candidate',base,{owner:'deletion-boundary/old'});
  const delivery=await workspace.scopeWorkerDelivery(old,[{path:'old-output',mode:'delete'}],{owner:'deletion-boundary/delivery'});
  assert.deepEqual(delivery.changedFiles,['keep.txt','old-output/remove.txt','written.txt']);
  assert.equal(delivery.retainedDeletionCount,2);
  assert.equal(delivery.originalCommit,old.commit);
  assert.equal(await workspace.head(cwd),oldHead);
  assert.equal(String(await gitCommand(projectRoot,['rev-parse',old.ownerRef])).trim(),old.commit);
  await workspace.integrate(state.integrationPath,delivery.commit,base);
  const {appliedFiles}=await workspace.accept({integrationPath:state.integrationPath,snapshotCommit:base,changedFiles:delivery.changedFiles});
  assert.deepEqual(appliedFiles,delivery.changedFiles);
  for(const file of ['reference/original.txt','reference/committed.txt'])assert.equal(await readFile(path.join(projectRoot,file),'utf8'),file);
  await assert.rejects(readFile(path.join(projectRoot,'old-output/remove.txt')),{code:'ENOENT'});
  assert.equal(await readFile(path.join(projectRoot,'keep.txt'),'utf8'),'real update');
  assert.equal(await readFile(path.join(projectRoot,'written.txt'),'utf8'),'real addition');
});

test('missing working directory is distinguished from a missing Git executable',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'missing-git-cwd-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await assert.rejects(gitCommand(path.join(root,'not-created'),['diff','HEAD']),error=>{
    assert.equal(error.code,'WORKSPACE_DIRECTORY_MISSING');
    assert.equal(error.stage,'workspace-access');
    assert.equal(error.cause.code,'ENOENT');
    assert.match(error.message,/工作区目录不存在/);return true;
  });
});

test('an existing workspace with no Git on PATH reports a Git startup failure',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'missing-git-executable-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await assert.rejects(gitCommand(root,['rev-parse','HEAD'],{env:{PATH:path.join(root,'empty-bin')}}),error=>{
    assert.equal(error.code,'GIT_EXECUTABLE_MISSING');
    assert.equal(error.stage,'git-start');
    assert.equal(error.cause.code,'ENOENT');
    assert.match(error.message,/工作区存在，但启动 Git 失败/);
    assert.doesNotMatch(error.message,/工作区目录不存在/);return true;
  });
});

test('failed replacement checkout keeps the original integration and dirty evidence at its exact path',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'replacement-transaction-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const workspace=createGitWorkspaceManager({projectRoot}),state=await workspace.prepare('original');
  await writeFile(path.join(state.integrationPath,'saved-draft.txt'),'saved before checkout failure');
  const head=await workspace.head(state.integrationPath);
  await assert.rejects(workspace.syncIntegration(state.integrationPath,'not-a-real-commit'));
  assert.equal(await workspace.head(state.integrationPath),head);
  assert.equal(await readFile(path.join(state.integrationPath,'saved-draft.txt'),'utf8'),'saved before checkout failure');
});

test('replacement activation failure after moving the original restores its exact path without archives',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'replacement-rollback-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=createGitWorkspaceManager({projectRoot:root}),state=await workspace.prepare('original');
  await writeFile(path.join(state.integrationPath,'draft.txt'),'keep after replacement failure');
  const bin=path.join(root,'fake-bin');await mkdir(bin);
  await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = move ]; then case "$3" in *.replacement-*) echo "fatal: no space left on device" >&2; exit 128;; esac; fi\nexec /usr/bin/git "$@"\n');
  await chmod(path.join(bin,'git'),0o755);
  const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
  t.after(()=>{process.env.PATH=prior;});
  await assert.rejects(workspace.syncIntegration(state.integrationPath,state.snapshotCommit),e=>e.code==='ENOSPC'&&e.workspacePath===state.integrationPath);
  assert.equal(await readFile(path.join(state.integrationPath,'draft.txt'),'utf8'),'keep after replacement failure');
  assert.equal(await workspace.head(state.integrationPath),state.snapshotCommit);
});

for(const activationFails of [false,true])test(`head reads wait across integration ${activationFails?'rollback':'activation'} instead of observing its temporary missing path`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'integration-swap-read-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=createGitWorkspaceManager({projectRoot:root}),state=await workspace.prepare('original');
  // Exercise the transactional replacement path; clean integration now updates in place.
  await writeFile(path.join(state.integrationPath,'draft.txt'),'retained candidate');
  await writeFile(path.join(root,'new.txt'),'new snapshot');
  const fresh=await workspace.prepare('fresh');
  const bin=path.join(root,'fake-bin'),marker=path.join(root,'moved'),release=path.join(root,'release');await mkdir(bin);
  const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
  const rejectActivation=activationFails?'if [ "$1" = worktree ] && [ "$2" = move ]; then case "$3" in *.replacement-*) echo "fatal: no space left on device" >&2; exit 128;; esac; fi\n':'';
  await writeFile(path.join(bin,'git'),'#!/bin/sh\n'+rejectActivation+'if [ "$1" = worktree ] && [ "$2" = move ] && [ "$3" = --force ]; then\n /usr/bin/git "$@" || exit $?\n touch '+quote(marker)+'\n while [ ! -f '+quote(release)+' ]; do sleep 0.01; done\n exit 0\nfi\nexec /usr/bin/git "$@"\n');
  await chmod(path.join(bin,'git'),0o755);
  const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
  t.after(async()=>{process.env.PATH=prior;await writeFile(release,'release').catch(e=>{if(e.code!=='ENOENT')throw e;});});
  const swapping=workspace.syncIntegration(state.integrationPath,fresh.snapshotCommit).then(()=>({ok:true}),error=>({error}));
  t.after(()=>swapping.catch(()=>{}));
  for(let i=0;i<1000&&!await stat(marker).catch(()=>false);i++)await new Promise(r=>setTimeout(r,5));
  assert.ok(await stat(marker).catch(()=>false),'must exercise the real gap after original move');
  await assert.rejects(stat(state.integrationPath),{code:'ENOENT'});
  const otherManager=createGitWorkspaceManager({projectRoot:root});
  const canonicalPath=path.join(await fs.realpath(path.dirname(state.integrationPath)),path.basename(state.integrationPath));
  const reading=otherManager.head(canonicalPath).then(value=>({value}),error=>({error}));
  const streamed=gitCommandToFile(state.integrationPath,['show',fresh.snapshotCommit+':new.txt'],path.join(root,'streamed.txt')).then(value=>({value}),error=>({error}));
  assert.equal(await workspace.head(fresh.integrationPath),fresh.snapshotCommit,'unrelated workspaces continue while this activation waits');
  const early=await Promise.race([reading,new Promise(resolve=>setTimeout(()=>resolve('pending'),40))]);
  await writeFile(release,'release');const swapped=await swapping;process.env.PATH=prior;
  if(activationFails)assert.equal(swapped.error?.code,'ENOSPC');else assert.equal(swapped.ok,true,swapped.error?.message);
  const final=await reading;
  assert.equal(early,'pending','a reader must wait for activation, not fail in the directory gap');
  assert.equal(final.value,activationFails?state.snapshotCommit:fresh.snapshotCommit,final.error?.message);
  assert.equal((await streamed).error,undefined);assert.equal(await readFile(path.join(root,'streamed.txt'),'utf8'),'new snapshot');
});

test('integration activation waits for an already running Git reader to release its directory',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'integration-existing-reader-'));
  let swapping,reading,prior;const release=path.join(root,'release');
  t.after(async()=>{if(prior)process.env.PATH=prior;await writeFile(release,'release');await Promise.allSettled([swapping,reading]);await rm(root,{recursive:true,force:true});});
  const workspace=createGitWorkspaceManager({projectRoot:root}),state=await workspace.prepare('original');
  await writeFile(path.join(state.integrationPath,'draft.txt'),'retained candidate');
  await writeFile(path.join(root,'fresh.txt'),'new');const fresh=await workspace.prepare('fresh');
  const bin=path.join(root,'bin'),marker=path.join(root,'reading'),ready=path.join(root,'ready'),moving=path.join(root,'moving');await mkdir(bin);
  const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
  await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = rev-parse ] && [ "$2" = HEAD ] && [ "$(pwd -P)" = '+quote(await fs.realpath(state.integrationPath))+' ]; then touch '+quote(marker)+'; while [ ! -f '+quote(release)+' ]; do sleep 0.01; done; fi\nif [ "$1" = worktree ] && [ "$2" = add ]; then /usr/bin/git "$@" || exit $?; touch '+quote(ready)+'; exit 0; fi\nif [ "$1" = worktree ] && [ "$2" = move ]; then touch '+quote(moving)+'; fi\nexec /usr/bin/git "$@"\n');
  await chmod(path.join(bin,'git'),0o755);prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
  reading=workspace.head(state.integrationPath);
  for(let i=0;i<1000&&!await stat(marker).catch(()=>false);i++)await new Promise(r=>setTimeout(r,5));
  assert.ok(await stat(marker).catch(()=>false));
  swapping=workspace.syncIntegration(state.integrationPath,fresh.snapshotCommit);
  for(let i=0;i<1000&&!await stat(ready).catch(()=>false);i++)await new Promise(r=>setTimeout(r,5));
  assert.ok(await stat(ready).catch(()=>false));
  await new Promise(r=>setTimeout(r,40));
  const movedEarly=await stat(moving).catch(()=>false);
  await writeFile(release,'release');assert.equal(await reading,state.snapshotCommit);await swapping;
  assert.equal(movedEarly,false,'replacement cannot move an active Git reader out from under its cwd');
  assert.equal(await workspace.head(state.integrationPath),fresh.snapshotCommit);
});

for(const phase of ['checkout','move','manual'])test(`dirty integration respects a lock acquired during replacement ${phase}`, {timeout:15000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'integration-late-lease-'));
  const prior=process.env.PATH;
  const bin=path.join(root,'bin'),ready=path.join(root,'ready'),release=path.join(root,'ready-to-activate');
  let update,lock;
  t.after(async()=>{
    await writeFile(release,'go');
    await lock?.release();
    await update;
    process.env.PATH=prior;
    await rm(root,{recursive:true,force:true});
  });
  const workspace=createGitWorkspaceManager({projectRoot:root}),state=await workspace.prepare('original');
  await writeFile(path.join(state.integrationPath,'draft.txt'),'original work');
  await writeFile(path.join(root,'fresh.txt'),'new snapshot');
  const fresh=await workspace.prepare('fresh');
  await mkdir(bin);
  const q=s=>"'"+s.replaceAll("'","'\\''")+"'";
  const barrier='touch '+q(ready)+'\n while [ ! -f '+q(release)+' ]; do sleep 0.01; done\n';
  const body=phase==='move'
    ? 'if [ "$1" = worktree ] && [ "$2" = move ] && [ "$3" = --force ] && [ ! -f '+q(ready)+' ]; then\n '+barrier+'fi\n'
    : 'if [ "$1" = worktree ] && [ "$2" = add ]; then\n /usr/bin/git "$@" || exit $?\n '+barrier+' exit 0\nfi\n';
  await writeFile(path.join(bin,'git'),'#!/bin/sh\n'+body+'exec /usr/bin/git "$@"\n');
  await chmod(path.join(bin,'git'),0o755);
  process.env.PATH=bin+path.delimiter+prior;
  update=workspace.syncIntegration(state.integrationPath,fresh.snapshotCommit).then(value=>({value}),error=>({error}));
  for(let i=0;i<500&&!await stat(ready).catch(()=>false);i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.ok(await stat(ready),'initial lease check passed and a real replacement has been prepared');
  // Another service has a different in-memory Git admin queue.
  const reason=phase==='manual'?'user reservation':`task-tree-active ${process.pid} late-test`;
  await gitCommand(root,['worktree','lock','--reason',reason,state.integrationPath]);
  lock={release:()=>gitCommand(root,['worktree','unlock',state.integrationPath]).catch(()=>{})};
  await writeFile(release,'go');
  if(phase==='manual'){
    assert.equal((await update).error?.code,'WORKSPACE_IN_USE');
    const gitDir=(await gitCommand(state.integrationPath,['rev-parse','--absolute-git-dir'])).trim();
    assert.equal((await readFile(path.join(gitDir,'locked'),'utf8')).trim(),reason);
    assert.equal(await readFile(path.join(state.integrationPath,'draft.txt'),'utf8'),'original work');
    return;
  }
  const whileLocked=await Promise.race([update,new Promise(resolve=>setTimeout(()=>resolve('waiting'),250))]);
  assert.equal(whileLocked,'waiting',whileLocked?.error?.message);
  assert.equal(await readFile(path.join(state.integrationPath,'draft.txt'),'utf8'),'original work');
  await lock.release();
  assert.deepEqual((await update).value,{conflicts:[]});
  assert.equal(await readFile(path.join(state.integrationPath,'fresh.txt'),'utf8'),'new snapshot');
});

test('recursive managers keep workspaces outside disposable parent checkouts',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'recursive-storage-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const parent=createGitWorkspaceManager({projectRoot}),state=await parent.prepare('parent');
  const child=createGitWorkspaceManager({projectRoot:state.integrationPath}),nested=await child.prepare('child');
  assert.ok(!nested.integrationPath.startsWith(state.integrationPath+path.sep),'parent refresh must not move descendant workspaces');
  assert.ok(nested.integrationPath.startsWith(path.join(projectRoot,'备用/IDE分支/工作区')+path.sep));
  await writeFile(path.join(nested.integrationPath,'child-draft.txt'),'independent retained work');
  await parent.syncIntegration(state.integrationPath,state.snapshotCommit);
  assert.equal(await readFile(path.join(nested.integrationPath,'child-draft.txt'),'utf8'),'independent retained work');
  assert.equal(await child.head(nested.integrationPath),nested.snapshotCommit);
});

test('run cleanup preserves an explicitly retained worker and removes disposable integration',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'cleanup-retained-worker-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const workspace=createGitWorkspaceManager({projectRoot}),state=await workspace.prepare('retained-worker');
  const workerPath=await workspace.createWorker('retained-worker','node',state.snapshotCommit);
  await writeFile(path.join(workerPath,'draft.md'),'unsaved but useful worker result');
  await workspace.cleanup({...state,runId:'retained-worker',preserveWorkspaces:[workerPath]});
  assert.equal(await readFile(path.join(workerPath,'draft.md'),'utf8'),'unsaved but useful worker result');
  await assert.rejects(stat(state.integrationPath),{code:'ENOENT'});
  assert.ok((await stat(path.dirname(workerPath))).isDirectory(),'run parent remains with the preserved worker');
});

test('insufficient checkout space fails before replacing a retained candidate',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'checkout-space-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const workspace=createGitWorkspaceManager({projectRoot}),state=await workspace.prepare('original');
  await writeFile(path.join(state.integrationPath,'saved.txt'),'must survive low space');
  t.mock.method(fs,'statfs',async()=>({bavail:0,bsize:4096}));
  await assert.rejects(workspace.syncIntegration(state.integrationPath,state.snapshotCommit),e=>e.code==='ENOSPC'&&e.stage==='workspace-checkout'&&e.workspacePath===state.integrationPath);
  assert.equal(await readFile(path.join(state.integrationPath,'saved.txt'),'utf8'),'must survive low space');
});

test('a fresh manager checkpoints a retained worker before any new workspace prepare',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'retained-index-project-'));
  const legacy=await mkdtemp(path.join(os.tmpdir(),'retained-index-legacy-'));
  t.after(async()=>{await rm(projectRoot,{recursive:true,force:true});await rm(legacy,{recursive:true,force:true});});
  const old=createGitWorkspaceManager({projectRoot,tempRoot:legacy});
  const state=await old.prepare('retained');
  const worker=await old.createWorker('retained','node',state.snapshotCommit);
  await writeFile(path.join(worker,'result.txt'),'retained result');
  const before=await gitCommand(worker,['status','--porcelain']);
  // This is the restart/resume path: commit the existing candidate before
  // prepare has ever created this release's reserve directory.
  const fresh=createGitWorkspaceManager({projectRoot});
  const commit=await fresh.commit(worker,'delegation checkpoint',state.snapshotCommit);
  assert.equal(await fresh.readVersion(worker,commit,'result.txt'),'retained result');
  assert.equal(await gitCommand(worker,['status','--porcelain']),before,'private commit must not stage or discard worker changes');
});

test('a fresh manager integrates a retained product without assuming its private index directory exists',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'retained-integration-project-'));
  const legacy=await mkdtemp(path.join(os.tmpdir(),'retained-integration-legacy-'));
  t.after(async()=>{await rm(projectRoot,{recursive:true,force:true});await rm(legacy,{recursive:true,force:true});});
  const old=createGitWorkspaceManager({projectRoot,tempRoot:legacy});
  const state=await old.prepare('retained'),worker=await old.createWorker('retained','node',state.snapshotCommit);
  await writeFile(path.join(worker,'product.txt'),'saved product');
  await mkdir(path.join(worker,'.task-tree-runs'));await writeFile(path.join(worker,'.task-tree-runs','00000000-0000-0000-0000-000000000001.json'),'{}');
  await gitCommand(worker,['add','-f','.']);
  await gitCommand(worker,['-c','user.name=Test','-c','user.email=test@local','commit','-qm','old mixed product']);
  const commit=await old.head(worker),fresh=createGitWorkspaceManager({projectRoot});
  await fresh.integrate(state.integrationPath,commit,state.snapshotCommit);
  assert.equal(await readFile(path.join(state.integrationPath,'product.txt'),'utf8'),'saved product');
  await assert.rejects(readFile(path.join(state.integrationPath,'.task-tree-runs','00000000-0000-0000-0000-000000000001.json')),{code:'ENOENT'});
});

test('review preview stops spawning per-file diffs after overflow while retaining every deferred path',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'review-preview-frontier-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const workspace=createGitWorkspaceManager({projectRoot});
  const state=await workspace.prepare('preview-frontier');
  const names=Array.from({length:180},(_,i)=>`part-${String(i).padStart(3,'0')}.txt`);
  try{
    await Promise.all(names.map(name=>writeFile(path.join(state.integrationPath,name),'verified-content\n'.repeat(1100))));
    const commit=await workspace.commit(state.integrationPath,'preview fixture',state.snapshotCommit);
    await gitCommand(state.integrationPath,['update-ref','HEAD',commit]);
    const samples=[];workspace.setTimingObserver(sample=>samples.push(sample));
    const summary=await workspace.summarize(state.integrationPath,state.snapshotCommit,{forReview:true});
    const previews=(summary.patchPreview.match(/^diff --git /gm)||[]).length;
    const fileDiffs=samples.filter(s=>s.args.includes('--unified=2')).length;
    assert.ok(previews>0);
    assert.equal(summary.changedFiles.length,names.length);
    assert.equal(summary.deferredEvidence.files.length+previews,names.length);
    assert.ok(summary.deferredEvidence.files.includes(names.at(-1)));
    assert.ok(fileDiffs<=previews+1,`preview has ${previews} files but spawned ${fileDiffs} per-file diffs`);
    const baselinePaths=samples.filter(s=>s.args.includes('ls-tree')).flatMap(s=>s.args.slice(s.args.indexOf('--')+1));
    assert.ok(baselinePaths.length<=64,`preview overflow must stop baseline lookup too, inspected ${baselinePaths.length} paths`);
    assert.ok(samples.find(s=>s.args.includes('--stat'))?.args.includes('--no-renames'), 'summary statistics must avoid global rename matching');
    console.log(JSON.stringify({case:'preview-frontier',changedFiles:summary.changedFiles.length,previews,baselinePaths:baselinePaths.length,fileDiffs}));
    assert.equal(await workspace.readVersion(state.integrationPath,commit,names.at(-1)),'verified-content\n'.repeat(1100));
  }finally{await workspace.cleanup({...state,runId:'preview-frontier'});}
});

for(const objectFormat of ['sha1','sha256'])test(`acceptance batches baseline metadata without launching Git once per unchanged live file (${objectFormat})`,async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'accept-baseline-batch-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  await gitCommand(projectRoot,['init','-q',`--object-format=${objectFormat}`]);
  const names=Array.from({length:40},(_,i)=>`file-${String(i).padStart(3,'0')}.txt`);
  names.push('中文 [literal]\nfile.txt','binary.bin');
  await Promise.all(names.map(name=>writeFile(path.join(projectRoot,name),name==='binary.bin'?Buffer.from([0,1,255,2]):`base ${name}\n`)));
  const workspace=createGitWorkspaceManager({projectRoot});
  const state=await workspace.prepare('accept-baseline-batch');
  try{
    await Promise.all(names.map(name=>writeFile(path.join(state.integrationPath,name),name==='binary.bin'?Buffer.from([0,3,254,4]):`candidate ${name}\n`)));
    const commit=await workspace.commit(state.integrationPath,'batch candidate',state.snapshotCommit);
    await gitCommand(state.integrationPath,['update-ref','HEAD',commit]);
    const samples=[];workspace.setTimingObserver(sample=>samples.push(sample));
    const result=await workspace.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:names});
    assert.deepEqual([...result.appliedFiles].sort(),[...names].sort());
    for(const name of names)assert.deepEqual(await readFile(path.join(projectRoot,name)),await readFile(path.join(state.integrationPath,name)));
    const baselineCalls=samples.filter(s=>s.args.includes('ls-tree')||s.args[0]==='show');
    assert.ok(baselineCalls.length<=3,`42 ordinary files must not need ${baselineCalls.length} baseline Git processes`);
    console.log(JSON.stringify({case:'acceptance-baseline',objectFormat,files:names.length,baselineCalls:baselineCalls.length}));
  }finally{await workspace.cleanup({...state,runId:'accept-baseline-batch'});}
});

test('final-review evidence bounds inline diffs and references logs and large datasets on demand',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'review-evidence-budget-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  await mkdir(path.join(projectRoot,'.task-tree-runs'),{recursive:true});
  await mkdir(path.join(projectRoot,'data'),{recursive:true});
  await mkdir(path.join(projectRoot,'src'),{recursive:true});
  await writeFile(path.join(projectRoot,'.task-tree-runs/run.json'),'old run\n');
  await writeFile(path.join(projectRoot,'data/people.json'),JSON.stringify({records:Array.from({length:5000},(_,i)=>({id:i,note:`DATASET_PRIVATE_${i}`}))}));
  await writeFile(path.join(projectRoot,'src/app.js'),'export const value = "old";\n');
  const workspace=createGitWorkspaceManager({projectRoot});
  const prepared=await workspace.prepare('review-evidence-budget');
  const worker=await workspace.createWorker('review-evidence-budget','worker',prepared.snapshotCommit);
  try {
    await writeFile(path.join(worker,'.task-tree-runs/run.json'),'RUN_TRACE_PRIVATE '.repeat(12000));
    await writeFile(path.join(worker,'data/people.json'),JSON.stringify({records:Array.from({length:5000},(_,i)=>({id:i,note:`DATASET_PRIVATE_CHANGED_${i}`}))}));
    await writeFile(path.join(worker,'src/app.js'),'export const value = "small-code-sentinel";\n');
    const commit=await workspace.commit(worker,'candidate');
    await workspace.integrate(prepared.integrationPath,commit,prepared.snapshotCommit);
    const summary=await workspace.summarize(prepared.integrationPath,prepared.snapshotCommit,{forReview:true});
    const evidence=reviewEvidence(summary);
    assert.ok(summary.patchPreview.includes('small-code-sentinel'));
    assert.ok(!summary.patchPreview.includes('RUN_TRACE_PRIVATE'));
    assert.ok(!summary.patchPreview.includes('DATASET_PRIVATE_CHANGED'));
    assert.ok(summary.deferredEvidence.files.includes('.task-tree-runs/run.json'));
    assert.ok(summary.deferredEvidence.files.includes('data/people.json'));
    assert.match(evidence,/\.task-tree-runs\/run\.json/);
    assert.match(evidence,/data\/people\.json/);
    assert.ok(!evidence.includes('RUN_TRACE_PRIVATE'));
    assert.ok(!evidence.includes('DATASET_PRIVATE_CHANGED'));
  } finally {
    await workspace.removeWorker(worker);
    await workspace.cleanup({...prepared,runId:'review-evidence-budget'});
  }
});

test('failed git worktree creation removes its incomplete checkout and stale registration',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'failed-worktree-cleanup-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'failed-worktree-temp-'));
  t.after(()=>Promise.all([projectRoot,tempRoot].map(root=>rm(root,{recursive:true,force:true}))));
  const workspace=createGitWorkspaceManager({projectRoot,tempRoot});
  const prepared=await workspace.prepare('failed-add');
  const workerPath=path.join(prepared.runDir,'worker-invalid');
  await assert.rejects(workspace.createWorker('failed-add','invalid','not-a-commit'));
  await assert.rejects(stat(workerPath),{code:'ENOENT'});
  const registered=await gitCommand(projectRoot,['worktree','list','--porcelain']);
  assert.ok(!registered.includes(workerPath));
  await workspace.cleanup({...prepared,runId:'failed-add'});
});

test('failed persistent worker can reopen its dirty Git worktree without resetting saved files', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'persistent-worker-retry-project-'));
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'persistent-worker-retry-state-'));
  t.after(() => Promise.all([projectRoot, tempRoot].map(root => rm(root, { recursive: true, force: true }))));
  await writeFile(path.join(projectRoot, 'result.txt'), 'base\n');
  await gitCommand(projectRoot, ['init', '-q']);
  await gitCommand(projectRoot, ['add', 'result.txt']);
  await gitCommand(projectRoot, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base']);

  const workspace = createGitWorkspaceManager({ projectRoot, tempRoot });
  const prepared = await workspace.prepare('persistent-worker-retry');
  const contextKey = 'retry-context';
  const workerPath = await workspace.createWorker('persistent-worker-retry', 'task-a', prepared.snapshotCommit, {
    contextKey,
    persistentContext: true
  });
  await writeFile(path.join(workerPath, 'result.txt'), 'partial saved work\n');
  await workspace.removeWorker(workerPath, { preserveContext: true, contextKey });

  const resumedPath = await workspace.resumePersistentWorker(contextKey);
  assert.equal(resumedPath, workerPath);
  await workspace.resumeWorker(resumedPath, { contextKey });
  assert.equal(await readFile(path.join(resumedPath, 'result.txt'), 'utf8'), 'partial saved work\n');
  await workspace.removeWorker(resumedPath, { preserveContext: true, contextKey });
  await workspace.cleanup({ ...prepared, runId: 'persistent-worker-retry' });
});

test('serialized input receipts survive temporary worktree cleanup and manager reconstruction without entering Git',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'persistent-input-recovery-'));
  const taskTemp=await mkdtemp(path.join(os.tmpdir(),'input-worker-temp-'));
  const nextTemp=await mkdtemp(path.join(os.tmpdir(),'input-worker-next-'));
  t.after(()=>Promise.all([projectRoot,taskTemp,nextTemp].map(root=>rm(root,{recursive:true,force:true}))));
  await writeFile(path.join(projectRoot,'.gitignore'),'.task-tree-runs/\n');
  const source=path.join(taskTemp,'worker');await mkdir(source);
  await writeFile(path.join(source,'input.txt'),'persistent input');
  await writeFile(path.join(source,'.task-tree-review-inputs.json'),JSON.stringify({schema:1,paths:['input.txt']}));
  const first=createGitWorkspaceManager({projectRoot,tempRoot:taskTemp});
  const receipt=JSON.parse(JSON.stringify(await first.captureReviewInputs(source)));
  assert.equal(path.dirname(path.dirname(receipt.manifestPath)),path.join(projectRoot,'.task-tree-runs/review-inputs'));
  await rm(taskTemp,{recursive:true,force:true});
  const rebuilt=createGitWorkspaceManager({projectRoot,tempRoot:nextTemp});
  const state=await rebuilt.prepare('recovered-inputs');
  try {
    const inventory=await gitCommand(state.integrationPath,['ls-files','-z']);
    assert.ok(!inventory.includes('.task-tree-runs/review-inputs/'));
    const candidate=await rebuilt.createWorker('recovered-inputs','candidate',state.snapshotCommit);
    try {
      await rebuilt.materializeReviewInputs(candidate,[receipt],{register:true});
      assert.equal(await readFile(path.join(candidate,'input.txt'),'utf8'),'persistent input');
      const again=createGitWorkspaceManager({projectRoot,tempRoot:nextTemp});
      assert.deepEqual((await again.inspectChanges(candidate,state.snapshotCommit)).changedFiles,[]);
      const descendant=await again.captureReviewInputs(candidate);
      assert.ok(descendant.supersedes.includes(receipt.manifestPath));
      await again.releaseReviewInputs([descendant]);
    } finally {await rebuilt.removeWorker(candidate);}
    await rebuilt.releaseReviewInputs([receipt]);
  }finally{await rebuilt.cleanup({...state,runId:'recovered-inputs'});}
});

test('a large inherited input handoff points to the complete workspace state instead of sending it to every model request',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'bounded-input-handoff-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const source=path.join(projectRoot,'source');await mkdir(source);
  await writeFile(path.join(source,'real.txt'),'restored bytes');
  await writeFile(path.join(source,'facts.txt'),'incoming version');
  const workspace=createGitWorkspaceManager({projectRoot});
  const receipt=await workspace.captureReviewInputs(source,{paths:['real.txt','facts.txt']});
  const receipts=[receipt,...Array.from({length:101},(_,i)=>({sourceRoot:`/branch/${i}`,registered:true,
    paths:[`data/${i}/${'prior-source-path-'.repeat(40)}.txt`],fileCount:0}))];
  const state=await workspace.prepare('bounded-handoff');
  try{
    const candidate=await workspace.createWorker('bounded-handoff','candidate',state.snapshotCommit);
    try{
      await writeFile(path.join(candidate,'facts.txt'),'retained version');
      const overlay=await workspace.materializeReviewInputs(candidate,receipts);
      assert.equal(await readFile(path.join(candidate,'real.txt'),'utf8'),'restored bytes');
      assert.equal(await readFile(path.join(candidate,'facts.txt'),'utf8'),'retained version');
      assert.match(overlay.prompt,/102/);
      assert.match(overlay.prompt,/facts\.txt/);
      assert.match(overlay.prompt,/\.task-tree-review-input-state\.json/);
      const compactBytes=Buffer.byteLength(overlay.prompt);
      const legacySourceBytes=Buffer.byteLength(receipts.map(r=>`已登记：${r.sourceRoot}；路径：${r.paths.join(', ')}；快照文件数：${r.fileCount}`).join('\n'));
      assert.ok(compactBytes<3000,`prompt bytes: ${compactBytes}`);
      t.diagnostic(`102 receipts: former per-source lines ${legacySourceBytes} bytes; new complete brief ${compactBytes} bytes`);
      const index=await readFile(path.join(candidate,'.task-tree-review-input-state.json'),'utf8');
      assert.match(index,/\n\s+"path": "facts.txt"/);
      const persisted=JSON.parse(index);
      assert.deepEqual(persisted.parents,receipts);
      assert.deepEqual(persisted.conflicts,[{path:'facts.txt',kind:'candidate',manifestPaths:[receipt.manifestPath]}]);
      assert.equal((await workspace.inspectChanges(candidate,state.snapshotCommit)).changedFiles.includes('.task-tree-review-input-state.json'),false);
    }finally{await workspace.removeWorker(candidate);}
  }finally{await workspace.cleanup({...state,runId:'bounded-handoff'});}
});

test('input snapshot cleanup is explicit and refuses paths outside its project-owned snapshot directory',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'snapshot-cleanup-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const workspace=createGitWorkspaceManager({projectRoot});
  await writeFile(path.join(projectRoot,'input.txt'),'preserve original');
  await writeFile(path.join(projectRoot,'.task-tree-review-inputs.json'),JSON.stringify({schema:1,paths:['input.txt']}));
  const receipt=await workspace.captureReviewInputs(projectRoot);
  assert.equal((await stat(receipt.manifestPath)).isFile(),true);
  await assert.rejects(workspace.releaseReviewInputs([{snapshotRoot:projectRoot}]),{code:'REVIEW_INPUT_PATH_INVALID'});
  assert.equal(await readFile(path.join(projectRoot,'input.txt'),'utf8'),'preserve original');
  await workspace.releaseReviewInputs([receipt]);
  await assert.rejects(readFile(receipt.manifestPath),{code:'ENOENT'});
  assert.equal(await readFile(path.join(projectRoot,'input.txt'),'utf8'),'preserve original');
});

test('a child input snapshot supersedes its inherited baseline without hiding conflicting sibling inputs',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'snapshot-lineage-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  // Materialization distinguishes Git products from non-Git input snapshots.
  // Give this lineage fixture the same repository boundary as real candidates.
  await gitCommand(projectRoot,['init','-q']);
  await gitCommand(projectRoot,['-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-m','initial']);
  const workspace=createGitWorkspaceManager({projectRoot});
  await mkdir(path.join(projectRoot,'parent'));
  const parent=path.join(projectRoot,'parent');
  await writeFile(path.join(parent,'input.txt'),'parent version');
  await writeFile(path.join(parent,'.task-tree-review-inputs.json'),JSON.stringify({schema:1,paths:['input.txt']}));
  const baseline=await workspace.captureReviewInputs(parent);
  const snapshots=[];
  for(const name of ['a','b']){
    const child=path.join(projectRoot,name);await mkdir(child);
    await workspace.materializeReviewInputs(child,[baseline],{register:true});
    await chmod(path.join(child,'input.txt'),0o644);
    await writeFile(path.join(child,'input.txt'),`${name} version`);
    snapshots.push(await workspace.captureReviewInputs(child));
  }
  const candidate=path.join(projectRoot,'review');await mkdir(candidate);
  await workspace.materializeReviewInputs(candidate,[baseline,snapshots[0]]);
  assert.equal(await readFile(path.join(candidate,'input.txt'),'utf8'),'a version');
  const other=path.join(projectRoot,'other-review');await mkdir(other);
  const conflicts=await workspace.materializeReviewInputs(other,[baseline,...snapshots]);
  assert.deepEqual(conflicts.conflicts.map(item=>item.path),['input.txt']);
  await assert.rejects(readFile(path.join(other,'input.txt')),{code:'ENOENT'});
  await workspace.releaseReviewInputs([baseline,...snapshots]);
});

test('project snapshot carries both paths of a staged tree rename without resurrecting its source',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'snapshot-tree-rename-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  await writeFile(path.join(projectRoot,'old.md'),'# 已迁移的树\n');
  await gitCommand(projectRoot,['init','-q']);
  await gitCommand(projectRoot,['add','.']);
  await gitCommand(projectRoot,['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','initial']);
  await writeFile(path.join(projectRoot,'new.md'),'# 已迁移的树\n');
  await rm(path.join(projectRoot,'old.md'));
  await gitCommand(projectRoot,['add','-A']);
  const workspace=createGitWorkspaceManager({projectRoot});
  const state=await workspace.prepare('renamed-snapshot');
  try {
    await assert.rejects(readFile(path.join(state.integrationPath,'old.md')),{code:'ENOENT'});
    assert.equal(await readFile(path.join(state.integrationPath,'new.md'),'utf8'),'# 已迁移的树\n');
  } finally {await workspace.cleanup({...state,runId:'renamed-snapshot'});}
});

test('ignored subtree artifacts survive snapshot, worker commit, integration and delivery', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'ignored-subtree-delivery-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  await writeFile(path.join(projectRoot, '.gitignore'), 'subtrees/\n');
  await writeFile(path.join(projectRoot, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 主树\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await mkdir(path.join(projectRoot, 'subtrees'));
  await writeFile(path.join(projectRoot, 'subtrees', 'existing.md'), '# 已有子树\n');
  const workspace = createGitWorkspaceManager({ projectRoot });
  const prepared = await workspace.prepare('ignored-subtrees');
  const worker = await workspace.createWorker('ignored-subtrees', 'worker', prepared.snapshotCommit);
  try {
    assert.equal(await readFile(path.join(worker, 'subtrees', 'existing.md'), 'utf8'), '# 已有子树\n');
    const subtree = '# LLM Task Graph\n## PROOT - 人物树\n- Problem: 记录人物\n# GraphState\n- Current: PROOT\n- Next: PROOT\n# Edges\n';
    await writeFile(path.join(worker, 'subtrees', 'people-tree.md'), subtree);
    await writeFile(path.join(worker, 'subtrees', 'people-tree.task.json'), '{"nodeId":"PROOT"}\n');
    await writeFile(path.join(worker, 'subtrees', '.env'), 'not a tree artifact\n');
    await writeFile(path.join(worker, 'subtrees', 'scratch.tmp'), 'not a tree artifact\n');
    const inspected = await workspace.inspectChanges(worker, prepared.snapshotCommit);
    assert.deepEqual(inspected.changedFiles, ['subtrees/people-tree.md', 'subtrees/people-tree.task.json']);
    const commit = await workspace.commit(worker, 'new folded subtree', prepared.snapshotCommit);
    assert.deepEqual((await workspace.integrate(prepared.integrationPath, commit, prepared.snapshotCommit)).conflicts, []);
    const receipt = await workspace.accept({ integrationPath: prepared.integrationPath, snapshotCommit: prepared.snapshotCommit, changedFiles: inspected.changedFiles });
    assert.deepEqual(receipt.appliedFiles, inspected.changedFiles);
    assert.equal(await readFile(path.join(projectRoot, 'subtrees', 'people-tree.md'), 'utf8'), subtree);
    assert.equal(await readFile(path.join(projectRoot, 'subtrees', 'people-tree.task.json'), 'utf8'), '{"nodeId":"PROOT"}\n');
    await assert.rejects(readFile(path.join(projectRoot, 'subtrees', '.env')), { code: 'ENOENT' });
    await assert.rejects(readFile(path.join(projectRoot, 'subtrees', 'scratch.tmp')), { code: 'ENOENT' });
  } finally {
    await workspace.removeWorker(worker);
    await workspace.cleanup({ ...prepared, runId: 'ignored-subtrees' });
  }
});

test('large worker file inventories are staged, reviewed and delivered without oversized argv', { timeout: 240000 }, async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'large-path-list-delivery-'));
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'large-path-list-state-'));
  t.after(() => Promise.all([projectRoot, tempRoot].map(root => rm(root, { recursive: true, force: true }))));
  const workspace = createGitWorkspaceManager({ projectRoot, tempRoot });
  const state = await workspace.prepare('large-path-list');
  const worker = await workspace.createWorker('large-path-list', 'worker', state.snapshotCommit);
  const count = 8500;
  try {
    await Promise.all(Array.from({ length: count }, async (_, index) => {
      const file = path.join(worker, 'bulk', `segment-${String(index % 80).padStart(3, '0')}`, `worker-output-${String(index).padStart(5, '0')}-${'x'.repeat(96)}.txt`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `${index}\n`);
    }));
    const inspected = await workspace.inspectChanges(worker, state.snapshotCommit);
    assert.equal(inspected.changedFiles.length, count);
    const commit = await workspace.commit(worker, 'large candidate', state.snapshotCommit);
    await workspace.integrate(state.integrationPath, commit, state.snapshotCommit);
    const summary = await workspace.summarize(state.integrationPath, state.snapshotCommit, { forReview: true, deferFiles: inspected.changedFiles });
    assert.equal(summary.changedFiles.length, count);
    assert.equal(summary.deferredEvidence.files.length, count);
    assert.equal(await readFile(path.join(state.integrationPath, 'bulk', 'segment-000', `worker-output-00000-${'x'.repeat(96)}.txt`), 'utf8'), '0\n');
    const receipt = await workspace.accept({ integrationPath: state.integrationPath, snapshotCommit: state.snapshotCommit, changedFiles: inspected.changedFiles });
    assert.equal(receipt.appliedFiles.length, count);
    assert.equal(await readFile(path.join(projectRoot, 'bulk', 'segment-000', `worker-output-00000-${'x'.repeat(96)}.txt`), 'utf8'), '0\n');
  } finally {
    await workspace.removeWorker(worker);
    await workspace.cleanup({ ...state, runId: 'large-path-list' });
  }
});

test('enumerated paths are literal and cannot stage host-owned files through Git magic', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'literal-path-delivery-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot });
  const state = await workspace.prepare('literal-paths');
  const worker = await workspace.createWorker('literal-paths', 'worker', state.snapshotCommit);
  const files = [':(glob)*', 'literal[1].txt', '-leading.txt', 'line\nbreak.txt'];
  try {
    for (const file of files) await writeFile(path.join(worker, file), `artifact: ${file}\n`);
    await writeFile(path.join(worker, '.task-tree-direct-state.json'), 'candidate must not own chat\n');
    const commit = await workspace.commit(worker, 'literal artifacts', state.snapshotCommit);
    const changed = (await gitCommand(worker, ['diff', '--name-only', '--no-renames', '-z', state.snapshotCommit, commit])).split('\0').filter(Boolean);
    assert.deepEqual(changed.sort(), [...files].sort());
    await workspace.integrate(state.integrationPath, commit, state.snapshotCommit);
    const receipt = await workspace.accept({ integrationPath: state.integrationPath, snapshotCommit: state.snapshotCommit, changedFiles: files });
    assert.deepEqual(receipt.appliedFiles.sort(), [...files].sort());
    for (const file of files) assert.equal(await readFile(path.join(projectRoot, file), 'utf8'), `artifact: ${file}\n`);
    await assert.rejects(stat(path.join(projectRoot, '.task-tree-direct-state.json')), { code: 'ENOENT' });
  } finally {
    await workspace.removeWorker(worker);
    await workspace.cleanup({ ...state, runId: 'literal-paths' });
  }
});

test('final patch excludes host state even when a validator commits it', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'filtered-final-patch-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot });
  const state = await workspace.prepare('filtered-final-patch');
  const worker = await workspace.createWorker('filtered-final-patch', 'worker', state.snapshotCommit);
  try {
    await writeFile(path.join(worker, 'result.txt'), 'artifact\n');
    const commit = await workspace.commit(worker, 'artifact', state.snapshotCommit);
    await workspace.integrate(state.integrationPath, commit, state.snapshotCommit);
    const receipt = await workspace.accept({ integrationPath: state.integrationPath, snapshotCommit: state.snapshotCommit, changedFiles: ['result.txt'],
      validateCandidate: async candidate => {
        await writeFile(path.join(candidate, '.task-tree-direct-state.json'), 'excluded validator state\n');
        await gitCommand(candidate, ['add', '.']);
        await gitCommand(candidate, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'validator side effect']);
      }
    });
    assert.deepEqual(receipt.appliedFiles, ['result.txt']);
    assert.equal(await readFile(path.join(projectRoot, 'result.txt'), 'utf8'), 'artifact\n');
    await assert.rejects(stat(path.join(projectRoot, '.task-tree-direct-state.json')), { code: 'ENOENT' });
  } finally {
    await workspace.removeWorker(worker);
    await workspace.cleanup({ ...state, runId: 'filtered-final-patch' });
  }
});

test('closed successful child has no input failure without payload while real unsent payload still fails',async()=>{
  for(const input of [undefined,null,'',Buffer.alloc(0),Buffer.from('must reach child')]){
    const child=spawn(process.execPath,['-e','setTimeout(()=>process.exit(0),25)']);
    child.stdout.resume();child.stderr.resume();
    const closed=once(child,'close');child.stdin.destroy();
    const error=await writeGitInput(child,input);
    await closed;assert.equal(child.exitCode,0);
    if(input?.length)assert.equal(error?.code,'ERR_STREAM_DESTROYED','actual unsent data must remain a delivery failure');
    else assert.equal(error,null,'closing an empty pipe cannot invalidate a successful command');
  }
});

test('early Git exit with large stdin rejects without an unhandled pipe error', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'git-stdin-early-exit-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const invoke of [() => gitCommand(cwd, ['not-a-real-git-command'], { input: Buffer.alloc(4 * 1024 * 1024) }),
    () => gitCommandToFile(cwd, ['not-a-real-git-command'], path.join(cwd, 'out.patch'), { input: Buffer.alloc(4 * 1024 * 1024) })]) {
    await assert.rejects(invoke, error => error.message.includes('git not-a-real-git-command 失败') && error.code === 1);
  }
});

test('Git failures preserve context when buffer-mode stderr and stdout are empty', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'empty-git-diagnostics-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const fakeBin = path.join(cwd, 'bin');
  await mkdir(fakeBin);
  const fakeGit = path.join(fakeBin, 'git');
  await writeFile(fakeGit, '#!/bin/sh\nexit 17\n');
  await chmod(fakeGit, 0o755);
  await assert.rejects(
    () => gitCommand(cwd, ['diff', '--binary', 'deadbeef'], {
      encoding: 'buffer', env: { PATH: `${fakeBin}:${process.env.PATH}` }
    }),
    error => {
      assert.match(error.message, /git diff 失败/);
      assert.match(error.message, new RegExp(`cwd=${cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      assert.match(error.message, /args=\["diff","--binary","deadbeef"\]/);
      assert.match(error.message, /Git 进程未返回诊断文本|process:/);
      assert.match(error.message, /exit=17/);
      assert.equal(error.cwd, cwd);
      assert.deepEqual(error.args, ['diff', '--binary', 'deadbeef']);
      return true;
    }
  );
});

test('Git diff failures never collapse to an empty diagnostic', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'empty-git-diff-diagnostics-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const fakeBin = path.join(cwd, 'bin');
  await mkdir(fakeBin);
  const fakeGit = path.join(fakeBin, 'git');
  await writeFile(fakeGit, '#!/bin/sh\nexit 23\n');
  await chmod(fakeGit, 0o755);
  await assert.rejects(
    () => gitCommandToFile(cwd, ['diff', '--binary', 'deadbeef'], path.join(cwd, 'out.patch'), { env: { PATH: `${fakeBin}:${process.env.PATH}` } }),
    error => {
      assert.match(error.message, /git diff 失败/);
      assert.match(error.message, /process: git exited with code 23/);
      assert.match(error.message, /exit=23/);
      return true;
    }
  );
});

test('accept publishes large Git objects without binary patch generation or changing the user index', { timeout: 60000 }, async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'git-stream-output-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot });
  const state = await workspace.prepare('stream-output');
  const userFile = path.join(projectRoot, 'user.txt');
  await writeFile(userFile, 'staged edit\n');
  await gitCommand(projectRoot, ['add', 'user.txt']);
  await writeFile(userFile, 'unstaged edit\n');
  const indexPath = path.resolve(projectRoot, (await gitCommand(projectRoot, ['rev-parse', '--git-path', 'index'])).trim());
  const originalIndex = await readFile(indexPath);
  const workerPath = await workspace.createWorker('stream-output', 'large-payload', state.snapshotCommit);
  const blob = randomBytes(52 * 1024 * 1024);
  try {
    await writeFile(path.join(workerPath, 'large.bin'), blob);
    const commit = await workspace.commit(workerPath, 'large binary', state.snapshotCommit);
    await workspace.integrate(state.integrationPath, commit, state.snapshotCommit);
    const samples = [];
    workspace.setTimingObserver(sample => samples.push(sample));
    const receipt = await workspace.accept({
      integrationPath: state.integrationPath,
      snapshotCommit: state.snapshotCommit,
      changedFiles: ['large.bin']
    });
    assert.deepEqual(receipt.appliedFiles, ['large.bin']);
    assert.deepEqual(await readFile(path.join(projectRoot, 'large.bin')), blob);
    assert.equal(await readFile(userFile,'utf8'), 'unstaged edit\n');
    assert.deepEqual(await readFile(indexPath), originalIndex);
    assert.equal(samples.filter(sample => sample.args.includes('--binary')).length, 0,
      'delivery must not encode the reviewed data as a Git binary patch');
  } finally {
    await workspace.removeWorker(workerPath);
    await workspace.cleanup({ ...state, runId: 'stream-output' });
  }
});

test('binary Git output streams to disk and reports its byte count', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'git-stream-output-file-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot });
  const state = await workspace.prepare('stream-output-file');
  const blob = Buffer.alloc(2 * 1024 * 1024, 0x5a);
  try {
    await writeFile(path.join(state.integrationPath, 'large.bin'), blob);
    const commit = await workspace.commit(state.integrationPath, 'large binary', state.snapshotCommit);
    const patchPath = path.join(state.runDir, 'large.patch');
    const result = await gitCommandToFile(state.integrationPath,
      ['diff', '--binary', state.snapshotCommit, commit, '--'], patchPath);
    assert.ok(result.bytes > 2 * 1024 * 1024);
    assert.equal((await stat(patchPath)).size, result.bytes);
  } finally {
    await workspace.cleanup({ ...state, runId: 'stream-output-file' });
  }
});

test('a dialogue atomic-save temporary file is excluded even if it disappears after inventory', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'snapshot-runtime-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const temporary = path.join(projectRoot, '.task-tree-direct-state.json.123.tmp');
  await writeFile(path.join(projectRoot, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 测试\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(temporary, 'atomic temporary state');
  const workspace = createGitWorkspaceManager({ projectRoot });
  workspace.setTimingObserver(async ({ command }) => { if (command === 'ls-files') await rm(temporary, { force: true }); });
  const state = await workspace.prepare('runtime-race');
  try { assert.equal(state.snapshotPaths, 1); }
  finally { await workspace.cleanup({ ...state, runId: 'runtime-race' }); }
});

test('worker artifacts merge freely but cannot overwrite the host-owned chat and unsent drafts', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'worker-full-project-write-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  await writeFile(path.join(projectRoot, '.gitignore'), [
    '.task-tree-direct-state.json', '.task-tree-dialogue-drafts.json', '.task-tree-runs/', '.task-tree-scopes/',
    '.task-tree-threads.json', '.task-tree-server.pid'
  ].join('\n') + '\n');
  await writeFile(path.join(projectRoot, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 写入\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(projectRoot, '.task-tree-direct-state.json'), '{"version":1}\n');
  await writeFile(path.join(projectRoot, '.task-tree-dialogue-drafts.json'), '{"draft":"用户未发送内容"}\n');
  await writeFile(path.join(projectRoot, '.task-tree-chat-queue.json'), '{"pending":"宿主排队消息"}\n');
  await mkdir(path.join(projectRoot, '.task-tree-runs'), { recursive: true });
  await writeFile(path.join(projectRoot, '.task-tree-runs', 'run.json'), '{"status":"queued"}\n');
  const workspace = createGitWorkspaceManager({ projectRoot, tempRoot: path.join(projectRoot, 'tmp') });
  const prepared = await workspace.prepare('full-project-write');
  const worker = await workspace.createWorker('full-project-write', 'worker', prepared.snapshotCommit);
  try {
    await writeFile(path.join(worker, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 已更新\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
    await writeFile(path.join(worker, '.task-tree-direct-state.json'), '{"version":2}\n');
    await writeFile(path.join(worker, '.task-tree-dialogue-drafts.json'), '{"draft":"旧分支内容"}\n');
    await writeFile(path.join(worker, '.task-tree-chat-queue.json'), '{"pending":"不可覆盖宿主"}\n');
    await writeFile(path.join(worker, '.task-tree-chat-queue.json.tmp'), '不可交付的临时队列\n');
    await writeFile(path.join(worker, '.task-tree-runs', 'run.json'), '{"status":"completed"}\n');
    await writeFile(path.join(worker, 'unplanned.txt'), '不在 writeSet 中也要保留\n');
    await writeFile(path.join(worker, '.task-tree-server.pid'), '瞬时文件不交付\n');
    const inspected = await workspace.inspectChanges(worker, prepared.snapshotCommit, ['only-planner-predicted.txt']);
    assert.deepEqual(inspected.changedFiles, ['.task-tree-runs/run.json', 'task-tree.md', 'unplanned.txt']);
    const commit = await workspace.commit(worker, 'worker full project result', prepared.snapshotCommit);
    const integrated = await workspace.integrate(prepared.integrationPath, commit, prepared.snapshotCommit);
    assert.deepEqual(integrated.conflicts, []);
    const receipt = await workspace.accept({
      integrationPath: prepared.integrationPath,
      snapshotCommit: prepared.snapshotCommit,
      changedFiles: inspected.changedFiles
    });
    assert.deepEqual(receipt.appliedFiles, inspected.changedFiles);
    assert.equal(await readFile(path.join(projectRoot, '.task-tree-direct-state.json'), 'utf8'), '{"version":1}\n');
    assert.equal(await readFile(path.join(projectRoot, '.task-tree-dialogue-drafts.json'), 'utf8'), '{"draft":"用户未发送内容"}\n');
    assert.equal(await readFile(path.join(projectRoot, '.task-tree-chat-queue.json'), 'utf8'), '{"pending":"宿主排队消息"}\n');
    await assert.rejects(readFile(path.join(projectRoot, '.task-tree-chat-queue.json.tmp')), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(projectRoot, '.task-tree-runs', 'run.json'), 'utf8'), '{"status":"completed"}\n');
    assert.match(await readFile(path.join(projectRoot, 'task-tree.md'), 'utf8'), /已更新/);
    assert.equal(await readFile(path.join(projectRoot, 'unplanned.txt'), 'utf8'), '不在 writeSet 中也要保留\n');
    await assert.rejects(readFile(path.join(projectRoot, '.task-tree-server.pid')), { code: 'ENOENT' });
  } finally {
    await workspace.removeWorker(worker);
    await workspace.cleanup({ ...prepared, runId: 'full-project-write' });
  }
});

test('new ignored documents under docs/evidence are detected and delivered from a worker', async t => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'ignored-evidence-delivery-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  await writeFile(path.join(projectRoot, '.gitignore'), 'evidence/\n');
  await writeFile(path.join(projectRoot, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 证据交付\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const workspace = createGitWorkspaceManager({ projectRoot });
  const prepared = await workspace.prepare('ignored-evidence-delivery');
  const worker = await workspace.createWorker('ignored-evidence-delivery', 'research', prepared.snapshotCommit);
  const pdf = Buffer.from('%PDF-1.4\nsource paper\n');
  const relative = 'docs/evidence/sigir-2005-carvalho-cohen.pdf';
  try {
    await mkdir(path.dirname(path.join(worker, relative)), { recursive: true });
    await writeFile(path.join(worker, relative), pdf);
    const changes = await workspace.inspectChanges(worker, prepared.snapshotCommit);
    assert.ok(changes.changedFiles.includes(relative), 'target evidence path must be in the delivery inventory');
    const commit = await workspace.commit(worker, 'deliver cited source', prepared.snapshotCommit);
    await workspace.integrate(prepared.integrationPath, commit, prepared.snapshotCommit);
    const accepted = await workspace.accept({ integrationPath: prepared.integrationPath,
      snapshotCommit: prepared.snapshotCommit, changedFiles: changes.changedFiles });
    assert.ok(accepted.appliedFiles.includes(relative));
    assert.deepEqual(await readFile(path.join(projectRoot, relative)), pdf);
  } finally {
    await workspace.removeWorker(worker);
    await workspace.cleanup({ ...prepared, runId: 'ignored-evidence-delivery' });
  }
});

test('tracked legacy chat is absent from new snapshots and an old candidate cannot roll it back at delivery',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'legacy-chat-delivery-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const state='.task-tree-direct-state.json';
  await writeFile(path.join(projectRoot,state),'old tracked messages\n');
  await gitCommand(projectRoot,['init','-q']);await gitCommand(projectRoot,['add','.']);
  await gitCommand(projectRoot,['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','legacy']);
  const workspace=createGitWorkspaceManager({projectRoot});
  const prepared=await workspace.prepare('legacy-chat');
  const worker=await workspace.createWorker('legacy-chat','old-candidate',prepared.snapshotCommit);
  try{
    await assert.rejects(readFile(path.join(worker,state)),{code:'ENOENT'});
    await writeFile(path.join(worker,state),'branch-owned obsolete history\n');
    await writeFile(path.join(worker,'result.txt'),'real artifact\n');
    // Simulate a candidate made before host-owned files were filtered.
    await gitCommand(worker,['add','--',state,'result.txt']);
    await gitCommand(worker,['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','old candidate']);
    const commit=(await gitCommand(worker,['rev-parse','HEAD'])).trim();
    await workspace.integrate(prepared.integrationPath,commit,prepared.snapshotCommit);
    await writeFile(path.join(projectRoot,state),'new live messages\n');
    const receipt=await workspace.accept({integrationPath:prepared.integrationPath,snapshotCommit:prepared.snapshotCommit,changedFiles:[state,'result.txt']});
    assert.deepEqual(receipt.appliedFiles,['result.txt']);
    assert.equal(await readFile(path.join(projectRoot,state),'utf8'),'new live messages\n');
    assert.equal(await readFile(path.join(projectRoot,'result.txt'),'utf8'),'real artifact\n');
  }finally{await workspace.removeWorker(worker);await workspace.cleanup({...prepared,runId:'legacy-chat'});}
});

test('worker snapshots exclude dialogue backups and maintenance even if tracked, while carrying project evidence',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'no-host-backup-snapshot-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  await gitCommand(projectRoot,['init']);
  await gitCommand(projectRoot,['config','user.email','test@example.com']);
  await gitCommand(projectRoot,['config','user.name','Test']);
  for(const dir of ['.task-tree-dialogue-backups','.task-tree-maintenance','docs/evidence'])await mkdir(path.join(projectRoot,dir),{recursive:true});
  for(const file of ['.task-tree-dialogue-backups/old.json','.task-tree-maintenance/old.json','docs/evidence/keep.txt'])await writeFile(path.join(projectRoot,file),'original');
  await gitCommand(projectRoot,['add','.']);await gitCommand(projectRoot,['commit','-m','legacy host state']);
  const workspace=createGitWorkspaceManager({projectRoot}),state=await workspace.prepare('backup-filter');
  const worker=await workspace.createWorker('backup-filter','worker',state.snapshotCommit);
  for(const dir of ['.task-tree-dialogue-backups','.task-tree-maintenance'])await assert.rejects(stat(path.join(worker,dir)),{code:'ENOENT'});
  assert.equal(await readFile(path.join(worker,'docs/evidence/keep.txt'),'utf8'),'original');
});


test('execution seed baseline includes only exact input paths and preserves dirty products, HEAD and user index',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'execution-seed-baseline-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const workspace=createGitWorkspaceManager({projectRoot}),state=await workspace.prepare('seed');
  const worker=await workspace.createWorker('seed','leaf',state.snapshotCommit);
  await mkdir(path.join(worker,'subtrees'));
  const report='subtrees/leaf.md',task='subtrees/leaf.task.json';
  await writeFile(path.join(worker,report),'host original placeholder');
  await writeFile(path.join(worker,task),'host original task');
  await writeFile(path.join(worker,'dirty-business.txt'),'retain unrelated worker product');
  await gitCommand(worker,['add','dirty-business.txt']);
  const beforeStatus=await gitCommand(worker,['status','--porcelain']);
  const beforeIndex=await gitCommand(worker,['ls-files','--stage']);
  const {commit:seeded}=await workspace.seedWorkerBaseline(worker,state.snapshotCommit,[report,task],{owner:'seed/leaf/baseline'});
  assert.equal(await workspace.readVersion(worker,seeded,report),'host original placeholder');
  assert.equal(await workspace.readVersion(worker,seeded,task),'host original task');
  await assert.rejects(workspace.readVersion(worker,seeded,'dirty-business.txt'));
  assert.equal(await workspace.head(worker),state.snapshotCommit);
  assert.equal(await gitCommand(worker,['status','--porcelain']),beforeStatus);
  assert.equal(await gitCommand(worker,['ls-files','--stage']),beforeIndex);
  await writeFile(path.join(worker,report),'completed worker report');
  const product=await workspace.commit(worker,'completed outputs',seeded);
  assert.equal(await workspace.readVersion(worker,product,'dirty-business.txt'),'retain unrelated worker product');
  assert.equal(await workspace.readVersion(worker,product,report),'completed worker report');
  const changed=(await gitCommand(worker,['diff','--name-only',seeded,product])).trim().split('\n');
  assert.deepEqual(changed,['dirty-business.txt',report]);
});

test('seven leaf baselines survive checkpoint replacement, native Git GC and handoff without Worker replay', async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'seed-durable-handoff-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  await writeFile(path.join(projectRoot,'original.txt'),'base');
  let workspace=createGitWorkspaceManager({projectRoot});
  const state=await workspace.prepare('nested');
  const leaves=await Promise.all(Array.from({length:7},async(_,index)=>{
    const id='parent.child.'+index;
    const cwd=await workspace.createWorker('nested',id,state.snapshotCommit,{contextKey:id});
    const input='host-'+index+'.txt',output='result-'+index+'.txt';
    await writeFile(path.join(cwd,input),'original input');
    const seeded=await workspace.seedWorkerBaseline(cwd,state.snapshotCommit,[input],{owner:'nested/'+id+'/baseline'});
    await writeFile(path.join(cwd,output),'saved result '+index);
    const checkpoint=await workspace.removeWorker(cwd,{preserveContext:true,checkpointOwner:'nested/'+id});
    return {id,input,output,seeded,checkpoint};
  }));
  for(const leaf of leaves)assert.equal((await workspace.compactContext(leaf.id,leaf.checkpoint.commit)).removed,true);
  await gitCommand(projectRoot,['-c','gc.reflogExpire=now','-c','gc.reflogExpireUnreachable=now','gc','--prune=now']);
  workspace=createGitWorkspaceManager({projectRoot});
  for(const leaf of leaves){
    const cwd=await workspace.resumePersistentWorker(leaf.id,{checkpointCommit:leaf.checkpoint.commit});
    const delivery=await workspace.captureWorkerDelivery(cwd,'recovered',leaf.seeded.commit,{owner:'nested/'+leaf.id+'/delivery'});
    assert.deepEqual(delivery.changedFiles,[leaf.output]);
    assert.deepEqual(await workspace.integrate(state.integrationPath,delivery.commit,delivery.baseCommit),{conflicts:[]});
    assert.equal(await readFile(path.join(state.integrationPath,leaf.output),'utf8'),'saved result '+leaf.id.split('.').at(-1));
    await assert.rejects(stat(path.join(state.integrationPath,leaf.input)),{code:'ENOENT'});
    assert.ok(leaf.seeded.ownerRef);
    await workspace.releaseCheckpoint(leaf.seeded);
    await assert.rejects(gitCommand(projectRoot,['rev-parse','--verify',leaf.seeded.ownerRef]));
    await workspace.removeWorker(cwd,{preserveContext:true});
  }
});
