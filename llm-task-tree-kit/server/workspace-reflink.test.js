import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,lstat,rm,symlink,open,appendFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {shareWorkspaceFiles} from './workspace-reflink.js';

test('shared code still executes after independent edits and removal of its donor',{skip:process.platform!=='darwin'},async t=>{
 const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
 const execute=promisify(execFile),base=await mkdtemp(path.join(os.tmpdir(),'share-usable-'));
 t.after(()=>rm(base,{recursive:true,force:true}));
 const [source,one,two]=['source','one','two'].map(name=>path.join(base,name));
 const code='import {readFileSync} from "node:fs";\nconsole.log(JSON.parse(readFileSync(new URL("./data.json",import.meta.url),"utf8")).value);\n/*'+ 'x'.repeat(8192)+'*/\n';
 const data='{"value":123}\n'+' '.repeat(131072);
 for(const root of [source,one,two]){
  await mkdir(root);
  await writeFile(path.join(root,'program.mjs'),code);
  await writeFile(path.join(root,'data.json'),data);
 }
 for(const target of [one,two]){
  const shared=await shareWorkspaceFiles({sourceRoot:source,workspacePath:target});
  assert.equal(shared.deduplicatedFiles,2);
  const repeated=await shareWorkspaceFiles({sourceRoot:source,workspacePath:target});
  assert.equal(repeated.deduplicatedFiles,0,'a new maintenance process must recognize already shared files');
  for(const [name,expected] of [['program.mjs',code],['data.json',data]]){
   assert.equal(await readFile(path.join(target,name),'utf8'),expected);
   const info=await lstat(path.join(target,name));
   assert.ok(info.isFile());assert.ok(!info.isSymbolicLink());
   assert.notEqual(info.ino,(await lstat(path.join(source,name))).ino);
  }
 }
 const run=async root=>(await execute(process.execPath,[path.join(root,'program.mjs')],{timeout:10000})).stdout.trim();
 assert.equal(await run(one),'123');assert.equal(await run(two),'123');
 // Write inside the existing file: isolation must not depend on an editor's rename.
 const handle=await open(path.join(one,'data.json'),'r+');
 try{await handle.write(Buffer.from('456'),0,3,data.indexOf('123'));}finally{await handle.close();}
 assert.equal(await run(one),'456');assert.equal(await run(two),'123');assert.equal(await run(source),'123');
 await appendFile(path.join(source,'program.mjs'),'\nconsole.log("donor-only");\n');
 assert.equal(await run(two),'123');assert.equal(await readFile(path.join(two,'program.mjs'),'utf8'),code);
 await rm(source,{recursive:true});
 assert.equal(await run(one),'456');assert.equal(await run(two),'123');
 await rm(path.join(two,'program.mjs'));
 assert.equal(await run(one),'456');
});

test('identical nested repository assets share blocks but repository metadata and private edits stay intact',{skip:process.platform!=='darwin'},async t=>{
 const source=await mkdtemp(path.join(os.tmpdir(),'nested-share-source-')),candidate=await mkdtemp(path.join(os.tmpdir(),'nested-share-candidate-'));
 t.after(()=>Promise.all([source,candidate].map(root=>rm(root,{recursive:true,force:true}))));
 for(const root of [source,candidate]){
  await mkdir(path.join(root,'vendor/.git'),{recursive:true});
  await writeFile(path.join(root,'vendor/asset.bin'),Buffer.alloc(131072,7));
  await writeFile(path.join(root,'vendor/private.bin'),Buffer.alloc(131072,root===source?1:2));
  await writeFile(path.join(root,'vendor/.git/objects.bin'),Buffer.alloc(131072,9));
  await writeFile(path.join(root,'vendor/.env'),Buffer.alloc(131072,8));
 }
 const metadata=(await lstat(path.join(candidate,'vendor/.git/objects.bin'))).ino;
 const credential=(await lstat(path.join(candidate,'vendor/.env'))).ino;
 const result=await shareWorkspaceFiles({sourceRoot:source,workspacePath:candidate});
 assert.equal(result.deduplicatedFiles,1);assert.equal(result.sharedFileBytes,131072);
 assert.equal((await lstat(path.join(candidate,'vendor/.git/objects.bin'))).ino,metadata);
 assert.equal((await lstat(path.join(candidate,'vendor/.env'))).ino,credential);
 assert.equal((await readFile(path.join(candidate,'vendor/private.bin')))[0],2);
 await writeFile(path.join(candidate,'vendor/asset.bin'),'independent change');
 assert.equal((await readFile(path.join(source,'vendor/asset.bin'))).length,131072);
});

test('bounded sharing prioritizes the largest duplicate instead of alphabetical traversal',{skip:process.platform!=='darwin'},async t=>{
 const source=await mkdtemp(path.join(os.tmpdir(),'share-largest-source-')),candidate=await mkdtemp(path.join(os.tmpdir(),'share-largest-candidate-'));
 t.after(()=>Promise.all([rm(source,{recursive:true,force:true}),rm(candidate,{recursive:true,force:true})]));
 for(const root of [source,candidate]){
  await mkdir(path.join(root,'a-small'));await mkdir(path.join(root,'z-large'));
  await writeFile(path.join(root,'a-small/first.bin'),Buffer.alloc(65536,1));
  await writeFile(path.join(root,'z-large/largest.bin'),Buffer.alloc(2*1024*1024,2));
 }
 const small=(await lstat(path.join(candidate,'a-small/first.bin'))).ino;
 const large=(await lstat(path.join(candidate,'z-large/largest.bin'))).ino;
 const result=await shareWorkspaceFiles({sourceRoot:source,workspacePath:candidate,limit:1});
 assert.equal(result.deduplicatedFiles,1);assert.equal(result.sharedFileBytes,2*1024*1024);
 assert.equal((await lstat(path.join(candidate,'a-small/first.bin'))).ino,small);
 assert.notEqual((await lstat(path.join(candidate,'z-large/largest.bin'))).ino,large);
});

test('nested repositories retain every candidate path while identical large files share COW blocks',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'workspace-reflink-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'asset.bin'),Buffer.alloc(128*1024,7));
 await writeFile(path.join(root,'different.bin'),Buffer.alloc(128*1024,8));
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('clone');
 const worker=await manager.createWorker('clone','candidate',state.snapshotCommit);
 // Materialize an independent copy; a freshly created checkout already shares.
 await writeFile(path.join(worker,'asset.bin'),Buffer.alloc(128*1024,7));
 await mkdir(path.join(worker,'nested/.git'),{recursive:true});
 await writeFile(path.join(worker,'nested/unique.txt'),'unmerged nested result');
 await writeFile(path.join(worker,'different.bin'),Buffer.alloc(128*1024,9));
 await writeFile(path.join(worker,'.env'),'private fixture, must not read or move');
 const outside=await mkdtemp(path.join(os.tmpdir(),'reflink-outside-'));t.after(()=>rm(outside,{recursive:true,force:true}));
 await writeFile(path.join(outside,'file.bin'),Buffer.alloc(128*1024,3));
 await symlink(path.join(outside,'file.bin'),path.join(worker,'linked.bin'));
 await assert.rejects(manager.compactWorkspace(worker),{code:'WORKSPACE_NESTED_REPOSITORY'});
 const result=await manager.deduplicateWorkspace(worker);
 assert.equal(result.removed,false);
 assert.ok(result.deduplicatedFiles>=1,JSON.stringify(result));
 const repeated=await manager.deduplicateWorkspace(worker);
 assert.equal(repeated.deduplicatedFiles,0,'unchanged files must not be rehashed and recloned every minute');
 assert.equal(repeated.checkedFiles,0);
 assert.equal(await readFile(path.join(worker,'nested/unique.txt'),'utf8'),'unmerged nested result');
 assert.notEqual((await lstat(path.join(root,'asset.bin'))).ino,(await lstat(path.join(worker,'asset.bin'))).ino);
 await writeFile(path.join(worker,'asset.bin'),'private edit');
 assert.equal((await readFile(path.join(root,'asset.bin'))).length,128*1024);
 assert.equal((await readFile(path.join(worker,'different.bin')))[0],9);
 assert.equal(await readFile(path.join(worker,'.env'),'utf8'),'private fixture, must not read or move');
 assert.ok((await lstat(path.join(worker,'linked.bin'))).isSymbolicLink());
});

test('sharing respects active contexts, review locks and cancellation',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'workspace-reflink-lock-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'asset.bin'),Buffer.alloc(128*1024,7));
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('locks');
 const active=await manager.createWorker('locks','active',state.snapshotCommit,{contextKey:'active'});
 assert.equal((await manager.deduplicateWorkspace(active)).reason,'active-context');
 const other=createGitWorkspaceManager({projectRoot:root});
 assert.equal((await other.deduplicateWorkspace(active)).reason,'live-context-lease');
 const candidate=await manager.createWorker('locks','review',state.snapshotCommit),before=(await lstat(path.join(candidate,'asset.bin'))).ino;
 const protection=await manager.protectWorkspace(candidate);
 assert.equal((await other.deduplicateWorkspace(candidate)).reason,'locked-workspace');
 await protection.release();
 const controller=new AbortController();controller.abort();
 await assert.rejects(other.deduplicateWorkspace(candidate,{signal:controller.signal}),{name:'AbortError'});
 assert.equal((await lstat(path.join(candidate,'asset.bin'))).ino,before);
 await manager.removeWorker(active);
});

test('batch sharing preserves custom attributes, exact timestamps and unrelated plain assets',{skip:process.platform!=='darwin'},async t=>{
 const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
 const {utimes}=await import('node:fs/promises'),execute=promisify(execFile);
 const source=await mkdtemp(path.join(os.tmpdir(),'share-meta-s-')),candidate=await mkdtemp(path.join(os.tmpdir(),'share-meta-w-'));
 t.after(()=>Promise.all([source,candidate].map(root=>rm(root,{recursive:true,force:true}))));
 for(const root of [source,candidate])for(const name of ['custom.bin','plain.bin'])await writeFile(path.join(root,name),Buffer.alloc(131072,2));
 const custom=path.join(candidate,'custom.bin'),plain=path.join(candidate,'plain.bin');
 await execute('/usr/bin/xattr',['-w','user.task-tree-test','fixture',custom]);
 await utimes(plain,1700000000,1700000000);
 const before=await lstat(plain,{bigint:true}),customInode=(await lstat(custom)).ino;
 const result=await shareWorkspaceFiles({sourceRoot:source,workspacePath:candidate});
 assert.equal(result.deduplicatedFiles,1);
 assert.equal((await lstat(plain,{bigint:true})).mtimeNs,before.mtimeNs);
 assert.equal((await lstat(custom)).ino,customInode);
 assert.equal((await execute('/usr/bin/xattr',['-p','user.task-tree-test',custom])).stdout.trim(),'fixture');
});
