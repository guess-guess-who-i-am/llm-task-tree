// Same tasks, model, public interfaces and final-output verifier; only task
// ownership differs. This launches isolated production HTTP IDEs, never a
// fixture model. Provider credentials stay in the existing private config path.
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {suites,verifyFixture,benchmarkPartition,freezeBenchmarkConnection,shouldBlockBenchmark} from './benchmark-node-granularity.mjs';
import {accountParallelTokens,collectParallelTurnTimings} from './parallel-token-accounting.mjs';
import {localNetworkEnvironment} from '../llm-task-tree-kit/server/network-environment.js';
import {runtimeRevision} from '../llm-task-tree-kit/server/runtime-revision.js';

const source=path.resolve(import.meta.dirname,'..');
const runtimeIndex=process.argv.indexOf('--runtime');
const kit=runtimeIndex<0?path.join(source,'llm-task-tree-kit'):path.resolve(process.argv[runtimeIndex+1]);
const run=promisify(execFile);
const choices=['single','flat','recursive','automatic','planned2','planned4'];
export function strategyInstruction(specs,strategy){
  if(!choices.includes(strategy))throw Error('未知实验策略');
  const scope='只负责分配的模块，模块互不调用。不重做父任务，不改变接口，完成后回写自己的执行节点。';
  if(strategy==='single')return '本次是单Agent对照：自己批量完成全部模块，不调用task_tree_plan_execute或task_tree_split_work。允许同轮工具批量调用、同命令写多个文件，不人为串行工具。';
  if(strategy==='automatic')return '本次由生产分工策略自主选择单人或并行，以及人数和递归；不预设人数。目标是相同质量下完整交付更快，避免无收益微任务及重复调查。';
  if(strategy.startsWith('planned')){
    const width=Number(strategy.slice(7));
    return `本次比较${width}名业务执行者：修改代码前在当前轮直接用task_tree_plan_execute派发${width}项无依赖任务，不另开Planner请求。先估每个模块实现和必要验证的相对工作量，最长项先放入不同包，再把短项补入预计最轻包；不得按编号取余或按文件数均分。各包workEstimate写清工作项、相对负载和理由，估计不冒充实测。各支本次不再拆分，仅为控制实验；生产递归能力不改变。${scope}\n原始接口已完整保存于requirements/part0.md至part${specs.length-1}.md；派工只写负责的模块索引、输入文件与完成依据，不重新抄写接口。各支批量读取自己的需求并直接实现和测试，宿主同步执行记录；生产流程确需的业务树综合结论保留并计入端到端成本，不把内部汇总数量当业务验收阻断。\n${specs.join('\n')}\n全部业务成果自动合入后由宿主独立验收；工具返回后不重复实现。`;
  }
  const leaves=benchmarkPartition(specs.length,4).map(ids=>ids.map(i=>specs[i]));
  if(strategy==='flat')return `本次控制为扁平四执行者：修改文件前调用task_tree_plan_execute，提交下面四项无依赖任务，不另开Planner请求。各叶子本次不再拆分（控制实验，不改生产能力）。${scope}\n${leaves.map((lines,i)=>`任务leaf${i}：${scope}\n${lines.join('\n')}`).join('\n')}\n工具返回后只交付真实结论，不重做已合入模块。`;
  return `本次控制为递归两级：第一轮调用task_tree_plan_execute提交两个独立父分支group0与group1；父分支分别负责下面两项叶子任务。父分支收到后直接调用task_tree_split_work提交自己的两项任务，不先自己实现，不调用本地比较器或另开Planner请求。四个叶子不再拆分。${scope}\n${[0,1].map(group=>`group${group}拥有：\n${[group*2,group*2+1].map(i=>`叶子leaf${i}：${scope}\n${leaves[i].join('\n')}`).join('\n')}`).join('\n')}\n父分支交棒后结束，实际整合与最后验收由宿主完成；不要给已结束的父遗留工作。`;
}

export function observedStrategy(run,parallel){
  const jobs=parallel?.jobs||run?.parallel?.jobs||[];
  const business=jobs.filter(j=>j.deliveryRole!=='source-tree-summary');
  const byId=new Map(business.map(j=>[j.taskId,j]));
  const depth=j=>{let n=1;const seen=new Set();while(j.parentTaskId&&byId.has(j.parentTaskId)&&!seen.has(j.parentTaskId)){seen.add(j.parentTaskId);j=byId.get(j.parentTaskId);n++;}return n;};
  return {allBusinessJobs:business.length||1,leaves:business.length?business.filter(j=>!j.splitChildren?.length).length:1,
    delegated:business.filter(j=>j.splitChildren?.length).length,maxDepth:Math.max(1,...business.map(depth))};
}

export function experimentPrompt(specs,strategy){
  // Controlled ownership already embeds every interface in its assigned job;
  // replaying the whole list beforehand would penalize split conditions twice.
  return ['完成全部八个独立模块，不改变输入。相同模块接口适用于所有策略；禁止只交报告。',
    ...(['single','automatic'].includes(strategy)?[specs.join('\n')]:[]),strategyInstruction(specs,strategy)].join('\n');
}

const option=(key,fallback)=>process.argv.includes(key)?process.argv[process.argv.indexOf(key)+1]:fallback;
if(import.meta.url===pathToFileURL(path.resolve(process.argv[1]||'')).href){
  const output=path.resolve(option('--output','docs/delegation-followup-20261113/strategies.json'));
  const families=option('--families','small,complex').split(','),strategies=option('--strategies',choices.join(',')).split(',');
  const concurrency=Number(option('--concurrency','2')),repeats=Number(option('--repeats','1')),model='gpt-6.1-sol';
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>10||!Number.isInteger(repeats)||repeats<1)throw Error('无效实验并发或重复次数');
  if(families.some(f=>!suites[f])||strategies.some(s=>!choices.includes(s)))throw Error('无效任务族或策略');
  await mkdir(path.dirname(output),{recursive:true});
  const treatmentFiles=['server/execution-allocation.js','server/execution-partition.js','server/parallel-branch-tree.js','server/direct-node-workspace.js','server/adaptive-node-execution.js','server/codex-coordinator.js','server/parallel-worktree.js','server/provider-circuit.js','server/deepseek-run.js','server/deepseek-context.js','server/node-completion-review.js','server/execution-supervision.js','server/runtime-revision.js'];
  const hashes=Object.fromEntries(await Promise.all(treatmentFiles.map(async f=>[f,createHash('sha256').update(await readFile(path.join(kit,f))).digest('hex')])));
  const harnessHashes=Object.fromEntries(await Promise.all(['benchmark-delegation-strategies.mjs','benchmark-node-granularity.mjs'].map(async file=>[file,createHash('sha256').update(await readFile(path.join(import.meta.dirname,file))).digest('hex')])));
  const design={model,families,strategies,repeats,concurrency,hashes,harnessHashes,evaluationVersion:'allocation-common-numerics-v2',entry:'canonical shared Kit production HTTP node run',quality:'same final-output examples, hidden input mutations, invalid boundaries and input immutability',limitation:'exploratory co-loaded cases, not universal optimality or isolated gateway performance'};
  let evidence;try{evidence=JSON.parse(await readFile(output,'utf8'));if(JSON.stringify(evidence.design)!==JSON.stringify(design))throw Error('实验条件变化，必须使用新输出；不得混入旧样本');}catch(e){if(e.code!=='ENOENT')throw e;evidence={startedAt:new Date().toISOString(),design,cases:[]};}
  let writes=Promise.resolve();const persist=()=>{const data=JSON.stringify(evidence,null,2)+'\n';writes=writes.then(async()=>{await writeFile(output+'.tmp',data);await rename(output+'.tmp',output);});return writes;};
  const fixtureRoot=path.join(path.dirname(output),'fixtures');await mkdir(fixtureRoot,{recursive:true});
  const network=await localNetworkEnvironment();let halted=false;
  const queue=[];for(let repeat=0;repeat<repeats;repeat++)for(const family of families)for(const strategy of repeat%2?[...strategies].reverse():strategies){
    const id=`${family}-${strategy}-${repeat}`;if(!evidence.cases.some(c=>c.id===id))queue.push({id,family,strategy,repeat});}
  async function execute(config){
    const item={...config,startedAt:new Date().toISOString(),status:'preparing'};evidence.cases.push(item);await persist();
    let child,closed,privateConfig,log='';
    try{
      item.sourceHashes=Object.fromEntries(await Promise.all(treatmentFiles.map(async f=>[f,createHash('sha256').update(await readFile(path.join(kit,f))).digest('hex')])));
      const root=await mkdtemp(path.join(fixtureRoot,config.id+'-'));item.fixture=root;
      await writeFile(path.join(root,'.task-tree-internal-project'),'Isolated delegation comparison.\n');await mkdir(path.join(root,'lib'));
      await writeFile(path.join(root,'AGENTS.md'),'# 隔离实验\n只操作本实验项目及自己执行节点。接口完整写在当前消息，不访问其它工程或凭据。保留全局Hook和适用方法；不新增依赖或不必要文档。\n');
      await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 完整八模块交付\n- Problem: 按同一接口实现八模块并保持正确。\n## BENCH - 实验任务\n- Problem: 实现本轮全部指定模块。\n- Metrics: 全部模块、隐藏输入和错误边界通过，输入不变。\n- NextIdea: 实现并验证全部模块。\n# GraphState\n- Current: BENCH\n- Next: BENCH\n# Edges\n');
      await run('git',['init','-q'],{cwd:root});
      privateConfig=await mkdtemp(path.join(os.tmpdir(),'delegation-connection-'));
      const frozen=await freezeBenchmarkConnection(privateConfig,{model});item.connection=frozen.public;
      child=spawn(process.execPath,[path.join(kit,'server.js')],{cwd:kit,env:{...network,...frozen.environment,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',TASK_TREE_QUALITY_MODE:'advisory',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'270000'},stdio:['ignore','pipe','pipe']});
      closed=new Promise(resolve=>child.once('exit',(code,signal)=>{item.serverExit={code,signal};resolve();}));
      child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
      const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('实验IDE未能启动')),20000);child.stdout.on('data',b=>{const match=String(b).match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('exit',()=>{clearTimeout(timer);reject(Error('实验IDE提前退出'));});});item.base=base;
      const project=await(await fetch(base+'/api/project')).json();
      item.servingRuntime={pid:project.pid,revision:project.runtimeRevision,expectedRevision:await runtimeRevision(kit)};
      if(project.root!==root||item.servingRuntime.revision!==item.servingRuntime.expectedRevision)throw Error('实验服务工作区或实际加载版本不一致，未启动模型');
      const specs=suites[config.family].map(([spec,examples],i)=>`${i}. lib/part${i}.mjs默认导出同步单参数函数。${spec}。例子=${JSON.stringify(examples)}。`);
      await mkdir(path.join(root,'requirements'));
      await Promise.all(specs.map((spec,i)=>writeFile(path.join(root,'requirements',`part${i}.md`),spec+'\n')));
      const prompt=experimentPrompt(specs,config.strategy);
      const start=Date.now();item.workStartedAt=new Date(start).toISOString();
      const response=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({nodeId:'BENCH',treeId:'method',progress:true,prompt})});
      const accepted=await response.json();if(!response.ok)throw Error(accepted.error);item.runId=accepted.id;await persist();
      for(;;){
        const response=await fetch(base+'/api/codex/run/'+item.runId);if(!response.ok)throw Error(`实验状态读取HTTP${response.status}`);
        item.run=(await response.json()).run;item.status=item.run.status;
        if(item.run.parallel?.id)item.parallelRun=(await(await fetch(base+'/api/codex/parallel/'+item.run.parallel.id)).json()).run;
        item.lastObservedAt=new Date().toISOString();await persist();
        if(['completed','failed','stopped','blocked','paused'].includes(item.status))break;
        await new Promise(resolve=>setTimeout(resolve,2500));
      }
      item.wallMs=Date.now()-start;item.observed=observedStrategy(item.run,item.parallelRun);
      item.tokens=accountParallelTokens(item.run,item.parallelRun);item.quality=await verifyFixture(root,config.family);
      item.models=[...new Set(collectParallelTurnTimings(item.run,item.parallelRun).flatMap(({timing})=>[...(timing.rounds||[]),...(timing.summaryRequests||[])]).map(r=>r.model).filter(Boolean))];
      item.modeMatched=config.strategy==='automatic'||(config.strategy==='single'?item.observed.allBusinessJobs===1:config.strategy.startsWith('planned')?item.observed.leaves===Number(config.strategy.slice(7))&&item.observed.delegated===0:config.strategy==='flat'?item.observed.leaves===4&&item.observed.delegated===0:item.observed.leaves===4&&item.observed.delegated===2&&item.observed.maxDepth===2);
      item.eligible=item.status==='completed'&&item.quality.ok&&item.modeMatched&&item.models.length===1&&item.models[0]===model;
      if(shouldBlockBenchmark(item.run)){halted=true;evidence.blocked={at:new Date().toISOString(),reason:'实际模型请求故障；保留结果，不继续派发新付费样本'};}
      console.log(JSON.stringify({id:item.id,status:item.status,seconds:item.wallMs/1000,quality:item.quality.passed,observed:item.observed,eligible:item.eligible,tokens:item.tokens.totalTokens}));
    }catch(e){item.error=e.message;item.status='failed';console.log(JSON.stringify({id:item.id,error:e.message}));}
    finally{
      item.sourceUnchanged=(await Promise.all(treatmentFiles.map(async f=>createHash('sha256').update(await readFile(path.join(kit,f))).digest('hex')===item.sourceHashes?.[f]))).every(Boolean);
      item.finishedAt=new Date().toISOString();await persist();
      if(child){child.kill('SIGTERM');await closed;}
      if(privateConfig)await rm(privateConfig,{recursive:true,force:true});
      if(item.fixture)await writeFile(path.join(item.fixture,'benchmark-server.log'),log);
    }
  }
  await Promise.all(Array.from({length:concurrency},async()=>{while(queue.length&&!halted)await execute(queue.shift());}));
  evidence.finishedAt=new Date().toISOString();evidence.skippedDependencyConsumers=queue;
  evidence.sourceUnchanged=(await Promise.all(treatmentFiles.map(async f=>createHash('sha256').update(await readFile(path.join(kit,f))).digest('hex')===hashes[f]))).every(Boolean);
  await persist();console.log(JSON.stringify({output,cases:evidence.cases.length,eligible:evidence.cases.filter(c=>c.eligible).length,sourceUnchanged:evidence.sourceUnchanged}));
}
