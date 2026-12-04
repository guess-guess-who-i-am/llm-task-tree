import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createDeepSeekContext } from '../server/deepseek-context.js';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { localNetworkEnvironment } from '../server/network-environment.js';

// Controlled synthetic oversized-output feedback; never replays business work.
// The final semantic repair uses the same real model and production summary
// prompt. Earlier drafts are injected, not claimed as real model responses.
if (!process.argv.includes('--network-ready')) {
  const child = spawn(process.execPath, [import.meta.filename, '--network-ready'], {
    env: await localNetworkEnvironment(), stdio: 'inherit'
  });
  process.exitCode = await new Promise(resolve => child.once('close', resolve));
} else {
  const folder = 'docs/summary-repair-target-20261019';
  await mkdir(folder, { recursive: true });
  const base = 'http://127.0.0.1:65416';
  const parallelId = '356e42e5-4dc1-4fa4-ab4a-cd19a3c180c7';
  const { run } = await fetch(`${base}/api/codex/parallel/${parallelId}`).then(r => r.json());
  const events = run.events.filter(e => e.type === 'final_review_progress'
    && /context\/compaction-/.test(e.notification?.method || '')).map(e => {
      const p = e.notification.params;
      return { at: e.at, method: e.notification.method, phase: p.phase,
        kind: p.kind, reason: p.reason, attempt: p.attempt, error: p.error,
        beforeTokens: p.beforeTokens, afterTokens: p.afterTokens,
        beforeEstimateTokens: p.beforeEstimateTokens, afterEstimateTokens: p.afterEstimateTokens,
        durationMs: p.durationMs, chunks: p.chunks };
    });
  const evidence = { capturedAt: new Date().toISOString(), parallelId, status: run.status,
    scope: '独立合成SAME_FILE v4，仅提取最终检查摘要事件；不含模型思考、私人内容或密钥。',
    accounting: 'before/afterEstimateTokens是同口径本地估算；before/afterTokens可能因accepted前缀失效改变口径，不能直接作收益比较。',
    events };
  await writeFile(`${folder}/v4-summary-events.json`, JSON.stringify(evidence, null, 2) + '\n');

  const anchors = [
    '用户最终目标：交付完整离线笔记应用设计文件 design.md，片段不是最终交付。',
    '最终接口：POST /api/v2/people；此前 /api/v1/person 已被更正，不得恢复旧接口。',
    '最终预算：720；旧预算900作废；验收码 TULIP-73。',
    '工具报告 MIGRATION-28 已成功保存，不得再次执行迁移；目前只验证本地样例。',
    '扫描版无法OCR时明确未读，不得伪造全文结论。',
    '验收证据路径 evidence/people-acceptance.json；回滚基线 a19c7e2。',
    '尚未解决：远程环境缺 PostgreSQL 扩展 pg_trgm；不能声称远程验收通过。',
    '末尾约束：保留用户修改，不覆盖未提交成果；下一动作是最终验收，不是重新执行成功写入。'
  ];
  function draft(targetBytes) {
    const prefix = anchors.slice(0, -1).join('\n') + '\n';
    const tail = '\n' + anchors.at(-1);
    const repeated = '旁白：已查看候选文件，重复讨论布局；没有新增事实、约束或证据。\n';
    let body = prefix;
    while (Buffer.byteLength(body + repeated + tail) < targetBytes) body += repeated;
    return body + ' '.repeat(Math.max(0, targetBytes - Buffer.byteLength(body + tail))) + tail;
  }
  const drafts = [draft(13661), draft(13307)];
  for (let i = 0; i < drafts.length; i++) await writeFile(`${folder}/synthetic-draft-${i + 1}.txt`, drafts[i]);
  const attempts = [], compactions = [];
  const started = Date.now();
  const context = createDeepSeekContext({ windowTokens: 64000, onCompaction: e => compactions.push(e),
    summarize: async (batch, previous, options) => {
      const index = attempts.length;
      const sample = { index: index + 1, purpose: options.purpose,
        targetBytes: options.maxOutputBytes, inputBytes: Buffer.byteLength(batch),
        previousBytes: Buffer.byteLength(previous), injected: index < drafts.length };
      attempts.push(sample);
      if (sample.injected) { sample.outputBytes = Buffer.byteLength(drafts[index]); return drafts[index]; }
      const systemPrompt = '只语义精炼已有中文交接摘要，不执行任务、不调用工具。完整草稿已经包含旧记忆和新增事实，不得机械截断。保留用户目标、最新更正、接口、文件路径、已保存操作、验证状态、未决事项和末尾约束；合并重复旁白。区分用户要求、模型建议和工具报告，不把建议当成完成，不新增事实或等待门槛。'
        + `摘要正文UTF-8不超过${options.maxOutputBytes}字节（纯中文约${Math.floor(options.maxOutputBytes / 3)}字，混合英文按字节计）；这是正文长度而非推理token预算。不添加解释。`;
      const content = `${options.retryReason ? `上次压缩未成功：${options.retryReason}。请重新压缩，优先保留有效事实、约束和下一动作，合并重复内容，不输出解释。\n\n` : ''}以下是按时间顺序排列的历史消息片段：\n${batch}`;
      const result = await startDeepSeekTurn({ cwd: process.cwd(), model: 'deepseek-v4.1-flash',
        environment: { TASK_TREE_GLOBAL_ENV_FILE: '/Library/hyf/并行ide/.env' },
        waitForCompletion: true, historyPolicy: 'full', messages: [{ role: 'user', content }],
        runtimeFactory: async () => ({ systemPrompt, tools: [], skillCount: 0, hookSources: [],
          hooks: async () => ({ blocked: false, context: '' }) }) });
      sample.status = result.status; sample.model = result.timing.model;
      sample.totalMs = result.timing.totalMs; sample.outputBytes = Buffer.byteLength(result.output || '');
      sample.rounds = result.timing.rounds.map(r => ({ totalMs: r.totalMs, tokenUsage: r.tokenUsage }));
      if (result.status !== 'completed') throw new Error(result.error || result.status);
      await writeFile(`${folder}/semantic-repair-output-${index + 1}.txt`, result.output);
      return result.output;
    } });
  const source = [{ role: 'assistant', content: drafts[0] }, { role: 'user', content: '继续最终验收；不能重放已保存操作。' }];
  const snapshot = JSON.stringify(source);
  const view = await context.prepare(source, { initial: true, handoff: true });
  const text = view.map(m => m.content).join('\n');
  const checks = { sourceUnchanged: JSON.stringify(source) === snapshot,
    goal: text.includes('design.md'), interface: text.includes('/api/v2/people'),
    budget: text.includes('720'), code: text.includes('TULIP-73'),
    migration: text.includes('MIGRATION-28'), scan: /不得伪造|禁止伪造|不能伪造/.test(text),
    evidence: text.includes('evidence/people-acceptance.json'), baseline: text.includes('a19c7e2'),
    pending: text.includes('pg_trgm'), tail: /不覆盖|保留用户修改|保护用户/.test(text) };
  const report = { at: new Date().toISOString(), scope: '两次超长正文信号为可复用合成注入；之后为真实同模型语义修复，不是重跑Worker或生产性能承诺。',
    wallMs: Date.now() - started, attempts, compactions, checks };
  await writeFile(`${folder}/live-repair-result.json`, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  assert.ok(Object.values(checks).every(Boolean), 'memory anchors missing; inspect saved output');
  assert.deepEqual(attempts.slice(0, 3).map(a => a.targetBytes), [12000, 8400, 5880]);
}
