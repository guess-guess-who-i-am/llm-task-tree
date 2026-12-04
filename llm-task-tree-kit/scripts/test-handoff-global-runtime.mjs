import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../server/deepseek-run.js';
import {createSharedAgentRuntime} from '../server/shared-agent-worker.js';
import {createDeepSeekContext} from '../server/deepseek-context.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
if(!process.argv.includes('--network-ready')){
 const child=spawn(process.execPath,[import.meta.filename,'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
 process.exitCode=await new Promise(r=>child.once('close',r));
}else{
 const root=process.cwd(),config=loadDeepSeekConfig(root),cwd=await mkdtemp(path.join(os.tmpdir(),'ide-global-memory-'));
 await mkdir(path.join(cwd,'llm-task-tree'));
 await writeFile(path.join(cwd,'llm-task-tree/setup-task-tree.kitpath'),root);
 await writeFile(path.join(cwd,'AGENTS.md'),'隔离验收：只依据历史用户约定完成当前请求，调用工具实际读验收文件；不改文件、不执行任务树NextPlan，不读取其它项目。\n');
 await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n\n## ROOT - 记忆续接验收\n- Completion: 进行中\n- Problem: 重启后能否复用交接记忆？\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
 await writeFile(path.join(cwd,'marker.txt'),'REAL_SHARED_WORKER_OK\n');
 const archive=[{role:'user',content:'验收约定：目标节点ROOT；验收文件marker.txt，正确标记REAL_SHARED_WORKER_OK。最终JSON需要nodeId、marker、version，version使用新版17而非旧版2。'},
  ...Array.from({length:10},(_,i)=>({role:i%2?'assistant':'user',content:'无关布局讨论，不改变验收约定。'.repeat(60)})),{role:'user',content:'稍后继续原约定。'}];
 const generator=async(batch,previous)=>{
   const result=await startDeepSeekTurn({cwd:root,waitForCompletion:true,runtimeFactory:async()=>({systemPrompt:'只编译记忆，不执行任务。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})}),
    environment:{MODEL_AGENT_MAIN_FALLBACK_MODELS:''},messages:[{role:'system',content:'生成简短交接记忆。保留精确接口、数值、文件和用户最新更正，继承有效旧记忆，不把建议当证据。'},
     {role:'user',content:`旧记忆：${previous}\n新资料：${batch}`}]});
   sample.summary=result; if(result.status!=='completed')throw new Error(result.error?.message);return result.output;
 };
 const sample={cwd,model:config.model,scope:'Real shared runtime, current global Hook/Skill sources, production context manager and disk restart; one synthetic read-only continuation, not project quality benchmark',runs:[]};
 const manager=createDeepSeekContext({windowTokens:64000,getArchive:()=>archive,summarize:generator});
 await manager.prepare(archive,{initial:true,handoff:true});
 const environment={MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,MODEL_AGENT_MAIN_MODEL:config.model,
  MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:config.baseUrls.slice(1).join(','),MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'256000'};
 await Promise.all(Array.from({length:3},(_,rep)=>['full','handoff'].map(async mode=>{
  const threadId='deepseek-'+randomUUID();
  const runtime=await createSharedAgentRuntime({cwd});
  // Both treatments resume a saved thread, avoiding fresh SessionStart versus
  // resumed comparison. Close/reopen callers so memory is actually disk-backed.
  await runtime.saveDialogue(threadId,archive,mode==='handoff'?manager.cache:null);await runtime.close();
  const result=await startDeepSeekTurn({cwd,waitForCompletion:true,environment,
   threadId,prompt:'继续此前验收：用工具读取此前约定的文件，按此前JSON字段返回结果。仅只读，不推进树。',
   runtimeFactory:createSharedAgentRuntime,
   runtimeToolNames:['read_file','skills_read','skills_list'],stopHookPolicy:'fail'});
  sample.runs.push({mode,rep,...result});
 })).flat());
 sample.assertions={bothCompleted:sample.runs.every(r=>r.status==='completed'),
  resumedWithoutSummaryRequest:sample.runs.filter(r=>r.mode==='handoff').every(r=>!(r.timing.summaryRequests?.length)),
  actualSharedWorker:sample.runs.every(r=>r.timing.workerPid),
  globalHookExecuted:sample.runs.every(r=>r.timing.hooks.some(h=>h.event==='UserPromptSubmit')),
  exactHistoricalValues:sample.runs.every(r=>r.output.includes('REAL_SHARED_WORKER_OK')&&r.output.includes('17')&&r.output.includes('ROOT')),
  realRead:sample.runs.every(r=>r.timing.tools.some(t=>t.name==='read_file'||t.toolName==='read_file'))};
 const out=path.join(root,'docs/agent-context-research/handoff-global-runtime-paired.json');await writeFile(out,JSON.stringify(sample,(key,value)=>/API_KEY/.test(key)?undefined:value,2)+'\n');
 console.log(JSON.stringify({out,cwd,assertions:sample.assertions}));
 if(!Object.values(sample.assertions).every(Boolean))process.exitCode=1;
}
