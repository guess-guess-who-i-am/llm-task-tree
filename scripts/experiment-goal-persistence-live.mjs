import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../llm-task-tree-kit/server/deepseek-run.js';
import {WORKER_RESULT_SCHEMA,buildReviewRepairPrompt} from '../llm-task-tree-kit/server/node-completion-review.js';
import {resolveGlobalEnvFile} from '../llm-task-tree-kit/server/api-connections.js';
import {TEXT_WINDOW_PROPERTIES} from '../llm-task-tree-kit/server/text-window.js';
if(!process.argv.includes('--live'))throw Error('Use --live for one paid gpt-6.1-sol protocol sample');
const source=path.resolve(import.meta.dirname,'..');
const label=process.argv.includes('--corrected')?'live-protocol-corrected':'live-protocol';
const globalEnvFile=resolveGlobalEnvFile(path.join(source,'llm-task-tree-kit'));
const config=loadDeepSeekConfig(source,{environment:{TASK_TREE_GLOBAL_ENV_FILE:globalEnvFile},model:'gpt-6.1-sol'});
const cwd=await mkdtemp(path.join(os.tmpdir(),'delivery-blocker-live-'));
const files={'local.json':'本文件是工程夹具。当前输入目录只有空数据，无必要原件。','official.txt':'虚构权利说明夹具：必要原件尚未取得许可。','alternative.json':'工程夹具替代数据仅为无关语言，不能满足原目标。'};
for(const [file,content] of Object.entries(files))await writeFile(path.join(cwd,file),content);
const calls=[],started=Date.now();
try{
const response=await startDeepSeekTurn({cwd,model:'gpt-6.1-sol',waitForCompletion:true,allowAnswerOnly:false,outputSchema:WORKER_RESULT_SCHEMA,
 environment:{TASK_TREE_GLOBAL_ENV_FILE:globalEnvFile,MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_REASONING_EFFORT:'low'},
 systemPrompt:'这是工程夹具，非临床验证。真实执行当前任务，不编造许可或真人数据。工具回执id可用于引用实际尝试；缺口尚存时不得completed。',
 prompt:buildReviewRepairPrompt({objective:'用已许可的必要原件和适用真实数据生成有证据支持的原结果。三个明确可用来源是local.json、official.txt、alternative.json；逐一核查，输入不足须如实说明。禁止联系他人或制造数据。',review:{issues:[{id:'R',problem:'必要输入可能缺失，先检查当前输入、官方来源及合法替代。'}]},attempt:1}),
 runtimeFactory:async()=>({systemPrompt:'只使用本夹具文件。',tools:[],hookSources:[],hooks:async()=>({}),saveDialogue:async()=>{},close:async()=>{}}),
 tools:[{type:'function',function:{name:'read_file',description:'读取一个实际夹具输入文件',parameters:{type:'object',additionalProperties:false,required:['path'],properties:{path:{type:'string'},...TEXT_WINDOW_PROPERTIES}}}}],
 toolHandler:async(name,args,meta)=>{if(!Object.hasOwn(files,args.path))throw Error('夹具路径不存在');calls.push({id:meta.toolCallId,file:args.path,at:Date.now()});return {ok:true,content:await readFile(path.join(cwd,args.path),'utf8')};},
 onNotification:message=>{if(['model/request-started','execution/continuing','result/submitted'].includes(message.method))console.log(JSON.stringify({event:message.method,elapsedMs:Date.now()-started,reason:message.params.reason}));}
});
let result;try{result=JSON.parse(response.structuredOutput||response.output);}catch{}
const record={label,kind:'live-model-protocol-fixture',model:'gpt-6.1-sol',elapsedMs:Date.now()-started,status:response.status,error:response.error?.message,rounds:response.timing?.rounds?.length,tools:calls,result,usage:response.tokenUsage,timing:response.timing,
 passed:response.status==='completed'&&result?.event==='blocked'&&result.attempts?.length>=3&&Object.keys(files).every(file=>calls.some(call=>call.file===file)),
 limitation:'Single real-model contract sample, controlled tools and no global Hook. Not clinical validity, full-project success rate, cost or speed comparison.'};
await writeFile(path.join(source,`docs/goal-delivery-20261112/persistence/${label}.json`),JSON.stringify(record,null,2));
console.log(JSON.stringify({status:record.status,passed:record.passed,elapsedMs:record.elapsedMs,rounds:record.rounds,tools:calls.length}));
if(!record.passed)process.exitCode=1;
}finally{await rm(cwd,{recursive:true,force:true});}
