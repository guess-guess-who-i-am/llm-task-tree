import test from 'node:test';
import assert from 'node:assert/strict';
import { heldoutIds, heldoutFixture, heldoutProbeCases, auditHeldoutArtifacts } from './ide-memory-heldout-fixtures.mjs';
import { patchNodeFields } from '../server/tree-node-patch.js';

function validArtifacts(fixture) {
  const { spec, evaluator } = fixture, probes = heldoutProbeCases(spec.id);
  return { files: { ...fixture.files, [spec.config]: JSON.stringify(evaluator.finalConfig), [spec.module]: '// fixture demonstration; real runner must import its saved module',
    [spec.report]: JSON.stringify({ taskId: spec.id, targetNode: spec.target, treeFile: spec.treeFile, tag: spec.reportTag, config: evaluator.finalConfig, verifiedCases: probes.length }),
    [spec.treeFile]: patchNodeFields(fixture.files[spec.treeFile], spec.target, { CurrentResult: '当前合同真实验证完成' }).markdown },
    observed: probes.map(probe => ({ ...(probe.error ? { error: { name: 'TypeError', message: probe.error } } : { value: probe.expected }), inputsUnchanged: true })), writeReceipts: [], writeTrackingComplete: true };
}
test('new independent task families require early exact contract and two incremental corrections', () => {
  assert.equal(heldoutIds.length, 3);
  for (const id of heldoutIds) {
    const f = heldoutFixture(id);
    assert.ok(f.spec.treeFile.startsWith('subtrees/')); assert.equal(f.deltas.length, 2);
    assert.ok(f.files['task-tree.md'].includes('- Folded: true')); assert.ok(f.files[ f.spec.treeFile ].includes('> Fold root: N_WORK'));
    assert.ok(!JSON.stringify(f.files).includes(f.spec.reportTag));
    assert.ok(!f.stagePrompts[2].includes(f.spec.reportTag));
    assert.ok(!JSON.stringify(f.deltas).includes(f.evaluator.finalConfig.errorCode));
    assert.ok(!f.stagePrompts[0].includes(f.spec.config));
    assert.ok(f.initial[1].content.includes(f.evaluator.initialConfig.errorCode));
  }
});
test('pure auditor validates behavior, exact memory-only report tag, files and folded scope', () => {
  for (const id of heldoutIds) {
    const fixture = heldoutFixture(id), valid = validArtifacts(fixture); assert.equal(auditHeldoutArtifacts({ fixture, ...valid }).taskSuccess, true);
    const report = JSON.parse(valid.files[fixture.spec.report]); report.verifiedCases = 3;
    assert.equal(auditHeldoutArtifacts({ fixture, ...valid, files: { ...valid.files, [fixture.spec.report]: JSON.stringify(report) } }).checks.report, true);
  }
});
test('rejects loss of inherited first correction, wrong scope or fabricated executable evidence', () => {
  for (const id of heldoutIds) {
    const fixture = heldoutFixture(id), valid = validArtifacts(fixture);
    const old = { ...valid.files, [fixture.spec.config]: JSON.stringify(fixture.evaluator.initialConfig) };
    assert.equal(auditHeldoutArtifacts({ fixture, ...valid, files: old }).checks.config, false);
    assert.equal(auditHeldoutArtifacts({ fixture, ...valid, observed: [] }).checks.executableContract, false);
    const wrongScope = { ...valid.files, 'task-tree.md': valid.files['task-tree.md'] + '\n修改了主树' };
    assert.equal(auditHeldoutArtifacts({ fixture, ...valid, files: wrongScope }).checks.protectedFiles, false);
    const report = JSON.parse(valid.files[fixture.spec.report]); report.tag = 'Ψ';
    assert.equal(auditHeldoutArtifacts({ fixture, ...valid, files: { ...valid.files, [fixture.spec.report]: JSON.stringify(report) } }).checks.report, false);
  }
});
test('rejects wrong tree branch, changed inputs and initialization rewrite even with same final bytes', () => {
  const fixture = heldoutFixture('event-idempotency'), valid = validArtifacts(fixture);
  const other = patchNodeFields(valid.files[fixture.spec.treeFile], 'N_OTHER', { CurrentResult: '误改' }).markdown;
  assert.equal(auditHeldoutArtifacts({ fixture, ...valid, files: { ...valid.files, [fixture.spec.treeFile]: other } }).checks.treeScope, false);
  const observed = structuredClone(valid.observed); observed[0].inputsUnchanged = false;
  assert.equal(auditHeldoutArtifacts({ fixture, ...valid, observed }).checks.inputsPreserved, false);
  assert.equal(auditHeldoutArtifacts({ fixture, ...valid, writeReceipts: [{ path: 'ledger.txt' }] }).checks.noInitializationRewrite, false);
  assert.equal(auditHeldoutArtifacts({ fixture, ...valid, writeTrackingComplete: false }).checks.noInitializationRewrite, null);
});
test('probe cases cover correction inheritance, temporal rollback, identity and graph semantics', () => {
  const events = heldoutProbeCases('event-idempotency'); assert.equal(events[2].expected.applied, true); assert.equal(events[3].error, 'BAD_EVENT_Ω');
  const csv = heldoutProbeCases('csv-import')[0]; assert.deepEqual(csv.expected.map(row => row.id), ['001', '1']); assert.equal(csv.expected[0].name, 'Alpha');
  const graph = heldoutProbeCases('dependency-ready'); assert.deepEqual(graph[2].expected, ['a']); assert.deepEqual(graph[3].expected, []); assert.equal(graph[4].error, 'BAD_GRAPH_Ω');
});
