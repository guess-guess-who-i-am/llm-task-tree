// A handed-off execution turn is terminal for scheduling, not a business
// delivery. Keep that distinction at every human/API presentation boundary.
export const delegatedJob=job=>Boolean(job?.splitChildren?.length);
// A branch that is awaiting a model response or running a tool is working,
// even when its delivery gate also reports a waiting condition. Counting that
// branch as waiting presents live work as a paused model request.
const ACTIVE_REQUEST_STATES=new Set(['waiting','generating']);
export function hasActiveWork(job){
  if(!job)return false;
  if(Number.isSafeInteger(job.activeModelRequests)&&job.activeModelRequests>0)return true;
  if(ACTIVE_REQUEST_STATES.has(job.requestActivity?.status))return true;
  return Boolean(job.activeTools&&Object.keys(job.activeTools).length);
}

export function presentedJobState(job,jobs=[]){
  const waitingForDelivery=job.status==='running'&&job.deliveryActivity?.status==='waiting'&&!hasActiveWork(job);
  if(!delegatedJob(job)&&['running','preparing','retrying'].includes(job.status)&&job.executionAdmission==='waiting-for-agent')
    return {status:'waiting',executionStatus:job.status};
  if(!delegatedJob(job)&&['running','preparing','retrying'].includes(job.status)&&job.capacityActivity?.status==='waiting')
    return {status:'waiting',executionStatus:job.status};
  if(!delegatedJob(job))return waitingForDelivery
    ?{status:'waiting',executionStatus:job.status,deliveryStatus:'waiting'}
    :{status:job.status};
  const byId=new Map(jobs.map(item=>[item.taskId,item]));
  const leaves=(ids,seen=new Set())=>ids.flatMap(id=>{
    if(seen.has(id))return [{status:'blocked'}];
    const next=new Set(seen);next.add(id);
    const child=byId.get(id);
    return child?.splitChildren?.length?leaves(child.splitChildren,next):[child||{status:'queued'}];
  });
  const children=leaves(job.splitChildren,new Set([job.taskId]));
  return {status:'delegated',executionStatus:job.status,
    deliveryStatus:children.some(child=>['failed','blocked','stopped'].includes(child.status))?'blocked':children.every(child=>child.status==='completed')?'delivered':'waiting'};
}
export function deliveryCounts(jobs=[]){
  const leaves=jobs.filter(job=>!delegatedJob(job)&&job.status!=='delegated');
  const states=leaves.map(job=>presentedJobState(job,jobs).status);
  return {total:leaves.length,completed:states.filter(status=>status==='completed').length,
    running:states.filter(status=>['running','preparing','retrying'].includes(status)).length,
    waiting:states.filter(status=>['waiting','queued','planned'].includes(status)).length,delegated:jobs.length-leaves.length};
}

export function waitsForUpstream(job,byId) {
  if(delegatedJob(job))return false;
  if(job.status==='blocked')return job.failure?.code==='DEPENDENCY_BLOCKED';
  return ['planned','queued'].includes(job.status)
    &&(job.waitingForUpstream===true||job.dependsOn?.some(id=>byId.get(id)?.status!=='completed'));
}

// Work stages are mutually exclusive. Network occupancy is a separate axis:
// a branch can be resolving a merge or summarizing context through the API.
export function branchActivity(jobs=[]){
  const counts={requests:0,modelBranches:0,preparing:0,integrating:0,tools:0,executing:0,retrying:0,waitingForUpstream:0};
  const byId=new Map(jobs.map(job=>[job.taskId,job]));
  for(const job of jobs){
    if(waitsForUpstream(job,byId))counts.waitingForUpstream++;
    if(delegatedJob(job)||!['preparing','running','retrying'].includes(job.executionStatus||job.status))continue;
    if(Number.isSafeInteger(job.activeModelRequests)&&job.activeModelRequests>0){
      counts.requests+=job.activeModelRequests;
      counts.modelBranches++;
    }
    if(presentedJobState(job,jobs).status==='waiting'||job.status==='waiting')continue;
    if(job.workerCompleted)counts.integrating++;
    else if(job.status==='preparing')counts.preparing++;
    else if(Object.keys(job.activeTools||{}).length)counts.tools++;
    else if(job.status==='retrying'||job.requestActivity?.status==='retrying')counts.retrying++;
    else counts.executing++;
  }
  return counts;
}
