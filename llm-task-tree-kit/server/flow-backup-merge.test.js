import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,readFile,stat} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager,gitCommand,projectChanges} from './parallel-worktree.js';

const backups=[
  'scripts/versions/project/1794761042768_集成依赖与并行准备.json',
  'scripts/versions/project/2026-11-15T16-18-41-475Z_同步_1_个块状态.json',
  'scripts/versions/run/2026-11-15T16-21-16-053Z_自动备份.json'
];
const products=['scripts/project.json','scripts/run.json','scripts/versions/project/handwritten.json',
  'docs/versions/2026-11-15T16-21-16-053Z_实验.json','src/implementation.js'];

async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'flow-backup-merge-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await gitCommand(root,['init']);
  await gitCommand(root,['config','user.name','Fixture']);
  await gitCommand(root,['config','user.email','fixture@example.invalid']);
  for(const file of [...backups,...products]){
    await mkdir(path.dirname(path.join(root,file)),{recursive:true});
    await writeFile(path.join(root,file),'baseline\n');
  }
  await gitCommand(root,['add','.']);await gitCommand(root,['commit','-m','original products and legacy backups']);
  return {root,workspace:createGitWorkspaceManager({projectRoot:root})};
}

test('automatic flow backups are owner-local; current flows and handwritten evidence remain products',()=>{
  assert.deepEqual(projectChanges([...backups,...products]),products);
});

test('new workers do not inherit tracked flow backups or publish newly rotated backups',async t=>{
  const {root,workspace}=await fixture(t),state=await workspace.prepare('new-worker');
  const worker=await workspace.createWorker('new-worker','worker',state.snapshotCommit);
  for(const file of backups)await assert.rejects(stat(path.join(worker,file)),{code:'ENOENT'});
  for(const file of products)assert.equal(await readFile(path.join(worker,file),'utf8'),'baseline\n');
  await mkdir(path.join(worker,'scripts/versions/project'),{recursive:true});
  await writeFile(path.join(worker,backups[0]),'worker automatic backup\n');
  await writeFile(path.join(worker,'src/implementation.js'),'working result\n');
  const commit=await workspace.commit(worker,'worker result',state.snapshotCommit);
  const summary=await workspace.inspectChanges(worker,state.snapshotCommit);
  assert.deepEqual(summary.changedFiles,['src/implementation.js']);
  await workspace.integrate(state.integrationPath,commit,state.snapshotCommit);
  await workspace.accept({...state,changedFiles:summary.changedFiles});
  assert.equal(await readFile(path.join(root,'src/implementation.js'),'utf8'),'working result\n');
  assert.equal(await readFile(path.join(root,backups[0]),'utf8'),'baseline\n','owner backup remains intact');
});

test('retained legacy branch avoids rotated-backup conflicts while publishing real work without a resolver',async t=>{
  const {root,workspace}=await fixture(t);
  const base=await workspace.head(root);
  const worker=await workspace.createWorker('legacy','worker',base);
  await writeFile(path.join(worker,backups[0]),'legacy worker rotated backup\n');
  await writeFile(path.join(worker,'src/implementation.js'),'delivered result\n');
  await gitCommand(worker,['add','.']);await gitCommand(worker,['commit','-m','legacy branch includes backups']);
  const commit=await workspace.head(worker);
  await rm(path.join(root,backups[0]));
  const current=await workspace.prepare('latest');
  // Control: Git correctly detects a genuine modify/delete conflict when the
  // automatic history is treated as a product. This costs a model handoff.
  const control=await workspace.createWorker('control','integration',current.snapshotCommit);
  await assert.rejects(gitCommand(control,['cherry-pick',commit]));
  assert.match(await gitCommand(control,['ls-files','-u']),/scripts\/versions\/project/);
  await workspace.abortIntegration(control);
  // Treatment: the integration inventory removes only the owner-local delta.
  await workspace.integrate(current.integrationPath,commit,base);
  assert.equal(await gitCommand(current.integrationPath,['ls-files','-u']),'');
  const changed=(await workspace.inspectChanges(current.integrationPath,current.snapshotCommit)).changedFiles;
  await workspace.accept({...current,changedFiles:changed});
  assert.equal(await readFile(path.join(root,'src/implementation.js'),'utf8'),'delivered result\n');
  await assert.rejects(stat(path.join(root,backups[0])),{code:'ENOENT'});
});

test('real product modify/delete conflicts still require a semantic decision',async t=>{
  const {root,workspace}=await fixture(t),state=await workspace.prepare('real');
  const worker=await workspace.createWorker('real','worker',state.snapshotCommit);
  await writeFile(path.join(worker,'src/implementation.js'),'valuable new behavior\n');
  const commit=await workspace.commit(worker,'new business work',state.snapshotCommit);
  await rm(path.join(root,'src/implementation.js'));
  const current=await workspace.prepare('concurrent-delete');
  await assert.rejects(workspace.integrate(current.integrationPath,commit,state.snapshotCommit),
    error=>error.code==='CHERRY_PICK_CONFLICT'&&error.files.includes('src/implementation.js'));
  assert.match(await gitCommand(current.integrationPath,['ls-files','-u']),/src\/implementation.js/);
  assert.equal(await gitCommand(current.integrationPath,['show',':3:src/implementation.js']),'valuable new behavior\n');
});
