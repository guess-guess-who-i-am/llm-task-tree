import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rename} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {suites,verifyFixture} from './benchmark-node-granularity.mjs';
import {accountParallelTokens,collectParallelTurnTimings} from './parallel-token-accounting.mjs';
import {summarizeParallel} from './analyze-node-granularity.mjs';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {loadDeepSeekConfig} from '../server/deepseek-run.js';
const source=path.resolve(import.meta.dirname,'..');
const option=(key,fallback)=>process.argv.includes(key)?process.argv[process.argv.indexOf(key)+1]:fallback;
const contextWindow=Number(option('--context-window','64000'));
const repeats=Number(option('--repeats','2'));
const concurrency=Number(option('--concurrency','6'));
const families=option('--families','small,complex').split(',');
const widths=option('--workers','1,4,8').split(',').map(Number);
const allocation=option('--allocation','controlled');
if(!['controlled','automatic'].includes(allocation))throw Error('allocation只能是controlled或automatic');
const model=option('--model',loadDeepSeekConfig(source,{environment:{TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env'}}).model);
if(!families.length||families.some(f=>!suites[f])||new Set(families).size!==families.length)throw Error('families须为不重复的已定义任务族');
if(!widths.length||widths.some(w=>!Number.isSafeInteger(w)||w<1||w>8)||new Set(widths).size!==widths.length)throw Error('workers须为不重复的1至8模块分组数（仅实验条件，不限制生产Worker）');
for(const [name,value] of Object.entries({contextWindow,repeats,concurrency}))if(!Number.isSafeInteger(value)||value<1)throw Error(`${name}必须为正整数`);
const file=path.resolve(option('--output',path.join(source,'docs/tree-history-parallel-20261012.json')));
const env=await localNetworkEnvironment();
const shell=promisify(execFile);
const files=['server.js','server/deepseek-run.js','server/deepseek-context.js','server/active-user-history.js','server/codex-coordinator.js','server/direct-node-workspace.js','server/adaptive-node-execution.js','server/execution-reassessment.js','server/shared-agent-worker.js','server/agent-runtime.js','server/read-wave.js','server/parallel-worktree.js','server/node-completion-review.js','server/parent-review-scope.js','scripts/parallel-token-accounting.mjs','scripts/benchmark-node-granularity.mjs','scripts/benchmark-tree-history-parallel.mjs'];
const hashes=Object.fromEntries(await Promise.all(files.map(async f=>[f,createHash('sha256').update(await readFile(path.join(source,f))).digest('hex')])));
// Capture the installed Hook too: project source hashes alone cannot identify its deployment.
const hookPath=path.join(process.env.CODEX_HOME||path.join((await import('node:os')).homedir(),'.codex'),'hooks/graph_skill_index.py');
const hookHash=createHash('sha256').update(await readFile(hookPath)).digest('hex');
let data;
try{data=JSON.parse(await readFile(file,'utf8'));if(JSON.stringify(data.design.hashes)!==JSON.stringify(hashes))throw Error('源码改变，禁止混入原样本');if((data.design.allocation||'controlled')!==allocation)throw Error('分工条件改变，禁止混入原样本');if(data.design.model!==model)throw Error('模型改变，禁止混入原样本');if((data.design.contextWindowTokens||64000)!==contextWindow)throw Error('窗口改变，禁止混入原样本');if(data.design.hookHash!==hookHash)throw Error('Hook条件改变或未记录，禁止混入原样本');if(data.design.repeats!==repeats||data.design.concurrency!==concurrency||JSON.stringify(data.design.families)!==JSON.stringify(families)||JSON.stringify(data.design.widths)!==JSON.stringify(widths))throw Error('实验设计改变，禁止混入原样本');}
catch(error){if(error.code!=='ENOENT')throw error;data={schema:'tree-history-parallel/v1',createdAt:new Date().toISOString(),design:{hashes,hookPath,hookHash,contextWindowTokens:contextWindow,model,allocation,fallback:'existing production setting; reject mixed-model speed pairs',families,widths,repeats,concurrency,history:'same durable user requirements plus old assistant narration',entry:'production HTTP node execution including parent, workers, hooks, Git and the current final-review policy',limitation:'co-loaded exploratory samples; allocation recorded separately; repeat count insufficient for general threshold'},cases:[]};}
let saves=Promise.resolve();
const persist=()=>{const snapshot=JSON.stringify(data,null,2)+'\n';saves=saves.then(async()=>{await writeFile(file+'.tmp',snapshot);await rename(file+'.tmp',file);});return saves;};
const observed=new Set(data.cases.map(c=>c.id));
const queue=[];
for(let repeat=0;repeat<repeats;repeat++)for(const family of families)for(const width of (repeat%2?[...widths].reverse():widths)){
  const id=`${family}-w${width}-r${repeat}`;if(!observed.has(id))queue.push({id,family,width,repeat});
}
const baseDir=path.join(source,'test-runs',path.basename(file,'.json'));await mkdir(baseDir,{recursive:true});
async function execute(config){
  const root=await mkdtemp(path.join(baseDir,config.id+'-'));
  await writeFile(path.join(root,'.task-tree-internal-project'),'Internal benchmark workspace; exclude from recent projects.\n');
  const item={...config,root,startedAt:new Date().toISOString(),status:'starting'};data.cases.push(item);await persist();
  let child,exit;
  try{
    await mkdir(path.join(root,'lib'));
    const specs=suites[config.family].map(([spec,examples],i)=>`${i}. lib/part${i}.mjs 默认导出同步函数，以一个输入参数调用（允许默认参数，不要求反射属性Function.length恰好为1）。${spec}。例子=${JSON.stringify(examples)}。`);
    const common=`完成八个独立模块，全部交付，不修改输入、不引入依赖。\n${specs.join('\n')}\n执行后回写BENCH或自己的分支执行节点，GraphState不变。`;
    await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 同节点性能\n- Problem: 同质量下减少等待及token\n## BENCH - 八模块\n- Problem: 完成八个独立模块\n- CurrentResult: 尚未实现，旧讨论不是完成证据\n- Metrics: 八模块接口、边界和输入不变测试通过\n- NextIdea: 实现全部模块\n# GraphState\n- Current: BENCH\n- Next: BENCH\n# Edges\n');
    await writeFile(path.join(root,'AGENTS.md'),'# 隔离性能实验\n只操作本实验项目与自己的执行节点。接口在用户消息。不读外部工程、配置或密钥。保留全局Hook和适用方法。\n');
    const messages=[{role:'user',content:'正式约定：默认导出同步单参数函数；不得改输入，不引入依赖。'},
      {role:'assistant',content:'旧讨论，只是尚未实施的建议，不是完成证据。'+ '当时讨论过如何分工、如何查看结果；当前没有交付物。'.repeat(80)},
      {role:'user',content:'正式验收：全部八模块完成，错误边界也要正确；回写当前分支节点，不动GraphState。'},
      {role:'assistant',content:'旧过程性讨论，无完成证据。'+'以后可以逐个研究接口，再查看文件。'.repeat(80)},
      {role:'user',content:'最终任务将在下一条消息给出；旧讨论不是要求，正式约定继续有效。'},
      {role:'assistant',content:'明白，等待最新任务。'}];
    await writeFile(path.join(root,'.task-tree-direct-state.json'),JSON.stringify({schema:'task-tree-direct-state/v2',runs:[],conversations:[{id:JSON.stringify(['method','BENCH']),treeId:'method',nodeId:'BENCH',messages,activeRunId:'',threadId:''}]}));
    await shell('git',['init','-q'],{cwd:root});
    child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,stdio:['ignore','pipe','pipe'],env:{...env,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',MODEL_AGENT_MAIN_MODEL:model,TASK_TREE_PLANNER_MODEL:model,MODEL_AGENT_MAIN_CONTEXT_WINDOW:String(contextWindow),TASK_TREE_QUALITY_MODE:'advisory',TASK_TREE_NO_OPEN:'1'}});
    exit=new Promise(resolve=>child.once('exit',resolve));let log='';child.stdout.on('data',v=>log+=v);child.stderr.on('data',v=>log+=v);
    const url=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('服务启动失败')),15000);child.stdout.on('data',v=>{const match=String(v).match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});child.once('error',reject);});
    item.base=url;
    const groups=Array.from({length:config.width},(_,i)=>specs.filter((_,j)=>j%config.width===i));
    const mode=allocation==='automatic'?'请根据本轮工作量决定直接完成或拆分，数量由你判断，没有预设数量；允许同轮批量工具，目标是快速且完整交付，不为增加Worker数制造交接。模块互不调用；各分支instruction要完整包含实际调用与验收规范。':config.width===1?'本次单Agent对照，不调用task_tree_plan_execute；允许同轮批量工具和批量写文件，一次完成全部模块。':`本次${config.width}Worker对照：修改之前调用task_tree_plan_execute，恰好提交${config.width}个独立分支，依赖均为空。每分支只做分配模块，不重做父任务；这些模块互不调用，没有跨分支接口，sharedContract省略，各instruction完整包含本模块调用和验收规范。\n${groups.map((g,i)=>`分支${i}：\n${g.join('\n')}`).join('\n')}\n工具完成后只汇报并回写BENCH，不重复实现或审查已合入子分支。`;
    const begin=Date.now();const response=await fetch(url+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({treeId:'method',nodeId:'BENCH',progress:true,prompt:common+'\n'+mode})});
    const accepted=await response.json();if(!response.ok)throw Error(accepted.error);item.runId=accepted.id;item.status='running';await persist();
    for(;;){
      item.run=(await(await fetch(url+'/api/codex/run/'+item.runId)).json()).run;
      item.status=item.run.status;
      if(item.run.parallel?.id)item.parallelRun=(await(await fetch(url+'/api/codex/parallel/'+item.run.parallel.id)).json()).run;
      item.lastObservedAt=new Date().toISOString();await persist();
      if(['completed','failed','stopped'].includes(item.status))break;
      await new Promise(r=>setTimeout(r,3000));
    }
    item.wallMs=Date.now()-begin;item.actualWorkers=item.run.parallel?.jobs?.length||1;
    item.quality=await verifyFixture(root,config.family);
    item.eligible=item.status==='completed'&&(allocation==='automatic'||item.actualWorkers===config.width)&&item.quality.ok;
    item.tokens=accountParallelTokens(item.run,item.parallelRun);
    item.timeline=summarizeParallel(item.parallelRun).timeline;
    item.models=[...new Set(collectParallelTurnTimings(item.run,item.parallelRun).flatMap(({timing})=>[...(timing.rounds||[]),...(timing.summaryRequests||[])]).map(r=>r.model).filter(Boolean))];
    item.modelMatched=item.models.length===1&&item.models[0]===model;
    item.eligible=item.eligible&&item.modelMatched;
    await writeFile(path.join(root,'benchmark-server.log'),log);
    console.log(JSON.stringify({id:item.id,status:item.status,wallMs:item.wallMs,quality:item.quality.passed,eligible:item.eligible,tokenCost:item.tokens,models:item.models}));
  }catch(error){item.error=error.message;item.status='failed';console.log(JSON.stringify({id:item.id,error:item.error}));}
  finally{item.finishedAt=new Date().toISOString();await persist();if(child){child.kill('SIGTERM');await exit;}}
}
await Promise.all(Array.from({length:concurrency},async()=>{while(queue.length)await execute(queue.shift());}));
data.finishedAt=new Date().toISOString();data.sourceUnchanged=JSON.stringify(hashes)===JSON.stringify(Object.fromEntries(await Promise.all(files.map(async f=>[f,createHash('sha256').update(await readFile(path.join(source,f))).digest('hex')]))));await persist();console.log(JSON.stringify({file,finished:data.cases.length,eligible:data.cases.filter(c=>c.eligible).length,sourceUnchanged:data.sourceUnchanged}));
