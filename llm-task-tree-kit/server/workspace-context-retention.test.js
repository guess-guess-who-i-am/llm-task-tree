import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,readFile,lstat} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {createWorkspaceMaintenance} from './workspace-maintenance.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
const fixture=async t=>{const root=await mkdtemp(path.join(os.tmpdir(),'busy-context-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;};
test('busy project reclaims only unreferenced persistent contexts, never run candidates or referenced descendants',async t=>{
 const root=await fixture(t),base=path.join(root,'备用/IDE分支/工作区');
 const cold=path.join(base,'contexts/cold'),active=path.join(base,'contexts/current'),candidate=path.join(base,'run/integration');
 await writeFile(path.join(root,'.task-tree-direct-state.json'),JSON.stringify({workspacePath:path.join(active,'nested')}));
 const compacted=[],shared=[];
 const m=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>false,manager:{managedWorkspaces:async()=>[cold,active,candidate],compactWorkspace:async file=>{compacted.push(file);return {removed:true};},deduplicateWorkspace:async file=>{shared.push(file);return {};}}});
 const result=await m.sweep();assert.deepEqual(compacted,[cold]);assert.deepEqual(shared,[active,candidate]);assert.equal(result.removed,1);assert.deepEqual(result.errors,[]);
});
test('an incomplete reference scan does not authorize busy context removal',async t=>{
 const root=await fixture(t);await writeFile(path.join(root,'.task-tree-direct-state.json'),' '.repeat(16*1024*1024+1));
 const m=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>false,manager:{managedWorkspaces:async()=>[path.join(root,'备用/IDE分支/工作区/contexts/cold')],compactWorkspace:async()=>assert.fail('unknown references'),deduplicateWorkspace:async()=>({})}});
 assert.equal((await m.sweep()).removed,0);
});
test('busy reclamation preserves unique staged, dirty and ignored content and live sibling using real Git',async t=>{
 const root=await fixture(t);git(root,'init','-q');git(root,'config','user.name','T');git(root,'config','user.email','t@local');
 await writeFile(path.join(root,'a.txt'),'base');await writeFile(path.join(root,'.gitignore'),'input.bin\n备用/\n.task-tree-*\n');git(root,'add','.');git(root,'commit','-qm','base');
 const head=git(root,'rev-parse','HEAD'),manager=createGitWorkspaceManager({projectRoot:root});
 const cold=await manager.createWorker('r','cold',head,{persistentContext:true,contextKey:'cold'});
 const live=await manager.createWorker('r','live',head,{persistentContext:true,contextKey:'live'});
 await writeFile(path.join(cold,'a.txt'),'staged');git(cold,'add','a.txt');await writeFile(path.join(cold,'a.txt'),'dirty');await writeFile(path.join(cold,'input.bin'),'only input');
 await manager.removeWorker(cold,{preserveContext:true,contextKey:'cold',checkpointOwner:'r/cold'});
 const m=createWorkspaceMaintenance({projectRoot:root,isIdle:()=>false,manager,limit:10});const result=await m.sweep();
 assert.equal(result.removed,1,JSON.stringify(result));await assert.rejects(lstat(cold),{code:'ENOENT'});assert.equal(await readFile(path.join(live,'a.txt'),'utf8'),'base');
 await manager.restoreWorkspace(cold);assert.equal(await readFile(path.join(cold,'a.txt'),'utf8'),'dirty');assert.equal(git(cold,'show',':a.txt'),'staged');assert.equal(await readFile(path.join(cold,'input.bin'),'utf8'),'only input');
 await manager.removeWorker(live,{preserveContext:true,contextKey:'live',checkpointOwner:'r/live'});
});
test('cold storage handles a genuinely absent Git index without dropping untracked files',async t=>{
 const root=await fixture(t);git(root,'init','-q');git(root,'config','user.name','T');git(root,'config','user.email','t@local');await writeFile(path.join(root,'a.txt'),'base');git(root,'add','.');git(root,'commit','-qm','base');
 const manager=createGitWorkspaceManager({projectRoot:root}),head=git(root,'rev-parse','HEAD'),worker=await manager.createWorker('run','missing-index',head);
 const index=path.resolve(worker,git(worker,'rev-parse','--git-path','index'));await rm(index);await writeFile(path.join(worker,'result.txt'),'unique untracked output');
 assert.equal(git(worker,'ls-files'),'');const saved=await manager.compactWorkspace(worker);assert.equal(saved.removed,true);
 await manager.restoreWorkspace(worker);assert.equal(git(worker,'ls-files'),'');assert.equal(await readFile(path.join(worker,'a.txt'),'utf8'),'base');assert.equal(await readFile(path.join(worker,'result.txt'),'utf8'),'unique untracked output');
});
