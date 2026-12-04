import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { localNetworkEnvironment } from '../server/network-environment.js';

const source = path.resolve(import.meta.dirname, '..');
const root = await mkdtemp(path.join(os.tmpdir(), 'adaptive-deepseek-live-'));
const evidenceFile = path.join(source, 'docs', 'adaptive-node-deepseek-live.json');
await mkdir(path.join(root, 'deliverables'));
await writeFile(path.join(root, 'task-tree.md'), '# LLM Task Graph\n\n## ROOT - 验证自动执行方式\n- Problem: 在同一个入口判断直接执行与拆分并行。\n\n## SMALL - 单一交付\n- Problem: 生成一个简短文件。\n- NextIdea: 写 deliverables/small.txt，内容是直接执行成功。\n\n## LARGE - 独立交付\n- Problem: 并发完成三个互不重复的交付物。\n- NextIdea: 三份互相独立的短文档：attachments.md说明拖放附件；streaming.md说明中间输出；history.md说明续聊记录。\n\n# GraphState\n- Current: ROOT\n- Next: SMALL\n\n# Edges\n');
await writeFile(path.join(root, 'AGENTS.md'), '# 隔离模型验收\n用中文工作。仅修改当前隔离项目中用户指定的交付物和自己的任务树节点。不要读取工程源码、秘密或其他目录。本轮目标已具体时直接执行；独立多交付物按需拆分。完成后简短说明实际结果。\n');
const sample = { fixture: root, provider: 'configured DeepSeek', cases: [] };
let child, closed;
try {
  const environment = await localNetworkEnvironment();
  child = spawn(process.execPath, [path.join(source, 'server.js')], { cwd: source, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...environment, PATH: `${path.dirname(process.execPath)}:${environment.PATH || ''}`, PORT: '0', TASK_TREE_PROJECT_ROOT: root,
    TASK_TREE_GLOBAL_ENV_FILE: '/Library/hyf/并行ide/.env', TASK_TREE_QUALITY_MODE: 'advisory', TASK_TREE_NO_OPEN: '1'
  } });
  closed = new Promise(resolve => child.once('exit', resolve));
  child.stderr.on('data', () => {});
  const base = await new Promise((resolve, reject) => { let output = ''; const timer = setTimeout(() => reject(new Error('startup timeout')), 15000); child.stdout.on('data', chunk => { output += chunk; const match = output.match(/running at (http:\/\/127\.0\.0\.1:\d+)/); if (match) { clearTimeout(timer); resolve(match[1]); } }); child.once('error', reject); });
  sample.base = base;
  await writeFile(evidenceFile, JSON.stringify(sample, null, 2));
  for (const input of [
    { nodeId: 'SMALL', prompt: '执行 SMALL：仅创建 deliverables/small.txt，内容为“直接执行成功”，并回写 SMALL 的 CurrentResult。这是一个单一的小交付物。' },
    { nodeId: 'LARGE', prompt: '执行 LARGE：交付 deliverables/attachments.md、deliverables/streaming.md、deliverables/history.md 三份独立文档，分别介绍拖放附件、中间输出、续聊记录，每份约200字，面向普通IDE用户，不编造已有实现证据。三份内容互相不依赖，按最有利于并发交付的方式推进；回写自己的实际成果，完成后汇总。' }
  ].filter(input => !process.argv.includes('--large-only') || input.nodeId === 'LARGE')) {
    const started = Date.now();
    const response = await fetch(base + '/api/codex/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, treeId: 'method', progress: true }) });
    const accepted = await response.json(); if (!response.ok) throw new Error(accepted.error);
    let run;
    while (Date.now() - started < 11 * 60 * 1000) {
      run = (await (await fetch(base + '/api/codex/run/' + accepted.id)).json()).run;
      if (['completed', 'failed', 'stopped'].includes(run.status)) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    const result = { nodeId: input.nodeId, status: run.status, error: run.error, wallMs: Date.now() - started,
      executionMode: run.executionMode, parallel: run.parallel, timing: run.timing, output: run.output,
      events: (run.events || []).filter(event => ['worker/phase', 'worker/status', 'worker/output', 'completed', 'failed'].includes(event.type)) };
    if (run.parallel?.id) result.parallelRun = (await (await fetch(base + '/api/codex/parallel/' + run.parallel.id)).json()).run;
    sample.cases.push(result);
    await writeFile(evidenceFile, JSON.stringify(sample, null, 2));
    console.log(JSON.stringify({ nodeId: input.nodeId, status: run.status, seconds: result.wallMs / 1000, workers: run.parallel?.jobs?.length || 1 }));
    assert.equal(run.status, 'completed', run.error);
    if (input.nodeId === 'SMALL') { assert.equal(run.parallel, null); assert.match(await readFile(path.join(root, 'deliverables/small.txt'), 'utf8'), /直接执行成功/); }
    else {
      assert.ok(run.parallel?.jobs?.length >= 2, 'independent deliveries should use adaptive planning');
      for (const file of ['attachments.md', 'streaming.md', 'history.md']) assert.ok((await readFile(path.join(root, 'deliverables', file), 'utf8')).length >= 100);
      assert.ok(run.parallel.jobs.every(job => job.status === 'completed'));
    }
  }
  sample.assertions = { realProvider: true, directSmall: sample.cases.some(c => c.nodeId === 'SMALL'), automaticSplit: true, allFilesPersisted: true };
} catch (error) { sample.failure = error.message; process.exitCode = 1; }
finally {
  await writeFile(evidenceFile, JSON.stringify(sample, null, 2));
  console.log(JSON.stringify({ evidence: evidenceFile, assertions: sample.assertions || null, failure: sample.failure || null }));
  child?.kill('SIGTERM'); if (closed) await closed;
}
