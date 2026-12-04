import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import path from 'node:path';
const hash=text=>createHash('sha256').update(text).digest('hex');
const relative=id=>`trees/.contexts/${id}.txt`;
const invalid=()=>Object.assign(new Error('共享上下文引用无效或内容不一致'),{code:'CONTEXT_STORAGE_INVALID'});
async function safeDirectory(root){
 for(const relative of ['trees','trees/.contexts']){
  const dir=path.join(root,relative);await mkdir(dir,{recursive:true});
  const s=await lstat(dir);if(!s.isDirectory()||s.isSymbolicLink())throw invalid();
 }
}
// Line boundaries let the common source/history blocks share storage even when
// individual jobs add different instructions. Concatenation is lossless.
function chunks(text){
 const result=[];let pending='';
 for(const line of text.match(/[^\n]*\n|[^\n]+$/g)||[]){
  if(pending.length+line.length>4096&&pending){result.push(pending);pending='';}
  pending+=line;
 }
 if(pending)result.push(pending);return result;
}
export function contextStorageSnapshot(value){
 const blobs=new Map();
 function visit(v){
  if(Array.isArray(v))return v.map(visit);
  if(!v||typeof v!=='object')return v;
  const result=Object.fromEntries(Object.entries(v).map(([k,x])=>[k,visit(x)]));
  if(typeof v.branchContext==='string'&&v.branchContext){
   result.branchContextFiles=chunks(v.branchContext).map(text=>{const id=hash(text);blobs.set(id,text);return relative(id);});
   delete result.branchContext;
  }
  if(Array.isArray(v.historySourceMessages)&&v.historySourceMessages.length){
   result.historySourceMessageFiles=chunks(JSON.stringify(v.historySourceMessages)).map(text=>{const id=hash(text);blobs.set(id,text);return relative(id);});
   delete result.historySourceMessages;
  }
  return result;
 }
 return {value:visit(value),blobs};
}
export async function writeContextBlobs(root,blobs){
 if(!blobs.size)return;
 await safeDirectory(root);
 for(const [id,content] of blobs){
  const target=path.join(root,relative(id));
  try{
   const s=await lstat(target);if(!s.isFile()||s.isSymbolicLink()||hash(await readFile(target))!==id)throw invalid();
   continue;
  }catch(e){if(e.code!=='ENOENT')throw e;}
  const pending=target+'.'+randomUUID()+'.tmp';
  await writeFile(pending,content,{flag:'wx',mode:0o444});await rename(pending,target);
 }
}
export async function hydrateBranchContexts(root,value){
 const cache=new Map();
 async function read(relative){
  if(!/^trees\/\.contexts\/[a-f0-9]{64}\.txt$/.test(relative))throw invalid();
  if(!cache.has(relative))cache.set(relative,(async()=>{
   for(const file of ['trees','trees/.contexts',relative])if((await lstat(path.join(root,file))).isSymbolicLink())throw invalid();
   const text=await readFile(path.join(root,relative),'utf8');
   if(hash(text)!==path.basename(relative,'.txt'))throw invalid();return text;
  })());
  return cache.get(relative);
 }
 async function visit(v){
  if(Array.isArray(v))return Promise.all(v.map(visit));
  if(!v||typeof v!=='object')return v;
  const result=Object.fromEntries(await Promise.all(Object.entries(v).map(async([k,x])=>[k,await visit(x)])));
  if(Array.isArray(v.branchContextFiles))result.branchContext=(await Promise.all(v.branchContextFiles.map(read))).join('');
  if(Array.isArray(v.historySourceMessageFiles)){
   try{result.historySourceMessages=JSON.parse((await Promise.all(v.historySourceMessageFiles.map(read))).join(''));}
   catch(error){if(error.code==='CONTEXT_STORAGE_INVALID'||error.code==='ENOENT')throw error;throw invalid();}
   if(!Array.isArray(result.historySourceMessages))throw invalid();
  }
  return result;
 }
 return visit(value);
}
export async function readStoredRun(file,{hydrate=true}={}){
 const value=JSON.parse(await readFile(file,'utf8'));
 // Directory/history consumers need stored goals and receipts, not execution
 // input bodies. Resolve and verify those only when actually loading the run.
 return hydrate?hydrateBranchContexts(path.dirname(path.dirname(file)),value):value;
}
