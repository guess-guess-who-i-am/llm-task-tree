import {cp,lstat,readdir,mkdir,chmod} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {runReadWaves} from './read-wave.js';
import {cloneFilesMac} from './shared-file-copy.js';

// Node's recursive cp visits entries serially. Keep the same independent file
// copies, filters and symlink semantics, but bound IO to eight outstanding files.
// Small batches also bound runReadWaves' per-item accounting memory.
export async function copyReviewWorkspace(source,target,{filter=async()=>true,signal}={}){
 const directories=[],pending=[{source,target}],leaves=[];
 const options={initialWidth:8,maxWidth:8,signal};
 const copyLeaves=async()=>{
  const batch=leaves.splice(0,512);
  const selected=(await runReadWaves(batch,async entry=>{
   signal?.throwIfAborted();
   if(!await filter(entry.source))return null;
   if(process.platform==='darwin'&&entry.regular)entry.size=(await lstat(entry.source)).size;
   return entry;
  },options)).filter(Boolean);
  const candidates=selected.filter(entry=>entry.size>=65536);
  // Alternating local trials put the crossover above 32 MiB: 64/128 MiB
  // batches saved 49/119 ms, while small batches lost to helper launch time.
  const cloned=new Set(process.platform==='darwin'&&candidates.reduce((sum,entry)=>sum+entry.size,0)>=64*1024*1024
   ?(await cloneFilesMac(candidates,{signal})).map(index=>candidates[index]):[]);
  await runReadWaves(selected.filter(entry=>!cloned.has(entry)),async entry=>{
   signal?.throwIfAborted();
   await cp(entry.source,entry.target,{mode:constants.COPYFILE_FICLONE,verbatimSymlinks:true});
  },options);
 };
 while(pending.length){
  const batch=pending.splice(0,64);
  const children=await runReadWaves(batch,async entry=>{
   signal?.throwIfAborted();if(!await filter(entry.source))return [];
   const info=await lstat(entry.source);
   if(!info.isDirectory())return [{...entry,leaf:true,regular:info.isFile()}];
   await mkdir(entry.target,{recursive:true});directories.push({target:entry.target,mode:info.mode});
   return (await readdir(entry.source,{withFileTypes:true})).map(child=>({source:path.join(entry.source,child.name),target:path.join(entry.target,child.name),leaf:!child.isDirectory(),regular:child.isFile()}));
  },options);
  for(const entry of children.flat())(entry.leaf?leaves:pending).push(entry);
  while(leaves.length>=512)await copyLeaves();
 }
 while(leaves.length)await copyLeaves();
 // Keep parents writable during construction, then restore original modes.
 for(let offset=directories.length;offset>0;offset-=64)await runReadWaves(directories.slice(Math.max(0,offset-64),offset),entry=>chmod(entry.target,entry.mode),options);
}
