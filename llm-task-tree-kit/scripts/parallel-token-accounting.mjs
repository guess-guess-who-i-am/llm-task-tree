// Total resource cost is additive; elapsed time is not. Never count parent
// delegation twice, nor mistake the last response usage for the whole run.
export function collectParallelTurnTimings(run, parallelRun) {
  const turns = [];
  const add = (role, timing) => { if (timing) turns.push({ role, timing }); };
  add('parent', run?.timing);
  for (const item of run?.integrationTimings || []) add(`parent-${item.role}`, item.timing);
  for (const event of parallelRun?.events || []) {
    if (!['worker_turn_timing', 'worker_integration_timing', 'merge_resolver_turn_timing', 'integration_review_turn_timing', 'final_review_timing'].includes(event.type)) continue;
    const detail = event.detail || event;
    if(event.type==='final_review_timing'&&detail.role!=='review')continue;
    add(`${detail.taskId || 'integration'}-${detail.role || (event.type === 'merge_resolver_turn_timing' ? 'resolve' : 'worker')}`, detail.timing);
  }
  if (parallelRun?.planner?.timing?.codexTurn) add('planner', parallelRun.planner.timing.codexTurn);
  for(const repair of parallelRun?.reviewRepairs||[])add(`${repair.taskId}-repair`,repair.timing);
  return turns;
}

export function accountParallelTokens(run, parallelRun) {
  const turns = collectParallelTurnTimings(run, parallelRun);
  let inputTokens = 0, outputTokens = 0, totalTokens = 0, missingUsage = 0, countedRequests = 0;
  let deduplicatedRequests=0,unreportedAttempts=0;
  const seenRequests=new Set();
  for (const { timing } of turns) for (const request of [...(timing.rounds || []), ...(timing.summaryRequests || [])]) {
    const ids=(request.attempts||[]).map(item=>item.requestId).filter(Boolean).sort();
    // Identical costs or timestamps are not identities. Older records without
    // IDs remain separate observations rather than guessed duplicates.
    const key=ids.length?JSON.stringify(ids):null;
    if(key&&seenRequests.has(key)){deduplicatedRequests++;continue;}
    if(key)seenRequests.add(key);
    const u = request.tokenUsage;
    // A timed-out/hedged request may already have been billed. Only the chosen
    // response's usage is available here; never call its sum the exact bill.
    unreportedAttempts+=Math.max(0,(request.attempts?.length||0)-(u?1:0));
    if (!u || !Number.isFinite(u.totalTokens)) { missingUsage++; continue; }
    inputTokens += u.inputTokens || 0; outputTokens += u.outputTokens || 0;
    totalTokens += u.totalTokens; countedRequests++;
  }
  // Current final-review policy emits final_review_timing with multiple roles;
  // scope/stage diagnostics are not model calls. Missing final model timing is
  // still unknown, never an exact zero-token success.
  const reviewObserved=(parallelRun?.events||[]).some(event=>{
    const detail=event.detail||event;
    return (event.type==='integration_review_turn_timing'||(event.type==='final_review_timing'&&detail.role==='review'))
      && ((detail.timing?.rounds?.length||0)+(detail.timing?.summaryRequests?.length||0)>0);
  });
  if (parallelRun?.review && !reviewObserved) missingUsage++;
  for(const repair of parallelRun?.reviewRepairs||[])if(!repair.timing)missingUsage++;
  const directRepairs=(run?.integrationTimings||[]).filter(item=>item.role==='repair');
  for(const repair of directRepairs)if(!repair.timing)missingUsage++;
  if(!directRepairs.length&&(run?.events||[]).some(event=>event.type==='repairing'))missingUsage++;
  return { inputTokens, outputTokens, totalTokens, countedRequests, missingUsage,deduplicatedRequests,unreportedAttempts,
    complete: missingUsage === 0 && unreportedAttempts===0 && countedRequests > 0, roles: turns.map(t => t.role),
    limitation: 'Usage is provider-reported; failed or hedged attempts without usage are not measurable billed tokens.' };
}
