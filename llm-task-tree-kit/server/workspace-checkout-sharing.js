import {createHash} from 'node:crypto';
import {lstat,mkdir,mkdtemp,open,readFile,readdir,rename,rm,rmdir,utimes,writeFile} from 'node:fs/promises';
import {tmpdir,uptime} from 'node:os';
import path from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {cloneTree,cloneVerifiedFiles,verifyTemplateFiles} from './shared-file-copy.js';
import {cacheVerifiedCheckoutStats} from './verified-checkout-index.js';

const privatePart=part=>/^(?:\.git|\.ssh|\.env(?:\..*)?|auth\.json|credentials(?:\..*)?|id_rsa|id_ed25519)$/.test(part)||/\.(?:pem|key|p12|pfx)$/i.test(part);
const absent=error=>['ENOENT','ENOTDIR'].includes(error.code);
// Join every issued operation even on failure: cleanup must never race a
// rename still writing into the disposable checkout. Bound metadata pressure.
async function batches(rows,operation){
 const values=[];
 for(let offset=0;offset<rows.length;offset+=8){
  const results=await Promise.allSettled(rows.slice(offset,offset+8).map(operation));
  const failed=results.find(row=>row.status==='rejected');
  if(failed)throw failed.reason;
  values.push(...results.map(row=>row.value));
 }
 return values;
}
// One materialized template per snapshot commit. Building it costs a single
// git checkout-index pass; every worker afterwards is one recursive clonefile.
// The template is a plain file tree (no .git), so it can be cloned into the
// empty worktree directory before the private index is installed.
// Templates this process materialized or cloned from, with the moment of last
// use. The idle sweep runs in the same process, so this is the authoritative
// answer to "may I delete it": a template used moments ago is worth keeping
// even if three newer ones arrived meanwhile.
const templateUse=new Map();
export function templateKeysInUse({withinMs=60*60000,now=Date.now()}={}){
 return [...templateUse].filter(([,at])=>now-at<=withinMs).map(([key])=>key);
}

// A signature row is `key=value`; a value absent from the neutral set means the
// setting deviates from a plain checkout.
function conversionSensitive(name,signature){
 for(const row of String(signature||'').split('\n')){
  const cut=row.indexOf('=');
  if(cut<0)continue;
  if(row.slice(0,cut).trim().toLowerCase()!==`core.${name}`)continue;
  return !['false','no','off','0',''].includes(row.slice(cut+1).trim().toLowerCase());
 }
 return false;
}
// A template is a full copy of the project. When only a few files changed, a
// new template must not rewrite every byte: clone the previous template with
// copy-on-write and apply the diff, so runtime storage grows by the delta.
async function findTemplateBase({templateRoot,envSuffix,excludeKey,signal}){
 let names=[];
 try{names=await readdir(templateRoot);}catch(error){if(absent(error))return null;throw error;}
 let best=null;
 for(const name of names){
  signal?.throwIfAborted();
  if(!name.endsWith('.ready'))continue;
  const key=name.slice(0,-6);
  if(key===excludeKey)continue;
  // Only a template produced by the same checkout environment can be a base:
  // conversion settings change the bytes a checkout writes.
  const suffix=key.includes('-')?key.slice(key.lastIndexOf('-')):'';
  if(suffix!==envSuffix)continue;
  const template=path.join(templateRoot,key);
  const info=await lstat(path.join(templateRoot,name)).catch(()=>null);
  const directory=await lstat(template).catch(()=>null);
  if(!info||!directory?.isDirectory())continue;
  let marker=null;
  try{marker=JSON.parse(await readFile(path.join(templateRoot,name),'utf8'));}catch{}
  if(!marker?.commit)continue;
  if(!best||info.mtimeMs>best.mtimeMs)best={key,template,commit:marker.commit,mtimeMs:info.mtimeMs};
 }
 return best;
}
// Paths whose checked-out bytes differ between two commits. Deletions are
// removed from the clone; additions and modifications are the only files a
// checkout must write.
async function changedCheckoutPaths({projectRoot,baseCommit,commit,git,signal}){
 const output=String(await git(projectRoot,['diff','--no-renames','--name-status','-z',baseCommit,commit,'--'],{signal}));
 const fields=output.split('\0');
 const write=[],remove=[];
 for(let index=0;index+1<fields.length;index+=2){
  const status=fields[index],file=fields[index+1];
  if(!status||!file)continue;
  if(status.startsWith('D'))remove.push(file);
  else write.push(file);
 }
 return {write,remove};
}
export async function prepareCheckoutTemplate({projectRoot,commit,git,templateRoot,entries=[],key,signal,verifyConversions=false}){
 const hex=/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
 if(!hex.test(String(commit)))throw Object.assign(new Error('检出模板提交标识无效'),{code:'CHECKOUT_TEMPLATE_INVALID'});
 const name=String(key||commit);
 if(!/^[A-Za-z0-9._-]{1,200}$/.test(name))throw Object.assign(new Error('检出模板标识无效'),{code:'CHECKOUT_TEMPLATE_INVALID'});
 await mkdir(templateRoot,{recursive:true,mode:0o700});
 const template=path.join(templateRoot,name);
 const ready=`${template}.ready`,lock=`${template}.lock`;
 const usable=async()=>{
  try {
   const marker=await lstat(ready);
   if(!marker.isFile()||!(await lstat(template)).isDirectory())return false;
   // Retention is least-recently-used across processes, so a reuse must leave
   // evidence a later sweep can order; refresh only when the marker is stale
   // enough that the write cannot be confused with churn.
   if(Date.now()-marker.mtimeMs>60000)await utimes(ready,new Date(),new Date()).catch(()=>{});
   return true;
  }catch(error){if(absent(error))return false;throw error;}
 };
 if(await usable()){templateUse.set(name,Date.now());return template;}
 for(let attempt=0;;attempt++){
  signal?.throwIfAborted();
  try {await mkdir(lock,{mode:0o700});break;}
  catch(error){
   if(error.code!=='EEXIST')throw error;
   const info=await lstat(lock).catch(()=>null);
   if(!info||Date.now()-info.mtimeMs>10*60000){await rmdir(lock).catch(()=>{});if(attempt<3)continue;}
   // Another process is building the same commit. Waiting is cheaper than a
   // duplicate 149k-file checkout and keeps one template authoritative.
   for(let waited=0;waited<600000;waited+=250){
    signal?.throwIfAborted();
    if(await usable()){templateUse.set(name,Date.now());return template;}
    await pause(250,undefined,{signal});
   }
   throw Object.assign(new Error('检出模板准备超时'),{code:'CHECKOUT_TEMPLATE_TIMEOUT'});
  }
 }
 let staging;
 try {
  if(await usable()){templateUse.set(name,Date.now());return template;}
  staging=await mkdtemp(path.join(templateRoot,'.build-'));
  const envSuffix=name.startsWith(commit)?name.slice(commit.length):'';
  const base=await findTemplateBase({templateRoot,envSuffix,excludeKey:name,signal});
  const index=`${staging}.index`;
  let verifiedEntries=entries;
  let baseCommit='';
  try {
   const env={GIT_INDEX_FILE:index};
   let baseUsed=null;
   if(base&&base.commit!==commit){
    signal?.throwIfAborted();
    // Byte-exact copy-on-write clone: unchanged files share blocks with the
    // previous template, so a content change costs only its delta. clonefile
    // requires an absent target, and a filesystem without clone support falls
    // back to an ordinary checkout instead of failing the run.
    try{
     await rm(staging,{recursive:true,force:true});
     await cloneTree(base.template,staging,{signal});
     baseUsed=base;
    }catch(error){
     if(signal?.aborted)throw error;
     await mkdir(staging,{recursive:true,mode:0o700});
    }
   }
   if(baseUsed){
    baseCommit=baseUsed.commit;
    await git(projectRoot,['read-tree',commit],{env,signal});
    const delta=await changedCheckoutPaths({projectRoot,baseCommit:baseUsed.commit,commit,git,signal});
    for(const file of delta.remove){
     const target=path.join(staging,file);
     if(!path.resolve(target).startsWith(path.resolve(staging)+path.sep))continue;
     await rm(target,{force:true});
    }
    if(delta.write.length)await git(projectRoot,['checkout-index','-f','-z','--stdin',`--prefix=${staging}${path.sep}`],{env,signal,input:delta.write.join('\0')+'\0'});
    // Files carried from a verified base were checked when that base was built;
    // only the delta needs blob verification again.
    const changed=new Set([...delta.write]);
    verifiedEntries=entries.filter(row=>changed.has(row.file));
   }else{
    await git(projectRoot,['read-tree',commit],{env,signal});
    // checkout-index applies the repository's own conversion attributes, so the
    // template holds exactly what a plain checkout would write.
    await git(projectRoot,['checkout-index','-a','-f',`--prefix=${staging}${path.sep}`],{env,signal});
   }
  }finally{await rm(index,{force:true});}
  // Verify the shared bytes once, here, against the commit's blob identities.
  // Workers then clone a tree whose content is already proven, instead of each
  // re-reading the same gigabytes. When the environment converts line endings,
  // Git's own clean filter defines identity: CRLF bytes are as correct as the
  // blob they normalize to, so the check normalizes before comparing instead of
  // rejecting a faithful checkout or trusting an unverified one.
  if(verifiedEntries.length){
   const check=await verifyTemplateFiles(staging,verifiedEntries,{signal,lineEndingConverted:verifyConversions});
   if(check.bad?.length)throw Object.assign(
     new Error(`检出模板内容与提交不一致（${check.bad.slice(0,3).map(row=>`${row.file}:${row.reason}`).join(', ')}），已放弃该模板`),
     {code:'CHECKOUT_TEMPLATE_MISMATCH'});
  }
  // An existing directory without its .ready marker is an abandoned build,
  // never a template. Replace it instead of keeping a half-written tree.
  await rm(template,{recursive:true,force:true});
  try {await rename(staging,template);}
  catch(error){if(!['EEXIST','ENOTEMPTY','ENOTDIR','EISDIR'].includes(error.code))throw error;await rm(staging,{recursive:true,force:true});}
  await writeFile(ready,JSON.stringify({commit,...(baseCommit?{base:baseCommit}:{}),createdAt:new Date().toISOString(),
   fileCount:entries.length,bytes:entries.reduce((sum,row)=>sum+(Number(row.size)||0),0)})+'\n',{flag:'wx',mode:0o600})
   .catch(error=>{if(error.code!=='EEXIST')throw error;});
  templateUse.set(name,Date.now());
  return template;
 }finally{
  try{if(staging)await rm(staging,{recursive:true,force:true});}
  finally{await rmdir(lock).catch(()=>{});}
 }
}

async function directorySize(root){
 let total=0;
 const walk=async at=>{
  let list;
  try{list=await readdir(at,{withFileTypes:true});}catch(error){if(absent(error))return;throw error;}
  for(const entry of list){
   const file=path.join(at,entry.name);
   if(entry.isDirectory())await walk(file);
   else if(entry.isFile())total+=(await lstat(file)).size;
  }
 };
 await walk(root);
 return total;
}
export async function pruneCheckoutTemplates(templateRoot,{maxAgeMs=3*86400000,now=Date.now(),keep=new Set(),minKeep=3,maxBytes=Infinity,signal}={}){
 signal?.throwIfAborted();
 const removed={templates:0,bytes:0};
 let entries;
 try{entries=await readdir(templateRoot);}catch(error){if(absent(error))return removed;throw error;}
 const candidates=[];
 for(const name of entries){
  signal?.throwIfAborted();
  if(name.endsWith('.lock')||name.startsWith('.build-'))continue;
  if(name.startsWith('.'))continue;
  const file=path.join(templateRoot,name);
  if(!name.endsWith('.ready')){
   // A directory without .ready never finished building; reclaim it by age.
   const info=await lstat(file).catch(()=>null);
   if(!info?.isDirectory())continue;
   const marker=await lstat(`${file}.ready`).catch(()=>null);
   if(!marker&&now-Math.max(info.birthtimeMs||0,info.mtimeMs)>3600000){signal?.throwIfAborted();await rm(file,{recursive:true,force:true});removed.templates++;}
   continue;
  }
  const key=path.basename(name,'.ready');
  const info=await lstat(file).catch(()=>null);
  if(!info)continue;
  let recorded=null;
  try{recorded=JSON.parse(await readFile(file,'utf8'));}catch(error){if(!absent(error)&&error.name!=='SyntaxError')throw error;}
  const bytes=Number.isFinite(recorded?.bytes)?Number(recorded.bytes):await directorySize(file.replace(/\.ready$/,''));
  candidates.push({key,file,lastUse:info.mtimeMs,bytes});
 }
 // Least recently used first, so the floor and the budget drop the coldest.
 candidates.sort((left,right)=>right.lastUse-left.lastUse);
 let total=candidates.reduce((sum,row)=>sum+row.bytes,0);
 for(const [index,row] of candidates.entries()){
  signal?.throwIfAborted();
  const expired=now-row.lastUse>maxAgeMs;
  const overBudget=total>maxBytes;
  // Recent use protects a template from age-based cleanup, but not from the
  // hard byte budget: storage past the ceiling is worse than rebuilding a
  // recently used cache entry. The newest template always survives.
  if(keep.has(row.key)&&!overBudget&&!expired)continue;
  // The floor keeps the most recently used templates regardless of age, so a
  // quiet period cannot empty the cache. The byte budget overrides the floor
  // except for the newest template, because storing past the budget is worse
  // than rebuilding the coldest one.
  if(index===0)continue;
  if(index<Math.min(minKeep,candidates.length)&&!overBudget)continue;
  if(!expired&&!overBudget)continue;
  await rm(row.file,{force:true});
  await rm(row.file.replace(/\.ready$/,''),{recursive:true,force:true});
  total-=row.bytes;removed.templates++;removed.bytes+=row.bytes;
 }
 return removed;
}

// Stage private native clones before admission, so reserved capacity reflects
// actual verified sharing rather than an optimistic filesystem guess. Nothing
// is hardlinked, and Git still writes every exceptional/converted/missing path.
// Paths whose checkout bytes differ from the committed blob (line-ending or
// filter conversion). Sharing such a file would serve bytes that never existed
// in the object database, so both checkout strategies must decline it.
async function conversionExcluded({projectRoot,commit,candidates,git,signal}){
 // Everything that decides what `git checkout` writes, and which the commit
 // itself cannot describe. Two runs of the same commit must share one template
 // only when all of it is equal: filters (git-lfs and friends), symlink and
 // case handling, the local attributes file and the global one. Missing any of
 // them serves bytes that never belonged to this commit.
 const signature=await checkoutEnvironmentSignature({projectRoot,git,signal});
 const config=await git(projectRoot,['config','--get-regexp','^core\\.(autocrlf|eol|sparsecheckout)$']).catch(error=>{
  if(error.code===1||error.exitCode===1)return '';throw error;
 });
 // Sparse checkout changes which paths a checkout writes at all, so no file
 // can be shared from a template keyed only on the commit. Line-ending and
 // filter conversion still apply per file and are resolved in the template
 // build itself, where the checked-out tree can be inspected.
 if(conversionSensitive('sparsecheckout',signature))return {all:true,converted:new Set(),signature};
 if(!candidates.length)return {all:false,converted:new Set(),signature};
 const staging=await mkdtemp(path.join(tmpdir(),'task-tree-attrs-'));
 const index=path.join(staging,'index');
 try {
  const env={GIT_INDEX_FILE:index};
  await git(projectRoot,['read-tree',commit],{env,signal});
  const attrs=String(await git(projectRoot,['check-attr','--cached','-z','--stdin','text','eol','filter','ident','working-tree-encoding'],
   {env,signal,input:candidates.map(row=>row.file+'\0').join('')})).split('\0');
  const converted=new Set();
  for(let i=0;i+2<attrs.length;i+=3)if(!['unspecified','unset'].includes(attrs[i+2]))converted.add(attrs[i]);
  return {all:false,converted,signature};
 }finally{
  await rm(index,{force:true});
  if(staging)await rm(staging,{recursive:true,force:true});
 }
}

// The checkout environment is everything that changes what `git checkout`
// writes but that the commit cannot describe. The signature lists only the
// deviations from a plain checkout: when nothing deviates the key is exactly
// the commit, and when something does the key changes with it. Equal key means
// byte-equal content, so reuse is safe and a new template appears only when the
// output would genuinely differ.
const CHECKOUT_NEUTRAL={
 'core.autocrlf':['false','no','off','0'],
 'core.eol':['native',''],
 'core.sparsecheckout':['false','no','off','0'],
 'core.symlinks':['true','yes','on','1'],
 'core.precomposeunicode':['true','yes','on','1'],
 'core.filemode':['true','yes','on','1']
};
async function readIfPresent(file){
 try{return await readFile(file);}
 catch(error){if(['ENOENT','EISDIR','ENOTDIR'].includes(error.code))return null;throw error;}
}
export async function checkoutEnvironmentSignature({projectRoot,git,signal}){
 const config=await git(projectRoot,['config','--get-regexp','^(core|filter)\\.'])
  .catch(error=>{if(error.code===1||error.exitCode===1)return '';throw error;});
 const deviations=[];
 for(const line of String(config).split('\n').map(row=>row.trim()).filter(Boolean)){
  const [key,...rest]=line.split(/\s+/);
  const name=key.toLowerCase(),value=(rest.join(' ')||'').trim().toLowerCase();
  if(name.startsWith('filter.')){deviations.push(`${name}=${value}`);continue;}
  const neutral=CHECKOUT_NEUTRAL[name];
  if(neutral===undefined){
   // A conversion setting we do not model, or a custom attributes file, can
   // still change checked-out bytes, so it counts as a deviation.
   if(name==='core.attributesfile')deviations.push(`${name}=${value}`);
   continue;
  }
  if(!neutral.includes(value))deviations.push(`${name}=${value}`);
 }
 // Local attribute files and sparse patterns are repository state, not commits.
 for(const name of ['attributes','sparse-checkout']){
  const body=await readIfPresent(path.join(projectRoot,'.git','info',name));
  if(body)deviations.push(`info/${name}:${createHash('sha256').update(body).digest('hex')}`);
 }
 const attributesFile=deviations.find(row=>row.startsWith('core.attributesfile='));
 if(attributesFile){
  const file=attributesFile.slice(attributesFile.indexOf('=')+1);
  const body=await readIfPresent(path.resolve(projectRoot,file));
  deviations.push(`attributesFile:${body?createHash('sha256').update(body).digest('hex'):'absent'}`);
 }
 return deviations.sort().join('\n');
}

export async function prepareSharedCheckout({projectRoot,target,commit,entries,git,signal,templateRoot}){
 const shared=new Map();let staging;
 const verification={hashedFiles:0,hashedBytes:0,reusedFiles:0,reusedBytes:0};
 const plan={shared,sharedFiles:0,sharedFileBytes:0,
  dispose:async()=>{if(staging)await rm(staging,{recursive:true,force:true});},
  async install(command){
   if(!shared.size)return;
   await command(target,['-c','index.version=2','-c','core.splitIndex=false','read-tree',commit],{env:{GIT_INDEX_VERSION:'2'}});
   await batches([...shared],async([file,row])=>{
    const destination=path.join(target,file);await mkdir(path.dirname(destination),{recursive:true});
    await rename(row.staged,destination);
    const info=await lstat(destination);row.inode=info.ino;row.device=info.dev;
   });
   // Exact blob verification happened on each private clone before admission.
   // Populate only normal stat data, retaining Git's later edit detection.
   await cacheVerifiedCheckoutStats(target,shared,command);
  },
  async receipt(){
   let sharedFiles=0,sharedFileBytes=0;
   const verified=await batches([...shared],async([file,row])=>{
    const info=await lstat(path.join(target,file));
    return info.ino===row.inode&&info.dev===row.device?row.size:null;
   });
   for(const size of verified)if(size!==null){sharedFiles++;sharedFileBytes+=size;}
   return {sharedFiles,sharedFileBytes,...verification};
  }
 };
 if(!['darwin','linux'].includes(process.platform))return plan;
 if(templateRoot){
  const templateCandidates=entries.filter(row=>/^100(?:644|755)$/.test(row.mode)&&row.size>=4096&&!path.isAbsolute(row.file)
   &&!row.file.split('/').some(part=>!part||part==='.'||part==='..'||privatePart(part)));
  const conversion=await conversionExcluded({projectRoot,commit,candidates:templateCandidates,git,signal})
   .catch(error=>{if(signal?.aborted)throw error;return {all:true,converted:new Set()};});
  const shareable=conversion.all?[]:templateCandidates.filter(row=>!conversion.converted.has(row.file));
  const templateKey=conversion.signature?`${commit}-${createHash('sha256').update(conversion.signature).digest('hex').slice(0,12)}`:commit;
  try {plan.template=await prepareCheckoutTemplate({projectRoot,commit,git,templateRoot,entries:shareable,key:templateKey,signal,
   verifyConversions:Boolean(conversion.signature)});}
  catch(error){if(signal?.aborted)throw error;plan.template='';}
  if(plan.template){
   plan.sharedFiles=shareable.length;
   plan.sharedFileBytes=shareable.reduce((sum,row)=>sum+(Number(row.size)||0),0);
   // Every entry materializes as a copy-on-write clone of the template, so
   // admission charges directory entries but never the same bytes twice.
   for(const row of entries)shared.set(row.file,{...row});
   // Registration already wrote the private .git pointer. Replace only that
   // pointer with the cloned tree: the worktree path stays authoritative, so no
   // repair step or second checkout is needed.
   plan.install=async command=>{
    const pointer=await readFile(path.join(target,'.git'));
    await rm(path.join(target,'.git'),{force:true});
    await rmdir(target);
    await cloneTree(plan.template,target,{signal});
    await writeFile(path.join(target,'.git'),pointer,{mode:0o644});
    await command(target,['-c','index.version=2','-c','core.splitIndex=false','read-tree',commit],{env:{GIT_INDEX_VERSION:'2'}});
    // read-tree records OIDs but leaves stat data empty. Without this step,
    // the first diff/status hashes the entire cloned asset corpus again.
    // Cache only regular blobs verified in the template; converted and other
    // exceptional paths still receive Git's ordinary content checks.
    const verified=new Map((await batches(shareable,async row=>{
     const info=await lstat(path.join(target,row.file));
     // A converted path legitimately differs in size from its blob, so its
     // stat cache cannot claim it is unchanged. Git's clean filter decides it
     // instead, exactly as for a checkout Git wrote itself.
     if(info.size!==Number(row.size))return null;
     return [row.file,{...row,inode:info.ino,device:info.dev}];
    })).filter(Boolean));
    if(verified.size)await cacheVerifiedCheckoutStats(target,verified,command);
   };
   // The template's own bytes were verified once when it was built; the worker
   // checkout is a kernel clone of that verified tree, so no per-worker hashing
   // happens and none is claimed.
   plan.receipt=async()=>({sharedFiles:plan.sharedFiles,sharedFileBytes:plan.sharedFileBytes,
     template:true,hashedFiles:0,hashedBytes:0,reusedFiles:0,reusedBytes:0,
     verifiedFiles:plan.sharedFiles,verifiedBytes:plan.sharedFileBytes});
   return plan;
  }
 }
 const candidates=entries.filter(row=>/^100(?:644|755)$/.test(row.mode)&&row.size>=4096&&!path.isAbsolute(row.file)
  &&!row.file.split('/').some(part=>!part||part==='.'||part==='..'||privatePart(part)));
 if(!candidates.length)return plan;
 try{
  const config=await git(projectRoot,['config','--get-regexp','^core\\.(autocrlf|eol|sparsecheckout)$']).catch(error=>{
   if(error.code===1||error.exitCode===1)return '';throw error;
  });
  if(String(config).split('\n').some(line=>{
   const [key,value='true']=line.trim().toLowerCase().split(/\s+/);
   return ['core.autocrlf','core.sparsecheckout'].includes(key)?!['false','no','off','0'].includes(value):key==='core.eol'&&value==='crlf';
  }))return plan;
  await mkdir(path.dirname(target),{recursive:true});
  staging=await mkdtemp(path.join(path.dirname(target),`.task-tree-checkout-${process.pid}-`));
  const env={GIT_INDEX_FILE:path.join(staging,'index')};
  await git(projectRoot,['read-tree',commit],{env});
  const attrs=String(await git(projectRoot,['check-attr','--cached','-z','--stdin','text','eol','filter','ident','working-tree-encoding'],
   {env,input:candidates.map(row=>row.file+'\0').join('')})).split('\0');
  const converted=new Set();
  for(let i=0;i+2<attrs.length;i+=3)if(!['unspecified','unset'].includes(attrs[i+2]))converted.add(attrs[i]);
  let pending=candidates.filter(row=>!converted.has(row.file)),nextFile=0;
  // Results may live only in another branch. Git's registry supplies the
  // donors without walking their trees; clone verification still requires
  // exact target blob identity, so a dirty/stale donor is never authoritative.
  const roots=[path.resolve(projectRoot)];
  for(let donor=0;pending.length;donor++){
   const root=roots[donor];if(!root)break;
   signal?.throwIfAborted();
   // The native clone batch validates every parent and the source size before
   // cloning, then verifies the private clone's exact Git blob. Avoid sending
   // each path component through a separate JS/libuv round trip as well.
   const sources=pending.map(row=>({...row,sourceRoot:root,source:path.join(root,row.file),target:path.join(staging,String(nextFile++))}));
   for(const index of await cloneVerifiedFiles(sources,{signal,onMetrics:metrics=>{
    for(const key of Object.keys(verification))verification[key]+=metrics[key];
   }})){
    const row=sources[index];shared.set(row.file,{...row,staged:row.target});
    plan.sharedFiles++;plan.sharedFileBytes+=row.size;
   }
   pending=pending.filter(row=>!shared.has(row.file));
   if(donor===0&&pending.length){
    const registry=String(await git(projectRoot,['worktree','list','--porcelain','-z']));
    for(const field of registry.split('\0'))if(field.startsWith('worktree ')){
     const peer=path.resolve(field.slice(9));
     if(peer!==path.resolve(target)&&!roots.includes(peer))roots.push(peer);
    }
   }
  }
  return plan;
 }catch(error){await plan.dispose();throw error;}
}


// A previous-boot staging directory cannot still have a live JS owner or
// native clone helper. Same-boot age and missing open handles cannot prove
// that: a checkout may be waiting to install files held only in memory.
export async function removeOrphanedSharedCheckouts(projectRoot,{signal,bootTimeMs=Date.now()-uptime()*1000}={}){
 const result={removedCheckoutStaging:0,savedCheckoutStagingBytes:0};
 if(!Number.isFinite(bootTimeMs))return result;
 let reserve=path.resolve(projectRoot);
 for(const part of ['', '备用','IDE分支','工作区']){
  reserve=path.join(reserve,part);
  const info=await lstat(reserve).catch(error=>{if(absent(error))return null;throw error;});
  if(!info?.isDirectory()||info.isSymbolicLink())return result;
 }
 const stampOf=info=>Math.max(info.birthtimeMs,info.ctimeMs,info.mtimeMs);
 const preboot=info=>stampOf(info)<bootTimeMs;
 // Staging is per-checkout and never resumed: a directory created before this
 // process started has no JS owner left, even on the same boot. An owner PID
 // in the name makes that exact rather than a guess.
 const processStartMs=Date.now()-process.uptime()*1000;
 // A caller that injects a boot boundary is simulating a different boot; honor
 // exactly that boundary. Otherwise staging that predates this process is
 // orphaned even on the same boot, because staging is never resumed.
 const explicitBoot=Math.abs(bootTimeMs-(Date.now()-uptime()*1000))>60000;
 const orphaned=info=>explicitBoot?preboot(info):stampOf(info)<processStartMs-60000;
 const ownerAlive=pid=>{try{process.kill(pid,0);return true;}catch(error){return error.code==='EPERM';}};
 const stamp=info=>`${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
 async function reclaim(folder,pid){
  const info=await lstat(folder).catch(error=>{if(absent(error))return null;throw error;});
  if(!info?.isDirectory()||info.isSymbolicLink())return;
  if(pid&&ownerAlive(pid))return;
  // A live clone helper updates its staged files continuously. Anything that
  // predates this process by a minute is orphaned; older-format names fall
  // back to the boot boundary.
  if(!pid&&!orphaned(info))return;
  const files=[];
  for(const entry of await readdir(folder,{withFileTypes:true})){
   signal?.throwIfAborted();
   if(!entry.isFile()||!/^(?:index(?:[.]lock)?|[0-9]+)$/.test(entry.name))return;
   const file=path.join(folder,entry.name),row=await lstat(file);
   if(!row.isFile()||row.isSymbolicLink())return;
   if(!pid&&!orphaned(row))return;
   files.push({file,info:row,name:entry.name});
  }
  const index=files.find(row=>row.name==='index');if(!index)return;
  const handle=await open(index.file,'r');
  let magic;try{const buffer=Buffer.alloc(4);await handle.read(buffer,0,4,0);magic=buffer.toString();}finally{await handle.close();}
  if(magic!=='DIRC')return;
  if(stamp(await lstat(folder))!==stamp(info))return;
  for(const row of files)if(stamp(await lstat(row.file))!==stamp(row.info))return;
  // Keep the signature until last so an interrupted sweep remains identifiable.
  files.sort((a,b)=>(a.name==='index')-(b.name==='index'));
  for(const row of files){signal?.throwIfAborted();await rm(row.file);result.savedCheckoutStagingBytes+=row.info.size;}
  await rmdir(folder);result.removedCheckoutStaging++;
 }
 async function scan(folder,depth){
  for(const entry of await readdir(folder,{withFileTypes:true})){
   signal?.throwIfAborted();if(!entry.isDirectory()||entry.isSymbolicLink())continue;
   const file=path.join(folder,entry.name);
   const staged=/^\.task-tree-checkout-(?:([1-9][0-9]*)-)?[A-Za-z0-9]{6}$/.exec(entry.name);
   if(staged)await reclaim(file,staged[1]?Number(staged[1]):0);
   // Run/scope containers only; never recursively scan product checkouts.
   else if(depth===0||depth===1&&/^scope-[a-f0-9]{12}$/.test(path.basename(folder)))await scan(file,depth+1);
  }
 }
 await scan(reserve,0);return result;
}


// Template build directories are unpublished copies of committed input, never
// Worker output. Old code skipped .build-* forever. A pre-boot build cannot
// have a live builder or native clone helper; no same-boot age guess is used.
export async function removeOrphanedTemplateBuilds(projectRoot,{signal,bootTimeMs=Date.now()-uptime()*1000}={}){
 const result={removedTemplateBuilds:0,removedTemplateIndexes:0};
 signal?.throwIfAborted();if(!Number.isFinite(bootTimeMs))return result;
 let reserve=path.resolve(projectRoot);
 for(const part of ['', '备用','IDE分支','工作区']){
  reserve=path.join(reserve,part);
  const info=await lstat(reserve).catch(error=>{if(absent(error))return null;throw error;});
  if(!info?.isDirectory()||info.isSymbolicLink())return result;
 }
 const stamp=info=>`${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}`;
 async function clean(directory){
  const info=await lstat(directory).catch(error=>{if(absent(error))return null;throw error;});
  if(!info?.isDirectory()||info.isSymbolicLink())return;
  for(const entry of await readdir(directory,{withFileTypes:true})){
   signal?.throwIfAborted();
   if(!/^\.build-[A-Za-z0-9]{6}(?:\.index(?:\.lock)?)?$/.test(entry.name)||entry.isSymbolicLink())continue;
   const file=path.join(directory,entry.name),before=await lstat(file).catch(error=>{if(absent(error))return null;throw error;});
   if(!before||(!before.isDirectory()&&!before.isFile())||before.isSymbolicLink())continue;
   if(Math.max(before.birthtimeMs,before.ctimeMs,before.mtimeMs)>=bootTimeMs)continue;
   const latest=await lstat(file).catch(error=>{if(absent(error))return null;throw error;});
   if(!latest||stamp(latest)!==stamp(before))continue;
   await rm(file,{recursive:before.isDirectory(),force:true});
   if(before.isDirectory())result.removedTemplateBuilds++;else result.removedTemplateIndexes++;
  }
 }
 await clean(path.join(reserve,'.task-tree-checkout-templates'));
 for(const entry of await readdir(reserve,{withFileTypes:true})){
  signal?.throwIfAborted();if(entry.isDirectory()&&!entry.isSymbolicLink()&&/^scope-[a-f0-9]{12}$/.test(entry.name))
   await clean(path.join(reserve,entry.name,'.task-tree-checkout-templates'));
 }
 return result;
}
