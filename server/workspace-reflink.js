import {lstat,readdir} from 'node:fs/promises';
import path from 'node:path';
import {shareNativeBatch} from './workspace-reflink-native.js';

const ignored=name=>/^(?:\.git|\.ssh|备用|node_modules|\.venv|venv|__pycache__|\.task-tree-.*|\.env(?:\..*)?|auth\.json|credentials(?:\..*)?|id_rsa|id_ed25519)$/.test(name)||/\.(?:pem|key|p12|pfx)$/i.test(name);
const stamp=s=>`${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.uid}:${s.gid}:${s.mtimeNs}:${s.ctimeNs}`;
async function info(file){return lstat(file,{bigint:true}).catch(error=>{if(error.code==='ENOENT'||error.code==='ENOTDIR')return null;throw error;});}
// Call only while holding the workspace's execution lease and Git lock. Keep
// the checkout intact: filesystem sharing keeps future writes independent.
// Unsupported filesystems are never copied.
export async function shareWorkspaceFiles({sourceRoot,workspacePath,signal,cache=new Map(),limit=256}){
 const result={removed:false,deduplicatedFiles:0,sharedFileBytes:0,checkedFiles:0};
 if(!['darwin','linux'].includes(process.platform))return {...result,reason:'reflink-unsupported'};
 const candidates=[];
 async function visit(relative){
  signal?.throwIfAborted();
  const target=path.join(workspacePath,relative),source=path.join(sourceRoot,relative);
  const before=await info(target);
  if(!before||before.isSymbolicLink()||(!before.isDirectory()&&(!before.isFile()||before.nlink!==1n||before.size<4096n||before.uid!==BigInt(process.getuid()))))return;
  const original=await info(source);
  if(!original||original.isSymbolicLink())return;
  if(before.isDirectory()&&original.isDirectory()){
   // A nested repository is not a reason to duplicate its asset bytes.
   // Never enter .git; each ordinary file still needs exact content and
   // metadata checks, and future writes keep independent COW storage.
   const entries=(await readdir(target,{withFileTypes:true})).filter(entry=>!ignored(entry.name)&&!entry.isSymbolicLink());
   const files=entries.filter(entry=>entry.isFile());
   for(let offset=0;offset<files.length;offset+=8)await Promise.all(files.slice(offset,offset+8).map(entry=>visit(path.join(relative,entry.name))));
   for(const entry of entries.filter(entry=>entry.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name)))await visit(path.join(relative,entry.name));
   return;
  }
  if(!before.isFile()||!original.isFile()||before.nlink!==1n||before.size<4096n||before.size!==original.size||before.uid!==BigInt(process.getuid())||before.dev!==original.dev||before.ino===original.ino)return;
  const key=stamp(before)+':'+stamp(original);
  if(cache.get(target)===key)return;
  candidates.push({target,source,before,original,key});
 }
  await visit('');
  candidates.sort((a,b)=>Number(b.before.size-a.before.size)||a.target.localeCompare(b.target));
  const selected=candidates.slice(0,limit);
  for(let offset=0;offset<selected.length;offset+=128){
   signal?.throwIfAborted();
   const batch=selected.slice(offset,offset+128).map(({target,source,before,original})=>({target,source,before:stamp(before),original:stamp(original)}));
   const shared=await shareNativeBatch(batch,{signal});
   for(const name of ['checkedFiles','deduplicatedFiles','sharedFileBytes'])result[name]+=shared[name];
   for(const row of shared.cache)cache.set(row.target,row.stamp);
   if(shared.reason){result.reason=shared.reason;break;}
  }
 return result;
}
