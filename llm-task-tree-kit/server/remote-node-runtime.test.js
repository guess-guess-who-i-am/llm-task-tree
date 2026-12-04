import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm,symlink,readlink} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {buildRemoteNode, installRemoteNodeCode,supportsRemoteNode} from './remote-node-runtime.js';
import {runProcess,shellQuote} from './remote-ssh.js';

const filename='node-v22.1.0-linux-x64.tar.gz';
const checksum=data=>createHash('sha256').update(data).digest('hex');
test('downloads exact official platform archive, checks hash, cleans failed artifacts',async()=>{
 const content=Buffer.from('fixture official archive'),calls=[];
 const request=async url=>{calls.push(url);return new Response(url.endsWith('.txt')?`${checksum(content)}  ${filename}\n`:content);};
 const artifact=await buildRemoteNode({platform:'linux',arch:'x64'},{request});
 try{assert.deepEqual(await readFile(artifact.archive),content);assert.equal(artifact.sha256,checksum(content));assert.deepEqual(calls,['https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt',`https://nodejs.org/dist/v22.1.0/${filename}`]);}
 finally{await rm(artifact.temporary,{recursive:true,force:true});}
 await assert.rejects(buildRemoteNode({platform:'linux',arch:'x64'},{request:async url=>new Response(url.endsWith('.txt')?`${'0'.repeat(64)}  ${filename}`:content)}),/SHA-256/);
 await assert.rejects(buildRemoteNode({platform:'linux',arch:'riscv64'},{request:()=>{throw Error('must not download');}}),/暂不支持/);
 await assert.rejects(buildRemoteNode({platform:'linux',arch:'x64'},{request:async()=>new Response('unavailable',{status:503})}),/HTTP 503/);
 assert.equal(supportsRemoteNode({version:'20.20.2'}),false);assert.equal(supportsRemoteNode({version:'22.1.0'}),true);
});

test('remote installer atomically publishes concurrent installs, preserves project and rejects corruption',async t=>{
 const temporary=await mkdtemp(path.join(os.tmpdir(),'remote-node-install-'));
 t.after(()=>rm(temporary,{recursive:true,force:true}));
 const home=path.join(temporary,'account'),stage=path.join(temporary,'stage'),directory='node-v22.1.0-linux-x64';
 await mkdir(home);await mkdir(path.join(stage,directory,'bin'),{recursive:true});
 // A real executable exercises the installer's subprocess validation without a
 // platform-specific Node binary download in the unit test.
 await writeFile(path.join(stage,directory,'bin/node'),`#!/bin/sh\nexec ${shellQuote(process.execPath)} "$@"\n`,{mode:0o755});
 await symlink('node',path.join(stage,directory,'bin/npm'));
 const archive=path.join(temporary,'node.tgz');
 await runProcess('tar',['-czf',archive,'-C',stage,directory]);const content=await readFile(archive);
 const config={directory,sha256:checksum(content)};
 const runInstaller=config=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,['-e',installRemoteNodeCode,JSON.stringify(config)],{env:{...process.env,HOME:home}});
  let out='',err='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>err+=c);child.on('error',reject);
  child.on('close',code=>code===0?resolve(JSON.parse(out)):reject(Error(err)));child.stdin.end(content);
 });
 await writeFile(path.join(home,'project.txt'),'unchanged');
 const receipts=await Promise.all([runInstaller(config),runInstaller(config)]);
 assert.ok(receipts.every(receipt=>supportsRemoteNode(receipt)));
 const root=path.join(home,'.local/share/task-tree-remote/node');
 assert.equal(await readlink(path.join(root,'current')),path.join(root,directory));
 assert.deepEqual((await readdir(root)).sort(),['current',directory].sort());
 await assert.rejects(runInstaller({...config,sha256:'0'.repeat(64)}),/SHA-256/);
 assert.deepEqual((await readdir(root)).sort(),['current',directory].sort());
 assert.equal(await readFile(path.join(home,'project.txt'),'utf8'),'unchanged');
});
