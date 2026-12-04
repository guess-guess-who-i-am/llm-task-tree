import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startDeepSeekTurn } from '../server/deepseek-run.js';
import { createSharedAgentRuntime } from '../server/shared-agent-worker.js';

// Model/tool-choice smoke test, not a business-node acceptance run. Keep global
// startup/routing/tool Hooks; do not run the business project's final Stop gate.
const project=path.resolve(process.argv[2] || process.cwd());
const artifacts=await mkdtemp(path.join(os.tmpdir(),'ide-web-model-'));
const target=path.join(artifacts,'attention.pdf');
const start=performance.now(),calls=[];
const result=await startDeepSeekTurn({
  cwd:project,waitForCompletion:true,forceNewThread:true,
  prompt:`这是IDE联网能力的隔离冒烟测试，不执行或修改业务树。用联网工具搜索 Attention Is All You Need 原论文，再下载 arXiv 官方公开 PDF 到 ${target}。只需实际搜索和下载，不必阅读论文全文或进行文献综述。完成后简短报告实际结果，不能把知识库未索引当作不能联网。`,
  runtimeToolNames:['web_search','fetch_url','download_file','skills_list','skills_read','read_file','task_tree_focus','task_tree_node'],
  runtimeFactory:async options=>{
    const runtime=await createSharedAgentRuntime(options);
    return {...runtime,hooks:(event,input)=>event==='Stop'?Promise.resolve({context:'',blocked:false,reports:[]}):runtime.hooks(event,input)};
  },
  onNotification:notification=>{if(notification.method==='tool/completed')calls.push({name:notification.params.name || notification.params.toolName,durationMs:notification.params.durationMs});}
});
const report={status:result.status,elapsedMs:Math.round(performance.now()-start),calls,answer:result.output,error:result.error?.message,timing:result.timing};
try {assert.equal(result.status,'completed',result.error?.message);const bytes=await readFile(target);assert.ok(bytes.subarray(0,1024).includes(Buffer.from('%PDF-')));report.download={path:target,bytes:bytes.length};report.ok=true;}
catch(error){report.ok=false;report.error=error.message;process.exitCode=1;}
console.log(JSON.stringify(report,null,2));
