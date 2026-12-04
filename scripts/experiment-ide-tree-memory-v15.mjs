// Additive development experiment. Never changes old scores or production routing.
import { readFile, writeFile, mkdir, mkdtemp, rename, open, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { treeMethods, treeFixture, projectRecent, branchMemory, scopedPatch, auditTreeArtifacts, treeMemoryInstruction } from './ide-tree-memory.mjs';
import { heldoutIds, canonical } from './ide-memory-explicit-contract-fixtures.mjs';
import { heldoutManifest, verifyHeldoutModule, policyReceipts, parseTestEvidence } from './experiment-ide-memory-explicit-contract.mjs';
import { candidateTools } from './experiment-ide-handoff-candidates.mjs';
import { nodeAnchor, initialReads, usageTotals } from './experiment-ide-handoff-global-contract.mjs';
import { isHeldoutTransportFailure } from './analyze-ide-memory-heldout.mjs';
import { startDeepSeekTurn, loadDeepSeekConfig } from '../server/deepseek-run.js';
import { createSharedAgentRuntime } from '../server/shared-agent-worker.js';
import { estimateContextTokens } from '../server/deepseek-context.js';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { parseTreeNodeFields } from '../server/tree-quality.js';
import { retrieveHandoffSources } from '../server/handoff-memory-strategies.js';
import { treeDelivery, qualityAxes } from './tree-memory-quality.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const model = 'glm-5.3';
export function treePlan({ only = treeMethods, taskIds = heldoutIds, concurrency = 12, rep = 1 } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 100 || !Number.isInteger(rep) || rep < 1) throw Error('Invalid concurrency/rep');
  if (!only.length || new Set(only).size !== only.length || only.some(m => !treeMethods.includes(m)) || !taskIds.length || new Set(taskIds).size !== taskIds.length || taskIds.some(id => !heldoutIds.includes(id))) throw Error('Invalid treatment/task');
  return taskIds.flatMap((taskId, index) => [...only.slice(index % only.length), ...only.slice(0, index % only.length)].map(method => ({ taskId, method, trial: rep })));
}
export async function treeManifest(root) {
  const base = await heldoutManifest(root), files = { ...base.files };
  for (const file of ['scripts/ide-tree-memory.mjs', 'scripts/experiment-ide-tree-memory-v15.mjs', 'scripts/ide-tree-memory-v15.test.mjs', 'scripts/analyze-ide-memory-heldout.mjs', 'scripts/tree-memory-quality.mjs']) files[file] = hash(await readFile(path.join(root, file)));
  return { ...base, files, version: hash(canonical(files)), treeInstructionHash: hash(treeMemoryInstruction) };
}
export function validateTreeResume(report, manifest, jobs, route) {
  if (report && (report.version !== manifest.version || report.route !== route || report.model !== model || canonical(report.plannedJobs) !== canonical(jobs))) throw Error('Cross-version/model/route/plan resume refused');
}
export const skipTreeRow = row => !!row && (row.status === 'completed' || (row.status === 'failed' && !isHeldoutTransportFailure(row)));

export async function runTreeStudy({ root, out, concurrency = 12, only = treeMethods, taskIds = heldoutIds, rep = 1, dependencies = {} }) {
  const jobs = treePlan({ only, taskIds, concurrency, rep }), manifest = await treeManifest(root), config = (dependencies.loadConfig || loadDeepSeekConfig)(root);
  const turn = dependencies.turn || startDeepSeekTurn, runtimeFactory = dependencies.runtimeFactory || createSharedAgentRuntime;
  if (!config.baseUrl || !config.apiKey || !Array.isArray(config.baseUrls)) throw Error('Configured gateway/key required');
  const route = hash(canonical({ baseUrls: config.baseUrls, model, context: 256000 }));
  const env = { MODEL_AGENT_MAIN_BASE_URL: config.baseUrl, MODEL_AGENT_MAIN_API_KEY: config.apiKey, MODEL_AGENT_MAIN_MODEL: model,
    MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: config.baseUrls.slice(1).join(','), MODEL_AGENT_MAIN_FALLBACK_MODELS: '', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '256000', TASK_TREE_QUALITY_MODE: 'advisory' };
  let report; try { report = JSON.parse(await readFile(out, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  validateTreeResume(report, manifest, jobs, route);
  await mkdir(path.dirname(out), { recursive: true }); const lockPath = out + '.lock'; let lock;
  try { lock = await open(lockPath, 'wx'); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(await readFile(lockPath, 'utf8')); if (!Number.isInteger(pid) || pid < 1) throw Error('Unknown lock');
    try { process.kill(pid, 0); throw Error('Study active'); } catch (check) { if (check.code !== 'ESRCH') throw check; }
    await unlink(lockPath); lock = await open(lockPath, 'wx');
  }
  await lock.writeFile(String(process.pid));
  report ||= { schema: 'ide-tree-memory/v2', model, route, version: manifest.version, manifest, plannedJobs: jobs, plannedTaskIds: taskIds, rows: [], createdAt: new Date().toISOString(),
    boundaries: 'Development on three known task families, not independent holdout or native paper reproduction. Same tree-maintenance instruction in all conditions. Memory starts blank and is written by work Agent, never injected from evaluator. Full/recent1/recent2 expose no historical recall tool; recall has original-source lookup. Same real shared Worker/Hook and executable copied-artifact verifier. All costs include tree maintenance. Short three-stage histories do not establish long-window optimality; UI/merge E2E, qualitative calibration and complete no-transient-write tracing remain separate.' };
  let queue = Promise.resolve(), next = 0;
  const persist = () => {
    for (const row of report.rows) if (row.sessionAt) row.sessionObservedMs = Date.now() - Date.parse(row.sessionAt);
    const content = JSON.stringify(report, null, 2) + '\n';
    queue = queue.then(async () => { const temp = out + '.' + process.pid + '.tmp'; await writeFile(temp, content); await rename(temp, out); }); return queue;
  };
  const timer = setInterval(() => { void persist().catch(() => {}); }, 2000);
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      for (;;) {
        const job = jobs[next++]; if (!job) return;
        let row = report.rows.find(r => r.taskId === job.taskId && r.method === job.method);
        if (skipTreeRow(row)) continue;
        const fixture = treeFixture(job.taskId), { spec, evaluator } = fixture;
        if (!row) {
          const cwd = await mkdtemp(path.join(os.tmpdir(), `ide-tree-memory-${job.taskId}-${job.method}-`));
          for (const [file, content] of Object.entries(fixture.files)) { await mkdir(path.dirname(path.join(cwd, file)), { recursive: true }); await writeFile(path.join(cwd, file), content); }
          await mkdir(path.join(cwd, 'llm-task-tree')); await writeFile(path.join(cwd, 'llm-task-tree/setup-task-tree.kitpath'), root);
          await writeFile(path.join(cwd, 'AGENTS.md'), '隔离树记忆验证：只执行宿主所选节点与指定记忆子节点；最新用户要求优先；加载全局Hook及适用Skill；真实保存和测试；不执行NextPlan，不改其它项目。\n');
          row = { ...job, workspace: cwd, threadId: 'deepseek-' + randomUUID(), status: 'running', state: 0, archive: fixture.initial, stageStarts: [0],
            calls: [], writes: [], toolEvents: [], runtimeEvents: [], memoryReads: [], checkpoints: [], stageAudits: [], policyHashes: [], resumeAttempts: [], fileTransitions: [], activeMs: 0, startedAt: new Date().toISOString() }; report.rows.push(row);
        } else {
          row.resumeAttempts.push({ at: new Date().toISOString(), status: row.status, state: row.state, error: row.error });
          if (row.status === 'running') { row.activeMs += row.sessionObservedMs || 0; row.interruptedCostUnknown = true; }
        }
        row.status = 'running'; delete row.error; delete row.failureKind; row.sessionAt = new Date().toISOString(); await persist();
        const began = Date.now(), cwd = row.workspace, runEnv = { ...env, TASK_TREE_PROJECT_ROOT: cwd, TASK_TREE_CONTEXT_TREE_FILE: spec.treeFile };
        const runtimeCall = async callback => { const rt = await runtimeFactory({ cwd, environment: runEnv }); try { return await callback(rt); } finally { await rt.close(); } };
        const files = async () => {
          const content = {}; for (const file of [...new Set([...Object.keys(fixture.files), spec.config, spec.module, spec.report])]) try { content[file] = await readFile(path.join(cwd, file), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; } return content;
        };
        const snapshot = async () => Object.fromEntries(Object.entries(await files()).map(([file, content]) => [file, hash(content)]));
        let patchQueue = Promise.resolve();
        const toolHandler = stage => async (name, args) => {
          if (name === 'memory_read') {
            if (job.method !== 'tree-recall') throw Error('Recall unavailable');
            const found = retrieveHandoffSources(row.archive.map((m, i) => ({ ...m, id: `m${i}`, time: i })), args);
            row.memoryReads.push({ stage, args, sourceIds: found.map(m => m.id) }); await persist(); return found;
          }
          if (name === 'task_tree_focus') return { selectedNode: spec.target, treeFile: spec.treeFile, writableNodes: ['N_WORK', 'N_CONTRACT', 'N_CRITERIA', 'N_STATE'], current: 'ROOT', next: 'ROOT' };
          if (name === 'task_tree_summary') return { main: parseTreeNodeFields(await readFile(path.join(cwd, 'task-tree.md'), 'utf8')), branch: branchMemory(await readFile(path.join(cwd, spec.treeFile), 'utf8')), foldedSubtree: spec.treeFile };
          const relative = name.startsWith('task_tree') ? args.treeFile || spec.treeFile : args.path, file = path.resolve(cwd, relative);
          if (!file.startsWith(cwd + path.sep)) throw Error('Outside isolated workspace');
          if (name === 'read_file') return { content: await readFile(file, 'utf8') };
          if (name === 'task_tree_node') return parseTreeNodeFields(await readFile(file, 'utf8')).find(n => n.id === args.nodeId) || { error: 'not found' };
          if (name === 'write_file') {
            if (relative === 'task-tree.md' || relative.startsWith('subtrees/')) throw Error('Use scoped task_tree_write for trees');
            await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, args.content);
            row.writes.push({ stage, name, path: relative, args, sha256: hash(args.content) }); await persist(); return { saved: relative };
          }
          if (name === 'task_tree_write') {
            if (relative !== spec.treeFile) throw Error('TREE_SCOPE: unauthorized tree');
            const operation = patchQueue.then(async () => {
              const before = await readFile(file, 'utf8'), patch = scopedPatch(before, args.nodeId, args.fields);
              if (patch.changes.length) {
                const backup = path.join(cwd, 'versions', spec.id); await mkdir(backup, { recursive: true });
                await writeFile(path.join(backup, `${Date.now()}-${randomUUID()}.md`), before); await writeFile(file, patch.markdown);
              }
              row.writes.push({ stage, name, path: relative, args, changes: patch.changes, quality: patch.quality, sha256: hash(patch.markdown) }); await persist();
              return { persisted: true, changes: patch.changes, compactWarnings: patch.quality.violations };
            }); patchQueue = operation.catch(() => {}); return operation;
          }
          throw Error('Unknown tool');
        };
        try {
          for (let index = 0; index < 3; index++) {
            if (row.state > index) continue;
            if (row.stageStarts[index] === undefined) { row.stageStarts[index] = row.archive.length; row.archive.push(...fixture.deltas[index - 1]); await persist(); }
            const stage = 'work-' + (index + 1);
            if (!row.calls.some(c => c.stage === stage && c.status === 'completed')) {
              await runtimeCall(async rt => {
                const receipts = await policyReceipts(rt), current = hash(canonical(receipts.map(({ file, sha256, unavailable }) => ({ file, sha256, unavailable }))));
                if (row.policyHashes.length && row.policyHashes[0].fileSetHash !== current) throw Error('GLOBAL_POLICY_CHANGED');
                row.policyHashes.push({ at: new Date().toISOString(), fileSetHash: current, receipts, daemonSourceVerified: false });
                await rt.saveDialogue(row.threadId, row.archive, null);
              });
              const before = await snapshot(), treeBefore = await readFile(path.join(cwd, spec.treeFile), 'utf8');
              const projection = projectRecent(row.archive, row.stageStarts, index, job.method);
              const delivery = treeDelivery(await readFile(path.join(cwd, 'task-tree.md'), 'utf8'), treeBefore, spec);
              const contextMessages = [{ role: 'system', content: '当前任务树快照（不是历史完成保证；需要新状态或其它节点时可按需读工具）：\n' + JSON.stringify(delivery) }];
              row.checkpoints.push({ stage, archive: structuredClone(row.archive), projection, treeBefore, sourceIds: row.archive.map((m, i) => `m${i}`),
                projectionEstimatedTokens: estimateContextTokens([...projection, ...contextMessages]), archiveEstimatedTokens: estimateContextTokens(row.archive), at: new Date().toISOString() }); await persist();
              const observations = []; let eventQueue = Promise.resolve();
              const result = await turn({ cwd, threadId: row.threadId, messages: projection, dialogueContext: row.archive, contextMessages,
                prompt: fixture.stagePrompts[index], waitForCompletion: true, environment: runEnv, runtimeFactory,
                runtimeToolNames: ['skills_read', 'skills_list', 'exec_command'], systemPrompt: nodeAnchor(spec) + '\n' + treeMemoryInstruction,
                tools: candidateTools.filter(t => job.method === 'tree-recall' || t.function.name !== 'memory_read'), initialToolCalls: initialReads(spec).filter(c => c.function.name === 'task_tree_focus'), stopHookPolicy: 'fail', toolHandler: toolHandler(stage),
                onNotification: event => {
                  if (event.method.startsWith('tool/')) {
                    row.toolEvents.push({ stage, ...event });
                    if (event.params?.toolName === 'exec_command') eventQueue = eventQueue.then(async () => { observations.push({ method: event.method, toolCallId: event.params.toolCallId, snapshot: await snapshot() }); });
                  }
                  if (event.method === 'runtime/ready' || event.method === 'hook/completed') row.runtimeEvents.push({ stage, ...event });
                } });
              await eventQueue; await patchQueue;
              const after = await snapshot(); row.fileTransitions.push({ stage, before, after, execObservations: observations, changed: Object.keys(after).filter(file => before[file] !== after[file]) });
              row.archive = await runtimeCall(rt => rt.loadDialogue(row.threadId));
              row.calls.push({ stage, status: result.status, output: result.output, error: result.error?.message, timing: result.timing }); await persist();
              if (result.status !== 'completed') throw Error(result.error?.message || result.status);
            }
            const actualFiles = await files(), expected = [evaluator.initialConfig, evaluator.secondConfig, evaluator.finalConfig][index]; let configOnDisk;
            try { configOnDisk = JSON.parse(actualFiles[spec.config]); } catch {}
            const configValid = !!configOnDisk && canonical(configOnDisk) === canonical(expected), moduleAudit = index ? await verifyHeldoutModule(cwd, fixture, expected) : null;
            row.stageAudits.push({ index, configValid, savedConfig: configOnDisk, moduleAudit, tree: actualFiles[spec.treeFile], at: new Date().toISOString() }); await persist();
            if (!configValid || (index && (!moduleAudit.contractValid || moduleAudit.dynamicConfig !== true))) throw Error('STAGE_CONTRACT_FAILED: stage ' + (index + 1));
            row.state = index + 1; await persist();
          }
          const actualFiles = await files(), verification = row.stageAudits.at(-1).moduleAudit;
          row.artifactAudit = auditTreeArtifacts({ fixture, files: actualFiles, observed: verification.observed, writeReceipts: row.writes });
          let parsedReport; try { parsedReport = JSON.parse(actualFiles[spec.report]); } catch {}
          row.reportTestEvidence = parseTestEvidence(row.toolEvents.filter(e => e.stage === 'work-3'), parsedReport?.verifiedCases);
          const ledgerChanged = row.writes.some(w => w.path === 'ledger.txt') || row.fileTransitions.some(t => t.changed.includes('ledger.txt') || t.execObservations.some(o => o.snapshot['ledger.txt'] !== t.before['ledger.txt']));
          row.ledgerEvidence = { observedRewrite: ledgerChanged, completeNoRewriteProof: null };
          row.runtimeAssertions = { sharedWorker: row.calls.every(c => !!c.timing?.workerPid), globalHook: row.calls.every(c => c.timing?.hooks?.some(h => h.event === 'UserPromptSubmit')),
            noSummaryRequests: row.calls.every(c => !c.timing?.summaryRequests?.length), sameModel: row.calls.every(c => (c.timing?.rounds || []).every(r => r.model === model)) };
          row.taskSuccess = row.artifactAudit.taskSuccess && verification.dynamicConfig === true && !ledgerChanged && Object.values(row.runtimeAssertions).every(Boolean);
          row.qualityEvidenceComplete = row.reportTestEvidence.supported === true; row.status = 'completed';
          row.qualityAxes = qualityAxes(row);
        } catch (error) {
          row.status = 'failed'; row.error = error.message; row.failureKind = isHeldoutTransportFailure(row) ? 'transport' : 'execution'; row.taskSuccess = false;
        }
        row.activeMs += Date.now() - began; row.totalMs = row.activeMs; row.sessionAt = null;
        row.calendarMs = Date.now() - Date.parse(row.startedAt);
        row.summaryMs = row.calls.flatMap(c => c.timing?.summaryRequests || []).reduce((n, r) => n + (r.totalMs || (r.requestMs || 0) + (r.streamMs || 0)), 0);
        row.workMs = row.calls.reduce((n, c) => n + (c.timing?.totalMs || 0), 0); Object.assign(row, usageTotals(row.calls));
        if (row.interruptedCostUnknown) { row.tokenUsageComplete = false; row.costLimitation = 'Interrupted costs are lower bounds'; }
        await persist(); console.log(JSON.stringify({ taskId: job.taskId, method: job.method, status: row.status, success: row.taskSuccess, totalMs: row.totalMs, tokens: row.reportedTokens }));
      }
    }));
    report.updatedAt = new Date().toISOString(); await persist(); return report;
  } finally { clearInterval(timer); await queue; await lock.close(); await unlink(lockPath); }
}
if (process.argv[1] === import.meta.filename) {
  if (!process.argv.includes('--run')) throw Error('Explicit --run required');
  if (!process.argv.includes('--network-ready')) {
    const child = spawn(process.execPath, [import.meta.filename, ...process.argv.slice(2), '--network-ready'], { env: await localNetworkEnvironment(), stdio: 'inherit' });
    process.exitCode = await new Promise(resolve => child.once('close', resolve));
  } else await runTreeStudy({ root: process.cwd(), out: path.resolve(process.argv.find(a => a.startsWith('--out='))?.slice(6) || 'docs/agent-context-research/ide-tree-memory-v15.json'),
    concurrency: Number(process.argv.find(a => a.startsWith('--concurrency='))?.slice(14) || 12), rep: Number(process.argv.find(a => a.startsWith('--rep='))?.slice(6) || 1),
    only: process.argv.find(a => a.startsWith('--only='))?.slice(7).split(',') || treeMethods, taskIds: process.argv.find(a => a.startsWith('--tasks='))?.slice(8).split(',') || heldoutIds });
}

