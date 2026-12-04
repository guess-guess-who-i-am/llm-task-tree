import {spawn} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
const option=(key,fallback)=>process.argv.includes(key)?process.argv[process.argv.indexOf(key)+1]:fallback;
const selectedModels=option('--models','').split(',').filter(Boolean);

if(!process.argv.includes('--network-ready')) {
  const child=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exitCode=await new Promise(resolve=>child.once('exit',resolve));
} else {
  const text=await readFile('/Library/hyf/并行ide/.env','utf8');
  const key=text.match(/^MODEL_AGENT_MAIN_API_KEY=(.*)$/m)?.[1]?.trim().replace(/^["']|["']$/g,'');
  if(!key)throw new Error('全局API key未配置');
  const hosts=['https://api.yujianwudi.top','https://yujianwudi.top','https://yujianwudi.net'];
  const output=option('--output',new URL('../docs/node-granularity-model-probe.json',import.meta.url));
  const evidence=process.argv.includes('--stream-only')?JSON.parse(await readFile(output,'utf8')):
    {checkedAt:new Date().toISOString(),purpose:'同一网关模型可用性与真实工具往返，不代表IDE粒度收益',lists:[],samples:[]};
  let saves=Promise.resolve();
  const persist=()=>{const snapshot=JSON.stringify(evidence,null,2)+'\n';saves=saves.then(()=>writeFile(output,snapshot));return saves;};
  if(!process.argv.includes('--stream-only'))await Promise.all(hosts.map(async host=>{
    const start=Date.now();
    try{
      const response=await fetch(host+'/v1/models',{headers:{authorization:`Bearer ${key}`},redirect:'manual',signal:AbortSignal.timeout(20000)});
      const data=await response.json();evidence.lists.push({host,status:response.status,ms:Date.now()-start,models:data.data?.map(m=>m.id)||[]});
    }catch(e){evidence.lists.push({host,error:e.name,code:e.cause?.code,ms:Date.now()-start});}
  }));await persist();
  const models=(selectedModels.length?selectedModels:[...new Set(evidence.lists.flatMap(l=>l.models||[]))]).sort((a,b)=>Number(b.startsWith('glm-5.3'))-Number(a.startsWith('glm-5.3')));
  async function request(host,model,messages,tools){
    const start=Date.now();
    try{
      const response=await fetch(host+'/v1/chat/completions',{method:'POST',redirect:'manual',signal:AbortSignal.timeout(75000),headers:{authorization:`Bearer ${key}`,'content-type':'application/json'},body:JSON.stringify({model,messages,stream:false,max_tokens:1024,...(tools?{tools}:{})})});
      const data=await response.json();
      return {status:response.status,ms:Date.now()-start,message:data.choices?.[0]?.message,finishReason:data.choices?.[0]?.finish_reason,error:data.error?.message,usage:data.usage};
    }catch(e){return {error:e.name,code:e.cause?.code,ms:Date.now()-start};}
  }
  async function probe(model){
    const host=hosts[0],sample={model,host};
    sample.text=await request(host,model,[{role:'user',content:'只输出OK，不要解释。'}]);
    const messages=[{role:'user',content:'必须调用add工具计算17+25，不要心算，不要解释。工具返回后只输出结果。'}];
    sample.tool=await request(host,model,messages,[{type:'function',function:{name:'add',description:'Add two integers',parameters:{type:'object',properties:{a:{type:'integer'},b:{type:'integer'}},required:['a','b']}}}]);
    const call=sample.tool.message?.tool_calls?.[0];
    if(call?.function?.name==='add')try{
      const args=JSON.parse(call.function.arguments);
      sample.argumentsValid=args.a===17&&args.b===25;
      sample.followup=await request(host,model,[...messages,sample.tool.message,{role:'tool',tool_call_id:call.id,content:String(args.a+args.b)}]);
      sample.toolRoundtripOk=sample.argumentsValid&&sample.followup.status===200&&/^42[。.!]?\s*$/.test(sample.followup.message?.content?.trim()||'');
    }catch(e){sample.toolError=e.name;}
    sample.textOk=sample.text.status===200&&sample.text.message?.content?.trim()==='OK';
    evidence.samples.push(sample);await persist();
    console.log(JSON.stringify({model,textStatus:sample.text.status,textMs:sample.text.ms,textOk:sample.textOk,toolStatus:sample.tool.status,toolMs:sample.tool.ms,followupMs:sample.followup?.ms,toolRoundtripOk:sample.toolRoundtripOk||false}));
  }
  const queue=process.argv.includes('--stream-only')?[]:[...models];
  await Promise.all(Array.from({length:5},async()=>{while(queue.length)await probe(queue.shift());}));
  // Match production streaming too, across every authorized host. A catalogue
  // entry or successful nonstream response is not a harness/tool compatibility test.
  evidence.streaming=[];
  await Promise.all(hosts.flatMap(host=>(selectedModels.length?selectedModels:['glm-5.3','glm-5.3-flash']).map(async model=>{
    const calls=[];
    const result=await startDeepSeekTurn({cwd:process.cwd(),model,waitForCompletion:true,completionTimeoutMs:90000,
      environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',MODEL_AGENT_MAIN_BASE_URL:host+'/v1',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:''},
      prompt:'调用add工具计算17+25，工具返回后只输出结果。',
      runtimeFactory:async()=>({systemPrompt:'必须调用工具后答复。',skillCount:0,hookSources:[],tools:[{type:'function',function:{name:'add',description:'Add two integers',parameters:{type:'object',properties:{a:{type:'integer'},b:{type:'integer'}},required:['a','b']}}}],
        call:async(name,args)=>{calls.push({name,args});return {result:args.a+args.b};},hooks:async()=>({blocked:false,context:''}),close:async()=>{}})
    });
    const sample={host,model,status:result.status,timing:result.timing,toolRoundtripOk:result.status==='completed'&&calls.some(c=>c.name==='add'&&c.args.a===17&&c.args.b===25)&&/42/.test(result.output||''),calls,
      errorCategory:result.error?.message?.match(/DeepSeek HTTP \d+/)?.[0]||result.error?.message?.includes('超时')&&'local deadline'||null};
    evidence.streaming.push(sample);await persist();console.log(JSON.stringify({host,model,status:sample.status,ms:result.timing?.totalMs,toolRoundtripOk:sample.toolRoundtripOk,error:sample.errorCategory}));
  })));
  console.log(JSON.stringify({output:typeof output==='string'?output:output.pathname,usable:[...new Set([...evidence.samples.filter(s=>s.textOk&&s.toolRoundtripOk),...evidence.streaming.filter(s=>s.toolRoundtripOk)].map(s=>s.model))]}));
}
