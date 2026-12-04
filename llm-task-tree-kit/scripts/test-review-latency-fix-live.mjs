import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createDirectNodeWorkspace } from '../server/direct-node-workspace.js';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { summarizeTiming } from './analyze-node-granularity.mjs';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { diffTreeMarkdown } from '../server/tree-diff.js';

if (!process.argv.includes('--live')) throw new Error('Pass --live to use the normally configured model.');
// Match the installed Finder/launchd service: Node reads its proxy setting at
// process startup, so setting it after fetch has loaded is insufficient.
if (!process.argv.includes('--network-ready')) {
  const child = spawn(process.execPath, [...process.argv.slice(1), '--network-ready'], {
    env: await localNetworkEnvironment(), stdio: 'inherit'
  });
  child.once('error', error => { console.error(error.message); process.exit(1); });
  child.once('exit', code => process.exit(code ?? 1));
  await new Promise(() => {});
}
const source = process.cwd();
const outputFile = path.resolve(process.argv.find(arg => arg.startsWith('--out='))?.slice(6) || 'docs/review-latency-fix-live-20261012.json');
const exec = promisify(execFile);
const results = [];
const files = ['server/parallel-worktree.js', 'server/direct-node-workspace.js', 'server/node-completion-review.js'];
const hashes = Object.fromEntries(await Promise.all(files.map(async file => [file, createHash('sha256').update(await readFile(file)).digest('hex')])));
await Promise.all(['clean', 'repair'].map(async kind => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), `review-fix-live-${kind}-`));
  await writeFile(path.join(fixture, 'AGENTS.md'), '本项目只验收 result.mjs 的字符串小写转换。任务树已由执行者维护，没有新状态需重复写入。保留全局适用方法，缺陷修复仅在候选工作区实施。');
  const tree = '# LLM Task Graph\n## ROOT - 小写模块\n- Problem: 完成字符串小写转换\n- CurrentResult: 已实现模块并提供相关测试证据，待合入验收\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
  await writeFile(path.join(fixture, 'task-tree.md'), tree);
  await mkdir(path.join(fixture, 'llm-task-tree'));
  await writeFile(path.join(fixture, 'llm-task-tree/setup-task-tree.kitpath'), source);
  const samples = [], phases = [], events = [];
  let reviews = 0;
  const executor = createDirectNodeWorkspace({ projectRoot: fixture, reviewTurn: options => {
    reviews++;
    return startDeepSeekTurn({ ...options,
      environment: { ...options.environment, TASK_TREE_GLOBAL_ENV_FILE: path.join(source, '..', '.env') },
      onNotification: event => {
        if (event.method === 'hook/completed' || event.method === 'tool/completed') {
          events.push({ at: new Date().toISOString(), method: event.method, event: event.params?.event, toolName: event.params?.toolName, durationMs: event.params?.durationMs });
        }
        if (event.method === 'model/request-started' || event.method === 'model/request-retrying') {
          console.log(JSON.stringify({ kind, at: new Date().toISOString(), event: event.method, round: event.params?.round, model: event.params?.model }));
        }
      }
    });
  } });
  const startedAt = new Date().toISOString(), start = Date.now();
  const state = await executor.prepare(kind);
  await writeFile(path.join(state.workerPath, 'result.mjs'), kind === 'clean' ? 'export default value => value.toLowerCase();\n' : 'export default value => value;\n');
  const verify = "import assert from 'node:assert/strict';import f from './result.mjs';const s='HELLo';assert.equal(f(s),'hello');assert.equal(f(''),'');assert.equal(f('AbC 12'),'abc 12');assert.equal(s,'HELLo');console.log('4 assertions passed');";
  let workerEvidence = '';
  let receipt;
  if (kind === 'clean') workerEvidence = (await exec(process.execPath, ['--input-type=module', '-e', verify], { cwd: state.workerPath })).stdout.trim();
  try {
    receipt = await executor.finish(state, { nodeId: 'ROOT', status: 'completed',
      objective: 'result.mjs 默认导出同步单参数函数，将字符串转小写；空串正常；不修改输入，不增加依赖。',
      output: kind === 'clean' ? `已执行真实断言：${workerEvidence}。命令程序：${verify}` : '模块已写，但返回值还未验证；请按实际内容核验，发现缺陷时修复并复验。',
      onTiming: sample => samples.push(sample), onPhase: (phase, message) => phases.push({ at: new Date().toISOString(), phase, message }) });
    const independentEvidence = (await exec(process.execPath, ['--input-type=module', '-e', verify], { cwd: fixture })).stdout.trim();
    assert.equal(receipt.review.verdict, 'pass');
    assert.equal(reviews, 1);
    const finalTree = await readFile(path.join(fixture, 'task-tree.md'), 'utf8');
    if (kind === 'clean') assert.equal(finalTree, tree, 'clean review must not cosmetically rewrite an already accurate tree');
    else {
      // A real code repair is new state: its one necessary report is allowed.
      const changes = diffTreeMarkdown(tree, finalTree);
      assert.ok(changes.every(change => change.nodeId === 'ROOT' && ['CurrentResult', 'RootCauseAnalysis', 'Completion', 'NextIdea'].includes(change.field)));
      assert.match(finalTree, /^- Current: ROOT$/m);
      assert.match(finalTree, /^- Next: ROOT$/m);
    }
    assert.ok(receipt.appliedFiles.every(file => !file.startsWith('.task-tree-')));
    results.push({ kind, ok: true, fixture, startedAt, wallMs: Date.now() - start, reviews, receipt, independentEvidence, samples, phases, events });
  } catch (error) {
    results.push({ kind, ok: false, fixture, startedAt, wallMs: Date.now() - start, reviews, receipt, error: error.message, review: error.review, workspacePath: error.workspacePath || state.workerPath, samples, phases, events });
  }
  const result = results.find(r => r.kind === kind);
  console.log(JSON.stringify({ kind, ok: result.ok, wallMs: result.wallMs, reviews, error: result.error,
    timings: samples.filter(s => s.timing).map(s => { const { functions, ...summary } = summarizeTiming(s.timing); return summary; }) }));
  await writeFile(outputFile, JSON.stringify({ observedAt: new Date().toISOString(), network: { serviceEnvironment: true, envProxyEnabled: process.env.NODE_USE_ENV_PROXY === '1' }, productionHashes: hashes, cases: results, complete: results.length === 2,
    limitation: 'Two different narrow tasks, concurrently run with normal global hooks and skills. This validates corrected flow and actual completion, not a matched historical speedup or a universal latency bound.' }, null, 2) + '\n');
}));
if (results.some(r => !r.ok)) process.exitCode = 1;
