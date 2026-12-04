import {writeFile,mkdir} from 'node:fs/promises';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
import {createSharedAgentRuntime} from '../server/shared-agent-worker.js';
const calls=[],start=performance.now();
const result=await startDeepSeekTurn({cwd:process.cwd(),waitForCompletion:true,forceNewThread:true,
 prompt:'这是联网批量搜索的隔离工具冒烟，不执行业务节点、不改树。请把两个独立方向一次交给 web_search_batch：LLMCompiler ICML parallel function calling；WebThinker NeurIPS 2025 deep research search。每个方向取3条，不需要再次搜索、下载或总结论文。中文简短报告实际候选数量、是否有失败，不把候选称为已阅读全文。',
 runtimeToolNames:['web_search_batch','skills_list','skills_read'],
 runtimeFactory:async options=>{const runtime=await createSharedAgentRuntime(options);return {...runtime,hooks:(event,input)=>event==='Stop'?Promise.resolve({context:'',blocked:false,reports:[]}):runtime.hooks(event,input)};},
 onNotification:n=>{if(n.method==='tool/completed'){const call={name:n.params.name || n.params.toolName,durationMs:n.params.durationMs};calls.push(call);console.log(JSON.stringify(call));}}
});
const report={status:result.status,elapsedMs:Math.round(performance.now()-start),calls,answer:result.output,error:result.error?.message,timing:result.timing};
report.toolUsed=calls.some(x=>x.name==='web_search_batch');
await mkdir('docs/web-search-research',{recursive:true});await writeFile('docs/web-search-research/model-live.json',JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
if(result.status!=='completed' || !report.toolUsed)process.exitCode=1;
