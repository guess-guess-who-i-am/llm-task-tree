import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {lstat,mkdtemp,mkdir,readFile,readdir,rm,stat,utimes,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {prepareCheckoutTemplate,pruneCheckoutTemplates} from './workspace-checkout-sharing.js';

const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
const exists=file=>stat(file).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;});

test('a foreground cancellation stops idle template pruning before deletion',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'template-prune-cancel-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const template=path.join(root,'old-template');
 await mkdir(template);await writeFile(template+'.ready','{}');
 const controller=new AbortController();controller.abort();
 await assert.rejects(pruneCheckoutTemplates(root,{maxAgeMs:0,now:Date.now()+1000,signal:controller.signal}),{name:'AbortError'});
 assert.equal(await exists(template),true);
 assert.equal(await exists(template+'.ready'),true);
});
async function fixture(t){
 const root=await mkdtemp(path.join(os.tmpdir(),'checkout-template-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 git(root,'init','-q');git(root,'config','user.name','T');git(root,'config','user.email','t@local');
 await mkdir(path.join(root,'src'),{recursive:true});
 for(let i=0;i<20;i++)await writeFile(path.join(root,'src',`f${i}.txt`),`${i}\n`.repeat(1200));
 git(root,'add','.');git(root,'commit','-qm','base');
 return {root,commit:git(root,'rev-parse','HEAD')};
}
const templateRoot=root=>path.join(root,'备用/IDE分支/工作区/.task-tree-checkout-templates');

test('a failed template checkout removes its incomplete build',async t=>{
 const {root,commit}=await fixture(t),folder=templateRoot(root);
 await assert.rejects(prepareCheckoutTemplate({projectRoot:root,commit,templateRoot:folder,
  git:async(_root,args)=>{if(args[0]==='checkout-index')throw new Error('disk full');return '';}}),/disk full/);
 assert.deepEqual(await readdir(folder),[],'aborted build still occupies disk');
});

test('workers materialize from one per-commit template and stay byte-isolated',async t=>{
 const {root,commit}=await fixture(t);
 const manager=createGitWorkspaceManager({projectRoot:root});
 const first=await manager.createWorker('run-1','a',commit);
 const second=await manager.createWorker('run-1','b',commit);
 assert.equal(git(first,'status','--porcelain','--untracked-files=no'),'');
 assert.equal(git(second,'status','--porcelain','--untracked-files=no'),'');
 assert.equal(await readFile(path.join(first,'src','f0.txt'),'utf8'),'0\n'.repeat(1200));
 const templates=await readdir(templateRoot(root));
 assert.ok(templates.some(name=>name===`${commit}.ready`),templates.join(','));
 await writeFile(path.join(first,'src','f0.txt'),'edited\n');
 // The template and the peer are copy-on-write clones, not shared inodes.
 assert.equal(await readFile(path.join(second,'src','f0.txt'),'utf8'),'0\n'.repeat(1200));
 assert.equal(await readFile(path.join(templateRoot(root),commit,'src','f0.txt'),'utf8'),'0\n'.repeat(1200));
 // Git sees only the one intended edit in the edited checkout.
 assert.equal(git(first,'status','--porcelain','--untracked-files=no'),'M src/f0.txt');
 assert.equal(git(second,'status','--porcelain','--untracked-files=no'),'');
});

test('an unmarked template directory is rebuilt instead of reused',async t=>{
 const {root,commit}=await fixture(t);
 const manager=createGitWorkspaceManager({projectRoot:root});
 const stale=path.join(templateRoot(root),commit);
 await mkdir(stale,{recursive:true});
 await writeFile(path.join(stale,'wrong.txt'),'stale\n');
 const worker=await manager.createWorker('run-1','a',commit);
 assert.equal(await exists(path.join(worker,'wrong.txt')),false);
 assert.equal(git(worker,'status','--porcelain','--untracked-files=no'),'');
 assert.equal(await exists(path.join(stale,'.ready')),false);
 assert.equal(await exists(`${stale}.ready`),true);
});

test('a workspace whose .git points nowhere is repaired instead of failing delegation',async t=>{
 const {root,commit}=await fixture(t);
 const manager=createGitWorkspaceManager({projectRoot:root});
 const contextKey='root-repair';
 const worker=path.join(root,'备用/IDE分支/工作区/contexts',contextKey);
 git(root,'worktree','add','--detach',worker,commit);
 // Simulate a pruned worktree: the directory and its .git pointer survive, the
 // Git admin entry behind them does not.
 const pointer=await readFile(path.join(worker,'.git'),'utf8');
 const admin=pointer.replace(/^gitdir:\s*/,'').trim();
 await rm(admin,{recursive:true,force:true});
 await assert.rejects(async()=>git(worker,'status'),/not a git repository/);
 const repaired=await manager.createWorker('run-1','a2',commit,{persistentContext:true,contextKey});
 assert.equal(git(repaired,'status','--porcelain','--untracked-files=no'),'');
 const siblings=await readdir(path.dirname(repaired));
 assert.ok(siblings.some(name=>name.startsWith(`${path.basename(repaired)}.broken-`)),siblings.join(','));
});

test('retention keeps the most recently used templates above the age limit',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'template-retention-age-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const base=Date.now()-10*86400000;
 for(const [index,name] of ['a','b','c','d'].entries()){
  await mkdir(path.join(root,name));
  await writeFile(path.join(root,`${name}.ready`),JSON.stringify({bytes:10}));
  const stamp=new Date(base+index*1000);
  await utimes(path.join(root,`${name}.ready`),stamp,stamp);
  await utimes(path.join(root,name),stamp,stamp);
 }
 const removed=await pruneCheckoutTemplates(root,{maxAgeMs:0,now:Date.now(),minKeep:3});
 assert.equal(removed.templates,1);
 assert.deepEqual((await readdir(root)).filter(name=>name.endsWith('.ready')).sort(),['b.ready','c.ready','d.ready']);
});

test('the byte budget drops the coldest template but never the newest',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'template-retention-bytes-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const now=Date.now();
 for(const [index,name] of ['hot','warm','cold'].entries()){
  await mkdir(path.join(root,name));
  await writeFile(path.join(root,`${name}.ready`),JSON.stringify({bytes:100}));
  const stamp=new Date(now-(index+1)*1000);
  await utimes(path.join(root,`${name}.ready`),stamp,stamp);
 }
 const newest=await lstat(path.join(root,'hot.ready'));
 await utimes(path.join(root,'hot.ready'),new Date(),new Date());
 const removed=await pruneCheckoutTemplates(root,{maxAgeMs:86400000,now,maxBytes:150,minKeep:0});
 assert.equal(removed.templates,2);
 assert.deepEqual((await readdir(root)).filter(name=>name.endsWith('.ready')),['hot.ready']);
 assert.ok(newest);
});

test('a template in active use survives every retention rule',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'template-retention-active-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 for(const name of ['active','idle']){
  await mkdir(path.join(root,name));
  await writeFile(path.join(root,`${name}.ready`),JSON.stringify({bytes:100}));
  await utimes(path.join(root,`${name}.ready`),new Date(0),new Date(0));
 }
 const removed=await pruneCheckoutTemplates(root,{maxAgeMs:0,now:Date.now(),keep:new Set(['active'])});
 assert.equal(removed.templates,0);
 assert.deepEqual((await readdir(root)).filter(name=>name.endsWith('.ready')).sort(),['active.ready','idle.ready']);
});

test('reusing a template refreshes its retention evidence for a later sweep',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'template-retention-touch-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const old=new Date(Date.now()-2*3600000);
 await mkdir(path.join(root,'reusable'));
 await writeFile(path.join(root,'reusable.ready'),JSON.stringify({bytes:10}));
 await utimes(path.join(root,'reusable.ready'),old,old);
 await prepareCheckoutTemplate({projectRoot:root,commit:'a'.repeat(40),git:async()=>'',
  templateRoot:root,entries:[],key:'reusable'});
 const fresh=await lstat(path.join(root,'reusable.ready'));
 assert.ok(fresh.mtimeMs>old.getTime()+60000,'reuse must leave a newer marker time');
});

test('a content change clones the previous template and applies only the delta',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'template-delta-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const run=(cwd,args,options={})=>Promise.resolve(execFileSync('git',args,{cwd,encoding:'utf8',...options}));
 git(root,'init','-q');
 await writeFile(path.join(root,'keep.txt'),'keep\n');
 await writeFile(path.join(root,'gone.txt'),'gone\n');
 await writeFile(path.join(root,'change.txt'),'before\n');
 git(root,'add','-A');
 git(root,'-c','user.name=Test','-c','user.email=test@local','commit','-qm','base');
 const commitA=git(root,'rev-parse','HEAD');
 const entriesFor=commit=>execFileSync('git',['ls-tree','-rlz',commit],{cwd:root,encoding:'utf8'})
  .split('\0').filter(Boolean).map(row=>{const at=row.indexOf('\t'),[mode,type,oid,size]=row.slice(0,at).split(/\s+/);
   return {file:row.slice(at+1),mode,type,oid,size:Number(size)||0};});
 const templateRoot=path.join(root,'templates');
 await prepareCheckoutTemplate({projectRoot:root,commit:commitA,git:run,templateRoot,entries:entriesFor(commitA),key:commitA});
 await writeFile(path.join(root,'change.txt'),'after\n');
 await writeFile(path.join(root,'added.txt'),'added\n');
 git(root,'rm','-q','gone.txt');
 git(root,'add','-A');
 git(root,'-c','user.name=Test','-c','user.email=test@local','commit','-qm','change');
 const commitB=git(root,'rev-parse','HEAD');
 await prepareCheckoutTemplate({projectRoot:root,commit:commitB,git:run,templateRoot,entries:entriesFor(commitB),key:commitB});
 const marker=JSON.parse(await readFile(path.join(templateRoot,`${commitB}.ready`),'utf8'));
 assert.equal(marker.base,commitA,'a changed commit must reuse the previous template as its base');
 assert.equal(await readFile(path.join(templateRoot,commitB,'change.txt'),'utf8'),'after\n');
 assert.equal(await readFile(path.join(templateRoot,commitB,'added.txt'),'utf8'),'added\n');
 assert.equal(await readFile(path.join(templateRoot,commitB,'keep.txt'),'utf8'),'keep\n');
 assert.equal(await exists(path.join(templateRoot,commitB,'gone.txt')),false);
});
