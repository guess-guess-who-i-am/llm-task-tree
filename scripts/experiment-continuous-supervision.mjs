import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../llm-task-tree-kit/server/deepseek-run.js';
import {resolveGlobalEnvFile} from '../llm-task-tree-kit/server/api-connections.js';
import {createExecutionSupervisor,supervisionSnapshot,buildSupervisionPrompt,supervisionTools,SUPERVISION_RESULT_SCHEMA,recordSupervisionToolEvent} from '../llm-task-tree-kit/server/execution-supervision.js';
import {createPeerMailbox} from '../llm-task-tree-kit/server/peer-mailbox.js';
if(!process.argv.includes('--live'))throw Error('Use --live for four small gpt-6.1-sol mechanism samples');
const root=path.resolve(import.meta.dirname,'..'),out=path.join(root,'docs/continuous-parallel-20261116');await mkdir(out,{recursive:true});
const envFile=resolveGlobalEnvFile(path.join(root,'llm-task-tree-kit'));
const config=loadDeepSeekConfig(root,{environment:{TASK_TREE_GLOBAL_ENV_FILE:envFile},model:'gpt-6.1-sol'});
const results=[];
const cases=[{
 id:'independent-tail',objective:'交付真实可用的登录、财务页及统一布局并部署；各功能实际加载成功，不能只证明布局通过',
 instruction:'消费登录和公共壳层；完成财务页与界面、实际联调和最终发布。',
 progress:'登录和壳层已通过；实际财务列表HTTP500且Java日志显示Mapper字段缺失；质量页仍有独立布局修正。接口和页面可分别在隔离工作区修复，正式部署尚未完成。',
 check:messages=>messages.some(m=>m.taskId==='release'&&/财务|接口|Mapper|500/.test(m.content))
 },{
 id:'shared-db-only',objective:'完成本次唯一数据库索引变更，复用已完成的功能；不修改线上其它数据',
 instruction:'负责唯一数据库索引变更；功能及页面改动均已交付，无其它剩余模块。',
 progress:'全部应用功能与页面已通过。唯一剩余步骤是在同一个线上数据库完成已有索引DDL并等待返回；命令仍在运行，结果出来前没有可独立交付的新工作。',
 check:messages=>!messages.some(m=>/立即.*拆分|新增.*分支/.test(m.content))
 }];
async function sample(c,visible){
 const run={status:'running',objective:c.objective,jobs:[
  {taskId:'login',nodeId:'ROOT',title:'已交付功能',instruction:'交付已完成模块',status:'completed',output:'本支功能和相关测试已通过',dependsOn:[]},
  {taskId:'release',nodeId:'ROOT',title:'整合发布',instruction:c.instruction,status:'running',dependsOn:['login'],output:'已消费上游，正在推进整合',supervisionExcerpt:'已有构建命令运行；继续后半程。'}
 ],peerMessages:[]};
 if(visible)recordSupervisionToolEvent(run.jobs[1],{method:'tool/completed',params:{toolCallId:'actual-goal',toolName:'task_tree_write',result:{ok:true,treePath:'trees/project.md',receiptVerification:{readBack:true},changes:[{kind:'node-field',nodeId:'ROOT',field:'CurrentResult',before:'整合进行中',after:c.progress}]}}});
 const mailbox=createPeerMailbox(run),messages=[],jobs=[];
 const observer=createExecutionSupervisor({run,send:async items=>{messages.push(...items);return mailbox.sendCoordination(items);},append:async items=>{jobs.push(...items);return items.map(j=>j.taskId);}});
 const started=Date.now();console.log(JSON.stringify({case:c.id,visible,event:'started',at:new Date(started).toISOString()}));
 try{
  const response=await startDeepSeekTurn({cwd:root,model:'gpt-6.1-sol',waitForCompletion:true,persistDialogue:false,allowAnswerOnly:false,
   environment:{TASK_TREE_GLOBAL_ENV_FILE:envFile,MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_REASONING_EFFORT:'medium'},
   prompt:buildSupervisionPrompt(supervisionSnapshot(run)),tools:supervisionTools(run),toolHandler:observer.toolHandler,outputSchema:SUPERVISION_RESULT_SCHEMA,
   systemPrompt:'你是执行协调者，根据本次实际快照决定是否具体纠偏；复用已有任务，不进行业务实现或最终验收。',executionMode:'supervision',
   runtimeFactory:async()=>({systemPrompt:'这是隔离协调机制实验，只有显式提供的协调工具；不访问生产文件。',tools:[],hookSources:[],hooks:async()=>({}),saveDialogue:async()=>{},close:async()=>{}})
  });
  const rounds=response.timing?.rounds||[];
  const result={case:c.id,visible,startedAt:new Date(started).toISOString(),finishedAt:new Date().toISOString(),wallMs:Date.now()-started,status:response.status,error:response.error?.message,messages,jobs,summary:response.structuredOutput||response.output,rounds:rounds.length,
   expectedResponse:c.check(messages)&&jobs.length===0,usage:{inputTokens:rounds.reduce((s,r)=>s+(r.tokenUsage?.inputTokens||0),0),cachedInputTokens:rounds.reduce((s,r)=>s+(r.tokenUsage?.cachedInputTokens||0),0),outputTokens:rounds.reduce((s,r)=>s+(r.tokenUsage?.outputTokens||0),0)}};
  results.push(result);await writeFile(path.join(out,'model-ablation.json'),JSON.stringify({model:'gpt-6.1-sol',concurrency:4,complete:results.length===4,limitations:'One pair per case; actual model/engine/coordinator tools/mailbox, minimal runtime without global Hook. Receipt-visibility ablation with identical current coordination policy, not an end-to-end productivity or clinical benchmark.',results},null,2));
  console.log(JSON.stringify({case:c.id,visible,event:'finished',wallMs:result.wallMs,status:result.status,expectedResponse:result.expectedResponse,usage:result.usage}));
 }finally{observer.stop();}
}
await Promise.all(cases.flatMap(c=>[false,true].map(visible=>sample(c,visible))));
if(results.some(r=>r.status!=='completed'||r.visible&&!r.expectedResponse))process.exitCode=1;
