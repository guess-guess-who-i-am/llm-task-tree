import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { findChromium } from '../server/graph-render.js';

const root = path.resolve(import.meta.dirname, '..');
const fixture = await mkdtemp(path.join(os.tmpdir(), 'dialogue-render-profile-'));
const report = { schema: 'dialogue-render-profile/v1', fixture, samples: [], scope: 'Real Chromium, isolated IDE, generated full histories, no model requests' };
let child, browser;
try {
  await mkdir(path.join(fixture, 'codex'));
  await writeFile(path.join(fixture, 'task-tree.md'), '# LLM Task Graph\n\n## ROOT - 耗时诊断\n- Position: 70,70\n- Size: 400,420\n- Problem: 只测试显示性能。\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
  const run = { id: 'profile-run', treeId: 'method', nodeId: 'ROOT', conversationId: '["method","ROOT"]', status: 'completed',
    prompt: '诊断', output: '初始输出', messages: [{ role: 'user', content: '诊断' }], createdAt: '2026-10-07T00:00:00Z' };
  await writeFile(path.join(fixture, '.task-tree-direct-state.json'), JSON.stringify({ runs: [run], conversations: [] }));
  child = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, CODEX_HOME: path.join(fixture, 'codex'),
    TASK_TREE_PROJECT_ROOT: fixture, TASK_TREE_NO_OPEN: '1', PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', () => {});
  const url = await new Promise((resolve, reject) => {
    let text = ''; const timer = setTimeout(() => reject(new Error('fixture startup timeout')), 15000);
    child.stdout.on('data', c => { text += c; const m = text.match(/running at (http:\/\/127\.0\.0\.1:\d+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
    child.once('error', reject);
  });
  const { chromium } = createRequire(import.meta.url)('../prototype/swimlane-view/node_modules/playwright');
  browser = await chromium.launch({ headless: true, executablePath: findChromium() });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(url, { waitUntil: 'networkidle' });
  report.ui = await page.evaluate(() => {
    const samples = [];
    const original = { renderDirectRunDialog, directRunMessageSignature, directRunEventsHtml, updateDirectRunStreamElement };
    const times = {};
    const wrap = (name, fn) => function (...args) { const start = performance.now(); try { return fn(...args); } finally {
      const metric = times[name] ||= { calls: 0, totalMs: 0, maxMs: 0 }; const ms = performance.now() - start;
      metric.calls++; metric.totalMs += ms; metric.maxMs = Math.max(metric.maxMs, ms);
    } };
    renderDirectRunDialog = wrap('renderDirectRunDialog', original.renderDirectRunDialog);
    directRunMessageSignature = wrap('directRunMessageSignature', original.directRunMessageSignature);
    directRunEventsHtml = wrap('directRunEventsHtml', original.directRunEventsHtml);
    updateDirectRunStreamElement = wrap('updateDirectRunStreamElement', original.updateDirectRunStreamElement);
    els.directRunDialog.showModal();
    const run = directRunStates.get('profile-run'); activeDirectRunId = run.id;
    for (const chars of [4000, 100000, 1000000]) {
      run.messages = [{ role: 'user', content: '问题' }, { role: 'assistant', content: '中文历史内容。'.repeat(Math.ceil(chars / 7)) }];
      run.output = ''; run.status = 'running'; run.streams = { agentMessage: { text: '开始' } };
      Object.keys(times).forEach(k => delete times[k]);
      const fullStart = performance.now(); renderDirectRunDialog(); const fullRenderMs = performance.now() - fullStart;
      for (let i = 0; i < 100; i++) { run.streams.agentMessage.text += '中文新增输出。'; renderDirectRunDialog(); }
      samples.push({ historyCharacters: run.messages[1].content.length, fullRenderMs,
        functions: structuredClone(times), finalTextPresent: els.directRunTranscript.textContent.includes('中文新增输出。') });
    }
    renderDirectRunDialog = original.renderDirectRunDialog;
    directRunMessageSignature = original.directRunMessageSignature;
    directRunEventsHtml = original.directRunEventsHtml;
    updateDirectRunStreamElement = original.updateDirectRunStreamElement;
    return samples;
  });
  for (let i = 0; i < 10; i++) {
    const started = performance.now(); const response = await fetch(url + '/api/codex/run/profile-run');
    const raw = await response.text(), fetched = performance.now(); JSON.parse(raw);
    report.samples.push({ name: 'GET /api/codex/run', durationMs: fetched - started,
      parseMs: performance.now() - fetched, bytes: Buffer.byteLength(raw) });
  }
  report.passed = report.ui.every(s => s.finalTextPresent);
} catch (error) { report.failure = error.message; process.exitCode = 1; }
finally {
  await browser?.close();
  if (child && child.exitCode === null) { const closed = new Promise(resolve => child.once('close', resolve)); child.kill('SIGTERM'); await closed; }
  await writeFile(path.join(root, 'docs/dialogue-render-function-profile.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
}
