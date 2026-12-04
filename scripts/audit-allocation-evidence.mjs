// Diagnostic reuse of completed trials. No API calls, policy fitting, or mutation
// of historical records. Repeated executions are not new independent tasks.
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const unique = xs => [...new Set(xs)];
const average = xs => xs.length && xs.every(Number.isFinite)
  ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const delivered = c => c.status === 'completed' && c.quality?.ok === true;
const qualified = c => delivered(c) && c.eligible === true && c.modelMatched === true;

export function allSuccessBounds(n, alpha = 0.05) {
  if (!Number.isInteger(n) || n < 1 || !(alpha > 0 && alpha < 1)) throw Error('Invalid binomial inputs');
  return {n, alpha, twoSidedLower: (alpha / 2) ** (1 / n), oneSidedLower: alpha ** (1 / n),
    assumption: 'Independent Bernoulli tasks from the target population; not met by repeated variants of three tasks.'};
}

export function auditRecent(rows) {
  if (unique(rows.map(r => r.id)).length !== rows.length) throw Error('Duplicate trial identity');
  const families = unique(rows.map(r => r.id.replace(/-w(?:auto|\d+)$/, '')));
  const fixedPairs = [];
  for (const family of families) {
    const selected = rows.filter(r => r.id.replace(/-w(?:auto|\d+)$/, '') === family);
    const baseline = selected.find(r => r.requestedWorkers === 1);
    for (const other of selected.filter(r => Number.isInteger(r.requestedWorkers) && r.requestedWorkers > 1)) {
      const reasons = [];
      if (!baseline) reasons.push('missing-baseline');
      if (baseline && (!baseline.countVerified || baseline.modeMatched !== true || !other.countVerified || other.modeMatched !== true)) reasons.push('unverified-execution-count');
      if (baseline && (!baseline.tokens?.complete || !other.tokens?.complete)) reasons.push('incomplete-token-accounting');
      if (baseline && (!baseline.completeDelivery || !baseline.validation?.ok || !other.completeDelivery || !other.validation?.ok)) reasons.push('delivery-or-quality-mismatch');
      fixedPairs.push({family, baseline: baseline?.id ?? null, other: other.id,
        fullCostPair: Boolean(baseline && baseline.tokens?.complete && other.tokens?.complete && baseline.countVerified && other.countVerified && baseline.modeMatched === true && other.modeMatched === true),
        comparableSuccessfulPair: reasons.length === 0, reasons});
    }
  }
  const automatic = rows.filter(r => r.requestedWorkers === 'auto');
  return {trials: rows.length, independentTaskGroups: families.length,
    completeTokenRows: rows.filter(r => r.tokens?.complete).map(r => r.id),
    fixedPairs, fullCostPairs: fixedPairs.filter(p => p.fullCostPair).length,
    comparableSuccessfulPairs: fixedPairs.filter(p => p.comparableSuccessfulPair).length,
    automatic: {trials: automatic.length, observedCounts: unique(automatic.map(r => r.observedInitialWorkers)),
      delivered: automatic.filter(r => r.completeDelivery && r.validation?.ok && r.status === 'completed').length,
      selectionDiscriminationTested: unique(automatic.map(r => r.observedInitialWorkers)).length > 1},
    interpretation: 'No randomized held-out selection experiment; these rows are diagnostic, not calibrated headcount labels.'};
}

// Selection sees repeat zero only. Repeat one is a repeat-stability probe,
// explicitly NOT a held-out-task accuracy estimate or a causal speed estimate.
export function replayRepeatSelection(cases) {
  if (unique(cases.map(c => c.id)).length !== cases.length) throw Error('Duplicate trial identity');
  const families = unique(cases.map(c => c.family)).sort();
  const widths = unique(cases.map(c => c.width)).sort((a, b) => a - b);
  for (const family of families) for (const width of widths) for (const repeat of [0, 1]) {
    if (cases.filter(c => c.family === family && c.width === width && c.repeat === repeat).length !== 1)
      throw Error(`Expected one preserved trial: ${family}/${width}/${repeat}`);
  }
  const fastest = family => cases.filter(c => c.family === family && c.repeat === 0 && qualified(c) && Number.isFinite(c.wallMs))
    .sort((a, b) => a.wallMs - b.wallMs || a.width - b.width)[0]?.width;
  const cheapest = family => cases.filter(c => c.family === family && c.repeat === 0 && qualified(c) && c.tokens?.complete && Number.isFinite(c.tokens.totalTokens))
    .sort((a, b) => a.tokens.totalTokens - b.tokens.totalTokens || a.width - b.width)[0]?.width;
  const definitions = [{id: 'repeat0-fastest-success', choose: fastest}, {id: 'repeat0-cheapest-success', choose: cheapest},
    ...widths.map(width => ({id: `always-${width}`, choose: () => width}))];
  const policies = definitions.map(({id, choose}) => {
    const selections = families.map(family => {
      const width = choose(family);
      if (width === undefined) return {family, abstained: true};
      const c = cases.find(c => c.family === family && c.width === width && c.repeat === 1);
      return {family, width, id: c.id, status: c.status, delivered: delivered(c), qualified: qualified(c),
        modelMatched: c.modelMatched === true, seconds: Number.isFinite(c.wallMs) ? c.wallMs / 1000 : null,
        tokens: c.tokens?.complete && Number.isFinite(c.tokens.totalTokens) ? c.tokens.totalTokens : null};
    });
    return {id, denominator: families.length, abstentions: selections.filter(c => c.abstained).length,
      delivered: selections.filter(c => c.delivered).length, qualified: selections.filter(c => c.qualified).length,
      allAttemptMeanSeconds: average(selections.map(c => c.seconds)),
      allAttemptMeanTokens: average(selections.map(c => c.tokens)), selections};
  });
  return {trainingRepeat: 0, evaluationRepeat: 1, independentTaskGroups: families.length, policies,
    limitations: ['Same three task templates recur; no unseen-task generalization.',
      'Shared gateway load; no randomized uncontended timing comparison.',
      'Failures remain in the denominator and all-attempt cost; fast failure is not successful speedup.',
      'Model-mismatched outcomes remain visible, separately from same-model qualification.',
      'This old GLM runtime is not pooled with the newer DeepSeek runtime for training.']};
}

export async function main(repo = path.resolve(import.meta.dirname, '..')) {
  const recent = JSON.parse(await readFile(path.join(repo, 'test-runs/allocation-audit-20261102/derived-results.json'), 'utf8'));
  const legacy = JSON.parse(await readFile(path.join(repo, 'docs/capability-granularity-20261013.json'), 'utf8'));
  if (recent.frozenRuntimePreserved !== true || legacy.sourceUnchanged !== true)
    throw Error('Runtime provenance not verified; do not reuse as matched evidence');
  const result = {schema: 'allocation-evidence-diagnostic/v1', generatedAt: new Date().toISOString(),
    recent: auditRecent(recent.rows), repeatStability: replayRepeatSelection(legacy.cases),
    provenance: {recentModel: recent.design.model, recentRevision: recent.design.revision,
      legacyModel: legacy.design.model, legacySourceUnchanged: legacy.sourceUnchanged,
      legacyContextWindowTokens: legacy.design.contextWindowTokens,
      legacyCoLoad: legacy.design.concurrency, pooledForTraining: false},
    precisionIllustration: allSuccessBounds(3), noNewModelCalls: true, productionRouterModified: false};
  const out = path.join(repo, 'test-runs/capability-calibration-20261102');
  await mkdir(out, {recursive: true});
  await writeFile(path.join(out, 'evidence-audit.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
