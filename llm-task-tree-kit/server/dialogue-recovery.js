import {mkdir,writeFile,rename,readdir,readFile,unlink,stat} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';

const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>value?.[key]!==undefined).map(key=>[key,value[key]]));
const writes=new Map();
let lastReceiptTimestamp=0;
// This index locates unmerged work. The current dialogue already owns chat text.
export function dialogueRecoveryReceipt(state) {
  return {schema:'task-tree-dialogue-recovery/v1',
    runs:(state.runs||[]).map(run=>({...pick(run,['id','treeId','nodeId','status','workspacePath','retainedWorkspaces']),
      ...(run.checkpoint?.workerPath?{checkpoint:{workerPath:run.checkpoint.workerPath}}:{})})),
    conversations:(state.conversations||[]).map(c=>pick(c,['id','treeId','nodeId']))};
}

export async function compactDialogueRecoveryDirectory(folder) {
  let entries;
  try{entries=await readdir(folder,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return {files:0,savedBytes:0};throw error;}
  let files=0,savedBytes=0;
  const seenRuns=new Set(),seenDeletes=new Set();
  const candidates=await Promise.all(entries.filter(entry=>entry.isFile()&&/^\d+-[a-f0-9-]+-(?:before-next-turn|edited|deleted|node-index)\.json$/i.test(entry.name)).map(async entry=>({...entry,stamp:BigInt(entry.name.split('-')[0]),mtime:(await stat(path.join(folder,entry.name),{bigint:true})).mtimeNs})));
  candidates.sort((a,b)=>a.stamp!==b.stamp?(a.stamp>b.stamp?-1:1):a.mtime!==b.mtime?(a.mtime>b.mtime?-1:1):b.name.localeCompare(a.name));
  for(const entry of candidates) {
    const file=path.join(folder,entry.name),raw=await readFile(file,'utf8');
    let value;try{value=JSON.parse(raw);}catch{continue;}
    const receipt=dialogueRecoveryReceipt(value);
    receipt.runs=receipt.runs.filter(run=>{
      if(!run.id||seenRuns.has(run.id))return false;
      seenRuns.add(run.id);return true;
    });
    receipt.conversations=entry.name.endsWith('-deleted.json')?receipt.conversations.filter(c=>{
      const key=JSON.stringify([c.treeId,c.nodeId]);if(seenDeletes.has(key))return false;seenDeletes.add(key);return true;
    }):[];
    if(!receipt.runs.length&&!receipt.conversations.length){await unlink(file);savedBytes+=Buffer.byteLength(raw);files++;continue;}
    const content=JSON.stringify(receipt);
    if(content!==raw){
      const temporary=`${file}.${randomUUID()}.tmp`;
      await writeFile(temporary,content,{mode:0o600});await rename(temporary,file);
      savedBytes+=Buffer.byteLength(raw)-Buffer.byteLength(content);files++;
    }
  }
  return {files,savedBytes};
}

export async function saveDialogueRecoveryReceipt(projectRoot,state,reason) {
  const folder=path.join(projectRoot,'.task-tree-dialogue-backups');
  const content=JSON.stringify(dialogueRecoveryReceipt(state));
  const pending=(writes.get(folder)||Promise.resolve()).catch(()=>{}).then(async()=>{
    await mkdir(folder,{recursive:true,mode:0o700});
    lastReceiptTimestamp=Math.max(Date.now(),lastReceiptTimestamp+1);
    const file=path.join(folder,`${lastReceiptTimestamp}-${randomUUID()}-${reason}.json`);
    await writeFile(file,content,{mode:0o600,flag:'wx'});
    await compactDialogueRecoveryDirectory(folder);
  });
  writes.set(folder,pending);
  try {await pending;}finally{if(writes.get(folder)===pending)writes.delete(folder);}
}
