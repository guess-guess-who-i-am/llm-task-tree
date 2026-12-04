// Reclaim review-input snapshots no durable record names any more. The default
// run is strictly read-only: it only lists what the sweep would remove. Pass
// `--apply` to run the same call the idle maintenance sweep performs.
import {lstat,readFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {pruneUnreferencedReviewInputs} from '../server/review-input-materials.js';

const root=path.resolve(process.argv[2]||'/Users/pku1727/Desktop/ide');
const apply=process.argv.includes('--apply');
const MAX_AGE=24*3600000;
const pattern=/review-inputs[\/\\]([0-9a-f-]{36})/gi;

const bytesOf=async directory=>{let total=0;
  for(const entry of await readdir(directory,{withFileTypes:true}).catch(()=>[])){
    const file=path.join(directory,entry.name);
    if(entry.isDirectory())total+=await bytesOf(file);
    else if(entry.isFile())total+=(await lstat(file)).size;
  }
  return total;
};

const referencedFor=async project=>{
  const referenced=new Set();
  const scan=text=>{for(const match of text.matchAll(pattern))referenced.add(match[1]);};
  const readBounded=async file=>{const info=await lstat(file).catch(()=>null);
    if(!info?.isFile()||info.isSymbolicLink()||info.size>128*1024*1024)return '';
    return readFile(file,'utf8').catch(()=>'');};
  for(const name of ['.task-tree-direct-state.json','.task-tree-review-inputs.json','.task-tree-review-input-state.json','task-tree.md']){
    scan(await readBounded(path.join(project,name)));
  }
  for(const name of await readdir(path.join(project,'.task-tree-runs')).catch(()=>[])){
    if(!name.endsWith('.json')||name==='context-index.json')continue;
    scan(await readBounded(path.join(project,'.task-tree-runs',name)));
  }
  for(const name of await readdir(path.join(project,'.task-tree-scopes')).catch(()=>[])){
    if(name.endsWith('.json'))scan(await readBounded(path.join(project,'.task-tree-scopes',name)));
  }
  return referenced;
};

const projects=(await readdir(root,{withFileTypes:true})).filter(entry=>entry.isDirectory()).map(entry=>path.join(root,entry.name));
let totalRemoved=0,totalBytes=0;
for(const project of projects){
  const store=path.join(project,'.task-tree-runs','review-inputs');
  const names=(await readdir(store,{withFileTypes:true}).catch(()=>[]))
    .filter(entry=>entry.isDirectory()&&/^[a-f0-9-]{36}$/i.test(entry.name)).map(entry=>entry.name);
  if(!names.length)continue;
  const referenced=await referencedFor(project);
  if(apply){
    const result=await pruneUnreferencedReviewInputs(project,{referenced,maxAgeMs:MAX_AGE});
    if(!result.removed)continue;
    totalRemoved+=result.removed;totalBytes+=result.removedBytes;
    console.log(JSON.stringify({project:path.basename(project),removed:result.removed,bytes:result.removedBytes}));
    continue;
  }
  const now=Date.now(),removable=[];
  for(const name of names){
    if(referenced.has(name))continue;
    const info=await lstat(path.join(store,name)).catch(()=>null);
    // The real sweep also keeps recent snapshots: a capture publishes its
    // manifest last, so age is a second gate besides the reference set.
    if(!info?.isDirectory()||info.isSymbolicLink()||now-Math.max(info.mtimeMs,info.ctimeMs)<MAX_AGE)continue;
    removable.push({name,bytes:await bytesOf(path.join(store,name))});
  }
  if(!removable.length)continue;
  const bytes=removable.reduce((sum,row)=>sum+row.bytes,0);
  totalRemoved+=removable.length;totalBytes+=bytes;
  console.log(JSON.stringify({project:path.basename(project),removed:removable.length,bytes,ids:removable.map(row=>row.name)}));
}
console.log(JSON.stringify({apply,totalRemoved,totalBytes,mb:Number((totalBytes/1024/1024).toFixed(1))}));
