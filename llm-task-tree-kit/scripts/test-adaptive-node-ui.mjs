import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { findChromium } from '../server/graph-render.js';

const source = path.resolve(import.meta.dirname, '..');
const runtime = path.resolve(process.env.TASK_TREE_RUNTIME_ROOT || source);
const root = await mkdtemp(path.join(os.tmpdir(), 'adaptive-node-ui-'));
const project = path.join(root, 'project');
const { mkdir } = await import('node:fs/promises');
await mkdir(project);
const tree = '# LLM Task Graph\n\n## ROOT - 自动选择执行\n- Problem: 小任务直接做，大任务拆分交付。\n\n## SMALL - 单个任务\n- Problem: 更新一个结果。\n- NextIdea: [ADAPT_SMALL] 更新当前节点结果。\n\n## LARGE - 独立交付\n- Problem: 六个文件分别完成。\n- NextIdea: [ADAPT_LARGE] 生成六份独立交付物。\n\n## FAIL - 检查失败\n- NextIdea: [ADAPT_FAIL] 创建不可用的草稿并检查。\n\n## CANCEL - 可停止执行\n- NextIdea: [ADAPT_CANCEL] 执行两个较长任务。\n\n# GraphState\n- Current: ROOT\n- Next: SMALL\n\n# Edges\n';
await writeFile(path.join(project, 'task-tree.md'), tree);
const calls = [], errors = [], workers = new Set();
const debugRequests = [];
let succeeded = false;
let active = 0, maxActive = 0, reviews = 0, activeReviews = 0, maxReviews = 0;
const provider = http.createServer(async (req, res) => {
  try {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    const text = input.messages.map(m => typeof m.content === 'string' ? m.content : '').join('\n');
    const lastUser = input.messages.findLast(m => m.role === 'user')?.content || '';
    debugRequests.push({ lastUser, tools: input.messages.filter(m => m.role === 'tool'), answers: input.messages.filter(m => m.role === 'assistant') });
    const send = (message, finish = 'stop') => { if (res.destroyed) return; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: finish }] })); };
    const call = (name, args) => send({ content: null, tool_calls: [{ id: crypto.randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls');
    if (text.includes('【独立合并检查】')) {
      if (/^节点：FAIL$/m.test(lastUser)) {
        calls.push('failed-final-review');
        send({ content: JSON.stringify({ verdict: 'failed', reason: '修复后仍无法完成任务', rootCause: '测试夹具模拟的接口不匹配', caseStudy: '复现验证失败，定位首个接口边界', sources: [], solution: '统一接口后由用户决定重试' }) }); return;
      }
      if (text.includes('用户目标：') && text.includes('六份交付物已检查并逐项合入')) {
        assert.ok(text.includes('已逐项检查并合入的分支回执'));
        const patch = text.split('从基线到候选版本的完整差异：\n')[1];
        for (let i = 0; i < 6; i++) {
          assert.ok(text.includes(`part${i}.txt`), 'parent uses accepted child receipts');
          assert.ok(!patch.includes(`diff --git a/part${i}.txt`), 'parent must not review accepted child code again');
        }
      }
      reviews++; activeReviews++; maxReviews = Math.max(maxReviews, activeReviews);
      await new Promise(resolve => setTimeout(resolve, 450)); activeReviews--;
      send({ content: '{"verdict":"pass","reason":"已核对交付文件"}' }); return;
    }
    const taskId = String(lastUser).match(/^Task id: (part\d+|cancel\d+)$/m)?.[1];
    if (taskId) {
      calls.push(taskId);
      if (input.messages.some(m => m.role === 'tool' && m.name === 'exec_command')) {
        const executionNode = String(lastUser).match(/^Execution node: (\S+)$/m)?.[1];
        assert.ok(executionNode, 'worker has a concrete report node');
        assert.ok(String(lastUser).includes(`task_tree_write(nodeId=${executionNode},fields=`));
        if (!input.messages.some(m => m.role === 'tool' && m.name === 'task_tree_write')) {
          call('task_tree_write', { nodeId: executionNode, fields: { CurrentResult: `${taskId} 的实际交付物已保存` }, reason: '分支字段回写' }); return;
        }
        send({ content: `${taskId} 本轮已完成，交付物已保存。` }); return;
      }
      active++; maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, taskId.startsWith('cancel') ? 2000 : 350)); active--;
      if (taskId.startsWith('cancel')) { send({ content: '已停止前未修改文件' }); return; }
      call('exec_command', { command: `printf '交付 ${taskId}' > ${taskId}.txt` }); return;
    }
    const delegated = input.messages.findLast(m => m.role === 'tool' && m.name === 'task_tree_plan_execute');
    if (delegated) {
      const receipt = JSON.parse(delegated.content);
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      const priorWrite = input.messages.some(m => m.role === 'assistant' && m.tool_calls?.some(c => c.function.name === 'task_tree_write'));
      if (!priorWrite) { call('task_tree_write', { nodeId: 'LARGE', fields: { CurrentResult: '六份交付物已检查并逐项合入' }, reason: '汇总分支实际成果' }); return; }
      send({ content: '本轮已完成：六个并行任务都已检查并合入。' }); return;
    }
    if (lastUser.includes('[ADAPT_SMALL]')) {
      calls.push('small');
      assert.ok(input.tools.some(t => t.function.name === 'task_tree_plan_execute'));
      if (input.messages.some(m => m.role === 'assistant' && m.tool_calls?.some(c => c.function.name === 'task_tree_write'))) { send({ content: '本轮已完成：小任务直接执行。' }); return; }
      call('task_tree_write', { nodeId: 'SMALL', fields: { CurrentResult: '小任务已直接完成' }, reason: '保存实际结果' }); return;
    }
    if (lastUser.includes('[ADAPT_FAIL]')) {
      calls.push('failed-worker');
      if (!input.messages.some(m => m.role === 'tool' && m.name === 'exec_command')) {
        call('exec_command', { command: "printf '不可用草稿' > failed-draft.txt" }); return;
      }
      send({ content: '草稿交给最后检查。' }); return;
    }
    if (lastUser.includes('[ADAPT_LARGE]') || lastUser.includes('[ADAPT_CANCEL]')) {
      const cancel = lastUser.includes('[ADAPT_CANCEL]'); calls.push(cancel ? 'cancel-plan' : 'large-plan');
      call('task_tree_plan_execute', { reason: '独立交付物可以同时实现', jobs: Array.from({ length: cancel ? 2 : 6 }, (_, i) => ({ taskId: `${cancel ? 'cancel' : 'part'}${i}`, title: `交付 ${i}`, instruction: `创建 part${i}.txt，内容为交付 part${i}。只负责这一份文件。` })) }); return;
    }
    throw new Error(`unexpected model request: ${String(lastUser).slice(0, 160)}`);
  } catch (error) { errors.push(error.message); res.writeHead(500); res.end(JSON.stringify({ error: { message: error.message } })); }
});
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
let server, browser;
const waitFor = async (fn, label, ms = 45000) => { const deadline = Date.now() + ms; while (Date.now() < deadline) { const result = await fn(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 50)); } throw new Error(`timeout: ${label}`); };
try {
  server = spawn(process.execPath, [path.join(runtime, 'server.js')], { cwd: source, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, PORT: '0', CODEX_HOME: path.join(root, 'codex'), TASK_TREE_PROJECT_ROOT: project,
    TASK_TREE_GLOBAL_ENV_FILE: path.join(root, 'global.env'), TASK_TREE_QUALITY_MODE: 'advisory',
    MODEL_AGENT_MAIN_BASE_URL: `http://127.0.0.1:${provider.address().port}`, MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: '',
    TASK_TREE_PLANNER_BASE_URL: '', MODEL_AGENT_MAIN_API_KEY: 'fixture', MODEL_AGENT_MAIN_MODEL: 'fixture'
  } });
  const base = await new Promise((resolve, reject) => { let output = ''; server.stdout.on('data', chunk => { output += chunk; const match = output.match(/running at (http:\/\/127\.0\.0\.1:\d+)/); if (match) resolve(match[1]); }); server.once('error', reject); });
  const { chromium } = createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
  const executablePath = findChromium();
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.locator('.graphNode[data-node-id="SMALL"]').waitFor();
  if (await page.locator('#projectOverviewDialog').evaluate(e => e.open)) await page.locator('#projectOverviewClose').click();
  assert.equal(await page.locator('#codexParallelBtn').count(), 0);
  assert.match(await page.locator('#openInCodexBtn').innerText(), /执行/);
  const latest = async id => (await (await fetch(base + '/api/codex/runs')).json()).runs.find(run => run.nodeId === id);
  const finished = id => waitFor(async () => { const run = await latest(id); for (const event of run?.events || []) if (event.worker?.pid) workers.add(event.worker.pid); return run && ['completed', 'failed', 'stopped'].includes(run.status) ? run : null; }, `${id} complete`);
  await page.locator('.graphNode[data-node-id="SMALL"]').click();
  await page.locator('#openInCodexBtn').click();
  const small = await finished('SMALL'); assert.equal(small.status, 'completed', small.error); assert.equal(small.parallel, null);
  assert.equal(calls.filter(c => c.endsWith('-plan')).length, 0);
  await page.locator('#directRunDialogClose').click();
  await page.evaluate(() => openFocusLens('LARGE'));
  assert.equal(await page.locator('[data-focus-lens-action="run-agent"]').getAttribute('aria-label'), '执行此节点');
  await page.locator('[data-focus-lens-action="run-agent"]').click();
  await waitFor(async () => { const run = await latest('LARGE'); return run?.parallel?.jobs?.length === 6; }, 'six worker progress');
  await page.waitForSelector('.directRunParallelProgress');
  const large = await finished('LARGE'); assert.equal(large.status, 'completed', large.error);
  assert.ok(large.integrationTimings.some(sample => sample.role === 'review' && sample.timing?.rounds?.length), 'public node result exposes parent review model timings');
  assert.equal(large.parallel.jobs.length, 6); assert.ok(large.parallel.jobs.every(j => j.status === 'completed'));
  const registry = JSON.parse(await readFile(path.join(project, 'task-trees.json'), 'utf8'));
  const registered = registry.trees.find(tree => tree.id === `parallel-${large.parallel.id}`);
  assert.equal(registered.planPath, `trees/parallel-${large.parallel.id}.plan.json`, 'tree-tool reports must not discard the plan reference');
  assert.equal(calls.filter(c => c === 'large-plan').length, 1, 'one first response produces the plan; no second planner');
  assert.ok(maxActive >= 2, 'workers overlap'); assert.ok(maxReviews >= 2, 'reviews overlap');
  assert.match(await readFile(path.join(project, 'task-tree.md'), 'utf8'), /六份交付物已检查并逐项合入/);
  assert.match(await readFile(path.join(project, 'task-tree.md'), 'utf8'), /小任务已直接完成/);
  for (let i = 0; i < 6; i++) {
    assert.equal(await readFile(path.join(project, `part${i}.txt`), 'utf8'), `交付 part${i}`);
    const parallelRun = (await (await fetch(base + '/api/codex/parallel/' + large.parallel.id)).json()).run;
    const branch = parallelRun.jobs.find(job => job.taskId === `part${i}`);
    assert.ok(parallelRun.events.some(event => event.type === 'worker_integration_timing' && event.taskId === `part${i}` && event.role === 'review' && event.timing?.rounds?.length), 'parallel result exposes each worker review model timing');
    assert.match(await readFile(path.join(project, branch.subtreeFile), 'utf8'), new RegExp(`part${i} 的实际交付物已保存`));
  }
  await page.locator('#directRunDialogClose').click();
  await page.evaluate(() => openFocusLens('FAIL')); await page.locator('[data-focus-lens-action="run-agent"]').click();
  const failed = await finished('FAIL');
  assert.equal(failed.status, 'failed'); assert.equal(failed.review.verdict, 'failed');
  assert.match(failed.error, /根因：测试夹具模拟的接口不匹配/);
  assert.match(failed.error, /案例调查：复现验证失败/);
  assert.equal(calls.filter(call => call === 'failed-final-review').length, 1);
  await assert.rejects(readFile(path.join(project, 'failed-draft.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(failed.workspacePath, 'failed-draft.txt'), 'utf8'), '不可用草稿');
  await waitFor(async () => (await page.locator('#directRunDialog').innerText()).includes('接口不匹配'), 'failure details visible');
  await page.locator('#directRunDialogClose').click();
  await page.evaluate(() => openFocusLens('CANCEL')); await page.locator('[data-focus-lens-action="run-agent"]').click();
  await waitFor(() => calls.includes('cancel0') && calls.includes('cancel1'), 'children running');
  await page.locator('#directRunStopBtn').click(); const stopped = await finished('CANCEL'); assert.equal(stopped.status, 'stopped');
  assert.ok(stopped.parallel.jobs.every(j => ['stopped', 'blocked'].includes(j.status)), JSON.stringify(stopped.parallel));
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, realBrowserEntry: true, directFirstRound: true, reusedPlan: true, workers: 6, maxActive, maxReviews, reviews, branchReportsPersisted: true, childCancellation: true, failedReviewVisible: true, failedCandidatePreserved: true }));
  succeeded = true;
} finally {
  await browser?.close();
  if (server) { server.kill('SIGTERM'); await new Promise(resolve => server.once('exit', resolve)); }
  for (const pid of workers) try { process.kill(pid, 'SIGTERM'); } catch {}
  provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
  if (succeeded) await rm(root, { recursive: true, force: true });
  else { await writeFile(path.join(root, 'debug-requests.json'), JSON.stringify(debugRequests, null, 2)); console.log(JSON.stringify({ failedFixture: root })); }
}
