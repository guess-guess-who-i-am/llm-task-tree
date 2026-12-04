import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { locateProjectRoot, snapshotWorkspace, diffWorkspaceSnapshots } from './turn-tracker.js';

test('explicit isolated workspace wins over the owning project environment', async t => {
  const host = await mkdtemp(path.join(os.tmpdir(), 'tree-root-host-'));
  const candidate = await mkdtemp(path.join(os.tmpdir(), 'tree-root-candidate-'));
  t.after(() => Promise.all([host, candidate].map(dir => rm(dir, { recursive: true, force: true }))));
  await Promise.all([host, candidate].map(dir => writeFile(path.join(dir, 'task-tree.md'), '# tree')));
  const previous = process.env.TASK_TREE_PROJECT_ROOT;
  t.after(() => { if (previous === undefined) delete process.env.TASK_TREE_PROJECT_ROOT; else process.env.TASK_TREE_PROJECT_ROOT = previous; });
  process.env.TASK_TREE_PROJECT_ROOT = host;
  assert.equal(locateProjectRoot({ cwd: candidate, fallbackDir: candidate }), candidate);
  assert.equal(locateProjectRoot(), host, 'environment is still the default when no explicit cwd is provided');
});

test('a removed workspace keeps its exact identity instead of adopting a surviving parent tree',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'tree-missing-candidate-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),'# parent tree');
  const missing=path.join(root,'candidate');
  assert.equal(locateProjectRoot({cwd:missing}),missing);
});


test('workspace snapshots exclude host branch storage without losing business backups or candidate changes',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'tree-snapshot-owner-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const candidate=path.join(root,'备用/IDE分支/工作区/current/worker-node');
  await mkdir(candidate,{recursive:true});
  await mkdir(path.join(root,'备用/业务资料'),{recursive:true});
  await writeFile(path.join(root,'task-tree.md'),'# tree');
  await writeFile(path.join(root,'备用/业务资料/input.md'),'user evidence');
  await writeFile(path.join(candidate,'result.md'),'branch result');
  const before=await snapshotWorkspace(root);
  assert.equal(before.files['备用/IDE分支/工作区/current/worker-node/result.md'],undefined,'sibling workspace is not part of this task');
  assert.ok(before.files['备用/业务资料/input.md'],'do not blanket-ignore user backups');
  await writeFile(path.join(candidate,'result.md'),'updated branch result');
  assert.deepEqual(diffWorkspaceSnapshots(before,await snapshotWorkspace(root)),[],'another workspace cannot trigger this task maintenance');
  assert.ok((await snapshotWorkspace(candidate)).files['result.md'],'a worker still observes its own actual artifact');
});
