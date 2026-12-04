// Additive analysis: never rewrite historical scores or trim source material.
import { createHash } from 'node:crypto';
import { parseTreeNodeFields, inspectTreeMarkdown } from '../server/tree-quality.js';
import { branchMemory } from './ide-tree-memory.mjs';

export const sha256 = text => createHash('sha256').update(text).digest('hex');

export function treeDelivery(mainMarkdown, branchMarkdown, spec) {
  const main = parseTreeNodeFields(mainMarkdown);
  const branch = branchMemory(branchMarkdown);
  return {
    schema: 'tree-context-snapshot/v1',
    scope: { target: spec.target, treeFile: spec.treeFile, writableNodes: branch.map(n => n.id) },
    // A folded index is an address, not another copy of the branch's state.
    root: main.find(n => n.id === 'ROOT'),
    indexes: main.filter(n => n.id !== 'ROOT').map(n => ({ id: n.id, title: n.title,
      folded: n.fields.Folded, subtreeFile: n.fields.SubtreeFile })),
    branch, version: sha256(branchMarkdown)
  };
}

export function qualityAxes(row, quality = row.artifactAudit?.memoryQuality) {
  const checks = row.artifactAudit?.checks || {};
  const required = ['config', 'executableContract', 'inputsPreserved', 'moduleSaved', 'report', 'protectedFiles', 'treeScope', 'memoryScope'];
  const finished = row.status === 'completed';
  const functionKnown = finished && required.every(k => typeof checks[k] === 'boolean')
    && typeof row.stageAudits?.at(-1)?.moduleAudit?.dynamicConfig === 'boolean'
    && typeof row.ledgerEvidence?.observedRewrite === 'boolean'
    && Object.keys(row.runtimeAssertions || {}).length > 0;
  return {
    functionalSuccess: functionKnown ? required.every(k => checks[k])
      && row.stageAudits.at(-1).moduleAudit.dynamicConfig
      && !row.ledgerEvidence.observedRewrite && Object.values(row.runtimeAssertions).every(v => v === true) : null,
    totalLimit: quality ? { bytes: quality.bytes, exceeded: quality.violations.some(v => v.code === 'TREE_TOTAL_BYTES'),
      violations: quality.violations.filter(v => v.code === 'TREE_TOTAL_BYTES') } : null,
    fieldRules: quality ? quality.violations.filter(v => v.code === 'FIELD_BUDGET') : null,
    writingRules: quality ? quality.violations.filter(v => !['FIELD_BUDGET', 'TREE_TOTAL_BYTES'].includes(v.code)) : null,
    // Non-empty fields / short lines are not measurements of these constructs.
    readability: null, semanticDeduplication: null, memorySufficiency: null,
    testCountProvenance: row.reportTestEvidence?.supported ?? null,
    cost: { milliseconds: row.totalMs ?? null, reportedTokens: row.reportedTokens ?? null,
      tokenUsageComplete: row.tokenUsageComplete === true, resumed: !!row.resumeAttempts?.length },
    legacyTaskSuccess: row.taskSuccess ?? null,
    completeNoInitializationRewriteProof: row.ledgerEvidence?.completeNoRewriteProof ?? null
  };
}

export function analyzeTreeStudy(sourceText) {
  const source = JSON.parse(sourceText);
  if (!['ide-tree-memory/v1', 'ide-tree-memory/v2'].includes(source.schema)) throw Error('Unsupported tree study');
  const rows = source.rows.map(row => ({ taskId: row.taskId, method: row.method, trial: row.trial ?? 1,
    status: row.status, failureKind: row.failureKind, axes: qualityAxes(row) }));
  const pairs = [];
  for (const baseline of rows.filter(r => r.method === 'full')) {
    for (const candidate of rows.filter(r => r.taskId === baseline.taskId && r.trial === baseline.trial && r.method !== 'full')) {
      const complete = [baseline, candidate].every(r => r.axes.functionalSuccess === true
        && r.axes.cost.tokenUsageComplete && !r.axes.cost.resumed && r.axes.cost.milliseconds > 0 && r.axes.cost.reportedTokens > 0);
      pairs.push({ taskId: baseline.taskId, method: candidate.method, comparableFreshFunctionalPair: complete,
        timeRatio: complete ? candidate.axes.cost.milliseconds / baseline.axes.cost.milliseconds : null,
        tokenRatio: complete ? candidate.axes.cost.reportedTokens / baseline.axes.cost.reportedTokens : null,
        allQualityAxesVerified: false });
    }
  }
  return { schema: 'tree-memory-axis-audit/v1', sourceSha256: sha256(sourceText), sourceVersion: source.version,
    checkedAt: new Date().toISOString(), rows, pairs,
    limitation: 'Functional success, total size, field rules and qualitative memory criteria are separate. Missing qualitative evidence remains unknown; no Pareto winner or noninferiority claim. Resumed/lower-bound costs are not fresh paired results.' };
}

export function inspectMemory(markdown, { maxBytes = 0 } = {}) {
  return inspectTreeMarkdown(markdown, { maxBytes });
}
