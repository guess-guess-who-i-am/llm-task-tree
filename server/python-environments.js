import {lstat,readFile} from 'node:fs/promises';
import path from 'node:path';
import {setImmediate as yieldToEventLoop} from 'node:timers/promises';

const missing=error=>{if(['ENOENT','ENOTDIR'].includes(error.code))return null;throw error;};
const home=text=>/^home\s*=\s*\S/m.test(text);
const within=(file,root)=>file===root||file.startsWith(root+'/');

// Python's venv contract is structural, not a directory naming convention.
// Merely naming project source `.venv-study` must never discard that source.
// Change inspection probes every ancestor directory of a large inventory on
// each checkpoint. Whether a directory is an environment is a stable property
// of the filesystem inside one serving process, so remember the answer instead
// of repeating tens of thousands of lstat calls per turn.
const environmentProbeCache=new Map();
export async function isPythonEnvironmentDirectory(directory){
 const cached=environmentProbeCache.get(directory);
 if(cached!==undefined)return cached;
 const verdict=await probePythonEnvironmentDirectory(directory);
 if(environmentProbeCache.size>200000)environmentProbeCache.clear();
 environmentProbeCache.set(directory,verdict);
 return verdict;
}

async function probePythonEnvironmentDirectory(directory){
 const cfg=path.join(directory,'pyvenv.cfg');
 const marker=await lstat(cfg).catch(missing);
 if(!marker?.isFile()||marker.isSymbolicLink())return false;
 const dirs=await Promise.all(['bin','Scripts','lib','Lib'].map(name=>lstat(path.join(directory,name)).catch(missing)));
 const interpreters=await Promise.all(['bin/python','bin/python3','Scripts/python.exe'].map(name=>lstat(path.join(directory,name)).catch(missing)));
 return (dirs[0]?.isDirectory()||dirs[1]?.isDirectory())
  &&(dirs[2]?.isDirectory()||dirs[3]?.isDirectory())
  &&interpreters.some(info=>info&&(info.isFile()||info.isSymbolicLink()))&&home(await readFile(cfg,'utf8'));
}

export async function pythonEnvironmentRoots(cwd,files,{signal}={}){
 signal?.throwIfAborted();
 const directories=new Map(),levels=[];let count=0;
 for(const file of files){
  signal?.throwIfAborted();
  // Inventories can contain hundreds of thousands of package/source paths.
  // Build each ancestor once; sorting with split() in every comparison was
  // blocking every model/tool callback in this host process.
  const added=[];let depth=-1;
  for(let end=file.lastIndexOf('/');end>=0;end=file.lastIndexOf('/',end-1)){
   const directory=file.slice(0,end),knownDepth=directories.get(directory);
   if(knownDepth!==undefined){depth=knownDepth;break;}
   added.push(directory);
   if(end===0)break;
  }
  for(const directory of added.reverse()){
   directories.set(directory,++depth);(levels[depth]||=[]).push(directory);
  }
  if(++count%1024===0){await yieldToEventLoop();signal?.throwIfAborted();}
 }
 const roots=[];
 // Bound metadata I/O; recognize a root before traversing its package subtree.
 // Complete a whole parent level before probing any child level.
 for(const level of levels){
 const pending=(roots.length?outsidePythonEnvironments(level,roots):level).sort();
 for(let offset=0;offset<pending.length;offset+=8){
  signal?.throwIfAborted();
  const batch=pending.slice(offset,offset+8);
  const results=await Promise.allSettled(batch.map(async dir=>await isPythonEnvironmentDirectory(path.join(cwd,dir))?dir:null));
  const failed=results.find(result=>result.status==='rejected');if(failed)throw failed.reason;
  signal?.throwIfAborted();
  const found=results.map(result=>result.value);
  roots.push(...found.filter(Boolean));
 }
 }
 return roots;
}

// Old/manual commits may carry an environment absent from the target checkout.
// Inspect the committed tree rather than inferring its contents from target FS.
export async function pythonEnvironmentRootsInTree(files,readConfig){
 const roots=[];
 for(const cfg of files.filter(file=>file.endsWith('/pyvenv.cfg'))){
  const root=cfg.slice(0,-'/pyvenv.cfg'.length);
  const has=dir=>files.some(file=>file.startsWith(root+'/'+dir+'/'));
  const interpreter=['bin/python','bin/python3','Scripts/python.exe'].some(file=>files.includes(root+'/'+file));
  if(interpreter&&(has('bin')||has('Scripts'))&&(has('lib')||has('Lib'))&&home(await readConfig(cfg)))roots.push(root);
 }
 return roots;
}

export const outsidePythonEnvironments=(files,roots)=>files.filter(file=>!roots.some(root=>within(file,root)));
