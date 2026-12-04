import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager,gitCommand} from './parallel-worktree.js';
const identity={GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@local',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@local'};
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'gitlink-delivery-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const manager=createGitWorkspaceManager({projectRoot:root}),state=await manager.prepare('gitlinks');
 return {root,manager,state};
}
async function nestedRepo(worker,relative){
 const dir=path.join(worker,relative);await mkdir(dir,{recursive:true});
 await gitCommand(dir,['init']);await writeFile(path.join(dir,'source.txt'),'real source\n');
 await gitCommand(dir,['add','.']);await gitCommand(dir,['commit','-m','nested source'],{env:identity});
 return String(await gitCommand(dir,['rev-parse','HEAD'])).trim();
}
test('nested checkout gitlink does not abort independent delivery and survives next snapshot without touching user index',async t=>{
 const {root,manager,state}=await fixture(t),relative='commerce/.runtime/checkout';
 const worker=await manager.createWorker('gitlinks','commerce',state.snapshotCommit);
 const oid=await nestedRepo(worker,relative);await writeFile(path.join(worker,'result.txt'),'usable independent result\n');
 const commit=await manager.commit(worker,'deliver source and output',state.snapshotCommit);
 await manager.integrate(state.integrationPath,commit,state.snapshotCommit);
 const index=await gitCommand(root,['ls-files','-s','-z']),head=await manager.head(root);
 const result=await manager.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:[relative,'result.txt']});
 assert.ok(result.appliedFiles.includes(relative));assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'usable independent result\n');
 assert.equal(await manager.head(root),head);assert.equal(await gitCommand(root,['ls-files','-s','-z']),index);
 const next=await manager.prepare('next');
 assert.match(await gitCommand(next.integrationPath,['ls-tree','HEAD','--',relative]),new RegExp('160000 commit '+oid));
 const repeated=await manager.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:[relative,'result.txt']});
 assert.deepEqual(repeated.appliedFiles,[]);
});
test('existing initialized gitlink compares the nested HEAD and accepts an update without reading a directory as a blob',async t=>{
 const {root,manager,state}=await fixture(t),relative='vendor/module';
 const old=await nestedRepo(root,relative);await gitCommand(root,['add',relative]);await gitCommand(root,['commit','-m','module'],{env:identity});
 const fresh=await manager.prepare('update'),worker=await manager.createWorker('update','module',fresh.snapshotCommit);
 await nestedRepo(worker,'other');
 await writeFile(path.join(worker,'other','extra.txt'),'updated module');
 await gitCommand(path.join(worker,'other'),['add','.']);
 await gitCommand(path.join(worker,'other'),['commit','-m','next module version'],{env:identity});
 const newer=String(await gitCommand(path.join(worker,'other'),['rev-parse','HEAD'])).trim();
 // A gitlink names an external commit; it need not exist in the superproject object database.
 await gitCommand(worker,['update-index','--cacheinfo',`160000,${newer},${relative}`]);
 const tree=String(await gitCommand(worker,['write-tree'])).trim();
 const commit=String(await gitCommand(worker,['commit-tree',tree,'-p',fresh.snapshotCommit,'-m','update pointer'],{env:identity})).trim();
 await manager.integrate(fresh.integrationPath,commit,fresh.snapshotCommit);
 const result=await manager.accept({integrationPath:fresh.integrationPath,snapshotCommit:fresh.snapshotCommit,changedFiles:[relative]});
 assert.ok(result.appliedFiles.includes(relative));assert.notEqual(old,newer);
 // Updating a pointer must not delete the locally initialized checkout or its bytes.
 assert.equal(await readFile(path.join(root,relative,'source.txt'),'utf8'),'real source\n');
 const next=await manager.prepare('after-update');
 assert.match(await gitCommand(next.integrationPath,['ls-tree','HEAD','--',relative]),new RegExp('160000 commit '+newer));
 // A later real checkout edit must supersede the saved pointer.
 await writeFile(path.join(root,relative,'local.txt'),'local edit');
 await gitCommand(path.join(root,relative),['add','.']);
 await gitCommand(path.join(root,relative),['commit','-m','local change'],{env:identity});
 const local=String(await gitCommand(path.join(root,relative),['rev-parse','HEAD'])).trim();
 const following=await manager.prepare('after-local-update');
 assert.match(await gitCommand(following.integrationPath,['ls-tree','HEAD','--',relative]),new RegExp('160000 commit '+local));
});

test('gitlink remains typed when independent tree fields are rebased during final review',async t=>{
 const {root,manager,state}=await fixture(t),relative='source/.runtime/checkout';
 const base='# LLM Task Graph\n## ROOT - 成果\n- Problem: 原问题\n- CurrentResult: 原结果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
 await writeFile(path.join(root,'task-tree.md'),base);
 const fresh=await manager.prepare('tree-base'),worker=await manager.createWorker('tree-base','source',fresh.snapshotCommit);
 const oid=await nestedRepo(worker,relative);
 await writeFile(path.join(worker,'task-tree.md'),base.replace('原结果','分支结果'));
 const commit=await manager.commit(worker,'tree and gitlink',fresh.snapshotCommit);
 await manager.integrate(fresh.integrationPath,commit,fresh.snapshotCommit);
 let reviews=0;
 const result=await manager.accept({integrationPath:fresh.integrationPath,snapshotCommit:fresh.snapshotCommit,changedFiles:[relative,'task-tree.md'],validateCandidate:async()=>{
  reviews++;await writeFile(path.join(root,'task-tree.md'),base.replace('原问题','最新问题'));
 }});
 assert.equal(reviews,1);assert.ok(result.appliedFiles.includes(relative));
 const actual=await readFile(path.join(root,'task-tree.md'),'utf8');assert.match(actual,/最新问题/);assert.match(actual,/分支结果/);
 const next=await manager.prepare('after-tree-rebase');
 assert.match(await gitCommand(next.integrationPath,['ls-tree','HEAD','--',relative]),new RegExp('160000 commit '+oid));
});
test('disjoint sibling deliveries preserve both external gitlink references',async t=>{
 const {manager,state}=await fixture(t),branches=[];
 for(const name of ['first','second']){
  const worker=await manager.createWorker('gitlinks',name,state.snapshotCommit),relative=`${name}/checkout`;
  const oid=await nestedRepo(worker,relative),commit=await manager.commit(worker,name,state.snapshotCommit);
  const integration=await manager.createWorker('gitlinks',name+'-integrate',state.snapshotCommit);
  await manager.integrate(integration,commit,state.snapshotCommit);branches.push({integrationPath:integration,snapshotCommit:state.snapshotCommit,changedFiles:[relative],relative,oid});
 }
 let arrived=0,release;const both=new Promise(resolve=>{release=resolve;});
 await Promise.all(branches.map(branch=>manager.accept({...branch,validateCandidate:async()=>{if(++arrived===2)release();await both;}})));
 const next=await manager.prepare('after-siblings');
 for(const {relative,oid} of branches)assert.match(await gitCommand(next.integrationPath,['ls-tree','HEAD','--',relative]),new RegExp('160000 commit '+oid));
});

test('the retained commerce checkout OID is transferable without its external object in the parent repository',async t=>{
 const {root,manager,state}=await fixture(t);
 const relative='design-research/reuse-kit/collected/inner-pages/new-sources/commerce-analytics/commerce/.runtime/checkout';
 const oid='f3df75b1a7e27969d1367a1ed40423250085d8df';
 const worker=await manager.createWorker('gitlinks','retained-commerce',state.snapshotCommit);
 await mkdir(path.join(worker,relative),{recursive:true});
 await writeFile(path.join(worker,'delivered.txt'),'independent retained product');
 await gitCommand(worker,['add','delivered.txt']);
 await gitCommand(worker,['update-index','--add','--cacheinfo',`160000,${oid},${relative}`]);
 const tree=String(await gitCommand(worker,['write-tree'])).trim();
 const commit=String(await gitCommand(worker,['commit-tree',tree,'-p',state.snapshotCommit,'-m','retained checkout replay'],{env:identity})).trim();
 await manager.integrate(state.integrationPath,commit,state.snapshotCommit);
 const result=await manager.accept({integrationPath:state.integrationPath,snapshotCommit:state.snapshotCommit,changedFiles:[relative,'delivered.txt']});
 assert.ok(result.appliedFiles.includes(relative));assert.equal(await readFile(path.join(root,'delivered.txt'),'utf8'),'independent retained product');
 const next=await manager.prepare('after-retained-commerce');
 assert.match(await gitCommand(next.integrationPath,['ls-tree','HEAD','--',relative]),new RegExp('160000 commit '+oid));
});
