import {loadDeepSeekConfig} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {writeFile} from 'node:fs/promises';

Object.assign(process.env, await localNetworkEnvironment());
const config = loadDeepSeekConfig(process.cwd(), {environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env'}});
const samples = await Promise.all(Array.from({length:3}, async (_, index) => {
  const began = performance.now();
  const sample = {index, model:config.model, baseUrl:config.baseUrl};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.headersTimeoutMs);
  try {
    const response = await fetch(`${config.baseUrl}/chat/completions`, {method:'POST', headers:{authorization:`Bearer ${config.apiKey}`,'content-type':'application/json'},
      body:JSON.stringify({model:config.model,messages:[{role:'user',content:'只回复两个汉字：收到'}],temperature:0.2,stream:true,stream_options:{include_usage:true}}), signal:controller.signal});
    sample.headersMs = performance.now()-began;
    clearTimeout(timer);
    sample.httpStatus=response.status;
    let pending='', text='', reasonChars=0;
    for await (const chunk of response.body) {
      sample.firstByteMs ??= performance.now()-began;
      pending += new TextDecoder().decode(chunk);
      for (;;) {
        const i=pending.indexOf('\n'); if(i<0) break;
        const line=pending.slice(0,i).trim();pending=pending.slice(i+1);
        if(!line.startsWith('data:')||line==='data: [DONE]')continue;
        let data;try{data=JSON.parse(line.slice(5));}catch{continue;}
        const delta=data.choices?.[0]?.delta || {};
        if(delta.content) {sample.firstTextMs ??= performance.now()-began; text+=delta.content;}
        reasonChars+=String(delta.reasoning_content||'').length;
        if(data.usage)sample.usage=data.usage;
      }
    }
    sample.text=text;sample.reasoningChars=reasonChars;
  } catch(error) {sample.error=String(error.message);sample.code=error.code||error.cause?.code||'';}
  finally {clearTimeout(timer);sample.totalMs=performance.now()-began;}
  console.log(JSON.stringify(sample));return sample;
}));
await writeFile(process.argv[2] || 'docs/current-channel-probe-20261013.json',JSON.stringify({at:new Date().toISOString(),kind:'minimal transport probe; not full IDE execution',samples},null,2)+'\n');
