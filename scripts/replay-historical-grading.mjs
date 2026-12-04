// Only replays preflight analysis of OLD tasks; never executes their work again.
import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {loadDeepSeekConfig,startDeepSeekTurn} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
const folder='test-runs/historical-task-grading-20261102';
const sha=x=>createHash('sha256').update(x).digest('hex');
export const GRADING_PROMPT=`只做任务开始时的需求分析，不实施任务，不选择人数，不猜测历史执行结果、耗时或token。输入没有运行结果。输出可核对的简短判断依据，不写长篇思考过程。
先依据任务正文和所给初始文件确定真正要解决的机制、完整交付物、必须保持的约束、尚缺信息，再按下列语义分级。级别描述推理要求，不是工作量或预计用时：
L0：完全指定的字面变换，无需设计状态/算法/业务判断。
L1：边界清楚的单一机制或局部修复，可使用直接规则/标准算法完成。
L2：需要协调多个状态、不变量、算法边界或业务约束，接口和目标基本明确。
L3：关键目标/因果/接口尚未确定，需要调查后作架构或需求取舍，不能仅照明文规格实现。
取完成整个任务必须具备的最高推理层次；数量单独记录。长题不自动高级，多文件不自动多人，共同文件不自动串行。缺初始文件时明确缺口，不把未知说成已知。
parallelUnits是可独立交付的业务块，只列有实际任务支撑的块；dependencies仅列必须消费另一个块实际输出的关系。固定术语、字段或共同测试不自动构成这种依赖。每条关键判断提供输入中的原文短引以便核验。`;
const str={type:'string'};
export const GRADING_SCHEMA={type:'object',additionalProperties:false,required:['level','basis','mechanisms','deliverables','parallelUnits','coupling','uncertainties','evidence'],properties:{
 level:{type:'string',enum:['L0','L1','L2','L3']},basis:str,
 mechanisms:{type:'array',items:str},deliverables:{type:'integer',minimum:1},
 parallelUnits:{type:'array',items:{type:'object',additionalProperties:false,required:['id','goal','dependsOn'],properties:{id:str,goal:str,dependsOn:{type:'array',items:str}}}},
 coupling:{type:'string',enum:['independent','fixed-contract','result-dependent','unresolved']},
 uncertainties:{type:'array',items:str},evidence:{type:'array',items:str}
}};
export function blindInput(packet){
 return {request:packet.request,preExecutionMaterials:packet.preExecutionMaterials,materialStatus:packet.materialStatus};
}
async function run(){
 const option=(key,fallback)=>process.argv.find(x=>x.startsWith('--'+key+'='))?.slice(key.length+3)||fallback;
 const file=option('output',folder+'/preflight-replays.json'),inputText=await readFile(option('input',folder+'/analysis-packets.json'),'utf8'),packets=JSON.parse(inputText);
 const rubricFile=option('rubric',''),rubric=rubricFile?await readFile(rubricFile,'utf8'):GRADING_PROMPT;
 const schema=rubricFile?{...GRADING_SCHEMA,properties:{...GRADING_SCHEMA.properties,level:{type:'string',enum:['U','L0','L1','L2','L3']}}}:GRADING_SCHEMA;
 const concurrency=Number(option('concurrency','6'));
 if(!Number.isInteger(concurrency)||concurrency<1||concurrency>10)throw Error('concurrency must be 1..10');
 const cfg=loadDeepSeekConfig(process.cwd());
 const design={inputSha256:sha(inputText),promptSha256:sha(rubric),model:cfg.model,baseUrl:cfg.baseUrl,repeats:2,concurrency,
  scope:'Blinded new initial-analysis replay of historical tasks, not original recorded decisions; no worker benchmark rerun, no tools/global Hook timing comparison.'};
 let study;try{study=JSON.parse(await readFile(file,'utf8'));if(JSON.stringify(study.design)!==JSON.stringify(design))throw Error('Existing replay design differs; do not overwrite');}catch(e){if(e.code!=='ENOENT')throw e;study={schema:'historical-preflight-replay/v1',design,startedAt:new Date().toISOString(),rows:[]};}
 let pending=Promise.resolve();const save=()=>{const text=JSON.stringify(study,null,2)+'\n';pending=pending.then(async()=>{await writeFile(file+'.tmp',text);await rename(file+'.tmp',file);});return pending;};
 const environment={MODEL_AGENT_MAIN_BASE_URL:cfg.baseUrl,MODEL_AGENT_MAIN_API_KEY:cfg.apiKey,MODEL_AGENT_MAIN_MODEL:cfg.model,MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:cfg.baseUrls.slice(1).join(','),MODEL_AGENT_MAIN_CONTEXT_WINDOW:String(cfg.contextWindowTokens)};
 const runtimeFactory=async()=>({systemPrompt:'你是只读任务需求分析器。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({context:'',blocked:false})});
 const queue=packets.flatMap(p=>[0,1].map(repeat=>({p,repeat,id:p.packetId+'-r'+repeat}))).filter(x=>!study.rows.some(r=>r.id===x.id&&r.finishedAt));
 await mkdir(folder,{recursive:true});await save();
 let capacity=concurrency;
 await Promise.all(Array.from({length:Math.min(concurrency,queue.length)},async(_,workerIndex)=>{while(queue.length){
  if(workerIndex>=capacity)return;
  const {p,repeat,id}=queue.shift(),startedAt=new Date().toISOString(),started=performance.now();
  const input=blindInput(p),prompt=rubric+(repeat?'\n本次将交付物与约束先核对，再提交分析。':'\n本次先核对机制与输入，再提交分析。');
  let row;
  try{const r=await startDeepSeekTurn({cwd:process.cwd(),environment,historyPolicy:'full',runtimeFactory,outputSchema:schema,systemPrompt:prompt,
   messages:[{role:'user',content:JSON.stringify(input)}],forceNewThread:true,waitForCompletion:true});
   row={id,packetId:p.packetId,repeat,startedAt,finishedAt:new Date().toISOString(),wallMs:performance.now()-started,status:r.status,error:r.error,
    analysis:r.structuredOutput,timing:r.timing,inputSha256:sha(JSON.stringify(input))};
  }catch(e){row={id,packetId:p.packetId,repeat,startedAt,finishedAt:new Date().toISOString(),wallMs:performance.now()-started,status:'failed',error:e.message};}
  if(row.status!=='completed'){capacity=Math.max(1,Math.floor(capacity/2));row.concurrencyAfterFailure=capacity;}
  study.rows.push(row);await save();console.log(JSON.stringify({id,status:row.status,level:valueLevel(row.analysis),seconds:Math.round(row.wallMs/1000)}));
 }}));
 study.finishedAt=new Date().toISOString();await save();
}
function valueLevel(x){try{return typeof x==='string'?JSON.parse(x).level:x?.level;}catch{return undefined;}}
const main=process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url;
if(main&&process.argv.includes('--run')){
 if(!process.argv.includes('--network-ready')){const c=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});process.exitCode=await new Promise((resolve,reject)=>{c.once('error',reject);c.once('exit',resolve);});}
 else await run();
}
