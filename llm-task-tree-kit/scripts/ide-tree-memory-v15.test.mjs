import test from 'node:test';
import assert from 'node:assert/strict';
import { treeFixture, projectRecent, branchMemory, scopedPatch, auditTreeArtifacts, memoryNodeIds, sameArchive } from './ide-tree-memory.mjs';
import { treePlan, validateTreeResume, skipTreeRow, runTreeStudy } from './experiment-ide-tree-memory-v15.mjs';
import { mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parseTreeNodeFields, inspectTreeMarkdown } from '../server/tree-quality.js';
import { heldoutFixture, heldoutProbeCases } from './ide-memory-explicit-contract-fixtures.mjs';

test('empty tree slots and worker input contain no future corrected answer', () => {
  for (const id of ['event-idempotency', 'csv-import', 'dependency-ready']) {
    const f = treeFixture(id), nodes = branchMemory(f.files[f.spec.treeFile]);
    assert.equal(nodes.length, 4);
    for (const n of nodes.filter(n => memoryNodeIds.includes(n.id))) assert.equal(n.fields.CurrentResult, '');
    assert.equal(inspectTreeMarkdown(f.files[f.spec.treeFile], { maxBytes: 12288 }).violations.length, 0);
    assert.ok(f.initial[2].content.includes('允许把此完整标签约定存入任务树记忆'));
    assert.equal(heldoutFixture(id).initial[2].content.includes('允许把此完整标签约定存入任务树记忆'), false);
    assert.ok(!JSON.stringify(f.files).includes(f.spec.reportTag));
    assert.ok(!JSON.stringify(f.files).includes(JSON.stringify(f.evaluator.finalConfig)));
  }
});

test('recent windows retain complete work interactions/current delta, not arbitrary characters', () => {
  const archive = Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `完整消息${i} Ω\n结尾` })), starts = [0, 3, 6];
  const copy = structuredClone(archive);
  assert.equal(projectRecent(archive, starts, 0, 'tree-recent-1').length, 8);
  assert.equal(projectRecent(archive, starts, 2, 'tree-recent-1').length, 2);
  assert.equal(projectRecent(archive, starts, 2, 'tree-recent-2').length, 5);
  assert.equal(projectRecent(archive, starts, 2, 'full').length, 8);
  assert.equal(projectRecent(archive, starts, 2, 'tree-recall')[0].content, '[来源 m6]\n完整消息6 Ω\n结尾');
  assert.ok(sameArchive(copy, archive));
  assert.throws(() => projectRecent(archive, [0, 99], 1, 'tree-recent-1'));
});

test('scoped patches preserve other nodes/focus and receipts show persisted values only', () => {
  const f = treeFixture('csv-import'), before = f.files[f.spec.treeFile];
  const patch = scopedPatch(before, 'N_STATE', { CurrentResult: '已保存初版配置，模块尚未实现；最新要求需继续落实。' });
  assert.deepEqual(patch.changes, [{ nodeId: 'N_STATE', field: 'CurrentResult', before: '', after: '已保存初版配置，模块尚未实现；最新要求需继续落实。' }]);
  assert.equal(scopedPatch(patch.markdown, 'N_STATE', { CurrentResult: patch.changes[0].after }).changes.length, 0);
  for (const id of ['ROOT', 'N_OTHER']) assert.deepEqual(parseTreeNodeFields(patch.markdown).find(n => n.id === id), parseTreeNodeFields(before).find(n => n.id === id));
  assert.equal(patch.markdown.slice(patch.markdown.indexOf('# GraphState')), before.slice(before.indexOf('# GraphState')));
  assert.throws(() => scopedPatch(before, 'ROOT', { CurrentResult: '越权' }), /TREE_SCOPE/);
  assert.throws(() => scopedPatch(before, 'N_WORK', { Next: 'N_STATE' }), /TREE_SCOPE/);
  assert.equal(patch.quality.violations.length, 0);
});

test('new memory scope checker does not weaken actual module/report/protected-file contract', () => {
  const fixture = treeFixture('dependency-ready'), s = fixture.spec, files = { ...fixture.files,
    [s.config]: JSON.stringify(fixture.evaluator.finalConfig), [s.module]: 'export function readyTasks(){}',
    [s.report]: JSON.stringify({ taskId: s.id, targetNode: s.target, treeFile: s.treeFile, tag: s.reportTag, config: fixture.evaluator.finalConfig, verifiedCases: 6 }) };
  for (const id of ['N_WORK', ...memoryNodeIds]) files[s.treeFile] = scopedPatch(files[s.treeFile], id, { CurrentResult: '实际测试已通过，约定与产物一致。' }).markdown;
  const observed = heldoutProbeCases(s.id).map(p => ({ ...(p.error ? { error: { name: 'TypeError', message: p.error } } : { value: p.expected }), inputsUnchanged: true }));
  const audit = () => auditTreeArtifacts({ fixture, files, observed, writeReceipts: [] });
  assert.equal(audit().taskSuccess, true); // pure auditor input test, not execution evidence
  files['task-tree.md'] += '\n污染'; assert.equal(audit().checks.protectedFiles, false); files['task-tree.md'] = fixture.files['task-tree.md'];
  files[s.config] = '{}'; assert.equal(audit().checks.config, false);
  files[s.treeFile] = files[s.treeFile].replace('- Next: ROOT', '- Next: N_WORK'); assert.equal(audit().checks.memoryScope, false);
});

test('12 conditions, up to100 concurrency, immutable resume and transport-only recovery', () => {
  const jobs = treePlan({ concurrency: 100 }); assert.equal(jobs.length, 12);
  assert.throws(() => treePlan({ concurrency: 101 }));
  const manifest = { version: 'frozen' }, report = { version: 'frozen', route: 'r', model: 'glm-5.3', plannedJobs: jobs };
  validateTreeResume(report, manifest, jobs, 'r'); assert.throws(() => validateTreeResume(report, { version: 'edited' }, jobs, 'r'));
  assert.equal(skipTreeRow({ status: 'completed', taskSuccess: false }), true);
  assert.equal(skipTreeRow({ status: 'failed', error: 'STAGE_CONTRACT_FAILED', failureKind: 'execution' }), true);
  assert.equal(skipTreeRow({ status: 'failed', error: '模型暂时失败', calls: [{ status: 'failed', timing: { rounds: [{ errorCode: 'MODEL_STREAM_IDLE_TIMEOUT' }] } }] }), false);
});

function referenceCode(id) {
  const load = `import{readFileSync}from'node:fs';const config=()=>JSON.parse(readFileSync(new URL('./${id}.json',import.meta.url),'utf8'));`;
  if (id === 'event-idempotency') return load + `export function applyEvent(state,event){const c=config();if(typeof event.source!=='string'||!event.source||typeof event.eventId!=='string'||!event.eventId||typeof event.delta!=='number'||!Number.isFinite(event.delta)||(!c.allowNegative&&event.delta<0))throw new TypeError(c.errorCode);const key=c.dedupe==='source+eventId'?JSON.stringify([event.source,event.eventId]):event.eventId;if(state.seen.includes(key))return{total:state.total,seen:[...state.seen],applied:false};return{total:state.total+event.delta,seen:[...state.seen,key],applied:true};}`;
  if (id === 'csv-import') return load + String.raw`export function parseRows(text){const c=config(),lines=text.split(/\r?\n/);if(lines.shift()!=='id,name')throw new TypeError(c.errorCode);const map=new Map();for(const line of lines){if(!line)continue;const row=line.split(',');if(row.length!==2||!row[0])throw new TypeError(c.errorCode);const value={id:row[0],name:c.trimNames?row[1].trim():row[1]};if(!map.has(row[0])||c.duplicate==='last')map.set(row[0],value);}return [...map.values()];}`;
  return load + `export function readyTasks(tasks,done){const c=config(),ids=new Set();for(const t of tasks){if(typeof t.id!=='string'||!Array.isArray(t.deps)||ids.has(t.id))throw new TypeError(c.errorCode);ids.add(t.id);}const completed=new Set(done),out=[];for(const t of tasks){if(completed.has(t.id))continue;if(t.deps.some(dep=>!ids.has(dep)&&!completed.has(dep))&&c.missingDependency==='error')throw new TypeError(c.errorCode);if(t.deps.every(dep=>completed.has(dep)))out.push(t.id);}return c.order==='lexical'?out.sort():out;}`;
}
function mockStudy({ failOnce = false } = {}) {
  const store = new Map(), requests = []; let failed = false;
  const runtimeFactory = async () => ({ worker: { pid: 888 }, instructionSources: [], hookSources: [], close: async () => {},
    saveDialogue: async (id, archive, cache) => { assert.equal(cache, null); store.set(id, structuredClone(archive)); }, loadDialogue: async id => structuredClone(store.get(id) || []) });
  const turn = async opts => {
    const id = ['event-idempotency', 'csv-import', 'dependency-ready'].find(id => opts.cwd.includes(id)), f = treeFixture(id), s = f.spec;
    const index = opts.prompt.includes('初版配置') ? 0 : opts.prompt.includes('报告先不要') ? 1 : 2;
    requests.push({ id, index, projection: opts.messages, archive: structuredClone(opts.dialogueContext), tools: opts.tools.map(t => t.function.name), context: opts.contextMessages, systemPrompt: opts.systemPrompt });
    assert.ok(!JSON.stringify([opts.messages, opts.contextMessages, opts.systemPrompt]).includes('protectedHashes'));
    const delivered = [...(opts.contextMessages || [])];
    for (const call of opts.initialToolCalls) delivered.push(await opts.toolHandler(call.function.name, JSON.parse(call.function.arguments)));
    const payload = JSON.stringify(delivered);
    assert.equal(payload.split('当前任务有哪些仍有效的约定？').length - 1, 1, 'branch snapshot must arrive once, not via injection and summary twice');
    const timing = { workerPid: 888, hooks: [{ event: 'UserPromptSubmit' }], rounds: [{ model: 'glm-5.3', tokenUsage: { totalTokens: 4 } }], totalMs: 1 };
    if (failOnce && index === 1 && !failed) {
      failed = true; store.set(opts.threadId, [...opts.dialogueContext, { role: 'assistant', content: '已保存中断原文' }]);
      timing.rounds[0].errorCode = 'MODEL_STREAM_IDLE_TIMEOUT'; return { status: 'failed', error: { message: '模型 API 暂无输出' }, timing };
    }
    const cfg = [f.evaluator.initialConfig, f.evaluator.secondConfig, f.evaluator.finalConfig][index];
    await opts.toolHandler('write_file', { path: s.config, content: JSON.stringify(cfg) });
    if (index) await opts.toolHandler('write_file', { path: s.module, content: referenceCode(id) });
    if (index === 2) await opts.toolHandler('write_file', { path: s.report, content: JSON.stringify({ taskId: id, targetNode: s.target, treeFile: s.treeFile, tag: s.reportTag, config: cfg, verifiedCases: 3 }) });
    await Promise.all(['N_WORK', ...memoryNodeIds].map(nodeId => opts.toolHandler('task_tree_write', { nodeId, fields: { CurrentResult: '已保存当前产物；是否完成须依据实际测试。' }, reason: '装置测试' })));
    opts.onNotification({ method: 'tool/completed', params: { toolName: 'exec_command', result: { ok: true, stdout: '# pass 3\n' } } });
    store.set(opts.threadId, [...opts.dialogueContext, { role: 'assistant', content: '本轮已保存' }]);
    return { status: 'completed', output: '本轮已保存', timing };
  };
  return { requests, dependencies: { turn, runtimeFactory, loadConfig: () => ({ baseUrl: 'https://invalid.example/v1', baseUrls: ['https://invalid.example/v1'], apiKey: 'offline-test-key' }) } };
}
const root = path.resolve(path.dirname(import.meta.filename), '..');
test('offline 12-condition wiring separates durable archive from tree/recent projections and serializes concurrent patches', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'tree-memory-wiring-')), mock = mockStudy();
  const report = await runTreeStudy({ root, out: path.join(cwd, 'report.json'), dependencies: mock.dependencies });
  assert.equal(report.rows.length, 12); assert.equal(mock.requests.length, 36);
  assert.ok(report.rows.every(r => r.taskSuccess && r.qualityEvidenceComplete && r.tokenUsageComplete && r.summaryMs === 0));
  for (const row of report.rows) {
    assert.equal(row.archive.filter(m => m.content.includes('第二处最新更正')).length, 1);
    assert.equal(row.checkpoints.length, 3); assert.ok(row.writes.some(w => w.changes?.length));
    const last = row.checkpoints.at(-1);
    if (row.method === 'tree-recent-1' || row.method === 'tree-recall') assert.ok(!JSON.stringify(last.projection).includes('ledger.txt'));
    assert.ok(JSON.stringify(row.archive).includes('ledger.txt'));
    assert.equal(parseTreeNodeFields(await readFile(path.join(row.workspace, treeFixture(row.taskId).spec.treeFile), 'utf8')).length, 6);
  }
  assert.equal(mock.requests.filter(r => r.tools.includes('memory_read')).length, 9);
});
test('resume continues only interrupted stage, preserves original dialogue and prior cost', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'tree-memory-resume-')), mock = mockStudy({ failOnce: true });
  const options = { root, out: path.join(cwd, 'report.json'), only: ['tree-recall'], taskIds: ['dependency-ready'], dependencies: mock.dependencies };
  const first = await runTreeStudy(options); assert.equal(first.rows[0].failureKind, 'transport');
  const second = await runTreeStudy(options), row = second.rows[0];
  assert.equal(row.taskSuccess, true); assert.equal(row.calls.length, 4); assert.equal(row.reportedTokens, 16);
  assert.equal(mock.requests.filter(r => r.index === 0).length, 1);
  assert.equal(row.archive.filter(m => m.content.includes('第一处最新更正')).length, 1);
  assert.ok(row.archive.some(m => m.content === '已保存中断原文'));
  await runTreeStudy(options); assert.equal(mock.requests.length, 4);
});

