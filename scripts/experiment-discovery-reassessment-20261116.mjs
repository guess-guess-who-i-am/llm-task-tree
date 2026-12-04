// Isolated mechanism experiment. This does not alter the production policy,
// dispatch an LLM request, or claim that this advice improves elapsed time.
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createExecutionReassessment} from '../llm-task-tree-kit/server/execution-reassessment.js';
import {WORKER_SPLIT_TOOL} from '../llm-task-tree-kit/server/adaptive-node-execution.js';
import {isBusinessTool} from '../llm-task-tree-kit/server/agent-evidence.js';

const outputDir=fileURLToPath(new URL('../docs/discovery-reassessment-20261116/',import.meta.url));
const scenarios=[];
let sequence=0;
function receipt(name='read_files',args={files:[{path:'src/contracts.js'},{path:'src/app.js'}]},result={ok:true},ok=true){
 const call={id:`actual-${++sequence}`,function:{name,arguments:JSON.stringify(args)}};
 return {calls:[call],receipts:[{ok,message:{tool_call_id:call.id,name,content:JSON.stringify(result)}}]};
}
function success(call,receipts){
 const found=receipts.find(item=>item.ok===true&&item.message?.tool_call_id===call.id&&item.message?.name===call.function.name);
 if(!found||!isBusinessTool(call.function.name,call.function.arguments))return false;
 let args,result;try{args=JSON.parse(call.function.arguments);result=JSON.parse(found.message.content);}catch{return false;}
 if(call.function.name==='command_session'&&!['poll','wait'].includes(args.action))return false;
 const finished=value=>value?.running!==true&&!['queued','pending','running'].includes(value?.status)
  &&value?.cancelled!==true&&value?.ok!==false&&!value?.error&&!value?.isError&&!value?.timedOut
  &&!(Number.isInteger(value?.exitCode)&&value.exitCode!==0)
  &&(!Array.isArray(value?.results)||value.results.some(child=>finished(child.result||child)));
 return finished(result);
}
function candidate(tools=[WORKER_SPLIT_TOOL]){
 const baseline=createExecutionReassessment(tools,{now:()=>0,allocationGuidancePresent:true});
 const enabled=tools.some(tool=>['task_tree_plan_execute','task_tree_split_work'].includes(tool.function.name));
 let offered=false,pending=false;
 return {
  ...baseline,
  toolsCompleted(calls,receipts){
   baseline.toolsCompleted(calls,receipts);
   if(enabled&&!offered&&calls.some(call=>success(call,receipts)))pending=true;
  },
  request(){
   const original=baseline.request();
   if(original){if(pending){pending=false;offered=true;}return original;}
   if(!pending||offered)return null;
   pending=false;offered=true;
   return {phase:'opportunity',exclusive:false,toolChoice:'auto',message:'【并行机会提示，无需专门回复】首批业务调查已返回。这不证明可拆；沿用新证据，在本次既有请求中判断剩余完整交付是否值得并行。可批量完成的微任务或真实串行依赖继续自己做，不新增规划请求。'};
  }
 };
}
function complete(policy,event){policy.toolsCompleted(event.calls,event.receipts);}
function record(name,run){const detail=run();scenarios.push({name,passed:true,...detail});}
const baseline=()=>createExecutionReassessment([WORKER_SPLIT_TOOL],{now:()=>0,allocationGuidancePresent:true});

record('production-first-success-without-checkpoint',()=>{
 const policy=baseline();assert.ok(policy.request());complete(policy,receipt());
 assert.equal(policy.request(),null);
 return {productionAdviceAfterDiscovery:0,interpretation:'真实成功回执不自动重开，不能把缺失提示解释成工具未开放'};
});
record('production-explicit-checkpoint',()=>{
 const policy=baseline();policy.request();policy.inspectFirst({reason:'识别业务接口',nextCheckpoint:'首批业务接口已读'});
 complete(policy,receipt());assert.ok(policy.request());assert.equal(policy.request(),null);
 return {productionAdviceAfterDiscovery:1};
});
record('production-persisted-goal-without-checkpoint',()=>{
 const policy=baseline();policy.request();complete(policy,receipt('task_tree_write',{},
  {ok:true,file:'trees/project.md',receiptVerification:{readBack:true},changes:[{kind:'node-field',nodeId:'ROOT',field:'CurrentResult',before:'接口未定',after:'接口已定，页面和模型接入未完成'}]}));
 assert.ok(policy.request());assert.equal(policy.request(),null);return {productionAdviceAfterGoal:1};
});
record('candidate-fifty-successful-business-batches',()=>{
 const policy=candidate();policy.request();let hints=0;
 for(let i=0;i<50;i++){complete(policy,receipt());if(policy.request())hints++;}
 assert.equal(hints,1);return {successfulBatches:50,additionalAdvice:1,newModelRequests:0};
});
const ignored=[
 ['AGENTS',receipt('read_file',{path:'AGENTS.md'})],
 ['task-tree',receipt('read_file',{path:'task-tree.md'})],
 ['skills',receipt('read_file',{path:'.agents/skills/planner/SKILL.md'})],
 ['rules-only-batch',receipt('read_files',{files:[{path:'AGENTS.md'},{path:'.codex/skills/plan/SKILL.md'}]})],
 ['failed-transport',receipt('read_file',{path:'src/app.js'},{error:'unavailable'},false)],
 ['failed-result',receipt('exec_command',{command:'test'},{ok:false,exitCode:1})],
 ['running-command',receipt('exec_command',{command:'test'},{ok:true,running:true,sessionId:'s'})],
 ['running-children',receipt('exec_commands',{commands:[]},{ok:true,results:[{running:true},{running:true}]})],
 ['cancelled-command',receipt('command_session',{action:'poll',sessionId:'s'},{running:false,cancelled:true,exitCode:0})],
 ['stop-acknowledgement',receipt('command_session',{action:'stop',sessionId:'s'},{running:false,exitCode:0})]
];
for(const [name,event] of ignored)record(`candidate-ignores-${name}`,()=>{
 const policy=candidate();policy.request();complete(policy,event);assert.equal(policy.request(),null);
 complete(policy,receipt());assert.ok(policy.request(),'ignored activity must not consume the one business opportunity');assert.equal(policy.request(),null);
 return {ignoredAdvice:0,laterBusinessAdvice:1};
});
record('candidate-running-then-real-terminal-completion',()=>{
 const policy=candidate();policy.request();complete(policy,receipt('exec_command',{command:'test'},{running:true,sessionId:'s'}));assert.equal(policy.request(),null);
 complete(policy,receipt('command_session',{action:'wait',sessionId:'s'},{running:false,exitCode:0,stdout:'PASS'}));assert.ok(policy.request());assert.equal(policy.request(),null);
 return {runningAdvice:0,terminalAdvice:1};
});
for(const name of ['no-split','structured-review'])record(`candidate-${name}`,()=>{
 const policy=candidate([]);assert.equal(policy.request(),null);complete(policy,receipt());assert.equal(policy.request(),null);
 return {additionalAdvice:0};
});
record('candidate-does-not-force-split-for-tiny-delivery',()=>{
 const policy=candidate();policy.request();complete(policy,receipt('read_file',{path:'src/label.js'},{ok:true,content:'one mechanical label replacement'}));
 const hint=policy.request();assert.equal(hint.toolChoice,'auto');assert.equal(hint.exclusive,false);assert.match(hint.message,/不证明可拆/);
 return {additionalAdvice:1,knownCounterexample:'微任务仍收到无收益提示；该实验未证明总时间或token改善，也不验证模型会正确拒绝拆分'};
});

const result={experiment:'discovery-reassessment-20261116',kind:'isolated-mechanism',productionChanged:false,modelCalls:0,
 scenarioCount:scenarios.length,passed:scenarios.length,scenarios,
 limits:['合成工具回执只验证事件边界，不证明模型分工质量','首批成功不等于语义上已出现独立工作，微任务是明确反例','没有模型耗时、API token或最终完整交付对照，不可宣称提速','后续必须以同题同模型比较完整墙时、总token、重复交付及实际正确率，结果不优则取消候选'],
 candidateDeployment:'not-enabled'};
await mkdir(outputDir,{recursive:true});await writeFile(new URL('../docs/discovery-reassessment-20261116/results.json',import.meta.url),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({scenarioCount:result.scenarioCount,passed:result.passed,modelCalls:0,productionChanged:false,candidateDeployment:'not-enabled'}));
