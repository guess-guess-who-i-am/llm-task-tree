// Measures isolated-workspace preparation with and without the per-commit
// template. Run with the IDE runtime Node (v22) on a machine with APFS.
import {execFile} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile,readFile,stat,readdir} from 'node:fs/promises';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {prepareSharedCheckout} from '../server/workspace-checkout-sharing.js';
import {gitCommand} from '../server/parallel-worktree.js';

const run=promisify(execFile);
const git=async(cwd,args,options={})=>gitCommand(cwd,args,options);

async function buildProject(root,{files=20000,bigFiles=6}={}){
  await mkdir(root,{recursive:true});
  await git(root,['init','-q']);
  // An empty HEAD tree reproduces projects whose content is untracked.
  const empty=String(await git(root,['hash-object','-t','tree','--stdin','-w'])).trim();
  const commit=String(await git(root,['commit-tree',empty,'-m','init'],{
    env:{GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@t',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@t'}})).trim();
  await git(root,['update-ref','HEAD',commit,'']);
  const body='x'.repeat(4096);
  const written=[];
  for(let i=0;i<files;i++){
    const file=path.join(root,`src/d${i%97}/f${i}.txt`);
    written.push((async()=>{await mkdir(path.dirname(file),{recursive:true});await writeFile(file,`${i}:${body}`);})());
    if(written.length>=500){await Promise.all(written);written.length=0;}
  }
  await Promise.all(written);
  await mkdir(path.join(root,'assets'),{recursive:true});
  for(let i=0;i<bigFiles;i++){
    await writeFile(path.join(root,`assets/big${i}.bin`),Buffer.alloc(32*1024*1024,i));
  }
}

async function snapshot(projectRoot,commit){
  const index=path.join(await mkdtemp(path.join(os.tmpdir(),'snapidx-')),'index');
  const env={GIT_INDEX_FILE:index};
  await git(projectRoot,['read-tree',commit],{env});
  const paths=String(await git(projectRoot,['ls-files','--others','--exclude-standard','-z'],{env})).split('\0').filter(Boolean);
  await git(projectRoot,['add','-A','--','.'],{env});
  const tree=String(await git(projectRoot,['write-tree'],{env})).trim();
  const snap=String(await git(projectRoot,['commit-tree',tree,'-p',commit,'-m','snapshot'],{
    env:{...env,GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@t',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@t'}})).trim();
  await rm(path.dirname(index),{recursive:true,force:true});
  return {commit:snap,paths:paths.length};
}

async function entriesFor(projectRoot,commit){
  return String(await git(projectRoot,['ls-tree','-rlz',commit])).split('\0').filter(Boolean).map(row=>{
    const split=row.indexOf('\t'),[mode,type,oid,bytes]=row.slice(0,split).trim().split(/\s+/);
    return {file:row.slice(split+1),mode,type,oid,size:Number(bytes)||0};
  });
}

async function checkoutWith({projectRoot,target,commit,templateRoot}){
  const entries=await entriesFor(projectRoot,commit);
  const started=Date.now();
  const plan=await prepareSharedCheckout({projectRoot,target,commit,entries,git,templateRoot});
  const staged=Date.now();
  await git(projectRoot,['worktree','add','--no-checkout','--detach',target,commit]);
  const registered=Date.now();
  await plan.install(async(at,args,options={})=>git(at,args,options));
  const installed=Date.now();
  if(!plan.template)await git(target,['reset','--hard',commit]);
  const finished=Date.now();
  const status=String(await git(target,['status','--porcelain','--untracked-files=no'])).trim();
  const receipt=await plan.receipt();await plan.dispose();
  return {template:!!plan.template,stageMs:staged-started,registrationMs:registered-staged,
    installMs:installed-registered,resetMs:finished-installed,totalMs:finished-started,
    clean:status==='',shared:receipt};
}

const root=await mkdtemp(path.join(os.tmpdir(),'checkout-exp-'));
try{
  const project=path.join(root,'project');
  await buildProject(project);
  const head=String(await git(project,['rev-parse','HEAD'])).trim();
  const snap=await snapshot(project,head);
  const entries=await entriesFor(project,snap.commit);
  const bytes=entries.reduce((sum,row)=>sum+row.size,0);
  console.log(JSON.stringify({project,entries:entries.length,bytes,cloneCandidates:entries.filter(r=>r.size>=4096).length}));

  const before=path.join(root,'work','before');
  await mkdir(path.dirname(before),{recursive:true});
  const old=await checkoutWith({projectRoot:project,target:before,commit:snap.commit});
  console.log(JSON.stringify({mode:'per-file',...old}));

  // First template build pays the one-time materialization, so it is reported
  // separately from the per-worker clones that follow.
  const templateRoot=path.join(root,'work','.templates');
  const first=await checkoutWith({projectRoot:project,target:path.join(root,'work','w1'),commit:snap.commit,templateRoot});
  console.log(JSON.stringify({mode:'template-first',...first}));
  await mkdir(path.join(root,'work'),{recursive:true});
  const clones=[];
  for(let i=2;i<=4;i++){
    clones.push(await checkoutWith({projectRoot:project,target:path.join(root,'work',`w${i}`),commit:snap.commit,templateRoot}));
  }
  console.log(JSON.stringify({mode:'template-reuse',clones:clones.map(row=>({totalMs:row.totalMs,installMs:row.installMs,clean:row.clean}))}));
  // Isolation: a write in one checkout must not reach the template or peers.
  await writeFile(path.join(root,'work','w2','src','d0','f0.txt'),'changed');
  const peers=await Promise.all([path.join(root,'work','w3','src','d0','f0.txt')].map(async file=>({peer:(await readFile(file,'utf8')).startsWith('0:')})));
  const templateFile=path.join(templateRoot,snap.commit,'src','d0','f0.txt');
  console.log(JSON.stringify({isolation:{peerUnchanged:peers[0].peer,templateUnchanged:(await readFile(templateFile,'utf8')).startsWith('0:')}}));
} finally {
  await rm(root,{recursive:true,force:true});
}
