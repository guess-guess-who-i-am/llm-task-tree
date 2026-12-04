import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand,projectChanges} from './parallel-worktree.js';

async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'tree-current-snapshot-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const put=async(file,text)=>{await mkdir(path.dirname(path.join(root,file)),{recursive:true});await writeFile(path.join(root,file),text);};
  const git=args=>gitCommand(root,args);
  await git(['init','-q']);await git(['config','user.name','Snapshot Test']);await git(['config','user.email','snapshot@test.invalid']);
  await put('task-tree.md','# LLM Task Graph\n## ROOT - 真实任务树\n- CurrentResult: 初始\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await put('app.js','export const value = 1;\n');
  await put('versions/_current.md','generated old current\n');
  await put('versions/trees/background/_current.md','generated background\n');
  await put('versions/subtrees/nested/detail/_current.md','generated folded subtree\n');
  await put('versions/20261113-010101_保存原树.md','preserved historical backup\n');
  await put('versions/decision.md','manual history\n');
  await git(['add','.']);await git(['commit','-qm','legacy base with generated tree copies']);
  return {root,put,git,base:(await git(['rev-parse','HEAD'])).trim(),workspace:createGitWorkspaceManager({projectRoot:root})};
}

test('only IDE-generated rolling copies and dated restore snapshots leave the branch product stream',()=>{
  const generated=['versions/_current.md','versions/trees/background/_current.md','versions/subtrees/detail/_current.md','versions/subtrees/nested/detail/_current.md',
    'versions/20261113-010101_保存原树.md','versions/trees/background/20261113-010101_保存原树.md',
    'versions/subtrees/detail/20261113-010101_保存原树.md','versions/subtrees/nested/detail/20261113-010101_保存原树.md'];
  const products=['task-tree.md','trees/background.md','subtrees/detail.md','versions/not-a-generated-backup.md',
    'versions/subtrees/manual/repair2_format_only_before_trailing_space_fix.md','app/versions/20261113-010101_业务文件.md',
    'versions/decision.md','app/versions/_current.md','versions/manual/_current.md','docs/evidence/current.md'];
  assert.deepEqual(projectChanges([...generated,...products]),products);
});

test('snapshot and publication preserve live rolling copies and publish code, tree, evidence and history', {timeout:30000},async t=>{
  const f=await fixture(t),state=await f.workspace.prepare('publish');
  const worker=await f.workspace.createWorker('publish','node',state.snapshotCommit);
  for(const file of ['versions/_current.md','versions/trees/background/_current.md','versions/subtrees/nested/detail/_current.md','versions/20261113-010101_保存原树.md']){
    await assert.rejects(readFile(path.join(worker,file)),{code:'ENOENT'});
    await mkdir(path.dirname(path.join(worker,file)),{recursive:true});
    await writeFile(path.join(worker,file),'worker automatic copy\n');
  }
  await writeFile(path.join(worker,'app.js'),'export const value = 2;\n');
  await writeFile(path.join(worker,'versions/decision.md'),'updated manual history\n');
  await writeFile(path.join(worker,'versions/20261113-020202_修改前快照.md'),'new backup\n');
  await writeFile(path.join(worker,'task-tree.md'),(await readFile(path.join(worker,'task-tree.md'),'utf8')).replace('初始','已验证当前成果'));
  await mkdir(path.join(worker,'docs/evidence'),{recursive:true});await writeFile(path.join(worker,'docs/evidence/test.txt'),'verified result\n');
  const inspected=await f.workspace.inspectChanges(worker,state.snapshotCommit);
  assert.ok(!inspected.changedFiles.some(file=>file.startsWith('versions/')&&file!=='versions/decision.md'));
  const commit=await f.workspace.commit(worker,'real products',state.snapshotCommit);
  await f.workspace.integrate(state.integrationPath,commit,state.snapshotCommit);
  await f.put('versions/_current.md','new live current\n');
  const receipt=await f.workspace.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:inspected.changedFiles,
    resolveConflict:()=>assert.fail('host rolling copies must not create a business conflict')});
  assert.equal(await readFile(path.join(f.root,'versions/_current.md'),'utf8'),'new live current\n');
  assert.equal(await readFile(path.join(f.root,'versions/trees/background/_current.md'),'utf8'),'generated background\n');
  assert.equal(await readFile(path.join(f.root,'versions/subtrees/nested/detail/_current.md'),'utf8'),'generated folded subtree\n');
  assert.equal(await readFile(path.join(f.root,'app.js'),'utf8'),'export const value = 2;\n');
  for(const file of ['app.js','task-tree.md','docs/evidence/test.txt','versions/decision.md'])assert.ok(receipt.appliedFiles.includes(file),file);
  assert.equal(await readFile(path.join(f.root,'versions/20261113-010101_保存原树.md'),'utf8'),'preserved historical backup\n');
  await assert.rejects(readFile(path.join(f.root,'versions/20261113-020202_修改前快照.md')),{code:'ENOENT'});
});

test('an old completed worker with modified rolling copies merges after the host removed its copy', {timeout:30000},async t=>{
  const f=await fixture(t),state=await f.workspace.prepare('old-worker');
  // Simulate the reported current side: this derived file was already removed.
  await gitCommand(state.integrationPath,['rm','--ignore-unmatch','versions/_current.md']);
  await gitCommand(state.integrationPath,['commit','--allow-empty','-qm','host removes rolling copy from product tree']);
  const worker=await f.workspace.createWorker('old-worker','old-node',f.base);
  await writeFile(path.join(worker,'versions/_current.md'),'old worker changed tree copy\n');
  await writeFile(path.join(worker,'app.js'),'export const value = 3;\n');
  await gitCommand(worker,['add','versions/_current.md','app.js']);
  await gitCommand(worker,['commit','-qm','legacy worker products']);
  const commit=(await gitCommand(worker,['rev-parse','HEAD'])).trim();
  await f.workspace.integrate(state.integrationPath,commit,f.base);
  assert.equal(await readFile(path.join(state.integrationPath,'app.js'),'utf8'),'export const value = 3;\n');
  assert.equal(await gitCommand(state.integrationPath,['diff','--name-only','--diff-filter=U']),'');
  await assert.rejects(readFile(path.join(state.integrationPath,'versions/_current.md')),{code:'ENOENT'});
  assert.equal(await gitCommand(worker,['show','HEAD:versions/_current.md']),'old worker changed tree copy\n','original recovery commit remains intact');
});

test('a real business delete/modify conflict still requires resolution', {timeout:30000},async t=>{
  const f=await fixture(t),state=await f.workspace.prepare('business-conflict');
  const worker=await f.workspace.createWorker('business-conflict','node',state.snapshotCommit);
  await writeFile(path.join(worker,'app.js'),'export const value = 4;\n');
  const commit=await f.workspace.commit(worker,'business edit',state.snapshotCommit);
  await gitCommand(state.integrationPath,['rm','app.js']);await gitCommand(state.integrationPath,['commit','-qm','business deletion']);
  await assert.rejects(f.workspace.integrate(state.integrationPath,commit,state.snapshotCommit),error=>error.code==='CHERRY_PICK_CONFLICT'&&error.files.includes('app.js'));
});


test('legacy backup rotation and rename detection cannot block completed business output', {timeout:30000},async t=>{
  const f=await fixture(t);
  const old='versions/20261113-010101_保存原树.md', next='versions/20261113-020202_修改前快照.md';
  const snapshot=Array.from({length:100},(_,i)=>`task tree snapshot line ${i}\n`).join('');
  await f.put(old,snapshot);await f.git(['add',old]);await f.git(['commit','-qm','realistic generated backup']);
  const base=(await f.git(['rev-parse','HEAD'])).trim();
  const state=await f.workspace.prepare('legacy-backup-rotation');
  await gitCommand(state.integrationPath,['rm','--ignore-unmatch',old]);
  await gitCommand(state.integrationPath,['commit','--allow-empty','-qm','host rotation already removed old backup']);
  const worker=await f.workspace.createWorker('legacy-backup-rotation','node',base);
  await gitCommand(worker,['mv',old,next]);
  await writeFile(path.join(worker,next),snapshot+'new verification record\n');
  await writeFile(path.join(worker,'app.js'),'export const value = 5;\n');
  await gitCommand(worker,['add','.']);await gitCommand(worker,['commit','-qm','legacy worker products with backup rotation']);
  const commit=(await gitCommand(worker,['rev-parse','HEAD'])).trim();
  const delta=await gitCommand(worker,['-c','core.quotepath=false','diff','--name-status','--find-renames',base,commit]);
  assert.match(delta,/R\d+\s+versions\//,'fixture must exercise real Git rename detection');
  await f.workspace.integrate(state.integrationPath,commit,base);
  assert.equal(await readFile(path.join(state.integrationPath,'app.js'),'utf8'),'export const value = 5;\n');
  assert.equal(await gitCommand(state.integrationPath,['diff','--name-only','--diff-filter=U']),'');
  for(const file of [old,next])await assert.rejects(readFile(path.join(state.integrationPath,file)),{code:'ENOENT'});
  assert.equal(await gitCommand(worker,['show',`HEAD:${next}`]),snapshot+'new verification record\n','original checkpoint keeps recovery snapshot');
});
