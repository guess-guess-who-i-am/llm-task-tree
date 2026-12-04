import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import os from 'node:os';
import {performance} from 'node:perf_hooks';
import {lstat,mkdir,open,readFile,readdir,realpath,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {shareNativeBatch} from './workspace-reflink-native.js';

const assetExtensions=new Set([
 '.mp4','.m4v','.mov','.mkv','.webm','.avi','.mpeg','.mpg',
 '.safetensors','.gguf','.onnx','.pt','.pth','.ckpt','.tflite','.h5','.hdf5',
 '.png','.jpg','.jpeg','.webp','.gif','.tif','.tiff','.bmp','.avif','.heic','.svg','.ico',
 '.mp3','.wav','.m4a','.aac','.flac','.ogg','.opus',
 '.pdf','.docx','.pptx','.xlsx','.epub','.parquet','.arrow','.npy','.npz','.csv','.tsv',
 '.zip','.tar','.gz','.bz2','.xz','.zst','.7z','.whl','.ttf','.otf','.woff','.woff2','.wasm'
]);
const skipped=new Set(['.git','node_modules','.venv','venv','__pycache__','.ssh','备用']);
const absent=e=>e.code==='ENOENT'||e.code==='ENOTDIR';
const stamp=s=>`${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.uid}:${s.gid}:${s.mtimeNs}:${s.ctimeNs}`;

export function sharedAssetRoots(projects,{home=os.homedir(),environment=process.env,platform=process.platform}={}){
 const cache=environment.XDG_CACHE_HOME||path.join(home,'.cache');
 return [...new Set([...projects,
  environment.HF_HUB_CACHE||environment.HUGGINGFACE_HUB_CACHE||path.join(environment.HF_HOME||path.join(cache,'huggingface'),'hub'),
  environment.UV_CACHE_DIR||path.join(cache,'uv'),
  path.join(environment.npm_config_cache||environment.NPM_CONFIG_CACHE||path.join(home,'.npm'),'_cacache','content-v2'),
  environment.PIP_CACHE_DIR||path.join(platform==='darwin'?path.join(home,'Library','Caches'):cache,'pip'),
  environment.TORCH_HOME||path.join(cache,'torch')].map(root=>path.resolve(root)))];
}

function asset(file,root,size){
 const relative=path.relative(root,file).split(path.sep);
 if(relative.some(part=>skipped.has(part)))return false;
 const lower=relative.map(x=>x.toLowerCase());
 const inModelCache=lower.some(x=>/^models--/.test(x))&&lower.includes('blobs');
 const normalized=file.split(path.sep).join('/');
 const inPackageContent=/\/(?:_cacache\/content-v2|archive-v\d+)\//.test(normalized)
  ||/\/http(?:-v\d+)?\/.*\.body$/.test(normalized);
 const extension=path.extname(file).toLowerCase();
 // Below a filesystem block, cloning usually cannot recover a block at all.
 return size>=4096&&(inModelCache||inPackageContent||assetExtensions.has(extension));
}
const fingerprintChunkBytes=1024**2;

// Only exact static-asset duplicates are reflinked. Mutable databases, logs
// and session state are deliberately outside the asset types. Both paths remain
// valid and independently writable; clonefile shares blocks until either path
// changes. Candidate size bounds hashing, while native code rechecks hashes and
// inode stamps immediately before atomic replacement.
export async function deduplicateSharedAssets(roots,{signal,maxHashBytes=64*1024**2,maxScanEntries=2048,maxNativeBytes=64*1024**2,maxMilliseconds=1000,progress={hashes:{}}}={}){
 const started=performance.now(),expired=()=>performance.now()-started>=maxMilliseconds;
 const result={roots:0,checkedFiles:0,scannedEntries:0,scannedDirectories:0,discoveryMs:0,hashMs:0,nativeMs:0,nativePairs:0,nativeCandidateBytes:0,hashedFiles:0,hashedBytes:0,deferredBytes:0,deferredPairs:0,deferredDiscovery:false,deduplicatedFiles:0,sharedFileBytes:0,errors:[]};
 if(!['darwin','linux'].includes(process.platform))return {...result,reason:'reflink-unsupported'};
 const scope=JSON.stringify([...new Set(roots.map(x=>path.resolve(x)))].sort());
 if(progress.inventory?.scope!==scope){
  const realRoots=[];
  for(const raw of JSON.parse(scope)){
   signal?.throwIfAborted();
   const root=await realpath(raw).catch(e=>{if(absent(e))return null;throw e;});
   if(!root)continue;
   const info=await lstat(root);if(!info.isDirectory()||info.isSymbolicLink())continue;
   if(realRoots.some(other=>root===other||root.startsWith(other+path.sep)))continue;
   for(let i=realRoots.length-1;i>=0;i--)if(realRoots[i].startsWith(root+path.sep))realRoots.splice(i,1);
   realRoots.push(root);
  }
  progress.inventory={scope,roots:realRoots.length,queue:realRoots.map(file=>({root:file,file,directory:true})),files:[],complete:false};
  progress.hashes||={};progress.shared||={};delete progress.cursor;
 }
 const inventory=progress.inventory;result.roots=inventory.roots;
 // Persist the remaining queue, not a recursive walk restarted at each minute.
 // One directory listing is atomic; candidate stats and subsequent directories
 // are sliced. No watcher per file and no second tree enumeration on resume.
 let consumed=0;
 try{
  while(consumed<inventory.queue.length&&result.scannedEntries<maxScanEntries&&!expired()){
   signal?.throwIfAborted();const task=inventory.queue[consumed];
   const info=await lstat(task.file,{bigint:true}).catch(e=>{if(absent(e))return null;throw e;});
   if(info&&!info.isSymbolicLink()){
    if(task.directory&&info.isDirectory()){
     const entries=await readdir(task.file,{withFileTypes:true}).catch(e=>{if(absent(e))return [];throw e;});
     result.scannedDirectories++;
     for(const entry of entries){
      if(entry.isSymbolicLink()||skipped.has(entry.name))continue;
      const file=path.join(task.file,entry.name);
      if(entry.isDirectory())inventory.queue.push({root:task.root,file,directory:true});
      else if(entry.isFile()&&asset(file,task.root,Infinity))inventory.queue.push({root:task.root,file});
     }
    }else if(!task.directory&&info.isFile()&&asset(task.file,task.root,Number(info.size))){
     inventory.files.push({file:task.file,size:Number(info.size),stamp:stamp(info)});
    }
   }
   consumed++;result.scannedEntries++;
  }
 }finally{inventory.queue.splice(0,consumed);}
 inventory.complete=inventory.queue.length===0;
 result.checkedFiles=inventory.files.length;result.discoveryMs=performance.now()-started;
 if(!inventory.complete){result.deferredDiscovery=true;return result;}
 const sizes=new Map();
 for(const row of inventory.files){
  delete row.hash;if(row.removed)continue;
  const group=sizes.get(row.size)||[];group.push(row);sizes.set(row.size,group);
 }
 const hashes=new Map(),records={},candidates=[...sizes.values()].filter(group=>group.length>1).flat();
 const pending=[];
 for(const row of candidates){
  const cached=progress.hashes?.[row.file];
  if(cached?.stamp===row.stamp&&/^[a-f0-9]{64}$/.test(cached.hash)){row.hash=cached.hash;records[row.file]=cached;}
  else {
   if(cached?.stamp===row.stamp&&Number.isSafeInteger(cached.offset)&&cached.offset>0&&cached.offset<row.size
     &&cached.offset%fingerprintChunkBytes===0&&/^[a-f0-9]{64}$/.test(cached.chain))records[row.file]=cached;
   pending.push(row);
  }
 }
 progress.hashes=records; // Drop removed paths and outdated fingerprints.
 pending.sort((a,b)=>a.file.localeCompare(b.file));
 const pivot=typeof progress.cursor==='string'?pending.findIndex(row=>row.file.localeCompare(progress.cursor)>0):0;
 const ordered=pivot>0?[...pending.slice(pivot),...pending.slice(0,pivot)]:pending;
 const hashStarted=performance.now();
 let remaining=Math.max(0,maxHashBytes);
 for(const row of ordered){
   // Fixed chunks permit restartable fingerprints without serializing a
   // crypto implementation's private state. The native consumer still
   // compares complete original bytes before sharing any disk extent.
   let current=records[row.file]||{stamp:row.stamp,offset:0,chain:''};
   const nextBytes=Math.min(fingerprintChunkBytes,row.size-current.offset);
   if(expired()||remaining<=0||nextBytes>remaining&&result.hashedBytes>0)continue;
   progress.cursor=row.file;
   signal?.throwIfAborted();
   const before=await lstat(row.file,{bigint:true}).catch(e=>{if(absent(e))return null;throw e;});
   if(!before||!before.isFile()||before.isSymbolicLink()){row.removed=true;delete records[row.file];continue;}
   if(stamp(before)!==row.stamp){
    row.size=Number(before.size);row.stamp=stamp(before);delete records[row.file];
    current={stamp:row.stamp,offset:0,chain:''};
   }
   const handle=await open(row.file,'r').catch(e=>{if(absent(e))return null;throw e;});if(!handle)continue;
   let touched=false;
   try{
    while(current.offset<row.size){
     signal?.throwIfAborted();const count=Math.min(fingerprintChunkBytes,row.size-current.offset);
     if(expired()||remaining<=0||count>remaining&&result.hashedBytes>0)break;
     const buffer=Buffer.allocUnsafe(count);let used=0;
     while(used<count){signal?.throwIfAborted();const read=await handle.read(buffer,used,count-used,current.offset+used);if(!read.bytesRead)break;used+=read.bytesRead;}
     if(used!==count){delete records[row.file];break;}
     const after=await lstat(row.file,{bigint:true}).catch(e=>{if(absent(e))return null;throw e;});
     if(!after||stamp(after)!==row.stamp){delete records[row.file];break;}
     const chunk=createHash('sha256').update(buffer).digest('hex');
     current.chain=createHash('sha256').update(current.chain).update(chunk).digest('hex');current.offset+=count;
     records[row.file]=current;result.hashedBytes+=count;remaining-=count;touched=true;
     if(current.offset===row.size){row.hash=current.chain;records[row.file]={stamp:row.stamp,hash:row.hash};}
    }
   }finally{await handle.close();}
   if(touched)result.hashedFiles++;
 }
 result.hashMs=performance.now()-hashStarted;
 result.deferredBytes=candidates.filter(row=>!row.hash&&!row.removed).reduce((bytes,row)=>bytes+row.size-(records[row.file]?.offset||0),0);
 for(const row of candidates){
   if(!row.hash||row.removed)continue;
   const bucket=hashes.get(row.size)||new Map(),same=bucket.get(row.hash)||[];same.push(row);bucket.set(row.hash,same);hashes.set(row.size,bucket);
 }
 const filesByPath=new Map(inventory.files.map(row=>[row.file,row]));
 const pairs=[];progress.shared||={};
 for(const file of Object.keys(progress.shared))if(!filesByPath.has(file))delete progress.shared[file];
 for(const bucket of hashes.values())for(const same of bucket.values()){
  if(same.length<2)continue;
  const source=same[0];
  for(const target of same.slice(1)){
   const signature=target.stamp+':'+source.stamp;
   if(progress.shared[target.file]===signature)continue;
   pairs.push({target:target.file,source:source.file,before:target.stamp,original:source.stamp,size:target.size});
  }
 }
 // Bound each native batch by candidate bytes too: the native helper may read
 // both full originals. One oversized pair can progress; foreground abort
 // still kills the helper. A wall-time bound cannot preempt a single syscall.
 const nativeStarted=performance.now();let offset=0;
 while(offset<pairs.length&&!expired()&&maxNativeBytes>0){
  signal?.throwIfAborted();const batch=[];let bytes=0;
  while(offset<pairs.length&&batch.length<128){
   const pair=pairs[offset],cost=2*pair.size;
   if(result.nativeCandidateBytes+bytes+cost>maxNativeBytes&&(result.nativePairs||batch.length))break;
   batch.push(pair);bytes+=cost;offset++;
  }
  if(!batch.length)break;
  const shared=await shareNativeBatch(batch,{signal});
  result.nativePairs+=batch.length;result.nativeCandidateBytes+=bytes;
  result.deduplicatedFiles+=shared.deduplicatedFiles||0;result.sharedFileBytes+=shared.sharedFileBytes||0;
  const targets=new Map(batch.map(pair=>[pair.target,pair]));
  for(const cached of shared.cache||[]){
   const pair=targets.get(cached.target);if(!pair)continue;
   const info=await lstat(pair.target,{bigint:true}).catch(e=>{if(absent(e))return null;throw e;});
   if(!info)continue;
   const current=stamp(info);
   if(cached.stamp!==current+':'+pair.original)continue;
   progress.shared[pair.target]=cached.stamp;
   const row=filesByPath.get(pair.target);
   if(row){row.stamp=current;if(records[pair.target]?.hash)records[pair.target].stamp=current;}
  }
  if(shared.reason){result.reason=shared.reason;offset=pairs.length;break;}
 }
 result.deferredPairs=pairs.length-offset;result.nativeMs=performance.now()-nativeStarted;

 return result;
}


// flock belongs to the OS: a crashed service releases it immediately. The
// empty lock file is reused, never unlinked (unlink would split lock identity).
const lockScript=String.raw`
import fcntl,os,sys
fd=os.open(sys.argv[1],os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
try:
 fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
except BlockingIOError:
 print('busy',flush=True)
else:
 print('locked',flush=True)
 sys.stdin.buffer.read()
`;
async function assetScanLease(file,signal){
 const child=spawn('/usr/bin/python3',['-c',lockScript,file],{signal,stdio:['pipe','pipe','pipe']});
 child.stdin.on('error',()=>{});
 let stderr='';child.stderr.on('data',chunk=>{stderr+=chunk;});
 const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error(`共享素材维护锁失败 (${code}): ${stderr}`)));});
 exited.catch(()=>{});
 const status=await new Promise((resolve,reject)=>{
  let output='';child.stdout.on('data',chunk=>{output+=chunk;if(output.includes('\n'))resolve(output.trim());});
  exited.then(()=>resolve('busy'),reject);
 });
 if(status!=='locked'){await exited;return null;}
 return async()=>{child.stdin.end();await exited;};
}

export async function maintainSharedAssets(roots,{signal,directory=path.join(os.homedir(),'LLMTaskTree','asset-maintenance'),now=Date.now(),scan=deduplicateSharedAssets,maxHashBytes=64*1024**2,maxScanEntries=2048,maxNativeBytes=64*1024**2,maxMilliseconds=1000}={}){
 signal?.throwIfAborted();
 if(!['darwin','linux'].includes(process.platform))return {skipped:'reflink-unsupported'};
 await mkdir(directory,{recursive:true,mode:0o700});
 const release=await assetScanLease(path.join(directory,'scan.lock'),signal);
 if(!release)return {skipped:'locked'};
 const stateFile=path.join(directory,'scan.json'),pending=stateFile+'.tmp';
 try{
  const state=await readFile(stateFile,'utf8').then(JSON.parse).catch(error=>{if(absent(error))return {};throw error;});
  // Shared across service restarts and every registered project. Failed or
  // cancelled scans never advance the successful daily timestamp.
  const scope=createHash('sha256').update(JSON.stringify([...new Set(roots.map(root=>path.resolve(root)))].sort())).digest('hex');
  if(state.policy===5&&state.scope===scope&&state.complete&&Number.isFinite(state.at)&&now-state.at>=0&&now-state.at<24*60*60*1000)return {skipped:'recent'};
  const progress=state.policy===5&&state.scope===scope&&state.progress||{hashes:{}};
  if(state.complete){delete progress.inventory;delete progress.cursor;}
  const save=async value=>{await writeFile(pending,JSON.stringify({...value,policy:5,scope,progress})+'\n',{mode:0o600});await rename(pending,stateFile);};
  let result;
  try{result=await scan(roots,{signal,maxHashBytes,maxScanEntries,maxNativeBytes,maxMilliseconds,progress});signal?.throwIfAborted();}
  catch(error){await save({complete:false});throw error;}
  await save({...result,at:now,complete:!result.deferredBytes&&!result.deferredDiscovery&&!result.deferredPairs});
  return result;
 }finally{try{await rm(pending,{force:true});}finally{await release();}}
}
