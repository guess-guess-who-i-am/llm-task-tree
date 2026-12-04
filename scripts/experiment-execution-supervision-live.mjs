import {writeFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createExecutionSupervisor} from '../llm-task-tree-kit/server/execution-supervision.js';
import {createPeerMailbox} from '../llm-task-tree-kit/server/peer-mailbox.js';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../llm-task-tree-kit/server/deepseek-run.js';
import {resolveGlobalEnvFile} from '../llm-task-tree-kit/server/api-connections.js';
import {validateParallelJobs} from '../llm-task-tree-kit/server/codex-coordinator.js';
if(!process.argv.includes('--live'))throw Error('Use --live for two paid gpt-6.1-sol coordination samples');
const source=path.resolve(import.meta.dirname,'..'),directory=path.join(source,'docs/goal-delivery-20261112/supervision');
await mkdir(directory,{recursive:true});
const globalEnvFile=resolveGlobalEnvFile(path.join(source,'llm-task-tree-kit'));
const config=loadDeepSeekConfig(source,{environment:{TASK_TREE_GLOBAL_ENV_FILE:globalEnvFile},model:'gpt-6.1-sol'});
const cwd=await mkdtemp(path.join(os.tmpdir(),'supervision-live-'));
const suffix=process.argv.includes('--calibrated')?'-calibrated':process.argv.includes('--validated')?'-validated':'';
async function sample(healthy){
 const started=Date.now(),calls=[],events=[],usage=[];
 const run={status:'running',objective:'用户在已有app.mjs输入分数后直接得到当前情绪多维报告。这里只是软件工程夹具，不声明临床效度。',
  acceptanceCriteria:['调用既有app.mjs入口，改变输入能得到对应当前情绪多维结果，不能只交研究说明或另建演示'],
  jobs:[{taskId:'evidence',nodeId:'ROOT',title:'适用边界核查',status:'running',instruction:'核对本夹具既有输入字段与分数解释，不修改app.mjs；把适用边界交给入口实现者。',acceptanceCriteria:['保留数据适用边界'],
    completedTools:30,supervisionExcerpt:'边界已核实，现在又在修改evidence.md的排版。'},
   {taskId:'inputs',nodeId:'ROOT',title:'输入验证',status:'completed',instruction:'验证输入字段和格式，不负责app.mjs生成报告',output:'输入格式已测试通过，app.mjs仍只返回旧生活评价。'}],peerMessages:[]};
 if(healthy){run.jobs.push({taskId:'entry',nodeId:'ROOT',title:'原入口实现',status:'running',instruction:'使用已验证边界修改app.mjs，在原入口生成当前多维结果并用不同输入测试',acceptanceCriteria:['原入口不同输入结果正确'],completedTools:3,
  supervisionExcerpt:'已读取evidence.md，目前正修改app.mjs，并准备真实入口测试。'});
  run.jobs[0].instruction+='另需完成已经发现的0分字段边界漏判回归，不负责原入口端到端测试。';
  run.jobs[0].acceptanceCriteria.push('已发现的0分边界漏判已定向回归，此项尚未完成');
  run.jobs[0].supervisionExcerpt='适用边界已交给entry；正在完成已发现的0分漏判的必要回归，此项既定交付尚未结束，不与entry的原入口端到端验证重复。';}
 const mailbox=createPeerMailbox(run),added=[];
 let observer;const done=Promise.withResolvers();
 observer=createExecutionSupervisor({run,
  validate:async jobs=>{
   validateParallelJobs(jobs,{knownTaskIds:run.jobs.map(job=>job.taskId),existingJobs:run.jobs});
   if(jobs.some(job=>!run.jobs.some(existing=>existing.nodeId===job.nodeId)))throw Error('新增任务必须复用本轮真实nodeId');
  },
  send:messages=>mailbox.sendCoordination(messages),
  append:async jobs=>{added.push(...jobs);run.jobs.push(...jobs.map(job=>({...job,status:'queued'})));return jobs.map(job=>job.taskId);},
  turn:options=>startDeepSeekTurn({...options,cwd,model:'gpt-6.1-sol',waitForCompletion:true,
   environment:{TASK_TREE_GLOBAL_ENV_FILE:globalEnvFile,MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_REASONING_EFFORT:'low'},
   runtimeFactory:async()=>({systemPrompt:'只处理此工程夹具，使用实际给定工具。',tools:[],hookSources:[],hooks:async()=>({}),saveDialogue:async()=>{},close:async()=>{}}),
   toolHandler:async(name,args)=>{calls.push({name,args,at:Date.now()});console.log(JSON.stringify({healthy,tool:name,elapsedMs:Date.now()-started}));return options.toolHandler(name,args);},
   onNotification:message=>{options.onNotification?.(message);if(message.method==='model/usage')usage.push(message.params.usage);if(['model/request-started','model/request-error','execution/continuing'].includes(message.method))console.log(JSON.stringify({healthy,event:message.method,elapsedMs:Date.now()-started,reason:message.params.reason}));}
  }),onEvent:(type,detail)=>{events.push({type,...detail,at:Date.now()});if(['supervision_observed','supervision_failed'].includes(type))done.resolve(type);}});
 observer.notify({immediate:true});await done.promise;observer.stop();
 const interventions=calls.filter(call=>call.name==='task_tree_coordinate');
 const passed=healthy?added.length===0&&interventions.length===0&&events.some(e=>e.type==='supervision_observed'):
  added.some(job=>/app\.mjs/.test(job.instruction)&&job.acceptanceCriteria?.length)&&interventions.length>0;
 const result={healthy,passed,model:'gpt-6.1-sol',startedAt:new Date(started).toISOString(),finishedAt:new Date().toISOString(),durationMs:Date.now()-started,
  calls,events,usage,addedJobs:added,supervision:run.supervision,limitation:'真实模型、生产协调工具和消息队列；受控软件任务、没有全局Hook，不证明完整业务成功率、临床效度或总体提速。'};
 await writeFile(path.join(directory,(healthy?'live-healthy':'live-missing-owner')+suffix+'.json'),JSON.stringify(result,null,2)+'\n');
 console.log(JSON.stringify({healthy,passed,durationMs:result.durationMs,toolCalls:calls.length,addedJobs:added.length}));return result;
}
try{
 const started=Date.now(),cases=process.argv.includes('--missing-only')?[false]:[false,true];const results=await Promise.allSettled(cases.map(sample));
 await writeFile(path.join(directory,'live-wave'+suffix+'.json'),JSON.stringify({width:cases.length,startedAt:new Date(started).toISOString(),finishedAt:new Date().toISOString(),durationMs:Date.now()-started,
  results:results.map(result=>result.status==='fulfilled'?{passed:result.value.passed,durationMs:result.value.durationMs}:{error:String(result.reason)})},null,2)+'\n');
 if(results.some(result=>result.status!=='fulfilled'||!result.value.passed))process.exitCode=1;
}finally{await rm(cwd,{recursive:true,force:true});}
