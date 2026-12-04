import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDirectNodeWorkspace } from '../server/direct-node-workspace.js';
import { startDeepSeekTurn, loadDeepSeekConfig } from '../server/deepseek-run.js';

// Opt-in live probe. Configuration is consumed normally, never printed or copied.
if (!process.argv.includes('--live')) throw new Error('需显式 --live 才会调用已配置模型');
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const selectedModel = process.argv.find(arg => arg.startsWith('--model='))?.slice(8) || '';
const noJsonMode = process.argv.includes('--no-json-mode');
const root = await mkdtemp(path.join(os.tmpdir(), 'final-node-review-live-'));
await writeFile(path.join(root, 'task-tree.md'), '# LLM Task Graph\n## ROOT - 最后一环验证\n- Problem: 校验返回值42\n- CurrentResult: 未验证\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
await writeFile(path.join(root, 'AGENTS.md'), '本项目只验证 result.mjs 返回42。用户明确不要求修改树，不修改树、执行流程或源仓库。遵循全局适用方法，在当前候选工作区修复并验证。');
await mkdir(path.join(root, 'llm-task-tree'));
await writeFile(path.join(root, 'llm-task-tree/setup-task-tree.kitpath'), source);
const config = loadDeepSeekConfig(source, { model: selectedModel });
const samples = [], notifications = [], modelReplies = [];
const executor = createDirectNodeWorkspace({ projectRoot: root, reviewTurn: options => startDeepSeekTurn({
  ...options, ...(noJsonMode ? { responseFormat: null } : {}), model: selectedModel, completionTimeoutMs: 180000,
  environment: { ...options.environment, TASK_TREE_GLOBAL_ENV_FILE: path.join(source, '..', '.env') },
  onNotification: event => { if (event.method === 'tool/completed' || event.method === 'hook/completed') {
    notifications.push({ method: event.method, event: event.params?.event, toolName: event.params?.toolName,
      durationMs: event.params?.durationMs, ok: event.params?.result?.ok, reports: event.params?.reports });
  } }
}).then(result => { modelReplies.push({ status: result.status, output: result.output, messages: result.messages, error: result.error }); return result; }) });
const start = Date.now();
const state = await executor.prepare('live-final-check');
await writeFile(path.join(state.workerPath, 'result.mjs'), 'export default () => 0;\n');
let outcome, receipt;
try {
  receipt = await executor.finish(state, { nodeId: 'ROOT', status: 'completed', objective: 'result.mjs 默认导出函数必须返回42；目前错误返回0。直接修复并实际执行验证，不修改任务树。',
    output: 'Worker 产物尚未通过返回值验证，请最后检查确认并修复。', onTiming: sample => samples.push(sample) });
  const exec = promisify(execFile);
  await exec(process.execPath, ['--input-type=module', '-e', "import f from './result.mjs';if(f()!==42)throw Error('wrong')"], { cwd: root });
  assert.equal(receipt.review.verdict, 'pass');
  outcome = { ok: true, receipt, artifact: await readFile(path.join(root, 'result.mjs'), 'utf8') };
} catch (error) { outcome = { ok: false, receipt, error: error.message, review: error.review, workspacePath: error.workspacePath }; }
const result = { ...outcome, noJsonMode, modelReplies, model: config.model, fixture: root, totalMs: Date.now() - start, samples, notifications };
const outputName = `node-completion-review${selectedModel ? '-' + selectedModel.replace(/[^A-Za-z0-9.-]/g, '-') : ''}${noJsonMode ? '-tools-mode' : ''}-live.json`;
await writeFile(path.join(source, 'docs', outputName), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ ok: result.ok, model: result.model, totalMs: result.totalMs, fixture: root,
  review: result.receipt?.review || result.review, error: result.error }, null, 2));
if (!result.ok) process.exitCode = 1;
