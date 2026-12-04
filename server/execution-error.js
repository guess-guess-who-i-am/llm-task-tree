// Explicit JSON contract: Error.message/cause are non-enumerable, and each
// wrapper must preserve diagnostic identity rather than concatenate labels.
const fields = ['recoveryVerified','code','stage','failureCategory','causeCode','maintenanceOnly',
  'maintenanceIssues','nonMaintenanceBlockers','hookReports','hookEvent','hookSource',
  'review','workspacePath','retainedWorkspaces','threadId','httpStatus','retryAt','providerFailureKind','deliveryBlocker','exitCode','timedOut'];
// Wrapping the same diagnostic preserves identity in cause/code. Reprinting
// the cause at each ancestor made a five-level repair repeat the same label.
export function executionErrorMessage(error) {
  const message=String(error?.message||error);
  const detail=error?.cause?.code||error?.cause?.message;
  return detail&&!message.includes(String(detail))?`${message}（${detail}）`:message;
}
// A verified missing prerequisite is an unfinished, resumable outcome. Never
// infer it from prose or recategorize an implementation/network error as one.
export function isExecutionBlocked(value) {
  return value?.review?.verdict === 'blocked' || value?.verdict === 'blocked'
    || ['review-blocked','review-capability','delivery-blocked','merge-blocked','model-protocol-blocked'].includes(value?.failureCategory);
}
export function executionErrorDetails(error, seen = new Set()) {
  if (!error || typeof error !== 'object' || seen.has(error)) return {};
  seen.add(error);
  const details = {};
  for (const field of fields) if (error[field] !== undefined) details[field] = error[field];
  if (error.cause && typeof error.cause === 'object' && !seen.has(error.cause)) {
    details.cause = {message: String(error.cause.message || error.cause), ...executionErrorDetails(error.cause, seen)};
  }
  return details;
}
