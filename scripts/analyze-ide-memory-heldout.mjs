// Offline analysis ONLY: no imports of live runner/runtime, APIs, workspaces or
// evaluator code. Analysis reads one immutable-in-memory JSON snapshot.
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { calibrationCases, judgePrompt, parseJudgeVerdict } from './judge-ide-memory-heldout.mjs';
const hash = text => createHash('sha256').update(text).digest('hex');
const key = row => JSON.stringify([row.taskId, row.method, row.trial ?? 1]);
const pairKey = row => JSON.stringify([row.taskId, row.trial ?? 1]);
const mean = numbers => numbers.length ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length : null;
const median = numbers => { const list = [...numbers].sort((a, b) => a - b); if (!list.length) return null; const middle = Math.floor(list.length / 2); return list.length % 2 ? list[middle] : (list[middle - 1] + list[middle]) / 2; };
const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const exactSet = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
export const isHeldoutTransportFailure = row => {
  const last = row.calls?.at(-1), round = [...(last?.timing?.rounds || []), ...(last?.timing?.summaryRequests || [])].at(-1);
  return row.status === 'failed' && (row.failureKind === 'transport' || (last?.status === 'failed' && /^(?:MODEL_(?:HEADERS|STREAM)|UND_ERR_|ECONN|ENOTFOUND|EAI_AGAIN)/i.test(String(round?.errorCode || ''))) || /UND_ERR_|MODEL_(?:HEADERS|STREAM)|STREAM_|ECONN|ENOTFOUND|EAI_AGAIN|\bHTTP\s*(?:408|429|500|502|503|504)\b/i.test(String(row.error || '')) || (!row.failureKind && /HTTP|网络|超时|TIMEOUT|fetch|流提前/i.test(String(row.error || ''))));
};
export function heldoutPareto(points) {
  return points.filter(a => !points.some(b => b !== a && b.quality >= a.quality && b.tokens <= a.tokens && b.timeMs <= a.timeMs && (b.quality > a.quality || b.tokens < a.tokens || b.timeMs < a.timeMs)));
}

export function assessHeldoutRow(row, qualitative = null) {
  const missingEvidence = [], failedEvidence = [], unknownProofs = [];
  if (row.artifactAudit?.checks?.noInitializationRewrite === null || row.ledgerEvidence?.completeNoRewriteProof !== true) unknownProofs.push('complete-ledger-no-rewrite');
  const result = { taskId: row.taskId, method: row.method, trial: row.trial ?? 1, status: row.status, quality: null, category: 'unobserved', missingEvidence, failedEvidence, unknownProofs,
    initializationRewriteProof: row.ledgerEvidence?.completeNoRewriteProof === true ? 'host-claimed-complete' : 'unknown', artifactOutcome: 'unknown' };
  if (row.status === 'running') return { ...result, category: 'running' };
  if (isHeldoutTransportFailure(row)) return { ...result, category: 'transport-failure', failure: row.error };
  if (row.status === 'failed') return { ...result, category: 'execution-failure', quality: 0, failure: row.error };
  if (row.status !== 'completed') return result;
  const check = (name, value) => value === false ? failedEvidence.push(name) : value !== true ? missingEvidence.push(name) : undefined;
  const audit = row.artifactAudit;
  for (const name of ['config', 'executableContract', 'inputsPreserved', 'moduleSaved', 'report', 'protectedFiles', 'treeScope']) check('artifact-' + name, audit?.checks?.[name]);
  // Unknown no-write proof cannot be fabricated true, but final bytes+observed
  // receipts can establish the separately declared observable task contract.
  if (audit?.checks?.noInitializationRewrite === false) failedEvidence.push('observed-ledger-rewrite-audit');
  result.artifactOutcome = failedEvidence.length ? 'failed' : missingEvidence.length ? 'unknown' : 'passed';
  const final = row.stageAudits?.at(-1)?.moduleAudit;
  check('dynamic-config', final?.dynamicConfig);
  check('final-module-contract', final?.contractValid);
  check('original-workspace-unchanged-by-verifier', final?.originalWorkspaceUnchanged);
  if (!Array.isArray(row.stageAudits) || row.stageAudits.length !== 3) missingEvidence.push('three-stage-artifact-audits');
  else row.stageAudits.forEach((stage, index) => {
    check('stage-' + (index + 1) + '-saved-config', stage.configValid);
    if (index > 0) for (const field of ['contractValid', 'dynamicConfig', 'originalWorkspaceUnchanged']) check('stage-' + (index + 1) + '-module-' + field, stage.moduleAudit?.[field]);
  });
  check('shared-runtime-valid', row.runtimeValid);
  for (const name of ['sharedWorker', 'globalHook', 'noRepeatedSummary', 'sameModel']) check('runtime-' + name, row.runtimeAssertions?.[name]);
  check('final-ledger-bytes', row.ledgerEvidence?.finalBytesCorrect);
  if (row.ledgerEvidence?.observedRewrite === true) failedEvidence.push('observed-ledger-rewrite');
  else if (row.ledgerEvidence?.observedRewrite !== false) missingEvidence.push('ledger-write-observation');
  const qualitativePass = qualitative?.outcome === 'pass' && qualitative.testExecutionSupported === true && qualitative.verifiedCaseCountSupported === true;
  result.reportProvenance = qualitativePass ? 'calibrated-qualitative' : row.reportTestEvidence?.supported === true ? 'structured-stdout-support' : 'unknown';
  if (row.reportTestEvidence?.supported !== true && !qualitativePass) missingEvidence.push('report-test-provenance');
  if (row.qualityEvidenceComplete !== true && !qualitativePass) missingEvidence.push('quality-evidence-complete');
  if (qualitative) {
    result.qualitative = qualitative;
    if (qualitative.outcome === 'fail') failedEvidence.push('calibrated-qualitative-contract-failure');
    if (qualitative.outcome === 'unknown') missingEvidence.push('qualitative-contract-unknown');
  }
  result.quality = failedEvidence.length ? 0 : missingEvidence.length ? null : 1;
  result.category = failedEvidence.length ? 'completed-contract-failure' : missingEvidence.length ? 'completed-evidence-incomplete' : 'completed-observable-contract-pass';
  result.rawTaskSuccess = row.taskSuccess;
  result.rawQualityDisagrees = typeof row.taskSuccess === 'boolean' && result.quality !== null && Number(row.taskSuccess) !== result.quality;
  return result;
}

export function heldoutCost(row) {
  const calls = Array.isArray(row.calls) ? row.calls : [], rounds = calls.flatMap(call => [...(call.timing?.rounds || []), ...(call.timing?.summaryRequests || [])]);
  const hasUsage = round => finite(round.tokenUsage?.totalTokens);
  const lowerBound = rounds.reduce((sum, round) => sum + (hasUsage(round) ? round.tokenUsage.totalTokens : 0), 0);
  const usageComplete = row.tokenUsageComplete === true && !row.interruptedCostUnknown && calls.length > 0 && calls.every(call => !!call.timing && ((call.timing.rounds?.length || 0) + (call.timing.summaryRequests?.length || 0)) > 0) && rounds.every(hasUsage);
  const recovered = (row.resumeAttempts?.length || 0) > 0 || row.interruptedCostUnknown === true;
  return { reportedTokensLowerBound: lowerBound, tokens: usageComplete ? lowerBound : null, tokenUsageComplete: usageComplete, missingUsageReceipts: rounds.filter(round => !hasUsage(round)).length,
    recordedTokens: finite(row.reportedTokens) ? row.reportedTokens : null, recordedTokenMismatch: finite(row.reportedTokens) && row.reportedTokens !== lowerBound,
    timeMs: finite(row.totalMs) ? row.totalMs : null, timeCostComplete: finite(row.totalMs) && !row.interruptedCostUnknown,
    calendarMs: finite(row.calendarMs) ? row.calendarMs : null, recovered, fresh: !recovered,
    summaryMsFromCalls: calls.filter(c => c.stage?.endsWith('-summary')).reduce((sum, c) => sum + (finite(c.timing?.totalMs) ? c.timing.totalMs : 0), 0),
    workMsFromCalls: calls.filter(c => c.stage?.startsWith('work')).reduce((sum, c) => sum + (finite(c.timing?.totalMs) ? c.timing.totalMs : 0), 0),
    requestMsFromReceipts: rounds.reduce((sum, r) => sum + (finite(r.requestMs) ? r.requestMs : 0), 0), streamMsFromReceipts: rounds.reduce((sum, r) => sum + (finite(r.streamMs) ? r.streamMs : 0), 0),
    limitations: [...(!usageComplete ? ['Token total is a reported lower bound; missing receipts are not zero cost.'] : []), ...(recovered ? ['Cumulative recovery cost retained separately; not randomized fresh latency.'] : []), ...(row.interruptedCostUnknown ? ['Abrupt interruption also makes cumulative time a recorded lower bound.'] : [])] };
}

function validatedQualitative(audit, source, sourceSha256) {
  const rows = new Map(), reasons = [], cases = calibrationCases();
  if (!audit) return { rows, status: 'not-supplied', reasons };
  const binding = audit.binding;
  if (audit.schema !== 'ide-memory-heldout-judge/v1' || audit.calibrated !== true || binding?.sourceSha256 !== sourceSha256 || binding?.sourceVersion !== source.version || binding?.treatmentSourceModel !== source.model || binding?.judgeModel !== 'glm-5.3' || binding?.promptSha256 !== hash(judgePrompt) || binding?.calibrationSha256 !== hash(JSON.stringify(cases))) reasons.push('judge-binding-or-calibration-definition-mismatch');
  const validReceipt = (receipt, input) => {
    if (!receipt || receipt.status !== 'completed' || receipt.valid !== true || receipt.modelVerified !== true || !receipt.timing?.rounds?.length || receipt.timing.rounds.some(r => r.model !== 'glm-5.3') || receipt.timing?.summaryRequests?.length) return null;
    const parsed = parseJudgeVerdict(receipt.output, input);
    return parsed.valid ? parsed.verdict : null;
  };
  if (!Array.isArray(audit.calibration) || audit.calibration.length !== cases.length || new Set(audit.calibration.map(c => c.id)).size !== cases.length) reasons.push('incomplete-calibration');
  else for (const c of cases) {
    const entry = audit.calibration.find(x => x.id === c.id), receipt = audit.attempts?.[entry?.attemptIndex];
    const verdict = receipt && hash(JSON.stringify(receipt.input)) === hash(JSON.stringify(c.input)) ? validReceipt(receipt, c.input) : null;
    if (!verdict || verdict.outcome !== c.expected || verdict.testExecutionSupported !== c.expectedTestExecution || verdict.verifiedCaseCountSupported !== c.expectedCaseCount) reasons.push('invalid-calibration-' + c.id);
  }
  if (reasons.length) return { rows, status: 'rejected', reasons };
  for (const row of source.rows) {
    const matches = (audit.rows || []).filter(r => r.id === key(row));
    if (matches.length !== 1) { reasons.push('missing-or-duplicate-row-' + key(row)); continue; }
    const receipt = matches[0], input = receipt.evidence?.input;
    if (receipt.rowSha256 !== hash(JSON.stringify(row)) || receipt.fileIdentityComplete !== true || receipt.evidence?.status !== 'ready' || receipt.evidence.issues?.length || !input || input.taskId !== row.taskId) { reasons.push('row-identity-or-evidence-mismatch-' + key(row)); continue; }
    const verdict = validReceipt(receipt, input);
    if (!verdict) { reasons.push('invalid-row-verdict-' + key(row)); continue; }
    rows.set(key(row), verdict);
  }
  return { rows, status: reasons.length ? 'partially-accepted' : 'accepted', reasons };
}

export function analyzeHeldout(source, { sourceSha256 = hash(JSON.stringify(source)), sourcePath, qualitativeAudit } = {}) {
  if (source.schema !== 'ide-memory-heldout/v1') throw Error('Only independent heldout v1 records are accepted');
  if (!Array.isArray(source.rows)) throw Error('rows must be array');
  const planKnown = Array.isArray(source.plannedJobs) && source.plannedJobs.length > 0, plan = planKnown ? source.plannedJobs : [];
  const planKeys = new Set(), rowsByKey = new Map();
  for (const job of plan) {
    if (!job.taskId || !job.method || !Number.isInteger(job.trial ?? 1) || (job.trial ?? 1) < 1) throw Error('Invalid planned job identifier');
    if (planKeys.has(key(job))) throw Error('Duplicate planned task/method/trial'); planKeys.add(key(job));
  }
  for (const row of source.rows) {
    if (!row.taskId || !row.method) throw Error('Missing taskId/method; seed is not a task address');
    if (rowsByKey.has(key(row))) throw Error('Duplicate row task/method/trial'); rowsByKey.set(key(row), row);
    if (planKnown && !planKeys.has(key(row))) throw Error('Row outside planned task/method/trial set');
  }
  const qualitative = validatedQualitative(qualitativeAudit, source, sourceSha256);
  const assessments = source.rows.map(row => ({ ...assessHeldoutRow(row, qualitative.rows.get(key(row))), cost: heldoutCost(row), state: row.state,
    handoffs: (row.checkpoints || []).map(cp => ({ stage: cp.stage, outcome: cp.outcome, archiveBytes: cp.archiveBytes, projectionBytes: cp.projectionBytes, archiveEstimatedTokens: cp.archiveEstimatedTokens, projectionEstimatedTokens: cp.projectionEstimatedTokens })),
    memoryReadCount: row.memoryReads?.length || 0 }));
  const assessmentMap = new Map(assessments.map(row => [key(row), row]));
  const methods = [...new Set([...plan.map(job => job.method), ...source.rows.map(row => row.method)])];
  const baselinePlan = plan.filter(job => job.method === 'full'), baselineTasks = new Set(baselinePlan.map(pairKey));
  const groups = methods.map(method => {
    const jobs = plan.filter(job => job.method === method), all = assessments.filter(row => row.method === method), known = all.filter(row => row.quality !== null), ended = all.filter(row => ['completed', 'failed'].includes(row.status));
    const endedComplete = planKnown && jobs.length > 0 && jobs.every(job => ['completed', 'failed'].includes(assessmentMap.get(key(job))?.status));
    const qualityComplete = endedComplete && jobs.every(job => assessmentMap.get(key(job))?.quality !== null && assessmentMap.has(key(job)));
    const costsComplete = endedComplete && jobs.every(job => { const r = assessmentMap.get(key(job)); return r.cost.tokenUsageComplete && r.cost.timeCostComplete; });
    const freshComplete = endedComplete && jobs.every(job => assessmentMap.get(key(job)).cost.fresh);
    const matched = planKnown && baselineTasks.size > 0 && exactSet(new Set(jobs.map(pairKey)), baselineTasks);
    const reasons = [];
    if (!planKnown) reasons.push('unknown-plan');
    if (!matched) reasons.push('task-set-differs-from-full');
    if (!endedComplete) reasons.push('planned-jobs-not-all-ended');
    if (!qualityComplete) reasons.push('quality-unknown-or-unobserved');
    if (!costsComplete) reasons.push('incomplete-token-or-time-cost');
    if (!freshComplete) reasons.push('recovered-trials-not-randomized-fresh-latency');
    const tokens = ended.length && ended.every(r => r.cost.tokenUsageComplete) ? mean(ended.map(r => r.cost.tokens)) : null;
    const timeMs = ended.length && ended.every(r => r.cost.timeCostComplete) ? mean(ended.map(r => r.cost.timeMs)) : null;
    const paired = all.flatMap(row => {
      const baseline = assessments.find(base => base.method === 'full' && base.taskId === row.taskId && base.trial === row.trial);
      if (!baseline) return [];
      return [{ taskId: row.taskId, trial: row.trial, qualityDelta: row.quality !== null && baseline.quality !== null ? row.quality - baseline.quality : null,
        tokenRatio: row.cost.tokens !== null && baseline.cost.tokens > 0 ? row.cost.tokens / baseline.cost.tokens : null,
        timeRatioFresh: row.cost.fresh && baseline.cost.fresh && row.cost.timeCostComplete && baseline.cost.timeCostComplete && baseline.cost.timeMs > 0 ? row.cost.timeMs / baseline.cost.timeMs : null,
        timeRatioCumulative: row.cost.timeCostComplete && baseline.cost.timeCostComplete && baseline.cost.timeMs > 0 ? row.cost.timeMs / baseline.cost.timeMs : null,
        recoveryComparison: row.cost.recovered || baseline.cost.recovered }];
    });
    return { method, planned: jobs.length || null, taskIds: [...new Set(jobs.map(j => j.taskId))], attempted: all.length, ended: ended.length, completed: all.filter(r => r.status === 'completed').length,
      notStarted: jobs.filter(j => !assessmentMap.has(key(j))).length, running: all.filter(r => r.status === 'running').length,
      executionFailures: all.filter(r => r.category === 'execution-failure').length, transportFailures: all.filter(r => r.category === 'transport-failure').length,
      completedContractFailures: all.filter(r => r.category === 'completed-contract-failure').length, evidenceIncomplete: all.filter(r => r.category === 'completed-evidence-incomplete').length,
      knownQualityCount: known.length, success: known.filter(r => r.quality === 1).length, observedQuality: mean(known.map(r => r.quality)), quality: qualityComplete ? mean(all.map(r => r.quality)) : null,
      qualityComplete, endedComplete, matchedTaskSet: matched, costsComplete, freshComplete, frontierExclusionReasons: reasons,
      tokens, timeMs, medianMs: timeMs !== null ? median(ended.map(r => r.cost.timeMs)) : null,
      reportedTokenLowerBoundSum: ended.reduce((sum, r) => sum + r.cost.reportedTokensLowerBound, 0), tokenIncompleteTrials: ended.filter(r => !r.cost.tokenUsageComplete).length,
      recoveredTrials: all.filter(r => r.cost.recovered).length, freshTimeMs: freshComplete ? timeMs : null,
      summaryMs: mean(ended.map(r => r.cost.summaryMsFromCalls)), workMs: mean(ended.map(r => r.cost.workMsFromCalls)), memoryReads: mean(ended.map(r => r.memoryReadCount)),
      unknownCompleteLedgerRewriteProof: ended.filter(r => r.initializationRewriteProof === 'unknown').length,
      handoffCounts: Object.fromEntries(['full', 'compressed', 'fullFallback'].map(outcome => [outcome, all.flatMap(r => r.handoffs).filter(cp => cp.outcome === outcome).length])), paired };
  });
  // A baseline-only frontier must not make an unmatched experimental plan look
  // comparable. Pending/recovered outcomes remain separate from plan validity.
  const planSetsCompatible = planKnown && baselineTasks.size > 0 && groups.every(group => group.matchedTaskSet);
  const baseline = groups.find(group => group.method === 'full'), comparable = planSetsCompatible && baseline?.frontierExclusionReasons.length === 0 ? groups.filter(group => group.frontierExclusionReasons.length === 0) : [];
  const frontier = heldoutPareto(comparable), qualityPreserving = heldoutPareto(comparable.filter(group => group.quality >= baseline.quality));
  return { schema: 'ide-memory-heldout-analysis/v1', source: sourcePath, sourceSha256, sourceVersion: source.version, manifest: source.manifest, model: source.model, routeFingerprint: source.route,
    updatedAt: new Date().toISOString(), qualitativeAudit: { status: qualitative.status, reasons: qualitative.reasons, acceptedRows: qualitative.rows.size, evaluationCostExcludedFromTreatment: true }, planKnown, planSetsCompatible, planned: planKnown ? plan.length : null, total: source.rows.length, notStarted: plan.filter(job => !rowsByKey.has(key(job))).length,
    taskIds: [...new Set(plan.map(job => job.taskId))], groups, assessments,
    paretoFreshCompleteOnly: frontier.map(group => group.method), paretoNoObservedQualityLoss: qualityPreserving.map(group => group.method),
    qualityEquivalenceBoundary: 'No observed quality loss on these matched planned work tasks, not statistical equivalence or proof of long-window generalization. Evidence-incomplete reports remain unknown, execution failures remain in the denominator, transport failures do not measure task quality.',
    costBoundary: 'Strict frontier requires complete usage, ended matched plan, known artifact/dynamic/runtime/report evidence and fresh trials. Cumulative resumed costs remain diagnostics, never mixed into randomized fresh latency. Compaction fullFallback is legal and still incurs its summary costs.',
    initializationBoundary: 'Final ledger bytes and visible write/exec observations support observable contract. Unknown complete no-rewrite proof is explicitly retained, never invented as true.',
    evidenceBoundary: 'Uses persisted inline audits, no source reread or model calls. Valid m IDs do not prove semantic source support. Global file hashes do not prove resident daemon source version; short work histories and fixed global inputs remain confounds.' };
}

export function analyzeHeldoutText(sourceText, { expectedSourceSha256, sourcePath, qualitativeAudit } = {}) {
  const sha256 = hash(sourceText);
  if (expectedSourceSha256 && sha256 !== expectedSourceSha256) throw Error('Source snapshot sha256 differs; stale analysis rejected');
  return analyzeHeldout(JSON.parse(sourceText), { sourceSha256: sha256, sourcePath, qualitativeAudit });
}
if (process.argv[1] === import.meta.filename) {
  const files = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
  if (!files.length) throw Error('Pass a heldout JSON snapshot; no API requests are made');
  for (const file of files) {
    const judgeFile = process.argv.find(arg => arg.startsWith('--judge='))?.slice(8);
    const qualitativeAudit = judgeFile ? JSON.parse(await readFile(judgeFile, 'utf8')) : undefined;
    const sourceText = await readFile(file, 'utf8'), result = analyzeHeldoutText(sourceText, { sourcePath: path.resolve(file), expectedSourceSha256: process.argv.find(arg => arg.startsWith('--source-sha256='))?.slice(16), qualitativeAudit });
    const output = file.replace(/\.json$/, judgeFile ? '.heldout-qualified-analysis.json' : '.heldout-analysis.json');
    if (output === file) throw Error('Input must end .json; never overwrite experiment input');
    await writeFile(output, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify({ output, sourceSha256: result.sourceSha256, planned: result.planned, ended: result.groups.reduce((sum, g) => sum + g.ended, 0), frontiers: result.paretoNoObservedQualityLoss }));
  }
}
