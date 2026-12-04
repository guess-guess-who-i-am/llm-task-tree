import {spawn} from 'node:child_process';
import {writeFile} from 'node:fs/promises';
import {loadDeepSeekConfig} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
const allowed=new Set(['https://api.yujianwudi.top','https://yujianwudi.top','https://yujianwudi.net']);
if(!process.argv.includes('--run'))throw Error('Explicit --run required for small authenticated health probes');
if(!process.argv.includes('--network-ready')){
 const child=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
 process.exitCode=await new Promise(resolve=>child.once('close',resolve));
}else{
 const cfg=loadDeepSeekConfig(process.cwd());
 const results=await Promise.all(cfg.baseUrls.map(async base=>{
  const url=new URL(base);if(!allowed.has(url.origin))throw Error('Only user-authorized gateway origins may receive credentials');
  const started=Date.now();
  try{
   const response=await fetch(base.replace(/\/$/,'')+'/chat/completions',{method:'POST',redirect:'manual',signal:AbortSignal.timeout(15000),
    headers:{authorization:`Bearer ${cfg.apiKey}`,'content-type':'application/json'},
    body:JSON.stringify({model:'glm-5.3',messages:[{role:'user',content:'只回答OK'}],stream:false,max_tokens:512})});
   const status=response.status;
   let validCompletion=false,completion;
   if(response.ok){const data=await response.json();const choice=data.choices?.[0];validCompletion=!!choice?.message?.content;
    completion={finishReason:choice?.finish_reason,contentChars:choice?.message?.content?.length||0,reasoningChars:choice?.message?.reasoning_content?.length||0,usage:data.usage};}
   else await response.body?.cancel();
   return {origin:url.origin,status,validCompletion,completion,durationMs:Date.now()-started};
  }catch(error){return{origin:url.origin,errorCode:error.cause?.code||error.code||error.name,durationMs:Date.now()-started};}
 }));
 const out=process.argv.find(a=>a.startsWith('--out='))?.slice(6);
 if(!out)throw Error('Provide distinct --out to preserve previous evidence');
 const report={checkedAt:new Date().toISOString(),model:'glm-5.3',scope:'Tiny independent transport probes, no Hook/tools/history, 15s diagnostic response deadline; NOT an agent task deadline or quality benchmark',results};
 await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});console.log(JSON.stringify(report));
}
