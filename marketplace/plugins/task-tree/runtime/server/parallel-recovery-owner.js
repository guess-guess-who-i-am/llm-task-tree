// Recovery changes execution metadata, never the conversation/history projection.
// Only an explicit recovery marker may replace a failed outer-run status.
export function syncParallelRecoveryOwner(owner, parallel) {
  if(!owner?.parallel?.recoveryRequestedAt || owner.parallel.id!==parallel?.id)return false;
  owner.parallel={...owner.parallel,status:parallel.status,coordination:parallel.coordination,
    repairJobs:parallel.repairJobs||[],supervision:parallel.supervision,
    jobs:parallel.jobs||[]};
  const terminal=['accepted','completed','failed','blocked','stopped','paused'].includes(parallel.status);
  owner.status=['accepted','completed'].includes(parallel.status)?'completed':parallel.status==='failed'?'failed':parallel.status==='blocked'?'blocked':['stopped','paused'].includes(parallel.status)?'stopped':parallel.status==='stopping'?'stopping':'running';
  owner.phase=owner.status==='running'?(parallel.coordination?.phase==='repairing'?'repairing':parallel.status==='checking'?'checking':'parallel'):owner.status;
  owner.error=['failed','blocked'].includes(owner.status)?parallel.error||'原并行任务尚未通过整合验收':'';
  owner.updatedAt=parallel.updatedAt||new Date().toISOString();
  owner.finishedAt=terminal?parallel.finishedAt||owner.updatedAt:'';
  if(parallel.review)owner.review=parallel.review;
  if(parallel.result){
    owner.appliedFiles=parallel.result.appliedFiles||[];owner.changedFiles=parallel.result.changedFiles||[];
    owner.treeChanges=parallel.result.treeChanges||[];
  }
  return true;
}
