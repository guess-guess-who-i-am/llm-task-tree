import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { saveAttachment, materializeAttachments } from '../server/chat-attachments.js';
import { createAgentRuntime } from '../server/agent-runtime.js';
const require = createRequire(import.meta.url);
const { createCanvas } = createRequire(require.resolve('pdfjs-dist/package.json'))('@napi-rs/canvas');
const canvas = createCanvas(500, 180), context = canvas.getContext('2d');
context.fillStyle = '#0000ff'; context.fillRect(0, 0, 500, 180);
context.fillStyle = '#ffffff'; context.font = '64px sans-serif'; context.fillText('789', 150, 110);
const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'attachment-live-'));
const scope = { projectRoot, treeId: 'method', nodeId: 'ROOT' };
try {
  const attachment = await saveAttachment({ ...scope, name: 'test.png', bytes: canvas.toBuffer('image/png') });
  const probes = [
    { kind: 'text', messages: [{ role: 'user', content: '只回复数字123，不调用工具。' }] },
    { kind: 'image', messages: await materializeAttachments([{ role: 'user', content: '只回答原图的背景是什么颜色、里面是什么数字。不能仅依据图片文字识别猜测颜色。', attachments: [attachment] }], scope) }
  ];
  const results = await Promise.all(probes.map(async probe => {
    const started = Date.now();
    const result = await startDeepSeekTurn({ cwd: projectRoot, messages: probe.messages, waitForCompletion: true, completionTimeoutMs: 60000,
      runtimeFactory: async () => {
        const runtime = await createAgentRuntime({cwd:projectRoot,homeDir:projectRoot,codexHome:path.join(projectRoot,'.codex'),
          treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
        return {...runtime,systemPrompt:'附件保留原件地址；需要看图时用 view_image，不能只根据文件名或文字识别猜测。',
          tools:runtime.tools.filter(tool=>['view_image','read_file'].includes(tool.function.name))};
      } });
    return { kind: probe.kind, status: result.status, elapsedMs: Date.now() - started, answer: result.output || '',
      error: result.error ? (result.error.message.match(/HTTP \d+/)?.[0] || (result.error.message.includes('不支持图片') ? '模型拒绝视觉输入' : '请求未完成')) : '',
      attempts: (result.timing?.rounds || []).flatMap(r => r.attempts || []).map(a => ({ status: a.status, requestMs: a.requestMs })) };
  }));
  const evidence = { testedAt: new Date().toISOString(), scope: '当前共享配置的真实模型请求，不执行用户节点；图片通过只读工具按需读取', results };
  await writeFile(path.resolve(import.meta.dirname, '../docs/chat-attachments-live.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally { await rm(projectRoot, { recursive: true, force: true }); }
