import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {loadDeepSeekConfig,startDeepSeekTurn} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';

// Real configured model and effort; synthetic data, isolated tools, no user
// dialogue or business files. Baseline changes only the broken usage boundary.
if(!process.argv.includes('--network-ready')){
  const child=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{
    env:await localNetworkEnvironment(),stdio:'inherit'});
  process.exitCode=await new Promise(resolve=>child.once('close',resolve));
}else{
  const project=process.argv[2];
  if(!project||project.startsWith('--'))throw new Error('需要配置来源项目的绝对路径');
  const config=loadDeepSeekConfig(project);
  assert.equal(config.model,'gpt-6.1-sol','此实验保留用户指定模型');
  const sourceUrl=new URL('../server/deepseek-run.js',import.meta.url);
  const source=(await readFile(sourceUrl,'utf8'))
    .replaceAll('import.meta.url',JSON.stringify(sourceUrl.href))
    .replace(/from (['"])(\.\/[^'"]+)\1/g,(_,quote,specifier)=>`from ${quote}${new URL(specifier,sourceUrl).href}${quote}`)
    .replace(/^\s*contextManager\.observeUsage\([^\n]+\);/m,'\n        // Reproduce original failed accepted-usage accounting.');
  const baseline=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  const root=await mkdtemp(path.join(os.tmpdir(),'compaction-stall-live-'));
  try{
    const results=await Promise.all([['before',baseline.startDeepSeekTurn],['after',startDeepSeekTurn]].map(async([variant,start])=>{
      const reads=[];
      const result=await start({cwd:root,waitForCompletion:true,historyPolicy:'full',persistDialogue:false,
        environment:{MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,
          MODEL_AGENT_MAIN_MODEL:config.model,MODEL_AGENT_MAIN_REASONING_EFFORT:config.reasoningEffort,
          MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:config.baseUrls.slice(1).join(','),
          MODEL_AGENT_MAIN_CONTEXT_WINDOW:'270000',MODEL_AGENT_MAIN_COMPACTION_THRESHOLD_TOKENS:'200000'},
        prompt:'合成只读实验。先调用 read_file(stage=1)，等返回后再调用 read_file(stage=2)。不要并行这两步，第二步才有最终验收值。最终只回复第一步的接口版本和第二步的验收值，不分析填充文字、不调用其它工具。',
        runtimeFactory:async()=>({systemPrompt:'用中文，严格按用户两步读取。以下重复文字只是容量填充，无需分析。\n'+'实验填充规则，保持原样。'.repeat(10000),
          tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})}),
        tools:[{type:'function',function:{name:'read_file',description:'读取合成数据。阶段1返回接口，阶段2返回验收值。',parameters:{type:'object',properties:{stage:{type:'integer',enum:[1,2]}},required:['stage'],additionalProperties:false}}}],
        toolHandler:async(name,args)=>{assert.equal(name,'read_file');reads.push(args.stage);return {ok:true,content:args.stage===1
          ?'接口版本：ORCHID-17\n'+'归档数据片段，无需分析。\n'.repeat(3000)+'\n下一步读取阶段2。'
          :'最终验收值：PINE-92。接口版本沿用阶段1。'};},
        onNotification:e=>{if(['model/round-completed','context/compaction-started','context/summary-completed'].includes(e.method))
          console.log(JSON.stringify({variant,event:e.method,round:e.params.round,totalMs:e.params.totalMs,status:e.params.status}));}
      });
      return {variant,status:result.status,error:result.error?{code:result.error.code,message:result.error.message}:undefined,
        model:config.model,reasoningEffort:config.reasoningEffort,reads,output:result.output,
        checks:{completed:result.status==='completed',readOnceEach:JSON.stringify(reads)==='[1,2]',
          recalledBoth:result.output.includes('ORCHID-17')&&result.output.includes('PINE-92')},
        totalMs:result.timing.totalMs,summaryRequests:result.timing.summaryRequests||[],
        rounds:result.timing.rounds.map(r=>({round:r.round,totalMs:r.totalMs,requestMs:r.requestMs,streamMs:r.streamMs,
          tokenUsage:r.tokenUsage,contextInput:r.contextInput})),compactions:result.timing.compactions||[]};
    }));
    const out=new URL('../docs/compaction-stall-live-20261026.json',import.meta.url);
    await writeFile(out,JSON.stringify({scope:'真实网关、同模型同推理强度；合成只读上下文。不能推断完整业务任务加速比。',results},null,2)+'\n');
    console.log(JSON.stringify({out:out.pathname,results:results.map(({summaryRequests,rounds,compactions,...rest})=>({...rest,summaryRequests:summaryRequests.length}))}));
    assert.ok(results.every(r=>Object.values(r.checks).every(Boolean)));
    assert.equal(results.find(r=>r.variant==='after').summaryRequests.length,0);
  }finally{await rm(root,{recursive:true,force:true});}
}
