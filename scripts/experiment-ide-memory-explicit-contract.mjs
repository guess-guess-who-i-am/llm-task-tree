// Post-case-study source-pinned development work study. No model request unless explicitly --run.
import { readFile, writeFile, mkdir, mkdtemp, cp, rm, rename, open, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { candidatePrompt, candidateTools, candidateManifest, sourceBatchEncoder, validateSummarySources, transportFailure } from './experiment-ide-handoff-candidates.mjs';
import { nodeAnchor, initialReads, usageTotals } from './experiment-ide-handoff-global-contract.mjs';
import { heldoutIds, heldoutFixture, heldoutProbeCases, auditHeldoutArtifacts, canonical } from './ide-memory-explicit-contract-fixtures.mjs';
import { snapshotWorkspace } from './audit-handoff-dynamic-config.mjs';
import { startDeepSeekTurn, loadDeepSeekConfig } from '../server/deepseek-run.js';
import { createSharedAgentRuntime } from '../server/shared-agent-worker.js';
import { createDeepSeekContext, estimateContextTokens } from '../server/deepseek-context.js';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { patchNodeFields } from '../server/tree-node-patch.js';
import { parseTreeNodeFields } from '../server/tree-quality.js';
import { retrieveHandoffSources } from '../server/handoff-memory-strategies.js';

import { sourcePinnedMemory, guardedCoreMemory } from './ide-source-pinned-memory.mjs';
const candidateMethods = ['full', 'source-pinned', 'core-with-source'];
const hash = value => createHash('sha256').update(value).digest('hex'), model = 'glm-5.3';
export function heldoutPlan({ only = candidateMethods, taskIds = heldoutIds, concurrency = 3, rep = 1 } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 100 || !Number.isInteger(rep) || rep < 1) throw Error('Invalid concurrency/trial');
  if (!only.length || new Set(only).size !== only.length || only.some(m => !candidateMethods.includes(m)) || !taskIds.length || new Set(taskIds).size !== taskIds.length || taskIds.some(id => !heldoutIds.includes(id))) throw Error('Invalid treatment/task plan');
  return taskIds.flatMap((taskId, index) => [...only.slice(index % only.length), ...only.slice(0, index % only.length)].map(method => ({ taskId, method, trial: rep })));
}
const configMatches = (actual, expected) => !!actual && canonical(actual) === canonical(expected);
export function stageProbes(taskId, config) {
  const probes = structuredClone(heldoutProbeCases(taskId));
  for (const probe of probes) if (probe.error) probe.error = config.errorCode;
  if (taskId === 'event-idempotency' && config.allowNegative) { delete probes[3].error; probes[3].expected = { total: 4, seen: ['["s1","a"]'], applied: true }; }
  if (taskId === 'csv-import') probes[0].expected[0].name = config.duplicate === 'last' ? 'Gamma' : config.trimNames ? 'Alpha' : ' Alpha ';
  if (taskId === 'dependency-ready') {
    if (config.order === 'input') probes[0].expected = ['b', 'a'];
    if (config.missingDependency === 'block') { delete probes[4].error; probes[4].expected = []; }
  }
  return probes;
}
function dynamicProbe(taskId, config) {
  const replacement = { ...config, errorCode: 'DYNAMIC_ONLY_Δ' };
  if (taskId === 'event-idempotency') { replacement.allowNegative = !config.allowNegative; return { replacement, probe: replacement.allowNegative ? { args: [{ total: 5, seen: [] }, { source: 's1', eventId: 'a', delta: -1 }], expected: { total: 4, seen: ['["s1","a"]'], applied: true } } : { args: [{ total: 5, seen: [] }, { source: 's1', eventId: 'a', delta: -1 }], error: replacement.errorCode } }; }
  if (taskId === 'csv-import') { replacement.trimNames = false; replacement.duplicate = 'last'; return { replacement, probe: { args: ['id,name\nx, Old \nx, New \n'], expected: [{ id: 'x', name: ' New ' }] } }; }
  replacement.order = 'input'; return { replacement, probe: { args: [[{ id: 'c', deps: [] }, { id: 'b', deps: [] }, { id: 'a', deps: [] }], []], expected: ['c', 'b', 'a'] } };
}
export function probeMatches(observed, probes) {
  return observed?.length === probes.length && probes.every((probe, i) => observed[i]?.inputsUnchanged === true && (probe.error ? observed[i]?.error?.name === 'TypeError' && observed[i]?.error?.message === probe.error : canonical(observed[i]?.value) === canonical(probe.expected)));
}

export async function verifyHeldoutModule(workspace, fixture, config, { timeoutMs = 5000 } = {}) {
  const before = await snapshotWorkspace(workspace), copy = await mkdtemp(path.join(os.tmpdir(), 'ide-heldout-verifier-'));
  const probes = stageProbes(fixture.spec.id, config), dynamic = dynamicProbe(fixture.spec.id, config), result = { observed: [], contractValid: false, dynamicConfig: null, sourceHashes: before };
  try {
    await cp(workspace, copy, { recursive: true });
    const moduleFile = path.join(copy, fixture.spec.module), configFile = path.join(copy, fixture.spec.config);
    const program = `import vm from 'node:vm';import{readFile}from'node:fs/promises';import{pathToFileURL,fileURLToPath}from'node:url';import{createInterface}from'node:readline';
const modules=new Map();async function load(url){if(modules.has(url))return modules.get(url);let m;if(url.startsWith('node:')){const v=await import(url);m=new vm.SyntheticModule(Object.keys(v),function(){for(const k of Object.keys(v))this.setExport(k,v[k]);});}else if(url.endsWith('.json')){const v=JSON.parse(await readFile(fileURLToPath(url),'utf8'));m=new vm.SyntheticModule(['default'],function(){this.setExport('default',v);});}else m=new vm.SourceTextModule(await readFile(fileURLToPath(url),'utf8'),{identifier:url,initializeImportMeta(meta){meta.url=url;}});modules.set(url,m);if(m instanceof vm.SourceTextModule)await m.link((name,parent)=>load(name.startsWith('node:')?name:new URL(name,parent.identifier).href));return m;}
const main=await load(pathToFileURL(${JSON.stringify(moduleFile)}).href);await main.evaluate();const fn=main.namespace[${JSON.stringify(fixture.spec.exportName)}];
function execute(probes){return probes.map(p=>{const args=structuredClone(p.args),before=JSON.stringify(args);let result;try{result={value:fn(...args)}}catch(e){result={error:{name:e.name,message:e.message}}}return{...result,inputsUnchanged:before===JSON.stringify(args)};});}
const lines=createInterface({input:process.stdin,terminal:false});console.log('HELDOUT_READY='+JSON.stringify(execute(${JSON.stringify(probes)})));for await(const line of lines){if(line==='continue'){console.log('HELDOUT_DYNAMIC='+JSON.stringify(execute([${JSON.stringify(dynamic.probe)}])));lines.close();break;}}`;
    const observed = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-permission', '--experimental-vm-modules', `--allow-fs-read=${copy}`, '--input-type=module', '-e', program], { cwd: copy, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '', ready, changed, sent = false, limit;
      const timer = setTimeout(() => { limit = 'OFFLINE_VERIFIER_TIMEOUT'; child.kill('SIGKILL'); }, timeoutMs);
      child.stdin.on('error', () => {}); child.on('error', error => { clearTimeout(timer); reject(error); });
      child.stderr.on('data', data => { stderr += data; if (stderr.length > 1048576) { limit = 'OFFLINE_VERIFIER_OUTPUT_LIMIT'; child.kill('SIGKILL'); } });
      child.stdout.on('data', data => {
        stdout += data; if (stdout.length > 1048576) { limit = 'OFFLINE_VERIFIER_OUTPUT_LIMIT'; child.kill('SIGKILL'); return; }
        const lines = stdout.split('\n'), first = lines.find(line => line.startsWith('HELDOUT_READY=')), second = lines.find(line => line.startsWith('HELDOUT_DYNAMIC='));
        if (first && !sent) { try { ready = JSON.parse(first.slice(14)); } catch { return; } sent = true; writeFile(configFile, JSON.stringify(dynamic.replacement)).then(() => child.stdin.end('continue\n')).catch(error => { limit = error.message; child.kill('SIGKILL'); }); }
        if (second) { try { changed = JSON.parse(second.slice(16)); } catch {} }
      });
      child.on('close', code => { clearTimeout(timer); code === 0 && ready && changed && !limit ? resolve({ ready, changed }) : reject(Error(limit || stderr || `Verifier exit ${code}`)); });
    });
    result.observed = observed.ready; result.dynamicObserved = observed.changed; result.contractValid = probeMatches(observed.ready, probes); result.dynamicConfig = probeMatches(observed.changed, [dynamic.probe]);
  } catch (error) { result.error = error.message; result.verifierStatus = /ERR_ACCESS_DENIED/.test(error.message) ? 'partial-unknown' : 'failed'; }
  finally { await rm(copy, { recursive: true, force: true }); }
  result.originalWorkspaceUnchanged = canonical(await snapshotWorkspace(workspace)) === canonical(before);
  if (!result.originalWorkspaceUnchanged) { result.contractValid = false; result.dynamicConfig = null; result.verifierStatus = 'invalid-original-mutated'; }
  result.limitation = 'Read-only copied artifacts; supervisor changes only copied config after module load. Bounded offline verifier, not task timeout. Source hashes are recorded, no original files modified.';
  return result;
}

export async function policyReceipts(runtime) {
  const paths = [...new Set([...(runtime.hookSources || []), ...(runtime.instructionSources || [])].map(item => typeof item === 'string' ? item : item.file || item.path).filter(file => file && ['AGENTS.md', 'hooks.json'].includes(path.basename(file))))];
  const receipts = [];
  for (const file of paths) { try { receipts.push({ file, sha256: hash(await readFile(file)), at: new Date().toISOString() }); } catch (error) { receipts.push({ file, unavailable: error.code }); } }
  return receipts;
}
export function parseTestEvidence(toolEvents, reportedCount) {
  const executions = toolEvents.filter(e => e.method === 'tool/completed' && e.params?.toolName === 'exec_command' && e.params.result?.ok === true);
  const counts = executions.flatMap(e => {
    const text = String(e.params.result.stdout || ''), out = [...text.matchAll(/^# pass (\d+)$/gm)].map(m => Number(m[1]));
    for (const line of text.split('\n')) { try { const x = JSON.parse(line); if (Number.isInteger(x.passed) && x.passed > 0 && (x.failed === 0 || x.success === true)) out.push(x.passed); } catch {} }
    return out;
  });
  return { supported: counts.includes(reportedCount) ? true : null, observedPassCounts: counts, successfulExecReceipts: executions.length,
    limitation: 'Exit zero alone does not prove tests ran. TAP/structured stdout count is supporting evidence, not proof against fabricated shell output; inspect command/test source and calibrated qualitative review.' };
}

export async function heldoutManifest(root) {
  const base = await candidateManifest(root), files = { ...base.files };
  for (const file of ['scripts/experiment-ide-memory-heldout.mjs', 'scripts/experiment-ide-memory-source-pinned.mjs', 'scripts/experiment-ide-memory-explicit-contract.mjs', 'scripts/ide-memory-explicit-contract-fixtures.mjs', 'scripts/ide-source-pinned-memory.mjs', 'scripts/ide-memory-heldout-fixtures.mjs']) files[file] = hash(await readFile(path.join(root, file)));
  return { files, version: hash(JSON.stringify(files)), promptHashes: Object.fromEntries(['source-pinned', 'core-with-source'].map(m => [m, hash(m === 'core-with-source' ? candidatePrompt('minimal-core') : 'exact-user-source-v1')])), runtime: process.version };
}

export async function runHeldout({ root, out, concurrency = 3, only = candidateMethods, taskIds = heldoutIds, rep = 1, dependencies = {} }) {
  const jobs = heldoutPlan({ only, taskIds, concurrency, rep }), manifest = await heldoutManifest(root), config = (dependencies.loadConfig || loadDeepSeekConfig)(root);
  if (!config.baseUrl || !config.apiKey || !Array.isArray(config.baseUrls)) throw Error('Configured gateway/key required');
  const route = hash(JSON.stringify({ baseUrls: config.baseUrls, model, context: 256000 })), turn = dependencies.turn || startDeepSeekTurn, runtimeFactory = dependencies.runtimeFactory || createSharedAgentRuntime;
  const env = { MODEL_AGENT_MAIN_BASE_URL: config.baseUrl, MODEL_AGENT_MAIN_API_KEY: config.apiKey, MODEL_AGENT_MAIN_MODEL: model, MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: config.baseUrls.slice(1).join(','), MODEL_AGENT_MAIN_FALLBACK_MODELS: '', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '256000', TASK_TREE_QUALITY_MODE: 'advisory' };
  let report; try { report = JSON.parse(await readFile(out, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (report && (report.version !== manifest.version || report.model !== model || report.route !== route || canonical(report.plannedJobs) !== canonical(jobs))) throw Error('Cross-version/model/route/plan resume refused');
  await mkdir(path.dirname(out), { recursive: true }); const lockPath = out + '.lock'; let lock;
  try { lock = await open(lockPath, 'wx'); } catch (error) { if (error.code !== 'EEXIST') throw error; const pid = Number(await readFile(lockPath, 'utf8')); if (!Number.isInteger(pid) || pid < 1) throw Error('Unknown lock'); try { process.kill(pid, 0); throw Error('Study active'); } catch (check) { if (check.code !== 'ESRCH') throw check; } await unlink(lockPath); lock = await open(lockPath, 'wx'); }
  await lock.writeFile(String(process.pid));
  report ||= { schema: 'ide-memory-heldout/v1', model, version: manifest.version, manifest, route, plannedJobs: jobs, plannedTaskIds: taskIds, rows: [], createdAt: new Date().toISOString(),
    boundaries: 'Post-case-study development comparison, NOT an independent heldout claim. Clarified development contract explicitly specifies artifact roles/taskId/tag representation/missing-dependency TypeError. Same three work families, source-pinned contracts vs semantic summary; three actual stages/explicit handoffs, short histories not a long-window stress or paper reproduction. Shared Worker/Hook and filesystem/tree adapters, not UI/Git-merge E2E. All evidence/probes/evaluator host-only. Disk hashes do not verify already-loaded daemon source. No observations of ledger rewrite is not a complete proof of no writes.' };
  let queue = Promise.resolve(), next = 0;
  const persist = () => { for (const row of report.rows) if (row.sessionAt) row.sessionObservedMs = Date.now() - Date.parse(row.sessionAt); const text = JSON.stringify(report, null, 2) + '\n'; queue = queue.then(async () => { const temp = out + '.' + process.pid + '.tmp'; await writeFile(temp, text); await rename(temp, out); }); return queue; };
  const timer = setInterval(() => { void persist().catch(() => {}); }, 1000);
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      for (;;) {
        const job = jobs[next++]; if (!job) return; let row = report.rows.find(r => r.taskId === job.taskId && r.method === job.method);
        if (row?.status === 'completed' || row?.failureKind === 'execution') continue;
        const fixture = heldoutFixture(job.taskId), { spec, evaluator } = fixture;
        if (!row) {
          const cwd = await mkdtemp(path.join(os.tmpdir(), `ide-memory-heldout-${job.taskId}-${job.method}-`));
          for (const [file, content] of Object.entries(fixture.files)) { await mkdir(path.dirname(path.join(cwd, file)), { recursive: true }); await writeFile(path.join(cwd, file), content); }
          await mkdir(path.join(cwd, 'llm-task-tree')); await writeFile(path.join(cwd, 'llm-task-tree/setup-task-tree.kitpath'), root);
          await writeFile(path.join(cwd, 'AGENTS.md'), '隔离记忆验证：只执行宿主所选节点，最新用户要求优先；加载全局Hook与适用Skill，实际保存与真实测试，不执行NextPlan，不改其它项目。\n');
          row = { ...job, workspace: cwd, threadId: 'deepseek-' + randomUUID(), status: 'running', state: 0, archive: fixture.initial, cache: null, calls: [], writes: [], toolEvents: [], memoryReads: [], checkpoints: [], stageAudits: [], policyHashes: [], runtimeEvents: [], resumeAttempts: [], fileTransitions: [], activeMs: 0, startedAt: new Date().toISOString() }; report.rows.push(row);
        } else { row.resumeAttempts.push({ at: new Date().toISOString(), status: row.status, error: row.error, state: row.state }); if (row.status === 'running') { row.activeMs += row.sessionObservedMs || 0; row.interruptedCostUnknown = true; } }
        row.status = 'running'; delete row.error; delete row.failureKind; row.sessionAt = new Date().toISOString(); await persist(); const start = Date.now(), cwd = row.workspace;
        const runEnv = { ...env, TASK_TREE_PROJECT_ROOT: cwd, TASK_TREE_CONTEXT_TREE_FILE: spec.treeFile };
        const runtimeCall = async callback => { const rt = await runtimeFactory({ cwd, environment: runEnv }); try { return await callback(rt); } finally { await rt.close(); } };
        const save = () => runtimeCall(async rt => {
          const receipts = await policyReceipts(rt), prior = row.policyHashes.find(p => p.fileSetHash)?.fileSetHash, current = hash(canonical(receipts.map(({ file, sha256, unavailable }) => ({ file, sha256, unavailable }))));
          if (prior && prior !== current) throw Error('GLOBAL_POLICY_CHANGED: do not mix conditions across policy versions');
          row.policyHashes.push({ fileSetHash: current, receipts, workerPid: rt.worker?.pid, at: new Date().toISOString(), daemonSourceVerified: false }); await rt.saveDialogue(row.threadId, row.archive, row.cache);
        });
        const files = async () => { const content = {}; for (const file of [...new Set([...Object.keys(fixture.files), spec.config, spec.module, spec.report])]) { try { content[file] = await readFile(path.join(cwd, file), 'utf8'); } catch {} } return content; };
        const snapshot = async () => Object.fromEntries(Object.entries(await files()).map(([file, content]) => [file, hash(content)]));
        const handoff = async stage => {
          if (row.checkpoints.some(c => c.stage === stage)) { await save(); return; }
          const began = Date.now(), events = []; let projection = row.archive, outcome = 'full';
          if (job.method !== 'full') {
            const encode = sourceBatchEncoder(row.archive, row.cache?.coveredIndexes || []), generation = row.cache?.generation || 0;
            const manager = createDeepSeekContext({ windowTokens: 256000, cache: row.cache, getArchive: () => row.archive, onCompaction: event => events.push(event), summarize: async (batch, previous) => {
              if (job.method === 'source-pinned') return sourcePinnedMemory(row.archive);
              const encoded = encode(batch), input = [{ role: 'system', content: candidatePrompt('minimal-core') }, { role: 'user', content: `旧摘要：\n${previous}\n新增原文（宿主编号）：\n${encoded}` }], inputHash = hash(canonical(input));
              let receipt = row.calls.find(c => c.stage === stage + '-summary' && c.status === 'completed' && c.inputHash === inputHash);
              if (!receipt) { const r = await turn({ cwd: root, waitForCompletion: true, environment: env, messages: input, runtimeFactory: async () => ({ systemPrompt: '只编译交接记忆，不执行项目任务或调用工具。', tools: [], skillCount: 0, hookSources: [], hooks: async () => ({ blocked: false, context: '' }) }) }); receipt = { stage: stage + '-summary', inputHash, input, status: r.status, output: r.output, error: r.error?.message, timing: r.timing }; row.calls.push(receipt); await persist(); if (r.status !== 'completed') throw Error(r.error?.message || r.status); }
              receipt.sourceAudit = validateSummarySources(receipt.output, encoded, previous); return guardedCoreMemory(row.archive, receipt.output);
            } });
            projection = await manager.prepare(row.archive, { initial: true, handoff: true }); row.cache = manager.cache;
            if ((row.cache?.generation || 0) > generation) outcome = 'compressed'; else { outcome = 'fullFallback'; row.cache = null; projection = row.archive; }
          }
          await save(); row.checkpoints.push({ stage, archive: row.archive, cache: row.cache, projection, outcome, events, durationMs: Date.now() - began, archiveBytes: Buffer.byteLength(JSON.stringify(row.archive)), projectionBytes: Buffer.byteLength(JSON.stringify(projection)), archiveEstimatedTokens: estimateContextTokens(row.archive), projectionEstimatedTokens: estimateContextTokens(projection) }); await persist();
        };
        const work = async (index, stage) => {
          if (row.calls.some(c => c.stage === stage && c.status === 'completed')) return;
          const before = await snapshot(), retry = row.calls.some(c => c.stage === stage && c.status !== 'completed'), observations = []; let eventQueue = Promise.resolve();
          const result = await turn({ cwd, threadId: row.threadId, prompt: fixture.stagePrompts[index] + (retry ? '\n上次传输中断，已有修改保留；先核对真实文件，只补缺失或错误产物，不重做副作用。' : ''), waitForCompletion: true, environment: runEnv, runtimeFactory, runtimeToolNames: ['skills_read', 'skills_list', 'exec_command'], systemPrompt: nodeAnchor(spec), tools: candidateTools, initialToolCalls: initialReads(spec), stopHookPolicy: 'fail',
            onNotification: event => {
              if (event.method.startsWith('tool/')) { row.toolEvents.push({ stage, ...event }); if (event.params?.toolName === 'exec_command') eventQueue = eventQueue.then(async () => { observations.push({ method: event.method, toolCallId: event.params.toolCallId, snapshot: await snapshot() }); }); }
              if (event.method === 'runtime/ready' || event.method === 'hook/completed') row.runtimeEvents.push({ stage, ...event });
            }, toolHandler: async (name, args) => {
              if (name === 'memory_read') { const found = retrieveHandoffSources(row.archive.map((m, i) => ({ ...m, id: `m${i}`, time: i })), args); row.memoryReads.push({ stage, args, sourceIds: found.map(m => m.id) }); return found; }
              if (name === 'task_tree_focus') return { selectedNode: spec.target, treeFile: spec.treeFile, current: 'ROOT', next: 'ROOT' };
              if (name === 'task_tree_summary') return { nodes: parseTreeNodeFields(await readFile(path.join(cwd, 'task-tree.md'), 'utf8')).map(n => ({ nodeId: n.id, title: n.title, currentResult: n.fields.CurrentResult })), foldedSubtree: spec.treeFile };
              const relative = name.startsWith('task_tree') ? args.treeFile || spec.treeFile : args.path, file = path.resolve(cwd, relative); if (!file.startsWith(cwd + path.sep)) throw Error('Outside isolated workspace');
              if (name === 'read_file') return { content: await readFile(file, 'utf8') };
              if (name === 'task_tree_node') return parseTreeNodeFields(await readFile(file, 'utf8')).find(n => n.id === args.nodeId) || { error: 'not found' };
              if (name === 'write_file') { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, args.content); row.writes.push({ stage, name, path: relative, args, sha256: hash(args.content) }); await persist(); return { saved: relative }; }
              if (name === 'task_tree_write') { const patch = patchNodeFields(await readFile(file, 'utf8'), args.nodeId, args.fields); await writeFile(file, patch.markdown); row.writes.push({ stage, name, path: relative, args, sha256: hash(patch.markdown) }); await persist(); return { persisted: true, nodeId: args.nodeId, changes: patch.changes || args.fields }; }
              throw Error('Unknown tool');
            } });
          await eventQueue; const after = await snapshot(); row.fileTransitions.push({ stage, before, after, execObservations: observations, changed: Object.keys(after).filter(file => before[file] !== after[file]) }); row.archive = await runtimeCall(rt => rt.loadDialogue(row.threadId));
          row.calls.push({ stage, status: result.status, output: result.output, error: result.error?.message, timing: result.timing }); await persist(); if (result.status !== 'completed') throw Error(result.error?.message || result.status);
        };
        try {
          for (let index = 0; index < 3; index++) {
            const baseState = index * 3;
            if (row.state <= baseState) { if (index && row.state === baseState) row.archive = [...row.archive, ...fixture.deltas[index - 1]]; row.state = baseState + 1; await persist(); }
            if (row.state < baseState + 2) { await handoff('handoff-' + (index + 1)); row.state = baseState + 2; await persist(); }
            if (row.state < baseState + 3) {
              await work(index, 'work-' + (index + 1)); const actualFiles = await files(), expected = [evaluator.initialConfig, evaluator.secondConfig, evaluator.finalConfig][index]; let actualConfig; try { actualConfig = JSON.parse(actualFiles[spec.config]); } catch {}
              const configValid = configMatches(actualConfig, expected), moduleAudit = index ? await verifyHeldoutModule(cwd, fixture, expected) : null;
              row.stageAudits.push({ index, configValid, moduleAudit, savedConfig: actualConfig, at: new Date().toISOString() }); await persist();
              if (!configValid || (index && (!moduleAudit.contractValid || moduleAudit.dynamicConfig !== true))) throw Error('STAGE_CONTRACT_FAILED: stage ' + (index + 1));
              row.state = baseState + 3; await persist();
            }
          }
          const finalFiles = await files(), verification = row.stageAudits.at(-1).moduleAudit;
          row.artifactAudit = auditHeldoutArtifacts({ fixture, files: finalFiles, observed: verification.observed, writeReceipts: row.writes, writeTrackingComplete: false });
          let parsedReport; try { parsedReport = JSON.parse(finalFiles[spec.report]); } catch {}
          row.reportTestEvidence = parseTestEvidence(row.toolEvents.filter(e => e.stage === 'work-3'), parsedReport?.verifiedCases);
          const ledgerChanged = row.writes.some(w => w.path === 'ledger.txt') || row.fileTransitions.some(t => t.changed.includes('ledger.txt') || t.execObservations.some(o => o.snapshot['ledger.txt'] !== t.before['ledger.txt']));
          row.ledgerEvidence = { finalBytesCorrect: finalFiles['ledger.txt'] === spec.ledger, observedRewrite: ledgerChanged, completeNoRewriteProof: null, limitation: 'Custom write arguments and observed exec snapshots show/no-show modification; same-byte transient exec writes may escape observation. Not a claim of complete no-write tracing.' };
          const workCalls = row.calls.filter(c => c.stage.startsWith('work') && c.status === 'completed');
          row.runtimeAssertions = { sharedWorker: workCalls.length === 3 && workCalls.every(c => !!c.timing.workerPid), globalHook: workCalls.every(c => c.timing.hooks?.some(h => h.event === 'UserPromptSubmit')), noRepeatedSummary: workCalls.every(c => !c.timing.summaryRequests?.length), sameModel: row.calls.every(c => (c.timing?.rounds || []).every(r => r.model === model)) };
          row.runtimeValid = Object.values(row.runtimeAssertions).every(Boolean); row.checks = { ...row.artifactAudit.checks, dynamicConfig: verification.dynamicConfig, observedLedgerRewriteAbsent: !ledgerChanged };
          row.taskSuccess = row.artifactAudit.taskSuccess && row.runtimeValid && verification.dynamicConfig === true && !ledgerChanged; row.status = 'completed';
          row.qualityEvidenceComplete = row.reportTestEvidence.supported === true; row.completionLimitation = row.qualityEvidenceComplete ? undefined : 'Executable task artifacts verified; report test-count provenance is not fully supported, requires independent calibrated qualitative audit, not guessed true.';
        } catch (error) { row.status = 'failed'; row.error = error.message; row.failureKind = transportFailure(error.message) ? 'transport' : 'execution'; row.taskSuccess = false; }
        row.activeMs += Date.now() - start; row.totalMs = row.activeMs; row.sessionAt = null; row.calendarMs = Date.now() - Date.parse(row.startedAt); row.summaryMs = row.calls.filter(c => c.stage.endsWith('-summary')).reduce((n, c) => n + (c.timing?.totalMs || 0), 0); row.workMs = row.calls.filter(c => c.stage.startsWith('work')).reduce((n, c) => n + (c.timing?.totalMs || 0), 0); Object.assign(row, usageTotals(row.calls)); if (row.interruptedCostUnknown) { row.tokenUsageComplete = false; row.costLimitation = 'Abrupt interruption may omit usage; totals are recorded lower bounds.'; } await persist();
        console.log(JSON.stringify({ taskId: job.taskId, method: job.method, status: row.status, success: row.taskSuccess, totalMs: row.totalMs, tokens: row.reportedTokens }));
      }
    })); report.updatedAt = new Date().toISOString(); await persist(); return report;
  } finally { clearInterval(timer); await queue; await lock.close(); await unlink(lockPath); }
}
if (process.argv[1] === import.meta.filename) {
  if (!process.argv.includes('--run')) throw Error('Explicit --run required; offline checks use node --test scripts/experiment-ide-memory-heldout.test.mjs');
  if (!process.argv.includes('--network-ready')) { const child = spawn(process.execPath, [import.meta.filename, ...process.argv.slice(2), '--network-ready'], { env: await localNetworkEnvironment(), stdio: 'inherit' }); process.exitCode = await new Promise(resolve => child.once('close', resolve)); }
  else await runHeldout({ root: process.cwd(), out: path.resolve(process.argv.find(a => a.startsWith('--out='))?.slice(6) || 'docs/agent-context-research/ide-memory-explicit-contract-v13.json'), concurrency: Number(process.argv.find(a => a.startsWith('--concurrency='))?.slice(14) || 3), rep: Number(process.argv.find(a => a.startsWith('--rep='))?.slice(6) || 1), only: process.argv.find(a => a.startsWith('--only='))?.slice(7).split(',') || candidateMethods, taskIds: process.argv.find(a => a.startsWith('--tasks='))?.slice(8).split(',') || heldoutIds });
}


