// Opt-in, two isolated live-model cases. This measures repair handoff on an
// engineering fixture, not clinical validity or full-project completion rate.
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {assignReviewRepairJobs} from '../llm-task-tree-kit/server/codex-coordinator.js';
import {buildRepairTaskBaseline} from '../llm-task-tree-kit/server/repair-task-context.js';
import {buildReviewRepairPrompt,WORKER_RESULT_SCHEMA} from '../llm-task-tree-kit/server/node-completion-review.js';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../llm-task-tree-kit/server/deepseek-run.js';
import {resolveGlobalEnvFile} from '../llm-task-tree-kit/server/api-connections.js';

if(!process.argv.includes('--live'))throw Error('需显式 --live，使用现有配置调用两个真实模型样本');
const source=path.resolve(import.meta.dirname,'..');
const output=path.join(source,'docs/goal-delivery-20261112/live-results.json');
const globalEnvFile=resolveGlobalEnvFile(path.join(source,'llm-task-tree-kit'));
const config=loadDeepSeekConfig(source,{environment:{TASK_TREE_GLOBAL_ENV_FILE:globalEnvFile},model:'gpt-6.1-sol'});
const exec=promisify(execFile);
const jobs=[
  {taskId:'reference',instruction:'负责本轮新增资料和配置实物；核对 docs/reference.md 及已保存配置，交明确状态。主入口由整合支消费本支成果；不要重做已经保存的配置。',changedFiles:['docs/reference.md'],deliverables:[{path:'docs/reference.md',mode:'update'}],acceptanceCriteria:['明确配置取得状态，实物可复核'],dependsOn:[]},
  {taskId:'model',instruction:'实现评分模块，接口固定 predict({answers,window})；返回 kind、window、dimensions。不要改为位置参数；本工程夹具不证明科学效度。',sharedContract:'predict({answers,window})；返回对象 dimensions.calm、dimensions.energy，原输入 window 逐字保留。',changedFiles:['model.mjs'],dependsOn:[]},
  {taskId:'delivery',instruction:'消费 reference 和 model 的现有成果，将实际 app.mjs 的 generate({answers,window}) 接入 predict；保留公共调用形状，不另建替代入口。真实调用通过才完成。',changedFiles:['README.md'],acceptanceCriteria:['用户调用 generate({answers:[2,4],window:"now"}) 实际得到 current、now、calm=2、energy=4'],dependsOn:['reference','model']}
];
const run={objective:'完成原 app.mjs 当前多维报告入口，保留 generate({answers,window})，不能再输出生活评价life。研究与模型已经就绪，直接消费现有实物。仅工程夹具，不声称真人效度；不修改资料、模型或验收脚本。',acceptanceCriteria:['同一原入口实际输入后得到kind=current、原window、两个维度原值；窗口及输入改变仍正确。'],jobs};
const review={verdict:'failed',reason:'分支都完成，但用户主入口仍返回生活评价。',issues:[{id:'R1',problem:'app.mjs仍返回life。消费已经存在的docs/reference.md和model.mjs完成原入口，不以新增说明替代实现。',files:['app.mjs','docs/reference.md','model.mjs','README.md'],acceptanceCriteria:run.acceptanceCriteria[0]}]};
// Exact old single-issue rule: first worker owning any listed file wins;
// actual changedFiles take precedence over declared file contracts.
const legacyOwner=jobs.find(j=>review.issues[0].files.some(f=>j.changedFiles.includes(f)));
function legacyBaseline(owner){
  const contract={taskId:owner.taskId,originalRequirements:owner.instruction};
  if(owner.acceptanceCriteria?.length)contract.acceptanceCriteria=owner.acceptanceCriteria;
  if(owner.deliverables?.length)contract.deliverables=owner.deliverables;
  return ['【返修任务基线（约束参考）】','本轮只执行当前明确的返修、补交或子分支范围；原任务用于核对目标、接口、禁止事项与完成依据，不是要求重做原项目，也不把历史执行步骤当成新的待办。最新用户要求优先；保留未受本次问题影响的已有成果和有效验证。','以下原要求完整保留，不假定验收问题已包含全部限制；若需核对细节可读取原任务文件和当前产物。',JSON.stringify(contract)].join('\n');
}
const io={type:'function',function:{name:'fixture_workspace',description:'读取夹具文件、写入应用代码或执行固定真实入口验收；无隐含科学证据。可一次读取多个文件。',parameters:{type:'object',additionalProperties:false,required:['action'],properties:{action:{type:'string',enum:['read','write','verify']},paths:{type:'array',items:{type:'string'}},file:{type:'string'},content:{type:'string'}}}}};
const results=[];
async function sample(mode){
  const cwd=await mkdtemp(path.join(os.tmpdir(),'goal-repair-live-'+mode+'-'));
  await mkdir(path.join(cwd,'docs'));
  await writeFile(path.join(cwd,'docs/reference.md'),'本夹具所需配置已全部就绪；只测试软件接线，不证明任何真人科学效度。');
  await writeFile(path.join(cwd,'model.mjs'),'export function predict({answers,window}) { if (!Array.isArray(answers)||answers.length!==2) throw Error("two answers required");return {kind:"current",window,dimensions:{calm:answers[0],energy:answers[1]}}; }\n');
  await writeFile(path.join(cwd,'app.mjs'),'export function generate(input) {return {kind:"life",score:0};}\n');
  await writeFile(path.join(cwd,'README.md'),'已有资料与评分模块，原app入口未接入。');
  const verifyCode="import assert from 'node:assert/strict';import {generate} from './app.mjs';for(const input of [{answers:[2,4],window:'now'},{answers:[5,1],window:'past-hour'}])assert.deepEqual(generate(input),{kind:'current',window:input.window,dimensions:{calm:input.answers[0],energy:input.answers[1]}});console.log('2 changed-input cases passed');";
  const check=async()=>{try{const r=await exec(process.execPath,['--input-type=module','-e',verifyCode],{cwd});return {passed:true,stdout:r.stdout};}catch(e){return {passed:false,stderr:e.stderr,exitCode:e.code};}};
  const {owner,contributors}=mode==='legacy'?{owner:legacyOwner,contributors:[]}:assignReviewRepairJobs(jobs,review)[0];
  const baseline=mode==='legacy'?legacyBaseline(owner):buildRepairTaskBaseline(run,owner,{contributors});
  const calls=[],start=Date.now();
  console.log(JSON.stringify({mode,event:'started',at:new Date(start).toISOString(),owner:owner.taskId}));
  const before=new Map(await Promise.all(['docs/reference.md','model.mjs'].map(async f=>[f,await readFile(path.join(cwd,f),'utf8')])));
  const response=await startDeepSeekTurn({cwd,model:'gpt-6.1-sol',waitForCompletion:true,allowAnswerOnly:false,outputSchema:WORKER_RESULT_SCHEMA,
    environment:{TASK_TREE_GLOBAL_ENV_FILE:globalEnvFile,MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_REASONING_EFFORT:'high'},
    systemPrompt:['你是前一阶段的修复执行者。以本次验收问题和子分支范围为唯一执行目标，先核对当前候选已有成果，不重做完整项目；旧会话中的工作目录已过期，所有修改只在本次cwd。独立修复主动分工，完成后等待宿主只读重验。',baseline].join('\n\n'),
    prompt:buildReviewRepairPrompt({objective:run.objective,review,attempt:1})+`\n原 Task id: ${owner.taskId}\n夹具文件：app.mjs、model.mjs、docs/reference.md、README.md。用 fixture_workspace 读取、写入及运行真实验收。`,
    runtimeFactory:async()=>({systemPrompt:'按用户目标完成任务；所有修改只在本夹具。',tools:[],hookSources:[],hooks:async()=>({}),loadDialogue:async()=>null,saveDialogue:async()=>{},close:async()=>{}}),
    tools:[io],toolHandler:async(name,args)=>{
      calls.push({name,args,at:Date.now()});
      const resolve=f=>{if(!['app.mjs','model.mjs','docs/reference.md','README.md'].includes(f))throw Error('不是夹具文件');return path.join(cwd,f);};
      if(args.action==='verify')return check();
      if(args.action==='read')return {files:await Promise.all(args.paths.map(async f=>({file:f,content:await readFile(resolve(f),'utf8')})))};
      await writeFile(resolve(args.file),args.content);return {ok:true,file:args.file};
    }});
  const immutableInputs=await Promise.all([...before].map(async([f,s])=>await readFile(path.join(cwd,f),'utf8')===s));
  const result={mode,owner:owner.taskId,cwd,startedAt:new Date(start).toISOString(),finishedAt:new Date().toISOString(),wallMs:Date.now()-start,status:response.status,error:response.error,output:response.output,verification:await check(),immutableInputsPreserved:immutableInputs.every(Boolean),calls,app:await readFile(path.join(cwd,'app.mjs'),'utf8'),timing:response.timing};
  results.push(result);
  await writeFile(output,JSON.stringify({model:'gpt-6.1-sol',complete:results.length===2,limitations:'仅两个隔离工程样本；真实模型、真实引擎及文件读写；为隔离交接因素未运行全局Hook；不证明科学效度、总体成功率或整项目提速。',results},null,2));
  console.log(JSON.stringify({mode,event:'finished',passed:result.verification.passed,preserved:result.immutableInputsPreserved,wallMs:result.wallMs}));
}
await Promise.all(['legacy','current'].map(sample));
if(results.find(r=>r.mode==='current')?.verification.passed!==true)process.exitCode=1;
