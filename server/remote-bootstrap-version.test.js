import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runtimeRevision } from './runtime-revision.js';
import { bootstrapRemoteWorkspace } from '../scripts/remote-workspace-bootstrap.mjs';
import { createRemoteSshManager } from './remote-ssh.js';

for (const scenario of ['current', 'changed', 'legacy', 'marker-only-stale', 'desired-unknown']) {
  test(`remote reuse preserves service and reports actual runtime (${scenario})`, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ssh-version-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = await realpath(dir), runtime = path.join(root, 'runtime'), stateBase = path.join(root, 'state');
    await mkdir(path.join(runtime, 'server'), { recursive: true });
    await mkdir(path.join(runtime, 'scripts'));
    await writeFile(path.join(runtime, 'server.js'), '// fixture, never executed');
    const desiredRuntimeRevision = await runtimeRevision(runtime);
    const loaded = scenario === 'legacy' ? undefined : scenario === 'changed' ? 'old-runtime' : desiredRuntimeRevision;
    let requests = 0, shutdownRequests = 0;
    const server = createServer((req, res) => {
      requests++;
      if (req.url === '/api/shutdown') shutdownRequests++;
      if (req.url === '/api/codex/runs') {
        res.end(JSON.stringify({ runs: scenario === 'current' ? [] : [{ status: 'running' }] }));
        return;
      }
      res.end(JSON.stringify({ root, runtimeRevision: loaded, executionHost: { mode: 'ssh' }, pid: 12345 }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const port = server.address().port;
    const directory = path.join(stateBase, createHash('sha256').update(root).digest('hex').slice(0, 24));
    await mkdir(directory, { recursive: true });
    const marker = path.join(directory, 'service.json');
    const original = JSON.stringify({ root, port, pid: 12345, revision: scenario === 'marker-only-stale' ? 'old-bundle' : 'bundle-v1' });
    await writeFile(marker, original);
    const receipt = await bootstrapRemoteWorkspace({ projectRoot: root,
      runtime: scenario === 'desired-unknown' ? path.join(root, 'unavailable-runtime') : runtime,
      revision: 'bundle-v1', stateBase });
    assert.equal(receipt.reused, true);
    assert.equal(receipt.port, port);
    assert.equal(receipt.pid, 12345);
    assert.equal(receipt.runtimeRevision, loaded || null);
    assert.equal(receipt.desiredRuntimeRevision, scenario === 'desired-unknown' ? null : desiredRuntimeRevision);
    assert.equal(receipt.desiredRevision, 'bundle-v1');
    assert.equal(receipt.updatePending, scenario !== 'current');
    if (receipt.updatePending) assert.match(receipt.warning, /保留|待更新/);
    assert.equal(await readFile(marker, 'utf8'), original, 'do not overwrite service identity with desired version');
    assert.equal(shutdownRequests, 0, 'active/unknown services must never be stopped for an upgrade');
    assert.ok(requests >= 1, 'the live service must be checked before reuse');
  });
}

test('SSH manager exposes pending runtime warning to its real UI consumer', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ssh-manager-version-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const warning = '远程运行时待更新；已保留原服务和运行成果。';
  const manager = createRemoteSshManager({ kitDir: '/fixture-kit', homeDir: home,
    run: async (_command, args) => {
      const script = args.at(-1);
      if (script.includes?.('process.versions.node')) return JSON.stringify({ node: '/fixture-node', home: '/fixture-home' });
      if (script.includes?.('remote-workspace-bootstrap.mjs')) return JSON.stringify({ root: '/fixture-project', hostname: 'fixture-host',
        port: 5453, reused: true, revision: 'old-bundle', runtimeRevision: 'old-runtime',
        desiredRevision: 'new-bundle', desiredRuntimeRevision: 'new-runtime', updatePending: true, warning });
      return '';
    },
    bundleBuilder: async () => ({ temporary: await mkdtemp(path.join(os.tmpdir(), 'ssh-version-bundle-')), archive: '/unused', revision: 'new-bundle' }),
    probe: async () => ({ root: '/fixture-project', executionHost: { mode: 'ssh', hostname: 'fixture-host' } }) });
  const job = await manager.connect({ host: 'fixture-host', projectRoot: '/fixture-project' });
  const deadline = Date.now() + 1000;
  while (job.status === 'running' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(job.status, 'completed', job.error);
  assert.equal(job.updatePending, true);
  assert.equal(job.warning, warning);
  assert.equal(job.runtimeRevision, 'old-runtime', 'must not confuse archive revision with executable revision');
  assert.equal(job.desiredRuntimeRevision, 'new-runtime');
  assert.match(job.message, /待更新/);
});

test('idle stale remote service is gracefully replaced without changing project trees', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ssh-idle-upgrade-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const project = path.join(root, 'project'), runtime = path.join(root, 'runtime');
  const stateBase = path.join(root, 'state');
  await mkdir(project, {recursive:true}); await mkdir(path.join(runtime, 'server'), {recursive:true}); await mkdir(path.join(runtime, 'scripts'), {recursive:true});
  await writeFile(path.join(project, 'task-tree.md'), '# preserved tree\n');
  await writeFile(path.join(runtime, 'scripts/install-linux-project.mjs'), '');
  await writeFile(path.join(runtime, 'server/runtime-revision.js'), await readFile(new URL('./runtime-revision.js', import.meta.url)));
  await writeFile(path.join(runtime, 'server.js'), `
    import { createServer } from 'node:http';
    import { writeFileSync } from 'node:fs';
    import { dirname } from 'node:path';
    import { fileURLToPath } from 'node:url';
    import { runtimeRevision } from './server/runtime-revision.js';
    const root = process.env.TASK_TREE_PROJECT_ROOT;
    const revision = await runtimeRevision(dirname(fileURLToPath(import.meta.url)));
    const server = createServer((req, res) => {
      if (req.url === '/api/codex/runs') return res.end(JSON.stringify({runs:[]}));
      if (req.url === '/api/shutdown') { res.end(JSON.stringify({ok:true})); return setTimeout(() => server.close(), 20); }
      res.end(JSON.stringify({root, runtimeRevision:revision, executionHost:{mode:'ssh'}}));
    });
    server.listen(Number(process.env.PORT), '127.0.0.1', () => writeFileSync(process.env.TASK_TREE_REMOTE_READY_FILE,
      JSON.stringify({port:server.address().port})));
  `);
  const desiredRuntimeRevision = await runtimeRevision(runtime);
  const old = createServer(async (req, res) => {
    if (req.url === '/api/codex/runs') return res.end(JSON.stringify({runs:[]}));
    if (req.url === '/api/shutdown') { res.end(JSON.stringify({ok:true})); return setTimeout(() => old.close(), 20); }
    res.end(JSON.stringify({root:await realpath(project), runtimeRevision:'old-runtime', executionHost:{mode:'ssh'}}));
  });
  await new Promise(resolve => old.listen(0, '127.0.0.1', resolve));
  const oldPort = old.address().port;
  const directory = path.join(stateBase, createHash('sha256').update(await realpath(project)).digest('hex').slice(0, 24));
  await mkdir(directory, {recursive:true});
  await writeFile(path.join(directory, 'service.json'), JSON.stringify({root:project, port:oldPort, pid:process.pid, revision:'old-bundle'}));
  let receipt;
  try {
    receipt = await bootstrapRemoteWorkspace({projectRoot:project, runtime, revision:'new-bundle', stateBase});
    assert.equal(receipt.reused, false);
    assert.equal(receipt.updatePending, false);
    assert.equal(receipt.desiredRuntimeRevision, desiredRuntimeRevision);
    assert.equal(receipt.runtimeRevision, desiredRuntimeRevision);
    assert.equal(receipt.port, oldPort,'an idle upgrade must preserve existing SSH tunnel targets and browser URLs');
    assert.equal(await readFile(path.join(project, 'task-tree.md'), 'utf8'), '# preserved tree\n');
  } finally {
    if (receipt?.port) await fetch(`http://127.0.0.1:${receipt.port}/api/shutdown`, {method:'POST'}).catch(() => {});
    if (receipt?.pid) try { process.kill(receipt.pid, 'SIGTERM'); } catch {}
    await new Promise(resolve => old.close(resolve)).catch(() => {});
  }
});
