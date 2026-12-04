import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
if(!process.argv.includes('--network-ready')){
 const child=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
 process.exitCode=await new Promise(r=>child.once('close',r));
}else{
 const root=process.cwd(),config=loadDeepSeekConfig(root);
 const result=await startDeepSeekTurn({cwd:root,waitForCompletion:true,
  environment:{MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,MODEL_AGENT_MAIN_MODEL:config.model,MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
  runtimeFactory:async()=>({systemPrompt:'连通验收，只回复中文：连接正常。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})}),
  messages:[{role:'user',content:'只回复连接正常，不调用工具，不处理项目。'}]});
 const report={checkedAt:new Date().toISOString(),model:config.model,status:result.status,error:result.error,output:result.output,timing:result.timing};
 await writeFile('docs/agent-context-research/memory-study-model-probe.json',JSON.stringify(report,null,2)+'\n');
 console.log(JSON.stringify({model:config.model,status:result.status,errorCode:result.error?.code,ms:result.timing.totalMs,output:result.output}));
}
