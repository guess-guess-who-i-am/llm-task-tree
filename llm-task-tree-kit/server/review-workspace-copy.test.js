import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink,readlink,lstat,chmod} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {copyReviewWorkspace} from './review-workspace-copy.js';

test('parallel copy preserves bytes, links, modes and filtered boundaries without sharing writes',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-copy-io-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'),target=path.join(root,'target');
 await mkdir(path.join(source,'nested'),{recursive:true});await mkdir(path.join(source,'private'));
 await writeFile(path.join(source,'private','secret'),'fixture-only');await writeFile(path.join(source,'.env'),'fixture-only');
 await writeFile(path.join(source,'nested','script'),'original');await chmod(path.join(source,'nested','script'),0o755);
 await symlink('nested/script',path.join(source,'link'));
 await copyReviewWorkspace(source,target,{filter:async file=>!['private','.env'].some(name=>file===path.join(source,name))});
 assert.equal(await readFile(path.join(target,'nested/script'),'utf8'),'original');
 assert.equal((await lstat(path.join(target,'nested/script'))).mode&0o777,0o755);
 assert.equal(await readlink(path.join(target,'link')),'nested/script');
 await assert.rejects(readFile(path.join(target,'.env')),{code:'ENOENT'});
 await assert.rejects(readFile(path.join(target,'private/secret')),{code:'ENOENT'});
 assert.notEqual((await lstat(path.join(target,'nested/script'))).ino,(await lstat(path.join(source,'nested/script'))).ino);
 await writeFile(path.join(target,'nested/script'),'modified copy');assert.equal(await readFile(path.join(source,'nested/script'),'utf8'),'original');
});

test('parallel copy waits for all active copies before surfacing cancellation or a filter error',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-copy-fail-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source');await mkdir(source);await writeFile(path.join(source,'a'),'a');await writeFile(path.join(source,'b'),'b');
 const fault=Error('filter failed');await assert.rejects(copyReviewWorkspace(source,path.join(root,'failed'),{filter:async file=>{if(path.basename(file)==='b')throw fault;return true;}}),fault);
 const controller=new AbortController();controller.abort();await assert.rejects(copyReviewWorkspace(source,path.join(root,'cancelled'),{signal:controller.signal}),{name:'AbortError'});
});

test('large review batches preserve all bytes, filtering, executable modes and independent writes',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-copy-large-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const source=path.join(root,'source'),target=path.join(root,'target');await mkdir(source);
 for(let i=0;i<16;i++)await writeFile(path.join(source,String(i)),Buffer.alloc(4194304,i));
 await chmod(path.join(source,'0'),0o755);await writeFile(path.join(source,'.env'),'fixture-only');await symlink('0',path.join(source,'link'));
 await copyReviewWorkspace(source,target,{filter:async file=>path.basename(file)!=='.env'});
 for(let i=0;i<16;i++)assert.deepEqual(await readFile(path.join(target,String(i))),Buffer.alloc(4194304,i));
 assert.equal((await lstat(path.join(target,'0'))).mode&0o777,0o755);
 assert.notEqual((await lstat(path.join(source,'0'))).ino,(await lstat(path.join(target,'0'))).ino);
 assert.equal(await readlink(path.join(target,'link')),'0');await assert.rejects(readFile(path.join(target,'.env')),{code:'ENOENT'});
 await writeFile(path.join(target,'0'),'private');assert.equal((await readFile(path.join(source,'0'))).length,4194304);
});
