import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createGitWorkspaceManager} from './parallel-worktree.js';
const graph=(title,child='')=>`# LLM Task Graph\n## ROOT - ${title}\n- Problem: 继续原工作\n${child?'- SubtreeFile: '+child+'\n':''}# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n`;
async function setup(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'source-tree-recovery-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'trees'));await mkdir(path.join(root,'subtrees'));
 await writeFile(path.join(root,'task-tree.md'),graph('无关主树'));
 await writeFile(path.join(root,'trees/ctms.md'),graph('CTMS','subtrees/detail.md'));
 await writeFile(path.join(root,'subtrees/detail.md'),graph('原始后端'));
 const workspace=createGitWorkspaceManager({projectRoot:root}),prepared=await workspace.prepare('source-tree');
 const worker=await workspace.createWorker('source-tree','worker',prepared.snapshotCommit);
 return {root,workspace,worker,commit:prepared.snapshotCommit};
}
test('resumed candidate restores only its exact linked source from its saved commit and preserves edits',async t=>{
 const {workspace,worker,commit}=await setup(t);
 const edited=graph('已修复后端');await writeFile(path.join(worker,'subtrees/detail.md'),edited);
 await rm(path.join(worker,'trees/ctms.md'));
 const receipt=await workspace.restoreSourceTree(worker,commit,'trees/ctms.md','ROOT');
 assert.deepEqual(receipt.restoredPaths,['trees/ctms.md']);
 assert.equal(receipt.location.path,'subtrees/detail.md');
 assert.equal(await readFile(path.join(worker,'subtrees/detail.md'),'utf8'),edited);
 assert.equal(await readFile(path.join(worker,'task-tree.md'),'utf8'),graph('无关主树'));
 assert.deepEqual((await workspace.restoreSourceTree(worker,commit,'trees/ctms.md','ROOT')).restoredPaths,[]);
});
test('missing target never falls back to another ROOT and never creates an unrelated tree',async t=>{
 const {workspace,worker,commit}=await setup(t);
 await rm(path.join(worker,'trees/ctms.md'));
 const receipt=await workspace.restoreSourceTree(worker,commit,'trees/ctms.md','OTHER');
 assert.equal(receipt.location,null);assert.deepEqual(receipt.restoredPaths,[]);
 await assert.rejects(readFile(path.join(worker,'trees/ctms.md')),{code:'ENOENT'});
});
test('source recovery refuses a symlink parent before exposing external files',async t=>{
 const {root,workspace,worker,commit}=await setup(t);
 await rm(path.join(worker,'trees'),{recursive:true});
 await symlink(path.join(root,'trees'),path.join(worker,'trees'));
 await assert.rejects(workspace.restoreSourceTree(worker,commit,'trees/ctms.md','ROOT'),/符号链接/);
 assert.equal(await readFile(path.join(root,'trees/ctms.md'),'utf8'),graph('CTMS','subtrees/detail.md'));
});
