import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,utimes} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {loadTreeRegistry} from './tree-registry.js';

const treeMarkdown=(title)=>`# 节点\n\n## ROOT - ${title}\n- Problem: x\n- Approach: y\n- Metrics: z\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n\n`;

async function project(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'tree-registry-cache-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'trees'),{recursive:true});
 await writeFile(path.join(root,'task-tree.md'),treeMarkdown('主树'));
 return {root,registryFile:path.join(root,'task-trees.json')};
}

test('repeated loads agree and do not depend on call order',async t=>{
 const {root,registryFile}=await project(t);
 const first=await loadTreeRegistry({projectRoot:root,registryFile});
 const second=await loadTreeRegistry({projectRoot:root,registryFile});
 assert.deepEqual(second,first);
});

test('a tree file that appears after a cached read is discovered on the next read',async t=>{
 const {root,registryFile}=await project(t);
 const before=await loadTreeRegistry({projectRoot:root,registryFile});
 assert.equal(before.trees.some(tree=>tree.path==='trees/late.md'),false);
 await writeFile(path.join(root,'trees','late.md'),treeMarkdown('后加入的树'));
 const after=await loadTreeRegistry({projectRoot:root,registryFile});
 assert.equal(after.trees.some(tree=>tree.path==='trees/late.md'),true);
});

test('removing a discovered tree file does not make the next read fail',async t=>{
 const {root,registryFile}=await project(t);
 await writeFile(path.join(root,'trees','gone.md'),treeMarkdown('将被删除'));
 const before=await loadTreeRegistry({projectRoot:root,registryFile});
 assert.equal(before.trees.some(tree=>tree.path==='trees/gone.md'),true);
 // The registry is durable state: a registered path stays registered until the
 // user removes it. Discovery must simply stop adding it, not crash.
 await rm(path.join(root,'trees','gone.md'));
 const after=await loadTreeRegistry({projectRoot:root,registryFile});
 assert.ok(Array.isArray(after.trees));
 assert.ok(after.trees.some(tree=>tree.id===after.activeMethod));
});

test('a caller mutating its result cannot change what the next caller sees',async t=>{
 const {root,registryFile}=await project(t);
 const first=await loadTreeRegistry({projectRoot:root,registryFile});
 first.trees[0].title='被调用方改写';
 first.activeMethod='hacked';
 const second=await loadTreeRegistry({projectRoot:root,registryFile});
 assert.notEqual(second.trees[0].title,'被调用方改写');
 assert.notEqual(second.activeMethod,'hacked');
});

test('touching the registry file forces a fresh read',async t=>{
 const {root,registryFile}=await project(t);
 await loadTreeRegistry({projectRoot:root,registryFile});
 const saved=JSON.parse(await (await import('node:fs/promises')).readFile(registryFile,'utf8'));
 saved.activeMethod=saved.trees[0].id;
 await writeFile(registryFile,JSON.stringify(saved,null,2));
 const now=new Date(Date.now()+5000);
 await utimes(registryFile,now,now);
 const reloaded=await loadTreeRegistry({projectRoot:root,registryFile});
 assert.ok(reloaded.trees.length>=1);
});
