import {mkdir,mkdtemp,readFile,writeFile,rename,rm,cp,symlink,readdir,stat} from 'node:fs/promises';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {requirements,verify} from './benchmark-recursive-delivery.mjs';
import {freezeBenchmarkConnection,validateBenchmarkModel,shouldBlockBenchmark} from './benchmark-node-granularity.mjs';
import {accountParallelTokens,accountParallelModelRounds,collectParallelTurnTimings} from './parallel-token-accounting.mjs';
import {observedStrategy} from './benchmark-delegation-strategies.mjs';
import {localNetworkEnvironment} from '../llm-task-tree-kit/server/network-environment.js';
import {runtimeRevision} from '../llm-task-tree-kit/server/runtime-revision.js';
import {buildRemoteBundle} from '../llm-task-tree-kit/server/remote-ssh.js';
const source=path.resolve(import.meta.dirname,'..'), kit=path.join(source,'llm-task-tree-kit');
const output=path.join(source,'docs/dynamic-delegation-20261116');
const execute=promisify(execFile),sha=s=>createHash('sha256').update(s).digest('hex');
export const FUSION_GUIDANCE='【融合方法：完整责任与动态剩余工作】接手时直接明确本包最终可用成果、输入、输出接口、必要验证和允许修改范围；负责人对实现及验证一起负责，不只交方案。沿当前目标的最短可用路径先完成真正缺失的功能；与真实结果无关的环境、界面、测试准备可提前并行，只有消费未产生结果的接入步骤等待。执行中读到实际材料、获得新结果或发现新约束改变工作边界时，在同一正常回合重划尚未完成的范围：把可以各自实现并验证的完整功能包交给子Agent，必要接入交明确后继；不额外开规划、监督或协调会话。已完成成果及已有人负责的范围直接复用，不再委派。每次重新分工只描述新增或改变的边界、真实输入路径、结果消费者与完成条件，不复制整段父任务或兄弟上下文；依赖来自实际产物，不能因共享术语或未来需要接线就把当前准备串行化。子Agent遇到新的独立剩余工作同样判断是否值得继续分工；能在相近轮次批量完成的小改动合在一个包，不拆微任务，不设空管理岗，不为了人数或层数递归。不要按工具数量、经过时间、固定人数或固定轮次触发重新规划。判断依据是同等完整质量下是否缩短剩余最长路径，并计入交接、排队、检查、返修成本；不确定时直接利用当前证据推进，不以估算或汇报替代真实交付。';
export const PROMPT='实现一个完整可运行的离线分组报告。四份冻结功能需求在requirements/query.md、aggregate.md、order.md、report.md，每个接口均须保持，所有要求都要完成，不可只写报告。先批量读取需求，必要测试由实际执行者完成，最终验收核对完整用户主流程。本次使用生产自主分工策略。自行判断人数与粒度；允许子Agent继续递归拆分。只拆真实剩余工作，交付最终功能和必要验证，不以Agent数量或层级为目标。';
export function summarizeTimeline(run,parallel,samples,start,end){
 const jobs=parallel?.jobs||[];const events=parallel?.events||[];
 const intervals=jobs.map(job=>{const starts=events.filter(e=>e.type==='worker_started'&&(e.detail||e).taskId===job.taskId).map(e=>Date.parse(e.timestamp||e.at||e.createdAt||''));return {taskId:job.taskId,parentTaskId:job.parentTaskId,dependsOn:job.dependsOn,deliveryRole:job.deliveryRole,status:job.status,startedAt:job.startedAt||null,finishedAt:job.finishedAt||null,eventStartMs:starts.find(Number.isFinite)||null};});
 const rounds=collectParallelTurnTimings(run,parallel).flatMap(t=>(t.timing.rounds||[]).filter(r=>!r.receipt).map(r=>({role:t.role,...r})));
 return {observations:samples,intervals,events:events.filter(e=>/split|ready|worker_started|worker_completed|merge|review|repair|queued|dependency/.test(e.type||'')),rounds,wallMs:end-start,maxObservedRunningWorkers:Math.max(0,...samples.map(s=>s.running)),firstParallelMs:samples.find(s=>s.running>1)?.elapsedMs??null,firstReadyObservationMs:samples.find(s=>s.ready>0)?.elapsedMs??null,lastBusinessCompletionMs:samples.filter(s=>s.businessCompleted>0).at(-1)?.elapsedMs??null,limitation:'ready仅状态明确为ready或无未完成dependsOn的queued/pending任务；不能从轮次猜功能进展。采样5秒，开始/完成事件为更精细依据。'};
}
async function hashes(root){const out={};async function walk(dir){for(const d of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){if(d.name==='node_modules'||d.name.startsWith('.'))continue;const file=path.join(dir,d.name);if(d.isDirectory())await walk(file);else if(d.isFile())out[path.relative(root,file)]=sha(await readFile(file));}}await walk(root);return out;}
async function calibrate(){const root=await mkdtemp(path.join(os.tmpdir(),'dynamic-delegation-verify-')); await mkdir(path.join(root,'lib'));try{const empty=await verify(root);assert.equal(empty.ok,false);for(const name of Object.keys(requirements))await writeFile(path.join(root,'lib',name+'.mjs'),'export default ()=>[];\n');const stubs=await verify(root);assert.equal(stubs.ok,false);assert.equal(stubs.results.filter(r=>r.ok).length,0);return {empty,stubs,realRequirementsHash:sha(JSON.stringify(requirements)),hiddenVerifierHash:sha(await readFile(path.join(source,'scripts/benchmark-recursive-delivery.mjs'))),calibratedAt:new Date().toISOString(),limitation:'基于真实行为、错误边界与输入不变；未将外部隐藏输入交给执行模型。空交付及返回常量均被拒绝。'};}finally{await rm(root,{recursive:true,force:true});}}
async function main(){
 await mkdir(output,{recursive:true});
 if(process.argv.includes('--calibrate')){console.log(JSON.stringify(await calibrate(),null,2));return;}
 if(!process.argv.includes('--run'))throw Error('Use --calibrate or --run');
 const resultFile=path.join(output,'results.json');try{await stat(resultFile);throw Error('已存在实验记录，不允许覆盖/重跑同一ID');}catch(e){if(e.code!=='ENOENT')throw e;}
 const original=await readFile(path.join(kit,'server/execution-allocation.js'),'utf8');
 const bundle=await buildRemoteBundle(kit);const stage=path.join(bundle.temporary,'runtime');
 const snapshots={control:path.join(output,'snapshots/control'),fusion:path.join(output,'snapshots/fusion')};
 for(const snapshot of Object.values(snapshots)){await mkdir(snapshot,{recursive:true});await cp(stage,snapshot,{recursive:true});await symlink(path.join(kit,'node_modules'),path.join(snapshot,'node_modules'),'dir');}
 await rm(bundle.temporary,{recursive:true,force:true});
 assert.equal(await readFile(path.join(snapshots.control,'server/execution-allocation.js'),'utf8'),original);
 const marker="].join('\\n');";assert.ok(original.includes(marker));const variant=original.replace(marker,"] .join('\\n') + '\\n' + "+JSON.stringify(FUSION_GUIDANCE)+';');
 await writeFile(path.join(snapshots.fusion,'server/execution-allocation.js'),variant);
 const controls=await hashes(snapshots.control),fusions=await hashes(snapshots.fusion);const differing=Object.keys(controls).filter(k=>controls[k]!==fusions[k]);assert.deepEqual(differing,['server/execution-allocation.js']);
 const evidence={schema:'dynamic-delegation-pilot/v1',startedAt:new Date().toISOString(),design:{model:'gpt-6.1-sol',sequence:['control-r0','fusion-r0','fusion-r1','control-r1'],caseConcurrency:1,control:'current ALLOCATION_GUIDANCE',treatment:'append 约500字融合方法；无新调度器，无额外固定专家调用',fusionGuidance:FUSION_GUIDANCE,prompt:PROMPT,promptHash:sha(PROMPT),requirementsHash:sha(JSON.stringify(requirements)),runtimeHashes:{control:controls,fusion:fusions},runtimeRevisions:{control:await runtimeRevision(snapshots.control),fusion:await runtimeRevision(snapshots.fusion)},differenceFiles:differing,calibration:await calibrate(),quality:'独立外部隐藏行为verify；完整质量相同后才比较全交付时间；失败和未完整usage保留',order:'AB/BA，4次顺序执行不混入不同任务，不为增加Agent数强制拆分',limitation:'同一小型跨模块任务2次重复的探索性pilot；不能证明普遍显著性或困难任务最佳人数'},cases:[]};
 await writeFile(path.join(output,'protocol.json'),JSON.stringify(evidence.design,null,2)+'\n');
 let writes=Promise.resolve();const persist=()=>{const data=JSON.stringify(evidence,null,2)+'\n';writes=writes.then(async()=>{await writeFile(resultFile+'.tmp',data);await rename(resultFile+'.tmp',resultFile);});return writes;};await persist();
 const network=await localNetworkEnvironment();let halted=false;
 for(const id of evidence.design.sequence){if(halted){evidence.skipped=(evidence.skipped||[]).concat(id);continue;}
 const arm=id.split('-')[0],runtime=snapshots[arm],item={id,arm,status:'preparing',startedAt:new Date().toISOString()};evidence.cases.push(item);await persist();
 let child,closed,credentials,log='',firstUsable=null;const samples=[];
 try{
  const root=await mkdtemp(path.join(output,id+'-'));item.fixture=root;await mkdir(path.join(root,'requirements'));await mkdir(path.join(root,'lib'));
  await writeFile(path.join(root,'.task-tree-internal-project'),'Isolated dynamic delegation comparison\n');
  await writeFile(path.join(root,'AGENTS.md'),'# 隔离实验\n只修改本项目业务实现；保留全局Hook和适用方法；需求文件只读。不访问其它工程或凭据。直接实现并验证，不新增依赖，不做无关文档。\n');
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 可运行的分组报告\n- Problem: 实现冻结接口的完整数据处理报告。\n## BENCH - 实际交付\n- Problem: 完成查询、聚合、排序及报告串接。\n- Metrics: 实际文件、接口和行为全部正确。\n- NextIdea: 实现并验证完整功能。\n# GraphState\n- Current: BENCH\n- Next: BENCH\n# Edges\n');
  await Promise.all(Object.entries(requirements).map(([name,text])=>writeFile(path.join(root,'requirements',name+'.md'),text+'\n')));await execute('git',['init','-q'],{cwd:root});
  credentials=await mkdtemp(path.join(os.tmpdir(),'dynamic-delegation-credentials-'));const frozen=await freezeBenchmarkConnection(credentials,{model:'gpt-6.1-sol'});assert.equal(frozen.public.model,'gpt-6.1-sol');item.connection=frozen.public;
  child=spawn(process.execPath,[path.join(runtime,'server.js')],{cwd:runtime,env:{...network,...frozen.environment,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',TASK_TREE_QUALITY_MODE:'advisory',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'270000'},stdio:['ignore','pipe','pipe']});
  closed=new Promise(resolve=>child.once('exit',(code,signal)=>{item.serverExit={code,signal};resolve();}));child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
  const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('实验服务启动失败')),20000);child.stdout.on('data',b=>{const m=String(b).match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});child.once('error',reject);child.once('exit',()=>reject(Error('服务提前退出')));});item.base=base;
  const project=await(await fetch(base+'/api/project')).json();assert.equal(project.root,root);assert.equal(project.runtimeRevision,evidence.design.runtimeRevisions[arm]);item.servingRuntime={revision:project.runtimeRevision,pid:project.pid};
  const started=Date.now();item.workStartedAt=new Date(started).toISOString();const res=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({nodeId:'BENCH',treeId:'method',progress:true,prompt:PROMPT})});const accepted=await res.json();if(!res.ok)throw Error(accepted.error);item.runId=accepted.id;console.log(JSON.stringify({event:'started',id,base,runId:item.runId,resultFile}));
  for(;;){const response=await fetch(base+'/api/codex/run/'+item.runId);if(!response.ok)throw Error('读取运行失败 '+response.status);item.run=(await response.json()).run;if(item.run.parallel?.id)item.parallelRun=(await(await fetch(base+'/api/codex/parallel/'+item.run.parallel.id)).json()).run;
   const jobs=item.parallelRun?.jobs||[],done=new Set(jobs.filter(j=>['completed','merged','accepted'].includes(j.status)).map(j=>j.taskId));
   const sample={elapsedMs:Date.now()-started,status:item.run.status,parallelStatus:item.parallelRun?.status,running:jobs.filter(j=>j.status==='running').length,ready:jobs.filter(j=>j.status==='ready'||(['queued','pending'].includes(j.status)&&(j.dependsOn||[]).every(d=>done.has(d)))).length,businessCompleted:jobs.filter(j=>j.deliveryRole!=='source-tree-summary'&&done.has(j.taskId)).length,jobs:jobs.map(j=>({id:j.taskId,status:j.status,parent:j.parentTaskId,dependsOn:j.dependsOn})),rounds:accountParallelModelRounds(item.run,item.parallelRun).modelRounds};samples.push(sample);
   if(!firstUsable){try{await stat(path.join(root,'lib/report.mjs'));const checked=await verify(root);if(checked.ok){firstUsable={elapsedMs:Date.now()-started,quality:checked};item.firstUsable=firstUsable;}}catch{}}
   item.status=item.run.status;item.lastObservedAt=new Date().toISOString();item.latest=sample;await persist();
   if(['completed','failed','stopped','blocked','paused'].includes(item.status))break;await new Promise(r=>setTimeout(r,5000));
  }
  item.wallMs=Date.now()-started;item.quality=await verify(root);item.tokens=accountParallelTokens(item.run,item.parallelRun);item.rounds=accountParallelModelRounds(item.run,item.parallelRun);item.observed=observedStrategy(item.run,item.parallelRun);item.model=validateBenchmarkModel(item.run,item.parallelRun,'gpt-6.1-sol');item.providerFailure=shouldBlockBenchmark(item.run)||/HTTP (?:401|402|403|429|502|503|504)|MODEL_PROVIDER_BLOCKED|MODEL_REQUEST_EXHAUSTED/.test(JSON.stringify(item.parallelRun?.error||''));if(item.providerFailure)halted=true;
  item.requirementsUnchanged=(await Promise.all(Object.entries(requirements).map(async([name,text])=>(await readFile(path.join(root,'requirements',name+'.md'),'utf8'))===text+'\n'))).every(Boolean);item.timeline=summarizeTimeline(item.run,item.parallelRun,samples,started,Date.now());await writeFile(path.join(output,id+'-timeline.json'),JSON.stringify(item.timeline,null,2)+'\n');
 }catch(e){item.error=e.stack;item.status='failed';if(/HTTP (?:401|402|403|429|502|503|504)|MODEL_PROVIDER_BLOCKED|MODEL_REQUEST_EXHAUSTED/.test(e.message))halted=true;}
 finally{item.finishedAt=new Date().toISOString();item.snapshotUnchanged=(await runtimeRevision(runtime))===evidence.design.runtimeRevisions[arm];if(child){child.kill('SIGTERM');await closed;}if(credentials)await rm(credentials,{recursive:true,force:true});if(item.fixture)await writeFile(path.join(item.fixture,'benchmark-server.log'),log);await persist();console.log(JSON.stringify({event:'finished',id,status:item.status,wallMs:item.wallMs,quality:item.quality?.ok,rounds:item.rounds?.modelRounds,tokens:item.tokens?.totalTokens,observed:item.observed,error:item.error}));}
 }
 evidence.finishedAt=new Date().toISOString();evidence.haltedForProvider=halted;await persist();
}
if(import.meta.url===pathToFileURL(path.resolve(process.argv[1]||'')).href)await main();
