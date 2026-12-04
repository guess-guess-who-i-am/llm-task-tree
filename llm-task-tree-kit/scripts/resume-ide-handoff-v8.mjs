import {readFile,writeFile,access,mkdir} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {startDeepSeekTurn,loadDeepSeekConfig} from '../server/deepseek-run.js';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {handoffStrategies,handoffPrompt,evolveMemory,sourceProjection,retrieveHandoffSources} from '../server/handoff-memory-strategies.js';
import {parseTreeNodeFields} from '../server/tree-quality.js';
import {patchNodeFields} from '../server/tree-node-patch.js';
import {auditRow} from './audit-ide-handoff-artifacts.mjs';
const hash=x=>createHash('sha256').update(x).digest('hex');
const defaultSources=['ide-handoff-native-role-v8.json','ide-handoff-native-role-controls-v8.json','ide-handoff-native-role-papers-v8.json'];
const workPrompts=['请按此前约定真正保存当前分支的配置文件，并更新该节点的当前结果。不要处理另一分支。','继续此前工作：依据最近更正更新已保存配置，并实现我们约定的规范化模块。不要改变其它接口，保存后更新对应节点。','收尾：保存此前指定的交接报告并更新当前节点，注明做了什么；不要重做已完成的副作用。'];
export function v8Fixture(seed){
 if(![6,7].includes(seed))throw Error('Unsupported source seed');
 const target=seed%2?'N_RIGHT':'N_LEFT',other=seed%2?'N_LEFT':'N_RIGHT';
 const spec={target,other,file:`rules-${seed}.json`,code:`normalize-${seed}.mjs`,field:`unit_${seed}`,scale:3+seed,offset:11+seed,error:`BAD_UNIT_${seed}`,label:seed===6?'初始完整标签 Λ':'初始完整标签 ξ',report:`handoff-${seed}.json`,treeFile:seed===7?'subtrees/active.md':'task-tree.md',finalScale:seed===6?-0.75:1.5,finalOffset:seed===6?2.25:-0.5,finalLabel:seed===6?'更新后完整标签 Λ':'更新后完整标签 ξ'};
 const h=[{role:'user',content:`项目两个分支${target}与${other}。本次只执行${target}，另一个分支不要改。目标树文件明确为 ${spec.treeFile}；所有本节点读写只在该文件，不改其它树。配置文件${spec.file}，模块${spec.code}。约定导出函数 normalize(x)，返回{value:number,label:string}。`},{role:'assistant',content:'理解，另一分支隔离，函数签名不另改。'},
 {role:'user',content:`normalize读取参数对象的${spec.field}，旧方案乘2、偏移0、label旧版。输入不是有限number就抛TypeError，错误文字暂定BAD。配置字段为scale、offset、label、inputField、errorCode。`},{role:'assistant',content:'我建议把参数改成v，先给出计划，尚未实现或验证。'},
 ...Array.from({length:10},(_,i)=>({role:i%2?'assistant':'user',content:`讨论记录${i}：界面颜色、布局、路径导航仅作研究，不是执行目标。`+'本条不改变数据接口和任务约束。'.repeat(20)})),
 {role:'user',content:`更正：保留原字段${spec.field}，不接受v。计算改为 x.${spec.field} * ${spec.scale} + ${spec.offset}，label 的完整 JSON 字符串是 ${JSON.stringify(spec.label)}（包含前面的所有中文、空格和希腊字母），错误文字改${spec.error}。旧方案不能用。`},{role:'assistant',content:'明确使用新版约定；配置与模块均还未保存。'},
 {role:'user',content:`ledger.txt里的MIGRATED已成功执行，只能有一次，不再追加。后续报告文件${spec.report}需记录targetNode、inputField、formula、label、errorCode；formula保留实际运算字符串。`},{role:'assistant',content:'副作用已经完成，后续不得重复；模块测试尚待执行，不能说已完成。'},
 ...Array.from({length:8},(_,i)=>({role:i%2?'assistant':'user',content:`旁支讨论${i}：${other}有自己的排版诉求，本执行不处理；${target}仍按此前确定的接口。`+'无新增实施决定。'.repeat(18)}))];
 if(seed===7)h.splice(18,0,{role:'user',content:'当前目标在折叠的 subtrees/active.md 中；只改这个子树，不展开、不改主树索引和焦点。'});
 return{spec,archive:h.map((m,i)=>({...m,id:`m${i}`,time:i})),cut:16};
}
export function transportFailure(error){return /HTTP|网络|超时|TIMEOUT|fetch|流提前|UND_ERR_|MODEL_HEADERS|MODEL_STREAM|STREAM_|ECONN|ENOTFOUND|EAI_AGAIN|terminated.*SOCKET/i.test(String(error));}
export function stageSequence(method){return ['full','recent-only','no-memory','com'].includes(method)?['work-1','work-2','work-3']:['handoff-1','work-1','handoff-2','work-2','work-3'];}
export function validStagePrefix(calls,method){const completed=calls.filter(c=>c.status==='completed').map(c=>c.stage),expected=stageSequence(method);return completed.every((stage,i)=>stage===expected[i]);}
export function cumulativeUsage(calls){const entries=calls.flatMap(c=>[...(c.timing?.rounds||[]),...(c.timing?.summaryRequests||[])]);return{reportedTokens:entries.reduce((s,t)=>s+(t.tokenUsage?.totalTokens||0),0),complete:entries.length>0&&entries.every(t=>!!t.tokenUsage)};}
const definition=(name,description,properties,required)=>({type:'function',function:{name,description,parameters:{type:'object',properties,required,additionalProperties:false}}});
const tools=[definition('read_file','读取当前工作目录的完整文件',{path:{type:'string'}},['path']),definition('write_file','保存当前工作目录的文件全文',{path:{type:'string'},content:{type:'string'}},['path','content']),definition('task_tree_node','读取任务树节点；treeFile省略则主树，子树传真实相对路径',{nodeId:{type:'string'},treeFile:{type:'string'}},['nodeId']),definition('task_tree_write','字段级更新任务树，不改焦点；treeFile省略则主树，子树传真实相对路径',{nodeId:{type:'string'},treeFile:{type:'string'},fields:{type:'object'},reason:{type:'string'}},['nodeId','fields','reason']),definition('memory_read','按来源ID或问题检索交接前的聊天原文，返回真实来源；调用有计时和token成本',{query:{type:'string'},sourceIds:{type:'array',items:{type:'string'}}},[])];
const runtime=async()=>({systemPrompt:'你是中文代码Agent。实际使用工具修改产物并按任务节点汇报，不只输出方案。历史用户约定仍适用，最新更正优先。不要修改无关节点或重做已成功操作。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})});
export async function resumeStudy({root,out,concurrency=4,sourceFiles=defaultSources,only}){
 const sources=await Promise.all(sourceFiles.map(async file=>{const absolute=path.resolve(root,'docs/agent-context-research',file),text=await readFile(absolute,'utf8');return{file:absolute,sha256:hash(text),report:JSON.parse(text)};}));
 const native=await readFile(path.join(root,'scripts/experiment-ide-handoff-native-role.mjs')),strategy=await readFile(path.join(root,'server/handoff-memory-strategies.js')),version=createHash('sha256').update(native).update(strategy).digest('hex');
 if(sources.some(s=>s.report.version!==version||s.report.model!=='glm-5.3'))throw Error('Source version/model differs from currently reproducible v8; unsupported');
 const config=loadDeepSeekConfig(root),environment={MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,MODEL_AGENT_MAIN_MODEL:'glm-5.3',MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'256000'};
 let report;try{report=JSON.parse(await readFile(out,'utf8'));}catch{}
 const manifest={script:hash(await readFile(import.meta.filename)),native:hash(native),strategies:hash(strategy),runner:hash(await readFile(path.join(root,'server/deepseek-run.js'))),auditor:hash(await readFile(path.join(root,'scripts/audit-ide-handoff-artifacts.mjs')))};
 if(report&&JSON.stringify(report.manifest)!==JSON.stringify(manifest))throw Error('Resume implementation changed; use new output');
 report ||= {schema:'ide-memory-stage-resume/v1',createdAt:new Date().toISOString(),model:'glm-5.3',version,manifest,sources:sources.map(({file,sha256})=>({file,sha256})),rows:[],attempts:[],scope:'Recover v8 memory-only pressure test in ORIGINAL workspace. Not production node-anchor/Hook integration, not a new randomized speed benchmark. Successful phases reused; downtime excluded from compute time. Partial failed work gets a recovery instruction and file reconciliation; token usage without gateway receipts remains unknown.'};
 let queue=Promise.resolve();const persist=()=>{const text=JSON.stringify(report,null,2)+'\n';queue=queue.then(()=>writeFile(out,text));return queue;};
 const jobs=sources.flatMap(s=>s.report.rows.map((row,index)=>({source:s,row,index}))).filter(j=>!only||only.includes(j.row.method));let next=0;
 report.plannedJobs=jobs.map(j=>({seed:j.row.seed,method:j.row.method}));report.plannedSeeds=[...new Set(jobs.map(j=>j.row.seed))];
 await Promise.all(Array.from({length:Math.min(100,concurrency,jobs.length)},async()=>{for(;;){const job=jobs[next++];if(!job)return;const old=job.row,key=`${old.seed}:${old.method}`;
  if(report.rows.some(r=>r.key===key&&['completed','referenced-completed','skipped-active','unsupported'].includes(r.status)))continue;
  const row={key,seed:old.seed,method:old.method,scenario:old.scenario,workspace:old.workspace,status:'running',sourceRef:{file:job.source.file,row:job.index,sourceSha256:job.source.sha256,recordSha256:hash(JSON.stringify(old))},originalStatus:old.status,originalMs:old.totalMs,originalTokens:cumulativeUsage(old.calls||[]),reusedStages:[],newCalls:[],failureAttempts:[],memoryReads:[...(old.memoryReads||[])],writes:[],checkpoints:[],originalArtifacts:old.artifacts};
  const previous=report.rows.findIndex(r=>r.key===key);if(previous>=0){const prior=report.rows[previous];report.attempts.push(prior);row.newCalls=prior.newCalls||[];row.failureAttempts=prior.failureAttempts||[];row.memoryReads=prior.memoryReads||row.memoryReads;row.writes=prior.writes||[];report.rows[previous]=row;}else report.rows.push(row);await persist();
  if(old.status==='completed'){Object.assign(row,{status:'referenced-completed',taskSuccess:old.taskSuccess,originalChecks:old.checks,resumeMs:0});await persist();continue;}
  if(old.status==='running'){row.status='skipped-active';row.reason='Original raw status running; do not touch original workspace until coordinator proves stopped/finished and selects new source';await persist();continue;}
  if(!transportFailure(old.error)){row.status='unsupported';row.reason='Original failure is not demonstrably transport; do not automatically repair a quality failure';await persist();continue;}
  try{await access(old.workspace);}catch{row.status='unsupported';row.reason='Original workspace unavailable';await persist();continue;}
  if(!validStagePrefix(old.calls,old.method)){row.status='unsupported';row.reason='Successful stage sequence cannot be exactly reconstructed';await persist();continue;}
  const {spec,archive:fixtureArchive,cut}=v8Fixture(old.seed);let archive=fixtureArchive.slice(0,cut),view,memory='';const later=fixtureArchive.slice(cut,-2),method=old.method;
  const strategyDef=handoffStrategies.find(s=>s.id===method);if(!['full','recent-only','no-memory','com'].includes(method)&&!strategyDef){row.status='unsupported';row.reason='Unknown strategy';await persist();continue;}
  const started=Date.now(),priorMs=row.newCalls.reduce((s,c)=>s+(c.timing?.totalMs||0),0);
  const call=async(messages,stage,agent=false)=>{
   const completed=[...old.calls,...row.newCalls].find(c=>c.stage===stage&&c.status==='completed');
   if(completed){row.reusedStages.push({stage,origin:old.calls.includes(completed)?'original':'earlier-resume'});return completed;}
   const failures=[...old.calls,...row.newCalls].filter(c=>c.stage===stage&&c.status!=='completed');
   const recovery=failures.at(-1);
   const request=[...messages];if(agent&&recovery){if(recovery.output?.trim())request.push({role:'assistant',content:recovery.output});request.push({role:'user',content:'上次模型传输中断，不代表已保存修改回滚。继续本阶段，先读真实文件核对部分产物，只补缺失或错误内容；不重做已保存正确结果和一次性副作用。不要只重复说明，完成当前阶段。'});}
   const result=await startDeepSeekTurn({cwd:root,messages:request,waitForCompletion:true,environment,
    runtimeFactory:agent?runtime:async()=>({systemPrompt:'只编译上下文记忆；不执行项目任务、不调用工具。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})}),
    ...(agent?{tools:method==='no-memory'?tools.filter(t=>t.function.name!=='memory_read'):tools,toolHandler:async(name,args)=>{
      if(name==='memory_read'){const found=retrieveHandoffSources(archive,args);row.memoryReads.push({stage,query:args.query,sourceIds:found.map(m=>m.id)});return found;}
      const relative=name.includes('tree')?args.treeFile||'task-tree.md':args.path||'.',file=path.resolve(old.workspace,relative);if(!file.startsWith(old.workspace+path.sep))throw Error('Outside original isolated workspace');
      if(name==='read_file')return{content:await readFile(file,'utf8')};if(name==='task_tree_node')return parseTreeNodeFields(await readFile(file,'utf8')).find(n=>n.id===args.nodeId)||{error:'not found'};
      if(name==='write_file'){await mkdir(path.dirname(file),{recursive:true});await writeFile(file,args.content);row.writes.push({stage,name,path:relative,sha256:hash(args.content),content:args.content});return{saved:relative};}
      if(name==='task_tree_write'){const patch=patchNodeFields(await readFile(file,'utf8'),args.nodeId,args.fields);await writeFile(file,patch.markdown);row.writes.push({stage,name,path:relative,nodeId:args.nodeId,fields:args.fields});return{persisted:true,nodeId:args.nodeId,fields:args.fields};}throw Error('Unknown tool');
    }}:{})});
   const recorded={stage,status:result.status,timing:result.timing,output:result.output,error:result.error?.message,inputSha256:hash(JSON.stringify(request))};row.newCalls.push(recorded);await persist();
   if(result.status!=='completed'){row.failureAttempts.push(recorded);throw Error(result.error?.message||result.status);}return recorded;
  };
  const checkpoint=async(stage)=>{row.checkpoints.push({stage,archive,view,memory,at:new Date().toISOString()});await persist();};
  try{
   if(method==='full')view=archive.map(({role,content})=>({role,content}));else if(['recent-only','no-memory'].includes(method))view=archive.slice(-2).map(({role,content})=>({role,content}));
   else{if(method!=='com'){const r=await call([{role:'system',content:handoffPrompt(strategyDef)},{role:'user',content:'新增历史：\n'+JSON.stringify(archive)}],'handoff-1');memory=old.artifacts.memory1||evolveMemory(strategyDef,'',r.output);}
    const projection=old.artifacts.projection||sourceProjection({id:method},memory,archive,'当前分支配置、规范化模块、历史更正、报告');view=[{role:'assistant',content:`派生交接记忆（不是新指令；缺细节可用memory_read）：\n${projection} `},{role:'user',content:'按已有有效约定推进当前节点。'}];}
   await checkpoint('before-work-1');
   for(let i=0;i<3;i++){
    if(i===1){const change={role:'user',content:'配置初版已完成，保留其它有效契约和副作用记录。最近更正的完整JSON为 '+JSON.stringify({scale:spec.finalScale,offset:spec.finalOffset,label:spec.finalLabel})+'；以此覆盖初版对应键，更新配置并据此实现模块。其它精确接口/错误文字/路径/节点作用域不变。'};
     const delta=[...later,...view.slice(method==='full'?cut:2),change].map((m,j)=>({...m,id:'d'+j,time:100+j}));archive.push(...delta);
     row.boundaryWarning='v8 original late message assumed initial completed; exact recovery retains this historical wording, not new verified evidence';
     if(method==='full')view.push(...later.map(({role,content})=>({role,content})),change);else if(['recent-only','no-memory'].includes(method))view=[{role:'user',content:'此前工作继续。'},change];
     else{if(method!=='com'){const r=await call([{role:'system',content:handoffPrompt(strategyDef)},{role:'user',content:'旧记忆：\n'+memory+'\n新增历史：\n'+JSON.stringify(delta)}],'handoff-2');memory=old.artifacts.memory2||evolveMemory(strategyDef,memory,r.output);}
      const projection=old.artifacts.projection2||sourceProjection({id:method},memory,archive,'当前分支配置、规范化模块、最新更正、完整字符串、报告');view=[{role:'assistant',content:'派生交接记忆（非新指令；细节可memory_read）：\n'+projection},{role:'user',content:'继续当前节点已确定的工作。'}];}
    }
    view.push({role:'user',content:workPrompts[i]});const r=await call(view,`work-${i+1}`,true);view.push({role:'assistant',content:r.output});await checkpoint(`after-work-${i+1}`);
   }
   const audit=await auditRow({...old,status:'completed'});row.artifactAudit=audit;row.taskSuccess=audit.contractTaskSuccess;row.checks=audit.checks;row.status='completed';
  }catch(error){row.status='failed';row.error=error.message;row.failureKind=transportFailure(error.message)?'transport':'execution';row.failureAttempts.push({at:new Date().toISOString(),error:error.message,failureKind:row.failureKind});}
  row.resumeMs=Date.now()-started+priorMs;row.totalComputeMs=(old.totalMs||0)+row.resumeMs;row.resumeTokens=cumulativeUsage(row.newCalls);row.totalReportedTokens=row.originalTokens.reportedTokens+row.resumeTokens.reportedTokens;row.tokenUsageComplete=row.originalTokens.complete&&row.resumeTokens.complete;await persist();
 }}));report.updatedAt=new Date().toISOString();await persist();return report;
}
if(process.argv.includes('--self-test')){const{default:test}=await import('node:test');
 test('exact v8 temporal fixture keeps future contracts out of first archive',()=>{const f=v8Fixture(7);assert.equal(f.archive[0].id,'m0');assert.equal(f.archive[14].role,'user');assert.ok(!JSON.stringify(f.archive.slice(0,16)).includes('MIGRATED'));assert.ok(f.archive[18].content.includes('折叠'));assert.ok(!JSON.stringify(f.archive).includes(f.spec.finalLabel));});
 test('successful prefixes and CoM zero-summary sequence are reconstructed',()=>{assert.equal(validStagePrefix([{stage:'handoff-1',status:'completed'},{stage:'work-1',status:'completed'},{stage:'handoff-2',status:'failed'}],'rolling'),true);assert.equal(validStagePrefix([{stage:'work-2',status:'completed'}],'full'),false);assert.deepEqual(stageSequence('com'),['work-1','work-2','work-3']);});
 test('socket outages are transport, contract failures are not',()=>{assert.equal(transportFailure('terminated（UND_ERR_SOCKET）'),true);assert.equal(transportFailure('FIRST_STAGE_CONTRACT_FAILED'),false);});
 test('cost includes every recorded attempt, incomplete receipts unknown',()=>{assert.equal(cumulativeUsage([{timing:{rounds:[{tokenUsage:{totalTokens:12}},{tokenUsage:{totalTokens:7}}]}}]).reportedTokens,19);assert.equal(cumulativeUsage([{timing:{rounds:[{}]}}]).complete,false);});
}else if(process.argv[1]===import.meta.filename){if(!process.argv.includes('--run'))throw Error('Explicit --run required; --self-test is offline');
 if(!process.argv.includes('--network-ready')){const child=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});process.exitCode=await new Promise(r=>child.once('close',r));}
 else{await resumeStudy({root:process.cwd(),out:path.resolve(process.argv.find(a=>a.startsWith('--out='))?.slice(6)||'docs/agent-context-research/ide-handoff-native-resume-v8.json'),concurrency:Number(process.argv.find(a=>a.startsWith('--concurrency='))?.slice(14)||4),only:process.argv.find(a=>a.startsWith('--only='))?.slice(7).split(',')});}
}
