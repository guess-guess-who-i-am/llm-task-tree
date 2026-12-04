// Observe ordinary requests through the actual IDE endpoint. No fixed worker
// count, no "please parallelize" in user requests, no required tool choice.
import {mkdtemp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {accountParallelTokens,collectParallelTurnTimings} from './parallel-token-accounting.mjs';

const source=path.resolve(import.meta.dirname,'..');
const arg=name=>process.argv.find(value=>value.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const label=arg('label')||'current';
const selected=(arg('cases')||'SMALL,BATCH,DOCUMENT,CODE,DEPENDENT').split(',');
const stamp=new Date().toISOString().replace(/[:.]/g,'-');
const reportFile=path.join(source,`docs/parallel-adoption-${label}-${stamp}.json`);
const cases=[
  {id:'SMALL',kind:'tiny',prompt:'将 tiny/label.txt 中的“运行”改成“执行”，保留末尾换行。这次只改这一个词。',files:['tiny/label.txt']},
  {id:'BATCH',kind:'tiny-batch',prompt:'将 labels/ 里的四个纯文本文件中的“旧标签”全部改为“新标签”，保留各自编号和换行。不需要其它改动。',files:['labels/1.txt','labels/2.txt','labels/3.txt','labels/4.txt']},
  {id:'DOCUMENT',kind:'independent-substantial',prompt:'完成四章面向工程师的中文教程，写入 chapters/01.md 至 04.md。每章600—900汉字，分别讲解：01请求重试与幂等，02依赖与关键路径，03LRU与TTL，04消息确认与恢复。每章用自己的具体问题、逐步可核算例子、常见错误组织内容。必须分别讲清：幂等键为何避免重复副作用；A用6分钟、B用9分钟、C依赖两者且用4分钟，墙钟13分钟而总工作量19分钟；容量2时写a/b、读a、写c淘汰b且TTL过期不能读取；消息持久化成功后才能确认且恢复后不接管别人的工作。标题层级统一，必须实际写出完整章节，不只列提纲。',files:['chapters/01.md','chapters/02.md','chapters/03.md','chapters/04.md']},
  {id:'CODE',kind:'independent-substantial',prompt:'实现 tools/cache.mjs、tools/ready.mjs 和 tools/csv.mjs 三个无外部依赖的模块，并写各自的可执行 node:test 测试。cache.mjs 导出 createCache({capacity,ttlMs,now})，now是注入的时钟函数，返回get(key)/set(key,value)，get未命中为undefined，读取命中更新LRU，容量满淘汰最旧，过期时间从set计算且边界now>=expiresAt为过期。ready.mjs导出async runJobs(jobs)，jobs元素{id,dependsOn,run}，只按真实依赖立即启动全部就绪job，返回按id索引的结果对象；重复id、缺失依赖、环要在执行run前抛错，不能用固定批次等待。csv.mjs导出parseCsv(text)返回二维字符串数组，支持逗号、双引号字段、转义双引号、字段内CRLF、文件CRLF和末尾换行不多造空行；引号未闭合抛错，空输入返回[]。不要相互导入这三个模块。只交付实现和相应测试，实际运行测试。',files:['tools/cache.mjs','tools/ready.mjs','tools/csv.mjs']},
  {id:'SAME_FILE',kind:'independent-substantial-heldout',prompt:'请实际写出 design.md，作为一个离线笔记应用的工程设计，不是提纲。全文至少2000汉字，包含三个各有详细例子与失败场景的部分：离线编辑与冲突合并、附件内容寻址与去重、全文检索与增量索引。明确各自的数据结构、状态转换、持久化边界与验收办法；避免用“以后完善”替代本次正文。已确定接口：笔记有稳定noteId和revision；附件按SHA-256寻址；搜索索引是可重建派生物、不替代笔记原文。三个部分各自说明与这些接口怎样配合，全文标题层级一致。',files:['design.md']},
  {id:'DEPENDENT',kind:'tiny-dependent',prompt:'读取 chain/input.json，把整数数组去重后升序排列，将结果JSON写入 chain/sorted.json，再读取这个实际文件计算总和，将十进制总和和换行写入 chain/sum.txt。两份输出都要实际保存，不做其它扩展。',files:['chain/sorted.json','chain/sum.txt']}
].filter(item=>selected.includes(item.id));
// Independent cases must not share a Git baseline. Otherwise one case's
// integration cancels/restarts another's reviewer and pollutes its evidence.
if(cases.length>1){
  const results=await Promise.all(cases.map(item=>new Promise(resolve=>{
    const child=spawn(process.execPath,[import.meta.filename,`--label=${label}-${item.id.toLowerCase()}`,`--cases=${item.id}`],{stdio:'inherit'});
    child.once('error',error=>resolve({id:item.id,error:error.message,exitCode:1}));
    child.once('close',exitCode=>resolve({id:item.id,exitCode}));
  })));
  console.log(JSON.stringify({event:'isolated_matrix_finished',label,results}));
  process.exit(results.some(item=>item.exitCode!==0)?1:0);
}
const root=await mkdtemp(path.join(os.tmpdir(),`parallel-adoption-${label}-`));
const tree=['# LLM Task Graph','## ROOT - 合成执行方式验证','- Problem: 按用户要求交付实际成果，微小任务不增加多余开销。','- Metrics: 产物真实、内容正确，不修改其它项目。',...cases.flatMap(item=>[`## ${item.id} - ${item.id}`,'- Problem: '+item.prompt,'- NextIdea: 完成用户指定的实际交付物。']),'# GraphState','- Current: ROOT',`- Next: ${cases[0].id}`,'# Edges',''].join('\n');
await writeFile(path.join(root,'task-tree.md'),tree);
await writeFile(path.join(root,'AGENTS.md'),'# 合成任务\n仅执行当前用户要求，所有输入输出均在本项目内。不访问其它项目或秘密，不联网。任务完成以实际文件内容为准，不以口头报告代替。\n');
for(const dir of ['tiny','labels','chapters','tools','chain'])await mkdir(path.join(root,dir));
await writeFile(path.join(root,'tiny/label.txt'),'运行\n');
for(let i=1;i<=4;i++)await writeFile(path.join(root,`labels/${i}.txt`),`${i} 旧标签\n`);
await writeFile(path.join(root,'chain/input.json'),'[3,1,3,2]\n');
const report={createdAt:new Date().toISOString(),label,root,design:{endpoint:'/api/codex/run',fixedWidth:false,requestMentionsParallel:false,fullRuntime:true,projectIsolation:'per-case',
  limitations:['小样本真实模型行为，不是普适采纳率或性能保证。','不同任务同时运行，共享上游吞吐，不能当独立性能基准。','微小批量和真实依赖是反例，不能用全体任务并发率越高越好评价。']},sourceHashes:{},cases:[]};
for(const file of ['server/adaptive-node-execution.js','server/execution-reassessment.js','server/codex-coordinator.js','server.js'])report.sourceHashes[file]=createHash('sha256').update(await readFile(path.join(source,file))).digest('hex');
let saveQueue=Promise.resolve();
const save=()=>{const snapshot=JSON.stringify(report,null,2)+'\n';return saveQueue=saveQueue.catch(()=>{}).then(()=>writeFile(reportFile,snapshot));};
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function quality(item){
  const contents=await Promise.all(item.files.map(file=>readFile(path.join(root,file),'utf8')));
  if(item.id==='SMALL')return {passed:contents[0]==='执行\n'};
  if(item.id==='BATCH')return {passed:contents.every((text,i)=>text===`${i+1} 新标签\n`)};
  if(item.id==='DEPENDENT')return {passed:JSON.stringify(JSON.parse(contents[0]))==='[1,2,3]'&&contents[1]==='6\n'};
  if(item.id==='DOCUMENT'){
    const lengths=contents.map(text=>(text.match(/\p{Script=Han}/gu)||[]).length);
    const facts=[/幂等/.test(contents[0]),/13/.test(contents[1])&&/19/.test(contents[1]),/TTL|过期/.test(contents[2]),/持久化/.test(contents[3])&&/确认/.test(contents[3])];
    return {passed:lengths.every(n=>n>=600&&n<=900)&&facts.every(Boolean),lengths,facts,semanticGate:'生产最终检查器核对完整目标；此处程序只验证长度和最低事实，不声称全面语义正确'};
  }
  if(item.id==='SAME_FILE'){
    const text=contents[0],hanChars=(text.match(/\p{Script=Han}/gu)||[]).length;
    const facts=[/noteId/.test(text),/revision/.test(text),/SHA-256/.test(text),/重建/.test(text),/冲突/.test(text),/增量/.test(text)];
    return {passed:hanChars>=2000&&facts.every(Boolean),hanChars,facts,semanticGate:'生产最终检查器核对目标、接口和失败场景；词项检查不替代语义判断'};
  }
  const program=`import assert from 'node:assert/strict';
const {createCache}=await import('./tools/cache.mjs');let time=0;const cache=createCache({capacity:2,ttlMs:10,now:()=>time});cache.set('a',1);cache.set('b',2);assert.equal(cache.get('a'),1);cache.set('c',3);assert.equal(cache.get('b'),undefined);time=10;assert.equal(cache.get('a'),undefined);
const {runJobs}=await import('./tools/ready.mjs');let releaseA,releaseB;const order=[];const result=runJobs([{id:'a',dependsOn:[],run:()=>new Promise(resolve=>{order.push('a');releaseA=()=>resolve(2);})},{id:'b',dependsOn:[],run:()=>new Promise(resolve=>{order.push('b');releaseB=()=>resolve(3);})},{id:'c',dependsOn:['a','b'],run:()=>{order.push('c');return 5;}}]);await new Promise(resolve=>setTimeout(resolve,20));assert.deepEqual(order,['a','b']);releaseA();releaseB();assert.deepEqual(await result,{a:2,b:3,c:5});let ran=false;await assert.rejects(async()=>runJobs([{id:'a',dependsOn:['missing'],run:()=>{ran=true;}}]));assert.equal(ran,false);
const {parseCsv}=await import('./tools/csv.mjs');assert.deepEqual(parseCsv(''),[]);assert.deepEqual(parseCsv('a,b\\r\\n1,"x,y"\\r\\n'),[['a','b'],['1','x,y']]);assert.deepEqual(parseCsv('"x""y","a\\r\\nb"'),[['x"y','a\\r\\nb']]);assert.throws(()=>parseCsv('"unfinished'));console.log('external acceptance passed');`;
  const child=spawn(process.execPath,['--input-type=module','-e',program],{cwd:root,stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',v=>output+=v);child.stderr.on('data',v=>output+=v);
  const code=await new Promise(resolve=>child.once('close',resolve));return {passed:code===0,output};
}
let child,closed;
try{
  const environment=await localNetworkEnvironment();
  child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,stdio:['ignore','pipe','pipe'],env:{...environment,PATH:`${path.dirname(process.execPath)}:${environment.PATH||''}`,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',TASK_TREE_QUALITY_MODE:'advisory',TASK_TREE_NO_OPEN:'1'}});
  closed=new Promise(resolve=>child.once('exit',resolve));child.stderr.on('data',()=>{});
  const base=await new Promise((resolve,reject)=>{let output='';const timer=setTimeout(()=>reject(new Error('fixture startup timeout')),20000);child.stdout.on('data',chunk=>{output+=chunk;const match=output.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});child.once('error',reject);});
  report.base=base;await save();console.log(JSON.stringify({event:'server_started',label,base,root,reportFile}));
  await Promise.all(cases.map(async item=>{
    const started=Date.now();const entry={id:item.id,kind:item.kind,startedAt:new Date().toISOString(),prompt:item.prompt};report.cases.push(entry);await save();
    try{
      const response=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({nodeId:item.id,prompt:item.prompt,treeId:'method',progress:true})});const accepted=await response.json();if(!response.ok)throw new Error(accepted.error);entry.runId=accepted.id;await save();
      let run,firstSplitMs=null;
      for(;;){
        run=(await(await fetch(base+'/api/codex/run/'+accepted.id)).json()).run;
        if(run.parallel?.id&&firstSplitMs===null){firstSplitMs=Date.now()-started;console.log(JSON.stringify({event:'split_observed',label,id:item.id,firstSplitMs,jobs:run.parallel.jobs?.length}));}
        if(['completed','failed','stopped'].includes(run.status))break;
        await delay(1500);
      }
      const parallel=run.parallel?.id?(await(await fetch(base+'/api/codex/parallel/'+run.parallel.id)).json()).run:null;
      let validation;try{validation=await quality(item);}catch(error){validation={passed:false,error:error.message};}
      Object.assign(entry,{status:run.status,error:run.error,wallMs:Date.now()-started,firstSplitMs,adopted:Boolean(parallel),executionMode:run.executionMode,
        timing:run.timing,tokens:accountParallelTokens(run,parallel),turnTimings:collectParallelTurnTimings(run,parallel),quality:validation,output:run.output,
        jobs:parallel?.jobs?.map(job=>({taskId:job.taskId,parentTaskId:job.parentTaskId,title:job.title,instruction:job.instruction,dependsOn:job.dependsOn,workEstimate:job.workEstimate,status:job.status,startedAt:job.startedAt,finishedAt:job.finishedAt,error:job.error,changedFiles:job.changedFiles})),
        sharedContract:parallel?.sharedContract,review:run.review,
        events:(run.events||[]).filter(event=>['worker/phase','worker/status','completed','failed'].includes(event.type)),
        parallelEvents:parallel?.events?.filter(event=>['worker_started','job_started','worker_completed','job_completed'].includes(event.type))});
    }catch(error){Object.assign(entry,{status:'harness-failed',error:error.message,wallMs:Date.now()-started});}
    await save();console.log(JSON.stringify({event:'case_completed',label,id:item.id,status:entry.status,adopted:entry.adopted,jobs:entry.jobs?.length,wallMs:entry.wallMs,quality:entry.quality}));
  }));
  report.finishedAt=new Date().toISOString();report.passed=report.cases.every(item=>item.status==='completed'&&item.quality?.passed);await save();process.exitCode=report.passed?0:1;
}catch(error){report.error=error.message;await save();process.exitCode=1;}
finally{console.log(JSON.stringify({event:'experiment_finished',label,reportFile,passed:report.passed,error:report.error}));child?.kill('SIGTERM');if(closed)await closed;}
