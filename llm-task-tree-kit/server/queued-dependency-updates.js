import {validateToolArguments} from './tool-arguments.js';

export const QUEUED_DEPENDENCY_UPDATES_SCHEMA={type:'array',minItems:1,items:{type:'object',additionalProperties:false,
  required:['taskId','expectedDependsOn','dependsOn','reason'],properties:{
    taskId:{type:'string',minLength:1},
    expectedDependsOn:{type:'array',items:{type:'string',minLength:1},description:'inspect看到的现有依赖；状态变化则重新核对，不覆盖新计划'},
    dependsOn:{type:'array',items:{type:'string',minLength:1},description:'修正后的真实前置任务；已具备输入的独立准备可留空'},
    reason:{type:'string',minLength:1,description:'说明消费的实际产物，或为什么现有依赖不必等待；不得删除真实输入依赖'}
  }}};

// Scheduler dependency blocking has not executed the task. Keep this distinct
// from a paused worker, missing input, or a saved execution awaiting recovery.
export function isUnstartedDependencyBlocked(job,jobs=[]){
  if(job?.status!=='blocked'||job.startedAt||job.threadId||job.turnId||job.workerPath||job.workerCompleted
    ||job.workspaceCheckpoint||job.commit||job.workerCompletedAt
    ||job.pauseRequested||job.splitChildren?.length||job.inputHandoff?.status==='needs-investigation')return false;
  if(job.failure?.code&&job.failure.code!=='DEPENDENCY_BLOCKED')return false;
  const legacy=['依赖任务未完成，待恢复整合','等待上游补充条件后继续','没有可执行的依赖前沿'];
  if(job.failure?.code!=='DEPENDENCY_BLOCKED'&&!legacy.includes(job.error))return false;
  return (job.dependsOn||[]).some(id=>['failed','blocked','stopped'].includes(jobs.find(other=>other.taskId===id)?.status));
}

// Compute the complete proposal before changing any live job. The caller owns
// the serialized run mutation boundary and performs no await while applying it.
export function planQueuedDependencyUpdates(run,updates,{availableInputPaths=[],checkInputs=true}={}){
  validateToolArguments(QUEUED_DEPENDENCY_UPDATES_SCHEMA,updates);
  const byId=new Map(run.jobs.map(job=>[job.taskId,job])),changes=[],proposed=new Map();
  const identity=ids=>JSON.stringify([...new Set(ids)].sort());
  function leaves(id,ancestors=new Set()){
    if(ancestors.has(id))throw new Error('任务交棒关系成环，未更改任何任务');
    const children=byId.get(id)?.splitChildren;
    return children?.length?children.flatMap(child=>leaves(child,new Set([...ancestors,id]))):[id];
  }
  for(const update of updates){
    const job=byId.get(update.taskId);
    if(!job)throw new Error(`找不到本轮任务：${update.taskId}`);
    if(proposed.has(job.taskId))throw new Error(`同一批不能重复调整任务：${job.taskId}`);
    const after=[...new Set(update.dependsOn.flatMap(id=>leaves(id)))];
    for(const id of after)if(!byId.has(id))throw new Error(`未知依赖：${id}`);
    if(after.includes(job.taskId))throw new Error(`任务不能依赖自己：${job.taskId}`);
    if(!update.reason.trim())throw new Error('依赖调整必须给出实际输入和产物的依据');
    proposed.set(job.taskId,after);
    if(identity(job.dependsOn||[])!==identity(after)){
      // A satisfied target is a read-only acknowledgement, even if another
      // observer applied it after this caller's snapshot. Never replay a real
      // edit over a newer, different plan.
      if(identity(job.dependsOn||[])!==identity(update.expectedDependsOn))
        throw Object.assign(new Error(`任务依赖已变化，未覆盖当前计划：${job.taskId}`),{code:'DEPENDENCY_PLAN_STALE'});
      if((!['queued','planned'].includes(job.status)&&!isUnstartedDependencyBlocked(job,run.jobs))
        ||job.pauseRequested||job.startedAt||job.turnId||job.workerPath||job.splitChildren?.length||job.workerCompleted)
        throw Object.assign(new Error(`任务已离开排队阶段，未重排其依赖：${job.taskId} (${job.status})`),{code:'DEPENDENCY_TASK_STARTED'});
      if(job.deliveryRole==='source-tree-summary')throw new Error('来源树最终汇总必须等待实际成果，不能提前解除其依赖');
      const normalized=value=>String(value||'').replace(/\\/g,'/').replace(/^\.\//,'').replace(/\/$/,'');
      const missingRequired=(job.inputPaths||[]).filter(input=>{
        const file=normalized(input);
        if(availableInputPaths.some(existing=>normalized(existing)===file))return false;
        const produces=id=>(byId.get(id)?.deliverables||[]).some(output=>output.mode!=='delete'
          &&(file===normalized(output.path)||file.startsWith(`${normalized(output.path)}/`)));
        return (job.dependsOn||[]).some(id=>!after.includes(id)&&produces(id))&&!after.some(produces);
      });
      if(checkInputs&&missingRequired.length)throw Object.assign(new Error(`真实输入仍需上游产物，未解除依赖：${missingRequired.join('、')}`),{code:'DEPENDENCY_INPUT_REQUIRED'});

      changes.push({taskId:job.taskId,before:[...(job.dependsOn||[])],after,reason:update.reason.trim()});
    }
  }
  const visited=new Set(),visiting=new Set();
  function visit(id){
    if(visiting.has(id))throw new Error('任务依赖成环，未更改任何任务');
    if(visited.has(id))return;
    visiting.add(id);
    for(const dependency of proposed.get(id)||byId.get(id)?.dependsOn||[])visit(dependency);
    visiting.delete(id);visited.add(id);
  }
  for(const id of byId.keys())visit(id);
  return changes;
}
