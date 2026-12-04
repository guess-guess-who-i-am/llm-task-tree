import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {gunzipSync} from 'node:zlib';
import { buildRemoteBundle, createRemoteSshManager, normalizeSshProfile, runProcess, shellQuote, sshArguments } from './remote-ssh.js';
import { bootstrapRemoteWorkspace } from '../scripts/remote-workspace-bootstrap.mjs';
import {installFixtureSupervisor} from './fixtures/shared-runtime-fixture.mjs';

test('SSH aliases, paths and shell quoting preserve exact arguments', async () => {
  const profile = normalizeSshProfile({ host: 'hyf', projectRoot: "/home/hyf/project's space" });
  const args = sshArguments(profile, '/tmp/tt-socket');
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('ExitOnForwardFailure=yes'));
  assert.ok(!args.includes('-p'), 'inherit SSH alias port and identity');
  assert.equal(await runProcess('sh', ['-c', `printf %s ${shellQuote(profile.projectRoot)}`]), profile.projectRoot);
  for (const input of [{host:'-bad',projectRoot:'/a'}, {host:'hyf',projectRoot:'/'}, {host:'hyf',projectRoot:'relative'}, {host:'hyf',projectRoot:'/a',port:0.5}]) assert.throws(() => normalizeSshProfile(input));
});

test('runtime archive contains protocols and assets, excludes project data and credentials', async () => {
  const bundle = await buildRemoteBundle(path.resolve(import.meta.dirname, '..'));
  try {
    const files = await runProcess('tar', ['-tzf', bundle.archive]);
    // bsdtar on macOS hides AppleDouble entries from its listing; inspect the
    // actual tar headers that GNU tar on Linux receives instead.
    const tar=gunzipSync(await readFile(bundle.archive));
    for(let offset=0;offset+512<=tar.length;){
      const header=tar.subarray(offset,offset+512),name=header.subarray(0,100).toString().replace(/\0.*$/s,'');
      if(!name)break;
      assert.ok(!name.split('/').some(part=>part.startsWith('._')),'runtime archive must exclude macOS metadata sidecars that alter Linux revision identity');
      const size=parseInt(header.subarray(124,136).toString().replace(/\0.*$/s,'').trim()||'0',8);
      offset+=512+Math.ceil(size/512)*512;
    }
    for (const file of ['server.js','public/remote-ssh.js','scripts/remote-workspace-bootstrap.mjs','AGENTS.task-tree.md','AGENTS.node-writing.md','templates/task-tree.starter.md','skills/task-tree-grill/SKILL.md']) assert.ok(files.includes('./'+file), file);
    assert.doesNotMatch(files, /(?:^|\/)\.env|api-connections\.json|\.ssh\/|\.git\/|\.test\.js|\.(?:orig|bak)$|\.\/server\/(?:fixtures|backups)\/|\.\/task-tree\.md|\/steps\/|\/worker\//m);
    const manifest=JSON.parse(await runProcess('tar',['-xOzf',bundle.archive,'./package.json']));
    const lock=JSON.parse(await runProcess('tar',['-xOzf',bundle.archive,'./package-lock.json']));
    const checkout=path.resolve(import.meta.dirname,'..');
    const canonical=await readFile(path.join(checkout,'llm-task-tree-kit/server/execution-reassessment.js')).then(()=>path.join(checkout,'llm-task-tree-kit'),()=>checkout);
    assert.equal(await runProcess('tar',['-xOzf',bundle.archive,'./server/execution-reassessment.js']),
      await readFile(path.join(canonical,'server/execution-reassessment.js'),'utf8'),'remote bundles must use the canonical Kit runtime');
    assert.equal(manifest.dependencies['@vscode/ripgrep'],lock.packages['node_modules/@vscode/ripgrep'].version);
    for(const arch of ['x64','arm64'])assert.deepEqual(lock.packages[`node_modules/@vscode/ripgrep-linux-${arch}`].os,['linux'],
      'SSH installs must resolve remote Linux binaries rather than copying a macOS executable');
  } finally { await rm(bundle.temporary, { recursive:true, force:true }); }
});

test('SSH output preserves Unicode split between process chunks',async()=>{
  const code='const b=Buffer.from("中文回执");process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.write(b.subarray(1)),30);';
  assert.equal(await runProcess(process.execPath,['-e',code]),'中文回执');
});

test('parallel connection requests share deployment, persisted aliases survive manager recreation, identity mismatch fails', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(),'ssh-manager-'));
  await mkdir(path.join(home,'.ssh')); await writeFile(path.join(home,'.ssh/config'),'Host hyf other\n HostName 192.168.4.194\nHost *.example.com\n');
  const calls = [];
  let release; const barrier = new Promise(resolve => { release = resolve; });
  const run = async (cmd, args) => {
    calls.push(args);
    const last = args.at(-1);
    if (last.includes?.('process.versions.node')) { await barrier; return JSON.stringify({node:'/home/hyf/.local/bin/node',home:'/home/hyf',version:'22.1.0',platform:'linux',arch:'x64'}); }
    if (last.includes?.('remote-workspace-bootstrap.mjs')) return JSON.stringify({port:5518,root:'/home/hyf/memes',hostname:'remote',revision:'test',reused:true});
    return '';
  };
  const bundleBuilder = async () => ({temporary:await mkdtemp(path.join(os.tmpdir(),'ssh-bundle-')),archive:'/unused',revision:'test'});
  let mismatch = false;
  const probe = async () => ({root:mismatch?'/wrong':'/home/hyf/memes',executionHost:{mode:'ssh',hostname:'remote'}});
  try {
    const manager = createRemoteSshManager({kitDir:'/kit',homeDir:home,run,bundleBuilder,probe});
    const input = {host:'hyf',projectRoot:'/home/hyf/memes'};
    const [a,b] = await Promise.all([manager.connect(input),manager.connect(input)]);
    assert.equal(a.id,b.id); release();
    while(a.status === 'running') await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(a.status,'completed',a.error);
    assert.equal(calls.filter(args=>args.at(-1).includes?.('remote-workspace-bootstrap.mjs')).length,1);
    assert.deepEqual((await manager.list()).aliases,['hyf','other']);
    const fresh = createRemoteSshManager({kitDir:'/kit',homeDir:home,run,bundleBuilder,probe});
    assert.equal((await fresh.list()).profiles[0].host,'hyf');
    mismatch = true;
    const failed = await fresh.connect({id:a.profileId});
    while(failed.status === 'running') await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(failed.status,'failed'); assert.match(failed.error,/身份/);
    assert.ok(calls.some(args=>args.includes('cancel')), 'failed identity probe closes its new tunnel');
    await manager.disconnect(a.profileId);
    assert.ok(calls.some(args=>args.includes('exit')));
  } finally { await rm(home,{recursive:true,force:true}); }
});

test('concurrent remote bootstrap creates one backend, reconnect preserves tree and live service', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'ssh-bootstrap-'));
  const root = path.join(dir,'project'), runtime=path.join(dir,'runtime');
  await mkdir(path.join(runtime,'scripts'),{recursive:true}); await mkdir(root);
  await writeFile(path.join(root,'task-tree.md'),'existing tree');
  await writeFile(path.join(runtime,'scripts/install-linux-project.mjs'),`if(!process.argv.includes('--preserve-existing-trees'))throw Error('must preserve tree');`);
  await installFixtureSupervisor(runtime);
  await writeFile(path.join(runtime,'server.js'),`const http=require('node:http'),fs=require('node:fs');const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({root:process.env.TASK_TREE_PROJECT_ROOT,executionHost:{mode:'ssh'}}))});server.listen(0,'127.0.0.1',()=>fs.writeFileSync(process.env.TASK_TREE_REMOTE_READY_FILE,JSON.stringify({port:server.address().port})));`);
  let service;
  try {
    const config={projectRoot:root,runtime,revision:'v1',stateBase:path.join(dir,'state')};
    const [a,b]=await Promise.all([bootstrapRemoteWorkspace(config),bootstrapRemoteWorkspace(config)]);
    service=a;
    assert.equal(a.pid,b.pid); assert.equal(a.port,b.port); assert.notEqual(a.reused,b.reused);
    const again=await bootstrapRemoteWorkspace({...config,revision:'v2'});
    assert.equal(again.pid,a.pid);assert.equal(again.revision,'v1','do not replace active service to upgrade runtime');
    assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),'existing tree');
    assert.equal((await readFile(path.join(root,'.task-tree-port'),'utf8')).trim(),String(a.port));
    await rm(path.join(root,'.task-tree-port'));
    await bootstrapRemoteWorkspace(config);
    assert.equal((await readFile(path.join(root,'.task-tree-port'),'utf8')).trim(),String(a.port),'reconnect repairs MCP port discovery');
  } finally { if(service?.pid) process.kill(service.pid,'SIGTERM'); await rm(dir,{recursive:true,force:true}); }
});

test('remote installation retains one previous configuration instead of a backup directory per restart',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'ssh-backup-retention-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const root=path.join(dir,'project'),runtime=path.join(dir,'runtime'),stateBase=path.join(dir,'state');
 await mkdir(path.join(runtime,'scripts'),{recursive:true});await mkdir(root);
 await writeFile(path.join(runtime,'scripts/install-linux-project.mjs'),'');
 await installFixtureSupervisor(runtime);
 await writeFile(path.join(runtime,'server.js'),`const http=require('node:http'),fs=require('node:fs');const server=http.createServer((req,res)=>res.end(JSON.stringify({root:process.env.TASK_TREE_PROJECT_ROOT,executionHost:{mode:'ssh'}})));server.listen(Number(process.env.PORT),'127.0.0.1',()=>fs.writeFileSync(process.env.TASK_TREE_REMOTE_READY_FILE,JSON.stringify({port:server.address().port})));`);
 let service;t.after(()=>{if(service?.pid)try{process.kill(service.pid,'SIGTERM');}catch{}});
 for(let cycle=0;cycle<3;cycle++){
  await writeFile(path.join(root,'AGENTS.md'),`configuration ${cycle}`);
  const previousPort=service?.port;
  service=await bootstrapRemoteWorkspace({projectRoot:root,runtime,revision:'test',stateBase});
  if(previousPort)assert.equal(service.port,previousPort,'stopped services preserve existing browser and SSH forwarding ports');
  const [project]=await readdir(stateBase),backups=path.join(stateBase,project,'install-backups');
  assert.deepEqual(await readdir(backups),['latest']);
  assert.equal(await readFile(path.join(backups,'latest/AGENTS.md'),'utf8'),`configuration ${cycle}`);
  process.kill(service.pid,'SIGTERM');
  for(let tries=0;tries<100;tries++){
   try{process.kill(service.pid,0);await new Promise(r=>setTimeout(r,10));}catch{break;}
  }
 }
});

test('failed remote installation retries also retain only one recoverable configuration',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'ssh-failed-retention-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const root=path.join(dir,'project'),runtime=path.join(dir,'runtime'),stateBase=path.join(dir,'state');
 await mkdir(root);await mkdir(path.join(runtime,'scripts'),{recursive:true});
 await writeFile(path.join(root,'AGENTS.md'),'keep these instructions');
 await writeFile(path.join(runtime,'scripts/install-linux-project.mjs'),`throw Error('injected installation failure')`);
 for(let cycle=0;cycle<3;cycle++){
  await assert.rejects(bootstrapRemoteWorkspace({projectRoot:root,runtime,revision:'test',stateBase}),/injected installation failure/);
  const [project]=await readdir(stateBase),backups=path.join(stateBase,project,'install-backups');
  assert.deepEqual(await readdir(backups),['latest']);
  assert.equal(await readFile(path.join(backups,'latest/AGENTS.md'),'utf8'),'keep these instructions');
 }
});

test('remote bootstrap loads persistent network configuration before Node starts, preserving loopback access', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ssh-network-'));
  const root = path.join(dir, 'project'), runtime = path.join(dir, 'runtime'), configDir = path.join(dir, 'config');
  await mkdir(path.join(runtime, 'scripts'), { recursive: true }); await mkdir(root); await mkdir(configDir);
  await writeFile(path.join(configDir, 'network.json'), JSON.stringify({ HTTPS_PROXY: 'http://127.0.0.1:17891', HTTP_PROXY: 'http://127.0.0.1:17891', NO_PROXY: 'internal.example', MODEL_AGENT_MAIN_MODEL: 'must-not-inject' }));
  await writeFile(path.join(runtime, 'scripts/install-linux-project.mjs'), '');
  await installFixtureSupervisor(runtime);
  await writeFile(path.join(runtime, 'server.js'), `const http=require('node:http'),fs=require('node:fs');const server=http.createServer((req,res)=>res.end(JSON.stringify({root:process.env.TASK_TREE_PROJECT_ROOT,executionHost:{mode:'ssh'},network:Object.fromEntries(['HTTPS_PROXY','HTTP_PROXY','NODE_USE_ENV_PROXY','NO_PROXY'].map(k=>[k,process.env[k]]))})));server.listen(0,'127.0.0.1',()=>fs.writeFileSync(process.env.TASK_TREE_REMOTE_READY_FILE,JSON.stringify({port:server.address().port})));`);
  let service;
  try {
    const config = { projectRoot: root, runtime, revision: 'network', stateBase: path.join(dir, 'state'), globalEnvFile: path.join(configDir, '.env') };
    service = await bootstrapRemoteWorkspace(config);
    const info = await fetch(`http://127.0.0.1:${service.port}/api/project`).then(r => r.json());
    assert.equal(info.network.HTTPS_PROXY, 'http://127.0.0.1:17891');
    assert.equal(info.network.HTTP_PROXY, 'http://127.0.0.1:17891');
    assert.equal(info.network.NODE_USE_ENV_PROXY, '1');
    for (const host of ['internal.example', 'localhost', '127.0.0.1', '::1']) assert.ok(info.network.NO_PROXY.split(',').includes(host));
    assert.equal((await bootstrapRemoteWorkspace(config)).pid, service.pid, 'reconnect preserves service and its network');
  } finally { if (service?.pid) process.kill(service.pid, 'SIGTERM'); await rm(dir, { recursive: true, force: true }); }
});

test('dependency download retries a mirror only on network errors, not broken package installs', async () => {
  for (const failure of ['ETIMEDOUT network download', 'ELIFECYCLE broken install']) {
    const home = await mkdtemp(path.join(os.tmpdir(), 'ssh-install-'));
    const installs = [];
    const run = async (_command, args) => {
      const script = args.at(-1);
      if (script.includes('process.versions.node')) return JSON.stringify({ node: '/usr/bin/node', home: '/home/hyf',version:'22.1.0',platform:'linux',arch:'x64' });
      if (script.startsWith('test -f')) throw Error('not installed');
      if (script.includes('npm ci')) { installs.push(script); if (installs.length === 1) throw Error(failure); }
      if (script.includes('remote-workspace-bootstrap.mjs')) return JSON.stringify({ port: 5518, root: '/home/hyf/memes', hostname: 'remote' });
      return '';
    };
    try {
      const manager = createRemoteSshManager({ kitDir: '/kit', homeDir: home, run,
        bundleBuilder: async () => ({ temporary: await mkdtemp(path.join(os.tmpdir(), 'ssh-archive-')), archive: '/unused', revision: 'test' }),
        probe: async () => ({ root: '/home/hyf/memes', executionHost: { mode: 'ssh', hostname: 'remote' } }) });
      const job = await manager.connect({ host: 'hyf', projectRoot: '/home/hyf/memes' });
      while (job.status === 'running') await new Promise(resolve => setTimeout(resolve, 5));
      if (failure.startsWith('ETIMEDOUT')) {
        assert.equal(job.status, 'completed', job.error); assert.equal(installs.length, 2);
        assert.match(installs[1], /registry.npmmirror.com/);
      } else { assert.equal(job.status, 'failed'); assert.equal(installs.length, 1); }
    } finally { await rm(home, { recursive: true, force: true }); }
  }
});

test('Node 20 SSH host prepares a private Node 22 before dependencies and bootstrap', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'ssh-node20-'));
  t.after(() => rm(home, {recursive:true, force:true}));
  const environment = {node:'/usr/local/bin/node',version:'20.20.2',home:'/home/fqd',platform:'linux',arch:'x64'};
  const installed = {...environment,node:'/home/fqd/.local/share/task-tree-remote/node/node-v22.1.0-linux-x64/bin/node',version:'22.1.0'};
  const calls = []; let downloads=0, artifact;
  const run = async (_command,args,options) => {
    const script = args.at(-1); calls.push({script,options});
    if(script.includes('task-tree-node-install')) return JSON.stringify(installed);
    if(script.includes('process.versions.node')) {
      if(script.includes('throw Error("需要 Node 22')) throw Error('需要 Node 22 或更新版本');
      return JSON.stringify(environment);
    }
    if(script.startsWith('test -f')) throw Error('not installed');
    if(script.includes('remote-workspace-bootstrap.mjs')) return JSON.stringify({port:5518,root:'/project',hostname:'remote'});
    return '';
  };
  const manager=createRemoteSshManager({kitDir:'/kit',homeDir:home,run,
    nodeBuilder:async env => {downloads++;assert.equal(env.version,'20.20.2');const temporary=await mkdtemp(path.join(os.tmpdir(),'ssh-node-artifact-'));artifact=temporary;return {temporary,archive:path.join(temporary,'node.tgz'),directory:'node-v22.1.0-linux-x64',sha256:'a'.repeat(64)};},
    bundleBuilder:async()=>({temporary:await mkdtemp(path.join(os.tmpdir(),'ssh-runtime-')),archive:'/unused',revision:'test'}),
    probe:async()=>({root:'/project',executionHost:{mode:'ssh',hostname:'remote'}})});
  const job=await manager.connect({host:'fqd',projectRoot:'/project'});
  while(job.status==='running') await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(job.status,'completed',job.error);assert.equal(downloads,1);
  assert.ok(calls.find(c=>c.script.includes('npm ci')).script.includes(path.posix.dirname(installed.node)));
  assert.ok(calls.find(c=>c.script.includes('remote-workspace-bootstrap.mjs')).script.startsWith(shellQuote(installed.node)));
  await assert.rejects(readFile(path.join(artifact,'node.tgz')), {code:'ENOENT'});
});

test('explicit old Node path reports configuration error without overriding it',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'ssh-explicit-node-'));t.after(()=>rm(home,{recursive:true,force:true}));
 let installations=0;
 const manager=createRemoteSshManager({kitDir:'/kit',homeDir:home,nodeBuilder:async()=>{installations++;throw Error('must not install');},
  run:async(_command,args)=>args.at(-1).includes('process.versions.node')?JSON.stringify({node:'/custom/node',version:'20.20.2',home:'/home/fqd',platform:'linux',arch:'x64'}):''});
 const job=await manager.connect({host:'fqd',projectRoot:'/project',nodePath:'/custom/node'});
 while(job.status==='running')await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal(job.status,'failed');assert.equal(installations,0);assert.match(job.error,/指定的 Node 20.20.2.*清空路径/);
});

test('blocked SSH forwarding reports the server policy and closes only the failed tunnel',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'ssh-forward-denied-'));t.after(()=>rm(home,{recursive:true,force:true}));
 const calls=[];
 const manager=createRemoteSshManager({kitDir:'/kit',homeDir:home,
  run:async(_command,args)=>{
   calls.push(args);const script=args.at(-1);
   if(args.includes('-W'))throw Error('channel 0: open failed: administratively prohibited: open failed');
   if(script.includes('process.versions.node'))return JSON.stringify({node:'/private/node',home:'/home/fqd',version:'22.1.0',platform:'linux',arch:'x64'});
   if(script.includes('remote-workspace-bootstrap.mjs'))return JSON.stringify({port:5518,root:'/project',hostname:'remote'});
   return '';
  },
  nodeBuilder:()=>{throw Error('must reuse installed Node');},
  bundleBuilder:async()=>({temporary:await mkdtemp(path.join(os.tmpdir(),'ssh-bundle-denied-')),archive:'/unused',revision:'test'}),
  probe:async()=>{throw Error('fetch failed');}});
 const job=await manager.connect({host:'fqd',projectRoot:'/project'});
 while(job.status==='running')await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal(job.status,'failed');assert.match(job.error,/AllowTcpForwarding local.*PermitOpen 127.0.0.1:\*/);
 assert.ok(calls.some(args=>args.includes('cancel')));assert.ok(!calls.some(args=>args.includes('exit')),'retain SSH sessions and completed remote work');
});
