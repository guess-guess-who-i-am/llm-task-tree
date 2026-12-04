// Synthetic, read-only production-model continuation. Never print credentials.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startDeepSeekTurn, loadDeepSeekConfig } from '../server/deepseek-run.js';
const config=loadDeepSeekConfig(process.cwd());
const cwd=await mkdtemp(path.join(os.tmpdir(),'history-live-')),home=path.join(cwd,'home');await mkdir(home);
await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n## ROOT - 合成回忆测试\n- Problem: 回忆旧约定\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
const outputFile=path.resolve(process.argv[2] || 'docs/agent-context-research/history-retrieval-production-live.json');
const messages=[{role:'user',content:'讨论合成导出功能的约定。'},
  {role:'assistant',content:'导出的虚构代号是 雾桥-7319；CSV 必须 UTF-8，行结束符 LF。'},
  {role:'user',content:'可以，接受这个导出约定。'}, {role:'assistant',content:'稍后再做。'},
  {role:'user',content:'界面用淡蓝色。'}, {role:'assistant',content:'界面另行处理。'},
  {role:'user',content:'回忆你此前关于导出的约定：代号、编码、行结束符分别是什么？只需回忆，不修改文件。'}];
let workerPid;const started=performance.now();
const result=await startDeepSeekTurn({cwd,messages,dialogueContext:messages,waitForCompletion:true,
  runtimeToolNames:[],systemPrompt:'这是合成回忆测试，只回忆已存的约定；不读取文件、不执行命令、不修改树。需要旧旁白时使用提供的历史检索工具。',
  environment:{CODEX_HOME:home,MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,
    MODEL_AGENT_MAIN_MODEL:config.model,MODEL_AGENT_MAIN_FALLBACK_MODELS:config.fallbackModels.join(','),
    MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:config.baseUrls.slice(1).join(','),TASK_TREE_PROJECT_ROOT:cwd},
  onNotification:m=>{if(m.method==='runtime/ready')workerPid=m.params.worker?.pid;}});
const evidence={schema:'history-retrieval-live/v1',synthetic:true,status:result.status,model:result.timing?.model,
  durationMs:performance.now()-started,output:result.output,error:result.error?.message || '',
  correct:['雾桥-7319','UTF-8','LF'].every(s=>result.output.includes(s)),timing:result.timing,tokenUsage:result.tokenUsage};
await writeFile(outputFile,JSON.stringify(evidence,null,2)+'\n');
if(workerPid)try{process.kill(workerPid,'SIGTERM');}catch{}
console.log(JSON.stringify({status:evidence.status,correct:evidence.correct,model:evidence.model,durationMs:evidence.durationMs,
  retrievalTools:(result.timing?.tools||[]).map(t=>({name:t.toolName,executeMs:t.executeMs})),rounds:result.timing?.rounds?.length,
  tokenUsage:evidence.tokenUsage,outputFile}));
if(evidence.status!=='completed'||!evidence.correct)process.exitCode=1;
