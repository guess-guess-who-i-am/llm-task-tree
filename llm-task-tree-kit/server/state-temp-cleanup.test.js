import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,utimes,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {removeOrphanedStateTempFiles} from './state-temp-cleanup.js';

const fixture=async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'state-temp-'));t.after(()=>rm(root,{recursive:true,force:true}));
 return root;
};

test('a killed writer leaves staging files that a later sweep reclaims',async t=>{
 const root=await fixture(t);
 const old=new Date(0);
 for(const name of ['.task-tree-direct-state.json.14332.tmp','.task-tree-direct-timing.json.78262.tmp','.task-tree-runs/abc.json.99.uuid-ish.tmp']){
  const file=path.join(root,name);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,'x'.repeat(100));
  await utimes(file,old,old);
 }
 // Birthtime is always "now" in a fixture, so the clock is injected past it:
 // a real leftover ages genuinely, and only the injected clock can prove it.
 const result=await removeOrphanedStateTempFiles(root,{now:Date.now()+24*3600000});
 assert.equal(result.removedStateTempFiles,3);
 assert.ok(result.savedStateTempBytes>=300);
 assert.deepEqual(result.errors,[]);
});

test('a live write, a real state file and a non-staging temp all survive',async t=>{
 const root=await fixture(t);
 const live=new Date();
 for(const name of ['.task-tree-direct-state.json.7.tmp','.task-tree-direct-state.json','notes.tmp']){
  await writeFile(path.join(root,name),'keep');
 }
 // Birthtime is now for every fixture file, so an explicit past mtime cannot
 // make a fresh file look dead: that is exactly the invariant under test.
 await utimes(path.join(root,'.task-tree-direct-state.json.7.tmp'),new Date(0),new Date(0));
 const result=await removeOrphanedStateTempFiles(root,{});
 assert.equal(result.removedStateTempFiles,0);
 for(const name of ['.task-tree-direct-state.json.7.tmp','.task-tree-direct-state.json','notes.tmp']){
  assert.equal(await readFile(path.join(root,name),'utf8'),'keep');
 }
 assert.ok(live);
});

test('cancellation stops the sweep instead of reporting failures',async t=>{
 const root=await fixture(t);
 const file=path.join(root,'.task-tree-direct-state.json.5.tmp');
 await writeFile(file,'x');await utimes(file,new Date(0),new Date(0));
 const controller=new AbortController();controller.abort();
 await assert.rejects(removeOrphanedStateTempFiles(root,{signal:controller.signal}),{name:'AbortError'});
});
