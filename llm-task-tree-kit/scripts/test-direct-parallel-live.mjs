import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { findChromium } from '../server/graph-render.js';
import { mergeIndependentTreeFields } from '../server/tree-field-merge.js';
import { diffTreeMarkdown } from '../server/tree-diff.js';
import { promisify } from 'node:util';

// Real browser clicks -> IDE HTTP -> shared Worker/tools -> local model fixture
// -> isolated Git worktrees -> independent reviews -> live tree merge.
const source = path.resolve(import.meta.dirname, '..');
const runtime = path.resolve(process.env.TASK_TREE_RUNTIME_ROOT || source);
const exec = promisify(execFile);
const project = await mkdtemp(path.join(os.tmpdir(), 'direct-parallel-ui-'));
const codexHome = await mkdtemp(path.join(os.tmpdir(), 'direct-parallel-home-'));
const tree = `# LLM Task Graph

## ROOT - 项目
- Problem: 两个节点的结果都应保留。

## A - A节点
- Problem: 完成A。
- NextIdea: 写入A的实际结果。
- CurrentResult:

## B - B节点
- Problem: 完成B。
- NextIdea: 写入B的实际结果。
- CurrentResult:

# GraphState
- Current: ROOT
- Next: ROOT

# Edges
## E1 - A
- Endpoints: ROOT, A
## E2 - B
- Endpoints: ROOT, B
`;
await writeFile(path.join(project, 'task-tree.md'), tree);
let activeWorkRequests = 0, maximumConcurrentRequests = 0, reviewRequests = 0;
const providerErrors = [];
const provider = http.createServer(async (req, res) => {
  try {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    const content = input.messages.map(message => typeof message.content === 'string' ? message.content : '').join('\n');
    const send = (message, finishReason = 'stop') => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: finishReason }] }));
    };
    if (content.includes('【独立合并检查】')) {
      reviewRequests++;
      assert.match(content, /完整差异/);
      send({ content: '{"verdict":"pass","reason":"已核对真实改动"}' });
      return;
    }
    const nodeId = content.match(/执行节点：(A|B)/)?.[1];
    assert.ok(nodeId, `work request must name the selected node; roles=${input.messages.map(message => message.role).join(',')}; sample=${content.slice(-900)}`);
    const wroteTree = input.messages.some(message => message.role === 'assistant' && message.tool_calls?.some(call => call.function?.name === 'task_tree_write'));
    if (wroteTree) {
      send({ content: `${nodeId} 已写入任务树并完成。` });
      return;
    }
    activeWorkRequests++;
    maximumConcurrentRequests = Math.max(maximumConcurrentRequests, activeWorkRequests);
    await new Promise(resolve => setTimeout(resolve, 1000));
    activeWorkRequests--;
    send({ content: null, tool_calls: [{ id: `write-${nodeId}`, type: 'function', function: {
      name: 'task_tree_write', arguments: JSON.stringify({ nodeId, fields: { CurrentResult: `${nodeId}已完成` }, reason: `节点${nodeId}执行完成` })
    } }] }, 'tool_calls');
  } catch (error) {
    providerErrors.push(error.message);
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: error.message } }));
  }
});
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));

let child, browser, runs = [];
const workerPids = new Set();
const startedAt = Date.now();
async function waitFor(callback, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await callback();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`等待 ${label} 超时`);
}
try {
  child = spawn(process.execPath, [path.join(runtime, 'server.js')], {
    cwd: source, stdio: ['ignore', 'pipe', 'pipe'], env: {
      ...process.env, CODEX_HOME: codexHome, PORT: '0', TASK_TREE_PROJECT_ROOT: project,
      TASK_TREE_GLOBAL_ENV_FILE: path.join(project, 'global.env'), TASK_TREE_QUALITY_MODE: 'advisory',
      MODEL_AGENT_MAIN_BASE_URL: `http://127.0.0.1:${provider.address().port}`,
      MODEL_AGENT_MAIN_API_KEY: 'local-fixture-not-a-secret', MODEL_AGENT_MAIN_MODEL: 'local-fixture'
    }
  });
  const url = await new Promise((resolve, reject) => {
    let output = '', errors = '';
    const timer = setTimeout(() => reject(new Error(`IDE 启动超时：${errors}`)), 15000);
    child.stderr.on('data', chunk => { errors += chunk; });
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once('error', reject);
  });
  const { chromium } = createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
  const executablePath = findChromium();
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.locator('.graphNode[data-node-id="A"]').waitFor({ state: 'attached' });
  if (await page.locator('#projectOverviewDialog').evaluate(element => element.open)) await page.locator('#projectOverviewClose').click();
  await page.evaluate(() => openFocusLens('A'));
  await page.locator('[data-focus-lens-action="run-agent"]').click();
  await waitFor(async () => (await (await fetch(`${url}/api/codex/runs`)).json()).runs.some(run => run.nodeId === 'A'), 'A 启动');
  if (await page.locator('#directRunDialog').evaluate(element => element.open)) await page.locator('#directRunDialogClose').click();
  await page.evaluate(() => openFocusLens('B'));
  await page.locator('[data-focus-lens-action="run-agent"]').click();
  runs = await waitFor(async () => {
    const current = (await (await fetch(`${url}/api/codex/runs`)).json()).runs;
    return current.length === 2 && current.every(run => ['completed', 'failed', 'stopped'].includes(run.status)) ? current : null;
  }, '两个节点完成');
  for (const run of runs) for (const event of run.events || []) {
    const pid = Number(event.type === 'runtime/ready' ? event.worker?.pid : 0);
    if (Number.isInteger(pid) && pid > 0) workerPids.add(pid);
  }
  if (providerErrors.length) {
    const details = [];
    for (const run of runs) {
      if (!run.workspacePath) continue;
      const base = (await exec('git', ['show', 'HEAD:task-tree.md'], { cwd: run.workspacePath })).stdout;
      const ours = await readFile(path.join(project, 'task-tree.md'), 'utf8');
      const theirs = await readFile(path.join(run.workspacePath, 'task-tree.md'), 'utf8');
      details.push({ nodeId: run.nodeId, status: run.status, error: run.error,
        ours: diffTreeMarkdown(base, ours).map(change => `${change.nodeId}.${change.field}`),
        theirs: diffTreeMarkdown(base, theirs).map(change => `${change.nodeId}.${change.field}`),
        semanticMerge: mergeIndependentTreeFields(base, ours, theirs) !== null });
    }
    console.log(JSON.stringify({ conflictDiagnostics: details }));
  }
  assert.deepEqual(providerErrors, []);
  assert.ok(workerPids.size >= 1, 'fixture workers must be identifiable for cleanup');
  assert.equal(maximumConcurrentRequests, 2, 'the two selected nodes must reach the provider concurrently');
  assert.equal(reviewRequests, 2);
  for (const run of runs) {
    assert.equal(run.status, 'completed', run.error);
    assert.ok(run.changedFiles.includes('task-tree.md'));
    assert.ok(run.appliedFiles.includes('task-tree.md'));
    assert.equal(run.progress.phase, 'completed');
  }
  const persisted = await readFile(path.join(project, 'task-tree.md'), 'utf8');
  assert.match(persisted, /A已完成/);
  assert.match(persisted, /B已完成/);
  assert.match(persisted, /- Current: ROOT/);
  assert.match(persisted, /- Next: ROOT/);
  console.log(JSON.stringify({ ok: true, realBrowserClicks: 2, concurrentProviderRequests: maximumConcurrentRequests,
    independentReviews: reviewRequests, completedRuns: runs.length, bothTreeFieldsPreserved: true,
    fixtureWorkers: workerPids.size,
    elapsedMs: Date.now() - startedAt }));
} finally {
  await browser?.close();
  if (child && !child.killed) { child.kill('SIGTERM'); await once(child, 'exit'); }
  for (const pid of workerPids) try { process.kill(pid, 'SIGTERM'); } catch {}
  await new Promise(resolve => provider.close(resolve));
  await rm(project, { recursive: true, force: true });
  await rm(codexHome, { recursive: true, force: true });
}
