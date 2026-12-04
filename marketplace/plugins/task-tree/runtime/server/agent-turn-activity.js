// Per-user-turn provenance, not a tool transcript or ownership transfer. A read
// of a historical Agent must never make that execution this turn's child.
const fields=['agentId','runId','taskId','title','relationship','at','status','runStatus'];
const relationships=['observed','reused','guided','resumed','continued'];
export function agentLinkState(links){
  return (Array.isArray(links)?links:[]).filter(a=>a?.agentId&&a.runId&&a.taskId&&relationships.includes(a.relationship))
    .map(a=>Object.fromEntries(fields.map(k=>[k,typeof a[k]==='string'?a[k]:''])));
}
export function recordAgentActivity(run,name,args,result){
  const items=name==='agent_read'?[{...result,relationship:'observed'}]
    :name==='agent_wait'?(result?.agents||[]).map(a=>({...a,relationship:'observed'}))
    :name==='agent_message'&&result?.status==='accepted'?[{...result,
      relationship:{followup:'continued',resume:'resumed',guidance:'guided',existing:'reused'}[result.execution],status:result.jobStatus||''}]:[];
  let changed=false;
  for(const value of agentLinkState(items)){
    const links=run.agentLinks||=[],old=links.find(a=>a.agentId===value.agentId&&a.runId===value.runId&&a.taskId===value.taskId);
    if(old){
      if(relationships.indexOf(value.relationship)>relationships.indexOf(old.relationship)){old.relationship=value.relationship;changed=true;}
      for(const key of ['title','status','runStatus'])if(value[key]&&value[key]!==old[key]){old[key]=value[key];changed=true;}
    }else{links.push({...value,at:new Date().toISOString()});changed=true;}
  }
  return changed;
}
export function agentActivityView(run){
  const links=agentLinkState(run.agentLinks).filter(a=>a.runId!==run.parallel?.id);
  const counts={created:run.parallel?.origin==='created'?(run.parallel.jobs||[]).filter(j=>j.startedAt).length:0,
    restoredBranches:run.parallel?.origin==='resumed'?run.parallel.jobs?.length||0:0,continued:0,resumed:0,guided:0,reused:0,observed:0};
  const byAgent=new Map();
  for(const link of links){const old=byAgent.get(link.agentId);if(!old||relationships.indexOf(link.relationship)>relationships.indexOf(old))byAgent.set(link.agentId,link.relationship);}
  for(const relationship of byAgent.values())counts[relationship]++;
  return {tracking:run.agentTracking?'complete':'unrecorded',counts,links};
}
export async function refreshAgentActivity(run,coordinator){
  if(!run.agentLinks?.length)return;
  const states=await coordinator.agentExecutionStates(run.agentLinks);
  for(const link of run.agentLinks){
    const state=states.find(a=>a.runId===link.runId&&a.taskId===link.taskId);
    if(state)for(const key of ['title','status','runStatus'])link[key]=state[key]||'';
  }
}
