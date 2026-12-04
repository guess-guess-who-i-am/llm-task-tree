import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { channel } from 'node:diagnostics_channel';
import { createSharedAgentRuntime } from '../server/shared-agent-worker.js';
import { localNetworkEnvironment } from '../server/network-environment.js';

const source = path.resolve(import.meta.dirname, '..');
if (!process.argv.includes('--network-ready')) {
  const env = await localNetworkEnvironment();
  const child = spawn(process.execPath, [import.meta.filename, '--network-ready'], { env, cwd: source, stdio: 'inherit' });
  process.exitCode = await new Promise(resolve => child.once('close', resolve));
} else {
  await main();
}

async function main() {
  // Temporary instrumentation module has a different import.meta root. Point the
  // existing config loader at the original global file without copying credentials.
  process.env.TASK_TREE_GLOBAL_ENV_FILE = '/Library/hyf/并行ide/.env';
  const report = { schema: 'deepseek-function-roundtrip/v1', startedAt: new Date().toISOString(),
    requests: [], hooks: [], notifications: { count: 0, callbackMs: 0, firstTextMs: null },
    connections: [], cpu: {}, scope: 'Existing isolated fixture; real DeepSeek; full global instructions; only read focus; no business writes' };
  const fixture = '/var/folders/q1/fjylgh7x6cx04ljtdp550ls40000gn/T/agent-function-profile-GsxL4e';
  let code = await readFile(path.join(source, 'server/deepseek-run.js'), 'utf8');
  code = code.replace(/from ['"](\.\/[^'"]+)['"]/g, (_match, file) => `from ${JSON.stringify(pathToFileURL(path.resolve(source, 'server', file)).href)}`);
  const anchor = 'body: JSON.stringify({';
  assert.equal(code.split(anchor).length - 1, 1);
  code = code.replace(anchor, 'body: globalThis.__profileStringify({');
  const consume = 'function consume(line) {';
  assert.equal(code.split(consume).length - 1, 1);
  code = code.replace(consume, 'function __consume(line) {');
  code = code.replace('  for await (const chunk of response.body) {', '  function consume(line) { const t=performance.now(); try { return __consume(line); } finally {globalThis.__profileConsumeMs+=performance.now()-t;} }\n  for await (const chunk of response.body) {');
  const temp = await mkdtemp(path.join(os.tmpdir(), 'deepseek-roundtrip-profile-'));
  const moduleFile = path.join(temp, 'deepseek-run.mjs');
  await writeFile(moduleFile, code);
  const nativeFetch = globalThis.fetch;
  globalThis.__profileConsumeMs = 0;
  globalThis.__profileStringify = value => {
    const t = performance.now(); const serialized = JSON.stringify(value);
    report.cpu.stringifyMs = (report.cpu.stringifyMs || 0) + performance.now() - t;
    report.currentRequest = { model: value.model, bytes: Buffer.byteLength(serialized), messageCount: value.messages.length,
      systemBytes: value.messages.filter(m => m.role === 'system').reduce((s, m) => s + Buffer.byteLength(m.content || ''), 0), tools: value.tools?.length || 0 };
    return serialized;
  };
  const subscriptions = ['undici:client:beforeConnect', 'undici:client:connected', 'undici:client:connectError'].map(name => {
    const c = channel(name), callback = () => report.connections.push({ event: name, atMs: performance.now() });
    c.subscribe(callback); return () => c.unsubscribe(callback);
  });
  globalThis.fetch = async (url, init) => {
    const start = performance.now(), r = { ...report.currentRequest, startedMs: start, firstByteMs: null, chunks: 0, streamWaitMs: 0, lastChunkMs: null, largestGapMs: 0 };
    report.requests.push(r);
    const response = await nativeFetch(url, init);
    r.headersMs = performance.now() - start; r.status = response.status;
    r.contentType = response.headers.get('content-type');
    const reader = response.body.getReader();
    const stream = new ReadableStream({ async pull(controller) {
      const wait = performance.now(), next = await reader.read(); r.streamWaitMs += performance.now() - wait;
      if (next.done) { r.totalMs = performance.now() - start; controller.close(); return; }
      const now = performance.now(); r.firstByteMs ??= now - start; r.chunks++;
      if (r.lastChunkMs !== null) r.largestGapMs = Math.max(r.largestGapMs, now - r.lastChunkMs);
      r.lastChunkMs = now; controller.enqueue(next.value);
    }, cancel: reason => reader.cancel(reason) });
    return new Response(stream, { status: response.status, headers: response.headers });
  };
  const started = performance.now(), lag = monitorEventLoopDelay({ resolution: 20 }); lag.enable();
  try {
    const { startDeepSeekTurn } = await import(pathToFileURL(moduleFile));
    const result = await startDeepSeekTurn({ cwd: fixture, waitForCompletion: true,
      environment: { TASK_TREE_GLOBAL_ENV_FILE: '/Library/hyf/并行ide/.env', TASK_TREE_QUALITY_MODE: 'advisory' },
      prompt: '这是只读耗时诊断，不修改文件、树或配置。只调用一次 task_tree_focus，读取完成后用中文说“读取完成，本轮已完成”，不要调用其它工具或重复检查。',
      runtimeToolNames: ['task_tree_focus'],
      systemPrompt: '本轮限定只读诊断；只使用一次 task_tree_focus，返回后结束。',
      runtimeFactory: async options => {
        const rt = await createSharedAgentRuntime(options);
        report.runtime = { pid: rt.worker.pid, skills: rt.skillCount, systemPromptBytes: Buffer.byteLength(rt.systemPrompt) };
        return { ...rt, hooks: async (event, input) => {
          const start = performance.now(), value = await rt.hooks(event, input);
          report.hooks.push({ event, durationMs: performance.now() - start, contextBytes: Buffer.byteLength(value.context || ''), reports: value.reports });
          return value;
        } };
      },
      onNotification: message => {
        const t = performance.now(); report.notifications.count++;
        if (message.method === 'item/updated' && message.params.item.type === 'agentMessage') report.notifications.firstTextMs ??= t - started;
        report.notifications.callbackMs += performance.now() - t;
      }
    });
    report.result = { status: result.status, output: result.output, error: result.error, timing: result.timing, tokenUsage: result.tokenUsage };
    assert.equal(result.status, 'completed');
    assert.equal(result.timing.tools.filter(t => t.toolName === 'task_tree_focus').length, 1);
    assert.match(result.output, /本轮已完成/);
  } catch (error) { report.failure = error.message; process.exitCode = 1; }
  finally {
    report.totalMs = performance.now() - started;
    report.cpu.consumeMs = globalThis.__profileConsumeMs;
    lag.disable(); report.eventLoopLagMs = { mean: lag.mean / 1e6, max: lag.max / 1e6, p99: lag.percentile(99) / 1e6 };
    globalThis.fetch = nativeFetch; subscriptions.forEach(close => close());
    delete report.currentRequest;
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(source, 'docs/deepseek-function-roundtrip-profile.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ totalMs: report.totalMs, failure: report.failure, result: report.result?.status, rounds: report.requests,
      cpu: report.cpu, hooks: report.hooks.map(h => ({ event: h.event, durationMs: h.durationMs, reports: h.reports.map(r => ({ source: r.source, durationMs: r.durationMs })) })) }));
  }
}
