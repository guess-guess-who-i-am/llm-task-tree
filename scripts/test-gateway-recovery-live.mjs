import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { localNetworkEnvironment } from '../server/network-environment.js';

// Explicit live probe: same global model/configuration/Hooks, isolated read-only
// fixture. Never rerun the user's failed mutation or log credentials/bodies.
if (!process.argv.includes('--network-ready')) {
  const env = await localNetworkEnvironment();
  const child = spawn(process.execPath, [import.meta.filename, ...process.argv.slice(2), '--network-ready'], { env, stdio: 'inherit' });
  process.exitCode = await new Promise(resolve => child.once('close', resolve));
} else if (process.argv.includes('--minimal')) {
  // Discriminating probe only: same endpoint/model/key, tiny body without global
  // context/tools/Hooks. This is NOT evidence of full IDE tool execution.
  const result=await startDeepSeekTurn({
    cwd:path.resolve(import.meta.dirname,'..'),waitForCompletion:true,completionTimeoutMs:20000,
    environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env'},
    prompt:'只回答“你好”。',
    runtimeFactory:async()=>({systemPrompt:'用中文回答。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''}),close:async()=>{}})
  });
  const evidence=path.resolve(import.meta.dirname,'../docs/gateway-recovery-live.json');
  const report=JSON.parse(await readFile(evidence,'utf8'));
  report.minimalProbe={status:result.status,timing:result.timing,providerStatus:result.error?.message?.match(/DeepSeek HTTP (\d+)/)?.[1]||null,errorCategory:result.error?.message?.includes('超时')?'local deadline':null,shortAnswer:result.status==='completed'&&result.output.includes('你好')};
  await writeFile(evidence,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report.minimalProbe));
} else {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'gateway-recovery-live-'));
  const tree = '# LLM Task Graph\n\n## ROOT - 只读网关验证\n- Problem: 能否通过当前模型网关读取真实文件？\n- NextIdea: 读取 sample.txt，不修改文件。\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n';
  const sample = '网关验证编号：7319\n';
  await writeFile(path.join(cwd, 'task-tree.md'), tree);
  await writeFile(path.join(cwd, 'sample.txt'), sample);
  await writeFile(path.join(cwd, 'AGENTS.md'), '# 隔离只读验证\n用中文回答。只读取当前项目的 sample.txt，不改树、不做其它项目工作。\n');
  const notifications = [];
  const result = await startDeepSeekTurn({
    cwd, waitForCompletion: true,
    environment: { TASK_TREE_GLOBAL_ENV_FILE: '/Library/hyf/并行ide/.env' },
    runtimeToolNames: ['task_tree_focus', 'task_tree_read', 'read_file'],
    initialToolCalls: ['task_tree_focus', 'task_tree_read'].map(name => ({ id: `host-${name}`, type: 'function', function: { name, arguments: '{}' } })),
    prompt: '这是隔离只读网关验证。树和焦点已由宿主预读。请调用 read_file 读取 sample.txt 完整正文，中文报告其中的验证编号，并写明本轮已完成。不修改任何文件，不查其它项目，不读取密钥。',
    onNotification: message => {
      if (message.method === 'model/request-retrying') notifications.push({ type: message.method, ...message.params });
      if (message.method === 'tool/completed') notifications.push({ type: message.method, name: message.params.toolName, ok: message.params.result?.ok !== false && !message.params.result?.error });
    }
  });
  const report = { fixture: cwd, status: result.status, timing: result.timing, notifications, assertions: {} };
  try {
    assert.equal(result.status, 'completed', 'live provider did not complete');
    assert.match(result.output, /7319/);
    assert.ok(notifications.some(n => n.name === 'read_file' && n.ok));
    assert.equal(await readFile(path.join(cwd, 'sample.txt'), 'utf8'), sample);
    assert.equal(await readFile(path.join(cwd, 'task-tree.md'), 'utf8'), tree);
    report.assertions = { actualToolCall: true, correctAnswer: true, unchangedFiles: true, fullGlobalRuntime: true };
  } catch (error) {
    report.failure = error.message;
    // The production failure text can contain provider HTML. Persist only status
    // and local error category here; diagnostic header allowlist is in timing.
    report.providerStatus = result.error?.message?.match(/DeepSeek HTTP (\d+)/)?.[1] || null;
    process.exitCode = 1;
  }
  const evidence = path.resolve(import.meta.dirname, process.argv.includes('--failover') ? '../docs/gateway-failover-live.json' : process.argv.includes('--retest') ? '../docs/gateway-retry-live-retest.json' : '../docs/gateway-recovery-live.json');
  await writeFile(evidence, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ evidence, status: report.status, totalMs: result.timing?.totalMs, rounds: result.timing?.rounds, assertions: report.assertions, failure: report.failure }));
}
