import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { parseTreeNodeFields } from '../server/tree-quality.js';

// Explicit live test: real configured provider, real shared global rules/Skills/Hooks.
// No mocked provider, model override, tool-round override, or Hook bypass.
// Never print/store provider bodies, credentials, prompts, or tool results here.
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const original = '/Users/pku1727/Desktop/建模世界';
const originalTreeFile = path.join(original, 'task-tree.md');
const evidenceFile = path.join(source, 'docs/tree-write-regression-performance.json');
const sha = data => createHash('sha256').update(data).digest('hex');
const originalTree = await readFile(originalTreeFile);
const originalHash = sha(originalTree);
const originalAgents = await readFile(path.join(original, 'AGENTS.md'));
const originalAgentsHash = sha(originalAgents);
const rootNode = parseTreeNodeFields(originalTree.toString('utf8')).find(node => node.id === 'ROOT');
assert.ok(rootNode?.fields.NextIdea?.trim(), 'ROOT NextIdea required');
const preservedNodeIds = ['ROOT', ...Array.from({ length: 10 }, (_, index) => `N${index + 1}`)];
assert.ok(preservedNodeIds.every(id => parseTreeNodeFields(originalTree.toString('utf8')).some(node => node.id === id)), 'fixture source needs ROOT and N1..N10');

const fixture = await mkdtemp(path.join(os.tmpdir(), 'tree-expansion-live-'));
const sample = { timing: {}, counts: { completed: 0, failed: 0, originalIntegrityChecks: 0 }, nodeIds: [], rounds: [], tools: [], hooks: [] };
let child, childClosed, run, testFailed = false;
const started = Date.now();

async function checkOriginal() {
  assert.equal(sha(await readFile(originalTreeFile)), originalHash, 'original tree changed');
  assert.equal(sha(await readFile(path.join(original, 'AGENTS.md'))), originalAgentsHash, 'original instructions changed');
  sample.counts.originalIntegrityChecks++;
}

function number(value) { return Number.isFinite(value) ? value : 0; }
function summarizeTiming(value = {}) {
  sample.rounds = (value.rounds || []).map(round => ({
    round: number(round.round), requestMs: number(round.requestMs), streamMs: number(round.streamMs), totalMs: number(round.totalMs), toolCalls: number(round.toolCalls)
  }));
  sample.tools = (value.tools || []).map(tool => ({
    toolName: tool.toolName, round: number(tool.round), durationMs: number(tool.durationMs),
    preHookMs: number(tool.preHookMs), executeMs: number(tool.executeMs), postHookMs: number(tool.postHookMs)
  }));
  sample.hooks = (value.hooks || []).map(hook => ({ toolName: hook.event, durationMs: number(hook.durationMs) }));
  // Tool/Hook sums are aggregate work, not wall time: concurrent reads overlap.
  sample.timing = {
    totalMs: number(value.totalMs), runtimeMs: number(value.runtimeMs),
    llmTotalMs: sample.rounds.reduce((sum, round) => sum + round.totalMs, 0),
    llmHeadersMs: sample.rounds.reduce((sum, round) => sum + round.requestMs, 0),
    llmStreamMs: sample.rounds.reduce((sum, round) => sum + round.streamMs, 0),
    toolAggregateMs: sample.tools.reduce((sum, tool) => sum + tool.durationMs, 0),
    toolExecutionAggregateMs: sample.tools.reduce((sum, tool) => sum + tool.executeMs, 0),
    hookAggregateMs: sample.hooks.reduce((sum, hook) => sum + hook.durationMs, 0)
  };
  sample.counts.modelRounds = sample.rounds.length;
  sample.counts.toolCalls = sample.tools.length;
}

try {
  await mkdir(path.join(fixture, '.codex/hooks'), { recursive: true });
  await mkdir(path.join(fixture, 'llm-task-tree'), { recursive: true });
  await writeFile(path.join(fixture, 'task-tree.md'), originalTree);
  await writeFile(path.join(fixture, 'AGENTS.md'), originalAgents);
  await writeFile(path.join(fixture, 'llm-task-tree/setup-task-tree.kitpath'), source);
  // Copies, not write-through symlinks: even a mistaken file write remains isolated.
  for (const name of ['AGENTS.task-tree.md', 'AGENTS.node-writing.md', 'check-tree-compact.ps1']) {
    await copyFile(path.join(source, 'llm-task-tree', name), path.join(fixture, 'llm-task-tree', name));
  }
  await cp(path.join(source, 'llm-task-tree/skills'), path.join(fixture, 'llm-task-tree/skills'), { recursive: true });
  for (const name of ['hooks.json', 'hooks/turn-start.mjs', 'hooks/stop-postflight.mjs']) {
    await copyFile(path.join(source, '.codex', name), path.join(fixture, '.codex', name));
  }
  await checkOriginal();
  const environment = await localNetworkEnvironment();
  child = spawn(process.execPath, [path.join(source, 'server.js')], {
    cwd: source,
    env: { ...environment, PATH: `${path.dirname(process.execPath)}:${environment.PATH || ''}`, PORT: '0', TASK_TREE_PROJECT_ROOT: fixture, TASK_TREE_NO_OPEN: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  childClosed = new Promise(resolve => child.once('close', resolve));
  child.stderr.on('data', () => {}); // Provider diagnostics can contain private task text.
  const url = await new Promise((resolve, reject) => {
    let startup = '';
    const timeout = setTimeout(() => reject(new Error('server startup timeout')), 15_000);
    const fail = () => { clearTimeout(timeout); reject(new Error('server startup failed')); };
    child.once('error', fail);
    child.once('exit', fail);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      startup += chunk;
      const match = startup.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timeout); child.removeListener('exit', fail); child.removeListener('error', fail);
        resolve(match[1]); startup = '';
      }
    });
  });
  const prompt = [
    '【任务树节点直接执行】', `节点：${rootNode.title}（ROOT）`,
    `问题：${rootNode.fields.Problem || ''}`, `当前思路：${rootNode.fields.Approach || ''}`,
    `下一步：${rootNode.fields.NextIdea.trim()}`,
    '本次在当前工作目录的隔离副本中完成，不访问或修改其它工作目录。沿用全部全局 Skills、Hook 和项目任务树协议，不跳过门禁。',
    '必须实际更新任务树文件，回答中的代码树不算完成。保留主树 ROOT、N1 到 N10 和 GraphState；新子节点使用不冲突的新 ID。',
    '优先展开 N9 身体底盘，覆盖养身体、保持习惯与时间安排，并继续展开其它可执行分支。每个分支使用 task_tree_subtree(action="write",path,foldRoot,markdown,reason) 一次建立独立子树及主树索引，不把子树正文发给 task_tree_write。',
    '通过现有任务树工具与技能/文件读取工具完成这项内容工作，不要用 exec_command 阅读 IDE 源码或探索实现；缺少个人数值写明待确认，不能编造。'
  ].join('\n');
  const submittedAt = Date.now();
  const response = await fetch(`${url}/api/codex/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ progress: true, fresh: true, nodeId: 'ROOT', treeId: 'method', prompt })
  });
  assert.equal(response.status, 202, 'direct execution was not accepted');
  const accepted = await response.json();
  assert.ok(accepted.id, 'run id missing');
  sample.timing.acceptMs = Date.now() - submittedAt;
  for (;;) {
    await checkOriginal();
    const status = await fetch(`${url}/api/codex/run/${accepted.id}`);
    assert.equal(status.status, 200, 'run status unavailable');
    run = (await status.json()).run;
    if (!['starting', 'running'].includes(run.status)) break;
    // Do not impose a different turn timeout/round limit; production owns those.
    if (child.exitCode !== null) throw new Error('server exited during execution');
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  const acceptMs = sample.timing.acceptMs;
  summarizeTiming(run.timing);
  sample.timing.acceptMs = acceptMs;
  const toolEvents = (run.events || []).filter(event => event.type === 'tool/completed');
  sample.counts.toolSuccess = toolEvents.filter(event => event.result?.ok !== false && !event.result?.error).length;
  sample.counts.toolFailure = toolEvents.length - sample.counts.toolSuccess;
  sample.counts.subtreeWrites = toolEvents.filter(event => event.toolName === 'task_tree_subtree' && event.result?.ok === true && event.result?.changes?.length).length;
  assert.equal(run.status, 'completed', 'model run did not complete');
  assert.ok(run.timing?.rounds?.length, 'model timing missing from public run');
  const main = await readFile(path.join(fixture, 'task-tree.md'), 'utf8');
  const mainNodes = parseTreeNodeFields(main);
  sample.nodeIds = mainNodes.map(node => node.id);
  assert.ok(preservedNodeIds.every(id => sample.nodeIds.includes(id)), 'original main-tree nodes lost');
  sample.counts.preservedMainNodes = preservedNodeIds.length;
  const expanded = [];
  for (const node of mainNodes.filter(node => node.fields.SubtreeFile)) {
    const relative = node.fields.SubtreeFile.trim();
    assert.ok(relative.startsWith('subtrees/') && !relative.split(/[\\/]/).includes('..'), 'unsafe subtree location');
    const markdown = await readFile(path.join(fixture, relative), 'utf8');
    const nodes = parseTreeNodeFields(markdown);
    assert.ok(nodes.every(n=>/^[A-Za-z0-9_-]+$/.test(n.id)), 'subtree IDs must be readable by the real UI');
    const actionable = nodes.filter(child => child.id !== node.id && child.fields.Problem?.trim() && child.fields.NextIdea?.trim());
    sample.nodeIds.push(...nodes.map(child => child.id));
    if (actionable.length >= 2) expanded.push({ id: node.id, markdown });
  }
  sample.nodeIds = [...new Set(sample.nodeIds)];
  sample.counts.expandedBranches = expanded.length;
  assert.ok(expanded.length >= 2, 'fewer than two executable branches expanded');
  const n9 = expanded.find(branch => branch.id === 'N9');
  assert.ok(n9, 'N9 executable subtree missing');
  // This lexical check proves topic presence, not medical suitability or planning quality.
  assert.match(n9.markdown, /身体|健康|睡眠|运动|饮食/);
  assert.match(n9.markdown, /习惯|作息/);
  assert.match(n9.markdown, /时间|时段|日程|每周|预算/);
  sample.counts.healthHabitTimeCoverage = 3;
  assert.ok(sample.counts.subtreeWrites >= 2, 'branch updates did not use atomic subtree tool');
  sample.counts.completed = 1;
} catch (error) {
  console.error('Live test assertion:',error.message);
  testFailed = true;
  sample.counts.failed = 1;
  if (run?.timing) summarizeTiming(run.timing);
} finally {
  if (child && child.exitCode === null) { child.kill('SIGTERM'); await childClosed; }
  try { await checkOriginal(); } catch { sample.counts.originalIntegrityFailures = 1; sample.counts.failed = 1; testFailed = true; }
  sample.timing.endToEndMs = Date.now() - started;
  await mkdir(path.dirname(evidenceFile), { recursive: true });
  await writeFile(evidenceFile, `${JSON.stringify(sample, null, 2)}\n`);
  // Keep the local fixture for inspection; it contains no copied provider credentials.
  console.log(JSON.stringify({fixture}));
}
console.log(JSON.stringify(sample));
if (testFailed) process.exitCode = 1;
