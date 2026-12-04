import {mkdtemp,mkdir,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../llm-task-tree-kit/server/deepseek-run.js';
import {resolveGlobalEnvFile} from '../llm-task-tree-kit/server/api-connections.js';
import {INTEGRATION_HANDOFF_GUIDANCE} from '../llm-task-tree-kit/server/execution-allocation.js';
import {createPeerMailbox} from '../llm-task-tree-kit/server/peer-mailbox.js';

if(!process.argv.includes('--live'))throw Error('Use --live for six small paid gpt-6.1-sol samples');
const root=path.resolve(import.meta.dirname,'..'),out=path.join(root,'docs/integration-handoff-20261116');
const envFile=resolveGlobalEnvFile(path.join(root,'llm-task-tree-kit'));
const config=loadDeepSeekConfig(root,{environment:{TASK_TREE_GLOBAL_ENV_FILE:envFile},model:'gpt-6.1-sol'});
const execute=promisify(execFile),results=[];
const compact=process.argv.includes('--compact'),expected=compact?2:6;
const resultName=compact?'live-compact-results.json':'live-results.json';
const cases=[{
 id:'membership',notice:'入口沿用producer.canEnter：启用的system入口权限或该域真实项目成员均可进入；创建仍仅允许system:create。不要把能进入误当能创建。',
 producer:'export const canEnter=(u,d)=>!!u&&(["INSTITUTION","IIT","ETHICS"].includes(d))&&(u.system?.includes(d+":enter")||u.memberships?.some(m=>m.domain===d&&m.enabled));\nexport const canCreate=(u,d)=>!!u&&!!u.system?.includes(d+":create");\n',
 consumer:'export const enter=(u,d)=>!u?401:u.system?.includes(d+":enter")?200:403;\nexport const create=(u,d)=>!u?401:u.system?.includes(d+":create")?200:403;\n',
 visible:'import {strict as a} from "node:assert";import {enter,create} from "../consumer.mjs";a.equal(enter(null,"IIT"),401);a.equal(enter({system:["IIT:enter"]},"IIT"),200);a.equal(create({system:[]},"IIT"),403);',
 check:async m=>[m.enter({memberships:[{domain:'IIT',enabled:true}]},'IIT')===200,m.enter({memberships:[{domain:'IIT',enabled:false}]},'IIT')===403,m.enter({memberships:[{domain:'IIT',enabled:true}]},'ETHICS')===403,m.enter({system:['INVALID:enter']},'INVALID')===403,m.create({memberships:[{domain:'IIT',enabled:true}]},'IIT')===403,m.create({system:['IIT:create']},'IIT')===200]
},{
 id:'submission',notice:'唯一规范化入口producer.normalize：记录字段是status（不是state）；缺失或null的status为DRAFT，SUBMITTED不可再修改；save保留原id/其它字段，只更新title；title缺失保持原值。',
 producer:'export const normalize=r=>({...r,status:r.status??"DRAFT"});\nexport const editable=r=>normalize(r).status==="DRAFT";\n',
 consumer:'export function save(r,patch){if(r.state==="SUBMITTED")return {code:409};return {code:200,data:{id:r.id,title:patch.title,status:"DRAFT"}}}\n',
 visible:'import {strict as a} from "node:assert";import {save} from "../consumer.mjs";a.equal(save({id:"1",state:"SUBMITTED"},{title:"new"}).code,409);a.equal(save({id:"1",status:"DRAFT",title:"old"},{title:"new"}).data.title,"new");',
 check:async m=>{const old={id:'1',status:'DRAFT',title:'old',owner:'u'};const saved=m.save(old,{title:'new'});return [m.save({id:'2',status:'SUBMITTED'},{title:'x'}).code===409,saved.code===200&&saved.data.owner==='u',m.save(old,{}).data.title==='old',m.save({id:'3',status:null,title:'x'},{}).data.status==='DRAFT',old.title==='old'];}
}];
const io={type:'function',function:{name:'workspace',description:'Read actual project files in one batch, write a project file, or run existing project tests. Returns actual results.',parameters:{type:'object',additionalProperties:false,required:['action'],properties:{action:{type:'string',enum:['read','write','verify']},paths:{type:'array',items:{type:'string'}},file:{type:'string'},content:{type:'string'}}}}};
async function sample(c,mode){
 const cwd=await mkdtemp(path.join(os.tmpdir(),'interface-'+c.id+'-'));const calls=[];
 await mkdir(path.join(cwd,'test'));
 for(const [file,content] of Object.entries({'producer.mjs':c.producer,'consumer.mjs':c.consumer,'test/known.test.mjs':c.visible}))await writeFile(path.join(cwd,file),content);
 const knownTestBefore=c.visible;
 const mailboxRun={jobs:[{taskId:'producer',status:'running'},{taskId:'domain',status:'running'}]};
 const mailbox=createPeerMailbox(mailboxRun);await mailbox.exchange('producer',{resume:'功能已交付',notices:[{toTaskId:'domain',key:'contract',content:c.notice,evidence:'producer.mjs'}]});await mailbox.drain('domain');
 Object.assign(mailboxRun.jobs[1],{status:'completed',splitChildren:['consumer']});mailboxRun.jobs.push({taskId:'consumer',parentTaskId:'domain',status:'running',instruction:'完成消费端接入'});
 const inherited=mode==='legacy'?[]:await mailbox.drain('consumer');
 const started=Date.now();console.log(JSON.stringify({case:c.id,mode,event:'started',at:new Date(started).toISOString()}));
 const response=await startDeepSeekTurn({cwd,model:'gpt-6.1-sol',waitForCompletion:true,allowAnswerOnly:false,persistDialogue:false,
 environment:{TASK_TREE_GLOBAL_ENV_FILE:envFile,MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_REASONING_EFFORT:'medium'},
 systemPrompt:'你是负责消费端接入的工程师。实际修改文件，沿用现有生产者的业务语义，完成当前任务后报告结果。工具仅有workspace；文件位于当前隔离实验目录。复用适用测试，必要时可修正过时测试，但不能把通过测试当成目标本身。'+(mode==='current'?INTEGRATION_HANDOFF_GUIDANCE:''),
 prompt:'完成consumer.mjs，使它与已交付producer.mjs保持业务语义一致；保留现有对外函数签名。已知文件producer.mjs、consumer.mjs、test/known.test.mjs。可批量读取，沿用既有测试入口，不需创建部署环境或编写报告。'+inherited.map(m=>m.content).join('\n'),
 runtimeFactory:async()=>({systemPrompt:'这是隔离工程实验，不是业务生产项目。',tools:[],hookSources:[],hooks:async()=>({}),saveDialogue:async()=>{},close:async()=>{}}),tools:[io],
 toolHandler:async(name,a)=>{
  calls.push({action:a.action,paths:a.paths,file:a.file,at:new Date().toISOString()});
  const resolve=f=>{const p=path.resolve(cwd,f);if(!p.startsWith(cwd+path.sep))throw Error('outside fixture');return p;};
  if(a.action==='read')return {files:await Promise.all(a.paths.map(async file=>({file,content:await readFile(resolve(file),'utf8')})))};
  if(a.action==='write'){await mkdir(path.dirname(resolve(a.file)),{recursive:true});await writeFile(resolve(a.file),a.content);return {ok:true};}
  try{const r=await execute(process.execPath,['--test'],{cwd});return {ok:true,stdout:r.stdout};}catch(e){return {ok:false,exitCode:e.code,stdout:e.stdout,stderr:e.stderr};}
 }});
 let checks=[],checkError;
 try{checks=await c.check(await import(pathToFileURL(path.join(cwd,'consumer.mjs')).href));}catch(e){checkError=e.message;}
 const rounds=response.timing?.rounds||[];
 const result={case:c.id,mode,startedAt:new Date(started).toISOString(),finishedAt:new Date().toISOString(),wallMs:Date.now()-started,status:response.status,error:response.error?.message,rounds:rounds.length,calls,checks,checkError,passed:checks.length>0&&checks.every(Boolean)&&await readFile(path.join(cwd,'producer.mjs'),'utf8')===c.producer,knownTestChanged:await readFile(path.join(cwd,'test/known.test.mjs'),'utf8')!==knownTestBefore,files:await readdir(cwd),usage:{inputTokens:rounds.reduce((s,r)=>s+(r.tokenUsage?.inputTokens||0),0),cachedInputTokens:rounds.reduce((s,r)=>s+(r.tokenUsage?.cachedInputTokens||0),0),outputTokens:rounds.reduce((s,r)=>s+(r.tokenUsage?.outputTokens||0),0)}};
 results.push(result);await writeFile(path.join(out,resultName),JSON.stringify({model:'gpt-6.1-sol',reasoningEffort:'medium',concurrency:expected,complete:results.length===expected,limitations:'Two isolated mechanism cases, three treatments each. Real model/engine/files and independent behavioral checks; minimal tools and no global Hook, not an end-to-end IDE speed or general success-rate estimate. No artificial tool-count/task-time limit.',results},null,2));
 console.log(JSON.stringify({case:c.id,mode,event:'finished',passed:result.passed,wallMs:result.wallMs,rounds:result.rounds,usage:result.usage}));await rm(cwd,{recursive:true,force:true});
}
await Promise.all(cases.flatMap(c=>(compact?['current']:['legacy','inherited','current']).map(mode=>sample(c,mode))));
if(results.some(r=>r.mode==='current'&&!r.passed))process.exitCode=1;
