// Total resource cost is additive; elapsed time is not. Each request identity
// belongs to one ledger entry even when projected at several timing boundaries.
const hasRequests = timing => (timing?.rounds?.length || 0) + (timing?.summaryRequests?.length || 0) > 0;
const nonnegative = n => Number.isFinite(n) && n >= 0;

export function collectParallelTurnTimings(run, parallelRun) {
  const turns = [];
  const add = (role, timing, peerCall) => { if (timing) turns.push({ role, timing, ...(peerCall ? { peerCall } : {}) }); };
  add('parent', run?.timing);
  for (const item of run?.integrationTimings || []) add(`parent-${item.role}`, item.timing);
  for (const event of parallelRun?.events || []) {
    const detail = event.detail || event;
    if (!event.type?.endsWith('_timing') || !hasRequests(detail.timing)) continue;
    // Stage/scope/tool diagnostics are projections, not additional model calls.
    if (event.type === 'final_review_timing' && detail.role !== 'review') continue;
    add(`${detail.taskId || 'integration'}-${detail.role || (event.type === 'merge_resolver_turn_timing' ? 'resolve' : event.type.startsWith('peer_') ? 'peer' : 'worker')}`, detail.timing, event.type.startsWith('peer_') && detail.requestId ? `${detail.requestId}-${/continu/.test(event.type) ? 'continuation' : 'answer'}` : undefined);
  }
  if (parallelRun?.planner?.timing?.codexTurn) add('planner', parallelRun.planner.timing.codexTurn);
  for (const repair of parallelRun?.reviewRepairs || []) add(`${repair.taskId}-repair`, repair.timing);
  // Receipts can outlive a turn, including interrupted supervision and peer work.
  // Walk only persisted objects; never infer usage from elapsed time or context size.
  const visited = new WeakSet();
  const visit = (value, role) => {
    if (!value || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    if (value.modelUsageReceipts) {
      const rounds = Object.entries(value.modelUsageReceipts).map(([requestId, receipt]) => ({ requestId, tokenUsage: receipt.usage, receipt: true }));
      if (rounds.length) add(role, { rounds });
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === 'modelUsageReceipts' || !child || typeof child !== 'object') continue;
      if (Array.isArray(child)) child.forEach((item, i) => visit(item, `${key}-${item?.taskId || item?.id || i}`));
      else visit(child, key === 'supervision' ? 'supervision' : `${role}-${key}`);
    }
  };
  visit(run, 'parent');
  visit(parallelRun, 'parallel');
  return turns;
}

// Logical inference iterations, API attempts and usage receipts have different
// identities. A receipt supplies accounting evidence, never another timed turn.
export function accountParallelModelRounds(run, parallelRun) {
  const measured = new Map(), requests = new Set(), timedRequests = new Set();
  let anonymous = 0, duplicateTimedProjections = 0;
  for (const { timing } of collectParallelTurnTimings(run, parallelRun)) {
    // Standalone compaction calls are API work, but not business iterations.
    for (const summary of timing.summaryRequests || []) {
      for (const id of [summary.requestId, ...(summary.attempts || []).map(attempt => attempt.requestId)].filter(Boolean)) {
        requests.add(id); timedRequests.add(id);
      }
    }
    for (const round of timing.rounds || []) {
      const attempts = (round.attempts || []).map(attempt => attempt.requestId).filter(Boolean);
      const id = round.requestId || round.attempts?.findLast(attempt => attempt.status === 200)?.requestId || attempts.at(-1);
      for (const requestId of [...attempts, ...(round.requestId ? [round.requestId] : [])]) requests.add(requestId);
      if (round.receipt) continue;
      for (const requestId of [...attempts, ...(round.requestId ? [round.requestId] : [])]) timedRequests.add(requestId);
      const key = id || Symbol(++anonymous);
      const prior = measured.get(key);
      if (prior) {
        duplicateTimedProjections++;
        if (!nonnegative(prior.totalMs) && nonnegative(round.totalMs)) measured.set(key, round);
      } else measured.set(key, round);
    }
  }
  const rounds = [...measured.values()];
  return { modelRounds: rounds.length,
    modelSeconds: rounds.reduce((sum, round) => sum + (nonnegative(round.totalMs) ? round.totalMs / 1000 : 0), 0),
    timingUnknownRounds: rounds.filter(round => !nonnegative(round.totalMs)).length,
    duplicateTimedProjections, observedApiRequests: requests.size,
    untimedRequests: [...requests].filter(id => !timedRequests.has(id)).length,
    identityUnknownRounds: anonymous };
}

function normalizeUsage(usage) {
  if (!usage) return null;
  const input = nonnegative(usage.inputTokens) ? usage.inputTokens : undefined;
  const output = nonnegative(usage.outputTokens) ? usage.outputTokens : undefined;
  const total = nonnegative(usage.totalTokens) ? usage.totalTokens : input !== undefined && output !== undefined ? input + output : undefined;
  if (total === undefined) return null;
  return { ...usage, inputTokens: input, outputTokens: output, totalTokens: total };
}

export function accountParallelTokens(run, parallelRun) {
  const turns = collectParallelTurnTimings(run, parallelRun);
  const ledger = new Map();
  let anonymous = 0, deduplicatedRequests = 0, usageConflicts = 0;
  const add = (id, usage, role, extraAttempt = false) => {
    const key = id || Symbol(++anonymous);
    const normalized = normalizeUsage(usage);
    const prior = ledger.get(key);
    if (prior) {
      deduplicatedRequests++;
      if (normalized && prior.usage && ['inputTokens', 'outputTokens', 'totalTokens'].some(field => normalized[field] !== undefined && prior.usage[field] !== undefined && normalized[field] !== prior.usage[field])) usageConflicts++;
      if (normalized) prior.usage = { ...prior.usage, ...Object.fromEntries(Object.entries(normalized).filter(([, value]) => value !== undefined)) };
      // A receipt can supply usage missing from an earlier timed-out attempt.
      return;
    }
    ledger.set(key, { usage: normalized, role, extraAttempt });
  };
  for (const { role, timing } of turns) for (const request of [...(timing.rounds || []), ...(timing.summaryRequests || [])]) {
    const attempts = request.attempts || [];
    const accepted = request.requestId || attempts.findLast(attempt => attempt.status === 200)?.requestId || attempts.at(-1)?.requestId;
    if (attempts.length) {
      attempts.forEach((attempt, index) => {
        const chosen = accepted ? attempt.requestId === accepted : index === attempts.length - 1;
        add(attempt.requestId, attempt.tokenUsage || (chosen ? request.tokenUsage : null), role, !chosen);
      });
      // Some older timings carry a response identity outside their attempts list.
      if (request.requestId && !attempts.some(attempt => attempt.requestId === request.requestId)) add(request.requestId, request.tokenUsage, role);
    } else add(request.requestId, request.tokenUsage, role);
  }
  let inputTokens = 0, outputTokens = 0, totalTokens = 0, missingUsage = 0, countedRequests = 0;
  let unreportedAttempts = 0, missingTokenDetails = 0;
  const cache = { reportedRequests: 0, unknownRequests: 0, inputTokensWithCacheDetails: 0, cachedInputTokens: 0, uncachedInputTokens: 0, cacheWriteReportedRequests: 0, cacheWriteTokens: 0 };
  for (const { usage: u, extraAttempt } of ledger.values()) {
    if (!u) { if (extraAttempt) unreportedAttempts++; else missingUsage++; continue; }
    if (u.inputTokens === undefined || u.outputTokens === undefined) missingTokenDetails++;
    inputTokens += u.inputTokens ?? 0;
    outputTokens += u.outputTokens ?? 0;
    totalTokens += u.totalTokens;
    countedRequests++;
    if (u.inputTokens !== undefined && nonnegative(u.cachedInputTokens) && u.cachedInputTokens <= u.inputTokens) {
      cache.reportedRequests++;
      cache.inputTokensWithCacheDetails += u.inputTokens;
      cache.cachedInputTokens += u.cachedInputTokens;
      cache.uncachedInputTokens += u.inputTokens - u.cachedInputTokens;
    } else cache.unknownRequests++;
    if (nonnegative(u.cacheWriteTokens)) { cache.cacheWriteReportedRequests++; cache.cacheWriteTokens += u.cacheWriteTokens; }
  }
  const reviewObserved = (parallelRun?.events || []).some(event => {
    const detail = event.detail || event;
    return (event.type === 'integration_review_turn_timing' || (event.type === 'final_review_timing' && detail.role === 'review')) && hasRequests(detail.timing);
  });
  if (parallelRun?.review && !reviewObserved) missingUsage++;
  for (const repair of parallelRun?.reviewRepairs || []) if (!repair.timing) missingUsage++;
  const directRepairs = (run?.integrationTimings || []).filter(item => item.role === 'repair');
  for (const repair of directRepairs) if (!repair.timing) missingUsage++;
  if (!directRepairs.length && (run?.events || []).some(event => event.type === 'repairing')) missingUsage++;
  // Legacy peer relay did not persist turn timing. Its observed calls remain
  // unknown until peer-specific timing or receipts are available.
  const measuredPeerCalls = new Set(turns.filter(turn => turn.peerCall && hasRequests(turn.timing)).map(turn => turn.peerCall));
  {
    const peerCalls = new Set();
    for (const event of parallelRun?.events || []) {
      const detail = event.detail || event;
      if (['peer_answered', 'peer_continued', 'peer_continuation_failed'].includes(event.type)) peerCalls.add(`${detail.requestId}-${event.type === 'peer_answered' ? 'answer' : 'continuation'}`);
    }
    for (const message of parallelRun?.peerMessages || []) if (message.status === 'answered') peerCalls.add(`${message.id}-answer`);
    missingUsage += [...peerCalls].filter(call => !measuredPeerCalls.has(call)).length;
  }
  return { inputTokens, outputTokens, totalTokens, countedRequests, missingUsage, deduplicatedRequests, unreportedAttempts, missingTokenDetails, usageConflicts, cache,
    complete: missingUsage === 0 && unreportedAttempts === 0 && missingTokenDetails === 0 && usageConflicts === 0 && countedRequests > 0,
    roles: [...new Set(turns.map(turn => turn.role))],
    limitation: 'Usage is provider-reported; totals cover known usage only. Unreported attempts and missing token/cache details are unknown, not zero billed tokens.' };
}
