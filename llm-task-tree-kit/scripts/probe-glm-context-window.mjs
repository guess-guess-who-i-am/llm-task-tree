import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { startDeepSeekTurn } from '../server/deepseek-run.js';

if (!process.argv.includes('--network-ready')) {
  const child = spawn(process.execPath, [import.meta.filename, ...process.argv.slice(2), '--network-ready'], { env: await localNetworkEnvironment(), stdio: 'inherit' });
  process.exitCode = await new Promise(resolve => child.once('exit', resolve));
} else {
  // Deterministic text; no project files, histories or secrets are sent.
  const alphabet = '春夏秋冬山川日月天地风云雨雪森林河流城市道路花草东西南北红蓝黑白';
  const characters = Number(process.argv[process.argv.indexOf('--characters') + 1]) || 80000;
  let seed = 1727, payload = '';
  for (let i = 0; i < characters; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    payload += alphabet[seed % alphabet.length];
  }
  const prompt = `以下是容量测试的无关文本，不需要分析它；只回答OK。\n${payload}\n只回答OK。`;
  const result = await startDeepSeekTurn({
    cwd: process.cwd(), model: 'glm-5.3', waitForCompletion: true, completionTimeoutMs: 90000,
    environment: { TASK_TREE_GLOBAL_ENV_FILE: '/Library/hyf/并行ide/.env', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '1000000' },
    prompt,
    runtimeFactory: async () => ({ systemPrompt: '这是容量测试。按照用户要求只回答OK。', tools: [], skillCount: 0, hookSources: [],
      hooks: async () => ({ blocked: false, context: '' }), close: async () => {} })
  });
  const record = { checkedAt: new Date().toISOString(), model: 'glm-5.3',
    generator: { alphabet, seed: 1727, characters }, inputBytes: Buffer.byteLength(prompt),
    inputSha256: createHash('sha256').update(prompt).digest('hex'), status: result.status,
    output: result.output, error: result.error?.message, usage: result.tokenUsage, timing: result.timing,
    beyond64kConfirmed: result.status === 'completed' && result.output?.trim() === 'OK' && result.tokenUsage?.inputTokens > 64000,
    beyond128kConfirmed: result.status === 'completed' && result.output?.trim() === 'OK' && result.tokenUsage?.inputTokens > 131072,
    limitation: '仅证明这个请求实际被接受；不证明网关支持完整1M或长期稳定性。' };
  const output = characters === 80000 ? '../docs/node-granularity-glm-window-probe.json' : `../docs/node-granularity-glm-window-probe-${characters}.json`;
  await writeFile(new URL(output, import.meta.url), JSON.stringify(record, null, 2) + '\n');
  console.log(JSON.stringify(record));
}
