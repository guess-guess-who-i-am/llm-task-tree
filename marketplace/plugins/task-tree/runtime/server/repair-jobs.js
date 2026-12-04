// Repair receipts own execution state; this projection never enters scheduler jobs.
// Progress and model handoff must not duplicate transcripts or timing receipts.
export function repairJobs(run,{detail=false}={}) {
  return (run.reviewRepairs||[]).map(receipt=>({
    ...Object.fromEntries(['taskId','sourceTaskId','parentRepairTaskId','splitChildren','attempt','nodeId','status','startedAt','finishedAt','contextResumed','error','activity','requestActivity','capacityActivity','hookActivity','streamActivity','contextActivity','modelUsage','completedTools','activeTools','issueIds','threadId'].filter(key=>receipt[key]!==undefined).map(key=>[key,receipt[key]])),
    ...(detail?Object.fromEntries(['output','liveOutput','workspacePath','turnId','commit','changedFiles','result'].filter(key=>receipt[key]!==undefined).map(key=>[key,receipt[key]])):{}),
    role:'repair',parentTaskId:receipt.parentRepairTaskId||receipt.sourceTaskId,
    resultAvailable:!!receipt.output,reportChars:typeof receipt.output==='string'?receipt.output.length:0,
    title:receipt.title||`返修第 ${receipt.attempt} 次 · ${run.jobs?.find(job=>job.taskId===receipt.sourceTaskId)?.title||receipt.sourceTaskId}`,
    instruction:receipt.instruction||`修复验收问题：${(receipt.issueIds||[]).join('、')}`,
    summary:receipt.instruction||`修复验收问题：${(receipt.issueIds||[]).join('、')}`,
    controls:{canMessage:false,canPause:false,canResume:false,
      reason:'这是原执行者的独立返修轮次；这里展示实际执行、工具和结果。整体继续请回到原节点，避免把指导误发给已结束的原分支。'}
  }));
}
