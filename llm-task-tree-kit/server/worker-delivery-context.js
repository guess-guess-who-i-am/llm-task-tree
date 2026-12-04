import {createHash,randomUUID} from 'node:crypto';
import {mkdir,rename,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {inheritedInterfaceNotices,interfaceNotice} from './peer-context.js';

export const completedDependencies=(job,run)=>(run.jobs||[]).filter(peer=>job.dependsOn?.includes(peer.taskId)&&peer.status==='completed');

export function integratedDependencyEvidence(job,run){
 return completedDependencies(job,run).map(peer=>({taskId:peer.taskId,title:peer.title,output:peer.output||'',
  ...(peer.commit?{commit:peer.commit}:{}),files:summarizeAppliedFiles(peer.appliedFiles||[],peer.deliverables||[]),
  ...(peer.behaviorContract?{behaviorContract:peer.behaviorContract}:{}),
  // Project host results, not the worker's claim of success. Keep failures and
  // pending states visible; full command output stays in the immutable receipt.
  ...(peer.verificationReceipt?.length?{verification:peer.verificationReceipt.map(receipt=>Object.fromEntries(
   ['id','command','workspaceKind','ok','exitCode','running','errorCode','stdoutPath','stderrPath']
    .filter(key=>Object.hasOwn(receipt,key)).map(key=>[key,receipt[key]])))}:{}),
  ...(job.dependencyInventories?.[peer.taskId]?{fileInventory:job.dependencyInventories[peer.taskId]}:{}),
  treeChanges:(peer.treeChanges||[]).filter(receipt=>receipt.treePath===job.sourceTreePath)
   .map(receipt=>({...receipt,changes:(receipt.changes||[]).filter(change=>change.nodeId===(job.sourceNodeId||job.nodeId))}))}));
}

// Use one shared byte allowance for completed dependency evidence. A larger
// fan-in receives an immutable index and reads the relevant reports on demand.
const INLINE_DEPENDENCY_EVIDENCE_BYTES=16*1024;
export async function stageDependencyHandoff(runsDir,run,job){
 const dependencies=integratedDependencyEvidence(job,run);
 if(Buffer.byteLength(JSON.stringify(dependencies))<=INLINE_DEPENDENCY_EVIDENCE_BYTES)return;
 const file=await writeFileInventory(runsDir,{schema:'worker-dependency-handoff/v1',runId:run.id,dependencies});
 // JSON strings escape embedded newlines. Only the dependency object's own
 // taskId appears at this indentation, so each window is exact and complete.
 const lines=JSON.stringify({schema:'worker-dependency-handoff/v1',runId:run.id,dependencies},null,2).split('\n');
 const starts=lines.flatMap((line,index)=>/^      "taskId":/.test(line)?[index-1]:[]);
 const entries=dependencies.map((peer,index)=>({taskId:peer.taskId,...(peer.title?{title:peer.title}:{}),
  offset:starts[index]+1,limit:(starts[index+1]??lines.length-2)-starts[index]}));
 return {path:file,branches:dependencies.length,entries};
}

// An idle mailbox is not evidence that somebody will send a message. Keep
// passive delivery waits tied to actual live producers in this execution.
export function deliveryProgressSources(job,run){
 const jobs=new Map((run.jobs||[]).map(peer=>[peer.taskId,peer]));
 const active=new Set((run.jobs||[]).filter(peer=>['queued','planned','preparing','running','retrying'].includes(peer.status)).map(peer=>peer.taskId));
 const visited=new Set([job.taskId]),descendants=[];
 const visit=id=>{
  if(visited.has(id))return;visited.add(id);
  const child=jobs.get(id);if(!child)return;
  if(!child.splitChildren?.length&&active.has(id))descendants.push(id);
  for(const nested of [...(child.splitChildren||[]),...(child.delegatedChildren||[])])visit(nested);
 };
 for(const id of [...(job.splitChildren||[]),...(job.delegatedChildren||[])])visit(id);
 const children=descendants.map(id=>({kind:'child',id}));
 const peers=(run.peerMessages||[]).filter(message=>message.fromTaskId===job.taskId
  &&message.kind!=='notice'&&!['answered','unavailable'].includes(message.status)&&active.has(message.toTaskId))
  .map(message=>({kind:'peer-message',id:message.id}));
 return [...children,...peers];
}

// This is an index, not a truncated inventory. Every changed path belongs to
// one location; explicit delivery entrypoints remain visible even inside one.
export function summarizeAppliedFiles(files=[],deliverables=[]){
 const remaining=new Set(files),locations=[];
 const declared=[...new Set(deliverables.map(item=>item.path?.replace(/\/$/,'')).filter(Boolean))]
  .sort((a,b)=>b.length-a.length||a.localeCompare(b));
 for(const entry of declared){
  const matched=[...remaining].filter(file=>file===entry||file.startsWith(entry+'/'));
  if(!matched.length)continue;
  locations.push({path:matched.some(file=>file.startsWith(entry+'/'))?entry+'/':entry,changedFiles:matched.length});
  for(const file of matched)remaining.delete(file);
 }
 const groups=new Map();
 for(const file of remaining){
  const directory=file.includes('/')?file.slice(0,file.indexOf('/'))+'/':'./';
  if(!groups.has(directory))groups.set(directory,[]);
  groups.get(directory).push(file);
 }
 for(const [directory,paths] of groups){
  locations.push({path:paths.length===1?paths[0]:directory,changedFiles:paths.length});
 }
 return {count:new Set(files).size,locations:locations.sort((a,b)=>a.path.localeCompare(b.path))};
}

export async function writeFileInventory(runsDir,inventory){
  const content=JSON.stringify(inventory,null,2)+'\n';
  const digest=createHash('sha256').update(content).digest('hex');
  // IDs never become directory segments; the digest also makes concurrent
  // consumers share the same immutable inventory without overwriting changes.
  const directory=path.join(runsDir,'delivery-inventories');
  await mkdir(directory,{recursive:true});
  const target=path.join(directory,digest+'.json'),temporary=target+'.'+randomUUID()+'.tmp';
  await writeFile(temporary,content,{flag:'wx'});await rename(temporary,target);
  return target;
}

export async function stageDependencyInventories(runsDir,run,job){
 const result={};
 for(const peer of completedDependencies(job,run)){
  const target=await writeFileInventory(runsDir,{schema:'worker-file-inventory/v1',runId:run.id,taskId:peer.taskId,
   appliedFiles:peer.appliedFiles||[],verificationReceipt:peer.verificationReceipt||[],
   ...(peer.behaviorContract?{behaviorContract:peer.behaviorContract}:{}),
   interfaceNotices:inheritedInterfaceNotices(run,job).filter(message=>message.fromTaskId===peer.taskId).map(interfaceNotice)});
  result[peer.taskId]={path:target,files:(peer.appliedFiles||[]).length};
 }
 return result;
}
