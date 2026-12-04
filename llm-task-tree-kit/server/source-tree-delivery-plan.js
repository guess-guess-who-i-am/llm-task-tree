const pending=job=>['queued','planned','blocked'].includes(job.status)
 &&!job.startedAt&&!job.threadId&&!job.turnId&&!job.pauseRequested
 &&!job.workerCompleted&&!job.commit&&!job.splitChildren?.length;

// Remove only a terminal region of interchangeable, never-started receipts.
// A business consumer, human pause/guidance, or executed receipt is a boundary.
// No completion, validation result or business artifact is manufactured here.
export function compactSourceTreeDeliveries(jobs,target,{protectedTaskIds=[]}={}){
 const unchanged={jobs,removedTaskIds:[],ownerTaskId:null};
 if(!target?.path||!target.nodeId)return unchanged;
 const protectedIds=new Set(protectedTaskIds);
 const ownsTarget=job=>job.deliverables?.some(item=>item.path===target.path&&item.mode!=='delete'&&item.nodeIds?.includes(target.nodeId));
 const candidates=new Set(jobs.filter(job=>pending(job)&&!protectedIds.has(job.taskId)
  &&job.deliveryRole==='source-tree-summary'&&job.deliverables?.length===1
  &&!(job.inputPaths||[]).length
  &&ownsTarget(job)&&job.deliverables[0].nodeIds.length===1
  &&(job.writeSet||[]).every(file=>file===target.path)).map(job=>job.taskId));
 let changed=true;
 while(changed){
  changed=false;
  for(const id of candidates)if(jobs.some(job=>!candidates.has(job.taskId)
   &&((job.dependsOn||[]).includes(id)||job.parentTaskId===id))){candidates.delete(id);changed=true;}
 }
 if(!candidates.size)return unchanged;
 const byId=new Map(jobs.map(job=>[job.taskId,job]));
 const expand=(id,visiting=new Set())=>{
  if(!candidates.has(id))return [id];
  if(visiting.has(id))throw new Error('来源汇总依赖存在循环，未修改队列');
  return (byId.get(id).dependsOn||[]).flatMap(dep=>expand(dep,new Set([...visiting,id])));
 };
 const dependencies=[...new Set([...candidates].flatMap(id=>expand(id)))];
 const base=jobs.filter(job=>!candidates.has(job.taskId));
 const consumed=new Set(base.flatMap(job=>job.dependsOn||[]));
 const leaves=base.filter(job=>!job.splitChildren?.length&&!consumed.has(job.taskId));
 let owner=leaves.length===1&&pending(leaves[0])&&!protectedIds.has(leaves[0].taskId)&&ownsTarget(leaves[0])?leaves[0]:null;
 if(!owner)owner=[...jobs].reverse().find(job=>candidates.has(job.taskId));
 const removedTaskIds=[...candidates].filter(id=>id!==owner.taskId);
 if(!removedTaskIds.length)return unchanged;
 const removed=new Set(removedTaskIds);
 const dependsOn=[...new Set([...(candidates.has(owner.taskId)?[]:owner.dependsOn||[]),...dependencies])].filter(id=>id!==owner.taskId);
 return {jobs:jobs.filter(job=>!removed.has(job.taskId)).map(job=>job===owner?{...job,dependsOn}:job),removedTaskIds,ownerTaskId:owner.taskId};
}
