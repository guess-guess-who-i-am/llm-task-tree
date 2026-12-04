import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,stat,chmod,symlink,readlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';

async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'incremental-integration-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'immutable.bin'),Buffer.alloc(1024*1024,7));
 await writeFile(path.join(root,'changed.txt'),'before');
 await writeFile(path.join(root,'removed.txt'),'remove');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('base');
 await writeFile(path.join(root,'changed.txt'),'after');await rm(path.join(root,'removed.txt'));
 await mkdir(path.join(root,'dir'));await writeFile(path.join(root,'dir/new.txt'),'new');
 await writeFile(path.join(root,'tool.sh'),'#!/bin/sh\n');await chmod(path.join(root,'tool.sh'),0o755);
 await symlink('changed.txt',path.join(root,'link'));
 const next=await manager.prepare('next',{materialize:false});
 return {root,manager,state,next};
}

test('a small integration delta preserves unchanged files and advances the exact recoverable version without a replacement checkout',async t=>{
 const {root,manager,state,next}=await fixture(t);
 const unchanged=await stat(path.join(state.integrationPath,'immutable.bin')),directory=await stat(state.integrationPath);
 const timings=[];manager.setTimingObserver(e=>timings.push(e));
 await manager.syncIntegration(state.integrationPath,next.snapshotCommit);
 assert.equal(await readFile(path.join(state.integrationPath,'changed.txt'),'utf8'),'after');
 assert.equal(await readFile(path.join(state.integrationPath,'dir/new.txt'),'utf8'),'new');
 await assert.rejects(stat(path.join(state.integrationPath,'removed.txt')),{code:'ENOENT'});
 assert.equal(await readlink(path.join(state.integrationPath,'link')),'changed.txt');
 assert.equal((await stat(path.join(state.integrationPath,'tool.sh'))).mode&0o111,0o111,'Git executable mode is preserved independently of the host write-permission umask');
 assert.equal(await manager.head(state.integrationPath),next.snapshotCommit);
 assert.equal(await manager.checkpointVersion(state.integrationPath),next.snapshotCommit);
 assert.equal((await stat(path.join(state.integrationPath,'immutable.bin'))).ino,unchanged.ino,'unchanged input must not be rematerialized');
 assert.equal((await stat(state.integrationPath)).ino,directory.ino,'clean integration stays at its original directory');
 assert.equal(timings.filter(e=>e.args?.[0]==='worktree'&&e.args?.[1]==='add').length,0);
 assert.equal(String(await gitCommand(state.integrationPath,['status','--porcelain'])).trim(),'');
 await writeFile(path.join(state.integrationPath,'immutable.bin'),'isolated');
 assert.equal((await readFile(path.join(root,'immutable.bin'))).length,1024*1024);
});

test('a failed native incremental checkout rolls back committed files and leaves the requested version retryable',async t=>{
 const {root,manager,state,next}=await fixture(t);
 const bin=path.join(root,'fake-bin');await mkdir(bin);const sentinel=path.join(root,'failed-once');
 const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
 await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = reset ] && [ "$2" = --keep ] && [ ! -f '+quote(sentinel)+' ]; then\n touch '+quote(sentinel)+'\n printf partial > changed.txt\n mkdir -p dir\n printf partial > dir/new.txt\n echo "fatal: no space left on device" >&2\n exit 128\nfi\nexec /usr/bin/git "$@"\n');
 await chmod(path.join(bin,'git'),0o755);const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
 try{
  await assert.rejects(manager.syncIntegration(state.integrationPath,next.snapshotCommit),e=>e.code==='ENOSPC');
  await assert.rejects(stat(path.join(state.integrationPath,'dir/new.txt')),{code:'ENOENT'});
  assert.equal(await manager.head(state.integrationPath),state.snapshotCommit);
  assert.equal(await readFile(path.join(state.integrationPath,'changed.txt'),'utf8'),'before');
  assert.equal(await manager.checkpointVersion(state.integrationPath),state.snapshotCommit);
  await manager.syncIntegration(state.integrationPath,next.snapshotCommit);
  assert.equal(await readFile(path.join(state.integrationPath,'changed.txt'),'utf8'),'after');
 }finally{process.env.PATH=prior;}
});

test('restart recovery restores an interrupted clean refresh from its pinned version before reusing integration',async t=>{
 const {manager,state,next}=await fixture(t);
 const metadata=String(await gitCommand(state.integrationPath,['rev-parse','--absolute-git-dir'])).trim();
 await writeFile(path.join(metadata,'task-tree-integration-refresh.json'),JSON.stringify({schema:1,workspacePath:await import('node:fs/promises').then(fs=>fs.realpath(state.integrationPath)),previousCommit:state.snapshotCommit,targetCommit:next.snapshotCommit,pid:2147483647}));
 await writeFile(path.join(state.integrationPath,'changed.txt'),'partial checkout');
 await writeFile(path.join(state.integrationPath,'dir.tmp'),'unrelated untracked input');
 const recovered=await manager.restoreIntegration(state,{hasIntegratedChanges:true});
 assert.equal(recovered.commit,state.snapshotCommit);
 assert.equal(await readFile(path.join(state.integrationPath,'changed.txt'),'utf8'),'before');
 assert.equal(await readFile(path.join(state.integrationPath,'dir.tmp'),'utf8'),'unrelated untracked input');
 await assert.rejects(stat(path.join(metadata,'task-tree-integration-refresh.json')),{code:'ENOENT'});
});

test('new ignored inputs disqualify in-place refresh and remain untouched on checkout failure',async t=>{
 const {root,manager,state}=await fixture(t);
 await writeFile(path.join(state.integrationPath,'.gitignore'),'private/\n');
 await gitCommand(state.integrationPath,['add','.gitignore']);
 await gitCommand(state.integrationPath,['-c','user.name=Fixture','-c','user.email=fixture@local','commit','-m','ignore inputs']);
 await mkdir(path.join(state.integrationPath,'private'));await writeFile(path.join(state.integrationPath,'private/input.txt'),'original private input');
 const before=await manager.head(state.integrationPath);
 await assert.rejects(manager.syncIntegration(state.integrationPath,'invalid-commit'));
 assert.equal(await manager.head(state.integrationPath),before);
 assert.equal(await readFile(path.join(state.integrationPath,'private/input.txt'),'utf8'),'original private input');
});

test('finished checkout with an interrupted checkpoint is finalized after restart without rolling back target bytes',async t=>{
 const {manager,state,next}=await fixture(t);
 const metadata=String(await gitCommand(state.integrationPath,['rev-parse','--absolute-git-dir'])).trim();
 await gitCommand(state.integrationPath,['reset','--keep',next.snapshotCommit]);
 await writeFile(path.join(metadata,'task-tree-integration-refresh.json'),JSON.stringify({schema:1,workspacePath:await import('node:fs/promises').then(fs=>fs.realpath(state.integrationPath)),previousCommit:state.snapshotCommit,targetCommit:next.snapshotCommit,pid:2147483647}));
 const recovered=await manager.restoreIntegration(state,{hasIntegratedChanges:true});
 assert.equal(recovered.commit,next.snapshotCommit);
 assert.equal(await manager.checkpointVersion(state.integrationPath),next.snapshotCommit);
 assert.equal(await readFile(path.join(state.integrationPath,'changed.txt'),'utf8'),'after');
});

test('a refresh journal completed by its active owner while recovery waits is not a missing-file failure',async t=>{
 const {manager,state}=await fixture(t),lease=await manager.protectWorkspace(state.integrationPath);
 const metadata=String(await gitCommand(state.integrationPath,['rev-parse','--absolute-git-dir'])).trim();
 const file=path.join(metadata,'task-tree-integration-refresh.json');
 await writeFile(file,JSON.stringify({schema:1,workspacePath:await import('node:fs/promises').then(fs=>fs.realpath(state.integrationPath)),previousCommit:state.snapshotCommit,targetCommit:state.snapshotCommit,pid:process.pid}));
 const control=new AbortController();
 const pending=manager.syncIntegration(state.integrationPath,state.snapshotCommit,{signal:control.signal});
 t.after(async()=>{control.abort();await lease.release();await pending.catch(()=>{});});
 const observed=pending.then(()=> 'finished',error=>error.code);
 assert.equal(await Promise.race([observed,new Promise(r=>setTimeout(()=>r('waiting'),150))]),'waiting');
 await rm(file);await lease.release();await pending;
 assert.equal(await manager.head(state.integrationPath),state.snapshotCommit);
});

test('incremental refresh holds a directory transition for readers but does not hold the project admin queue',async t=>{
 const {root,manager,state,next}=await fixture(t);
 const bin=path.join(root,'fake-bin');await mkdir(bin);const marker=path.join(root,'inside'),release=path.join(root,'release');
 const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
 await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = reset ] && [ "$2" = --keep ]; then\n touch '+quote(marker)+'\n while [ ! -f '+quote(release)+' ]; do sleep 0.01; done\nfi\nexec /usr/bin/git "$@"\n');
 await chmod(path.join(bin,'git'),0o755);const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
 let updating;
 t.after(async()=>{process.env.PATH=prior;await writeFile(release,'release').catch(()=>{});await updating?.catch(()=>{});});
 updating=manager.syncIntegration(state.integrationPath,next.snapshotCommit);
 for(let i=0;i<1000&&!await stat(marker).catch(()=>false);i++)await new Promise(r=>setTimeout(r,5));
 assert.ok(await stat(marker).catch(()=>false));
 const other=createGitWorkspaceManager({projectRoot:root});
 const reading=other.head(state.integrationPath);
 assert.equal(await Promise.race([reading,new Promise(r=>setTimeout(()=>r('waiting'),40))]),'waiting');
 // Unrelated native registry work must continue during a slow checkout.
 const worker=await other.createWorker('concurrent','unrelated',state.snapshotCommit);
 assert.equal(await other.head(worker),state.snapshotCommit);
 await writeFile(release,'release');await updating;
 assert.equal(await reading,next.snapshotCommit);
});

test('overlapping integration refreshes from distinct managers wait for the current native lease',async t=>{
 const {root,manager,state,next}=await fixture(t);
 const other=createGitWorkspaceManager({projectRoot:root});
 const bin=path.join(root,'fake-bin');await mkdir(bin);
 const marker=path.join(root,'refresh-entered'),permit=path.join(root,'refresh-release');
 const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
 await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = reset ] && [ "$2" = --keep ]; then\n touch '+quote(marker)+'\n while [ ! -f '+quote(permit)+' ]; do sleep 0.01; done\nfi\nexec /usr/bin/git "$@"\n');
 await chmod(path.join(bin,'git'),0o755);
 const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
 const first=manager.syncIntegration(state.integrationPath,next.snapshotCommit);
 let second;
 t.after(async()=>{process.env.PATH=prior;await writeFile(permit,'go').catch(()=>{});await Promise.allSettled([first,second]);});
 for(let i=0;i<1000&&!await stat(marker).catch(()=>false);i++)await new Promise(r=>setTimeout(r,5));
 assert.ok(await stat(marker).catch(()=>false),'first refresh must hold its real Git lock');
 second=other.syncIntegration(state.integrationPath,next.snapshotCommit);
 const observed=second.then(()=> 'finished',error=>error.code);
 assert.equal(await Promise.race([observed,new Promise(r=>setTimeout(()=>r('waiting'),80))]),'waiting');
 await writeFile(permit,'go');
 await Promise.all([first,second]);
 assert.equal(await other.head(state.integrationPath),next.snapshotCommit);
 assert.equal(await readFile(path.join(state.integrationPath,'changed.txt'),'utf8'),'after');
 const lockFile=String(await gitCommand(state.integrationPath,['rev-parse','--git-path','locked'])).trim();
 await assert.rejects(stat(path.resolve(state.integrationPath,lockFile)),{code:'ENOENT'});
});

test('a terminated refresh process releases stale ownership and its real journal restores partial added files',async t=>{
 const {root,manager,state,next}=await fixture(t);
 const {spawn}=await import('node:child_process');
 const bin=path.join(root,'fake-bin');await mkdir(bin);
 const moduleURL=new URL('./parallel-worktree.js',import.meta.url).href;
 const script=path.join(root,'crash.mjs');
 await writeFile(script,`import {createGitWorkspaceManager} from ${JSON.stringify(moduleURL)};await createGitWorkspaceManager({projectRoot:${JSON.stringify(root)}}).syncIntegration(${JSON.stringify(state.integrationPath)},${JSON.stringify(next.snapshotCommit)});`);
 await writeFile(path.join(bin,'git'),'#!/bin/sh\nif [ "$1" = reset ] && [ "$2" = --keep ]; then\n /usr/bin/git read-tree --reset "$4" || exit $?\n mkdir -p dir\n printf partial > changed.txt\n printf partial > dir/new.txt\n kill -KILL "$PPID"\n exit 128\nfi\nexec /usr/bin/git "$@"\n');
 await chmod(path.join(bin,'git'),0o755);
 const child=spawn(process.execPath,[script],{env:{...process.env,PATH:bin+path.delimiter+process.env.PATH},stdio:['ignore','pipe','pipe']});
 let stderr='';child.stderr.on('data',chunk=>{stderr+=chunk;});child.stdout.resume();
 const ended=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',(code,signal)=>resolve({code,signal}));});
 assert.equal(ended.signal,'SIGKILL',stderr);
 const fresh=createGitWorkspaceManager({projectRoot:root});
 await fresh.restoreIntegration(state,{hasIntegratedChanges:true});
 assert.equal(await fresh.head(state.integrationPath),state.snapshotCommit);
 assert.equal(await readFile(path.join(state.integrationPath,'changed.txt'),'utf8'),'before');
 await assert.rejects(stat(path.join(state.integrationPath,'dir/new.txt')),{code:'ENOENT'});
 assert.equal(String(await gitCommand(state.integrationPath,['status','--porcelain'])).trim(),'');
 await fresh.syncIntegration(state.integrationPath,next.snapshotCommit);
 assert.equal(await readFile(path.join(state.integrationPath,'dir/new.txt'),'utf8'),'new');
});
