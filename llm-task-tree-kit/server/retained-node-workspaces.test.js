import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {retainedNodeWorkspaces,resolveContinuationWorkspace} from './retained-node-workspaces.js';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
import {serializeDialogueState,restoreDialogueState} from './dialogue-state.js';

async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'retained-node-index-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 保留验证\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const workspace=createDirectNodeWorkspace({projectRoot:root});
  const checkpoint=await workspace.prepare('retained');
  await writeFile(path.join(checkpoint.workerPath,'retained.txt'),'unchanged payload');
  const folder=path.join(root,'.task-tree-dialogue-backups');
  await mkdir(folder);
  const run={id:'retained',treeId:'method',nodeId:'ROOT',status:'failed',checkpoint};
  const backup=async(time,data={runs:[run]},reason='before-next-turn')=>{
    const file=path.join(folder,`${time}-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-${reason}.json`);
    await writeFile(file,JSON.stringify(data));return file;
  };
  const read=(options={})=>retainedNodeWorkspaces({projectRoot:root,treeId:'method',nodeId:'ROOT',...options});
  return {root,folder,checkpoint,run,backup,read};
}

test('retained metadata is scoped to the node and tree without changing the payload',async t=>{
  const f=await fixture(t);await f.backup(1000000000000);
  const found=await f.read();assert.equal(found.sources.length,1);
  assert.equal(found.sources[0].workerPath,f.checkpoint.workerPath);
  assert.equal((await f.read({nodeId:'OTHER'})).sources.length,0);
  assert.equal((await f.read({treeId:'OTHER'})).sources.length,0);
  assert.equal((await f.read({currentRunId:f.run.id})).sources.length,0);
  assert.equal((await f.read({currentWorkerPath:f.checkpoint.workerPath})).sources.length,0);
  assert.equal(await readFile(path.join(f.checkpoint.workerPath,'retained.txt'),'utf8'),'unchanged payload');
});

test('a newer accepted record suppresses an older failure for the same run',async t=>{
  const f=await fixture(t);await f.backup(1000000000000);
  await f.backup(1000000000001,{runs:[{...f.run,status:'completed'}]});
  assert.equal((await f.read()).sources.length,0);
});

test('deleting a conversation forms a boundary even when its deletion backup has no run',async t=>{
  const f=await fixture(t);await f.backup(1000000000000);
  await f.backup(1000000000001,{runs:[],conversations:[{treeId:'method',nodeId:'ROOT'}]},'deleted');
  assert.equal((await f.read()).sources.length,0);
});

test('symlinked metadata files and redirected managed path ancestors are not followed',async t=>{
  const f=await fixture(t);
  const file=await f.backup(1000000000000);
  await symlink(file,path.join(f.folder,'1000000000001-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-before-next-turn.json'));
  assert.equal((await f.read()).sources.length,1);
  await rm(file);
  const alias=path.join(f.root,'备用/IDE分支/proxy');
  await symlink(path.dirname(f.checkpoint.workerPath),alias);
  await f.backup(1000000000002,{runs:[{...f.run,checkpoint:{...f.checkpoint,workerPath:path.join(alias,'worker-node')}}]});
  assert.equal((await f.read()).sources.length,0);
});

test('foreign worktrees under a plausible managed directory cannot leak into node context',async t=>{
  const f=await fixture(t),other=await fixture(t);
  await f.backup(1000000000000,{runs:[{...f.run,checkpoint:other.checkpoint}]});
  assert.equal((await f.read()).sources.length,0);
});

test('malformed metadata is reported without claiming that no previous artifacts exist',async t=>{
  const f=await fixture(t),file=await f.backup(1000000000000);
  await writeFile(file,'broken-json');
  const result=await f.read();assert.deepEqual(result.sources,[]);
  assert.match(result.prompt,/不能据此宣称没有旧产物/);
});

test('retained review candidates remain discoverable beside the original worker including current-run continuation',async t=>{
  const f=await fixture(t);
  const direct=createDirectNodeWorkspace({projectRoot:f.root});
  const review=await direct.prepare('retained-review');
  await writeFile(path.join(review.workerPath,'late.txt'),'latest candidate');
  await f.backup(1000000000000,{runs:[{...f.run,retainedWorkspaces:[{
    workspacePath:review.workerPath,sourcePath:review.workerPath,role:'review-candidate'
  }]}]});
  const found=await f.read();
  assert.deepEqual(new Set(found.sources.map(s=>s.workerPath)),new Set([f.checkpoint.workerPath,review.workerPath]));
  const continuing=await f.read({currentRunId:f.run.id,currentWorkerPath:f.checkpoint.workerPath});
  assert.deepEqual(continuing.sources.map(s=>s.workerPath),[review.workerPath]);
  assert.equal(continuing.sources[0].role,'review-candidate');
  await f.backup(1000000000001,{runs:[{...f.run,workspacePath:review.workerPath}]});
  assert.deepEqual((await f.read({currentRunId:f.run.id})).sources.map(s=>s.workerPath),[review.workerPath]);
});

test('a legacy archived candidate remains discoverable without inspecting its payload',async t=>{
  const f=await fixture(t),workspace=createGitWorkspaceManager({projectRoot:f.root});
  const review=await workspace.prepare('review-archive');
  await writeFile(path.join(review.integrationPath,'late.txt'),'keep latest');
  await f.backup(1000000000000,{runs:[{...f.run,retainedWorkspaces:[{
    workspacePath:review.integrationPath,role:'review-candidate'
  }]}]});
  // Reproduce an existing archive from the previous release independently of
  // normal cleanup, which now deletes disposable workspaces.
  const entry=path.join(f.root,'备用/IDE分支/归档','legacy-review');
  await mkdir(entry,{recursive:true});
  const workspacePath=path.join(entry,'内容');
  await gitCommand(f.root,['worktree','move',review.integrationPath,workspacePath]);
  await gitCommand(f.root,['worktree','lock','--reason','legacy fixture',workspacePath]);
  await writeFile(path.join(entry,'记录.json'),JSON.stringify({schema:'branch-reserve/v1',kind:'worktree',status:'retained',createdAt:new Date().toISOString(),sourcePath:review.integrationPath,workspacePath}));
  const result=await f.read({currentRunId:f.run.id,currentWorkerPath:f.checkpoint.workerPath});
  assert.equal(result.sources.length,1);
  assert.equal(result.sources[0].sourcePath,review.integrationPath);
  assert.ok(result.sources[0].workerPath.includes(`${path.sep}归档${path.sep}`));
  assert.equal(await readFile(path.join(result.sources[0].workerPath,'late.txt'),'utf8'),'keep latest');
  const continuation=await resolveContinuationWorkspace({projectRoot:f.root,run:{...f.run,retainedWorkspaces:[{
    workspacePath:review.integrationPath,role:'review-candidate'
  }]}});
  assert.equal(continuation.workerPath,result.sources[0].workerPath);
  assert.equal(continuation.sourcePath,review.integrationPath);
});

test('continuation selects the latest review output rather than its older Worker',async t=>{
  const f=await fixture(t),direct=createDirectNodeWorkspace({projectRoot:f.root});
  const review=await direct.prepare('latest-review');
  const run={...f.run,retainedWorkspaces:[{workspacePath:review.workerPath,role:'review-candidate'}]};
  const selected=await resolveContinuationWorkspace({projectRoot:f.root,run});
  assert.equal(selected.workerPath,review.workerPath);
  assert.equal(selected.role,'review-candidate');
});

test('cancelled disposable apply receipts do not hide the actual retained output after restart',async t=>{
  const f=await fixture(t),direct=createDirectNodeWorkspace({projectRoot:f.root});
  const review=await direct.prepare('actual-review');
  await writeFile(path.join(review.workerPath,'latest.txt'),'retained execution repairs');
  const obsolete=path.join(f.root,'备用/IDE分支/工作区/apply-input-changed/integration');
  const state=restoreDialogueState(serializeDialogueState({runs:[{...f.run,workspacePath:review.workerPath,
    retainedWorkspaces:[{workspacePath:review.workerPath,role:'review-candidate'},
      {workspacePath:obsolete,role:'review-candidate'}],
    integrationTimings:[{role:'review-invalidated',candidateId:'apply-input-changed',phase:'during-review',reason:'input changed'}]}]}));
  const selected=await resolveContinuationWorkspace({projectRoot:f.root,run:state.runs[0]});
  assert.equal(selected.workerPath,review.workerPath);
  assert.equal(await readFile(path.join(selected.workerPath,'latest.txt'),'utf8'),'retained execution repairs');
  assert.ok(!selected.retainedWorkspaces.some(entry=>entry.workspacePath===obsolete));
  await assert.rejects(resolveContinuationWorkspace({projectRoot:f.root,run:state.runs[0],workspacePath:obsolete}),
    {code:'CONTINUATION_CANDIDATE_UNAVAILABLE'},'explicit candidate requests must not silently select another one');
});

test('an interrupted review is recoverable; only owner invalidation retires an apply candidate',async t=>{
  const f=await fixture(t),workspacePath=path.join(f.root,'备用/IDE分支/工作区/apply-missing/integration');
  for(const sample of [{role:'review',candidateId:'apply-missing',status:'cancelled'},
    {role:'review-invalidated',candidateId:'apply-other',phase:'during-review'},
    {role:'review-invalidated',candidateId:'apply-missing',phase:'repair-apply'}]){
    await assert.rejects(resolveContinuationWorkspace({projectRoot:f.root,run:{...f.run,
      retainedWorkspaces:[{workspacePath,role:'review-candidate'}],integrationTimings:[sample]}}),
      {code:'CONTINUATION_CANDIDATE_UNAVAILABLE'});
  }
});

test('missing or foreign review output blocks continuation instead of silently falling back to the Worker',async t=>{
  const f=await fixture(t),other=await fixture(t);
  const foreign=path.join(f.root,'备用/IDE分支/工作区/foreign-review');
  await gitCommand(other.root,['worktree','move',other.checkpoint.workerPath,foreign]);
  const alias=path.join(f.root,'备用/IDE分支/工作区/redirected-review');
  await symlink(f.checkpoint.workerPath,alias);
  for(const workspacePath of [path.join(f.root,'备用/IDE分支/工作区/missing/integration'),foreign,alias]){
    await assert.rejects(resolveContinuationWorkspace({projectRoot:f.root,run:{...f.run,
      retainedWorkspaces:[{workspacePath,role:'review-candidate'}]}}),{code:'CONTINUATION_CANDIDATE_UNAVAILABLE'});
  }
  await assert.rejects(resolveContinuationWorkspace({projectRoot:f.root,run:{...f.run,
    checkpoint:{...f.checkpoint,workerPath:path.join(f.root,'备用/IDE分支/工作区/missing/worker-node')}}}),
    {code:'CONTINUATION_WORKSPACE_UNAVAILABLE'});
});
