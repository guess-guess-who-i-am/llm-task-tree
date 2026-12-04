import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import path from 'node:path';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { suites } from './benchmark-node-granularity.mjs';

const source = path.resolve(import.meta.dirname, '..');
const output = path.join(source, 'docs/glm-review-effort-live.json');
const sourceEvidence = path.join(source, 'docs/node-granularity-glm-dedup-128k-live.json');
const hash = text => createHash('sha256').update(text).digest('hex');
const cases = [
  { family: 'small', sourceId: 'small-w1-r0', dialogueFile: '/Users/pku1727/.codex/task-tree-dialogues/deepseek-977dcd3e-93c1-47c8-804a-9dd474284b0d.json',
    from: 'Array.from(s).slice(0, n).join("")', to: 's.slice(0, n)' },
  { family: 'medium', sourceId: 'medium-w8-r0', dialogueFile: '/Users/pku1727/.codex/task-tree-dialogues/deepseek-cb8535cc-65a3-4229-8e29-20c9cdc73b63.json',
    from: 'const fields = [];', to: 'const fields = ["BROKEN"];' }
];

if (process.argv.includes('--case')) {
  const config = JSON.parse(process.argv[process.argv.indexOf('--case') + 1]);
  // Only this isolated child decorates the outgoing request; production defaults stay unchanged.
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = (url, init) => {
    const body = JSON.parse(init.body);
    body.reasoning_effort = config.effort;
    requests.push({ requestSha256: hash(JSON.stringify(body)), inputBytes: Buffer.byteLength(JSON.stringify(body)), effort: body.reasoning_effort });
    return originalFetch(url, { ...init, body: JSON.stringify(body) });
  };
  const result = await startDeepSeekTurn({ cwd: config.fixture, model: 'glm-5.3',
    environment: { TASK_TREE_GLOBAL_ENV_FILE: '/Library/hyf/并行ide/.env', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '131072', TASK_TREE_QUALITY_MODE: 'advisory' },
    prompt: config.prompt, runtimeToolNames: [], responseFormat: { type: 'json_object' },
    forceNewThread: true, waitForCompletion: true, completionTimeoutMs: 600000 });
  let verdict;
  try { verdict = JSON.parse(result.output); } catch {}
  process.stdout.write(JSON.stringify({ id: config.id, status: result.status, expected: config.expected,
    verdict, correct: result.status === 'completed' && verdict?.verdict === config.expected,
    output: result.output, reasoningChars: result.reasoning?.length || 0, error: result.error?.message,
    timing: result.timing, requests, finishedAt: new Date().toISOString() }) + '\n');
} else {
  const original = JSON.parse(await readFile(sourceEvidence, 'utf8'));
  const queue = [];
  for (const c of cases) {
    const sample = original.cases.find(s => s.id === c.sourceId);
    assert.ok(sample?.eligible, 'Source candidate must be completed and quality-valid');
    const stored = JSON.parse(await readFile(c.dialogueFile, 'utf8'));
    const rootKey = hash(path.resolve(sample.fixture).toLowerCase()).slice(0, 12);
    assert.ok(stored.cwd.includes(rootKey), 'Source dialogue must belong to this exact fixture');
    const prompt = stored.messages.find(m => m.role === 'user' && m.content.startsWith('【独立合并检查】') && m.content.includes('节点：BENCH\n')).content;
    const sourceCode = await readFile(path.join(sample.fixture, 'lib/part6.mjs'), 'utf8');
    assert.equal(sourceCode.split(c.from).length, 2, 'Mutation must have one code match');
    const mutatedCode = sourceCode.replace(c.from, c.to);
    const fn = (await import('data:text/javascript;base64,' + Buffer.from(mutatedCode).toString('base64'))).default;
    assert.ok(suites[c.family][6][1].some(([input, expected]) => JSON.stringify(fn(input)) !== JSON.stringify(expected)), 'Bad candidate must fail a real example');
    const section = prompt.match(/diff --git a\/lib\/part6.mjs[\s\S]*?(?=diff --git|GraphState.Current)/)?.[0];
    assert.ok(section?.includes(c.from), 'Actual review must include the mutated module');
    const bad = prompt.replace(section, section.replace(c.from, c.to));
    for (let repeat = 0; repeat < 2; repeat++) for (const degraded of [false, true]) for (const effort of ['max', 'high']) {
      queue.push({ id: `${c.family}-${degraded ? 'bad' : 'good'}-${effort}-r${repeat}`, family: c.family,
        sourceId: c.sourceId, sourceDialogue: c.dialogueFile, fixture: sample.fixture,
        effort, repeat, degraded, expected: degraded ? 'repair' : 'pass', prompt: degraded ? bad : prompt,
        promptSha256: hash(degraded ? bad : prompt), promptChars: (degraded ? bad : prompt).length,
        mutation: degraded ? { module: 6, from: c.from, to: c.to } : null });
    }
  }
  const evidence = { createdAt: new Date().toISOString(), design: { model: 'glm-5.3', efforts: ['max', 'high'], repeats: 2,
    concurrency: 8, sourceEvidence, entry: 'production startDeepSeekTurn plus process-local request decoration',
    quality: 'good actual eight-module candidate passes; targeted code defect must return repair',
    limitation: 'Review-only replay under shared load; not full execution speedup or general quality equivalence' }, cases: [] };
  let saves = Promise.resolve();
  const persist = () => { const snapshot = JSON.stringify(evidence, null, 2) + '\n'; saves = saves.then(() => writeFile(output, snapshot)); return saves; };
  await persist();
  const env = await localNetworkEnvironment();
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (queue.length) {
      const config = queue.shift();
      const record = { ...config, startedAt: new Date().toISOString() };
      delete record.prompt;
      evidence.cases.push(record); await persist();
      const child = spawn(process.execPath, [import.meta.filename, '--case', JSON.stringify(config)], { cwd: source, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
      const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
      try { Object.assign(record, JSON.parse(stdout.trim())); } catch { Object.assign(record, { status: 'failed', error: 'Child did not return JSON', stdout }); }
      Object.assign(record, { exitCode: code, stderr, finishedAt: new Date().toISOString() });
      await persist();
      console.log(JSON.stringify({ id: record.id, status: record.status, correct: record.correct, seconds: record.timing?.totalMs / 1000 }));
    }
  }));
  console.log(JSON.stringify({ output, finished: evidence.cases.length, correct: evidence.cases.filter(c => c.correct).length }));
}
