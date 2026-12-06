import {fileURLToPath} from 'node:url';import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';import path from 'node:path';import os from 'node:os';
test('reinstall keeps active login lease; bootstrap transient failure recovers without permanent service loss',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'worker-login-install-'));const bin=path.join(root,'bin');await mkdir(bin);
 const marker=path.join(root,'active'),calls=path.join(root,'calls');
 await writeFile(path.join(bin,'launchctl'),`#!/bin/sh\nprintf '%s\\n' "$1" >> '${calls}'\ncase "$1" in\nprint) test -e '${marker}';;\nbootout) rm -f '${marker}';;\nbootstrap) if test -e '${root}/fail-once'; then rm '${root}/fail-once';exit 5;fi;touch '${marker}';;\nesac\n`,{mode:0o700});
 const invoke=(...args)=>spawnSync(process.execPath,[fileURLToPath(new URL('./install-shared-worker-macos.mjs',import.meta.url)),...args],{encoding:'utf8',env:{...process.env,HOME:root,PATH:bin+':/usr/bin:/bin'}});
 try{
  await writeFile(path.join(root,'fail-once'),'');const first=invoke('--login');assert.equal(first.status,0,first.stderr);
  const before=await readFile(calls,'utf8');const again=invoke();assert.equal(again.status,0,again.stderr);assert.equal(JSON.parse(again.stdout).changed,false);
  const extra=(await readFile(calls,'utf8')).slice(before.length);assert.equal(extra,'print\n');
  assert.match(await readFile(path.join(root,'Library/LaunchAgents/local.task-tree.shared-agent.plist'),'utf8'),/<key>KeepAlive<\/key><true\/>/);
  assert.equal(invoke('--no-login').status,0);assert.match(await readFile(path.join(root,'Library/LaunchAgents/local.task-tree.shared-agent.plist'),'utf8'),/<key>KeepAlive<\/key><false\/>/);
 }finally{await rm(root,{recursive:true,force:true});}
});
