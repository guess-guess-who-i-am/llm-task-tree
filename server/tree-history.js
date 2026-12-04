import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readdir,readFile,writeFile,rename,lstat} from 'node:fs/promises';
import path from 'node:path';
import {queueTreeWrite} from './tree-write-queue.js';

const CURRENT='_current.md';
const digest=text=>createHash('sha256').update(text).digest('hex');
async function readOptional(file){try{return await readFile(file,'utf8');}catch(error){if(error.code==='ENOENT')return null;throw error;}}
function stamp(){const d=new Date();const p=n=>String(n).padStart(2,'0');return `${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;}
async function names(directory){return (await readdir(directory,{withFileTypes:true})).filter(e=>e.isFile()&&e.name.endsWith('.md')).map(e=>e.name);}
async function record(directory,markdown,reason){
 if(typeof markdown!=='string')return null;
 const hash=digest(markdown);
 // Content addressing avoids duplicate snapshots, including same-second saves.
 for(const name of await names(directory)){
  if(name===CURRENT)continue;
  if(name.endsWith(`_${hash}.md`))return name;
  if(!/_[a-f0-9]{64}\.md$/.test(name)&&digest(await readFile(path.join(directory,name),'utf8'))===hash)return name;
 }
 const label=String(reason||'保存前版本').replace(/[<>:"/\\|?*\u0000-\u001f]/g,'').replace(/\s+/g,'').slice(0,24)||'保存前版本';
 const name=`${stamp()}_${label}_${hash}.md`;
 await writeFile(path.join(directory,name),markdown,{encoding:'utf8',flag:'wx'});return name;
}
export async function recordTreeHistory(directory,markdown,reason){
 return queueTreeWrite(directory,async()=>{await mkdir(directory,{recursive:true});return record(directory,markdown,reason);});
}
// Called with a saved or observed file state. Preserve the previous observation
// before replacing it; identical polling/saves do not create history or rewrite it.
export async function observeTreeHistory(directory,markdown,reason='外部更新前版本'){
 return queueTreeWrite(directory,async()=>{
  await mkdir(directory,{recursive:true});const current=path.join(directory,CURRENT);
  const previous=await readOptional(current);if(previous===markdown)return;
  if(previous!==null)await record(directory,previous,reason);
  const temporary=path.join(directory,`.current-${randomUUID()}.tmp`);
  await writeFile(temporary,markdown,'utf8');await rename(temporary,current);
 });
}
export async function listTreeHistory(directory){
 return queueTreeWrite(directory,async()=>{
  await mkdir(directory,{recursive:true});const items=[],seen=new Set();
  const entries=await Promise.all((await names(directory)).map(async name=>({name,info:await lstat(path.join(directory,name))})));
  entries.sort((a,b)=>(b.name===CURRENT)-(a.name===CURRENT)||b.info.mtimeMs-a.info.mtimeMs);
  for(const {name,info}of entries){
   const hash=name===CURRENT?digest(await readFile(path.join(directory,name),'utf8')):name.match(/_([a-f0-9]{64})\.md$/)?.[1]||digest(await readFile(path.join(directory,name),'utf8'));if(seen.has(hash))continue;seen.add(hash);
   const match=name.match(/^(\d{8}-\d{6})_(.*?)(?:_[a-f0-9]{64})?\.md$/);
   items.push({name,reason:name===CURRENT?'当前版本':match?.[2]||name.replace(/\.md$/,''),createdAt:match?.[1]||'',mtimeMs:info.mtimeMs,isCurrent:name===CURRENT});
  }
  return items;
 });
}
export async function readTreeHistory(directory,name){
 if(typeof name!=='string'||!name.endsWith('.md')||name.includes('/')||name.includes('\\')||name=== '.'||name==='..')return null;
 const file=path.join(directory,name);const info=await lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
 if(!info?.isFile()||info.isSymbolicLink())return null;return readFile(file,'utf8');
}
