import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm, rename } from 'node:fs/promises';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { loadDeepSeekConfig } from '../server/deepseek-run.js';
import { collectParallelTurnTimings, accountParallelTokens } from './parallel-token-accounting.mjs';
import { runtimeRevision } from '../server/runtime-revision.js';

const source = path.resolve(import.meta.dirname, '..');
const option = (key, fallback) => process.argv.includes(key) ? process.argv[process.argv.indexOf(key) + 1] : fallback;
const outputFile = path.resolve(option('--output', path.join(source, 'docs/node-granularity-live.json')));
const repeats = Number(option('--repeats', '2'));
const widths = option('--workers', '1,2,4,8').split(',').map(Number);
const families = option('--families', 'small,medium,complex').split(',');
const concurrency = Number(option('--concurrency', '1'));
const model = option('--model', '');
const contextWindow = Number(option('--context-window', '0'));
const excludedCases = option('--exclude-cases', '').split(',').filter(Boolean);
const run = promisify(execFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// An experimental partition changes ownership only, never task specifications.
export function benchmarkPartition(moduleCount, width, explicitGroups) {
  if (!Number.isInteger(width) || width < 1 || width > moduleCount) throw new Error('实验人数无效');
  const groups = explicitGroups ?? Array.from({length:width},(_,i)=>Array.from({length:moduleCount},(_,j)=>j).filter(j=>j%width===i));
  if (!Array.isArray(groups) || groups.length !== width || groups.some(g=>!Array.isArray(g)||!g.length)) throw new Error('分区必须与人数一致且无空组');
  const ids=groups.flat();
  if(ids.some(i=>!Number.isInteger(i)||i<0||i>=moduleCount)||ids.length!==moduleCount||new Set(ids).size!==moduleCount) throw new Error('分区必须恰好覆盖每个模块一次');
  return groups.map(g=>[...g]);
}

export async function freezeBenchmarkConnection(directory, {model, globalEnvFile, connectionFile} = {}) {
  const cfg = loadDeepSeekConfig(source, {model, environment: {
    TASK_TREE_GLOBAL_ENV_FILE: globalEnvFile || '/Library/hyf/并行ide/.env',
    ...(connectionFile ? {TASK_TREE_API_CONNECTIONS_FILE: connectionFile} : {})
  }});
  const file = path.join(directory, 'benchmark-api-connections.json');
  await writeFile(file, JSON.stringify({execution: {baseUrl: cfg.baseUrl, apiKey: cfg.apiKey,
    model: cfg.model, reasoningEffort: cfg.reasoningEffort,
    plannerReasoningEffort: 'inherit', reviewReasoningEffort: 'inherit'}}), {mode: 0o600});
  return {environment: {TASK_TREE_API_CONNECTIONS_FILE: file,
    TASK_TREE_GLOBAL_ENV_FILE: globalEnvFile || '/Library/hyf/并行ide/.env',
    MODEL_AGENT_MAIN_FALLBACK_MODELS: '', TASK_TREE_PLANNER_FALLBACK_MODELS: '',
    MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: '', TASK_TREE_PLANNER_FALLBACK_BASE_URLS: ''},
    public: {model: cfg.model, baseUrl: cfg.baseUrl, reasoningEffort: cfg.reasoningEffort}};
}

export function validateBenchmarkModel(run, parallelRun, expected) {
  const rounds = collectParallelTurnTimings(run, parallelRun).flatMap(({timing}) =>
    [...(timing.rounds || []), ...(timing.summaryRequests || [])]).filter(round=>!round.receipt);
  const models = [...new Set(rounds.map(r => r.model).filter(Boolean))];
  return {models, matched: rounds.length > 0 && rounds.every(r => r.model === expected)};
}

export function benchmarkWorkerCounts(run, parallelRun) {
  const jobs = parallelRun?.jobs || run?.parallel?.jobs || [];
  const sourceSummaryWorkers = jobs.filter(job => job.deliveryRole === 'source-tree-summary').length;
  return {businessWorkers: jobs.length ? jobs.length - sourceSummaryWorkers : 1,
    sourceSummaryWorkers, totalScheduledWorkers: jobs.length || 1};
}

export function shouldBlockBenchmark(run) {
  return run?.status === 'failed' && /MODEL_PROVIDER_BLOCKED|MODEL_REQUEST_EXHAUSTED|MODEL_HEADERS_TIMEOUT|MODEL_STREAM_IDLE_TIMEOUT|HTTP (?:401|402|403|429|502|503|504)|同一模型账户已发生(?:额度不足|鉴权失效)/i.test(String(run.error || ''));
}
export const suites = {
  small: [
    ['去掉字符串两端空白', [[' a ', 'a'], ['', '']]],
    ['转小写', [['HELLo', 'hello'], ['ABC 12', 'abc 12']]],
    ['转大写', [['abc', 'ABC'], ['a 12', 'A 12']]],
    ['将连续空白归一为空格并去掉两端空白', [[' a\n b  c ', 'a b c'], ['', '']]],
    ['去两端空白转小写，将连续空白改为一个短横线', [[' Hello World ', 'hello-world'], ['A\n B', 'a-b']]],
    ['把小写短横线词转camelCase', [['hello-world-now', 'helloWorldNow'], ['a', 'a']]],
    ['参数为[string,n]，按Unicode码点截取前n个，n<=0返回空串', [[['😀中abc', 2], '😀中'], [['abc', 0], '']]],
    ['返回非空白行数量', [[' a\n\n b \n ', 2], ['', 0]]]
  ],
  medium: [
    ['数字数组稳定去重，不改变原输入', [[[2,1,2,3,1], [2,1,3]], [[], []]]],
    ['合并闭区间数组：按起点升序，相交或共端点合并，输入不变', [[[[3,5],[1,3],[8,9]], [[1,5],[8,9]]], [[], []]]],
    ['参数{nodes,edges}，edges为[前置,后继]；返回拓扑序，每步选字典序最小的就绪节点；环抛异常', [[{nodes:['c','b','a'],edges:[['a','c'],['b','c']]}, ['a','b','c']], [{nodes:['a'],edges:[]}, ['a']]]],
    ['参数{values,width}，返回完整滑动窗口均值；width正整数，窗口不满不输出', [[{values:[1,2,6,3],width:2}, [1.5,4,4.5]], [{values:[],width:1}, []]]],
    ['参数{events,window,limit}，events为升序整数时间；逐个判断是否允许，窗口(t-window,t]只计已允许事件，返回布尔数组', [[{events:[0,1,2,5],window:3,limit:2}, [true,true,false,true]], [{events:[],window:1,limit:1}, []]]],
    ['参数{capacity,operations}，LRU操作为[put,key,value]或[get,key]；get缺失返回null、命中提升最近度；put更新提升；返回所有get结果；容量0不保存', [[{capacity:2,operations:[['put','a',1],['put','b',2],['get','a'],['put','c',3],['get','b'],['get','c']]}, [1,null,3]], [{capacity:0,operations:[['put','a',1],['get','a']]}, [null]]]],
    ['解析单行CSV：逗号分隔、双引号包裹字段、双双引号表示一个双引号；保留空字段；空串视作一个空字段', [['a,"b,c","d""e",', ['a','b,c','d"e','']], ['', ['']]]],
    ['参数{nodes,edges,start,end}，无权有向图edges为[a,b]；返回最短路径节点数组；相邻候选按字典序，无法到达null', [[{nodes:['a','b','c','d'],edges:[['a','c'],['a','b'],['b','d'],['c','d']],start:'a',end:'d'}, ['a','b','d']], [{nodes:['a','b'],edges:[],start:'a',end:'b'}, null]]]
  ],
  complex: [
    ['解析完整CSV文本为二维字符串：支持引号内逗号、双双引号、引号内换行、CRLF、空字段；末尾换行不增加虚假行；空文本返回[]；未闭合引号抛异常', [['a,"b,c"\r\n"x\ny","d""e"\n', [['a','b,c'],['x\ny','d"e']]], ['', []], ['a,,\n', [['a','','']]], ['""', [['']]]]],
    ['参数{nodes,edges}返回拓扑层数组，每层包含当时全部就绪节点且按字典序；重复边去重、孤立节点入第一层；存在环或未知边端点抛异常，不改变输入', [[{nodes:['d','b','a','c','z'],edges:[['a','c'],['b','c'],['c','d'],['a','c']]}, [['a','b','z'],['c'],['d']]], [{nodes:[],edges:[]}, []]]],
    ['LRU带TTL，参数{capacity,operations}，操作{op:put,key,value,now,ttl}或{op:get,key,now}；now非递减；expire=put.now+ttl，now>=expire过期；任何操作先清除全部过期项；get返回值或null且提升最近度；put更新提升；ttl<=0删同key不保存；容量0不保存；返回get结果', [[{capacity:2,operations:[{op:'put',key:'a',value:1,now:0,ttl:5},{op:'put',key:'b',value:2,now:0,ttl:10},{op:'get',key:'a',now:4},{op:'get',key:'a',now:5},{op:'put',key:'c',value:3,now:6,ttl:2},{op:'get',key:'b',now:7},{op:'get',key:'c',now:8}]}, [1,null,2,null]], [{capacity:1,operations:[{op:'put',key:'a',value:1,now:0,ttl:10},{op:'put',key:'a',value:2,now:1,ttl:0},{op:'get',key:'a',now:1}]}, [null]]]],
    ['参数{nodes,edges,start,end}，非负权有向图edges=[a,b,w]；最短路径返回{distance,path}，不可达null，start=end返回0与单节点；相同最短代价取整条路径字典序最小；负权抛异常；支持0权且不允许路径重复节点', [[{nodes:['a','b','c','d'],edges:[['a','c',1],['a','b',1],['b','d',2],['c','d',2],['a','d',5]],start:'a',end:'d'}, {distance:3,path:['a','b','d']}], [{nodes:['a','b'],edges:[],start:'a',end:'b'}, null], [{nodes:['a'],edges:[],start:'a',end:'a'}, {distance:0,path:['a']}]]],
    ['参数{jobs,capacity}，jobs元素{id,duration,dependsOn}；非抢占调度，每个占1容量，初始t=0；每一时刻启动全部可容纳就绪任务按id字典序；没有空位就推进到最早完成时间，完成事件全部处理后再启动；返回按启动顺序的{id,start,end}数组；环或未知依赖抛异常；容量正整数，duration正数', [[{capacity:2,jobs:[{id:'a',duration:3,dependsOn:[]},{id:'b',duration:1,dependsOn:[]},{id:'c',duration:2,dependsOn:['b']},{id:'d',duration:1,dependsOn:['a','c']}]}, [{id:'a',start:0,end:3},{id:'b',start:0,end:1},{id:'c',start:1,end:3},{id:'d',start:3,end:4}]], [{capacity:1,jobs:[]}, []]]],
    ['参数{document,operations}，实现JSON Patch add/remove/replace/test；path为JSON Pointer，~1=/、~0=~，数组add索引插入或-追加，remove/replace须存在；test深比较失败抛异常；空path代表根（root remove返回null）；不修改原document，合法输入不涉及原型属性', [[{document:{a:[1,2],'x/y':3},operations:[{op:'add',path:'/a/1',value:4},{op:'replace',path:'/x~1y',value:5},{op:'test',path:'/a/2',value:2},{op:'remove',path:'/a/0'}]}, {a:[4,2],'x/y':5}], [{document:[1],operations:[{op:'add',path:'/-',value:2}]}, [1,2]], [{document:{a:1},operations:[{op:'replace',path:'',value:3}]}, 3]]],
    ['参数为两个合法SemVer版本字符串[a,b]，返回-1/0/1；比较major/minor/patch数字，再prerelease：正式版高于预发布；点分identifier数字按数值，数字低于非数字，非数字ASCII字典序，共同前缀短的低；build metadata忽略', [[['1.0.0-alpha.2','1.0.0-alpha.10'], -1], [['1.0.0','1.0.0-rc.1'], 1], [['1.0.0+a','1.0.0+b'], 0], [['2.0.0','1.99.99'], 1], [['1.0.0-1','1.0.0-a'], -1]]],
    ['参数{windows,blocked}，半开区间[start,end]；分别归并相交或相邻区间，返回windows去掉blocked后的非空区间升序，输入不变；忽略start>=end', [[{windows:[[0,10],[8,20],[30,40]],blocked:[[3,5],[5,8],[15,35]]}, [[0,3],[8,15],[35,40]]], [{windows:[[0,1]],blocked:[[1,2]]}, [[0,1]]], [{windows:[],blocked:[]}, []]]]
  ]
};

export async function verifyFixture(root, family) {
  const results = [];
  for (const [i, [spec, examples]] of suites[family].entries()) {
    try {
      const fn = (await import(pathToFileURL(path.join(root, 'lib', `part${i}.mjs`)).href + `?at=${Date.now()}`)).default;
      assert.equal(typeof fn, 'function');
      // Exercise the declared one-input synchronous behavior below. Arity and
      // constructor names do not establish whether a second input is required.
      for (const [input, expected] of examples) {
        const saved = JSON.stringify(input);
        assert.deepEqual(fn(input), expected);
        assert.equal(JSON.stringify(input), saved, '输入不得修改');
      }
      if (family === 'complex' && i === 0) assert.throws(() => fn('"unclosed'));
      if ((family === 'medium' && i === 2) || (family === 'complex' && i === 1)) assert.throws(() => fn({nodes:['a','b'],edges:[['a','b'],['b','a']]}));
      if (family === 'complex' && i === 3) assert.throws(() => fn({nodes:['a','b'],edges:[['a','b',-1]],start:'a',end:'b'}));
      // Common counterexamples observed during the allocation study. Apply to
      // every future arm; never rewrite the original saved quality receipts.
      if(family==='complex'&&i===3)assert.deepEqual(fn({nodes:['s','a','b','t'],edges:[['s','a',1],['a','b',1],['b','t',9007199254740992],['s','t',9007199254740992]],start:'s',end:'t'}),{distance:9007199254740992,path:['s','t']});
      if(family==='medium'&&i===3)assert.deepEqual(fn({values:[9007199254740992,1,1],width:2}),[4503599627370496,1]);
      if (family === 'complex' && i === 5) assert.throws(() => fn({document:{a:1},operations:[{op:'test',path:'/a',value:2}]}));
      if (family === 'small') {
        const references=[s=>s.trim(),s=>s.toLowerCase(),s=>s.toUpperCase(),s=>s.trim().replace(/\s+/g,' '),s=>s.trim().toLowerCase().replace(/\s+/g,'-'),s=>s.replace(/-([a-z])/g,(_,c)=>c.toUpperCase()),([s,n])=>[...s].slice(0,Math.max(0,n)).join(''),s=>s.split(/\r?\n/).filter(l=>l.trim()).length];
        const hidden=i===6?[['😃甲\nXYZ',3],['abc',-1],['',2]]
          :i===5?['alpha-beta-gamma','x','long-word-name','a-b-c']
          :[' \tAbC 中文\nD  ','a-b-c','\r\n','😃'];
        for(const input of hidden)assert.deepEqual(fn(input),references[i](input),'隐藏输入变异');
      }
      if(family==='medium'&&i===0)assert.deepEqual(fn([0,-1,0,2,-1]),[0,-1,2]);
      if(family==='medium'&&i===1)assert.deepEqual(fn([[9,10],[0,2],[1,4],[10,11]]),[[0,4],[9,11]]);
      if(family==='medium'&&i===4)assert.deepEqual(fn({events:[0,1,3,3,4],window:3,limit:2}),[true,true,true,false,true]);
      if(family==='complex'&&i===1)assert.throws(()=>fn({nodes:['a'],edges:[['a','unknown']]}));
      if(family==='complex'&&i===2)assert.deepEqual(fn({capacity:0,operations:[{op:'put',key:'x',value:3,now:0,ttl:10},{op:'get',key:'x',now:1}]}),[null]);
      if(family==='complex'&&i===4)assert.throws(()=>fn({capacity:1,jobs:[{id:'a',duration:1,dependsOn:['b']},{id:'b',duration:1,dependsOn:['a']}]}));
      if(family==='complex'&&i===6)assert.deepEqual(fn(['1.0.0-alpha','1.0.0-alpha.1']),-1);
      results.push({module:i,ok:true,examples:examples.length,spec});
    } catch (error) { results.push({module:i,ok:false,error:error.message,spec}); }
  }
  return { passed: results.filter(r => r.ok).length, total: results.length, ok: results.every(r=>r.ok), results };
}

export function createExperimentQueue({families, widths, repeats, excludedCases = [], retrySetup = false}, cases = []) {
  const observed = new Set(cases.map(c => c.id));
  const setupFailed = new Set(cases.filter(c => c.error && !c.runId && !c.run && c.finishedAt).map(c => c.id));
  const queue = [];
  for (let repeat = 0; repeat < repeats; repeat++) for (const family of families)
    for (const width of (repeat % 2 ? [...widths].reverse() : widths)) {
      const id = `${family}-w${width}-r${repeat}`;
      // A partially observed run is evidence too. Never replace it with a fresh
      // execution under the same ID after shutdown or an interrupted launcher.
      if (!excludedCases.includes(id) && (!observed.has(id) || (retrySetup && setupFailed.has(id)))) queue.push({id, family, width, repeat});
    }
  return queue;
}

if (import.meta.url !== pathToFileURL(path.resolve(process.argv[1] || '')).href) {
  // Importing the verifier for calibration must never launch real API calls.
} else if (process.argv.includes('--verify')) {
  console.log(JSON.stringify(await verifyFixture(option('--verify',''),families[0]),null,2));
} else {
  const partitionFile=option('--partition-file','');
  const explicitPartition=partitionFile?JSON.parse(await readFile(path.resolve(partitionFile),'utf8')):null;
  let evidence;
  try { evidence = JSON.parse(await readFile(outputFile,'utf8')); }
  catch { evidence = { schema:'node-granularity-benchmark/v1',createdAt:new Date().toISOString(),design:{families,widths,repeats,concurrency,excludedCases,model:model||'global configuration',contextWindowTokens:contextWindow||null,coLoad:concurrency===1?'实验逐个执行，节点内部Worker并行，避免不同实验争用网关':'不同实验共载，需单独确认赢家',entry:'生产HTTP /api/codex/run，真实配置模型与全局Hook，含父/子独立检查、Git与树回写',quality:'八模块例子、边界及输入不变验证，未满足质量不计为更快'},cases:[] }; }
  if(evidence.design.model && evidence.design.model!==(model||'global configuration'))throw new Error('续跑模型不同，请使用新的output文件，不能混合模型对照');
  if(evidence.design.concurrency!==concurrency)throw new Error('续跑实验共载条件不同，请使用新的output文件，不能混合比较');
  if((evidence.design.contextWindowTokens||0)!==contextWindow)throw new Error('续跑上下文窗口不同，请使用新的output文件');
  if(JSON.stringify(evidence.design.explicitPartition??null)!==JSON.stringify(explicitPartition)&&evidence.cases.length)throw new Error('续跑分区不同，请使用新的output文件');
  evidence.design.explicitPartition=explicitPartition;
  // Reject invalid ownership before starting a service or making a model call.
  for(const family of families)for(const width of widths)benchmarkPartition(suites[family].length,width,explicitPartition?.[family]?.[width]);
  const sources = Object.fromEntries(await Promise.all(['server/parallel-worktree.js','server/deepseek-run.js','server/deepseek-context.js','server/direct-node-workspace.js','server/adaptive-node-execution.js'].map(async file => [file, createHash('sha256').update(await readFile(path.join(source,file))).digest('hex')])));
  if (evidence.design.sourceHashes && JSON.stringify(evidence.design.sourceHashes) !== JSON.stringify(sources)) throw new Error('续跑源码不同，请使用新的output文件');
  evidence.design.sourceHashes = sources;
  const revision = await runtimeRevision(source);
  if (evidence.design.runtimeRevision && evidence.design.runtimeRevision !== revision) throw new Error('续跑完整运行版本不同，请使用新的output文件');
  evidence.design.runtimeRevision = revision;
  let saves = Promise.resolve();
  const persist = () => {
    const snapshot=JSON.stringify(evidence,null,2)+'\n';
    saves=saves.then(async()=>{const temporary=outputFile+'.tmp';await writeFile(temporary,snapshot);await rename(temporary,outputFile);});
    return saves;
  };
  await mkdir(path.dirname(outputFile),{recursive:true});
  const queue=createExperimentQueue({families,widths,repeats,excludedCases,retrySetup:process.argv.includes('--retry-setup')},evidence.cases);
  const fixtureRoot=path.resolve(option('--fixture-root',path.join(source,'test-runs/node-granularity',path.basename(outputFile,'.json'))));
  await mkdir(fixtureRoot,{recursive:true});
  const environment=await localNetworkEnvironment();
  let gatewayBlocked = false;
  async function experiment(config) {
    const root=await mkdtemp(path.join(fixtureRoot,`granularity-${config.id}-`));
    await writeFile(path.join(root,'.task-tree-internal-project'),'Internal benchmark workspace; exclude from recent projects.\n');
    await mkdir(path.join(root,'lib'));
    const caseData={...config,fixture:root,startedAt:new Date().toISOString()};
    const prior=evidence.cases.find(c=>c.id===config.id);
    if(prior){
      if(!process.argv.includes('--retry-setup')||prior.runId||prior.run||!prior.error)throw new Error('已有实验记录不能被覆盖：'+config.id);
      caseData.setupAttempts=[...(prior.setupAttempts||[]),{...prior,setupAttempts:undefined}];
      evidence.cases=evidence.cases.filter(c=>c.id!==config.id);
    }
    evidence.cases.push(caseData);await persist();
    const specs=suites[config.family].map(([spec,examples],i)=>`${i}. lib/part${i}.mjs：默认导出同步函数，单参数。${spec}。例子=${JSON.stringify(examples)}。`);
    const objective=`实现一个节点的八个独立模块，所有模块均需完成，不修改输入。\n${specs.join('\n')}\n不要引入依赖或额外文件。完成后回写当前执行节点的实际成果；GraphState不变。`;
    await writeFile(path.join(root,'task-tree.md'),`# LLM Task Graph\n\n## ROOT - 单节点粒度对照\n- Problem: 相同任务如何最快完成且保持正确？\n\n## BENCH - ${config.family}八模块\n- Problem: 完成指定的八个模块。\n- NextIdea: 完成八模块并报告真实结果。\n\n# GraphState\n- Current: BENCH\n- Next: BENCH\n\n# Edges\n`);
    await writeFile(path.join(root,'AGENTS.md'),'# 隔离实验\n遵守用户提供的精确模块接口，只改本实验项目及自己的执行节点。不要读取外部工程、配置或密钥。完整要求在用户消息。不要为了已有例子额外探索IDE实现。\n');
    let server,closed,base,runId,latest,configDirectory;
    try {
      // Nested durable fixtures must not discover the enclosing IDE repository.
      await run('git',['init','--quiet'],{cwd:root});
      configDirectory = await mkdtemp(path.join(os.tmpdir(),'headcount-connection-'));
      const frozen = await freezeBenchmarkConnection(configDirectory,{model,connectionFile:option('--connection-file','')});
      caseData.connection = frozen.public;
      server=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,stdio:['ignore','pipe','pipe'],env:{...environment,...frozen.environment,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_QUALITY_MODE:'advisory',TASK_TREE_NO_OPEN:'1',...(contextWindow?{MODEL_AGENT_MAIN_CONTEXT_WINDOW:String(contextWindow)}:{})}});
      closed=new Promise(r=>server.once('exit',(code,signal)=>{caseData.serverExit={code,signal};r();}));
      let serverLog='';server.stderr.on('data',b=>{serverLog+=b;});
      base=await new Promise((resolve,reject)=>{let out='';const timer=setTimeout(()=>reject(new Error('服务启动超时')),20000);server.stdout.on('data',b=>{out+=b;const m=out.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});server.once('error',reject);});
      caseData.base=base;
      server.stdout.on('data',b=>{serverLog+=b;});
      caseData.serverLogFile=path.join(root,'benchmark-server.log');
      server.once('exit',()=>writeFile(caseData.serverLogFile,serverLog));
      const effective = (await (await fetch(base+'/api/api-connections')).json()).connections.execution.effective;
      caseData.preflightModel = effective.model;
      if (effective.model !== frozen.public.model || effective.baseUrl !== frozen.public.baseUrl) throw new Error('启动后实际模型配置与冻结配置不一致，未派发模型任务');
      const indices=benchmarkPartition(specs.length,config.width,explicitPartition?.[config.family]?.[config.width]);
      caseData.assignedModuleGroups=indices;
      const groups=indices.map(group=>group.map(j=>specs[j]));
      const mode=config.width===1?'本次是单Agent对照：不要调用task_tree_plan_execute。你自己一次完成全部八个模块；允许在同一个exec_command里批量写文件，以及一轮提出多个独立工具调用。'
        :`本次是${config.width} Worker粒度对照。第一轮在修改文件前调用task_tree_plan_execute，恰好提交下面${config.width}个任务，任务说明完整包含所分配模块接口；都没有依赖。不是让每个Worker重做父任务。\n${groups.map((g,i)=>`分支${i}仅负责：\n${g.join('\n')}`).join('\n')}\n工具返回后只汇总结果并回写BENCH，不重新实现已完成模块。`;
      const start=Date.now();
      const res=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({nodeId:'BENCH',treeId:'method',progress:true,prompt:objective+'\n'+mode})});
      const accepted=await res.json();if(!res.ok)throw new Error(accepted.error);runId=accepted.id;caseData.acceptMs=Date.now()-start;
      let lastCheckpoint=0;
      for(;;){
        latest=(await(await fetch(base+'/api/codex/run/'+runId)).json()).run;
        if(['completed','failed','stopped'].includes(latest.status))break;
        if(Date.now()-lastCheckpoint>10000){caseData.base=base;caseData.runId=runId;caseData.lastObservedAt=new Date().toISOString();caseData.lastStatus=latest.status;await persist();lastCheckpoint=Date.now();}
        await sleep(1000);
      }
      caseData.wallMs=Date.now()-start;caseData.run=latest;
      if(latest.parallel?.id)caseData.parallelRun=(await(await fetch(base+'/api/codex/parallel/'+latest.parallel.id)).json()).run;
      caseData.workerCounts=benchmarkWorkerCounts(latest,caseData.parallelRun);
      caseData.actualWorkers=caseData.workerCounts.businessWorkers;caseData.modeMatched=caseData.actualWorkers===config.width;
      caseData.modelVerification=validateBenchmarkModel(latest,caseData.parallelRun,frozen.public.model);
      caseData.tokens=accountParallelTokens(latest,caseData.parallelRun);
      caseData.quality=await verifyFixture(root,config.family);
      caseData.eligible=latest.status==='completed'&&caseData.modeMatched&&caseData.quality.ok&&caseData.modelVerification.matched;
      if(shouldBlockBenchmark(latest)) {
        gatewayBlocked=true;
        evidence.blocked={reason:'模型或验收请求耗尽响应重试，停止派发新实验；故障耗时不用于拟合粒度参数',at:new Date().toISOString()};
      }
      console.log(JSON.stringify({id:config.id,status:latest.status,seconds:caseData.wallMs/1000,workers:caseData.actualWorkers,quality:caseData.quality.passed,eligible:caseData.eligible}));
    }catch(error){caseData.error=error.message;console.log(JSON.stringify({id:config.id,error:error.message}));}
    finally{
      caseData.finishedAt=new Date().toISOString();await persist();
      if(server){server.kill('SIGTERM');await closed;}
      if(configDirectory)await rm(configDirectory,{recursive:true,force:true});
    }
  }
  await Promise.all(Array.from({length:concurrency},async()=>{while(queue.length&&!gatewayBlocked)await experiment(queue.shift());}));
  evidence.design.runtimeRevisionAfter=await runtimeRevision(source);
  evidence.sourceUnchanged=evidence.design.runtimeRevisionAfter===revision;
  evidence.finishedAt=new Date().toISOString();await persist();
  console.log(JSON.stringify({evidence:outputFile,samples:evidence.cases.length,eligible:evidence.cases.filter(c=>c.eligible).length}));
}
