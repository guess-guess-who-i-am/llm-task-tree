// One resume request owns a batch: validate everything before changing the run.
export function validateResumeGuidance(run, batch) {
  if (batch === undefined) return [];
  const fail = (message, code = 'INVALID_RESUME_GUIDANCE', statusCode = 400) => {
    throw Object.assign(new Error(message), {code, statusCode});
  };
  if (!Array.isArray(batch) || !batch.length) fail('续接指导必须为非空数组');
  if (!run) fail('续接指导需要明确的原并行运行');
  const seen = new Map((run.userMessages || []).map(message => [message.clientMessageId, message]));
  const fresh = [];
  for (const item of batch) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || Object.keys(item).some(key => !['taskId', 'clientMessageId', 'content'].includes(key))
      || ['taskId', 'clientMessageId', 'content'].some(key => typeof item[key] !== 'string' || !item[key].trim()))
      fail('每条续接指导需要 taskId、clientMessageId、content');
    const {taskId, clientMessageId} = item;
    const content = item.content.trim();
    const prior = seen.get(clientMessageId);
    if (prior) {
      if (prior.taskId !== taskId || prior.content !== content || prior.attachments?.length)
        fail('消息标识已用于另一条消息', 'MESSAGE_ID_CONFLICT', 409);
      continue;
    }
    const job = run.jobs?.find(job => job.taskId === taskId);
    if (!job || !['failed', 'blocked', 'stopped', 'paused'].includes(job.status))
      fail('续接指导只能指向原运行中待恢复的分支');
    const normalized = {taskId, clientMessageId, content};
    seen.set(clientMessageId, normalized);
    fresh.push(normalized);
  }
  return fresh;
}
