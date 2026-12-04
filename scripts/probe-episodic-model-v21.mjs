// Read-only gateway telemetry. No user-project tools or configuration writes.
import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {archivePrompt} from './episodic-memory-v20.mjs';
if(!process.argv.includes('--run'))throw Error('EXPLICIT_RUN_REQUIRED');
if(!process.argv.includes('--network-ready')){
  const p=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exitCode=await new Promise(resolve=>p.once('close',resolve));
}else{
  const arg=(name,fallback)=>process.argv.find(x=>x.startsWith('--'+name+'='))?.slice(name.length+3)||fallback;
  const out=path.resolve(arg('out','docs/agent-context-research/episodic-model-probe-v21.json'));
  const study=JSON.parse(await readFile('docs/agent-context-research/tree-dialogue-v20-episodic.json','utf8'));
  const row=study.rows.find(r=>r.taskId==='csv-import'&&r.method==='index-summary');
  const cfg=loadDeepSeekConfig(process.cwd()),env={MODEL_AGENT_MAIN_BASE_URL:cfg.baseUrl,MODEL_AGENT_MAIN_API_KEY:cfg.apiKey,MODEL_AGENT_MAIN_MODEL:'glm-5.3',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:cfg.baseUrls.slice(1).join(','),MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'256000'};
  const input={previous:[],delta:row.archive.map((m,i)=>({sourceId:'m'+i,...m}))};
  const report={schema:'episodic-model-telemetry/v21',startedAt:new Date().toISOString(),requestBytes:Buffer.byteLength(JSON.stringify(input)),status:'running',events:[],textChars:0,reasoningChars:0};
  await mkdir(path.dirname(out),{recursive:true});let pending=Promise.resolve();
  const save=()=>{report.updatedAt=new Date().toISOString();const data=JSON.stringify(report,null,2)+'\n';pending=pending.then(async()=>{await writeFile(out+'.tmp',data);await rename(out+'.tmp',out)});return pending};
  await save();const timer=setInterval(()=>{void save()},2000);
  try{
    const result=await startDeepSeekTurn({cwd:process.cwd(),model:'glm-5.3',environment:env,waitForCompletion:true,messages:[{role:'system',content:archivePrompt},{role:'user',content:JSON.stringify(input)}],responseFormat:{type:'json_object'},runtimeFactory:async()=>({systemPrompt:'只编译有效工作记忆，不执行任务。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({context:'',blocked:false})}),onNotification:e=>{
      if(e.method==='item/updated'){const item=e.params.item;report.firstDeltaAt??=new Date().toISOString();report.lastDeltaAt=new Date().toISOString();report[item.type==='reasoning'?'reasoningChars':'textChars']+=String(item.delta||'').length;}
      else report.events.push({at:new Date().toISOString(),...e});
    }});
    Object.assign(report,{status:result.status,error:result.error,timing:result.timing,output:result.output});
  }finally{clearInterval(timer);await save();await pending}
  console.log(JSON.stringify({status:report.status,chars:report.textChars,reasoningChars:report.reasoningChars,ms:report.timing?.totalMs,error:report.error}));
}
