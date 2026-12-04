import test from 'node:test';
import assert from 'node:assert/strict';
import { treeFixture, scopedPatch } from './ide-tree-memory.mjs';
import { treeDelivery, qualityAxes, analyzeTreeStudy, inspectMemory } from './tree-memory-quality.mjs';
import { calibrationCases, parseGate, scoreReader, memoryGateCases } from './tree-memory-gate.mjs';
import { auditTreeSnapshot } from './audit-tree-memory.mjs';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('one branch copy, whole fields, root and folded addresses; no literal or semantic deletion', () => {
  const f = treeFixture('csv-import'), text = scopedPatch(f.files[f.spec.treeFile], 'N_CONTRACT', { Notes: '不能合并001和1；保留长约定。'.repeat(50) }).markdown;
  const d = treeDelivery(f.files['task-tree.md'], text, f.spec);
  assert.equal(d.branch.find(n => n.id === 'N_CONTRACT').fields.Notes, '不能合并001和1；保留长约定。'.repeat(50));
  assert.ok(d.root); assert.ok(d.indexes.some(n => n.subtreeFile === f.spec.treeFile));
  assert.equal(JSON.stringify(d).split('当前任务有哪些仍有效的约定？').length - 1, 1);
});

test('functional success is separate from below-total-limit field warnings, missing evidence remains unknown', () => {
  const f = treeFixture('csv-import'), q = inspectMemory(scopedPatch(f.files[f.spec.treeFile], 'N_CONTRACT', { Notes: '约定'.repeat(400) }).markdown, { maxBytes: 12288 });
  const row = { status: 'completed', taskSuccess: false, artifactAudit: { checks: Object.fromEntries(['config','executableContract','inputsPreserved','moduleSaved','report','protectedFiles','treeScope','memoryScope'].map(k => [k,true])) },
    stageAudits: [{ moduleAudit: { dynamicConfig: true } }], ledgerEvidence: { observedRewrite: false }, runtimeAssertions: { sharedWorker: true } };
  const a = qualityAxes(row, q);
  assert.equal(a.functionalSuccess, true); assert.equal(a.totalLimit.exceeded, false);
  assert.ok(a.fieldRules.length); assert.equal(a.memorySufficiency, null); assert.equal(a.readability, null);
  assert.equal(a.legacyTaskSuccess, false); assert.equal(qualityAxes({ status: 'failed' }).functionalSuccess, null);
  row.artifactAudit.checks.config = false; assert.equal(qualityAxes(row, q).functionalSuccess, false);
});

test('analysis never changes original scores or claims missing/resumed pair as a winner', () => {
  const source = { schema: 'ide-tree-memory/v1', version: 'frozen', rows: [{ taskId: 'csv-import', method: 'full', status: 'failed', taskSuccess: false }] };
  const before = JSON.stringify(source), a = analyzeTreeStudy(before);
  assert.equal(JSON.stringify(source), before); assert.equal(a.rows[0].axes.functionalSuccess, null); assert.deepEqual(a.pairs, []);
});

test('calibrated qualitative axes require exact evidence; fabrication and unknown-to-pass rejected', () => {
  const c = calibrationCases().find(c => c.id === 'review-good');
  const value = { axes: Object.fromEntries(['readability','deduplication','currentState'].map(k => [k, { outcome: 'pass', reason: '当前信息分工可读', citations: [{ source: 'tree', id: 'parent', quote: '错误行检查未完成' }] }])) };
  assert.equal(parseGate(JSON.stringify(value), c.input, 'reviewer').valid, true);
  value.axes.readability.citations[0].quote = '不存在的测试已通过';
  assert.equal(parseGate(JSON.stringify(value), c.input, 'reviewer').valid, false);
  const missing = calibrationCases().find(c => c.id === 'reader-missing');
  assert.equal(scoreReader({ ...missing.expected, reportTag: '验收 Ω' }, missing.expected).allRecovered, false);
  assert.equal(scoreReader(missing.expected, missing.expected).allRecovered, true);
});

test('memory probe uses pre-work tree and recent correction; supervisor answers never enter inputs', () => {
  const f = treeFixture('event-idempotency'), archive = [...f.initial, ...f.deltas[0], ...f.deltas[1]], starts = [0,f.initial.length,f.initial.length+f.deltas[0].length];
  const row = { taskId: f.spec.id, status: 'completed', stageStarts: starts,
    checkpoints: [{ stage: 'work-3', archive, treeBefore: f.files[f.spec.treeFile] }], stageAudits: [] };
  const c = memoryGateCases(row);
  assert.ok(!JSON.stringify(c.treeReader).includes(f.spec.reportTag));
  assert.ok(JSON.stringify(c.fullReader).includes(f.spec.reportTag));
  assert.ok(!JSON.stringify(c.treeReader).includes('expected'));
  assert.equal(c.expected.config.allowNegative, false);
});

test('model gates stop on failed calibration and do not score rows or silently turn unknown into pass', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tree-memory-gate-test-'));
  let calls = 0;
  const turn = async options => {
    calls++;
    assert.ok(!options.messages[1].content.includes('"expected"'));
    return { status: 'completed', output: '{}', timing: { totalMs: 1, rounds: [{ model: 'glm-5.3', tokenUsage: { totalTokens: 2 } }] } };
  };
  const sourceText = JSON.stringify({ schema: 'ide-tree-memory/v1', version: 'frozen', rows: [] });
  const out = path.join(dir, 'audit.json'), saved = await auditTreeSnapshot({ sourceText, out, run: true, turn });
  assert.equal(calls, calibrationCases().length); assert.equal(saved.calibrated, false); assert.deepEqual(saved.rows, []);
  assert.equal(JSON.parse(await readFile(out)).cost.reportedTokens, calls * 2);
  await assert.rejects(() => auditTreeSnapshot({ sourceText: sourceText + ' ', out, run: true, turn }), /Frozen audit changed/);
  assert.equal(calls, calibrationCases().length);
});

test('successful offline calibration is cited, costs recorded and snapshot resume skips completed requests', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tree-memory-gate-resume-'));
  let calls = 0;
  const turn = async options => {
    calls++;
    const input = JSON.parse(options.messages[1].content), c = calibrationCases().find(c => JSON.stringify(c.input) === JSON.stringify(input));
    assert.ok(c, 'only the offline calibration fixture reaches mock transport');
    const citation = { source: 'tree', id: input.tree[0].id, quote: input.tree[0].content };
    const value = c.kind === 'reader' ? { ...c.expected, citations: [citation] } : { axes: Object.fromEntries(['readability','deduplication','currentState'].map(k => [k, { outcome: c.expected[k] || 'pass', reason: '离线测试门禁装置', citations: [citation] }])) };
    return { status: 'completed', output: JSON.stringify(value), timing: { totalMs: 1, rounds: [{ model: 'glm-5.3', tokenUsage: { totalTokens: 2 } }] } };
  };
  const options = { sourceText: JSON.stringify({ schema: 'ide-tree-memory/v1', version: 'frozen', rows: [] }), out: path.join(dir, 'audit.json'), run: true, turn };
  assert.equal((await auditTreeSnapshot(options)).calibrated, true);
  assert.equal((await auditTreeSnapshot(options)).calibrated, true);
  assert.equal(calls, calibrationCases().length);
});

test('transport failures retain their real error instead of masquerading as malformed model JSON', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tree-memory-gate-transport-'));
  const saved = await auditTreeSnapshot({ sourceText: JSON.stringify({ schema: 'ide-tree-memory/v1', version: 'frozen', rows: [] }),
    out: path.join(dir, 'audit.json'), run: true,
    turn: async () => ({ status: 'failed', output: '', error: { message: '连接失败UND_ERR_CONNECT_TIMEOUT' },
      timing: { totalMs: 1, rounds: [{ model: 'glm-5.3', errorCode: 'UND_ERR_CONNECT_TIMEOUT' }] } }) });
  assert.ok(saved.attempts.every(a => a.error === '连接失败UND_ERR_CONNECT_TIMEOUT'));
  assert.equal(saved.calibrated, false); assert.equal(saved.cost.usageComplete, false);
});
