import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureProjectRuntime, ensureProjectServer, stablePortFor } from './projects.js';
import { runtimeRevision } from './runtime-revision.js';

async function versionedProject(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'project-runtime-state-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  await mkdir(path.join(root, 'server'));
  await mkdir(path.join(root, 'scripts'));
  await writeFile(path.join(root, 'server.js'), 'fixture');
  await writeFile(path.join(root, 'task-tree.md'), '# graph');
  return {root, revision: await runtimeRevision(root)};
}

test('read-only runtime inspection never refreshes a legacy service', async t => {
  const {root} = await versionedProject(t);
  const status = await ensureProjectRuntime(root, 12345, {
    runtime:{kitDir:root}, serving:{root}, refresh:false,
    refreshImpl:async () => assert.fail('read-only inspection must not refresh'),
    fetchImpl:async () => assert.fail('already validated serving identity')
  });
  assert.equal(status.updatePending, true);
});

test('current and successfully replaced runtimes return verified identities without pending warnings', async t => {
  const {root, revision} = await versionedProject(t);
  let serving = {root, runtimeRevision:revision, pid:43};
  let refreshes = 0;
  const options = {runtime:{kitDir:root}, fetchImpl:async () => new Response(JSON.stringify(serving)),
    refreshImpl:async () => {refreshes++; serving = {root, runtimeRevision:revision, pid:44};}};
  const current = await ensureProjectRuntime(root, 12345, options);
  assert.equal(current.updatePending, false);
  assert.equal(refreshes, 0);
  const replaced = await ensureProjectRuntime(root, 12345, {...options, serving:{root, runtimeRevision:'old'}});
  assert.equal(replaced.updatePending, false);
  assert.equal(replaced.pid, 44);
  assert.equal(replaced.updateWarning, undefined);
  assert.equal(refreshes, 1);
});

test('managed replacement tolerates the listener gap but never another project identity', async t => {
  const {root, revision} = await versionedProject(t);
  let probes = 0;
  const status = await ensureProjectRuntime(root, 12345, {
    runtime:{kitDir:root}, serving:{root, runtimeRevision:'old'}, refreshImpl:async () => {},
    fetchImpl:async () => {
      probes++;
      if (probes === 1) throw new Error('replacement between listeners');
      return new Response(JSON.stringify({root:probes === 2 ? os.tmpdir() : root, runtimeRevision:revision}));
    }, sleep:async () => {}
  });
  assert.equal(probes, 3);
  assert.equal(status.updatePending, false);
});

test('busy or unmanaged stale services remain reachable with an explicit pending update', async t => {
  const {root, revision} = await versionedProject(t);
  let refreshes = 0;
  const result = await ensureProjectServer(root, {
    fetchImpl: async () => new Response(JSON.stringify({root, runtimeRevision:'old', pid:42})),
    refreshImpl: async () => {refreshes++;},
    spawnImpl: () => {throw new Error('must preserve the serving instance');},
    timeoutMs:30, sleep:async () => {}
  });
  assert.equal(refreshes, 1);
  assert.equal(result.updatePending, true);
  assert.equal(result.desiredRevision, revision);
  assert.equal(result.runtimeRevision, 'old');
  assert.equal(result.pid, 42);
});

test('a legacy runtime without a stamp cannot be reported as current', async t => {
  const {root, revision} = await versionedProject(t);
  const result = await ensureProjectServer(root, {
    fetchImpl: async () => new Response(JSON.stringify({root})),
    refreshImpl: async () => {},
    spawnImpl: () => {throw new Error('must not duplicate legacy server');}
  });
  assert.equal(result.updatePending, true);
  assert.equal(result.desiredRevision, revision);
  assert.equal(result.runtimeRevision, null);
});

test('refresh errors preserve the existing URL but never claim the update succeeded', async t => {
  const {root} = await versionedProject(t);
  const result = await ensureProjectServer(root, {
    fetchImpl: async () => new Response(JSON.stringify({root, runtimeRevision:'old'})),
    refreshImpl: async () => {throw new Error('launcher unavailable');},
    spawnImpl: () => {throw new Error('must not duplicate server');}
  });
  assert.equal(result.updatePending, true);
  assert.match(result.updateWarning, /launcher unavailable/);
});

test('project switching refreshes a responding managed runtime instead of bypassing version checks', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'project-runtime-refresh-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  await writeFile(path.join(root, 'task-tree.md'), '# graph');
  await writeFile(path.join(root, 'server.js'), 'fixture');
  let refreshes = 0;
  const result = await ensureProjectServer(root, {
    fetchImpl: async () => new Response(JSON.stringify({root})),
    spawnImpl: () => {throw new Error('already serving; must not spawn another server');},
    refreshImpl: async (project, runtime, port) => {
      assert.equal(project, root); assert.equal(runtime.kitDir, root);
      assert.ok(port > 0); refreshes++;
    }
  });
  assert.equal(refreshes, 1);
  assert.equal(result.started, false);
});

test('switching preserves a validated fallback port rather than starting a second service', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'project-marker-refresh-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  await writeFile(path.join(root, 'task-tree.md'), '# graph');
  await writeFile(path.join(root, 'server.js'), 'fixture');
  await writeFile(path.join(root, '.task-tree-port'), '65000');
  const result = await ensureProjectServer(root, {
    fetchImpl: async url => {
      if (url.includes(':65000/')) return new Response(JSON.stringify({root}));
      throw new Error('preferred port does not serve this project');
    },
    refreshImpl: async (_, __, port) => assert.equal(port, 65000),
    spawnImpl: () => {throw new Error('must not spawn duplicate');}
  });
  assert.equal(result.port, 65000);
  await writeFile(path.join(root, '.task-tree-port'), '65001');
  const recovered = await ensureProjectServer(root, {
    fetchImpl: async url => new Response(JSON.stringify({root:url.includes(':65001/') ? os.tmpdir() : root})),
    refreshImpl: async () => {}, spawnImpl: () => {throw new Error('must not spawn');}
  });
  assert.equal(recovered.port, stablePortFor(root), 'another project on the marker port is ignored');
});

test('concurrent project opens share one startup operation', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'project-start-dedupe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'task-tree.md'), '# graph');
  await writeFile(path.join(root, 'server.js'), 'fixture');
  let spawns = 0;
  let serving = false;
  const fetchImpl = async () => {
    if (!serving) throw new Error('not started');
    return new Response(JSON.stringify({ root, runtimeRevision: 'fixture' }));
  };
  const spawnImpl = (_command,args,options) => {
    assert.equal(args[0],path.join(root,'scripts/project-service.mjs'));
    assert.equal(options.env.TASK_TREE_SHARED_RUNTIME,root);
    assert.equal(options.env.TASK_TREE_SERVER_OWNER_PID,String(process.pid),'temporary project switcher helpers belong to their caller');
    assert.equal(options.env.TASK_TREE_SERVICE_STATE_FILE,'');
    spawns++;
    serving = true;
    return { unref() {} };
  };
  const first = ensureProjectServer(root, { fetchImpl, spawnImpl, timeoutMs: 50, sleep: async () => {} });
  const second = ensureProjectServer(root, { fetchImpl, spawnImpl, timeoutMs: 50, sleep: async () => {} });
  await Promise.all([first, second]);
  assert.equal(spawns, 1, 'concurrent callers must share one spawn, never create duplicate services');
});
