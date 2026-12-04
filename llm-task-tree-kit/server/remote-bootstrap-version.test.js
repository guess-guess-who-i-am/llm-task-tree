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
      if (req.url === '/api/codex/runs?view=status') {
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
      if (script.includes?.('process.versions.node')) return JSON.stringify({ node: '/fixture-node', home: '/fixture-home',version:'22.1.0',platform:'linux',arch:'x64' });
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

test('idle supervised reload keeps the listener open and waits for the new runtime revision', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ssh-supervised-upgrade-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const project = path.join(root, 'project'), runtime = path.join(root, 'runtime');
  const stateBase = path.join(root, 'state');
  await mkdir(project, { recursive: true });
  await mkdir(path.join(runtime, 'server'), { recursive: true });
  await mkdir(path.join(runtime, 'scripts'), { recursive: true });
  await writeFile(path.join(project, 'task-tree.md'), '# preserved tree\n');
  await writeFile(path.join(runtime, 'scripts/install-linux-project.mjs'), '');
  await writeFile(path.join(runtime, 'server.js'), '// published runtime');
  const desiredRuntimeRevision = await runtimeRevision(runtime);
  let probesAfterIdleCheck = 0;
  let checkedRuns = false;
  let mutations = 0;
  const server = createServer((req, res) => {
    if (req.method === 'POST') { mutations++; res.writeHead(409); res.end(); return; }
    if (req.url === '/api/codex/runs?view=status') {
      checkedRuns = true;
      res.end(JSON.stringify({ runs: [] }));
      return;
    }
    const generation = checkedRuns ? ++probesAfterIdleCheck : 0;
    if (generation === 1) { res.end('starting'); return; }
    res.end(JSON.stringify({ root: generation === 2 ? root : project,
      runtimeRevision: generation >= 2 ? desiredRuntimeRevision : 'old-runtime',
      executionHost: { mode: 'ssh' }, pid: process.pid }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const directory = path.join(stateBase, createHash('sha256').update(await realpath(project)).digest('hex').slice(0, 24));
  await mkdir(directory, { recursive: true });
  const marker = path.join(directory, 'service.json');
  await writeFile(marker, JSON.stringify({ root: project, port, pid: process.pid, revision: 'old-bundle' }));

  const receipt = await bootstrapRemoteWorkspace({ projectRoot: project, runtime, revision: 'new-bundle', stateBase });
  assert.equal(server.listening, true, 'the supervisor keeps the public listener open during child replacement');
  assert.equal(server.address().port, port, 'existing SSH forwards retain their target port');
  assert.equal(mutations, 0, 'the bootstrap must not compete with the supervisor for reload ownership');
  assert.equal(probesAfterIdleCheck, 3, 'wait through an invalid response and a mismatched project');
  assert.equal(receipt.reused, true);
  assert.equal(receipt.port, port);
  assert.equal(receipt.runtimeRevision, desiredRuntimeRevision);
  assert.equal(receipt.updatePending, false);
  assert.equal(receipt.revision, 'new-bundle');
  assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), receipt,
    'service registration changes only after the target revision is observed on the same listener');
  assert.equal(await readFile(path.join(project, 'task-tree.md'), 'utf8'), '# preserved tree\n');
});

test('SSH bootstrap repairs stale registration without reloading a service already on the desired runtime',async t=>{
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'ssh-queue-reload-')));t.after(()=>rm(root,{recursive:true,force:true}));
 const runtime=path.join(root,'runtime'),stateBase=path.join(root,'state');await mkdir(path.join(runtime,'server'),{recursive:true});await mkdir(path.join(runtime,'scripts'));
 await writeFile(path.join(runtime,'server.js'),'// new code');const mutations=[];
 await writeFile(path.join(runtime,'scripts/install-linux-project.mjs'),'');
 const desired=await runtimeRevision(runtime);
 const server=createServer((req,res)=>{
  if(req.method==='POST'){mutations.push(req.url);res.writeHead(409);res.end(JSON.stringify({error:'PROJECT_BUSY'}));return;}
  res.end(JSON.stringify(req.url==='/api/codex/runs?view=status'?{runs:[]}:{root,runtimeRevision:desired,executionHost:{mode:'ssh'}}));
 });await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const directory=path.join(stateBase,createHash('sha256').update(await realpath(root)).digest('hex').slice(0,24));await mkdir(directory,{recursive:true});
 await writeFile(path.join(directory,'service.json'),JSON.stringify({root,port:server.address().port,pid:process.pid,revision:'old'}));
 const receipt=await bootstrapRemoteWorkspace({projectRoot:root,runtime,revision:'new',stateBase});
 assert.equal(receipt.updatePending,false);
 assert.equal(receipt.revision,'new');
 assert.deepEqual(mutations,[]);
});

test('failed upgrade installation leaves the existing idle service serving without a shutdown request',async t=>{
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'ssh-install-before-stop-')));t.after(()=>rm(root,{recursive:true,force:true}));
 const runtime=path.join(root,'runtime'),stateBase=path.join(root,'state');
 await mkdir(path.join(runtime,'server'),{recursive:true});await mkdir(path.join(runtime,'scripts'));
 await writeFile(path.join(runtime,'server.js'),'// new version');
 await writeFile(path.join(runtime,'scripts/install-linux-project.mjs'),"throw Object.assign(Error('injected ENOSPC'),{code:'ENOSPC'});");
 let shutdowns=0;
 const server=createServer((req,res)=>{
  if(req.method==='POST'){shutdowns++;res.writeHead(409);res.end('{"error":"fixture preserves listener"}');return;}
  res.end(JSON.stringify(req.url==='/api/codex/runs?view=status'?{runs:[]}:{root,runtimeRevision:'old',executionHost:{mode:'ssh'}}));
 });await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const port=server.address().port,directory=path.join(stateBase,createHash('sha256').update(root).digest('hex').slice(0,24));
 await mkdir(directory,{recursive:true});const marker=JSON.stringify({root,port,pid:process.pid,revision:'old'});
 await writeFile(path.join(directory,'service.json'),marker);
 await assert.rejects(bootstrapRemoteWorkspace({projectRoot:root,runtime,revision:'new',stateBase}),/injected ENOSPC/);
 assert.equal(shutdowns,0);assert.equal(await readFile(path.join(directory,'service.json'),'utf8'),marker);
 assert.equal((await fetch(`http://127.0.0.1:${port}/api/project`).then(response=>response.json())).runtimeRevision,'old');
});
