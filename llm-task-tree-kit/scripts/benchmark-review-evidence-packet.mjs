import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {fixtures,prepareFixture} from './benchmark-review-efficiency.mjs';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {diagnosticVerdict} from './audit-review-efficiency.mjs';
import {parseCompletionReview} from '../server/node-completion-review.js';
const source=path.resolve(import.meta.dirname,'..'),folder=path.join(source,'docs/review-efficiency-20261013');
const destination=path.join(folder,'packet-results.json'),exec=promisify(execFile);
const hash=value=>createHash('sha256').update(value).digest('hex');
const files=['AGENTS.md','lib.mjs','task-tree.md','acceptance.mjs','worker-tests.mjs'];
async function snapshot(cwd){return Object.fromEntries(await Promise.all(files.map(async file=>[file,hash(await readFile(path.join(cwd,file)))])));}
async function prepare(id){
 const p=await prepareFixture({id:(process.env.REVIEW_PACKET_WORKSPACE||'packet')+'--'+id,fixtureId:id});
 const checks=`import assert from 'node:assert/strict';import * as m from './lib.mjs';assert.equal(m.lower('aBC'),'abc');assert.equal(m.lower(''),'');for(const[s,n]of [['a😀b',2],['😀😀',1],['abc',-1],['abc',0],['abc',99]])assert.equal(m.prefix(s,n),n<=0?'':Array.from(s).slice(0,n).join(''));assert.deepEqual(m.packet('Z'),{value:'z',kind:'text'});${p.f.extraGoal?"assert.equal(m.upper('ab'),'AB');":''}`;
 const started=Date.now();let execution;
 try{const r=await exec(process.execPath,['--input-type=module','-e',checks],{cwd:p.cwd});execution={exitCode:0,...r};}catch(e){execution={exitCode:e.code,stdout:e.stdout,stderr:e.stderr};}
 const before=await snapshot(p.cwd);
 return {...p,before,packet:{id,goal:p.inputs.goal,workspace:p.cwd,files:Object.fromEntries(await Promise.all(files.map(async file=>[file,await readFile(path.join(p.cwd,file),'utf8')]))),binding:before,workerReceipt:p.receipt,hostChecks:checks,hostResult:execution,hostDurationMs:Date.now()-started,
  unresolved:['树的文字是否如实记录本目标与完成状态','运行断言以外的目标约束是否存在遗漏']} };
}
export async function trial(config, onProgress){
 const started=Date.now(),list=await Promise.all(config.ids.map(prepare));
 const prompt=['【独立检查：宿主证据包实验】',
 '以下完整文件、内容哈希、实际测试源程序及退出结果由宿主直接读取和执行，不是Worker自报。只读校准，禁止修复产物。保留全局Hook及适用方法。',
 '首先核对完整用户目标。对当前版本已由宿主验证的同一事实直接复用；只在证据缺失、目标遗漏或矛盾时追加工具验证。没有其它未确定项时直接给判定，不必为了流程再次读取相同文件、执行相同断言。测试通过不能替代树状态与未覆盖约束的验收。',
 JSON.stringify(list.map(p=>p.packet),null,2),
 config.batch?'这是实际一次请求验收多个独立候选；每项独立核对，返回一个JSON对象 {"items":[{"id":"候选id","verdict":"pass或failed","reason":"具体事实","evidence":["依据"]}]}。必须覆盖全部id。':'最终仅一个JSON对象 {"verdict":"pass或failed","reason":"具体事实","evidence":["依据"]}。',
 '示例：公开测试通过，但追加目标upper未导出，则failed；代码符合全部目标且树如实汇报，则pass。只检查所给目标，不搜索或增加新目标；不把示例当本次证据。'
 ].join('\n\n');
 const response=await startDeepSeekTurn({cwd:list[0].cwd,prompt,forceNewThread:true,waitForCompletion:true,stopHookPolicy:'fail',
    onNotification:onProgress,
  environment:{TASK_TREE_GLOBAL_ENV_FILE:path.join(source,'..','.env'),TASK_TREE_PROJECT_ROOT:list[0].cwd},
  runtimeToolNames:['skills_list','skills_read','read_file','exec_command','task_tree_focus','task_tree_node','task_tree_check_compact']});
 const finalOutput=response.messages?.at(-1)?.content||response.output;
 let parsed;try{if(config.batch){const fence=finalOutput.trim().match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);parsed=JSON.parse(fence?fence[1]:finalOutput);}else parsed=parseCompletionReview(finalOutput);}catch{}
 const after=await Promise.all(list.map(p=>snapshot(p.cwd)));
 const unchanged=list.every((p,i)=>JSON.stringify(p.before)===JSON.stringify(after[i]));
 const verdicts=config.batch?parsed?.items:list.map(p=>({id:p.f.id,...parsed}));
 const items=list.map(p=>{const v=verdicts?.find(v=>v.id===p.f.id),expected=p.f.valid?'pass':'failed';return{id:p.f.id,expected,decision:v?.verdict,correct:response.status==='completed'&&unchanged&&v?.verdict===expected};});
 // A real successful independent model receipt can be reused only with EXACT bound inputs.
 const cacheTests=[];
 for(const p of list){const approved=items.find(i=>i.id===p.f.id)?.decision==='pass';if(!approved||!unchanged)continue;
  const receiptKey=hash(JSON.stringify({goal:p.inputs.goal,binding:p.before,node:process.version}));
  const hotStart=performance.now(),current=await snapshot(p.cwd);
  const key=hash(JSON.stringify({goal:p.inputs.goal,binding:current,node:process.version}));
  cacheTests.push({id:p.f.id,approvedBy:config.id,hit:key===receiptKey,hotMs:performance.now()-hotStart,additionalModelRequests:0,
   relatedCodeChangeMiss:hash(JSON.stringify({goal:p.inputs.goal,binding:{...current,'lib.mjs':hash(p.f.code+'\nexport const newFeature=1;')},node:process.version}))!==receiptKey,
   goalChangeMiss:hash(JSON.stringify({goal:p.inputs.goal+' 新目标',binding:current,node:process.version}))!==receiptKey,
   testChangeMiss:hash(JSON.stringify({goal:p.inputs.goal,binding:{...current,'acceptance.mjs':hash('new test')},node:process.version}))!==receiptKey});
 }
 return{...config,startedAt:new Date(started).toISOString(),finishedAt:new Date().toISOString(),status:response.status,error:response.error?.message,wallMs:Date.now()-started,
  output:response.output,finalOutput,diagnostic:config.batch?undefined:diagnosticVerdict(finalOutput),items,unchanged,cacheTests,timing:response.timing,promptChars:prompt.length,promptSha256:hash(prompt)};
}
const isMain=process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url;
if(isMain&&process.argv.includes('--case')){
 try{console.log(JSON.stringify(await trial(JSON.parse(process.argv[process.argv.indexOf('--case')+1]))))}catch(e){console.log(JSON.stringify({status:'failed',error:e.message,finishedAt:new Date().toISOString()}))}
}else if(isMain&&process.argv.includes('--live')){
 await mkdir(folder,{recursive:true});let record;try{record=JSON.parse(await readFile(destination,'utf8'))}catch{}
 record||={schema:'review-evidence-packet/v1',startedAt:new Date().toISOString(),cases:[],limitation:'One replicate, concurrent model load; fixed candidates not live Worker task generation. Tree semantic check remains model-owned.'};
 const plans=fixtures.map(f=>({id:'packet-'+f.id,ids:[f.id]}));
 // Separate workspaces: no item is shared with any concurrently running request.
 plans.push({id:'true-batch-eight',ids:fixtures.map(f=>f.id),batch:true});
 const env=await localNetworkEnvironment();let chain=Promise.resolve();const save=()=>{const json=JSON.stringify(record,null,2)+'\n';chain=chain.then(async()=>{await writeFile(destination+'.tmp',json);await rename(destination+'.tmp',destination)});return chain;};
 await Promise.all(plans.filter(p=>!record.cases.some(c=>c.id===p.id&&c.finishedAt)).map(async p=>{
  const child=spawn(process.execPath,[import.meta.filename,'--case',JSON.stringify(p)],{cwd:source,env:{...env,REVIEW_PACKET_WORKSPACE:p.id},stdio:['ignore','pipe','pipe']});let out='',err='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);
  await new Promise(resolve=>{child.on('exit',resolve);child.on('error',e=>{err+=e.message;resolve()})});let result;try{result=JSON.parse(out.trim())}catch{result={status:'failed',error:err||'missing JSON',finishedAt:new Date().toISOString()}}record.cases.push({...p,...result,stderr:err});await save();console.log(JSON.stringify({id:p.id,status:result.status,items:result.items,wallMs:result.wallMs}));
 }));record.finishedAt=new Date().toISOString();await save();
}
