import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmod,mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';

const checkpointRef=cwd=>`refs/task-tree/workspaces/${createHash('sha256').update(path.resolve(cwd)).digest('hex')}`;
async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'git-object-handoff-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const projectRoot=path.join(root,'project');await mkdir(projectRoot);
  const workspace=createGitWorkspaceManager({projectRoot}),state=await workspace.prepare('handoff');
  const worker=path.join(root,'independent-worker');
  await gitCommand(root,['clone','--no-local','-q',projectRoot,worker]);
  await gitCommand(worker,['checkout','--detach',state.snapshotCommit]);
  return {root,projectRoot,workspace,state,worker};
}

test('independent worker objects are imported before checkpoint pin and integration',async t=>{
  const {projectRoot,workspace,state,worker}=await fixture(t);
  const integration=path.join(path.dirname(worker),'independent-integration');
  await gitCommand(path.dirname(worker),['clone','--no-local','-q',projectRoot,integration]);
  await writeFile(path.join(worker,'result.txt'),'independent product');
  const tree=String(await gitCommand(worker,['rev-parse','HEAD^{tree}'])).trim();
  const unrelated=String(await gitCommand(worker,['-c','user.name=Fixture','-c','user.email=fixture@local',
    'commit-tree',tree,'-p',state.snapshotCommit,'-m','unrelated private branch'])).trim();
  await gitCommand(worker,['update-ref','refs/heads/private-unrelated',unrelated]);
  const before=await gitCommand(worker,['status','--porcelain']);
  const commit=await workspace.commit(worker,'worker product',state.snapshotCommit);
  assert.equal(await gitCommand(projectRoot,['cat-file','-t',commit]),'commit\n');
  assert.equal(await workspace.checkpointVersion(worker),commit);
  await assert.rejects(gitCommand(projectRoot,['cat-file','-e',unrelated]),'only the candidate ancestry is fetched');
  await assert.rejects(gitCommand(projectRoot,['rev-parse','--verify','refs/heads/private-unrelated']));
  await assert.rejects(gitCommand(integration,['cat-file','-e',commit]));
  await workspace.integrate(integration,commit,state.snapshotCommit);
  assert.equal(await readFile(path.join(integration,'result.txt'),'utf8'),'independent product');
  assert.equal(await gitCommand(worker,['status','--porcelain']),before,'private checkpoint preserves worker index and files');
});

test('linked worktrees share objects and never fetch during checkpoint or merge',async t=>{
  const {workspace,state}=await fixture(t);
  const worker=await workspace.createWorker('handoff','linked',state.snapshotCommit),timings=[];
  workspace.setTimingObserver(event=>timings.push(event));
  await writeFile(path.join(worker,'linked.txt'),'shared product');
  const commit=await workspace.commit(worker,'linked product',state.snapshotCommit);
  await workspace.integrate(state.integrationPath,commit,state.snapshotCommit);
  assert.equal(await readFile(path.join(state.integrationPath,'linked.txt'),'utf8'),'shared product');
  assert.equal(timings.filter(event=>event.args?.includes('fetch')).length,0);
});

test('an independent candidate imports its recorded comparison baseline before diff and product commit',async t=>{
  const {projectRoot,workspace,worker}=await fixture(t);
  await writeFile(path.join(projectRoot,'dependency.txt'),'inherited input');
  const next=await workspace.prepare('hidden-baseline');
  await assert.rejects(gitCommand(worker,['cat-file','-e',next.snapshotCommit]));
  await writeFile(path.join(worker,'dependency.txt'),'inherited input');
  // The inherited file belongs to the candidate's index, but its recorded
  // hidden snapshot commit is absent from this independent object database.
  await gitCommand(worker,['add','dependency.txt']);
  await writeFile(path.join(worker,'product.txt'),'retained candidate product');
  const before=await gitCommand(worker,['status','--porcelain']);
  const changes=await workspace.inspectChanges(worker,next.snapshotCommit);
  assert.deepEqual(changes.changedFiles,['product.txt']);
  const commit=await workspace.commit(worker,'deliver candidate',next.snapshotCommit);
  const consumer=await workspace.createWorker('hidden-baseline','consumer',commit);
  assert.equal(await readFile(path.join(consumer,'product.txt'),'utf8'),'retained candidate product');
  assert.equal(await readFile(path.join(consumer,'dependency.txt'),'utf8'),'inherited input');
  assert.equal(await gitCommand(worker,['status','--porcelain']),before);
});

test('an already committed independent worker publishes its unchanged HEAD before returning it',async t=>{
  const {projectRoot,workspace,worker}=await fixture(t);
  await writeFile(path.join(worker,'self-committed.txt'),'existing worker commit');
  await gitCommand(worker,['add','self-committed.txt']);
  await gitCommand(worker,['-c','user.name=Fixture','-c','user.email=fixture@local','commit','-qm','worker commit']);
  const head=await workspace.head(worker);
  assert.equal(await workspace.commit(worker,'no additional edits',head),head);
  assert.equal(await gitCommand(projectRoot,['cat-file','-t',head]),'commit\n');
  assert.equal(await workspace.checkpointVersion(worker),head);
});

test('independent integration is accepted, restored in place and refreshed transactionally',async t=>{
  const {root,projectRoot,workspace,state}=await fixture(t);
  const candidate=path.join(state.runDir,'independent-integration');
  await gitCommand(root,['clone','--no-local','-q',projectRoot,candidate]);
  await writeFile(path.join(candidate,'saved.txt'),'original independent candidate');
  await workspace.commitCandidateRepairs(candidate);
  const before=await gitCommand(candidate,['status','--porcelain']);
  const applied=await workspace.accept({integrationPath:candidate,snapshotCommit:state.snapshotCommit,changedFiles:['saved.txt']});
  assert.deepEqual(applied.appliedFiles,['saved.txt']);
  const fresh=createGitWorkspaceManager({projectRoot});
  assert.equal((await fresh.restoreWorkspace(candidate)).restored,false);
  assert.equal(await fresh.resumeWorker(candidate),candidate);
  assert.equal(await gitCommand(candidate,['status','--porcelain']),before);
  await writeFile(path.join(projectRoot,'new.txt'),'new upstream');
  const current=await fresh.prepare('new-upstream');
  const bin=path.join(root,'replacement-bin');await mkdir(bin);
  await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = add ]; then echo "fatal: simulated checkout failure" >&2; exit 128; fi\nexec /usr/bin/git "$@"\n');
  await chmod(path.join(bin,'git'),0o755);
  const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
  try{await assert.rejects(fresh.syncIntegration(candidate,current.snapshotCommit));}
  finally{process.env.PATH=prior;}
  assert.equal(await readFile(path.join(candidate,'saved.txt'),'utf8'),'original independent candidate');
  await fresh.syncIntegration(candidate,current.snapshotCommit);
  assert.equal(await readFile(path.join(candidate,'new.txt'),'utf8'),'new upstream');
  assert.equal(await readFile(path.join(candidate,'saved.txt'),'utf8'),'original independent candidate');
});

test('coordinator resumes a failed independent worker handoff without running the model again',async t=>{
  const {root,projectRoot}=await fixture(t);
  await writeFile(path.join(projectRoot,'task-tree.md'),'# LLM Task Graph\n## ROOT - 独立候选恢复\n- Problem: 保留原业务结果完成交付\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let models=0,worker;
  const bin=path.join(root,'coordinator-bin');await mkdir(bin);
  await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = fetch ]; then echo "fatal: interrupted object handoff" >&2; exit 128; fi\nexec /usr/bin/git "$@"\n');
  await chmod(path.join(bin,'git'),0o755);
  const prior=process.env.PATH;t.after(()=>{process.env.PATH=prior;});
  const startTurn=async options=>{
    models++;worker=options.cwd;
    const head=String(await gitCommand(worker,['rev-parse','HEAD'])).trim();
    const clone=path.join(root,'worker-git');
    await gitCommand(root,['clone','--no-local','-q',projectRoot,clone]);
    await gitCommand(clone,['fetch','--no-tags',projectRoot,head]);
    await gitCommand(clone,['checkout','--detach',head]);
    await rm(path.join(worker,'.git'));await rename(path.join(clone,'.git'),path.join(worker,'.git'));
    await writeFile(path.join(worker,'business.txt'),'completed once');
    process.env.PATH=bin+path.delimiter+prior;
    return {threadId:'saved-worker',turnId:'saved-turn',output:JSON.stringify({event:'completed',evidence:'business.txt',peerRequests:[]})};
  };
  const manager=createGitWorkspaceManager({projectRoot});
  const first=createParallelCodexCoordinator({projectRoot,workspace:manager,startTurn});
  const run=await first.start([{taskId:'business',nodeId:'ROOT',instruction:'创建 business.txt',writeSet:['business.txt']}]);
  const failed=await first.wait(run.id);await first.drain();process.env.PATH=prior;
  assert.equal(failed.status,'failed');
  assert.equal(failed.jobs[0].workerCompleted,true,'model completion must be durable before Git object transfer');
  assert.equal(failed.jobs[0].recovery?.action,'integrate-only','Git transfer failures must resume at integration');
  assert.equal(await readFile(path.join(worker,'business.txt'),'utf8'),'completed once');
  const resumed=createParallelCodexCoordinator({projectRoot,workspace:createGitWorkspaceManager({projectRoot}),startTurn});
  await resumed.resume(run.id);const done=await resumed.wait(run.id);await resumed.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(done.result.cleanup.status,'completed',done.result.cleanup.error);
  assert.equal(models,1,'delivery retry must not repeat completed model work');
  assert.equal(await readFile(path.join(projectRoot,'business.txt'),'utf8'),'completed once');
  assert.equal(await readFile(path.join(worker,'business.txt'),'utf8'),'completed once','automatic cleanup retains the independent source clone');
});

test('an unrelated repository in a managed directory is preserved and rejected',async t=>{
  const {workspace,state}=await fixture(t),foreign=path.join(state.runDir,'foreign');
  await mkdir(foreign);await gitCommand(foreign,['init','-q']);
  await writeFile(path.join(foreign,'foreign.txt'),'unrelated work');await gitCommand(foreign,['add','.']);
  await gitCommand(foreign,['-c','user.name=Fixture','-c','user.email=fixture@local','commit','-qm','foreign root']);
  const head=await workspace.head(foreign);
  await assert.rejects(workspace.restoreWorkspace(foreign),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
  await assert.rejects(workspace.syncIntegration(foreign,state.snapshotCommit),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
  assert.equal(await workspace.head(foreign),head);
  assert.equal(await readFile(path.join(foreign,'foreign.txt'),'utf8'),'unrelated work');
});

async function orphanCandidate(t) {
  const {projectRoot,workspace,state}=await fixture(t);
  const worker=path.join(state.runDir,'orphan-candidate');await mkdir(worker);
  await gitCommand(worker,['init','-q']);
  await writeFile(path.join(worker,'dependency.txt'),'inherited input');
  await gitCommand(worker,['add','dependency.txt']);
  await gitCommand(worker,['-c','user.name=Fixture','-c','user.email=fixture@local','commit','-qm','private root']);
  const checkpoint=await workspace.checkpointWorkspace(worker);
  await writeFile(path.join(projectRoot,'dependency.txt'),'inherited input');
  const baseline=await workspace.prepare('orphan-baseline');
  await writeFile(path.join(worker,'product.txt'),'stage preserved');
  await gitCommand(worker,['add','product.txt']);
  await writeFile(path.join(worker,'product.txt'),'actual candidate product');
  return {projectRoot,workspace,state,worker,checkpoint,baseline};
}

test('a path-checkpointed private history restores and delivers without sharing project HEAD ancestry',async t=>{
  const {projectRoot,worker,checkpoint,baseline}=await orphanCandidate(t);
  const index=await readFile(path.join(worker,'.git/index'));
  const head=String(await gitCommand(worker,['rev-parse','HEAD'])).trim();
  await assert.rejects(gitCommand(worker,['cat-file','-e',baseline.snapshotCommit]));
  const fresh=createGitWorkspaceManager({projectRoot});
  assert.equal((await fresh.restoreWorkspace(worker)).commit,head);
  assert.deepEqual((await fresh.inspectChanges(worker,baseline.snapshotCommit)).changedFiles,['product.txt']);
  assert.equal(await fresh.checkpointVersion(worker),checkpoint.commit);
  assert.deepEqual(await readFile(path.join(worker,'.git/index')),index);
  assert.equal(await fresh.head(worker),head);
  const commit=await fresh.commit(worker,'deliver retained private product',baseline.snapshotCommit);
  const consumer=await fresh.createWorker('orphan-baseline','consumer',commit);
  assert.equal(await readFile(path.join(consumer,'product.txt'),'utf8'),'actual candidate product');
  assert.deepEqual(await readFile(path.join(worker,'.git/index')),index);
});

test('a path checkpoint cannot authorize an unrelated replacement repository at the same path',async t=>{
  const {projectRoot,worker,baseline,checkpoint}=await orphanCandidate(t);
  await rm(path.join(worker,'.git'),{recursive:true});
  await gitCommand(worker,['init','-q']);await gitCommand(worker,['add','.']);
  await gitCommand(worker,['-c','user.name=Fixture','-c','user.email=fixture@local','commit','-qm','replacement root']);
  // Even importing the valid saved object and copying its ref cannot make an
  // unrelated replacement HEAD part of the original candidate's history.
  await gitCommand(worker,['fetch','--no-tags',projectRoot,checkpoint.commit]);
  await gitCommand(worker,['update-ref',checkpointRef(worker),checkpoint.commit]);
  const head=await gitCommand(worker,['rev-parse','HEAD']);
  const index=await readFile(path.join(worker,'.git/index'));
  const fresh=createGitWorkspaceManager({projectRoot});
  await assert.rejects(fresh.inspectChanges(worker,baseline.snapshotCommit),{code:'WORKSPACE_STORAGE_OWNER_MISMATCH'});
  assert.equal(await gitCommand(worker,['rev-parse','HEAD']),head);
  assert.deepEqual(await readFile(path.join(worker,'.git/index')),index);
  assert.equal(await readFile(path.join(worker,'product.txt'),'utf8'),'actual candidate product');
});

test('manager process termination during fetch leaves the independent source recoverable',async t=>{
  const {root,projectRoot,workspace,state,worker}=await fixture(t);
  await writeFile(path.join(worker,'crash.txt'),'survives host process termination');
  const bin=path.join(root,'crash-bin'),marker=path.join(root,'fetch-started');await mkdir(bin);
  const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
  await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = fetch ]; then touch '+quote(marker)+'; exec /bin/sleep 30; fi\nexec /usr/bin/git "$@"\n');
  await chmod(path.join(bin,'git'),0o755);
  const source=`import {createGitWorkspaceManager} from ${JSON.stringify(new URL('./parallel-worktree.js',import.meta.url).href)};await createGitWorkspaceManager({projectRoot:${JSON.stringify(projectRoot)}}).commit(${JSON.stringify(worker)},'crash checkpoint',${JSON.stringify(state.snapshotCommit)});`;
  const child=spawn(process.execPath,['--input-type=module','-e',source],{detached:true,stdio:'ignore',env:{...process.env,PATH:bin+path.delimiter+process.env.PATH}});
  const exited=once(child,'exit');
  const terminate=()=>{try{process.kill(-child.pid,'SIGTERM');}catch(error){if(error.code!=='ESRCH')throw error;}};
  t.after(terminate);
  let started=false;
  for(let n=0;n<500;n++){
    started=await readFile(marker).then(()=>true,()=>false);
    if(started)break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.ok(started,'terminate only after source pin and fetch entry');
  terminate();await exited;
  const saved=String(await gitCommand(worker,['rev-parse',checkpointRef(worker)])).trim();
  assert.equal(await gitCommand(worker,['show',`${saved}:crash.txt`]),'survives host process termination');
  await assert.rejects(gitCommand(projectRoot,['cat-file','-e',saved]));
  const fresh=createGitWorkspaceManager({projectRoot});
  const commit=await fresh.commit(worker,'recovered crash checkpoint',state.snapshotCommit);
  await fresh.integrate(state.integrationPath,commit,state.snapshotCommit);
  assert.equal(await readFile(path.join(state.integrationPath,'crash.txt'),'utf8'),'survives host process termination');
});

for(const interrupted of [false,true])test(`object transfer ${interrupted?'interruption':'failure'} retains source checkpoint and allows retry`,async t=>{
  const {root,projectRoot,workspace,state,worker}=await fixture(t);
  await writeFile(path.join(worker,'saved.txt'),'candidate survives transfer failure');
  const before=await gitCommand(worker,['status','--porcelain']);
  const bin=path.join(root,'bin');await mkdir(bin);
  await writeFile(path.join(bin,'git'),`#!/bin/sh\nif [ "$1" = fetch ]; then ${interrupted?'kill -TERM $$':'echo "fatal: simulated transfer failure" >&2; exit 128'}; fi\nexec /usr/bin/git "$@"\n`);
  await chmod(path.join(bin,'git'),0o755);
  const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
  let failure;
  try{await workspace.commit(worker,'retained product',state.snapshotCommit);}catch(error){failure=error;}
  finally{process.env.PATH=prior;}
  assert.equal(failure?.code,'GIT_OBJECT_TRANSFER_FAILED');
  assert.equal(failure.stage,'git-object-transfer');
  assert.equal(failure.workspacePath,worker);
  const saved=String(await gitCommand(worker,['rev-parse',checkpointRef(worker)])).trim();
  assert.equal(await gitCommand(worker,['show',`${saved}:saved.txt`]),'candidate survives transfer failure');
  await assert.rejects(gitCommand(projectRoot,['rev-parse','--verify',checkpointRef(worker)]));
  assert.equal(await gitCommand(worker,['status','--porcelain']),before);
  const commit=await workspace.commit(worker,'retained product',state.snapshotCommit);
  await workspace.integrate(state.integrationPath,commit,state.snapshotCommit);
  assert.equal(await readFile(path.join(state.integrationPath,'saved.txt'),'utf8'),'candidate survives transfer failure');
});
