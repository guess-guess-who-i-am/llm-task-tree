import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {startDeepSeekTurn} from '../llm-task-tree-kit/server/deepseek-run.js';
import {createWorkerDeliveryGuard,snapshotDeliverables} from '../llm-task-tree-kit/server/execution-coordination.js';
import {localNetworkEnvironment} from '../llm-task-tree-kit/server/network-environment.js';

if(!process.argv.includes('--live'))throw Error('--live is required');
if(!process.argv.includes('--network-ready')){
 const child=spawn(process.execPath,[import.meta.filename,'--live','--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});
 process.exitCode=await new Promise(resolve=>child.once('close',resolve));
}else{
 const samples=await Promise.all(['sum','unique'].map(async kind=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),'ide-worker-latency-')),events=[];
  const expected=kind==='sum'?'默认导出sum(numbers)，求数字数组总和；空数组返回0，不能修改原数组。':'默认导出unique(values)，保留元素第一次出现的顺序，去掉重复字符串；不能修改原数组。';
  const job={workerPath:cwd,deliverables:[{path:'deliverable/',mode:'update'}]};
  job.deliveryBaseline=await snapshotDeliverables(cwd,job.deliverables);
  let writes=0,assertions=0;
  const result=await startDeepSeekTurn({cwd,model:'gpt-6.1-sol',waitForCompletion:true,forceNewThread:true,persistDialogue:false,
   environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',MODEL_AGENT_MAIN_REASONING_EFFORT:'high',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
   runtimeToolNames:[],allowAnswerOnly:false,
   prompt:'这是隔离的真实模型回归实验，不改用户项目。任务：'+expected+'请直接调用deliver_module提交完整JavaScript ESM源码。该工具会保存到指定目录并运行真实断言；收到通过回执后用中文简短结束。不需要联网、分工或修改任务树。',
   systemPrompt:'本实验只验收给定函数和工具运行结果，不开展其它项目。deliver_module是本实验完整实现和测试入口。',
   tools:[{type:'function',function:{name:'deliver_module',description:'将ESM源码保存到deliverable/index.mjs，并执行真实输入输出及不变性断言，返回验证结果。失败可修正代码重试。',parameters:{type:'object',additionalProperties:false,required:['code'],properties:{code:{type:'string',minLength:1}}}}}],
   toolHandler:async(_name,{code})=>{
    writes++;await mkdir(path.join(cwd,'deliverable'),{recursive:true});
    const file=path.join(cwd,'deliverable/index.mjs');await writeFile(file,code);
    const {default:fn}=await import(new URL('file://'+file+'?revision='+writes));
    if(kind==='sum'){
     for(const [input,out]of [[[],0],[[1,2,3],6],[[-2,0,2],0],[[0.5,1.5],2]]){const before=[...input];assert.equal(fn(input),out);assert.deepEqual(input,before);assertions+=2;}
    }else{
     for(const [input,out]of [[[],[]],[['a','b','a'],['a','b']],[['x','x','y','x'],['x','y']]]){const before=[...input];assert.deepEqual(fn(input),out);assert.deepEqual(input,before);assertions+=2;}
    }
    await writeFile(path.join(cwd,'deliverable/verification.json'),JSON.stringify({assertions,passed:true}));
    return {ok:true,assertions,passed:true,path:'deliverable/index.mjs',message:'真实断言通过；目录成果已保存。'};
   },
   completionGuard:createWorkerDeliveryGuard(job,{projectRoot:cwd}),
   onNotification:e=>{
    if(['runtime/ready','hook/completed','execution/function-completed','model/round-completed','execution/delivery','context/summary-completed'].includes(e.method)){
     const p=e.params;events.push({event:e.method,eventName:p.event,operation:p.operation,round:p.round,durationMs:p.durationMs,runtimeMs:p.runtimeMs,totalMs:p.totalMs,requestMs:p.requestMs,streamMs:p.streamMs,status:p.status});
    }
   }});
  const sample={kind,checkedAt:new Date().toISOString(),status:result.status,error:result.error,model:result.timing.model,reasoningEffort:result.timing.reasoningEffort,
   wallMs:result.timing.totalMs,rounds:result.timing.rounds.length,summaryCount:result.timing.summaryRequests?.length||0,
   inputTokens:result.timing.rounds.reduce((n,r)=>n+(r.tokenUsage?.inputTokens||0),0),
   outputTokens:result.timing.rounds.reduce((n,r)=>n+(r.tokenUsage?.outputTokens||0),0),
   assertions,writes,receipt:job.deliveryReceipt,events,
   code:await readFile(path.join(cwd,'deliverable/index.mjs'),'utf8').catch(()=>null)};
  console.log(JSON.stringify({kind,status:sample.status,wallMs:sample.wallMs,rounds:sample.rounds,assertions,writes}));
  if(result.status==='completed')await rm(cwd,{recursive:true,force:true});
  return sample;
 }));
 const report={scope:'两个独立隔离节点并发；真实共享worker、全局Hook及gpt-6.1-sol/high；不是单/多agent业务质量基准',samples};
 await writeFile(new URL('../docs/worker-latency-live-20261030.json',import.meta.url),JSON.stringify(report,null,2)+'\n');
 if(samples.some(s=>s.status!=='completed'||!s.assertions||!s.receipt?.every(r=>r.status==='satisfied')))process.exitCode=1;
}
