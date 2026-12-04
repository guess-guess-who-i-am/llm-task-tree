import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createGitWorkspaceManager, gitCommand } from './parallel-worktree.js';
import { createDirectNodeWorkspace } from './direct-node-workspace.js';
import { createReviewInputWatch } from './review-input-watch.js';

const reserveOf = root => path.join(root, '备用', 'IDE分支');
test('accepted delivery removes its temporary index while preserving the applied result',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'branch-reserve-apply-index-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('index-cleanup');
 await writeFile(path.join(state.integrationPath,'result.txt'),'real output');
 const commit=await manager.commit(state.integrationPath,'output',state.snapshotCommit);await gitCommand(state.integrationPath,['update-ref','HEAD',commit]);
 const result=await manager.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:['result.txt']});
 assert.ok(result.appliedFiles.includes('result.txt'));assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'real output');
 const base=path.join(reserveOf(root),'工作区');
 for(const name of await readdir(base))if(name.startsWith('apply-'))await assert.rejects(stat(path.join(base,name,'delivery.index')),{code:'ENOENT'});
});
async function archives(root) {
  const entries = await readdir(path.join(reserveOf(root), '归档'), { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return Promise.all(entries.filter(entry => entry.isDirectory()).map(async entry => {
    const dir = path.join(reserveOf(root), '归档', entry.name);
    return { dir, ...JSON.parse(await readFile(path.join(dir, '记录.json'), 'utf8')) };
  }));
}

test('failed and stopped node outputs live in the project reserve across manager reconstruction', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-node-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const direct = createDirectNodeWorkspace({ projectRoot: root });
  for (const status of ['failed', 'stopped']) {
    const state = await direct.prepare(`node-${status}`);
    assert.ok(state.workerPath.startsWith(reserveOf(root) + path.sep));
    await writeFile(path.join(state.workerPath, 'partial.txt'), `${status} result`);
    const receipt = await direct.finish(state, { status, nodeId: 'ROOT' });
    assert.equal(receipt.workspacePath, state.workerPath);
    const rebuilt = createGitWorkspaceManager({ projectRoot: root });
    await rebuilt.resumeWorker(receipt.workspacePath);
    assert.equal(await readFile(path.join(receipt.workspacePath, 'partial.txt'), 'utf8'), `${status} result`);
    await assert.rejects(stat(path.join(root, 'partial.txt')), { code: 'ENOENT' });
  }
});

test('stopping candidate review preserves its latest dirty output and returns its location',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'branch-reserve-review-stop-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const workspace=createGitWorkspaceManager({projectRoot:root});
  const state=await workspace.prepare('review-stop');
  await writeFile(path.join(state.integrationPath,'result.txt'),'worker result');
  const commit=await workspace.commit(state.integrationPath,'worker result',state.snapshotCommit);
  await gitCommand(state.integrationPath,['update-ref','HEAD',commit]);
  const controller=new AbortController();let reviewed;
  await assert.rejects(workspace.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,
    changedFiles:['result.txt'],signal:controller.signal,validateCandidate:async candidate=>{
      reviewed=candidate;await writeFile(path.join(candidate,'late-repair.txt'),'valuable latest output');
      controller.abort();controller.signal.throwIfAborted();
    }}),error=>{
      assert.equal(error.workspacePath,reviewed);
      assert.ok(error.retainedWorkspaces.some(source=>source.workspacePath===reviewed));
      return true;
    });
  assert.equal(await readFile(path.join(reviewed,'late-repair.txt'),'utf8'),'valuable latest output');
  await assert.rejects(stat(path.join(root,'late-repair.txt')),{code:'ENOENT'});
});

test('cleanup removes disposable checkouts while preserving run evidence without creating archives', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-cleanup-'));
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-legacy-'));
  t.after(() => Promise.all([root, tempRoot].map(dir => rm(dir, { recursive: true, force: true }))));
  const workspace = createGitWorkspaceManager({ projectRoot: root, tempRoot });
  const state = await workspace.prepare('cleanup');
  const worker = await workspace.createWorker('cleanup', 'unfinished', state.snapshotCommit);
  await writeFile(path.join(worker, 'committed.txt'), 'committed');
  await gitCommand(worker, ['add', '.']);
  await gitCommand(worker, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'partial']);
  await writeFile(path.join(worker, 'committed.txt'), 'dirty edit');
  await writeFile(path.join(worker, '.gitignore'), 'ignored.bin\n');
  await writeFile(path.join(worker, 'ignored.bin'), Buffer.from([0, 1, 2, 255]));
  await writeFile(path.join(worker, 'untracked.txt'), 'untracked');
  await symlink('untracked.txt', path.join(worker, 'link'));
  await writeFile(path.join(state.runDir, 'apply.patch'), 'retained run evidence');
  await workspace.cleanup({ ...state, runId: 'cleanup' });
  await assert.rejects(stat(worker), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(state.runDir, 'apply.patch'), 'utf8'), 'retained run evidence',
    'run evidence is not a disposable checkout; ordinary cleanup must preserve it');
  assert.deepEqual(await archives(root), [], 'normal cleanup must not retain complete workspace copies');
  const registered = await gitCommand(root, ['worktree', 'list', '--porcelain']);
  assert.equal(registered.split('\n').filter(line => line.startsWith('worktree ')).length, 1);
  await workspace.cleanup({ ...state, runId: 'cleanup' });
  assert.equal(await readFile(path.join(state.runDir, 'apply.patch'), 'utf8'), 'retained run evidence',
    'repeated cleanup preserves the same evidence without archiving a project copy');
  assert.deepEqual(await archives(root), [], 'repeated cleanup must be idempotent');
  const next = await workspace.prepare('next');
  assert.equal(next.snapshotPaths, 0, 'backups must never be re-imported into project snapshots');
  const changed = await workspace.inspectChanges(next.integrationPath, next.snapshotCommit);
  assert.deepEqual(changed.changedFiles, []);
  await workspace.cleanup({ ...next, runId: 'next' });
});

test('resuming a user-locked candidate keeps its lock until the user explicitly unlocks it', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-resumed-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot: root });
  const state = await workspace.prepare('archived-continuation');
  const worker = await workspace.createWorker('archived-continuation', 'node', state.snapshotCommit);
  await writeFile(path.join(worker, 'partial.txt'), 'original output');
  // Simulate a pre-upgrade archive; new cleanup must never create one.
  const entry = path.join(reserveOf(root), '归档', 'legacy');
  const archived = path.join(entry, '内容');
  await mkdir(entry, { recursive: true });
  await gitCommand(root, ['worktree', 'move', worker, archived]);
  await gitCommand(root, ['worktree', 'lock', archived]);
  await workspace.resumeWorker(archived);
  assert.equal(await readFile(path.join(archived, 'partial.txt'), 'utf8'), 'original output');
  await writeFile(path.join(archived, 'continued.txt'), 'continued output');
  await assert.rejects(workspace.removeWorker(archived), /locked working tree/);
  assert.equal(await readFile(path.join(archived, 'continued.txt'), 'utf8'), 'continued output');
  assert.match(await gitCommand(root, ['worktree', 'list', '--porcelain']), /^locked$/m,
    'resuming a checkout does not transfer ownership of its user lock');
  await gitCommand(root, ['worktree', 'unlock', archived]);
  await workspace.removeWorker(archived);
  await workspace.cleanup({ integrationPath: archived, runId: 'archived-continuation' });
  await workspace.cleanup({ integrationPath: archived, runId: 'archived-continuation' });
  await assert.rejects(stat(archived), { code: 'ENOENT' });
  assert.equal((await gitCommand(root, ['worktree', 'list', '--porcelain'])).split('worktree ').length - 1, 1);
});

test('a released IDE execution lease permits ordinary cleanup without overriding any lock', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-released-lease-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot: root });
  const state = await workspace.prepare('released-lease');
  const worker = await workspace.createWorker('released-lease', 'worker', state.snapshotCommit);
  await writeFile(path.join(worker, 'draft.txt'), 'verified candidate');
  const lease = await workspace.protectWorkspace(worker);
  await assert.rejects(workspace.removeWorker(worker), { code: 'WORKSPACE_IN_USE' });
  assert.equal(await readFile(path.join(worker, 'draft.txt'), 'utf8'), 'verified candidate');
  await lease.release();
  await lease.release();
  await workspace.removeWorker(worker);
  await workspace.cleanup({ ...state, runId: 'released-lease' });
  await workspace.cleanup({ ...state, runId: 'released-lease' });
  await assert.rejects(stat(worker), { code: 'ENOENT' });
  await assert.rejects(stat(state.runDir), { code: 'ENOENT' });
});

test('cleanup refuses the main project and unrelated directories', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-boundary-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot: root });
  const state = await workspace.prepare('boundary');
  const outside = path.join(root, 'source');
  await mkdir(outside); await writeFile(path.join(outside, 'valuable.txt'), 'keep');
  for (const target of [root, outside])
    await assert.rejects(workspace.removeWorker(target), { code: 'WORKSPACE_CLEANUP_PATH_INVALID' });
  assert.equal(await readFile(path.join(outside, 'valuable.txt'), 'utf8'), 'keep');
  await workspace.cleanup({ ...state, runId: 'boundary' });
});

test('Git cleanup failure leaves the original branch intact without recursive-delete fallback', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot: root });
  const state = await workspace.prepare('retain-on-error');
  const worker = await workspace.createWorker('retain-on-error', 'worker', state.snapshotCommit);
  await writeFile(path.join(worker, 'partial.txt'), 'do not lose');
  const bin = path.join(root, 'fake-bin'); await mkdir(bin);
  await writeFile(path.join(bin, 'git'), '#!/bin/sh\nif [ "$1" = worktree ] && [ "$2" = remove ]; then echo "fatal: removal failed" >&2; exit 128; fi\nexec /usr/bin/git "$@"\n');
  await chmod(path.join(bin, 'git'), 0o755);
  const prior = process.env.PATH; process.env.PATH = bin + path.delimiter + prior;
  t.after(() => { process.env.PATH = prior; });
  await assert.rejects(workspace.removeWorker(worker));
  await assert.rejects(workspace.cleanup({ ...state, runId: 'retain-on-error' }));
  assert.equal(await readFile(path.join(worker, 'partial.txt'), 'utf8'), 'do not lose');
  assert.equal(await workspace.head(worker), state.snapshotCommit);
  assert.deepEqual(await archives(root), []);
});

test('persistent context survives release but successful rebaseline discards the superseded checkout', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot: root });
  const state = await workspace.prepare('context');
  const worker = await workspace.createWorker('context', 'worker', state.snapshotCommit, { contextKey: 'shared' });
  await writeFile(path.join(worker, 'old-unmerged.txt'), 'previous task state');
  await workspace.removeWorker(worker, { preserveContext: true });
  assert.equal(await readFile(path.join(worker, 'old-unmerged.txt'), 'utf8'), 'previous task state');
  const next = await workspace.createWorker('context', 'worker', state.snapshotCommit, { contextKey: 'shared' });
  assert.equal(next, worker);
  assert.deepEqual(await archives(root), []);
  await assert.rejects(stat(path.join(next, 'old-unmerged.txt')), { code: 'ENOENT' });
  assert.deepEqual(await readdir(path.dirname(next)), ['shared'], 'transaction rollback checkout must be removed after success');
  await workspace.cleanup({ integrationPath: next, runId: 'context' });
  assert.equal(await workspace.head(next), state.snapshotCommit, 'run cleanup must preserve the active context');
  await workspace.removeWorker(next);
  await assert.rejects(stat(next), { code: 'ENOENT' });
});

test('reserve writes never invalidate unrelated project review or enter ordinary Git add', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot: root });
  const state = await workspace.prepare('review');
  const input = await createReviewInputWatch({ projectRoot: root, candidatePath: state.integrationPath, platform: 'linux' });
  t.after(() => input.close());
  await input.observe({ method: 'tool/started', params: { toolName: 'exec_command', arguments: { cmd: 'git status' } } });
  await writeFile(path.join(reserveOf(root), 'new-backup.txt'), 'not a business edit');
  await input.validate();
  await gitCommand(root, ['add', '.']);
  assert.equal((await gitCommand(root, ['diff', '--cached', '--name-only'])).trim(), '');
  await workspace.cleanup({ ...state, runId: 'review' });
});

test('repeated worker creation refuses to overwrite an existing live candidate', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-duplicate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot: root });
  const state = await workspace.prepare('duplicate');
  const worker = await workspace.createWorker('duplicate', 'worker', state.snapshotCommit);
  await writeFile(path.join(worker, 'partial.txt'), 'live candidate');
  await assert.rejects(workspace.createWorker('duplicate', 'worker', state.snapshotCommit), { code: 'WORKER_WORKSPACE_EXISTS' });
  assert.equal(await readFile(path.join(worker, 'partial.txt'), 'utf8'), 'live candidate');
  await workspace.cleanup({ ...state, runId: 'duplicate' });
});

test('baseline synchronization and refresh discard superseded checkouts without full archives', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-refresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = createGitWorkspaceManager({ projectRoot: root });
  const state = await workspace.prepare('refreshable');
  state.workerPath = await workspace.createWorker('refreshable', 'worker', state.snapshotCommit);
  await writeFile(path.join(state.integrationPath, 'sync-old.txt'), 'old integration');
  await workspace.syncIntegration(state.integrationPath, state.snapshotCommit);
  await writeFile(path.join(state.workerPath, 'worker-old.txt'), 'old worker');
  await writeFile(path.join(state.integrationPath, 'integration-old.txt'), 'old candidate');
  await writeFile(path.join(root, 'new-baseline.txt'), 'live change');
  await workspace.refresh(state);
  assert.deepEqual(await archives(root), []);
  for (const [source, file] of [[state.integrationPath, 'sync-old.txt'], [state.workerPath, 'worker-old.txt'], [state.integrationPath, 'integration-old.txt']])
    await assert.rejects(stat(path.join(source, file)), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(state.workerPath, 'new-baseline.txt'), 'utf8'), 'live change');
  assert.deepEqual((await readdir(state.runDir)).sort(), ['integration', 'worker-worker']);
  assert.equal((await gitCommand(root, ['worktree', 'list', '--porcelain'])).split('worktree ').length - 1, 3);
  await workspace.cleanup({ ...state, runId: 'refreshable' });
});

test('cleanup refuses a symlink workspace and never writes to an obsolete archive destination', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-symlink-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-outside-'));
  t.after(() => Promise.all([root, outside].map(dir => rm(dir, { recursive: true, force: true }))));
  const workspace = createGitWorkspaceManager({ projectRoot: root });
  const state = await workspace.prepare('symlink');
  const linked = path.join(state.runDir, 'worker-link');
  await symlink(outside, linked);
  await assert.rejects(workspace.removeWorker(linked), { code: 'WORKSPACE_CLEANUP_PATH_INVALID' });
  await symlink(outside, path.join(reserveOf(root), '归档'));
  await workspace.cleanup({ ...state, runId: 'symlink' });
  assert.deepEqual(await readdir(outside), []);
});

test('pre-upgrade temporary contexts remain resumable without reset or clean', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'branch-reserve-upgrade-'));
  const hash = createHash('sha256').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 12);
  const legacyBase = path.join(os.tmpdir(), 'llm-task-tree-worktrees', hash);
  t.after(() => Promise.all([root, legacyBase].map(dir => rm(dir, { recursive: true, force: true }))));
  const legacy = createGitWorkspaceManager({ projectRoot: root, tempRoot: os.tmpdir() });
  const state = await legacy.prepare('legacy');
  const worker = await legacy.createWorker('legacy', 'worker', state.snapshotCommit, { contextKey: 'old-session' });
  await writeFile(path.join(worker, 'partial.txt'), 'pre-upgrade edits');
  const current = createGitWorkspaceManager({ projectRoot: root });
  await assert.rejects(current.resumeWorker(worker, { contextKey: 'old-session' }), { code: 'CONTEXT_BUSY' });
  await assert.rejects(current.createWorker('new-session', 'worker', state.snapshotCommit, { contextKey: 'old-session' }), { code: 'CONTEXT_BUSY' });
  assert.equal(await readFile(path.join(worker, 'partial.txt'), 'utf8'), 'pre-upgrade edits');
  await legacy.removeWorker(worker, { preserveContext: true });
  const resumed = await current.resumePersistentWorker('old-session');
  assert.equal(resumed, worker);
  await current.resumeWorker(resumed, { contextKey: 'old-session' });
  assert.equal(await readFile(path.join(resumed, 'partial.txt'), 'utf8'), 'pre-upgrade edits');
  await current.removeWorker(resumed, { preserveContext: true });
  await current.removeWorker(resumed);
  await assert.rejects(stat(worker), { code: 'ENOENT' });
  assert.deepEqual(await archives(root), []);
  await legacy.cleanup({ ...state, runId: 'legacy' });
});
