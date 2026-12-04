// Task identity, not directory names or topic guesses, owns inherited context.
export function taskLineage(job,jobs=[]){
 const byId=new Map(jobs.map(item=>[item.taskId,item])),seen=new Set(),lineage=[];
 for(let current=job;current&&!seen.has(current.taskId);current=byId.get(current.parentTaskId)){
  seen.add(current.taskId);lineage.push(current);
 }
 return lineage;
}

export function inheritedInterfaceNotices(run,job){
 const ancestors=new Set(taskLineage(job,run.jobs).slice(1).map(item=>item.taskId));
 // Only context actually delivered to the parent is inherited. Pending questions,
 // failed deliveries and coordinator assignments keep their original routing.
 return (run.peerMessages||[]).filter(message=>message.kind==='notice'&&message.deliveredAt
  &&ancestors.has(message.toTaskId)&&message.fromTaskId!==job.taskId);
}

export const interfaceNotice=message=>({requestId:message.id,fromTaskId:message.fromTaskId,
 inheritedFromTaskId:message.toTaskId,content:message.content,evidence:message.evidence||''});

export function inheritedPeerContext(run,job){
 const ancestors=new Set(taskLineage(job,run.jobs).slice(1).map(item=>item.taskId));
 const notices=new Set(inheritedInterfaceNotices(run,job));
 return (run.peerMessages||[]).flatMap(message=>notices.has(message)
  ?[{kind:'inherited-notice',...interfaceNotice(message)}]
  :message.status==='answered'&&message.answerReceivedAt&&ancestors.has(message.fromTaskId)
    &&message.toTaskId!==job.taskId&&typeof message.response==='string'
   ?[{kind:'inherited-answer',requestId:message.id,fromTaskId:message.toTaskId,
     inheritedFromTaskId:message.fromTaskId,question:message.question,content:message.response,evidence:message.answerEvidence||''}]:[]);
}
