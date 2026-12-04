// Read-only inventory: which review-input snapshots no durable record names.
// Snapshot ids can only be referenced from project state (direct state, run
// records, scope files, the review-input registry, the tree) and from Git
// checkpoint refs, so only those bounded stores are searched — never the
// working tree, which can hold hundreds of GB of user media.
import {execFile} from 'node:child_process';
import {lstat,readFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
const run=promisify(execFile);
const projectRoot=path.resolve(process.argv[2]||'.');
const store=path.join(projectRoot,'.task-tree-runs','review-inputs');
const pattern=/review-inputs[\/\\]([0-9a-f-]{36})/gi;
const ids=await readdir(store,{withFileTypes:true}).then(entries=>entries.filter(e=>e.isDirectory()&&/^[a-f0-9-]{36}$/i.test(e.name)).map(e=>e.name)).catch(()=>[]);
const referenced=new Set();
const scan=text=>{for(const match of text.matchAll(pattern))referenced.add(match[1]);};
const readBounded=async file=>{const info=await lstat(file).catch(()=>null);
 if(!info?.isFile()||info.isSymbolicLink()||info.size>128*1024*1024)return '';
 return readFile(file,'utf8').catch(()=>'');};
for(const name of ['.task-tree-direct-state.json','.task-tree-review-inputs.json','.task-tree-review-input-state.json','task-tree.md','task-trees.json']){
 scan(await readBounded(path.join(projectRoot,name)));
}
for(const name of await readdir(path.join(projectRoot,'.task-tree-runs')).catch(()=>[])){
 if(!name.endsWith('.json')||name==='context-index.json')continue;
 scan(await readBounded(path.join(projectRoot,'.task-tree-runs',name)));
}
for(const name of await readdir(path.join(projectRoot,'.task-tree-scopes')).catch(()=>[])){
 if(!name.endsWith('.json'))continue;
 scan(await readBounded(path.join(projectRoot,'.task-tree-scopes',name)));
}
const bytes=async directory=>{let total=0;for(const entry of await readdir(directory,{withFileTypes:true})){const file=path.join(directory,entry.name);
 if(entry.isDirectory())total+=await bytes(file);else if(entry.isFile())total+=(await lstat(file)).size;}return total;};
const orphans=[];
for(const id of ids){if(!referenced.has(id))orphans.push({id,bytes:await bytes(path.join(store,id))});}
let refs=[];
try{refs=(await run('git',['for-each-ref','--format=%(refname)','refs/task-tree'],{cwd:projectRoot,maxBuffer:16*1024*1024})).stdout.split('\n').filter(Boolean);}catch{}
// Newest first: a checkpoint ref is the only non-file store that can name one.
const inRefs=new Set();
for(let index=0;index<refs.length&&inRefs.size<orphans.length;index++){
 const {stdout}=await run('git',['grep','-h','-o','-E','review-inputs/([0-9a-f-]{36})',refs[index],'--','task-tree.md','task-tree.core.md'],{cwd:projectRoot,maxBuffer:8*1024*1024}).catch(()=>({stdout:''}));
 for(const match of stdout.matchAll(/review-inputs\/([0-9a-f-]{36})/g))inRefs.add(match[1]);
}
const rows=orphans.map(row=>({...row,inCheckpointRef:inRefs.has(row.id)}));
console.log(JSON.stringify({project:projectRoot,snapshots:ids.length,referenced:referenced.size,unreferenced:rows.length,
 totalUnreferencedBytes:rows.reduce((sum,row)=>sum+row.bytes,0),
 referencedByCheckpoint:rows.filter(row=>row.inCheckpointRef).length,
 removable:rows.filter(row=>!row.inCheckpointRef).map(row=>row.id)},null,2));
