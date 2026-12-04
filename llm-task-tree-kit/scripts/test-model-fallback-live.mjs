import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startDeepSeekTurn, loadDeepSeekConfig } from '../server/deepseek-run.js';

// No user conversation or file content is sent. Keys are loaded by the normal
// configuration boundary and never appear in the diagnostic output.
if (!process.argv.includes('--live')) throw new Error('需显式 --live 才能访问已配置网关');
const config = loadDeepSeekConfig(process.cwd());
const root = await mkdtemp(path.join(os.tmpdir(), 'model-fallback-live-'));
const nativeFetch = globalThis.fetch;
const tool = { type: 'function', function: { name: 'probe_add', description: '计算两个整数之和。',
  parameters: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'integer' } }, required: ['a', 'b'], additionalProperties: false } } };
// Inject one recoverable GLM rejection in this named fixture; the fallback
// DeepSeek request is real. Ordinary GLM probe requests stay entirely real.
globalThis.fetch = (url, init) => {
  const body = JSON.parse(init.body);
  if (body.messages.some(m => m.content === '受控备用探针') && body.model === 'glm-5.3') return Promise.resolve(new Response('controlled gateway failure', { status: 502 }));
  return nativeFetch(url, init);
};
async function probe(fallback) {
  const calls = [], events = [];
  const result = await startDeepSeekTurn({ cwd: root, waitForCompletion: true, completionTimeoutMs: 180000,
    environment: { TASK_TREE_GLOBAL_ENV_FILE: path.join(process.cwd(), '..', '.env'), MODEL_AGENT_MAIN_MODEL: 'glm-5.3',
      MODEL_AGENT_MAIN_FALLBACK_MODELS: fallback ? 'deepseek-v4.1-flash' : '' },
    prompt: '必须调用 probe_add，参数 a=2、b=3。拿到工具返回值后只用中文回答计算结果，不要自行计算替代工具。',
    contextMessages: fallback ? [{ role: 'system', content: '受控备用探针' }] : [], tools: [tool],
    runtimeFactory: async () => ({ systemPrompt: '你是工具兼容性测试助手。', skillCount: 0, hookSources: [], tools: [],
      hooks: async () => ({ blocked: false, context: '' }) }),
    toolHandler: async (name, args) => { calls.push({ name, args }); return { sum: args.a + args.b }; },
    onNotification: event => { if (event.method === 'model/request-retrying') events.push(event.params); }
  });
  let ok = true, failure = '';
  try {
    assert.equal(result.status, 'completed', result.error?.message);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { name: 'probe_add', args: { a: 2, b: 3 } });
    assert.match(result.output, /5|五/);
    assert.equal(result.timing.model, fallback ? 'deepseek-v4.1-flash' : 'glm-5.3');
  } catch (error) { ok = false; failure = error.message; }
  return { kind: fallback ? 'injected-GLM-502-real-DeepSeek' : 'real-GLM-tools', ok, failure, status: result.status,
    error: result.error?.message, output: result.output, calls, events, timing: result.timing };
}
try {
  const probes = await Promise.all([probe(false), probe(true)]);
  const evidence = { defaultModel: config.model, fallbackModels: config.fallbackModels, headersTimeoutMs: config.headersTimeoutMs, probes };
  await writeFile(path.join(process.cwd(), 'docs/model-fallback-live-20261011.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(probes.map(p => ({ kind: p.kind, ok: p.ok, model: p.timing.model, totalMs: p.timing.totalMs,
    toolCalls: p.calls.length, output: p.output, error: p.error, attempts: p.timing.rounds.flatMap(r => r.attempts) })), null, 2));
  if (probes.some(p => !p.ok)) process.exitCode = 1;
} finally { globalThis.fetch = nativeFetch; }
