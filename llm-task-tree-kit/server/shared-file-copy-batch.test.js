import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,lstat,chmod,symlink,readlink,readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {cloneFilesMac,cloneVerifiedFiles} from './shared-file-copy.js';
import {createHash} from 'node:crypto';

test('verified checkout batch rejects symlink parents before accepting a donor',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'verified-donor-boundary-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const data=Buffer.alloc(8192,42),oid=createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
 const source=path.join(root,'source');await writeFile(source,data);await symlink(root,path.join(root,'alias'));
 const row={sourceRoot:root,source:path.join(root,'alias','source'),target:path.join(root,'rejected'),size:data.length,oid,mode:'100644'};
 assert.deepEqual(await cloneVerifiedFiles([row]),[]);
 await assert.rejects(lstat(row.target),{code:'ENOENT'});
 assert.deepEqual(await cloneVerifiedFiles([{...row,source,target:path.join(root,'accepted')}]),[0]);
 assert.deepEqual(await readFile(path.join(root,'accepted')),data);
 assert.notEqual((await lstat(source)).ino,(await lstat(path.join(root,'accepted'))).ino);
});

test('verified batch skips missing and stale donors but keeps exact later sources',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'verified-donor-mixed-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const data=Buffer.alloc(8192,7),oid=createHash('sha256').update(`blob ${data.length}\0`).update(data).digest('hex');
 await writeFile(path.join(root,'exact'),data);await writeFile(path.join(root,'stale'),Buffer.alloc(data.length,8));
 const rows=['missing','stale','exact'].map((name,index)=>({sourceRoot:root,source:path.join(root,name),target:path.join(root,'clone'+index),size:data.length,oid,mode:'100755'}));
 assert.deepEqual(await cloneVerifiedFiles(rows),[2]);
 for(const index of [0,1])await assert.rejects(lstat(rows[index].target),{code:'ENOENT'});
 assert.deepEqual(await readFile(rows[2].target),data);assert.equal((await lstat(rows[2].target)).mode&0o777,0o755);
 const controller=new AbortController();controller.abort();
 await assert.rejects(cloneVerifiedFiles(rows,{signal:controller.signal}),{name:'AbortError'});
});

test('identical blobs at different paths are hashed once, then privately cloned with exact modes',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'verified-donor-content-reuse-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const data=Buffer.alloc(1024*1024,7),oid=createHash('sha256').update(`blob ${data.length}\0`).update(data).digest('hex');
 const rows=[];for(let i=0;i<4;i++){
  const source=path.join(root,'source'+i);await writeFile(source,data);
  rows.push({sourceRoot:root,source,target:path.join(root,'clone'+i),size:data.length,oid,mode:i===1?'100755':'100644'});
 }
 const metrics=[];assert.deepEqual(await cloneVerifiedFiles(rows,{onMetrics:row=>metrics.push(row)}),[0,1,2,3]);
 assert.equal(metrics.length,1,'report real content reads for checkout diagnostics');
 assert.equal(metrics[0].hashedFiles,1);assert.equal(metrics[0].hashedBytes,data.length);
 assert.equal(metrics[0].reusedFiles,3);assert.equal(metrics[0].reusedBytes,data.length*3);
 for(let i=0;i<4;i++){
  assert.deepEqual(await readFile(rows[i].target),data);
  assert.equal((await lstat(rows[i].target)).mode&0o777,i===1?0o755:0o644);
  assert.notEqual((await lstat(rows[i].source)).ino,(await lstat(rows[i].target)).ino);
 }
 await writeFile(rows[0].target,'private change');
 assert.deepEqual(await readFile(rows[1].target),data);assert.deepEqual(await readFile(rows[0].source),data);
 await symlink(root,path.join(root,'alias'));
 const safe={...rows[1],target:path.join(root,'safe')},unsafe={...rows[2],source:path.join(root,'alias','source2'),target:path.join(root,'unsafe')};
 assert.deepEqual(await cloneVerifiedFiles([safe,unsafe]),[0],'content reuse must not bypass symlink-parent policy');
 await assert.rejects(lstat(unsafe.target),{code:'ENOENT'});
});

test('native batch clones preserve executable modes and private edits', {skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'native-copy-batch-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'),target=path.join(root,'target');
 await writeFile(source,Buffer.alloc(1048576,42));await chmod(source,0o755);
 assert.deepEqual(await cloneFilesMac([{source,target}]),[0]);
 assert.equal((await lstat(target)).mode&0o777,0o755);
 assert.notEqual((await lstat(source)).ino,(await lstat(target)).ino);
 await writeFile(target,'private');assert.equal((await readFile(source)).length,1048576);
});

test('native batch propagates missing sources and existing destinations, and preserves symlinks',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'native-copy-errors-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'),target=path.join(root,'target');await writeFile(source,'original');await writeFile(target,'keep');
 await assert.rejects(cloneFilesMac([{source:path.join(root,'missing'),target:path.join(root,'unused')}]),{code:'ENOENT'});
 await assert.rejects(cloneFilesMac([{source,target}]),{code:'EEXIST'});assert.equal(await readFile(target,'utf8'),'keep');
 const link=path.join(root,'link');await symlink('source',link);
 assert.deepEqual(await cloneFilesMac([{source:link,target:path.join(root,'linked')}]),[0]);
 assert.equal(await readlink(path.join(root,'linked')),'source');
 const controller=new AbortController();controller.abort();
 await assert.rejects(cloneFilesMac([{source,target:path.join(root,'cancelled')}],{signal:controller.signal}),{name:'AbortError'});
});

test('native batch abort joins its helper before returning to cleanup',{skip:process.platform!=='darwin'},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'native-copy-abort-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source');await writeFile(source,'original');
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10);
 try{await assert.rejects(cloneFilesMac(Array.from({length:1000},(_,i)=>({source,target:path.join(root,String(i))})),{signal:controller.signal}),{name:'AbortError'});}finally{clearTimeout(timer);}
 // No writer remains when the caller immediately removes its disposable copy.
 await rm(root,{recursive:true,force:true});await assert.rejects(readdir(root),{code:'ENOENT'});
});
