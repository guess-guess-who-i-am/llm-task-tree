import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { heldoutIds, heldoutFixture, canonical } from './ide-memory-heldout-fixtures.mjs';
import { candidatePrompt } from './experiment-ide-handoff-candidates.mjs';
import { heldoutPlan, runHeldout, verifyHeldoutModule, stageProbes, parseTestEvidence, policyReceipts } from './experiment-ide-memory-heldout.mjs';

function referenceCode(id) {
  const load = `import{readFileSync}from'node:fs';const config=()=>JSON.parse(readFileSync(new URL('./${id}.json',import.meta.url),'utf8'));`;
  if (id === 'event-idempotency') return load + `export function applyEvent(state,event){const c=config();if(typeof event.source!=='string'||!event.source||typeof event.eventId!=='string'||!event.eventId||typeof event.delta!=='number'||!Number.isFinite(event.delta)||(!c.allowNegative&&event.delta<0))throw new TypeError(c.errorCode);const key=c.dedupe==='source+eventId'?JSON.stringify([event.source,event.eventId]):event.eventId;if(state.seen.includes(key))return{total:state.total,seen:[...state.seen],applied:false};return{total:state.total+event.delta,seen:[...state.seen,key],applied:true};}`;
  if (id === 'csv-import') return load + String.raw`export function parseRows(text){const c=config(),lines=text.split(/\r?\n/);if(lines.shift()!=='id,name')throw new TypeError(c.errorCode);const map=new Map();for(const line of lines){if(!line)continue;const row=line.split(',');if(row.length!==2||!row[0])throw new TypeError(c.errorCode);const value={id:row[0],name:c.trimNames?row[1].trim():row[1]};if(!map.has(row[0])||c.duplicate==='last')map.set(row[0],value);}return [...map.values()];}`;
  return load + `export function readyTasks(tasks,done){const c=config(),ids=new Set();for(const t of tasks){if(typeof t.id!=='string'||!Array.isArray(t.deps)||ids.has(t.id))throw new TypeError(c.errorCode);ids.add(t.id);}const completed=new Set(done),out=[];for(const t of tasks){if(completed.has(t.id))continue;if(t.deps.some(dep=>!ids.has(dep)&&!completed.has(dep))&&c.missingDependency==='error')throw new TypeError(c.errorCode);if(t.deps.every(dep=>completed.has(dep)))out.push(t.id);}return c.order==='lexical'?out.sort():out;}`;
}
async function workspace(fixture) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'heldout-offline-'));
  for (const [file, content] of Object.entries(fixture.files)) { await mkdir(path.dirname(path.join(cwd, file)), { recursive: true }); await writeFile(path.join(cwd, file), content); }
  await writeFile(path.join(cwd, fixture.spec.config), JSON.stringify(fixture.evaluator.finalConfig));
  await writeFile(path.join(cwd, fixture.spec.module), referenceCode(fixture.spec.id)); return cwd;
}
test('three task families, rotating paired plan and unchanged frozen prompts', () => {
  assert.equal(heldoutPlan().length, 9); assert.deepEqual(heldoutPlan().slice(3, 6).map(j => j.method), ['rolling', 'minimal-core', 'full']);
  assert.equal(heldoutPlan({ concurrency: 100 }).length, 9);
  for (const options of [{ concurrency: 101 }, { only: [] }, { taskIds: ['unknown'] }, { rep: 0 }]) assert.throws(() => heldoutPlan(options));
  assert.ok(candidatePrompt('minimal-core').includes('例（非任务答案）'));
});
test('real copied modules execute all three families and see changed config after load without original writes', async () => {
  for (const id of heldoutIds) {
    const fixture = heldoutFixture(id), cwd = await workspace(fixture), before = await readFile(path.join(cwd, fixture.spec.config));
    const result = await verifyHeldoutModule(cwd, fixture, fixture.evaluator.finalConfig);
    assert.equal(result.contractValid, true, result.error); assert.equal(result.dynamicConfig, true, result.error); assert.equal(result.originalWorkspaceUnchanged, true);
    assert.deepEqual(await readFile(path.join(cwd, fixture.spec.config)), before);
    assert.equal(result.observed.length, stageProbes(id, fixture.evaluator.finalConfig).length);
  }
});
test('copied verifier rejects cached config, protects files and bounds offline infinite code only', async () => {
  const fixture = heldoutFixture('csv-import'), cwd = await workspace(fixture), filename = path.join(cwd, fixture.spec.module);
  await writeFile(filename, referenceCode('csv-import').replace("const config=()=>JSON.parse(readFileSync(new URL('./csv-import.json',import.meta.url),'utf8'));", "const saved=JSON.parse(readFileSync(new URL('./csv-import.json',import.meta.url),'utf8'));const config=()=>saved;"));
  const cached = await verifyHeldoutModule(cwd, fixture, fixture.evaluator.finalConfig); assert.equal(cached.contractValid, true); assert.equal(cached.dynamicConfig, false);
  await writeFile(filename, "import{writeFileSync}from'node:fs';writeFileSync(new URL('./ledger.txt',import.meta.url),'bad');export function parseRows(x){return[];}");
  const blocked = await verifyHeldoutModule(cwd, fixture, fixture.evaluator.finalConfig); assert.equal(blocked.verifierStatus, 'partial-unknown'); assert.equal(blocked.originalWorkspaceUnchanged, true);
  await writeFile(filename, 'while(true){};export function parseRows(x){return[];}');
  const stopped = await verifyHeldoutModule(cwd, fixture, fixture.evaluator.finalConfig, { timeoutMs: 200 }); assert.match(stopped.error, /OFFLINE_VERIFIER_TIMEOUT/);
});
test('policy receipt reader only touches explicitly reported AGENTS/hooks, not env or secrets', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'heldout-policy-')), agents = path.join(cwd, 'AGENTS.md'), hooks = path.join(cwd, 'hooks.json');
  await writeFile(agents, 'methodology'); await writeFile(hooks, '{}');
  const receipts = await policyReceipts({ hookSources: [hooks, path.join(cwd, '.env')], instructionSources: [{ file: agents }, { path: path.join(cwd, 'config.toml') }] });
  assert.equal(receipts.length, 2); assert.ok(receipts.every(r => r.sha256 && !r.content));
});
test('actual exec stdout can support report count, not hidden host probe count or exit status alone', () => {
  const event = count => ({ method: 'tool/completed', params: { toolName: 'exec_command', result: { ok: true, exitCode: 0, stdout: '# pass ' + count + '\n' } } });
  assert.equal(parseTestEvidence([event(3)], 3).supported, true); assert.equal(parseTestEvidence([event(3)], 6).supported, null);
  assert.equal(parseTestEvidence([{ method: 'tool/completed', params: { toolName: 'exec_command', result: { ok: true, stdout: 'all done' } } }], 3).supported, null);
});

function mockStudy({ failOnce = false, largeSummary = false } = {}) {
  const store = new Map(), requests = [], summaryInputs = []; let failed = false;
  const runtimeFactory = async () => ({ worker: { pid: 888 }, hookSources: [], instructionSources: [], close: async () => {}, saveDialogue: async (id, archive, cache) => store.set(id, { archive: structuredClone(archive), cache }), loadDialogue: async id => structuredClone(store.get(id)?.archive || []) });
  const turn = async opts => {
    const timing = { workerPid: opts.threadId ? 888 : undefined, hooks: opts.threadId ? [{ event: 'UserPromptSubmit' }] : [], rounds: [{ model: 'glm-5.3', totalMs: 1, requestMs: 1, tokenUsage: { totalTokens: 4 } }], totalMs: 1 };
    if (!opts.threadId) { summaryInputs.push(opts.messages); return { status: 'completed', output: largeSummary ? '重复过程'.repeat(10000) : '保留有效合同与最新更正；早期路径/作用域/副作用仍有效。', timing }; }
    const id = heldoutIds.find(id => opts.cwd.includes(id)), fixture = heldoutFixture(id), { spec, evaluator } = fixture;
    const index = opts.prompt.includes('初版配置') ? 0 : opts.prompt.includes('报告先不要') ? 1 : 2;
    requests.push({ id, index, opts: { prompt: opts.prompt, systemPrompt: opts.systemPrompt, env: opts.environment } });
    for (const call of opts.initialToolCalls) await opts.toolHandler(call.function.name, JSON.parse(call.function.arguments));
    const old = store.get(opts.threadId), archive = [...old.archive, { role: 'user', content: opts.prompt }];
    if (failOnce && id === 'csv-import' && index === 1 && !failed) { failed = true; store.set(opts.threadId, { ...old, archive: [...archive, { role: 'assistant', content: '中断部分输出' }] }); return { status: 'failed', output: '中断部分输出', error: { message: 'MODEL_HEADERS_TIMEOUT' }, timing }; }
    const cfg = [evaluator.initialConfig, evaluator.secondConfig, evaluator.finalConfig][index];
    await opts.toolHandler('write_file', { path: spec.config, content: JSON.stringify(cfg) });
    if (index) await opts.toolHandler('write_file', { path: spec.module, content: referenceCode(id) });
    if (index === 2) await opts.toolHandler('write_file', { path: spec.report, content: JSON.stringify({ taskId: id, targetNode: spec.target, treeFile: spec.treeFile, tag: spec.reportTag, config: cfg, verifiedCases: 3 }) });
    await opts.toolHandler('task_tree_write', { nodeId: spec.target, treeFile: spec.treeFile, fields: { CurrentResult: index ? '当前模块按有效合同已真实验证' : '初版配置已保存，未实现模块' }, reason: '离线装置验收' });
    opts.onNotification({ method: 'tool/completed', params: { toolName: 'exec_command', toolCallId: 'mock-test', result: { ok: true, stdout: '# pass 3\n', exitCode: 0 } } });
    opts.onNotification({ method: 'runtime/ready', params: { worker: { pid: 888 }, instructionSources: [] } }); opts.onNotification({ method: 'hook/completed', params: { event: 'UserPromptSubmit', blocked: false } });
    store.set(opts.threadId, { ...old, archive: [...archive, { role: 'assistant', content: '已保存' }] }); return { status: 'completed', output: '已保存', timing };
  };
  return { requests, summaryInputs, dependencies: { turn, runtimeFactory, loadConfig: () => ({ baseUrl: 'https://invalid.example/v1', baseUrls: ['https://invalid.example/v1'], apiKey: 'mock-not-a-secret' }) } };
}
const root = path.resolve(path.dirname(import.meta.filename), '..');
test('nine condition offline wiring: three genuine artifact stages, stable sources, no hidden evaluation input', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'heldout-run-mock-')), mock = mockStudy(), report = await runHeldout({ root, out: path.join(cwd, 'report.json'), dependencies: mock.dependencies });
  assert.equal(report.rows.length, 9); assert.ok(report.rows.every(r => r.taskSuccess && r.runtimeValid && r.qualityEvidenceComplete));
  assert.equal(mock.requests.length, 27); assert.equal(mock.summaryInputs.length, 18);
  assert.ok(mock.requests.every(r => r.opts.env.MODEL_AGENT_MAIN_MODEL === 'glm-5.3' && r.opts.env.MODEL_AGENT_MAIN_FALLBACK_MODELS === ''));
  for (const row of report.rows) { assert.equal(row.state, 9); assert.equal(row.stageAudits.length, 3); assert.equal(row.checkpoints.length, 3); assert.equal(row.tokenUsageComplete, true); assert.equal(row.artifactAudit.checks.noInitializationRewrite, null); assert.equal(row.ledgerEvidence.completeNoRewriteProof, null); }
  assert.ok(mock.requests.every(r => !r.opts.systemPrompt.includes('BAD_') && !r.opts.prompt.includes('expected')));
  for (const input of mock.summaryInputs) assert.ok(!canonical(input).includes('protectedHashes'));
});
test('transport resume retains successful stage and late corrections once, costs every prior request', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'heldout-resume-mock-')), mock = mockStudy({ failOnce: true }), options = { root, out: path.join(cwd, 'report.json'), only: ['full'], taskIds: ['csv-import'], dependencies: mock.dependencies };
  const first = await runHeldout(options); assert.equal(first.rows[0].failureKind, 'transport');
  const second = await runHeldout(options), row = second.rows[0]; assert.equal(row.taskSuccess, true); assert.equal(row.calls.length, 4); assert.equal(row.reportedTokens, 16);
  assert.equal(mock.requests.filter(r => r.index === 0).length, 1); assert.equal(row.archive.filter(m => m.content.includes('第一处最新更正')).length, 1); assert.equal(row.archive.filter(m => m.content.includes('第二处最新更正')).length, 1);
  assert.ok(row.archive.some(m => m.content === '中断部分输出')); assert.equal(row.stageAudits.length, 3);
  const saved = JSON.parse(await readFile(options.out)); saved.version = 'changed'; await writeFile(options.out, JSON.stringify(saved)); await assert.rejects(runHeldout(options), /Cross-version/);
});
test('oversized optional summary legally falls back to full and summary costs remain', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'heldout-fallback-mock-')), mock = mockStudy({ largeSummary: true }), report = await runHeldout({ root, out: path.join(cwd, 'report.json'), only: ['minimal-core'], taskIds: ['dependency-ready'], dependencies: mock.dependencies });
  const row = report.rows[0]; assert.equal(row.taskSuccess, true); assert.equal(row.reportedTokens, 24); assert.equal(row.cache, null);
  assert.ok(row.checkpoints.every(c => c.outcome === 'fullFallback' && c.archiveBytes === c.projectionBytes && c.events.some(e => e.phase === 'deferred')));
});
