// Opt-in real SSH smoke test: node scripts/test-remote-ssh-live.mjs [existingTunnelUrl]
// Uses the saved hyf profile; never transfers model credentials or existing project files.
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRemoteSshManager, runProcess, shellQuote } from '../server/remote-ssh.js';

const kitDir = fileURLToPath(new URL('..', import.meta.url));
const projectRoot = '/home/hyf/memes';
const oldUrl = process.argv[2] || 'http://127.0.0.1:49931';
const info = await fetch(oldUrl + '/api/project').then(r => r.json());
assert.equal(info.root, projectRoot);
assert.equal(info.executionHost.mode, 'ssh');
const source = `
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {createAgentRuntime} from ${JSON.stringify(pathToFileURL(info.kitDir + '/server/agent-runtime.js').href)};
const root=${JSON.stringify(projectRoot)};
const started=Date.now();
const runtime=await createAgentRuntime({cwd:root});
const initializationMs=Date.now()-started;
let temporary;
try {
  const command=await runtime.call('exec_command',{command:'pwd; hostname; git --version'});
  assert.equal(command.exitCode,0);
  assert.ok(command.stdout.includes(root));
  assert.ok(command.stdout.includes(${JSON.stringify(info.executionHost.hostname)}));
  temporary=await mkdtemp(root+'/.remote-ssh-probe-');
  const file=temporary+'/probe.txt';
  const js='require("node:fs").writeFileSync('+JSON.stringify(file)+',"remote-tool-ok")';
  const write=await runtime.call('exec_command',{command:JSON.stringify(process.execPath)+' -e '+JSON.stringify(js)});
  assert.equal(write.exitCode,0);
  assert.equal((await runtime.call('read_file',{path:file})).content,'remote-tool-ok');
  const focus=await runtime.call('task_tree_focus',{});
  const tree=await runtime.call('task_tree_read',{});
  assert.ok(JSON.stringify(tree).includes('ROOT'));
  console.log(JSON.stringify({initializationMs,skillCount:runtime.skillCount,hookSourceCount:runtime.hookSources.length,remoteCommand:command.stdout.trim(),fileReadWrite:true,treeRead:true,focusRead:!!focus}));
} finally { await runtime.close(); if(temporary)await rm(temporary,{recursive:true,force:true}); }
`;
const encoded = Buffer.from(source).toString('base64');
const toolResult = await runProcess('ssh', ['-o','BatchMode=yes','-o','ConnectTimeout=12','hyf',
  '/home/hyf/.local/bin/node --input-type=module -e ' + shellQuote('await import("data:text/javascript;base64,' + encoded + '")')]);
console.log('PASS real remote Agent tools', toolResult.trim());
const marker = '/home/hyf/.local/share/task-tree-remote/projects/3dc963cdfe203e0d530b190c/service.json';
const readMarker = async () => JSON.parse(await runProcess('ssh',['-o','BatchMode=yes','hyf','cat '+shellQuote(marker)]));
const before = await readMarker();
const manager = createRemoteSshManager({kitDir});
const profile = (await manager.list()).profiles.find(p => p.host === 'hyf' && p.projectRoot === projectRoot);
assert.ok(profile);
await manager.disconnect(profile.id);
const stillRunning = await runProcess('ssh',['-o','BatchMode=yes','hyf', 'curl -fsS '+shellQuote('http://127.0.0.1:'+before.port+'/api/project')]);
assert.equal(JSON.parse(stillRunning).root,projectRoot);
const started = Date.now();
const job = await manager.connect({id:profile.id});
while(job.status === 'running') await new Promise(resolve => setTimeout(resolve,500));
assert.equal(job.status,'completed',job.error);
const after = await readMarker();
assert.equal(after.pid,before.pid);
assert.equal(after.port,before.port);
assert.equal(job.reused,true);
const reconnected = await fetch(job.url+'/api/project').then(r=>r.json());
assert.equal(reconnected.root,projectRoot);
assert.equal(reconnected.executionHost.hostname,info.executionHost.hostname);
console.log('PASS disconnect/reconnect preserves remote backend',JSON.stringify({reconnectMs:Date.now()-started,pid:after.pid,remotePort:after.port,url:job.url,profileId:profile.id,reused:job.reused}));
