import test from 'node:test';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readdir,readFile,lstat,realpath,rm,utimes} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {retainRemoteRuntimeStorage,publishRemoteRuntime,sessionSupervisor,runtimeProcessPaths} from './remote-runtime-storage.js';

test('one host-wide current entry changes atomically after a release is ready',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-publication-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const base=path.join(root,'runtimes'),first=path.join(base,'a'.repeat(24)),second=path.join(base,'b'.repeat(24));
 for(const dir of [first,second])await mkdir(dir,{recursive:true});
 await writeFile(path.join(first,'.ready'),'');
 const current=await publishRemoteRuntime(first);assert.equal(await realpath(current),await realpath(first));
 await assert.rejects(publishRemoteRuntime(second),/ENOENT/);assert.equal(await realpath(current),await realpath(first));
 await writeFile(path.join(second,'.ready'),'');assert.equal(await publishRemoteRuntime(second),current);
 assert.equal(await realpath(current),await realpath(second));
});

test('protected authentication supervisors are distinguished from runtime consumers',()=>{
 assert.equal(sessionSupervisor('systemd',['/usr/lib/systemd/systemd','--user']),true);
 assert.equal(sessionSupervisor('(sd-pam)',['(sd-pam)']),true);
 assert.equal(sessionSupervisor('sshd',['sshd: hyf@notty']),true);
 assert.equal(sessionSupervisor('ssh-agent',['/usr/bin/ssh-agent','-D']),true);
 for(const [name,args] of [['node',['/usr/bin/node','server.js']],['bash',['/bin/bash']],['systemd',['/tmp/systemd','--user']],['sshd',['/usr/bin/node']]])assert.equal(sessionSupervisor(name,args),false);
});

test('remote releases share current code, retain one backup, and preserve live/recent/custom releases',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-retention-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const base=path.join(root,'runtimes');await mkdir(base);
 const releases=[];
 for(let i=0;i<7;i++){
  const dir=path.join(base,String(i).repeat(24));releases.push(dir);await mkdir(dir);
  await writeFile(path.join(dir,'server.js'),`release ${i}`);await writeFile(path.join(dir,'.ready'),'');
  await utimes(path.join(dir,'.ready'),new Date(0),new Date(0));
 }
 const [runtime,old,older,live,recent,custom,failedInstall]=releases;
 await rm(path.join(failedInstall,'.ready'));await utimes(failedInstall,new Date(0),new Date(0));
 await writeFile(path.join(old,'._server.js'),Buffer.from([0,5,22,7]));
 await utimes(path.join(recent,'.ready'),new Date(),new Date());await writeFile(path.join(custom,'unique-business.txt'),'must remain');
 const activePaths=async()=>[path.join(live,'server.js')];
 const result=await retainRemoteRuntimeStorage({runtime,activePaths});
 assert.equal(result.redirected.length,3);
 for(const file of [old,older,failedInstall]){assert.ok((await lstat(file)).isSymbolicLink());assert.equal(await realpath(file),await realpath(runtime));assert.equal(await readFile(path.join(file,'server.js'),'utf8'),'release 0');}
 for(const file of [live,recent,custom])assert.equal((await lstat(file)).isSymbolicLink(),false);
 assert.equal((await readdir(base)).filter(x=>x==='.previous').length,1);
 assert.equal((await retainRemoteRuntimeStorage({runtime,activePaths})).redirected.length,0);
});

test('unknown process state preserves all historical releases instead of guessing they are unused',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-protection-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const base=path.join(root,'runtimes'),runtime=path.join(base,'a'.repeat(24)),old=path.join(base,'b'.repeat(24));
 for(const file of [runtime,old]){await mkdir(file,{recursive:true});await writeFile(path.join(file,'.ready'),'');}
 await assert.rejects(retainRemoteRuntimeStorage({runtime,activePaths:async()=>{throw Error('process inventory unavailable');}}),/unavailable/);
 assert.equal((await lstat(old)).isSymbolicLink(),false);
 assert.ok(!(await readdir(base)).includes('.storage.lock'),'failed maintenance releases its lock');
});

test('a legacy server launched through current protects the release it may have loaded',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'runtime-legacy-process-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const base=path.join(root,'runtimes'),runtime=path.join(base,'a'.repeat(24)),old=path.join(base,'b'.repeat(24));
 for(const file of [runtime,old]){
  await mkdir(file,{recursive:true});await writeFile(path.join(file,'.ready'),'');await utimes(path.join(file,'.ready'),new Date(0),new Date(0));
 }
 const current=await publishRemoteRuntime(runtime);
 await retainRemoteRuntimeStorage({runtime,activePaths:async()=>[path.join(current,'server.js'),runtime]});
 assert.ok((await lstat(old)).isDirectory(),'current cannot tell which generation the legacy process is still executing');
 const settled=await retainRemoteRuntimeStorage({runtime,activePaths:async()=>[path.join(runtime,'server.js')]});
 assert.deepEqual(settled.redirected,[old]);
});


test('process titles longer than a filesystem name do not prevent safe runtime inventory',{skip:process.platform!=='linux',timeout:10000},async t=>{
 const title=path.join(os.tmpdir(),'x'.repeat(2048));
 const source=`process.title=${JSON.stringify(title)};process.stdout.write('ready');setInterval(()=>{},1000)`;
 const child=spawn(process.execPath,['-e',source,'x'.repeat(4096)],{stdio:['ignore','pipe','inherit']});
 t.after(async()=>{const closed=once(child,'close');child.kill();await closed;});
 await once(child.stdout,'data');
 const paths=await runtimeProcessPaths();
 assert.ok(paths.includes(title),'retain the literal reference even when it cannot be resolved as a filename');
 assert.ok(paths.includes(process.cwd()),'still inventory real runtime working directories');
});
