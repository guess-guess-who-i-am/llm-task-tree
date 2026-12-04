import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { readTreeSummary, TREE_CONTEXT_TOOLS, treeContextHandler } from '../server/tree-context.js';
import { localNetworkEnvironment } from '../server/network-environment.js';

// Explicit, bounded, read-only production model check. Credentials are consumed
// only by the existing request layer, never printed or copied into this fixture.
const evidence = path.resolve(import.meta.dirname, '../docs/tree-context-live.json');
function verifyCase(output) {
  try {
    assert.equal(output.status, 'completed', output.error);
    let parsed;
    try { parsed = JSON.parse(output.output); output.strictJson = true; }
    catch {
      const fenced = output.output.match(/```(?:json)?\s*([\s\S]*?)```/i);
      assert.ok(fenced, 'Response must contain a JSON object');
      parsed = JSON.parse(fenced[1]); output.strictJson = false;
    }
    if (output.name === 'summary-sufficient') {
      assert.equal(parsed.branches.length, 2);
      assert.match(JSON.stringify(parsed.branches), /N1/);
      assert.match(JSON.stringify(parsed.branches), /N2/);
      assert.equal(output.tools.length, 0, 'Sufficient summary requires no additional tools');
    } else {
      assert.equal(parsed.keyword, '蓝鲸');
      assert.ok(output.tools.some(n => ['task_tree_read', 'read_file', 'task_tree_node'].includes(n)));
    }
    output.verified = true; delete output.assertionError;
  } catch (error) { output.verified = false; output.assertionError = error.message; }
}
if (process.argv.includes('--verify-saved')) {
  const saved = JSON.parse(await readFile(evidence, 'utf8'));
  saved.cases.forEach(verifyCase);
  saved.ok = saved.treeUnchanged && saved.cases.every(c => c.verified);
  saved.verification = 'Replayed original responses; no new API request. Semantic retrieval checks only; strictJson reports formatting separately.';
  await writeFile(evidence, JSON.stringify(saved, null, 2) + '\n');
  console.log(JSON.stringify({ ok: saved.ok, replayed: true, cases: saved.cases.map(({ name, verified, strictJson }) => ({ name, verified, strictJson })) }));
  process.exit(saved.ok ? 0 : 1);
}
const root = await mkdtemp(path.join(os.tmpdir(), 'tree-context-live-'));
const main = '# LLM Task Graph\n## ROOT - 示例目标\n- Problem: 完成界面与服务两个独立交付物\n## N1 - 界面\n- Problem: 展示中文进度\n## N2 - 服务\n- Problem: 保存执行结果\n- Notes: 验收关键词是蓝鲸。必须保留的原始细节。\n# GraphState\n- Current: ROOT\n- Next: N1\n# Edges\n## E1 - 界面分支\n- Endpoints: ROOT, N1\n## E2 - 服务分支\n- Endpoints: ROOT, N2\n';
await writeFile(path.join(root, 'task-tree.md'), main);
const summary = await readTreeSummary({ projectRoot: root });
const environment = await localNetworkEnvironment();
const cases = [
  { name: 'summary-sufficient', question: '仅依据摘要，指出两个分支的任务方向。信息已够，不要求读取其它内容。返回中文 JSON，字段 branches 为两项任务说明。' },
  { name: 'optional-full-main', question: '需要主树 N2 Notes 记录的验收关键词。摘要未包含该字段，请自行选择合适的只读工具获取它。返回中文 JSON，字段 keyword 为该原始关键词。' }
];
const report = { fixture: root, model: 'unchanged configured production model', cases: [] };
await Promise.all(cases.map(async item => {
  const tools = [];
  const result = await startDeepSeekTurn({ cwd: root, environment,
    prompt: item.question + '\n主树地图摘要：\n' + JSON.stringify(summary),
    systemPrompt: '只做只读分析，绝不能写文件或执行命令。先用摘要，不够时可读完整主树。最终只返回要求的 JSON。',
    runtimeToolNames: ['skills_list', 'skills_read', 'read_file', 'task_tree_focus', 'task_tree_node'],
    tools: TREE_CONTEXT_TOOLS, toolHandler: treeContextHandler(root), responseFormat: { type: 'json_object' },
    completionTimeoutMs: 60000, waitForCompletion: true,
    onNotification: message => { if (message.method === 'tool/started') tools.push(message.params.toolName); }
  });
  const final = result.messages?.at(-1)?.content || result.output || '';
  const output = { name: item.name, status: result.status, error: result.error?.message || '', output: final,
    tools, rounds: result.timing.rounds, totalMs: result.timing.totalMs, model: result.timing.rounds[0]?.model };
  verifyCase(output);
  report.cases.push(output);
}));
report.treeUnchanged = await readFile(path.join(root, 'task-tree.md'), 'utf8') === main;
report.ok = report.treeUnchanged && report.cases.every(c => c.verified);
await writeFile(evidence, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ ok: report.ok, evidence, treeUnchanged: report.treeUnchanged,
  cases: report.cases.map(({ name, status, error, verified, totalMs, tools, model }) => ({ name, status, error, verified, totalMs, tools, model })) }));
if (!report.ok) process.exitCode = 1;
