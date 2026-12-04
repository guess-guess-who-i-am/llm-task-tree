// Independent, resumable audit of immutable recorded stages. No work reruns.
import { readFile, writeFile, mkdir, rename, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { sha256 } from './tree-memory-quality.mjs';
import { readerPrompt, reviewerPrompt, calibrationCases as allCalibrationCases, parseGate, scoreReader, nodeEvidence } from './tree-memory-gate-v16.mjs';
const calibrationCases=()=>allCalibrationCases().filter(c=>c.kind==='reviewer');
function reviewCase(row){
  const tree=row.stageAudits?.at(-1)?.tree;
  if(row.status!=='completed'||!tree)return null;
  return {review:{tree:nodeEvidence(tree),dialogue:row.archive.map((m,i)=>({id:'d'+i,role:m.role,content:m.content})),audit:[{id:'stage-verification',content:JSON.stringify(row.stageAudits.map(a=>({stage:a.stage,configValid:a.configValid,reportValid:a.reportValid,contractValid:a.verification?.contractValid,dynamicConfig:a.verification?.dynamicConfig,testEvidence:a.evidence?.supported})))}]}};
}
import { usageTotals } from './experiment-ide-handoff-global-contract.mjs';

async function pool(items, concurrency, callback) {
  let next = 0;
  const settled = await Promise.allSettled(Array.from({ length: Math.min(items.length, concurrency) }, async () => {
    for (;;) { const item = items[next++]; if (!item) return; await callback(item); }
  }));
  const failed = settled.filter(r => r.status === 'rejected');
  if (failed.length) throw new AggregateError(failed.map(r => r.reason), 'Audit jobs failed after all workers settled');
}

export async function auditTreeSnapshot({ sourceText, out, root = process.cwd(), run = false, concurrency = 16, turn, environment = {} }) {
  if (!run) throw Error('Explicit --run required for model audit');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 100) throw Error('Invalid concurrency');
  const source = JSON.parse(sourceText);
  if(!['tree-dialogue-continuation/v20','tree-dialogue-continuation/v22'].includes(source.schema))throw Error('CONTINUATION_STUDY_REQUIRED');
  const analysis={schema:source.schema,completed:source.rows.filter(r=>r.status==='completed').length};
  const binding = { sourceSha256: sha256(sourceText), readerPrompt: sha256(readerPrompt), reviewerPrompt: sha256(reviewerPrompt),
    gates: sha256(await readFile(new URL('./tree-memory-gate.mjs', import.meta.url))),
    runner: sha256(await readFile(import.meta.filename)), calibration: sha256(JSON.stringify(calibrationCases())), model: 'glm-5.3' };
  if (!out) throw Error('Independent audit output required');
  await mkdir(path.dirname(out), { recursive: true });
  let lock;
  const lockPath = out + '.lock';
  try { lock = await open(lockPath, 'wx'); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(await readFile(lockPath, 'utf8'));
    if (!Number.isInteger(pid) || pid < 1) throw Error('Unknown audit lock');
    try { process.kill(pid, 0); throw Error('Audit active'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    await unlink(lockPath); lock = await open(lockPath, 'wx');
  }
  await lock.writeFile(String(process.pid));
  let queue = Promise.resolve(), saved;
  try {
    try { saved = JSON.parse(await readFile(out, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (saved && JSON.stringify(saved.binding) !== JSON.stringify(binding)) throw Error('Frozen audit changed; use another output');
    saved ||= { schema: 'continuation-quality-audit/v23', binding, analysis, calibration: [], attempts: [], rows: [], createdAt: new Date().toISOString(),
      limitation: 'Reviews are blinded to method labels, not task contents. No recall quiz or treatment reruns. Qualitative axes are calibrated LLM proxy judgements, not a human usability study. No historical scores changed. Full-history/short-window reader inputs are blinded to treatment names; expected answers stay supervisor-only.' };
    const persist = () => {
      saved.updatedAt = new Date().toISOString();
      saved.cost = { reportedTokens: saved.attempts.reduce((n, a) => n + (a.reportedTokens || 0), 0),
        usageComplete: saved.attempts.length > 0 && saved.attempts.every(a => a.tokenUsageComplete),
        sumModelMs: saved.attempts.reduce((n, a) => n + (a.timing?.totalMs || 0), 0),
        wallMs: Date.now() - Date.parse(saved.createdAt), excludedFromTreatment: true };
      const text = JSON.stringify(saved, null, 2) + '\n', temp = out + '.' + randomUUID() + '.tmp';
      queue = queue.then(async () => { await writeFile(temp, text); await rename(temp, out); }); return queue;
    };
    if (!turn) turn = (await import('../server/deepseek-run.js')).startDeepSeekTurn;
    const ask = async (id, kind, input) => {
      const inputHash = sha256(JSON.stringify(input));
      const prior = saved.attempts.findLast(a => a.id === id && a.inputHash === inputHash && a.valid && a.status === 'completed');
      if (prior) return prior;
      const a = { id, kind, inputHash, input, status: 'running', startedAt: new Date().toISOString() };
      saved.attempts.push(a); await persist();
      try {
        const result = await turn({ cwd: root, model: binding.model, waitForCompletion: true,
          environment: { ...environment, MODEL_AGENT_MAIN_MODEL: binding.model, MODEL_AGENT_MAIN_FALLBACK_MODELS: '', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '256000' },
          messages: [{ role: 'system', content: kind === 'reader' ? readerPrompt : reviewerPrompt }, { role: 'user', content: JSON.stringify(input) }],
          responseFormat: { type: 'json_object' }, runtimeFactory: async () => ({ systemPrompt: '只审查证据，不执行工程工作或工具。', tools: [], skillCount: 0, hookSources: [], hooks: async () => ({ context: '', blocked: false }) }) });
        Object.assign(a, { status: result.status, output: result.output, error: result.error?.message, timing: result.timing },
          result.status === 'completed' ? parseGate(result.output, input, kind) : { valid: false },
          usageTotals([{ timing: result.timing }]));
        const rounds = result.timing?.rounds || [];
        if (!rounds.length || rounds.some(r => r.model !== binding.model) || result.timing?.summaryRequests?.length) {
          a.valid = false; a.error = 'Model mismatch/missing receipt or evidence compacted';
        }
      } catch (e) { Object.assign(a, { status: 'failed', valid: false, error: e.message, tokenUsageComplete: false }); }
      a.finishedAt = new Date().toISOString(); await persist(); return a;
    };
    saved.calibration = [];
    await pool(calibrationCases(), concurrency, async c => {
      const a = await ask('calibration:' + c.id, c.kind, c.input);
      const correct = a.valid && a.status === 'completed' && (c.kind === 'reader'
        ? scoreReader(a.value, c.expected).allRecovered
        : Object.entries(c.expected).every(([axis, expected]) => a.value.axes[axis].outcome === expected));
      saved.calibration.push({ id: c.id, kind: c.kind, correct, valid: a.valid, observed: a.value, expected: c.expected }); await persist();
    });
    saved.calibrated = saved.calibration.length === calibrationCases().length && saved.calibration.every(c => c.correct);
    await persist();
    if (!saved.calibrated) return saved;
    const jobs = source.rows.flatMap(row => {
      const cases = reviewCase(row);
      return cases ? ['review'].map(arm => ({ row, cases, arm })) : [];
    });
    await pool(jobs, concurrency, async ({ row, cases, arm }) => {
      const id = JSON.stringify([row.taskId, row.method, row.trial ?? 1, arm]);
      const a = await ask(id, arm === 'review' ? 'reviewer' : 'reader', cases[arm]);
      const result = { id, taskId: row.taskId, method: row.method, arm, status: a.status, valid: a.valid,
        attemptIndex: saved.attempts.indexOf(a), score: a.valid && a.status === 'completed'
          ? arm === 'review' ? a.value.axes : scoreReader(a.value, cases.expected) : null };
      const old = saved.rows.findIndex(r => r.id === id);
      if (old >= 0) saved.rows[old] = result; else saved.rows.push(result);
      await persist();
      console.log(JSON.stringify({ taskId: row.taskId, method: row.method, arm, valid: result.valid, score: result.score }));
    });
    return saved;
  } finally { await queue; await lock.close(); await unlink(lockPath); }
}

if (process.argv[1] === import.meta.filename) {
  if (!process.argv.includes('--run')) throw Error('Explicit --run required');
  // NODE_USE_ENV_PROXY must be set before Node/fetch initializes its dispatcher.
  // Passing it only as model configuration does not configure the process.
  if (!process.argv.includes('--network-ready')) {
    const { localNetworkEnvironment } = await import('../server/network-environment.js');
    const child = spawn(process.execPath, [import.meta.filename, ...process.argv.slice(2), '--network-ready'],
      { env: await localNetworkEnvironment(), stdio: 'inherit' });
    process.exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  } else {
  const file = process.argv.slice(2).find(a => !a.startsWith('--'));
  if (!file) throw Error('Pass study JSON');
  const out = path.resolve(process.argv.find(a => a.startsWith('--out='))?.slice(6) || file.replace(/\.json$/, '.quality-audit.json'));
  // Store a stable snapshot before requests, so ongoing transport recovery
  // cannot silently change the audit input between runs or after shutdown.
  const snapshotFile = out + '.source.json'; let sourceText;
  try { sourceText = await readFile(snapshotFile, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    sourceText = await readFile(file, 'utf8'); await writeFile(snapshotFile, sourceText, { flag: 'wx' });
  }
  const { localNetworkEnvironment } = await import('../server/network-environment.js');
  const result = await auditTreeSnapshot({ sourceText, out, run: true, environment: await localNetworkEnvironment(),
    concurrency: Number(process.argv.find(a => a.startsWith('--concurrency='))?.slice(14) || 16) });
  console.log(JSON.stringify({ calibrated: result.calibrated, rows: result.rows.length, cost: result.cost }));
  }
}

