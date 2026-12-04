import {spawn} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';

// Only the three user-authorized origins receive credentials, never redirects.
const hosts=['https://api.yujianwudi.top','https://yujianwudi.top','https://yujianwudi.net'];
if(!process.argv.includes('--network-ready')){
  const child=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exitCode=await new Promise(r=>child.once('close',r));
}else{
  let prior=[];try{prior=JSON.parse(await readFile(new URL('../docs/gateway-hosts-live.json',import.meta.url),'utf8')).samples||[];}catch{}
  const onlyGeneration=process.argv.includes('--generation-only');
  const results=await Promise.all(hosts.map(async host=>{
    const started=Date.now();
    let website;
    if(onlyGeneration)website=prior.at(-1)?.results.find(r=>r.host===host)?.website;
    else try{
      const response=await fetch(host,{redirect:'manual',signal:AbortSignal.timeout(8000)});
      website={status:response.status,location:response.headers.get('location'),contentType:response.headers.get('content-type')};
      await response.body?.cancel();
    }catch(e){website={errorCode:e.cause?.code||e.name};}
    const envText=await readFile('/Library/hyf/并行ide/.env','utf8');
    const apiKey=envText.match(/^MODEL_AGENT_MAIN_API_KEY=(.*)$/m)?.[1]?.trim().replace(/^["']|["']$/g,'');
    const routes=onlyGeneration?prior.at(-1)?.results.find(r=>r.host===host)?.routes:await Promise.all(['/v1/models','/chat/completions'].map(async route=>{
      const started=Date.now();
      try{
        const response=await fetch(host+route,{method:route.endsWith('/models')?'GET':'POST',redirect:'manual',signal:AbortSignal.timeout(8000),headers:{authorization:`Bearer ${apiKey}`,'content-type':'application/json'},...(route.endsWith('/models')?{}:{body:JSON.stringify({model:'deepseek-v4.1-flash',messages:[{role:'user',content:'你好'}],max_tokens:4,stream:false})})});
        const raw=await response.text();let data;try{data=JSON.parse(raw)}catch{}
        return {route,status:response.status,location:response.headers.get('location'),contentType:response.headers.get('content-type'),hasModel:data?.data?.some(x=>x.id==='deepseek-v4.1-flash')||false,durationMs:Date.now()-started};
      }catch(e){return {route,errorCode:e.cause?.code||e.name,durationMs:Date.now()-started};}
    }));
    const result=await startDeepSeekTurn({
      cwd:process.cwd(),waitForCompletion:true,completionTimeoutMs:25000,
      environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',MODEL_AGENT_MAIN_BASE_URL:host+'/v1',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:''},
      runtimeFactory:async()=>({systemPrompt:'用中文回答。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''}),close:async()=>{}}),
      prompt:'只回答“你好”。'
    });
    const sample={host,website,routes,status:result.status,totalMs:Date.now()-started,timing:result.timing,providerStatus:result.error?.message?.match(/DeepSeek HTTP (\d+)/)?.[1]||null,errorCategory:result.error?.message?.includes('超时')?'local deadline':null,answer:result.status==='completed'?result.output:null};
    console.log(JSON.stringify(sample));return sample;
  }));
  const evidence=new URL('../docs/gateway-hosts-live.json',import.meta.url);
  let previous=[];try{const old=JSON.parse(await readFile(evidence,'utf8'));previous=old.samples||[];}catch{}
  await writeFile(evidence,JSON.stringify({samples:[...previous,{checkedAt:new Date().toISOString(),reusedRouteMetadata:onlyGeneration,results}]},null,2)+'\n');
}
