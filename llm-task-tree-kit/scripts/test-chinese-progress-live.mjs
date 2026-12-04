import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { parseTreeNodeFields } from '../server/tree-quality.js';

// Explicit live probe: real production model, shared worker, global configuration and Hooks.
// Only a new temp fixture is changed. No provider response bodies or credentials are logged.
const source = path.resolve(process.env.TASK_TREE_PROBE_SOURCE || path.resolve(import.meta.dirname, '..'));
const replay = process.argv[2] === '--verify-existing';
const fixture = replay ? path.resolve(process.argv[3]) : await mkdtemp(path.join(os.tmpdir(), 'chinese-progress-live-'));
const evidence = path.join(fixture, 'evidence.json');
const node = (id, title, fields) => `## ${id} - ${title}\n${Object.entries(fields).map(([key, value]) => `- ${key}: ${value}`).join('\n')}\n\n`;
const siblingFacts = '这条收入分支事实必须完整保留，不得为本轮身体任务整理收入分支。'.repeat(170);
const root = node('ROOT', '体验生活并守住生活底线', { Problem: '怎样获得体验并保持可持续的生活？', NextIdea: '先推进身体底盘。' });
const sibling = node('N1', '收入系统', { Problem: '怎样形成可积累的收入？', Notes: siblingFacts });
const main = '# LLM Task Graph\n\n' + root + sibling +
  node('N9', '身体底盘', { Problem: '怎样养好身体并安排时间？', Approach: '先建立可执行的作息习惯，不做健康诊断。', NextIdea: '展开睡眠和时间安排。' }) +
  node('N9_1', '睡眠习惯', { Problem: '怎样形成稳定的睡眠习惯？', Notes: '已有睡眠节点，必须保留原 ID。', NextIdea: '把睡眠习惯改成今晚可行动的步骤。' }) +
  node('N9_2', '时间安排', { Problem: '怎样让身体和其它任务都有时间？', Notes: '已有时间节点，必须保留原 ID。', NextIdea: '安排不透支精力的一周。' }) +
  '# GraphState\n- Current: ROOT\n- Next: N9\n- NextPlan: 用户备忘，不执行也不修改\n\n# Edges\n' +
  '## E1 - 收入\n- Endpoints: ROOT, N1\n- Label: 保持收入底线\n\n## E9 - 身体\n- Endpoints: ROOT, N9\n- Label: 先养好身体\n\n## E91 - 睡眠\n- Endpoints: N9, N9_1\n- Label: 作息支撑身体\n\n## E92 - 时间\n- Endpoints: N9, N9_2\n- Label: 给各任务留时间\n';
assert.ok(Buffer.byteLength(main) > 12 * 1024, 'fixture must exercise the former size blocker');
const sample = { fixture, model: 'production configured model (not overridden)', originalBytes: Buffer.byteLength(main), assertions: {}, polls: [], rounds: [], tools: [] };
async function verifyPersisted(result) {
  const now = await readFile(path.join(fixture, 'task-tree.md'), 'utf8');
  const mainNodes = parseTreeNodeFields(now);
  const n9 = mainNodes.find(n => n.id === 'N9');
  assert.ok(n9?.fields.SubtreeFile, 'real persisted N9 subtree reference');
  const sub = await readFile(path.join(fixture, n9.fields.SubtreeFile.trim()), 'utf8');
  const subNodes = parseTreeNodeFields(sub);
  assert.equal(result.status, 'completed', result.error);
  const graph = text => {
    const section = text.match(/# GraphState[\s\S]*?(?=# Edges)/)?.[0] || '';
    return Object.fromEntries(['Current', 'Next', 'NextPlan', 'ChainForceNext'].map(key => [key, section.match(new RegExp(`^- ${key}:([^\\n]*)`, 'm'))?.[1]?.trim() || '']));
  };
  assert.deepEqual(graph(now), graph(main), 'user focus unchanged (semantic, not serializer formatting)');
  assert.equal(mainNodes.find(n => n.id === 'N1')?.fields.Notes.trim(), siblingFacts, 'full sibling facts unchanged');
  assert.ok(mainNodes.some(n => n.id === 'ROOT'));
  assert.ok(!mainNodes.some(n => n.id === 'N9_1' || n.id === 'N9_2'), 'existing descendants moved from main');
  for (const id of ['N9_1', 'N9_2']) {
    const kept = subNodes.find(n => n.id === id);
    assert.ok(kept?.fields.Approach?.trim() && kept.fields.Metrics?.trim() && kept.fields.NextIdea?.trim(), `${id}: actions actually persisted with original ID`);
  }
  assert.match(result.output, /本轮已完成/);
  assert.equal(result.terminalProgress?.phase, 'completed');
  assert.equal(result.terminalProgress?.estimatedRemainingMs, 0);
  const chinese = (result.output.match(/[\u3400-\u9fff]/g) || []).length;
  const english = (result.output.replace(/\b(?:ROOT|N\d[\w-]*|GraphState|CurrentResult|NextIdea|Approach|Metrics|Notes|Problem|Completion|SubtreeFile|Folded|true|task_tree_subtree)\b/g, '').match(/[A-Za-z]/g) || []).length;
  result.language = { chineseCharacters: chinese, latinLetters: english, ratio: chinese / Math.max(1, chinese + english) };
  assert.ok(result.language.ratio > 0.65, 'model progress and final prose mostly Chinese');
  result.assertions = { actualDiskWrite: true, stableNodeIds: true, untouchedSiblingFacts: true, untouchedFocus: true, mostlyChinese: true, explicitEnd: true, terminalProgress: true };
}
if (replay) {
  const saved = JSON.parse(await readFile(evidence, 'utf8'));
  await verifyPersisted(saved);
  saved.initialHarnessFailure = saved.failure;
  delete saved.failure;
  saved.reverifiedWithoutModelRerun = true;
  await writeFile(evidence, JSON.stringify(saved, null, 2) + '\n');
  console.log(JSON.stringify({ evidence, status: saved.status, seconds: saved.endToEndMs / 1000, assertions: saved.assertions, language: saved.language }));
  process.exit(0);
}
let child, closed, run, failed = false;
const started = Date.now();
try {
  await mkdir(path.join(fixture, '.codex/hooks'), { recursive: true });
  await mkdir(path.join(fixture, 'llm-task-tree'), { recursive: true });
  await writeFile(path.join(fixture, 'task-tree.md'), main);
  await writeFile(path.join(fixture, 'AGENTS.md'), '# 隔离试验\n\n用中文说明进度和结果。用户最新要求优先于旧 NextPlan。先 task_tree_focus 和 task_tree_read 读取真实节点；只改 N9 分支。不得读取工程源码、密钥或其它项目。使用 task_tree_subtree 保存成果，并保留全部原节点 ID、ROOT、收入分支事实和 GraphState。篇幅和格式检查只是提示，不要求为此整理其它分支。独立子树根与子节点用二元边连接。\n');
  await writeFile(path.join(fixture, 'llm-task-tree/setup-task-tree.kitpath'), source);
  for (const name of ['AGENTS.task-tree.md', 'AGENTS.node-writing.md', 'check-tree-compact.ps1']) await copyFile(path.join(source, 'llm-task-tree', name), path.join(fixture, 'llm-task-tree', name));
  await cp(path.join(source, 'llm-task-tree/skills'), path.join(fixture, 'llm-task-tree/skills'), { recursive: true });
  for (const name of ['hooks.json', 'hooks/turn-start.mjs', 'hooks/stop-postflight.mjs']) await copyFile(path.join(source, '.codex', name), path.join(fixture, '.codex', name));
  const environment = await localNetworkEnvironment();
  child = spawn(process.execPath, [path.join(source, 'server.js')], {
    cwd: source, env: { ...environment, PATH: `${path.dirname(process.execPath)}:${environment.PATH || ''}`, PORT: '0', TASK_TREE_PROJECT_ROOT: fixture, TASK_TREE_GLOBAL_ENV_FILE: '/Library/hyf/并行ide/.env', TASK_TREE_NO_OPEN: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  closed = new Promise(resolve => child.once('close', resolve));
  child.stderr.on('data', () => {});
  const url = await new Promise((resolve, reject) => {
    let log = '';
    const timeout = setTimeout(() => reject(new Error('fixture startup timeout')), 15000);
    const fail = () => { clearTimeout(timeout); reject(new Error('fixture startup failed')); };
    child.once('error', fail); child.once('exit', fail);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      log += chunk; const match = log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { clearTimeout(timeout); child.removeListener('error', fail); child.removeListener('exit', fail); resolve(match[1]); log = ''; }
    });
  });
  const prompt = '请实际完善 N9 身体底盘：将已有 N9_1 睡眠习惯和 N9_2 时间安排写成可立即行动的子节点，沿用这两个 ID，按需加一个身体活动子节点。调用 task_tree_subtree(action="write",path="subtrees/N9-subtree.md",foldRoot="N9",markdown,reason) 保存独立子树，保留 ROOT、收入分支全部事实和 GraphState。先 focus 和 read，只有必要时才读协议；不要查 IDE 工程实现。主树超过12KiB不是阻塞，不要整理或折叠其它分支。中间进度用简短中文，成功后明确写“本轮已完成”并说明实际改动；失败就明确写未完成与原因。不要编造个人身体情况，提供普通作息与时间安排，不做医学诊断。';
  const sent = Date.now();
  const response = await fetch(url + '/api/codex/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ progress: true, nodeId: 'N9', treeId: 'method', prompt }) });
  sample.acceptMs = Date.now() - sent;
  assert.equal(response.status, 202, 'execution accepted');
  const accepted = await response.json();
  assert.ok(accepted.id);
  for (;;) {
    const status = await fetch(url + '/api/codex/run/' + accepted.id);
    assert.equal(status.status, 200);
    run = (await status.json()).run;
    const snapshot = { elapsedMs: Date.now() - sent, status: run.status, progress: run.progress };
    const old = sample.polls.at(-1);
    if (!old || old.status !== snapshot.status || old.progress?.phase !== snapshot.progress?.phase || snapshot.elapsedMs - old.elapsedMs > 10000) sample.polls.push(snapshot);
    if (!['starting', 'running'].includes(run.status)) break;
    if (child.exitCode !== null) throw new Error('fixture server exited');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  sample.status = run.status;
  sample.output = run.output;
  sample.error = run.error;
  sample.timing = run.timing;
  sample.rounds = run.timing?.rounds || [];
  sample.tools = run.timing?.tools || [];
  sample.terminalProgress = run.progress;
  const toolEvents = (run.events || []).filter(e => e.type === 'tool/completed');
  sample.toolResults = toolEvents.map(e => ({ toolName: e.toolName, ok: e.result?.ok !== false && !e.result?.error, error: e.result?.error || '' }));
  await verifyPersisted(sample);
  assert.ok(sample.toolResults.every(t => t.ok), 'no tool retry or gate failure in this actual turn');
  sample.assertions.noToolFailure = true;
} catch (error) {
  failed = true; sample.failure = error.message;
  if (run) { sample.status = run.status; sample.error = run.error; sample.output = run.output; sample.timing = run.timing; sample.terminalProgress = run.progress; }
} finally {
  if (child && child.exitCode === null) { child.kill('SIGTERM'); await closed; }
  sample.endToEndMs = Date.now() - started;
  await writeFile(evidence, JSON.stringify(sample, null, 2) + '\n');
}
console.log(JSON.stringify({ evidence, fixture, status: sample.status, failure: sample.failure, seconds: sample.endToEndMs / 1000, assertions: sample.assertions }));
if (failed) process.exitCode = 1;
