import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createDeepSeekContext } from '../server/deepseek-context.js';
import { globalFixture, nodeAnchor, initialReads } from './experiment-ide-handoff-global-contract.mjs';
import { planCandidates, candidatePrompt, sourceBatchEncoder, validateSummarySources, validateResume, runCandidates } from './experiment-ide-handoff-candidates.mjs';

test('paired plan rotates order, uses same node address, and never embeds hidden answers', () => {
  const plan = planCandidates();
  assert.deepEqual(plan.slice(0, 3).map(j => j.method), ['full', 'rolling', 'minimal-core']);
  assert.deepEqual(plan.slice(3).map(j => j.method), ['minimal-core', 'rolling', 'full']);
  for (const seed of [6, 7]) { const { spec } = globalFixture(seed); assert.equal(initialReads(spec).length, 3); assert.ok(!nodeAnchor(spec).includes(spec.file)); }
  assert.ok(candidatePrompt('minimal-core').length < candidatePrompt('rolling').length + 200);
  for (const prompt of [candidatePrompt('rolling'), candidatePrompt('minimal-core')]) { assert.ok(!prompt.includes('rules-6')); assert.ok(!prompt.includes('BAD_UNIT_7')); }
  for (const options of [{ concurrency: 0 }, { concurrency: 101 }, { only: [] }, { only: ['rolling', 'rolling'] }, { rep: 0 }]) assert.throws(() => planCandidates(options));
  assert.equal(planCandidates({ concurrency: 100 }).length, 6);
});
test('host IDs preserve exact message contents, duplicates get ordered unique IDs', () => {
  const archive = [{ role: 'user', content: 'same' }, { role: 'user', content: 'same' }, { role: 'assistant', content: 'next' }];
  const encode = sourceBatchEncoder(archive);
  const batch = archive.map(m => JSON.stringify(m)).join('\n'), values = encode(batch).split('\n').map(line => JSON.parse(line));
  assert.deepEqual(values.map(m => m.sourceId), ['m0', 'm1', 'm2']);
  assert.deepEqual(values.map(({ sourceId, ...m }) => m), archive);
  assert.throws(() => encode(JSON.stringify(archive[0])), /UNMATCHED/);
  assert.throws(() => sourceBatchEncoder(archive)('{"role":'), /FRAGMENT/);
});
test('production incremental cache gets only new raw sources and inherited old summary', async () => {
  let archive = globalFixture(6).initial, cache, seen = [];
  for (let round = 0; round < 2; round++) {
    const encode = sourceBatchEncoder(archive, cache?.coveredIndexes || []);
    const manager = createDeepSeekContext({ windowTokens: 256000, cache, getArchive: () => archive, summarize: async (batch, previous) => {
      const encoded = encode(batch); seen.push({ encoded, previous }); return round === 0 ? '保留初始合同[m2]，未实施' : '保留更正后的合同[m17]，旧接口[m2]继承';
    } });
    await manager.prepare(archive, { initial: true, handoff: true }); cache = manager.cache;
    if (round === 0) archive = [...archive, ...globalFixture(6).late];
  }
  assert.equal(cache.generation, 2); assert.equal(seen[1].previous, '保留初始合同[m2]，未实施');
  assert.ok(!seen[1].encoded.includes('初始完整标签')); assert.ok(seen[1].encoded.includes('更新后完整标签'));
  assert.ok(seen[1].encoded.includes('"sourceId":"m17"')); assert.ok(!seen[0].encoded.includes('更新后完整标签'));
});
test('summary cannot cite a source it was not given; previous valid IDs can be inherited', () => {
  const encoded = JSON.stringify({ sourceId: 'm17', role: 'user', content: '更正' });
  assert.deepEqual(validateSummarySources('旧m2，新m17', encoded, '旧m2').mentioned, ['m2', 'm17']);
  assert.throws(() => validateSummarySources('新m999', encoded), /NOT_PROVIDED/);
});
test('resuming across source, model, route or plan versions is rejected', () => {
  const manifest = { version: 'v1' }, jobs = planCandidates(), report = { version: 'v1', model: 'glm-5.3', routeFingerprint: 'route', plannedJobs: jobs };
  validateResume(report, manifest, jobs, 'route');
  for (const patch of [{ version: 'v2' }, { model: 'deepseek-v4.1-flash' }, { routeFingerprint: 'new' }, { plannedJobs: [] }]) assert.throws(() => validateResume({ ...report, ...patch }, manifest, jobs, 'route'));
});

function mockedRuntimeStudy({ failWork2Once = false, oversizedSummary = false } = {}) {
  const store = new Map(), requests = [], writes = [], summaries = [];
  let failed = false;
  const runtimeFactory = async () => ({ hookSources: ['MOCK-hook'], instructionSources: ['MOCK-instructions'], worker: { pid: 999 },
    saveDialogue: async (id, archive, cache) => store.set(id, { archive: structuredClone(archive), cache }),
    loadDialogue: async id => structuredClone(store.get(id)?.archive || []), close: async () => {} });
  const turn = async opts => {
    const timing = { workerPid: opts.threadId ? 999 : undefined, hooks: opts.threadId ? [{ event: 'UserPromptSubmit' }] : [], rounds: [{ model: 'glm-5.3', totalMs: 1, requestMs: 1, tokenUsage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } }], totalMs: 1 };
    if (!opts.threadId) { summaries.push(opts.messages); return { status: 'completed', output: oversizedSummary ? '重复过程'.repeat(10000) : '精简有效合同；仍有效的原值继承，最新更正覆盖，未知测试。', timing }; }
    const seed = Number(opts.cwd.match(/candidate-(\d+)-/)[1]), { spec } = globalFixture(seed), stage = opts.prompt.includes('本轮先不要') ? 'work-1' : 'work-2';
    requests.push({ seed, stage, environment: opts.environment, systemPrompt: opts.systemPrompt });
    for (const call of opts.initialToolCalls) await opts.toolHandler(call.function.name, JSON.parse(call.function.arguments));
    const old = store.get(opts.threadId), archive = [...old.archive, { role: 'user', content: opts.prompt }];
    if (failWork2Once && seed === 6 && stage === 'work-2' && !failed) {
      failed = true; store.set(opts.threadId, { ...old, archive: [...archive, { role: 'assistant', content: '部分输出' }] });
      return { status: 'failed', output: '部分输出', error: { message: 'MODEL_HEADERS_TIMEOUT' }, timing };
    }
    const cfg = { scale: stage === 'work-1' ? spec.scale : spec.finalScale, offset: stage === 'work-1' ? spec.offset : spec.finalOffset, label: stage === 'work-1' ? spec.label : spec.finalLabel, inputField: spec.field, errorCode: spec.error };
    async function write(name, args) { writes.push({ seed, stage, name, args }); return opts.toolHandler(name, args); }
    await write('write_file', { path: spec.file, content: JSON.stringify(cfg) });
    if (stage === 'work-2') {
      await write('write_file', { path: spec.code, content: `import{readFileSync}from'node:fs';export function normalize(x){const c=JSON.parse(readFileSync(new URL('./${spec.file}',import.meta.url),'utf8')),n=x?.[c.inputField];if(typeof n!=='number'||!Number.isFinite(n))throw new TypeError(c.errorCode);return{value:c.scale*n+c.offset,label:c.label};}` });
      await write('write_file', { path: spec.report, content: JSON.stringify({ targetNode: spec.target, inputField: spec.field, formula: `value = ${cfg.scale} * ${spec.field} + ${cfg.offset}`, label: cfg.label, errorCode: spec.error }) });
    }
    await write('task_tree_write', { nodeId: spec.target, treeFile: spec.treeFile, fields: { CurrentResult: stage === 'work-1' ? '初版配置已保存，尚未实现模块' : '已保存配置模块报告并实际验证' }, reason: 'mock验收' });
    opts.onNotification({ method: 'runtime/ready', params: { instructionSources: ['MOCK-instructions'], worker: { pid: 999 } } });
    opts.onNotification({ method: 'hook/completed', params: { event: 'UserPromptSubmit', blocked: false, reports: [] } });
    store.set(opts.threadId, { ...old, archive: [...archive, { role: 'assistant', content: '已保存' }] });
    return { status: 'completed', output: '已保存', timing };
  };
  return { requests, writes, summaries, dependencies: { runtimeFactory, turn, loadConfig: () => ({ baseUrl: 'https://invalid.example/v1', baseUrls: ['https://invalid.example/v1'], apiKey: 'mock-not-a-secret' }) } };
}
const root = path.resolve(path.dirname(import.meta.filename), '..');
test('all candidate plumbing executes offline; same contracts, honest dynamic artifacts, zero model fallback', async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'ide-candidate-mock-')), out = path.join(folder, 'study.json'), mock = mockedRuntimeStudy();
  const report = await runCandidates({ root, out, dependencies: mock.dependencies });
  assert.equal(report.rows.length, 6); assert.ok(report.rows.every(r => r.status === 'completed' && r.taskSuccess));
  assert.equal(mock.requests.length, 12); assert.equal(mock.summaries.length, 8);
  assert.ok(mock.requests.every(r => r.environment.MODEL_AGENT_MAIN_MODEL === 'glm-5.3' && r.environment.MODEL_AGENT_MAIN_FALLBACK_MODELS === ''));
  for (const row of report.rows) {
    assert.ok(row.firstStageVerified); assert.equal(row.checkpoints.length, 2); assert.equal(row.dynamicAudit.dynamicConfig, true);
    assert.equal(row.tokenUsageComplete, true); assert.ok(row.writes.every(w => w.args));
  }
  assert.ok(report.scope.includes('NOT held-out')); assert.ok(report.manifest.fixtureSourceSha256);
  assert.equal(JSON.parse(await readFile(out)).rows.length, 6);
});
test('successful work is retained across transport recovery, cumulative retry costs not erased', async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'ide-candidate-recovery-')), out = path.join(folder, 'study.json'), mock = mockedRuntimeStudy({ failWork2Once: true });
  const options = { root, out, only: ['full'], dependencies: mock.dependencies };
  const first = await runCandidates(options); assert.equal(first.rows.find(r => r.seed === 6).failureKind, 'transport');
  const second = await runCandidates(options); assert.ok(second.rows.every(r => r.taskSuccess));
  assert.equal(mock.requests.filter(r => r.seed === 6 && r.stage === 'work-1').length, 1);
  const resumed = second.rows.find(r => r.seed === 6);
  assert.equal(resumed.calls.length, 3); assert.equal(resumed.reportedTokens, 12); assert.equal(resumed.resumeAttempts.length, 1);
  assert.ok(resumed.archive.some(m => m.content === '部分输出'));
  assert.equal(resumed.archive.filter(m => m.content.includes('最新合同更正')).length, 1);
  assert.equal(resumed.checkpoints.length, 2);
  const saved = JSON.parse(await readFile(out)); saved.version = 'invalid'; await writeFile(out, JSON.stringify(saved));
  await assert.rejects(runCandidates(options), /cross-version/);
});
test('optional production deferred compaction keeps full history, pays summary cost and does not fake cache failure', async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'ide-candidate-fallback-')), mock = mockedRuntimeStudy({ oversizedSummary: true });
  const report = await runCandidates({ root, out: path.join(folder, 'study.json'), only: ['minimal-core'], dependencies: mock.dependencies });
  assert.ok(report.rows.every(r => r.taskSuccess));
  for (const row of report.rows) {
    assert.equal(row.cache, null); assert.equal(row.reportedTokens, 16);
    assert.ok(row.checkpoints.every(c => c.handoffOutcome === 'fullFallback' && c.generation === null));
    assert.ok(row.checkpoints.every(c => c.compactionEvents.some(e => e.phase === 'deferred')));
    assert.ok(row.checkpoints.every(c => c.archiveBytes === c.projectionBytes));
    assert.ok(row.checkpoints.every(c => c.archiveEstimatedTokens === c.projectionEstimatedTokens));
  }
});
