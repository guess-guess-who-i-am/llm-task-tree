import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createSharedAgentRuntime } from '../server/shared-agent-worker.js';
import { snapshotWorkspace } from '../server/turn-tracker.js';

const source = path.resolve(import.meta.dirname, '..');
const output = path.join(source, 'docs/function-latency-profile.json');
const reuse = process.argv.includes('--reuse');
const prior = reuse ? JSON.parse(await readFile(output, 'utf8')) : null;
const fixture = prior?.fixture || await mkdtemp(path.join(os.tmpdir(), 'agent-function-profile-'));
const report = prior || { schema: 'agent-function-profile/v1', fixture, startedAt: new Date().toISOString(),
  waves: [], samples: [], scope: 'Diagnostic instrumented copies; no production source/config/business-tree writes' };
const prefix = '__IDE_PERF__';
const prompt = '请实际完善 N9 身体底盘：将已有 N9_1 睡眠习惯和 N9_2 时间安排写成可立即行动的子节点，沿用这两个 ID，按需加一个身体活动子节点。调用 task_tree_subtree(action="write",path="subtrees/N9-subtree.md",foldRoot="N9",markdown,reason) 保存独立子树，保留 ROOT、收入分支全部事实和 GraphState。先 focus 和 read，只有必要时才读协议；不要查 IDE 工程实现。主树超过12KiB不是阻塞，不要整理或折叠其它分支。中间进度用简短中文，成功后明确写“本轮已完成”并说明实际改动；失败就明确写未完成与原因。不要编造个人身体情况，提供普通作息与时间安排，不做医学诊断。';

const header = `import {performance as __performance} from 'node:perf_hooks';
const __records=[];
async function __measure(name,fn){const start=__performance.now();let ok=false;try{const value=await fn();ok=true;return value}finally{__records.push({name,startMs:start,durationMs:__performance.now()-start,ok})}}
function __sync(name,fn){const start=__performance.now();try{return fn()}finally{__records.push({name,startMs:start,durationMs:__performance.now()-start,ok:true})}}
process.on('exit',()=>process.stderr.write('${prefix}'+JSON.stringify(__records)+'\\n'));
`;

// Every replacement asserts its source anchor: measurements must match current code.
function replaceOnce(text, before, after) {
  assert.equal(text.split(before).length - 1, 1, `Instrumentation anchor mismatch: ${before}`);
  return text.replace(before, after);
}

async function instrumentRouter() {
  let code = await readFile('/Users/pku1727/.codex/hooks/skill-router.mjs', 'utf8');
  code = code.replace(/^#!.*\n/, '');
  code = replaceOnce(code, 'async function graphCandidates(', 'async function __originalGraphCandidates(');
  code = replaceOnce(code, 'function requestGraphWorker(', 'function __originalRequestGraphWorker(');
  code = replaceOnce(code, 'const [registry, ruleDocument] = await Promise.all([', 'const [registry, ruleDocument] = await __measure("router.readRegistryAndRules",()=>Promise.all([');
  code = replaceOnce(code, '    readFile(path.join(codexRoot, "skill-registry", "routing-rules.json"), "utf8").then(JSON.parse)\n  ]);', '    readFile(path.join(codexRoot, "skill-registry", "routing-rules.json"), "utf8").then(JSON.parse)\n  ]));');
  code = replaceOnce(code, 'const scored = skills.map((skill) => scoreSkill(skill, tokens, query, aliases)).filter((item) => item.score > 0);', 'const scored = __sync("router.scoreSkillBatch",()=>skills.map((skill) => scoreSkill(skill, tokens, query, aliases)).filter((item) => item.score > 0));');
  code = replaceOnce(code, 'scored.sort((a, b) => b.score - a.score || Number(a.skill.rank || 0) - Number(b.skill.rank || 0) || String(a.skill.name).localeCompare(String(b.skill.name)));', '__sync("router.sortCandidates",()=>scored.sort((a, b) => b.score - a.score || Number(a.skill.rank || 0) - Number(b.skill.rank || 0) || String(a.skill.name).localeCompare(String(b.skill.name))));');
  return header + code + '\nfunction graphCandidates(...a){return __measure("router.graphCandidates",()=>__originalGraphCandidates(...a))}\nfunction requestGraphWorker(...a){return __measure("router.requestGraphWorker",()=>__originalRequestGraphWorker(...a))}\n';
}

async function runProcess(label, executable, args, { input = '', env = {} } = {}) {
  const start = performance.now();
  const child = spawn(executable, args, { cwd: fixture, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', c => { stdout += c; });
  child.stderr.setEncoding('utf8').on('data', c => { stderr += c; });
  child.stdin.end(input);
  const timer = setTimeout(() => child.kill('SIGTERM'), 65_000);
  const exitCode = await new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  clearTimeout(timer);
  const spans = stderr.split('\n').filter(line => line.includes(prefix)).flatMap(line => JSON.parse(line.slice(line.indexOf(prefix) + prefix.length)));
  const sample = { label, durationMs: performance.now() - start, exitCode, spans, outputBytes: Buffer.byteLength(stdout),
    warnings: stderr.split('\n').filter(line => line && !line.includes(prefix)) };
  report.samples.push(sample);
  console.log(JSON.stringify({ label, ms: sample.durationMs, exitCode, spans }));
  assert.equal(exitCode, 0, `${label} failed`);
  return { stdout, sample };
}

async function timed(label, fn) {
  const start = performance.now();
  try { const value = await fn(); report.samples.push({ label, durationMs: performance.now() - start, ok: true }); return value; }
  catch (error) { report.samples.push({ label, durationMs: performance.now() - start, ok: false, error: error.message }); throw error; }
}

let runtime;
try {
  await mkdir(path.join(fixture, 'llm-task-tree'), { recursive: true });
  await writeFile(path.join(fixture, 'task-tree.md'), '# LLM Task Graph\n\n## ROOT - 隔离计时\n- Problem: 怎样定位执行耗时？\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
  await writeFile(path.join(fixture, 'llm-task-tree/setup-task-tree.kitpath'), source);
  const router = path.join(fixture, 'profile-router.mjs');
  await writeFile(router, await instrumentRouter());
  const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: fixture, prompt, session_id: 'diagnostic', turn_id: 'timing' });
  // Native dispatcher preserves the existing overlap of context + graph retrieval.
  // Test mode changes only script location, not prompt/registry/retrieval settings.
  const handlers = ['/Users/pku1727/.codex/hooks/context-refresh.mjs', router];
  if (reuse) {
    report.initialHarnessFailure = report.failure; delete report.failure;
    for (const sample of report.samples) if (sample.warnings) {
      sample.spans = sample.warnings.filter(line => line.includes(prefix)).flatMap(line => JSON.parse(line.slice(line.indexOf(prefix) + prefix.length)));
      sample.warnings = sample.warnings.filter(line => !line.includes(prefix));
    }
  }
  if (!reuse) report.waves.push({ name: 'global-hook', width: 2, execution: 'native Promise.all in dispatcher', retries: 0 });
  for (let i = 0; !reuse && i < 2; i++) await runProcess(`global.UserPromptSubmit.${i + 1}`, '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node',
    ['/Users/pku1727/.codex/hooks/hook-dispatch.mjs'], { input, env: { CODEX_HOOK_DISPATCH_TEST_MODE: '1', CODEX_HOOK_DISPATCH_HANDLERS_JSON: JSON.stringify(handlers) } });
  if (!reuse) await timed('snapshotWorkspace.fixture', () => snapshotWorkspace(fixture));
  if (!reuse) await timed('snapshotWorkspace.production.readOnly', async () => {
    const value = await snapshotWorkspace('/Users/pku1727/Desktop/建模世界');
    report.businessSnapshot = { count: value.count, truncated: value.truncated }; return value;
  });
  runtime = await timed('createSharedAgentRuntime.open', () => createSharedAgentRuntime({ cwd: fixture, environment: { TASK_TREE_QUALITY_MODE: 'advisory' } }));
  report.runtime = { pid: runtime.worker.pid, skills: runtime.skillCount, systemPromptBytes: Buffer.byteLength(runtime.systemPrompt), tools: runtime.tools.length };
  // task_tree_read is an explicit server.js tool, not a shared-runtime MCP tool.
  for (const [name, args] of [['task_tree_focus', {}], ['skills_list', { query: 'method-task-tree' }]])
    await timed(`runtime.call.${name}`, () => runtime.call(name, args));
  report.waves.push({ name: 'graph-cProfile', width: 1, retries: 0, reason: 'Independent graph instance, no concurrent retrieval load' });
  const graph = await runProcess('GraphToolCall.cProfile', '/Users/pku1727/.codex/tools/graph-tool-call-venv/bin/python',
    [path.join(source, 'scripts/profile-graph-retrieval.py')]);
  const graphReport = JSON.parse(graph.stdout);
  await writeFile(path.join(source, 'docs/graph-retrieval-function-profile.json'), JSON.stringify(graphReport, null, 2) + '\n');
  report.graph = graphReport.runs.map(r => ({ run: r.run, totalMs: r.totalMs, cold: r.cold, functions: r.functions.slice(0, 12) }));
} catch (error) { report.failure = error.message; process.exitCode = 1; }
finally {
  await runtime?.close();
  report.finishedAt = new Date().toISOString();
  await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ evidence: output, fixture, failure: report.failure }));
}
