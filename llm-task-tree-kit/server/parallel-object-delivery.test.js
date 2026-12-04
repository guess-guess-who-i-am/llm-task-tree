import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,readlink} from 'node:fs/promises';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';

test('frozen disjoint delivery applies exact products without materializing the whole project again',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'object-delivery-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'old.txt'),'before');
 await writeFile(path.join(root,'removed.txt'),'remove me');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('source');
 const worker=await manager.createWorker('source','one',state.snapshotCommit);
 const binary=Buffer.from([0,255,128,1,0]);
 await writeFile(path.join(worker,'old.txt'),'delivered');
 await rm(path.join(worker,'removed.txt'));
 await writeFile(path.join(worker,'binary.bin'),binary);
 await symlink('old.txt',path.join(worker,'link'));
 const delivery=await manager.commit(worker,'frozen',state.snapshotCommit);
 await writeFile(path.join(root,'unrelated.txt'),'concurrent user work');
 await gitCommand(root,['add','--','unrelated.txt']);
 const userIndex=await readFile(path.join(root,'.git/index'));
 const events=[];manager.setTimingObserver(e=>events.push(e));
 const receipt=await manager.accept({deliveryCommit:delivery,snapshotCommit:state.snapshotCommit,
  changedFiles:['old.txt','removed.txt','binary.bin','link']});
 assert.equal(await readFile(path.join(root,'old.txt'),'utf8'),'delivered');
 assert.deepEqual(await readFile(path.join(root,'binary.bin')),binary);
 assert.equal(await readlink(path.join(root,'link')),'old.txt');
 await assert.rejects(readFile(path.join(root,'removed.txt')),{code:'ENOENT'});
 assert.equal(await readFile(path.join(root,'unrelated.txt'),'utf8'),'concurrent user work');
 assert.deepEqual(await readFile(path.join(root,'.git/index')),userIndex);
 assert.deepEqual(new Set(receipt.appliedFiles),new Set(['old.txt','removed.txt','binary.bin','link']));
 assert.equal(events.filter(e=>e.command==='worktree'&&e.args[1]==='add').length,0,
  'a conflict-free frozen delivery must not copy unrelated assets to an apply worktree');
});

test('conflicting delivery still provides a real workspace to the conflict resolver',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'object-delivery-conflict-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'result.txt'),'before\n');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('source');
 const worker=await manager.createWorker('source','one',state.snapshotCommit);
 await writeFile(path.join(worker,'result.txt'),'worker\n');
 const delivery=await manager.commit(worker,'frozen',state.snapshotCommit);
 await writeFile(path.join(root,'result.txt'),'user\n');let resolutions=0;
 await manager.accept({deliveryCommit:delivery,snapshotCommit:state.snapshotCommit,changedFiles:['result.txt'],
  resolveConflict:async(cwd,files)=>{
   resolutions++;assert.deepEqual(files,['result.txt']);
   assert.match(await readFile(path.join(cwd,'result.txt'),'utf8'),/<<<<<<< /);
   await writeFile(path.join(cwd,'result.txt'),'user and worker\n');
   await gitCommand(cwd,['add','--','result.txt']);
   await manager.continueIntegration(cwd);
  }});
 assert.equal(resolutions,1);
 assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'user and worker\n');
});


test('frozen delivery keeps large Markdown bytes beyond the Git text output buffer',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'object-delivery-large-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'seed.txt'),'seed');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('source');
 const worker=await manager.createWorker('source','one',state.snapshotCommit);
 const content=Buffer.alloc(64*1024*1024+4096,65);
 await writeFile(path.join(worker,'large.md'),content);
 const delivery=await manager.commit(worker,'frozen',state.snapshotCommit);
 const receipt=await manager.accept({deliveryCommit:delivery,snapshotCommit:state.snapshotCommit,changedFiles:['large.md']});
 assert.deepEqual(receipt.appliedFiles,['large.md']);
 assert.deepEqual(await readFile(path.join(root,'large.md')),content);
});

test('frozen delivery supports replacing a directory with a file and a file with a directory',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'object-delivery-prefix-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'folder'));await writeFile(path.join(root,'folder','old.txt'),'old');
 await writeFile(path.join(root,'plain'),'plain');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('source');
 const worker=await manager.createWorker('source','one',state.snapshotCommit);
 await rm(path.join(worker,'folder'),{recursive:true});await writeFile(path.join(worker,'folder'),'now a file');
 await rm(path.join(worker,'plain'));await mkdir(path.join(worker,'plain'));await writeFile(path.join(worker,'plain','new.txt'),'now a folder');
 const delivery=await manager.commit(worker,'frozen',state.snapshotCommit);
 await manager.accept({deliveryCommit:delivery,snapshotCommit:state.snapshotCommit,changedFiles:['folder/old.txt','folder','plain','plain/new.txt']});
 assert.equal(await readFile(path.join(root,'folder'),'utf8'),'now a file');
 assert.equal(await readFile(path.join(root,'plain','new.txt'),'utf8'),'now a folder');
});


test('a resolved delivery can replay another live invalidation from an object-only candidate',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'object-delivery-replay-'));t.after(()=>rm(root,{recursive:true,force:true}));
 for(const name of ['a','b'])await writeFile(path.join(root,name),'base\n');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('source');
 const worker=await manager.createWorker('source','one',state.snapshotCommit);
 for(const name of ['a','b'])await writeFile(path.join(worker,name),'worker\n');
 const delivery=await manager.commit(worker,'frozen',state.snapshotCommit);
 await writeFile(path.join(root,'a'),'user\n');
 let invalidations=0,secondRace=false;
 manager.setTimingObserver(event=>{
  if(invalidations===1&&!secondRace&&event.command==='commit-tree'&&event.args.includes('Merge frozen delivery')){
   secondRace=true;writeFileSync(path.join(root,'b'),'later user\n');
  }
 });
 await manager.accept({deliveryCommit:delivery,snapshotCommit:state.snapshotCommit,changedFiles:['a','b'],
  onInvalidated:()=>{if(++invalidations===1)writeFileSync(path.join(root,'b'),'base\n');},
  resolveConflict:async(cwd,files)=>{
   if(!invalidations)await writeFile(path.join(root,'b'),'first user\n');
   for(const file of files)await writeFile(path.join(cwd,file),file==='a'?'user and worker\n':'later user and worker\n');
   await gitCommand(cwd,['add','--',...files]);await manager.continueIntegration(cwd);
  }});
 assert.equal(secondRace,true);assert.equal(invalidations,2);
 assert.equal(await readFile(path.join(root,'a'),'utf8'),'user and worker\n');
 assert.equal(await readFile(path.join(root,'b'),'utf8'),'later user and worker\n');
});
