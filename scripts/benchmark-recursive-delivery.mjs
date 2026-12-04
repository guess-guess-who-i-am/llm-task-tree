// A cross-module held-out task, not a claim to measure a model's ability ceiling.
import {mkdtemp,mkdir,writeFile,readFile,rename,rm} from 'node:fs/promises';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {freezeBenchmarkConnection,validateBenchmarkModel,shouldBlockBenchmark} from './benchmark-node-granularity.mjs';
import {accountParallelTokens,accountParallelModelRounds} from './parallel-token-accounting.mjs';
import {observedStrategy} from './benchmark-delegation-strategies.mjs';
import {localNetworkEnvironment} from '../llm-task-tree-kit/server/network-environment.js';
import {runtimeRevision} from '../llm-task-tree-kit/server/runtime-revision.js';

const source=path.resolve(import.meta.dirname,'..'),kit=path.join(source,'llm-task-tree-kit');
const option=(name,fallback)=>process.argv.includes(name)?process.argv[process.argv.indexOf(name)+1]:fallback;
const output=path.resolve(option('--output',path.join(source,'docs/recursive-handoff-20261115/model-comparison.json')));
const strategies=option('--strategies','single,flat,automatic').split(',');
if(!strategies.length||new Set(strategies).size!==strategies.length||strategies.some(value=>!['single','flat','automatic'].includes(value)))throw Error('无效实验策略');
export const requirements={
 query:'lib/query.mjs 默认导出 query(rows,expr)，返回原顺序筛选后的行数组。expr=null表示全选；AST支持{op:"and"或"or",args:[expr,...]}（空and=true，空or=false）、{op:"not",arg:expr}、{op:"eq"或"gt"或"contains",path:"a.b",value:x}。path只沿对象自有属性读取；缺失与null不同：缺失永不匹配eq/gt/contains。eq用严格相等；gt仅当双方是有限数值时比较；contains仅当双方是字符串时做区分大小写子串匹配。未知op抛异常，and/or要验证每个子表达式，不能因短路掩盖未知op。不修改输入。例：[{x:1},{x:2}]配{op:"gt",path:"x",value:1}得到[{x:2}]。',
 aggregate:'lib/aggregate.mjs 默认导出 aggregate(rows,keys,measures)。keys是顶层字段名数组；每个measure为{name,op:"count"或"sum"或"mean",field}。按keys的原始值类型分组，缺失键统一null（输入不含undefined），组按首次出现顺序。每组输出{key:[值,...],values:{按measure.name存数值}}。count计所有行；sum和mean仅计有限number，sum无有效值为0，mean无有效值为null。keys=[]时所有行一组，即使rows=[]也输出一个空聚合组；非空keys且rows=[]返回[]。未知op抛异常；op先验证，空输入也不能掩盖非法op。输入键不含原型特殊字段，不修改输入。例：[{g:"a",n:2},{g:"a",n:4}]按["g"]和[{name:"m",op:"mean",field:"n"}]得到[{key:["a"],values:{m:3}}]。',
 order:'lib/order.mjs 默认导出 order(groups,spec,offset=0,limit=null)，对aggregate输出稳定排序再分页。spec为[{source:"key"或"value",field,dir:"asc"或"desc"}]；key的field为索引，value的field为values中的名称。null/缺失在所有方向都排末尾。非空同类型值：number按数值，string按JS原始<比较；本题同列的非空值类型一致。多个排序条件依次比较，全部相等保留输入顺序。offset为非负整数，limit=null表示余下全部，否则非负整数；非法offset/limit抛异常，limit=0返回[]。不修改输入。',
 report:'lib/report.mjs 默认导出 report({rows,filter=null,keys=[],measures=[],sort=[],offset=0,limit=null})。必须调用query、aggregate、order三个模块的默认导出完成串接，返回{total,rows}：total是分页前聚合组数，rows是排序分页后的聚合结果。三个业务模块的签名在各自需求文件已冻结，不自行另造接口。不修改输入，不把未实现部分写成待办。'
};
const runCommand=promisify(execFile);
export async function verify(root){
 const results=[];
 async function check(name,fn){try{await fn();results.push({name,ok:true});}catch(e){results.push({name,ok:false,error:e.message});}}
 const load=name=>import(pathToFileURL(path.join(root,'lib',name+'.mjs')).href+'?test='+Date.now()).then(m=>m.default);
 await check('query nested and missing',async()=>{const fn=await load('query');const rows=[{p:{x:null}},{p:{x:2}},{}, {p:{x:3}}],before=JSON.stringify(rows);assert.deepEqual(fn(rows,{op:'or',args:[{op:'eq',path:'p.x',value:null},{op:'gt',path:'p.x',value:2}]}),[rows[0],rows[3]]);assert.equal(JSON.stringify(rows),before);assert.throws(()=>fn(rows,{op:'or',args:[{op:'and',args:[]},{op:'invalid'}]}));});
 await check('aggregation types and empty',async()=>{const fn=await load('aggregate');const rows=[{g:1,n:2},{g:'1',n:8},{g:1,n:'4'},{n:6},{g:null,n:4}],before=JSON.stringify(rows),measures=[{name:'c',op:'count'},{name:'s',op:'sum',field:'n'},{name:'m',op:'mean',field:'n'}];assert.deepEqual(fn(rows,['g'],measures),[{key:[1],values:{c:2,s:2,m:2}},{key:['1'],values:{c:1,s:8,m:8}},{key:[null],values:{c:2,s:10,m:5}}]);assert.deepEqual(fn([],[],measures),[{key:[],values:{c:0,s:0,m:null}}]);assert.equal(JSON.stringify(rows),before);assert.throws(()=>fn([],[],[{name:'bad',op:'invalid'}]));});
 await check('stable ordering and validation',async()=>{const fn=await load('order');const groups=[{key:['c'],values:{n:null}},{key:['b'],values:{n:2}},{key:['a'],values:{n:2}},{key:['d'],values:{n:3}}],before=JSON.stringify(groups);assert.deepEqual(fn(groups,[{source:'value',field:'n',dir:'desc'}]),[groups[3],groups[1],groups[2],groups[0]]);assert.deepEqual(fn(groups,[],1,0),[]);assert.throws(()=>fn(groups,[],-1));assert.equal(JSON.stringify(groups),before);});
 await check('real composed report',async()=>{const fn=await load('report');const input={rows:[{g:'b',n:2,ok:true},{g:'a',n:4,ok:true},{g:'a',n:6,ok:true},{g:'b',n:100,ok:false}],filter:{op:'eq',path:'ok',value:true},keys:['g'],measures:[{name:'mean',op:'mean',field:'n'}],sort:[{source:'value',field:'mean',dir:'desc'}],offset:1,limit:1},before=JSON.stringify(input);assert.deepEqual(fn(input),{total:2,rows:[{key:['b'],values:{mean:2}}]});assert.equal(JSON.stringify(input),before);});
 return {ok:results.every(r=>r.ok),results};
}
if(import.meta.url===pathToFileURL(path.resolve(process.argv[1]||'')).href){
const evidence={startedAt:new Date().toISOString(),design:{model:'gpt-6.1-sol',strategies,caseConcurrency:strategies.length,entry:'shared Kit production HTTP',quality:'frozen same interfaces; independent hidden behavior checks',limitation:'one cross-module task per arm, co-loaded exploratory comparison; not model ceiling or universal speedup'},cases:[]};
let writes=Promise.resolve();
const persist=()=>{const data=JSON.stringify(evidence,null,2)+'\n';writes=writes.then(async()=>{await writeFile(output+'.tmp',data);await rename(output+'.tmp',output);});return writes;};
await mkdir(path.dirname(output),{recursive:true});
try{await readFile(output);throw Error('输出已存在，不能重跑覆盖原始实验');}catch(e){if(e.code!=='ENOENT')throw e;}
const env=await localNetworkEnvironment();
await Promise.all(evidence.design.strategies.map(async strategy=>{
 const item={strategy,startedAt:new Date().toISOString(),status:'preparing'};evidence.cases.push(item);await persist();
 let child,closed,privateRoot;let log='';
 try{
  item.sourceRevision=await runtimeRevision(kit);
  item.fixture=await mkdtemp(path.join(path.dirname(output),'delivery-'+strategy+'-'));const root=item.fixture;
  await mkdir(path.join(root,'requirements'));await mkdir(path.join(root,'lib'));
  await writeFile(path.join(root,'.task-tree-internal-project'),'Isolated recursive delivery comparison\n');
  await writeFile(path.join(root,'AGENTS.md'),'# 隔离实验\n只修改本项目业务实现；保留全局Hook和适用方法；需求文件只读。不访问其它工程或凭据。直接实现并验证，不新增依赖，不做无关文档。\n');
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 可运行的分组报告\n- Problem: 实现冻结接口的完整数据处理报告。\n## BENCH - 实际交付\n- Problem: 完成查询、聚合、排序及报告串接。\n- Metrics: 实际文件、接口和行为全部正确。\n- NextIdea: 实现并验证完整功能。\n# GraphState\n- Current: BENCH\n- Next: BENCH\n# Edges\n');
  await Promise.all(Object.entries(requirements).map(([name,text])=>writeFile(path.join(root,'requirements',name+'.md'),text+'\n')));
  await runCommand('git',['init','-q'],{cwd:root});
  privateRoot=await mkdtemp(path.join(os.tmpdir(),'delivery-credentials-'));const frozen=await freezeBenchmarkConnection(privateRoot,{model:'gpt-6.1-sol'});item.connection=frozen.public;
  child=spawn(process.execPath,[path.join(kit,'server.js')],{cwd:kit,env:{...env,...frozen.environment,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',TASK_TREE_QUALITY_MODE:'advisory',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'270000'},stdio:['ignore','pipe','pipe']});
  closed=new Promise(resolve=>child.once('exit',(code,signal)=>{item.serverExit={code,signal};resolve();}));
  child.stdout.on('data',b=>log+=b);child.stderr.on('data',b=>log+=b);
  const base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('实验服务启动失败')),20000);child.stdout.on('data',b=>{const m=String(b).match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('exit',()=>{clearTimeout(timer);reject(Error('实验服务提前退出'));});});item.base=base;
  const project=await(await fetch(base+'/api/project')).json();assert.equal(project.root,root);assert.equal(project.runtimeRevision,item.sourceRevision);
  const policy=strategy==='single'?'本次单人对照：由当前Agent自己批量实现全部文件，不调用委派或拆分工具。允许同轮并发工具调用。':strategy==='flat'?'本次平铺对照：当前轮用task_tree_plan_execute直接提交query、aggregate、order三个独立实现任务，以及report接入任务。前三项无相互依赖；report仅在需消费实际实现时等待前三项。派工携带需求文件索引及冻结接口，不另发Planner请求；本对照叶子不再拆分。':'本次使用生产自主分工策略。自行判断人数与粒度；允许子Agent继续递归拆分。只拆真实剩余工作，交付最终功能和必要验证，不以Agent数量或层级为目标。';
  const prompt='实现一个完整可运行的离线分组报告。四份冻结功能需求在requirements/query.md、aggregate.md、order.md、report.md，每个接口均须保持，所有要求都要完成，不可只写报告。先批量读取需求，必要测试由实际执行者完成，最终验收核对完整用户主流程。'+policy;
  const started=Date.now();item.workStartedAt=new Date(started).toISOString();
  const response=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({nodeId:'BENCH',treeId:'method',progress:true,prompt})});const accepted=await response.json();if(!response.ok)throw Error(accepted.error);item.runId=accepted.id;
  for(;;){const response=await fetch(base+'/api/codex/run/'+item.runId);if(!response.ok)throw Error('读取运行失败：'+response.status);item.run=(await response.json()).run;
   if(item.run.parallel?.id)item.parallelRun=(await(await fetch(base+'/api/codex/parallel/'+item.run.parallel.id)).json()).run;
   item.status=item.run.status;item.lastObservedAt=new Date().toISOString();await persist();
   if(['completed','failed','stopped','blocked','paused'].includes(item.status))break;
   await new Promise(r=>setTimeout(r,2500));}
  item.wallMs=Date.now()-started;item.quality=await verify(root);item.tokens=accountParallelTokens(item.run,item.parallelRun);item.rounds=accountParallelModelRounds(item.run,item.parallelRun);item.observed=observedStrategy(item.run,item.parallelRun);item.model=validateBenchmarkModel(item.run,item.parallelRun,'gpt-6.1-sol');item.providerFailure=shouldBlockBenchmark(item.run);
  item.requirementsUnchanged=(await Promise.all(Object.entries(requirements).map(async([name,text])=>(await readFile(path.join(root,'requirements',name+'.md'),'utf8'))===text+'\n'))).every(Boolean);
 }catch(e){item.error=e.message;item.status='failed';}
 finally{item.finishedAt=new Date().toISOString();item.sourceUnchanged=item.sourceRevision===await runtimeRevision(kit);if(child){child.kill('SIGTERM');await closed;}if(privateRoot)await rm(privateRoot,{recursive:true,force:true});if(item.fixture)await writeFile(path.join(item.fixture,'benchmark-server.log'),log);await persist();console.log(JSON.stringify({strategy,status:item.status,seconds:item.wallMs/1000,quality:item.quality?.ok,tokens:item.tokens?.totalTokens,observed:item.observed,error:item.error}));}
}));
evidence.finishedAt=new Date().toISOString();await persist();

}
