// Real gateway probes with a synthetic JPEG only; never execute a user's node.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { localNetworkEnvironment } from '../server/network-environment.js';
const require = createRequire(import.meta.url);
const { createCanvas } = createRequire(require.resolve('pdfjs-dist/package.json'))('@napi-rs/canvas');
const source = path.resolve(import.meta.dirname, '..');
const root = await mkdtemp(path.join(os.tmpdir(), 'local-image-live-'));
const file = path.join(root, "Tiger'e 测试照片.jpg");
const tree = '# LLM Task Graph\n## ROOT - 合成图片只读测试\n- Problem: 识别图片的颜色与数字，不修改树\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
const canvas = createCanvas(500, 180), context = canvas.getContext('2d');
context.fillStyle = '#008000'; context.fillRect(0, 0, 500, 180);
context.fillStyle = '#ffffff'; context.font = '64px sans-serif'; context.fillText('246', 150, 110);
let child;
const cleanError = error => String(error || '').match(/HTTP \d+|DeepSeek 请求超时|ENDPOINT_HEADERS_TIMEOUT/)?.[0] || (error ? '请求未完成' : '');
try {
  await writeFile(file, canvas.toBuffer('image/jpeg')); await writeFile(path.join(root, 'task-tree.md'), tree);
  child = spawn(process.execPath, [path.join(source, 'server.js')], { cwd: source,
    env: await localNetworkEnvironment({ ...process.env, PORT: '0', TASK_TREE_PROJECT_ROOT: root, TASK_TREE_NO_OPEN: '1' }), stdio: ['ignore', 'pipe', 'pipe'] });
  const base = await new Promise((resolve, reject) => {
    let log = ''; const timer = setTimeout(() => reject(new Error('服务启动超时')), 10000);
    child.on('error', reject);
    child.stdout.on('data', chunk => { log += chunk; const found = log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/); if (found) { clearTimeout(timer); resolve(found[1]); } });
    child.stderr.on('data', () => {});
  });
  const results = await Promise.all([
    async () => {
      const started = Date.now();
      const response = await fetch(base + '/api/codex/run', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ treeId: 'method', nodeId: 'ROOT', progress: true, prompt: `${file}里面是什么背景颜色和数字？只读识图测试，只回复颜色和数字，不改文件，不调用 shell，不需要编程或任务树编辑。` }) });
      const accepted = await response.json();
      if (response.status !== 202) return { kind: 'first-request-path', status: 'failed', error: cleanError(accepted.error) };
      let run;
      while (Date.now() - started < 120000) {
        run = (await (await fetch(base + `/api/codex/run/${accepted.id}`)).json()).run;
        if (['completed', 'failed'].includes(run.status)) break;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      return { kind: 'first-request-path', status: run.status, elapsedMs: Date.now() - started, answer: run.output,
        error: cleanError(run.error), timing: run.timing,
        attachmentCount: run.messages[0]?.attachments?.length || 0 };
    },
    async () => {
      const result = await startDeepSeekTurn({ cwd: root, prompt: '只回答已提供原图的背景颜色和数字。不改文件，不调用 shell。', waitForCompletion: true,
        completionTimeoutMs: 120000, runtimeToolNames: ['view_image'],
        initialToolCalls: [{ id: 'host-view-original-jpeg', type: 'function', function: { name: 'view_image', arguments: JSON.stringify({ path: file }) } }] });
      return { kind: 'runtime-view-image', status: result.status, elapsedMs: result.timing.totalMs,
        answer: result.output || '', error: cleanError(result.error?.message), timing: result.timing };
    }
  ].filter((_, index) => !process.argv.includes('--path-only') || index === 0).map(probe => probe()));
  const evidence = { testedAt: new Date().toISOString(), scope: '合成绿色背景数字246的JPEG；首轮路径预载及常驻共享Worker原图工具；真实当前网关、全局配置和Hook；不运行用户节点', results };
  assert.equal(await readFile(path.join(root, 'task-tree.md'), 'utf8'), tree);
  await writeFile(path.join(source, process.argv.includes('--path-only') ? 'docs/local-image-live-path-final.json' : 'docs/local-image-live.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
  assert.ok(results.every(r => r.status === 'completed' && /绿/.test(r.answer) && /246/.test(r.answer)), '原图识别必须成功：颜色没有出现在文字提示里');
  assert.equal(results[0].attachmentCount, 1);
  assert.ok(results.every(r => !r.timing.tools.some(t => t.toolName === 'exec_command')), '不得转换图片');
} finally {
  if (child && child.exitCode === null) { const stopped = new Promise(resolve => child.once('exit', resolve)); child.kill(); await stopped; }
  await rm(root, { recursive: true, force: true });
}
