import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { localNetworkEnvironment } from '../server/network-environment.js';

// Real configured gateway, synthetic tool result only. No user files, writes,
// credentials or business conversation are exposed in the evidence report.
if (!process.argv.includes('--network-ready')) {
  const child = spawn(process.execPath, [import.meta.filename, '--network-ready'], { env: await localNetworkEnvironment(), stdio: 'inherit' });
  process.exitCode = await new Promise(resolve => child.once('close', resolve));
} else {
  let reads = 0;
  const marker = 'LATEST_TOOL_HANDOFF_OK';
  const result = await startDeepSeekTurn({ cwd: process.cwd(), waitForCompletion: true,
    messages: [{ role: 'user', content: '调用一次 read_result 读取已保存的只读报告，然后用中文说明报告最末尾的验收标记及下一动作。不要重复读取、不要改文件。' }],
    environment: { MODEL_AGENT_MAIN_CONTEXT_WINDOW: '22000' },
    runtimeFactory: async () => ({ systemPrompt: '这是只读上下文自动恢复验收。工具报告很长，宿主会自动整理；根据真实报告回答，不执行其它任务。', tools: [], skillCount: 0, hookSources: [], hooks: async () => ({ blocked: false, context: '' }) }),
    tools: [{ type: 'function', function: { name: 'read_result', description: '读取已保存的固定只读报告', parameters: { type: 'object', properties: {}, additionalProperties: false } } }],
    toolHandler: async name => {
      if (name !== 'read_result') throw new Error('未授权工具');
      reads++;
      return { ok: true, saved: 'synthetic://module-v2', content: '工具报告：模块已保存，使用接口v2。\n' + '重复证据；'.repeat(3000) + `\n末尾验收标记：${marker}；下一动作：核对接口v2，不要重写模块。` };
    },
    onNotification: event => {
      if (event.method.startsWith('context/compaction-') || event.method === 'model/round-completed') console.log(JSON.stringify({ event: event.method, round: event.params?.round, beforeTokens: event.params?.beforeTokens, afterTokens: event.params?.afterTokens, durationMs: event.params?.durationMs, totalMs: event.params?.totalMs }));
    }
  });
  const report = { checkedAt: new Date().toISOString(), scope: '真实已配置网关，合成超长最新工具报告；不执行业务节点或全局Hook质量评估', status: result.status, error: result.error, reads, output: result.output, timing: result.timing,
    assertions: { completed: result.status === 'completed', readOnce: reads === 1, markerPreserved: result.output.includes(marker), toolResultCompacted: result.timing.compactions?.some(c => c.kind === 'tool-results' && c.phase === 'completed') || false, rawDialoguePreserved: !result.messages?.some(m => m.role === 'tool' || m.content?.includes('重复证据')) } };
  await writeFile(new URL('../docs/latest-tool-context-recovery-live.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
  process.exitCode = Object.values(report.assertions).every(Boolean) ? 0 : 1;
}
