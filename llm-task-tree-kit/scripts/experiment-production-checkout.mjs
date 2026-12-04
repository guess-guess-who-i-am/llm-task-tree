// Production-scale checkout experiment on a real snapshot commit, using a
// shared clone so the project itself is never touched. Measures one template
// build plus N concurrent worker checkouts.
import {execFile} from 'node:child_process';
import {mkdir,mkdtemp,readFile,readdir,rm,stat} from 'node:fs/promises';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {prepareSharedCheckout} from '../server/workspace-checkout-sharing.js';
import {gitCommand} from '../server/parallel-worktree.js';

const run=promisify(execFile);
const git=(cwd,args,options={})=>gitCommand(cwd,args,options);
const [projectRoot,commit,workers=String(13)]=process.argv.slice(2);
if(!projectRoot||!commit)throw new Error('usage: <projectRoot> <commit> [workers]');
const count=Number(workers);

const root=await mkdtemp(path.join(process.env.TMPDIR||os.tmpdir(),'prod-checkout-'));
try {
  const repo=path.join(root,'repo');
  await run('git',['clone','-q','--shared','--no-checkout',projectRoot,repo],{maxBuffer:64*1024*1024});
  const started=Date.now();
  const entries=String(await git(repo,['ls-tree','-rlz',commit])).split('\0').filter(Boolean).map(row=>{
    const split=row.indexOf('\t'),[mode,type,oid,bytes]=row.slice(0,split).trim().split(/\s+/);
    return {file:row.slice(split+1),mode,type,oid,size:Number(bytes)||0};
  });
  const bytes=entries.reduce((sum,row)=>sum+(row.size||0),0);
  console.log(JSON.stringify({phase:'inventory',entries:entries.length,bytes,ms:Date.now()-started}));

  const templateRoot=path.join(root,'templates');
  const buildStarted=Date.now();
  const first=await prepareSharedCheckout({projectRoot:repo,target:path.join(root,'w0'),commit,entries,git,templateRoot});
  const buildMs=Date.now()-buildStarted;
  await git(repo,['worktree','add','--no-checkout','--detach',path.join(root,'w0'),commit]);
  await first.install((at,args,options={})=>git(at,args,options));
  await first.dispose();
  console.log(JSON.stringify({phase:'template-build',ms:buildMs}));

  const results=[];
  const wave=Date.now();
  await Promise.all(Array.from({length:count},async(_,index)=>{
    const target=path.join(root,`w${index+1}`);
    const each=Date.now();
    const plan=await prepareSharedCheckout({projectRoot:repo,target,commit,entries,git,templateRoot});
    await git(repo,['worktree','add','--no-checkout','--detach',target,commit]);
    await plan.install((at,args,options={})=>git(at,args,options));
    await plan.dispose();
    const sample=await readFile(path.join(target,entries[0].file),'utf8').then(text=>text.length).catch(()=>-1);
    const diff=String(await git(target,['diff','--stat',commit,'--'])).trim();
    results.push({target:path.basename(target),ms:Date.now()-each,sampleBytes:sample,clean:diff===''});
  }));
  console.log(JSON.stringify({phase:'concurrent-clones',workers:count,wallMs:Date.now()-wave,maxMs:Math.max(...results.map(r=>r.ms)),results}));
} finally {
  await rm(root,{recursive:true,force:true});
}
