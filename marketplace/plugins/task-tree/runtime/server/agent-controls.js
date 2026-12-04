// Canonical UI/API capability projection. Failed execution can recover inside
// its original pipeline; accepted/frozen delivery requires a separate follow-up.
export function agentControls(run, job) {
  const executing = ['planned','queued','preparing','running','retrying'].includes(job.status)
    && ['queued','preparing','running'].includes(run.status);
  const active = executing && job.acceptingGuidance !== false;
  const paused = job.status === 'paused' || job.pauseRequested === true;
  const recover = ['failed','blocked','stopped','paused','queued','preparing','running'].includes(run.status)
    && (['failed','blocked','stopped'].includes(job.status)
      || ['failed','blocked'].includes(run.status) && run.jobs?.every(item=>item.status === 'completed'));
  // A job that claims to be running/preparing but has resumeAfterRestart=true is an
  // orphan: its coordinator process died and no worker is actually executing it. The
  // execution loop will re-queue it automatically on the next poll, but we also expose
  // canResume=true so the user can manually trigger recovery without waiting.
  const orphaned = ['running','preparing'].includes(job.status) && Boolean(job.resumeAfterRestart);
  return {
    canMessage: true,
    canPause: executing && !paused,
    canResume: job.status === 'paused' || recover || orphaned,
    messageMode: recover || orphaned ? 'recover' : active || paused ? 'guidance' : 'continue',
    reason: recover || orphaned ? '继续原任务并恢复整合；复用已保存成果，已完成分支不重做。'
      : paused ? '分支已暂停；指导和资料会保存，恢复后送达。'
      : active ? '指导会在当前 Agent 的下一模型请求边界送达。'
      : '原分支成果已冻结；发送将新建独立续接，不修改原整合快照。',
    attachmentScope: { treeId: run.sourceSelection?.treeId || run.sourceTree?.id || 'method',
      nodeId: run.sourceSelection?.nodeId || job.nodeId }
  };
}
