// Same task/model/gateway and real Hooks. Only Skill metadata inclusion varies.
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createSharedAgentRuntime} from '../llm-task-tree-kit/server/shared-agent-worker.js';
import {startDeepSeekTurn} from '../llm-task-tree-kit/server/deepseek-run.js';
import {localNetworkEnvironment} from '../llm-task-tree-kit/server/network-environment.js';
if(!process.argv.includes('--live'))throw Error('--live required');
const env={...await localNetworkEnvironment(),TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_REASONING_EFFORT:'high'};
const cases=[{kind:'sum',spec:'默认导出sum(numbers)，求数字数组总和；空数组返回0，不能修改原数组。',examples:[[[],0],[[1,2,3],6],[[-2,0,2],0],[[0.5,1.5],2]]},
 {kind:'unique',spec:'默认导出unique(values)，按第一次出现顺序去掉重复字符串；不能修改原数组。',examples:[[[],[]],[['a','b','a'],['a','b']],[['x','x','y','x'],['x','y']]]}];
const results=await Promise.all(cases.flatMap(item=>['before','after'].map(async arm=>{
 const cwd=await mkdtemp(path.join(os.tmpdir(),'ide-catalog-live-'));let assertions=0,writes=0;const startedAt=new Date().toISOString();
 const result=await startDeepSeekTurn({cwd,model:'gpt-6.1-sol',environment:env,forceNewThread:true,persistDialogue:false,waitForCompletion:true,runtimeToolNames:[],allowAnswerOnly:false,
 runtimeFactory:async options=>{
  const runtime=await createSharedAgentRuntime(options);
  if(arm==='after')return runtime;
  const local=(await runtime.call('skills_list',{})).skills.filter(s=>s.source==='local');
  const parts=runtime.systemPrompt.split('\n\n');
  const work=parts.findIndex(part=>part.startsWith('Working directory:'));
  if(work>=0)parts.splice(2,0,parts.splice(work,1)[0]);
  const prompt=parts.join('\n\n').replace(/^Local Skill catalog:.*$/m,`Local skills (metadata only):\n${JSON.stringify(local)}`);
  return {...runtime,systemPrompt:prompt,hooks:async(...args)=>{const result=await runtime.hooks(...args);return {...result,systemPrompt:prompt}}};
 },
 prompt:'隔离实验，不改用户项目。任务：'+item.spec+'请直接调用deliver_module提交完整JavaScript ESM源码。该工具保存源码并运行真实断言；收到通过回执后用中文简短结束。不联网、不分工、不改树。',
 systemPrompt:'本实验只验收给定函数和工具运行结果，不开展其它项目。deliver_module是完整实现和测试入口。',
 tools:[{type:'function',function:{name:'deliver_module',description:'保存完整ESM源码并运行真实断言，返回验证结果。',parameters:{type:'object',additionalProperties:false,required:['code'],properties:{code:{type:'string'}}}}}],
 toolHandler:async(name,{code})=>{assert.equal(name,'deliver_module');writes++;const file=path.join(cwd,'index.mjs');await writeFile(file,code);const {default:fn}=await import(new URL('file://'+file+'?n='+writes));
  for(const [input,expected]of item.examples){const before=[...input];assert.deepEqual(fn(input),expected);assert.deepEqual(input,before);assertions+=2;}return {ok:true,assertions,passed:true};}
 });
 const timing=result.timing;
 const sample={arm,kind:item.kind,startedAt,endedAt:new Date().toISOString(),status:result.status,error:result.error?.message,model:timing.model,effort:timing.reasoningEffort,
  wallMs:timing.totalMs,rounds:timing.rounds.length,assertions,writes,inputPrepared:timing.inputPrepared,
  modelRounds:timing.rounds.map(({round,requestMs,streamMs,totalMs,requestBytes,tokenUsage})=>({round,requestMs,streamMs,totalMs,requestBytes,tokenUsage})),hooks:timing.hooks};
 console.log(JSON.stringify({arm,kind:item.kind,status:result.status,wallMs:timing.totalMs,assertions}));
 if(result.status==='completed')await rm(cwd,{recursive:true,force:true});return sample;
})));
await writeFile(new URL('../docs/ide-catalog-live-measured.json',import.meta.url),JSON.stringify({width:4,scope:'small same-model paired probe, one run per arm/case; not a Codex comparison or general quality claim',results},null,2)+'\n');
if(results.some(r=>r.status!=='completed'||!r.assertions))process.exitCode=1;
