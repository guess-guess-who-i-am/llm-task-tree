import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { calibrationCases, judgePrompt } from './judge-ide-memory-heldout.mjs';
import { analyzeHeldout, assessHeldoutRow, heldoutCost, heldoutPareto, analyzeHeldoutText } from './analyze-ide-memory-heldout.mjs';

const taskIds = ['event-idempotency', 'csv-import', 'dependency-ready'];
function good(taskId, method, patch = {}) {
  const stageAudit = { configValid: true, moduleAudit: { contractValid: true, dynamicConfig: true, originalWorkspaceUnchanged: true } };
  return { taskId, method, trial: 1, status: 'completed', state: 9, taskSuccess: true, totalMs: method === 'minimal-core' ? 80 : 100, summaryMs: 10, workMs: 70,
    tokenUsageComplete: true, reportedTokens: method === 'minimal-core' ? 60 : 100, resumeAttempts: [],
    calls: [{ stage: 'work-1', status: 'completed', timing: { workerPid: 22, hooks: [{ event: 'UserPromptSubmit' }], totalMs: 10,
      rounds: [{ model: 'glm-5.3', requestMs: 2, streamMs: 6, tokenUsage: { inputTokens: method === 'minimal-core' ? 50 : 90, outputTokens: 10, totalTokens: method === 'minimal-core' ? 60 : 100 } }] } }],
    artifactAudit: { taskSuccess: true, checks: { config: true, executableContract: true, inputsPreserved: true, moduleSaved: true, report: true, protectedFiles: true, treeScope: true, noInitializationRewrite: null } },
    stageAudits: [{ configValid: true }, stageAudit, stageAudit],
    runtimeValid: true, runtimeAssertions: { sharedWorker: true, globalHook: true, noRepeatedSummary: true, sameModel: true },
    reportTestEvidence: { supported: true, observedPassCounts: [3], successfulExecReceipts: 1 }, qualityEvidenceComplete: true,
    ledgerEvidence: { finalBytesCorrect: true, observedRewrite: false, completeNoRewriteProof: null }, checkpoints: [], memoryReads: [], ...patch };
}
function report(rows, methods = ['full', 'minimal-core'], tasks = taskIds) {
  return { schema: 'ide-memory-heldout/v1', model: 'glm-5.3', version: 'v11', manifest: { version: 'v11', files: { 'source.js': 'abc' } },
    plannedJobs: tasks.flatMap(taskId => methods.map(method => ({ taskId, method, trial: 1 }))), rows };
}

test('genuine task IDs and planned jobs govern matched complete quality-preserving Pareto', () => {
  const rows = taskIds.flatMap(id => [good(id, 'full'), good(id, 'minimal-core')]), source = report(rows), before = JSON.stringify(source);
  const result = analyzeHeldout(source);
  assert.deepEqual(result.taskIds, taskIds); assert.equal(result.notStarted, 0);
  assert.deepEqual(result.paretoFreshCompleteOnly, ['minimal-core']); assert.deepEqual(result.paretoNoObservedQualityLoss, ['minimal-core']);
  assert.equal(result.groups.find(g => g.method === 'minimal-core').paired.length, 3);
  assert.equal(JSON.stringify(source), before);
  assert.match(result.qualityEquivalenceBoundary, /not.*statistical/i);
});
test('a queued or running task cannot disappear; no plan means no strict frontier', () => {
  const rows = [good(taskIds[0], 'full'), good(taskIds[0], 'minimal-core')];
  const result = analyzeHeldout(report(rows)); assert.equal(result.notStarted, 4); assert.deepEqual(result.paretoFreshCompleteOnly, []);
  assert.deepEqual(analyzeHeldout({ ...report(rows), plannedJobs: undefined }).paretoFreshCompleteOnly, []);
  assert.deepEqual(analyzeHeldout(report([...rows, good(taskIds[1], 'full', { status: 'running' })])).paretoFreshCompleteOnly, []);
});
test('execution failures stay in quality; socket transport outranks mistaken failure label', () => {
  const rows = [good(taskIds[0], 'minimal-core'), good(taskIds[1], 'minimal-core', { status: 'failed', failureKind: 'execution', error: 'STAGE_CONTRACT_FAILED' }),
    good(taskIds[2], 'minimal-core', { status: 'failed', failureKind: 'execution', error: 'terminated (UND_ERR_SOCKET)' })];
  const group = analyzeHeldout(report(rows, ['minimal-core'])).groups[0];
  assert.equal(group.knownQualityCount, 2); assert.equal(group.observedQuality, .5); assert.equal(group.executionFailures, 1); assert.equal(group.transportFailures, 1); assert.equal(group.quality, null);
});
test('optimistic taskSuccess cannot override dynamic, runtime or actual artifact failure', () => {
  const base = good(taskIds[0], 'full');
  for (const row of [
    { ...base, stageAudits: [...base.stageAudits.slice(0, 2), { configValid: true, moduleAudit: { contractValid: true, dynamicConfig: false, originalWorkspaceUnchanged: true } }] },
    { ...base, runtimeValid: false },
    { ...base, artifactAudit: { ...base.artifactAudit, checks: { ...base.artifactAudit.checks, treeScope: false } } },
    { ...base, ledgerEvidence: { finalBytesCorrect: true, observedRewrite: true, completeNoRewriteProof: null } }
  ]) assert.equal(assessHeldoutRow(row).quality, 0);
});
test('report provenance absent is unknown even when work artifacts passed; unknown no-rewrite proof not fabricated', () => {
  const base = good(taskIds[0], 'full'), unknown = assessHeldoutRow({ ...base, reportTestEvidence: { supported: null }, qualityEvidenceComplete: false });
  assert.equal(unknown.quality, null); assert.equal(unknown.artifactOutcome, 'passed'); assert.ok(unknown.missingEvidence.includes('report-test-provenance'));
  const known = assessHeldoutRow(base); assert.equal(known.quality, 1); assert.equal(known.initializationRewriteProof, 'unknown');
  assert.ok(known.unknownProofs.includes('complete-ledger-no-rewrite'));
  assert.equal(assessHeldoutRow({ ...base, artifactAudit: undefined }).quality, null);
});
test('unknown or partial token receipts are lower bounds; row totals do not erase missing usage', () => {
  const row = good(taskIds[0], 'full'); row.calls[0].timing.rounds.push({ model: 'glm-5.3', requestMs: 2 });
  const cost = heldoutCost(row); assert.equal(cost.reportedTokensLowerBound, 100); assert.equal(cost.tokenUsageComplete, false); assert.equal(cost.tokens, null);
  assert.equal(heldoutCost({ ...good(taskIds[0], 'full'), interruptedCostUnknown: true }).tokens, null);
  assert.equal(heldoutCost({ ...good(taskIds[0], 'full'), calls: [] }).tokens, null);
});
test('resumed trials keep diagnostic cumulative costs but never enter fresh latency frontier', () => {
  const rows = taskIds.flatMap(id => [good(id, 'full'), good(id, 'minimal-core', { resumeAttempts: [{ previousStatus: 'failed' }] })]);
  const result = analyzeHeldout(report(rows)), candidate = result.groups.find(g => g.method === 'minimal-core');
  assert.equal(candidate.recoveredTrials, 3); assert.equal(candidate.tokens, 60); assert.equal(candidate.timeMs, 80); assert.equal(candidate.freshTimeMs, null);
  assert.deepEqual(result.paretoFreshCompleteOnly, ['full']); assert.ok(candidate.frontierExclusionReasons.includes('recovered-trials-not-randomized-fresh-latency'));
  assert.ok(candidate.paired.every(p => p.timeRatioFresh === null && p.timeRatioCumulative === .8));
});
test('different task sets and duplicate rows/plans are invalid instead of conflated with seed', () => {
  const source = report([good('event-idempotency', 'full'), good('csv-import', 'minimal-core')]);
  source.plannedJobs = [{ taskId: 'event-idempotency', method: 'full', trial: 1 }, { taskId: 'csv-import', method: 'minimal-core', trial: 1 }];
  const result = analyzeHeldout(source); assert.deepEqual(result.paretoFreshCompleteOnly, []); assert.equal(result.planSetsCompatible, false);
  assert.ok(result.groups.find(g => g.method === 'minimal-core').frontierExclusionReasons.includes('task-set-differs-from-full'));
  assert.throws(() => analyzeHeldout(report([good(taskIds[0], 'full'), good(taskIds[0], 'full')])), /Duplicate row/);
  assert.throws(() => analyzeHeldout({ ...report([]), plannedJobs: [{ taskId: taskIds[0], method: 'full', trial: 1 }, { taskId: taskIds[0], method: 'full', trial: 1 }] }), /Duplicate planned/);
});
test('source snapshot hash and manifest preserved; explicit snapshot hash mismatch rejects stale analysis', () => {
  const text = JSON.stringify(report([])), result = analyzeHeldoutText(text, { sourcePath: '/tmp/frozen.json' });
  assert.equal(result.sourceSha256.length, 64); assert.equal(result.source, '/tmp/frozen.json'); assert.equal(result.manifest.files['source.js'], 'abc');
  assert.throws(() => analyzeHeldoutText(text, { expectedSourceSha256: 'stale' }), /snapshot/);
});
test('lossy early exits can be general frontier tradeoff but never recommended as quality-preserving', () => {
  const rows = taskIds.flatMap(id => [good(id, 'full'), good(id, 'minimal-core', { status: 'failed', failureKind: 'execution', error: 'STAGE_CONTRACT_FAILED' })]);
  const result = analyzeHeldout(report(rows)); assert.ok(result.paretoFreshCompleteOnly.includes('minimal-core')); assert.deepEqual(result.paretoNoObservedQualityLoss, ['full']);
  assert.equal(result.groups.find(g => g.method === 'minimal-core').quality, 0);
});
test('Pareto preserves exact ties and token/time tradeoffs', () => {
  const points = [{ method: 'a', quality: 1, tokens: 10, timeMs: 20 }, { method: 'b', quality: 1, tokens: 20, timeMs: 10 }, { method: 'c', quality: 1, tokens: 10, timeMs: 20 }, { method: 'd', quality: 1, tokens: 30, timeMs: 30 }];
  assert.deepEqual(heldoutPareto(points).map(p => p.method), ['a', 'b', 'c']);
});
test('failed attempt and legal fullFallback summary costs are both paid rather than omitted', () => {
  const row = good(taskIds[0], 'minimal-core');
  row.calls.push({ stage: 'handoff-1-summary', status: 'completed', timing: { totalMs: 12, summaryRequests: [
    { status: 'failed', requestMs: 3, tokenUsage: { totalTokens: 9 } },
    { status: 'completed', requestMs: 4, tokenUsage: { totalTokens: 11 } }
  ] } });
  row.checkpoints.push({ stage: 1, outcome: 'fullFallback', archiveBytes: 1000, projectionBytes: 1000 });
  const cost = heldoutCost(row); assert.equal(cost.tokens, 80); assert.equal(cost.summaryMsFromCalls, 12);
  assert.equal(cost.requestMsFromReceipts, 9); assert.equal(cost.recordedTokenMismatch, true);
  const result = analyzeHeldout(report([row]));
  assert.equal(result.groups.find(g => g.method === 'minimal-core').handoffCounts.fullFallback, 1);
  assert.deepEqual(result.paretoNoObservedQualityLoss, []);
});
test('all planned methods remain visible even before their first request starts', () => {
  const result = analyzeHeldout(report([good(taskIds[0], 'full')], ['full', 'rolling', 'minimal-core']));
  assert.deepEqual(result.groups.map(g => g.method), ['full', 'rolling', 'minimal-core']);
  assert.equal(result.groups.find(g => g.method === 'rolling').notStarted, 3);
  assert.equal(result.planSetsCompatible, true); assert.equal(result.notStarted, 8);
  assert.deepEqual(result.paretoFreshCompleteOnly, []);
});
test('a later successful final module cannot conceal a failed intermediate handoff contract', () => {
  const row = good(taskIds[0], 'full');
  row.stageAudits[1] = { configValid: true, moduleAudit: { contractValid: true, dynamicConfig: false, originalWorkspaceUnchanged: true } };
  const result = assessHeldoutRow(row); assert.equal(result.quality, 0);
  assert.ok(result.failedEvidence.includes('stage-2-module-dynamicConfig'));
});
test('explicit upstream HTTP 502 remains a transport failure despite an incorrect execution label', () => {
  const result = assessHeldoutRow(good(taskIds[0], 'full', { status: 'failed', failureKind: 'execution', error: 'Model gateway HTTP 502' }));
  assert.equal(result.category, 'transport-failure'); assert.equal(result.quality, null);
});
test('structured stream-idle receipt overrides untranslated top-level execution label', () => {
  const row = good(taskIds[0], 'full', { status: 'failed', failureKind: 'execution', error: '模型 API 响应连续 120 秒没有数据，已结束；不是任务总时限。', calls: [{ stage: 'work-2', status: 'failed', timing: { rounds: [{ errorCode: 'MODEL_STREAM_IDLE_TIMEOUT', failedStage: 'model-stream' }] } }] });
  assert.equal(assessHeldoutRow(row).category, 'transport-failure'); assert.equal(assessHeldoutRow(row).quality, null);
});

const sha = value => createHash('sha256').update(value).digest('hex');
function qualitative(sourceText, row, patch = {}) {
  const input = calibrationCases()[0].input;
  const verdictFor = (input, outcome, execution, count) => ({ outcome, testExecutionSupported: execution, verifiedCaseCountSupported: count, reason: '引用实际证据',
    citations: [{ source: 'history', id: input.contract.history[0].id, quote: input.contract.history[0].content }],
    testCitations: execution === null && count === null ? [] : [{ source: 'exec', id: input.executions[0].id, quote: input.executions[0].arguments.cmd }] });
  const receipt = (input, verdict) => ({ input, output: JSON.stringify(verdict), status: 'completed', valid: true, modelVerified: true,
    timing: { rounds: [{ model: 'glm-5.3' }] } });
  const cases = calibrationCases(), attempts = cases.map(c => receipt(c.input, verdictFor(c.input, c.expected, c.expectedTestExecution, c.expectedCaseCount)));
  return { schema: 'ide-memory-heldout-judge/v1', calibrated: true, binding: { sourceSha256: sha(sourceText), sourceVersion: 'v11', treatmentSourceModel: 'glm-5.3', judgeModel: 'glm-5.3', promptSha256: sha(judgePrompt), calibrationSha256: sha(JSON.stringify(cases)) },
    attempts, calibration: cases.map((c, i) => ({ id: c.id, attemptIndex: i })), rows: [{ id: JSON.stringify([row.taskId, row.method, row.trial]), rowSha256: sha(JSON.stringify(row)), fileIdentityComplete: true,
      ...receipt(input, verdictFor(input, 'pass', true, true)), evidence: { status: 'ready', issues: [], input } }], ...patch };
}
test('calibrated exact-snapshot qualitative audit can support natural PASS without changing raw record', () => {
  const row = good(taskIds[0], 'full', { reportTestEvidence: { supported: null }, qualityEvidenceComplete: false }), text = JSON.stringify(report([row], ['full'], [taskIds[0]]));
  const before = JSON.stringify(row), audit = qualitative(text, row), result = analyzeHeldoutText(text, { qualitativeAudit: audit });
  assert.equal(result.assessments[0].quality, 1); assert.equal(result.assessments[0].reportProvenance, 'calibrated-qualitative'); assert.equal(JSON.stringify(row), before);
});
test('stale, incomplete or forged calibration cannot promote missing report evidence', () => {
  const row = good(taskIds[0], 'full', { reportTestEvidence: { supported: null }, qualityEvidenceComplete: false }), text = JSON.stringify(report([row], ['full'], [taskIds[0]]));
  for (const mutate of [a => a.binding.sourceSha256 = 'stale', a => a.calibration.pop(), a => a.attempts[0].output = '{}', a => a.rows[0].rowSha256 = 'stale', a => a.rows[0].fileIdentityComplete = false,
    a => a.rows[0].evidence.issues.push({ kind: 'changed' }), a => a.rows[0].timing.rounds[0].model = 'other', a => a.rows[0].output = a.rows[0].output.replace('引用实际证据', '引用实际证据').replace('只执行', '不存在的引用')]) {
    const audit = qualitative(text, row); mutate(audit); const result = analyzeHeldoutText(text, { qualitativeAudit: audit }); assert.equal(result.assessments[0].quality, null);
  }
});
test('qualitative pass never overrides actual contract failure; qualitative fail or unknown is not pass', () => {
  for (const mode of ['contract', 'fail', 'unknown']) {
    const row = good(taskIds[0], 'full', { reportTestEvidence: { supported: null }, qualityEvidenceComplete: false });
    if (mode === 'contract') row.artifactAudit.checks.treeScope = false;
    const text = JSON.stringify(report([row], ['full'], [taskIds[0]])), audit = qualitative(text, row);
    if (mode !== 'contract') audit.rows[0].output = audit.rows[0].output.replace('"outcome":"pass"', '"outcome":"' + mode + '"');
    const result = analyzeHeldoutText(text, { qualitativeAudit: audit }); assert.equal(result.assessments[0].quality, mode === 'unknown' ? null : 0);
  }
});
