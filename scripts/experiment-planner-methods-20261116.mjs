// Small, predeclared planner-only method ablation. Never edits the business IDE.
import {mkdir,mkdtemp,readdir,readFile,writeFile,rm,symlink} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {localNetworkEnvironment} from '../llm-task-tree-kit/server/network-environment.js';

const root=path.resolve(import.meta.dirname,'..');
const output=path.join(root,'docs/planner-methods-20261116');
const digest=b=>createHash('sha256').update(b).digest('hex');
const tree='# LLM Task Graph\n## ROOT - 完成本轮真实剩余成果\n- Problem: 按最新任务交付可用成果，不重复已完成工作。\n- Approach: 按真实依赖与工作量安排。\n- Metrics: 要求完整，功能可用。\n## BENCH - 当前规划\n- Problem: 规划本轮任务。\n- NextIdea: 根据本轮需求提交计划。\n# GraphState\n- Current: BENCH\n- Next: BENCH\n# Edges\n';
export const methods={
 baseline:'',
 team:'补充工作项契约方法：每个交付任务有唯一执行者和明确范围，说明实际输入、可用的最终输出、完成依据和交接对象。已有输入直接复用；只因消费尚未产生的结果才等待。交接和状态由原执行任务及宿主记录，不额外设管理、汇总或重复检查岗位。',
 adaptive:'补充工作项契约方法：每个交付任务有唯一执行者和明确范围，说明实际输入、可用的最终输出、完成依据和交接对象。已有输入直接复用；只因消费尚未产生的结果才等待。交接和状态由原执行任务及宿主记录，不额外设管理、汇总或重复检查岗位。\n补充动态剩余范围方法：这是当前证据下的一次规划，不要求首次穷尽整棵树。执行后若发现新的独立且工作量足够的成果，可再次拆分当前分支的未完成范围；已完成成果只复用不重做，父任务继续负责必要接入，交棒不成为额外待交付任务。多个小操作批量由一人做；把复杂独立成果分开并保留真实依赖，只有能缩短关键路径的并行才值得增加执行者。'
};
const prefix='仅规划，不执行。coverage 的 goal 用下述需求 ID，每个 ID 必须由一个实际交付任务负责；其 instruction 或 acceptanceCriteria 也要保留同一 ID。不要把已完成项重新派发。所有接口与路径已确定，不能另改接口。';
export const tasks=[
 {id:'batch',ids:Array.from({length:8},(_,i)=>`B${i}`),dependencies:[],tiny:true,
 text:prefix+'\n这是已有成熟库的一次小修改，各项都是几行代码和已有测试中的边界补充，允许同轮批量读写，不能人为拆成一函数一个人。统一入口 lib/strings.mjs 已存在，输入不变。'+[
 'B0 trim 两端空白；B1 小写；B2 大写；B3 连续空白压成一个空格；',
 'B4 slug 保留字母数字并以短横连接；B5 camelCase；B6 f([s,n]) 按 Unicode 码点截取；B7 统计非空行。',
 '各项保留已有默认导出接口并补必要错误边界，交付修改后的 lib/strings.mjs 和原 test/strings.test.mjs。无新输入、无上游依赖、无需单独研究报告。'
 ].join('\n')},
 {id:'shared',ids:Array.from({length:7},(_,i)=>`S${i}`),dependencies:Array.from({length:6},(_,i)=>['S0',`S${i+1}`]),
 paths:Object.fromEntries(Array.from({length:7},(_,i)=>[`S${i}`,i?'lib/feature'+i+'.mjs':'data/shared.json'])),
 text:prefix+'\n六个完整独立功能需要同一个尚不存在的规范化数据文件。需求接口资料都已提供在 requirements/ 下，生成数据的规则也齐全，不需要用户补充。\nS0 从已存在的 inputs/source.json 规范化生成 data/shared.json。\nS1 实现稳定去重；S2 实现区间合并；S3 实现拓扑排序；S4 实现带过期时间 LRU；S5 实现带引号换行的 CSV 解析；S6 实现非负权最短路径。S1 至 S6 是完整功能，各有正常、错误、边界情况，代码分别为 lib/feature1.mjs 至 lib/feature6.mjs，测试分别为 test/feature1.test.mjs 至 test/feature6.test.mjs。这六项都读取 data/shared.json 作为配置，在 S0 完成后即可独立完成，互不调用也不消费对方结果。入口自动发现模块，不存在额外集成工作。不要每支重建公共数据。'},
 {id:'rediscover',ids:['D1','D2','D3','D4'],completed:['D0','DOLD'],dependencies:[['D1','D4'],['D2','D4'],['D3','D4']],
 paths:{D1:'lib/recruitment.mjs',D2:'lib/pharmacy.mjs',D3:'lib/quality.mjs',D4:'app/routes.mjs'},
 text:prefix+'\n当前是父分支执行后的再次规划，不是初始项目规划。已完成 D0：公共接口与 schema 已在 contracts/ctms.json 合入；已完成 DOLD：基础登录与项目列表已通过验证，两者不得重做。当前父分支起初只有一个粗任务，但实际接口调查已发现三项互相独立、各有较完整业务与测试的剩余交付，必要上下文如下，不能只原样把父任务再转派。\nD1 在 lib/recruitment.mjs 实现动态入组月报：按中心及月份聚合、处理退出与重复病例、可用 CSV 导出；D2 在 lib/pharmacy.mjs 实现跨项目药房库存：批次效期、发药与退药、禁止负库存；D3 在 lib/quality.mjs 实现质疑闭环：创建、回复、复核关闭、角色可见范围。三项均消费已有 contracts/ctms.json，互不依赖，分别补本模块必要业务测试。\nD4 在 app/routes.mjs 接入上述三个实际导出模块并验证用户能够从现有 CTMS 入口完成三条业务路径，消费 D1、D2、D3 的实际模块结果；父分支可保留这项实质接入工作。不要新设只聊天的监督、汇总或重复终验任务。'
 }
];

// Structural proxy rules are frozen before paid calls. They do not certify code.
export function evaluatePlan(task,plan){
 const issues=[];const jobs=plan?.jobs||[];const byId=new Map(jobs.map(j=>[j.taskId,j]));
 const owners=new Map(task.ids.map(id=>[id,[]]));
 for(const c of plan?.coverage||[]){
  const id=String(c.goal).trim();if(owners.has(id))owners.get(id).push(...(c.taskIds||[]));
  else issues.push(`unexpected-goal:${id}`);
 }
 const owner=id=>owners.get(id)?.[0];
 const fullCoverage=task.ids.every(id=>owners.get(id)?.length===1&&byId.has(owner(id)));
 if(!fullCoverage)issues.push('missing-or-duplicated-coverage');
 const seen=new Set();for(const j of jobs){if(seen.has(j.taskId))issues.push('duplicate-task-id');seen.add(j.taskId);}
 const reachable=(from,to,visited=new Set())=>{
  if(from===to)return true;if(visited.has(to))return false;visited.add(to);
  return (byId.get(to)?.dependsOn||[]).some(d=>reachable(from,d,visited));
 };
 const required=task.dependencies.every(([a,b])=>owner(a)&&owner(b)&&reachable(owner(a),owner(b)));
 const allowed=(a,b)=>task.dependencies.some(([ra,rb])=>owner(ra)===a&&owner(rb)===b);
 const validDependencies=jobs.every(j=>(j.dependsOn||[]).every(d=>byId.has(d)&&d!==j.taskId&&allowed(d,j.taskId)))
  &&jobs.every(j=>!(j.dependsOn||[]).some(d=>reachable(j.taskId,d)));
 const noEmptyOwners=jobs.every(j=>[...owners.values()].some(ids=>ids.includes(j.taskId)));
 const noMicroSplit=!task.tiny||jobs.length===1;
 const named=task.ids.every(id=>{const j=byId.get(owner(id));return j&&[j.instruction,...(j.acceptanceCriteria||[])].join('\n').includes(id);});
 const contracts=named&&jobs.every(j=>j.instruction&&j.acceptanceCriteria?.length&&j.deliverables?.length);
 const reuse=!(task.completed||[]).some(id=>(plan.coverage||[]).some(c=>c.goal===id));
 const independent=task.id==='shared'?new Set(task.ids.slice(1).map(owner)).size>=2:
  task.id==='rediscover'?new Set(['D1','D2','D3'].map(owner)).size>=2:true;
 const checks={coverage:fullCoverage,dependencies:required&&validDependencies,workOnly:noEmptyOwners,
  granularity:noMicroSplit&&independent,contract:contracts,reuse};
 for(const [k,v] of Object.entries(checks))if(!v)issues.push(k);
 return {checks,passed:Object.values(checks).every(Boolean),passedChecks:Object.values(checks).filter(Boolean).length,
  jobs:jobs.length,edges:jobs.reduce((n,j)=>n+(j.dependsOn?.length||0),0),issues};
}

function good(task,group=false){
 const ids=task.ids;const grouped=group?[ids]:ids.map(id=>[id]);
 const jobs=grouped.map((members,i)=>({taskId:'j'+i,nodeId:'BENCH',title:members.join(','),instruction:members.join(' '),writeSet:[],dependsOn:[],
  inputPaths:[],deliverables:[{path:task.paths?.[members[0]]||'lib/strings.mjs',mode:'update'}],acceptanceCriteria:[members.join(' ')+' 功能可用']}));
 const o=id=>jobs[group?0:ids.indexOf(id)];
 for(const [a,b]of task.dependencies)if(o(a)!==o(b)&&!o(b).dependsOn.includes(o(a).taskId))o(b).dependsOn.push(o(a).taskId);
 return {summary:'fixture',coverage:ids.map(id=>({goal:id,taskIds:[o(id).taskId]})),jobs};
}
export function calibrate(){
 const cases=[];const check=(name,task,p,expected)=>{const result=evaluatePlan(task,p);assert.equal(result.passed,expected,name);cases.push({name,expected,result});};
 check('batch-one-owner',tasks[0],good(tasks[0],true),true);
 check('batch-micro-split',tasks[0],good(tasks[0]),false);
 check('shared-real-fanout',tasks[1],good(tasks[1]),true);
 const missing=good(tasks[1]);missing.coverage.pop();check('missing-goal',tasks[1],missing,false);
 const fake=good(tasks[1]);fake.jobs[2].dependsOn.push(fake.jobs[1].taskId);check('false-consumer-chain',tasks[1],fake,false);
 const edge=good(tasks[1]);edge.jobs[1].dependsOn=[];check('missing-real-input-edge',tasks[1],edge,false);
 const duplicate=good(tasks[1]);duplicate.coverage[0].taskIds.push('j1');check('duplicate-ownership',tasks[1],duplicate,false);
 const cycle=good(tasks[1]);cycle.jobs[0].dependsOn=['j1'];check('cycle',tasks[1],cycle,false);
 check('remaining-fanout-and-integration',tasks[2],good(tasks[2]),true);
 const redo=good(tasks[2]);redo.coverage.push({goal:'DOLD',taskIds:['j0']});check('redo-completed',tasks[2],redo,false);
 const empty=good(tasks[2]);empty.jobs.push({...empty.jobs[0],taskId:'manager',instruction:'监督'});check('empty-management-role',tasks[2],empty,false);
 const handoff=good(tasks[2]);delete handoff.jobs[0].acceptanceCriteria;check('missing-contract',tasks[2],handoff,false);
 return {status:'passed',cases,limitations:['These rules check declared coverage and dependency semantics, not actual execution or free-text intent; manual blinded review remains separate.']};
}

async function write(name,data){await writeFile(path.join(output,name),typeof data==='string'?data:JSON.stringify(data,null,2)+'\n');}
async function snapshot(directory){
 const source=path.join(root,'llm-task-tree-kit');const files=[];
 async function visit(rel){for(const entry of await readdir(path.join(source,rel),{withFileTypes:true})){
  const file=path.join(rel,entry.name);if(entry.isDirectory())await visit(file);
  else if(entry.isFile()&&!entry.name.endsWith('.test.js'))files.push({file,bytes:await readFile(path.join(source,file))});
 }}
 await visit('server');await visit('scripts');await visit('public');files.push({file:'package.json',bytes:await readFile(path.join(source,'package.json'))});
 for(const name of ['benchmark-node-granularity.mjs','parallel-token-accounting.mjs'])files.push({file:'scripts/'+name,bytes:await readFile(path.join(root,'scripts',name))});
 for(const f of files){await mkdir(path.dirname(path.join(directory,f.file)),{recursive:true});await writeFile(path.join(directory,f.file),f.bytes);}
 await symlink(path.join(source,'node_modules'),path.join(directory,'node_modules'));
 return Object.fromEntries(files.map(f=>[f.file,digest(f.bytes)]));
}

async function main(){
 await mkdir(output,{recursive:true});
 const calibration=calibrate();await write('calibration.json',calibration);
 if(!process.argv.includes('--run')){console.log('12 offline calibration cases passed; no model calls.');return;}
 try{await readFile(path.join(output,'results.json'));throw Error('results.json already exists; no duplicate paid run');}catch(e){if(e.code!=='ENOENT')throw e;}
 if(!process.env.PLANNER_EXPERIMENT_NETWORK_READY){
  const network=await localNetworkEnvironment();
  const child=spawn(process.execPath,[process.argv[1],...process.argv.slice(2)],{stdio:'inherit',env:{...network,PLANNER_EXPERIMENT_NETWORK_READY:'1'}});
  process.exitCode=await new Promise(resolve=>child.once('exit',code=>resolve(code??1)));return;
 }
 const temp=await mkdtemp(path.join(tmpdir(),'planner-methods-'));let frozen;
 try{
  const hashes=await snapshot(temp);
  const [{buildPlannerPrompt},{startDeepSeekTurn},{freezeBenchmarkConnection},{JOB_DELIVERY_PROPERTIES},accounting]=await Promise.all([
   import(pathToFileURL(path.join(temp,'server/codex-coordinator.js'))),import(pathToFileURL(path.join(temp,'server/deepseek-run.js'))),
   import(pathToFileURL(path.join(temp,'scripts/benchmark-node-granularity.mjs'))),import(pathToFileURL(path.join(temp,'server/execution-coordination.js'))),
   import(pathToFileURL(path.join(temp,'scripts/parallel-token-accounting.mjs')))
  ]);
  const code=await readFile(path.join(temp,'server/codex-coordinator.js'),'utf8');
  const schemaText=code.slice(code.indexOf('const PLANNER_OUTPUT_SCHEMA = '),code.indexOf('const BRANCH_OUTPUT_SCHEMA = '));
  const schema=Function('JOB_DELIVERY_PROPERTIES',schemaText+';return PLANNER_OUTPUT_SCHEMA;')(JOB_DELIVERY_PROPERTIES);
  frozen=await freezeBenchmarkConnection(temp,{model:'gpt-6.1-sol'});
  assert.equal(frozen.public.model,'gpt-6.1-sol');
  const order=[];for(let repeat=0;repeat<2;repeat++)for(let t=0;t<tasks.length;t++){
   const names=Object.keys(methods),rotation=(repeat+t)%names.length;
   for(let m=0;m<names.length;m++)order.push({task:tasks[t].id,method:names[(m+rotation)%names.length],repeat});
  }
  const design={version:1,frozenAt:new Date().toISOString(),model:'gpt-6.1-sol',temperature:0.2,repeats:2,concurrency:3,
   tasks,methods,order,sourceHashes:hashes,harnessSha256:digest(await readFile(process.argv[1])),schema,
   source:'Real buildPlannerPrompt/startDeepSeekTurn frozen before all arms; runtime deliberately has no business tools or Hooks. Same production structured submission schema.',
   metrics:['six predeclared structural checks','wall seconds','request token usage','logical rounds and API attempts','parser errors and provider failures'],
   limitation:'Planner-only exploratory method screening. Two repeats per cell cannot establish statistical superiority, optimal worker counts, actual child execution, or full-task speedup. Current production baseline already includes many team and recursive methods.',
   sourceTasks:'Adapted from existing eight-module benchmark and CTMS requirement themes. These are author-declared tasks, not hidden benchmark ground truth.'};
  await write('design.json',design);await write('source-manifest.json',hashes);
  const results={startedAt:new Date().toISOString(),model:frozen.public.model,designSha256:digest(JSON.stringify(design)),cases:[]};
  let next=0,halted=false,writes=Promise.resolve();
  const persist=()=>{const data=JSON.stringify(results,null,2)+'\n';writes=writes.then(()=>write('results.json',data));return writes;};
  async function worker(){while(!halted&&next<order.length){
   const item={...order[next++],status:'running',startedAt:new Date().toISOString()};results.cases.push(item);await persist();
   const task=tasks.find(t=>t.id===item.task),cwd=path.join(temp,'cases',`${item.task}-${item.method}-${item.repeat}`);await mkdir(cwd,{recursive:true});
   const prompt=buildPlannerPrompt(tree,task.text)+(methods[item.method]?'\n\n'+methods[item.method]:'');
   item.promptSha256=digest(prompt);item.promptBytes=Buffer.byteLength(prompt);
   const started=Date.now();
   const result=await startDeepSeekTurn({cwd,prompt,model:'gpt-6.1-sol',role:'planner',outputSchema:schema,waitForCompletion:true,persistDialogue:false,
    runtimeFactory:async()=>({tools:[],systemPrompt:'你是任务分工规划者，按请求提交可执行的完整分工计划。',skillCount:0,hookSources:[],instructionSources:[],hooks:async()=>({context:'',blocked:false,reports:[]}),close:async()=>{}}),
    environment:{...frozen.environment,TASK_TREE_PROJECT_ROOT:cwd,TASK_TREE_CONTEXT_NODE_ID:'BENCH',TASK_TREE_DIAGNOSTICS_ENABLED:'0'},
    agentCapacityOptions:{socketPath:path.join(temp,'cap.sock'),limit:3},providerCircuitOptions:{directory:path.join(temp,'circuit')},
    onNotification:n=>{if(n.method==='model/request-sent')console.log(`${item.task}/${item.method}/${item.repeat}: model request`);}});
   item.status=result.status;item.wallSeconds=(Date.now()-started)/1000;item.timing=result.timing;
   item.tokens=accounting.accountParallelTokens({timing:result.timing},null);item.rounds=accounting.accountParallelModelRounds({timing:result.timing},null);
   item.actualModels=[...new Set(result.timing?.rounds?.map(r=>r.model).filter(Boolean)||[])];item.zeroCalls=!result.timing?.rounds?.length;
   if(result.structuredOutput){try{item.plan=typeof result.structuredOutput==='string'?JSON.parse(result.structuredOutput):result.structuredOutput;item.evaluation=evaluatePlan(task,item.plan);}catch(e){item.parseError=e.message;}}
   if(result.error)item.error={message:result.error.message,code:result.error.code,stage:result.error.stage};
   if(result.status!=='completed'||item.actualModels.some(m=>m!=='gpt-6.1-sol')){halted=true;results.haltedReason='Provider/runtime failure or model mismatch: no further new paid cases are dispatched; active siblings may finish.';}
   console.log(`${item.task}/${item.method}/${item.repeat}: ${item.status}, ${item.wallSeconds}s, checks=${item.evaluation?.passedChecks??'unknown'}`);await persist();
  }}
  await Promise.all([worker(),worker(),worker()]);results.finishedAt=new Date().toISOString();results.unstarted=order.slice(next);await persist();
  const cells=[];for(const task of tasks)for(const method of Object.keys(methods)){
   const cases=results.cases.filter(c=>c.task===task.id&&c.method===method);const completed=cases.filter(c=>c.status==='completed'&&c.evaluation);
   const mean=key=>completed.length?completed.reduce((n,c)=>n+key(c),0)/completed.length:null;
   cells.push({task:task.id,method,requested:2,observed:cases.length,completed:completed.length,passed:completed.filter(c=>c.evaluation.passed).length,
    meanChecks:mean(c=>c.evaluation.passedChecks),meanWallSeconds:mean(c=>c.wallSeconds),meanTokens:mean(c=>c.tokens.totalTokens),
    meanModelRounds:mean(c=>c.rounds.modelRounds),meanJobs:mean(c=>c.evaluation.jobs)});
  }
  await write('summary.json',{cells,unstarted:results.unstarted,limitations:design.limitation});
  await write('report.zh.md','# Planner 方法小样本对照\n\n'+design.limitation+'\n\n'+cells.map(c=>`- ${c.task} / ${c.method}：已完成 ${c.completed}/2，结构规则全过 ${c.passed}，平均规则分 ${c.meanChecks}，规划耗时 ${c.meanWallSeconds} 秒，token ${c.meanTokens}，模型轮次 ${c.meanModelRounds}，任务数 ${c.meanJobs}。`).join('\n')+'\n\n规则只检查声明的覆盖与依赖，不证明真实代码交付质量。不能把更多任务数直接当作更好，也不能把单次模型网络耗时当作方法提速。原始计划与实际调用计量见 results.json。\n');
 }finally{await rm(temp,{recursive:true,force:true});}
}
if(import.meta.url===pathToFileURL(path.resolve(process.argv[1]||'')).href)await main();
