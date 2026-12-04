import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
import {createAgentWebTools} from '../server/agent-web-tools.js';

const root=await mkdtemp(path.join(os.tmpdir(),'ide-download-schedule-'));
let active=0,peak=0;
const server=http.createServer((req,res)=>{
  peak=Math.max(peak,++active);setTimeout(()=>{res.writeHead(200,{'content-type':'text/plain; charset=utf-8'});res.end('完整下载：'+req.url+'\n'+'中文内容'.repeat(1000));active--;},150);
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const originalFetch=globalThis.fetch,records=[];
try{
  for(const mode of ['legacy-barrier','independent']){
    peak=0;let requests=0;const began=performance.now();
    const calls=Array.from({length:4},(_,i)=>({id:`d${i}`,type:'function',function:{name:'download_file',arguments:JSON.stringify({url:`http://127.0.0.1:${server.address().port}/${i}`,path:`${mode}-${i}.txt`,...(mode==='legacy-barrier'?{overwrite:true}:{})})}}));
    globalThis.fetch=async()=>new Response(JSON.stringify({choices:[{message:requests++===0?{content:null,tool_calls:calls}:{content:'资料已下载。'},finish_reason:requests===1?'tool_calls':'stop'}]}),{headers:{'content-type':'application/json'}});
    const web=createAgentWebTools({cwd:root,env:process.env});
    const result=await startDeepSeekTurn({cwd:root,prompt:'下载四份独立公开资料',waitForCompletion:true,forceNewThread:true,
      environment:{TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'.env'),TASK_TREE_PROJECT_ROOT:root,MODEL_AGENT_MAIN_BASE_URL:'https://fixture.invalid',MODEL_AGENT_MAIN_API_KEY:'fixture-only',MODEL_AGENT_MAIN_MODEL:'fixture-model'},
      runtimeFactory:async()=>({systemPrompt:'',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:'',reports:[]}),close:async()=>{}}),
      tools:[{type:'function',function:{name:'download_file',parameters:{type:'object',properties:{},additionalProperties:true}}}],toolHandler:(_,args)=>web.download_file(args)
    });
    if(result.status!=='completed')throw new Error(JSON.stringify({mode,error:result.error}));
    records.push({mode,elapsedMs:performance.now()-began,status:result.status,peak,modelRequests:requests,timing:result.timing,
      contents:await Promise.all(calls.map((_,i)=>readFile(path.join(root,`${mode}-${i}.txt`),'utf8')))});
  }
}finally{globalThis.fetch=originalFetch;await new Promise(resolve=>server.close(resolve));}
const same=records[0].contents.every((content,i)=>content===records[1].contents[i]);
const report={at:new Date().toISOString(),same,records,note:'Real production startDeepSeekTurn scheduling and real curl/file receipts; model responses and empty Hooks controlled. Legacy behavior simulated with explicit overwrite barriers. This is not a real LLM throughput measurement.'};
await writeFile('docs/web-search-research/tool-pool-experiment/download-scheduler.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({same,records:records.map(({mode,elapsedMs,status,peak,modelRequests})=>({mode,elapsedMs,status,peak,modelRequests}))}));
process.exitCode=same&&records.every(r=>r.status==='completed')?0:1;
