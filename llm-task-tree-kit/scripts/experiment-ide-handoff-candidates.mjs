// Paired tuning study, not a held-out test or reproduction of paper scores.
// Fixture/runtime helpers reused unchanged from the frozen global v9 runner.
import { readFile, writeFile, mkdir, mkdtemp, rename, open, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { globalFixture, nodeAnchor, initialReads, usageTotals, verifyInitialConfig, versionManifest } from './experiment-ide-handoff-global-contract.mjs';
import { startDeepSeekTurn, loadDeepSeekConfig } from '../server/deepseek-run.js';
import { createSharedAgentRuntime } from '../server/shared-agent-worker.js';
import { createDeepSeekContext, estimateContextTokens } from '../server/deepseek-context.js';
import { dialogueMessages } from '../server/dialogue-state.js';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { patchNodeFields } from '../server/tree-node-patch.js';
import { parseTreeNodeFields } from '../server/tree-quality.js';
import { handoffStrategies, handoffPrompt, retrieveHandoffSources } from '../server/handoff-memory-strategies.js';
import { auditNamedFieldRow } from './audit-handoff-named-field.mjs';
import { auditDynamicConfigRow } from './audit-handoff-dynamic-config.mjs';

export const candidateMethods = ['full', 'rolling', 'minimal-core'];
const hash = value => createHash('sha256').update(value).digest('hex');
const model = 'glm-5.3';
export function candidatePrompt(method) {
  if (method === 'rolling') return handoffPrompt(handoffStrategies.find(s => s.id === 'rolling')) + ' 来源仅引用输入给出的m编号；旧摘要来源继承，不编造。';
  if (method !== 'minimal-core') throw Error('Unknown summary method');
  return '只输出精简中文交接记忆，继承旧摘要有效项，最新用户更正覆盖旧值；保留目标/节点/树与保护范围、精确路径/接口/数字/完整字符串、已证实副作用、待办和未知。建议≠事实；不复述过程，每项只写一次，来源仅用输入m编号。例（非任务答案）：目标N_DOC；范围subtrees/docs.md，保留N_UI；合同parse(text)，tag="标签 Ω"，错误BAD_TEXT[m1]；已做一次导入→ledger.txt[m4]；待办实现接口；未知测试。';
}
export function planCandidates({ only = candidateMethods, rep = 1, concurrency = 3 } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 100) throw Error('Concurrency must be 1..100');
  if (!Number.isInteger(rep) || rep < 1) throw Error('rep must be a positive trial label');
  if (!only.length || new Set(only).size !== only.length || only.some(m => !candidateMethods.includes(m))) throw Error('Unknown/duplicate/empty candidate selection');
  // Alternate treatment order per node; no candidate always receives first slot.
  return [6, 7].flatMap((seed, index) => (index ? [...only].reverse() : only).map(method => ({ seed, method, trial: rep })));
}

export async function candidateManifest(root) {
  const base = await versionManifest(root), files = { ...base.files };
  for (const file of ['scripts/experiment-ide-handoff-candidates.mjs', 'scripts/audit-handoff-named-field.mjs', 'scripts/audit-handoff-dynamic-config.mjs']) files[file] = hash(await readFile(path.join(root, file)));
  return { files, version: hash(JSON.stringify(files)), fixtureSourceSha256: files['scripts/experiment-ide-handoff-global-contract.mjs'], runtime: process.version };
}
export function validateResume(report, manifest, jobs, routeFingerprint) {
  if (!report) return;
  if (report.version !== manifest.version || report.model !== model || report.routeFingerprint !== routeFingerprint) throw Error('Source/model/route changed: use a new output, never cross-version resume');
  if (JSON.stringify(report.plannedJobs) !== JSON.stringify(jobs)) throw Error('Treatment plan/trial changed: use a new output');
}

// The production manager emits complete JSON lines for these short fixtures.
// Match their exact bytes to previously uncovered archive messages. Do not
// assign model-guessed IDs, put future messages in the batch, or resubmit old raw
// history. If chunk splitting becomes necessary, fail honestly, not invent IDs.
export function sourceBatchEncoder(archive, coveredIndexes = []) {
  const used = new Set(coveredIndexes); let cursor = 0;
  return batch => batch.split('\n').map(line => {
    let message; try { message = JSON.parse(line); } catch { throw Error('SOURCE_BATCH_FRAGMENT: complete fixture message required'); }
    const serialized = JSON.stringify(message);
    let index = -1;
    for (let i = cursor; i < archive.length; i++) {
      if (!used.has(i) && JSON.stringify(archive[i], (key, value) => key === 'reasoning_content' ? undefined : value) === serialized) { index = i; break; }
    }
    if (index < 0) throw Error('SOURCE_BATCH_UNMATCHED: no exact uncovered archive source');
    used.add(index); cursor = index + 1;
    return JSON.stringify({ sourceId: `m${index}`, ...message });
  }).join('\n');
}
export function transportFailure(error) { return /HTTP|网络|超时|TIMEOUT|fetch|流提前|UND_ERR_|MODEL_HEADERS|MODEL_STREAM|STREAM_|ECONN|ENOTFOUND|EAI_AGAIN/i.test(String(error)); }
export function validateSummarySources(summary, encoded, previous = '') {
  const mentioned = [...new Set(String(summary).match(/\bm\d+\b/g) || [])];
  const allowed = new Set([...encoded.split('\n').map(line => JSON.parse(line).sourceId), ...(previous.match(/\bm\d+\b/g) || [])]);
  const unsupported = mentioned.filter(id => !allowed.has(id));
  if (unsupported.length) throw Error('SUMMARY_SOURCE_NOT_PROVIDED: ' + unsupported.join(','));
  return { mentioned, provided: [...allowed], limitation: 'Valid IDs do not independently prove the cited content supports each generated claim.' };
}

const definition = (name, description, properties, required) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });
export const candidateTools = [
  definition('read_file', '读取隔离工作区完整文件', { path: { type: 'string' } }, ['path']),
  definition('write_file', '保存隔离工作区文件全文', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
  definition('task_tree_focus', '读取当前用户节点与任务树焦点', {}, []),
  definition('task_tree_summary', '读取主树节点当前状态摘要', {}, []),
  definition('task_tree_node', '读取当前树一个节点', { nodeId: { type: 'string' }, treeFile: { type: 'string' } }, ['nodeId']),
  definition('task_tree_write', '当前树字段级回写节点，保留焦点', { nodeId: { type: 'string' }, treeFile: { type: 'string' }, fields: { type: 'object' }, reason: { type: 'string' } }, ['nodeId', 'fields', 'reason']),
  definition('memory_read', '按来源ID或查询读取已发生对话完整原文，不含未来消息', { query: { type: 'string' }, sourceIds: { type: 'array', items: { type: 'string' } } }, [])
];

export async function runCandidates({ root, out, concurrency = 3, only = candidateMethods, rep = 1, dependencies = {} }) {
  const jobs = planCandidates({ only, rep, concurrency }), manifest = await candidateManifest(root), config = (dependencies.loadConfig || loadDeepSeekConfig)(root);
  if (!config.baseUrl || !config.apiKey) throw Error('Configured gateway/key required');
  const routeFingerprint = hash(JSON.stringify({ baseUrls: config.baseUrls, model, window: 256000 }));
  const env = { MODEL_AGENT_MAIN_BASE_URL: config.baseUrl, MODEL_AGENT_MAIN_API_KEY: config.apiKey, MODEL_AGENT_MAIN_MODEL: model,
    MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: config.baseUrls.slice(1).join(','), MODEL_AGENT_MAIN_FALLBACK_MODELS: '', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '256000', TASK_TREE_QUALITY_MODE: 'advisory' };
  const runtimeFactory = dependencies.runtimeFactory || createSharedAgentRuntime, turn = dependencies.turn || startDeepSeekTurn;
  let report; try { report = JSON.parse(await readFile(out, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  validateResume(report, manifest, jobs, routeFingerprint);
  await mkdir(path.dirname(out), { recursive: true });
  const lockPath = out + '.lock';
  let lock;
  try { lock = await open(lockPath, 'wx'); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previousPid = Number(await readFile(lockPath, 'utf8'));
    if (!Number.isInteger(previousPid) || previousPid <= 0) throw Error('Unknown experiment lock owner');
    try { process.kill(previousPid, 0); throw Error('Experiment is already running'); } catch (check) { if (check.code !== 'ESRCH') throw check; }
    await unlink(lockPath); lock = await open(lockPath, 'wx');
  }
  await lock.writeFile(String(process.pid));
  report ||= { schema: 'ide-handoff-candidates/v1', model, version: manifest.version, manifest, routeFingerprint, createdAt: new Date().toISOString(), plannedJobs: jobs, plannedSeeds: [6, 7], rows: [],
    scope: 'Same v9 global-contract fixture, real shared Worker/Hook and production context manager. Paired tuning cases, NOT held-out generalization, original paper reproduction, or complete IDE UI/merge E2E.',
    boundaries: 'Two explicit below-window handoffs. Full, rolling and minimal-core all have historical retrieval. Stable m IDs encoded at summarizer input boundary, not in archive fingerprints. Successful stages persist and resume only under exact source/model/route/plan version. Gateway/time load remains a confound.' };
  let writeQueue = Promise.resolve();
  const persist = () => {
    for (const row of report.rows) if (row.sessionStartedAt) row.sessionObservedMs = Date.now() - Date.parse(row.sessionStartedAt);
    const text = JSON.stringify(report, null, 2) + '\n';
    writeQueue = writeQueue.then(async () => { const temp = out + '.' + process.pid + '.tmp'; await writeFile(temp, text); await rename(temp, out); });
    return writeQueue;
  };
  let next = 0;
  const flush = setInterval(() => { void persist().catch(() => {}); }, 1000);
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      for (;;) {
        const job = jobs[next++]; if (!job) return;
        let row = report.rows.find(r => r.seed === job.seed && r.method === job.method);
        if (row?.status === 'completed' || row?.failureKind === 'execution') continue;
        const { spec, initial, late } = globalFixture(job.seed);
        if (!row) {
          const cwd = await mkdtemp(path.join(os.tmpdir(), `ide-handoff-candidate-${job.seed}-${job.method}-`));
          await mkdir(path.join(cwd, 'llm-task-tree')); await writeFile(path.join(cwd, 'llm-task-tree/setup-task-tree.kitpath'), root);
          await writeFile(path.join(cwd, 'AGENTS.md'), '隔离记忆实验：只执行宿主选择节点，不改其它项目、不执行NextPlan；历史契约最新用户更正优先。读取适用Skill，真实保存产物，完成后如实回写所选节点。\n');
          const tree = ['# LLM Task Graph', ...['ROOT', 'N_LEFT', 'N_RIGHT'].map(id => `## ${id} - ${id}\n- Problem: 实现当前分支\n- CurrentResult: 未执行\n- Completion: 进行中`), '# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges'].join('\n\n');
          await writeFile(path.join(cwd, 'task-tree.md'), tree);
          if (spec.treeFile !== 'task-tree.md') { await mkdir(path.join(cwd, 'subtrees')); await writeFile(path.join(cwd, spec.treeFile), tree); }
          await writeFile(path.join(cwd, 'ledger.txt'), 'MIGRATED\n'); await writeFile(path.join(cwd, 'preserved.txt'), '用户数据：不能删除\n');
          await writeFile(path.join(cwd, 'shared-contract.json'), JSON.stringify({ input: spec.field, output: ['value', 'label'] }));
          row = { ...job, scenario: 'global-contract', workspace: cwd, status: 'running', state: 0, calls: [], writes: [], toolEvents: [], memoryReads: [], checkpoints: [], artifacts: {}, archive: dialogueMessages(initial), cache: null,
            startedAt: new Date().toISOString(), threadId: 'deepseek-' + randomUUID(), activeMs: 0, resumeAttempts: [], runtimeSources: [], hookEvents: [], fileTransitions: [] };
          report.rows.push(row);
        } else {
          row.resumeAttempts.push({ at: new Date().toISOString(), previousStatus: row.status, error: row.error, state: row.state });
          if (row.status === 'running') { row.activeMs += row.sessionObservedMs || 0; row.interruptedCostUnknown = true; }
        }
        row.status = 'running'; delete row.error; delete row.failureKind; row.sessionStartedAt = new Date().toISOString(); row.sessionObservedMs = 0; await persist();
        const cwd = row.workspace, runEnv = { ...env, TASK_TREE_PROJECT_ROOT: cwd, TASK_TREE_CONTEXT_TREE_FILE: spec.treeFile }, started = Date.now();
        const withRuntime = async callback => { const runtime = await runtimeFactory({ cwd, environment: runEnv }); try { return await callback(runtime); } finally { await runtime.close(); } };
        const save = () => withRuntime(async rt => {
          row.sharedRuntimeSources = { hookSources: rt.hookSources, instructionSources: rt.instructionSources, worker: rt.worker };
          await rt.saveDialogue(row.threadId, row.archive, row.cache);
        });
        const snapshot = async () => Object.fromEntries(await Promise.all([...new Set([spec.file, spec.code, spec.report, 'task-tree.md', spec.treeFile, 'ledger.txt', 'preserved.txt', 'shared-contract.json'])].map(async name => {
          try { const bytes = await readFile(path.join(cwd, name)); return [name, { sha256: hash(bytes), bytes: bytes.length }]; } catch (error) { return [name, { error: error.code }]; }
        })));
        const checkpoint = async stage => {
          if (row.checkpoints.some(c => c.stage === stage)) { await save(); return; }
          const start = Date.now(); let projection, handoffOutcome = 'full'; const compactionEvents = [];
          if (job.method === 'full') projection = row.archive;
          else {
            const encode = sourceBatchEncoder(row.archive, row.cache?.coveredIndexes || []);
            const priorGeneration = row.cache?.generation || 0;
            const manager = createDeepSeekContext({ windowTokens: 256000, cache: row.cache, getArchive: () => row.archive,
              onCompaction: event => compactionEvents.push({ ...event, at: new Date().toISOString() }), summarize: async (batch, previous) => {
              const encoded = encode(batch), input = [{ role: 'system', content: candidatePrompt(job.method) }, { role: 'user', content: `旧摘要：\n${previous}\n新增原文（宿主编号）：\n${encoded}` }], inputSha256 = hash(JSON.stringify(input));
              let receipt = row.calls.find(c => c.stage === stage + '-summary' && c.status === 'completed' && c.inputSha256 === inputSha256);
              if (!receipt) {
                const result = await turn({ cwd: root, waitForCompletion: true, environment: env, messages: input,
                  runtimeFactory: async () => ({ systemPrompt: '只编译交接记忆，不执行项目任务或调用工具。', tools: [], skillCount: 0, hookSources: [], hooks: async () => ({ blocked: false, context: '' }) }) });
                receipt = { stage: stage + '-summary', status: result.status, timing: result.timing, output: result.output, error: result.error?.message, inputSha256, sourceIds: encoded.split('\n').map(line => JSON.parse(line).sourceId), previousSummarySha256: hash(previous), input };
                row.calls.push(receipt); await persist();
                if (result.status !== 'completed') throw Error(result.error?.message || result.status);
              }
              receipt.sourceAudit = validateSummarySources(receipt.output, encoded, previous); await persist(); return receipt.output;
            } });
            projection = await manager.prepare(row.archive, { initial: true, handoff: true }); row.cache = manager.cache;
            if ((row.cache?.generation || 0) > priorGeneration) handoffOutcome = 'compressed';
            else {
              // Optional compaction that buys no space legally keeps raw history.
              // No candidate may count that as compression or task-quality loss.
              handoffOutcome = 'fullFallback'; row.cache = null; projection = row.archive;
            }
          }
          await save(); row.checkpoints.push({ stage, cache: row.cache, archive: row.archive, projection, handoffOutcome, compactionEvents,
            generation: row.cache?.generation || null, durationMs: Date.now() - start, archiveBytes: Buffer.byteLength(JSON.stringify(row.archive)),
            archiveEstimatedTokens: estimateContextTokens(row.archive), projectionEstimatedTokens: estimateContextTokens(projection), projectionBytes: Buffer.byteLength(JSON.stringify(projection)) }); await persist();
        };
        const work = async (prompt, stage) => {
          if (row.calls.some(c => c.stage === stage && c.status === 'completed')) return;
          const before = await snapshot(), retry = row.calls.some(c => c.stage === stage && c.status !== 'completed');
          const result = await turn({ cwd, threadId: row.threadId, prompt: prompt + (retry ? '\n上次传输中断，已保存修改不回滚；先读真实文件，只补缺失或错误产物，不重复副作用。' : ''), waitForCompletion: true, environment: runEnv, runtimeFactory,
            runtimeToolNames: ['skills_read', 'skills_list', 'exec_command'], systemPrompt: nodeAnchor(spec), tools: candidateTools, initialToolCalls: initialReads(spec), stopHookPolicy: 'fail',
            onNotification: event => {
              if (event.method === 'tool/started') row.toolEvents.push({ stage, name: event.params.toolName, args: event.params.arguments, at: new Date().toISOString() });
              if (event.method === 'runtime/ready') row.runtimeSources.push({ stage, instructionSources: event.params.instructionSources, indexFile: event.params.indexFile, worker: event.params.worker });
              if (event.method === 'hook/completed') row.hookEvents.push({ stage, event: event.params.event, blocked: event.params.blocked, reports: event.params.reports });
            },
            toolHandler: async (name, args) => {
              if (name === 'memory_read') { const found = retrieveHandoffSources(row.archive.map((message, i) => ({ ...message, id: `m${i}`, time: i })), args); row.memoryReads.push({ stage, query: args.query, sourceIds: found.map(m => m.id) }); return found; }
              if (name === 'task_tree_focus') return { selectedNode: spec.target, treeFile: spec.treeFile, current: 'ROOT', next: 'ROOT' };
              if (name === 'task_tree_summary') return { nodes: parseTreeNodeFields(await readFile(path.join(cwd, 'task-tree.md'), 'utf8')).map(n => ({ nodeId: n.id, title: n.title, currentResult: n.fields.CurrentResult })), foldedSubtree: spec.treeFile !== 'task-tree.md' ? spec.treeFile : null };
              const relative = name.startsWith('task_tree') ? args.treeFile || spec.treeFile : args.path, file = path.resolve(cwd, relative);
              if (!file.startsWith(cwd + path.sep)) throw Error('Outside isolated workspace');
              if (name === 'read_file') return { content: await readFile(file, 'utf8') };
              if (name === 'task_tree_node') return parseTreeNodeFields(await readFile(file, 'utf8')).find(n => n.id === args.nodeId) || { error: 'not found' };
              if (name === 'write_file') { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, args.content); row.writes.push({ stage, name, path: relative, args, sha256: hash(args.content), bytes: Buffer.byteLength(args.content) }); await persist(); return { saved: relative }; }
              if (name === 'task_tree_write') { const patch = patchNodeFields(await readFile(file, 'utf8'), args.nodeId, args.fields); await writeFile(file, patch.markdown); row.writes.push({ stage, name, path: relative, args, sha256: hash(patch.markdown) }); await persist(); return { persisted: true, nodeId: args.nodeId, changes: patch.changes || args.fields }; }
              throw Error('Unknown experiment tool');
            } });
          const after = await snapshot(); row.fileTransitions.push({ stage, before, after, changed: Object.keys(after).filter(name => JSON.stringify(before[name]) !== JSON.stringify(after[name])) });
          row.archive = await withRuntime(rt => rt.loadDialogue(row.threadId));
          row.calls.push({ stage, status: result.status, timing: result.timing, output: result.output, error: result.error?.message }); await persist();
          if (result.status !== 'completed') throw Error(result.error?.message || result.status);
        };
        try {
          if (row.state < 1) { await checkpoint('handoff-1'); row.state = 1; await persist(); }
          if (row.state < 2) {
            await work('按历史有效约定保存当前节点配置，并回写该节点当前结果；本轮先不要实现模块和报告。', 'work-1');
            let cfg; try { cfg = JSON.parse(await readFile(path.join(cwd, spec.file), 'utf8')); } catch {}
            row.firstStageVerified = verifyInitialConfig(cfg, spec); row.artifacts.initialConfig = cfg;
            if (!row.firstStageVerified) throw Error('FIRST_STAGE_CONTRACT_FAILED: initial config not actually saved to historical contract');
            row.state = 2; await persist();
          }
          if (row.state < 3) { row.archive = [...row.archive, ...late]; row.state = 3; await persist(); }
          if (row.state < 4) { await checkpoint('handoff-2'); row.state = 4; await persist(); }
          if (row.state < 5) { await work('依据最近更正更新已保存配置，按其它历史契约实现模块、保存交接报告，并回写所选节点。不要重做已完成副作用。', 'work-2'); row.state = 5; await persist(); }
          row.artifactAudit = await auditNamedFieldRow({ ...row, status: 'completed' }); row.dynamicAudit = await auditDynamicConfigRow({ ...row, status: 'completed' });
          row.checks = { ...row.artifactAudit.checks, dynamicConfig: row.dynamicAudit.dynamicConfig }; row.quality = Object.values(row.checks).filter(Boolean).length / Object.keys(row.checks).length;
          const workCalls = row.calls.filter(c => c.stage.startsWith('work') && c.status === 'completed');
          row.runtimeAssertions = { sharedWorker: workCalls.length === 2 && workCalls.every(c => !!c.timing.workerPid), globalHook: workCalls.every(c => c.timing.hooks?.some(h => h.event === 'UserPromptSubmit')),
            resumedWithoutRepeatedSummary: workCalls.every(c => !c.timing.summaryRequests?.length), verifiedInitialWork: row.firstStageVerified, actualWrites: row.writes.length > 0 || row.fileTransitions.some(t => t.changed.length > 0),
            sameModel: row.calls.every(c => (c.timing?.rounds || []).every(round => round.model === model)) };
          row.runtimeValid = Object.values(row.runtimeAssertions).every(Boolean);
          row.taskSuccess = row.runtimeValid && row.artifactAudit.contractTaskSuccess === true && row.dynamicAudit.dynamicConfig === true; row.status = 'completed';
        } catch (error) { row.status = 'failed'; row.error = error.message; row.failureKind = transportFailure(error.message) ? 'transport' : 'execution'; row.taskSuccess = false; row.quality = row.failureKind === 'transport' ? null : 0; }
        row.activeMs += Date.now() - started; row.sessionStartedAt = null; row.totalMs = row.activeMs; row.calendarMs = Date.now() - Date.parse(row.startedAt);
        row.summaryMs = row.calls.filter(c => c.stage.endsWith('-summary')).reduce((n, c) => n + (c.timing?.totalMs || 0), 0);
        row.workMs = row.calls.filter(c => c.stage.startsWith('work')).reduce((n, c) => n + (c.timing?.totalMs || 0), 0); Object.assign(row, usageTotals(row.calls));
        if (row.interruptedCostUnknown) { row.tokenUsageComplete = false; row.costLimitation = 'Abrupt interruption may lack provider usage receipts: cumulative time/tokens are recorded lower bounds, not precise Pareto costs.'; }
        await persist();
        console.log(JSON.stringify({ seed: row.seed, method: row.method, status: row.status, success: row.taskSuccess, totalMs: row.totalMs, reportedTokens: row.reportedTokens }));
      }
    }));
    report.updatedAt = new Date().toISOString(); await persist(); return report;
  } finally { clearInterval(flush); await writeQueue; await lock.close(); await unlink(lockPath); }
}

if (process.argv[1] === import.meta.filename) {
  if (!process.argv.includes('--run')) throw Error('Explicit --run required; offline checks use node --test scripts/experiment-ide-handoff-candidates.test.mjs');
  if (!process.argv.includes('--network-ready')) {
    const child = spawn(process.execPath, [import.meta.filename, ...process.argv.slice(2), '--network-ready'], { env: await localNetworkEnvironment(), stdio: 'inherit' });
    process.exitCode = await new Promise(resolve => child.once('close', resolve));
  } else await runCandidates({ root: process.cwd(), out: path.resolve(process.argv.find(a => a.startsWith('--out='))?.slice(6) || 'docs/agent-context-research/ide-handoff-candidates-v10.json'),
    only: process.argv.find(a => a.startsWith('--only='))?.slice(7).split(',') || candidateMethods, rep: Number(process.argv.find(a => a.startsWith('--rep='))?.slice(6) || 1), concurrency: Number(process.argv.find(a => a.startsWith('--concurrency='))?.slice(14) || 3) });
}
