// Matched, isolated CPU/API comparison. Provider credentials are never persisted.
import {readFile,writeFile,mkdir,cp,rename} from 'node:fs/promises';
import {createWriteStream,existsSync} from 'node:fs';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {localNetworkEnvironment} from '../server/network-environment.js';
import {accountParallelTokens,collectParallelTurnTimings} from './parallel-token-accounting.mjs';

const repo=path.resolve(import.meta.dirname,'..');
const evidence=path.join(repo,'test-runs/deepseek-paired-20261102');
const root='/Users/pku1727/Library/Caches/ide-benchmarks/deepseek-paired-20261102';
const node=process.execPath;
const cli='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const api='https://yujianwudi.net/v1',model='deepseek-v4.1-flash';
const args=Object.fromEntries(process.argv.slice(2).filter(v=>v.startsWith('--')).map(v=>{const i=v.indexOf('=');return [v.slice(2,i),v.slice(i+1)];}));
const manifests=(args.manifest||'manifest-local.json').split(',');
const cases=(await Promise.all(manifests.map(f=>readFile(path.join(evidence,f),'utf8').then(JSON.parse)))).flat().filter(c=>!args.cases||args.cases.split(',').includes(c.id));
const secrets=Object.fromEntries((await readFile('/Library/hyf/并行ide/.env','utf8')).split(/\r?\n/).filter(l=>/^\w+=/.test(l)).map(l=>{const i=l.indexOf('=');return [l.slice(0,i),l.slice(i+1).replace(/^['"]|['"]$/g,'')];}));
const network=await localNetworkEnvironment();
const shared={...network,PATH:`${path.dirname(node)}:${network.PATH||''}`,TASK_TREE_GLOBAL_ENV_FILE:'/Library/hyf/并行ide/.env',
  TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'no-global-connections.json'),
  MODEL_AGENT_MAIN_BASE_URL:api,MODEL_AGENT_MAIN_API_KEY:secrets.MODEL_AGENT_MAIN_API_KEY,MODEL_AGENT_MAIN_MODEL:model,
  MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_REASONING_EFFORT:'medium',
  TASK_TREE_PLANNER_BASE_URL:api,TASK_TREE_PLANNER_API_KEY:secrets.MODEL_AGENT_MAIN_API_KEY,TASK_TREE_PLANNER_MODEL:model,
  TASK_TREE_PLANNER_FALLBACK_MODELS:'',TASK_TREE_PLANNER_FALLBACK_BASE_URLS:'',TASK_TREE_PLANNER_REASONING_EFFORT:'medium',
  TASK_TREE_REVIEW_REASONING_EFFORT:'medium',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'270000',MODEL_AGENT_MAIN_COMPACTION_THRESHOLD_TOKENS:'200000',TASK_TREE_NO_OPEN:'1'};
const emit=x=>console.log(JSON.stringify({at:new Date().toISOString(),...x}));
async function save(file,value){await mkdir(path.dirname(file),{recursive:true});await writeFile(file+'.tmp',JSON.stringify(value,null,2)+'\n');await rename(file+'.tmp',file);}
async function command(cmd,argv,options={}){return new Promise((resolve,reject)=>{const {stdoutFile,stderrFile,...spawnOptions}=options;const out=stdoutFile?createWriteStream(stdoutFile):null,err=stderrFile?createWriteStream(stderrFile):null;const p=spawn(cmd,argv,{...spawnOptions,stdio:['ignore','pipe','pipe']});let stdout='',stderr='';p.stdout.on('data',c=>{stdout+=c;out?.write(c);});p.stderr.on('data',c=>{stderr+=c;err?.write(c);});p.once('error',reject);p.once('close',(code,signal)=>{out?.end();err?.end();resolve({code,signal,stdout,stderr});});});}
async function startServer(workspace,folder){
  const log=createWriteStream(path.join(folder,'server.log'),{flags:'a'});
  const p=spawn(node,[path.join(repo,'server.js')],{cwd:repo,env:{...shared,PORT:'0',TASK_TREE_PROJECT_ROOT:workspace},stdio:['ignore','pipe','pipe']});
  p.stderr.pipe(log,{end:false});p.stdout.pipe(log,{end:false});
  const base=await new Promise((resolve,reject)=>{let out='';const t=setTimeout(()=>reject(Error('Server startup failed; see server.log')),30000);p.once('error',reject);p.once('exit',c=>{clearTimeout(t);reject(Error('Server exited '+c));});p.stdout.on('data',c=>{out+=c;const m=out.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(t);resolve(m[1]);}});});
  return {base,p,log};
}
async function single(item,workspace,folder,entry){
  const argv=['exec','--json','--skip-git-repo-check','-s','danger-full-access','-C',workspace,
    '-c','model_provider="deepseek_bench"','-c','model_providers.deepseek_bench.name="DeepSeek benchmark"',
    '-c',`model_providers.deepseek_bench.base_url=${JSON.stringify(api)}`,'-c','model_providers.deepseek_bench.env_key="DEEPSEEK_BENCH_KEY"',
    '-c','model_providers.deepseek_bench.wire_api="responses"','-c','model_providers.deepseek_bench.requires_openai_auth=false',
    '-c','model_reasoning_effort="medium"','-c','approval_policy="never"','-c','model_context_window=270000','-c','model_auto_compact_token_limit=200000',
    '-c',`mcp_servers.task_tree.args=${JSON.stringify([path.join(repo,'scripts/mcp-server.mjs'),'--project-root',workspace])}`,
    '-m',model,
    `${item.prompt}\n\n本题使用单Agent执行：独立完成，不委派其它Agent。允许并发读取和批量工具操作。所有产物写入当前项目。请遵守AGENTS.md，不访问其它参试者或评测答案。`];
  const started=Date.now();entry.startedAt=new Date().toISOString();
  const result=await command(cli,argv,{cwd:workspace,env:{...shared,TASK_TREE_PROJECT_ROOT:workspace,DEEPSEEK_BENCH_KEY:secrets.MODEL_AGENT_MAIN_API_KEY},stdoutFile:path.join(folder,'codex.jsonl'),stderrFile:path.join(folder,'codex.stderr')});
  entry.finishedAt=new Date().toISOString();entry.wallMs=Date.now()-started;
  await writeFile(path.join(folder,'codex.jsonl'),result.stdout);await writeFile(path.join(folder,'codex.stderr'),result.stderr);
  const events=result.stdout.split('\n').filter(Boolean).map(l=>{try{return JSON.parse(l);}catch{return {type:'unparsed',text:l};}});
  const turns=events.filter(e=>e.type==='turn.completed');const failures=events.filter(e=>/failed|error/.test(e.type));
  entry.status=result.code===0&&turns.length?'completed':'failed';entry.exitCode=result.code;entry.errors=failures;
  entry.tokens={inputTokens:turns.reduce((s,e)=>s+(e.usage?.input_tokens||0),0),outputTokens:turns.reduce((s,e)=>s+(e.usage?.output_tokens||0),0),cachedInputTokens:turns.reduce((s,e)=>s+(e.usage?.cached_input_tokens||0),0),complete:turns.length>0&&turns.every(e=>Number.isFinite(e.usage?.input_tokens)),countedTurns:turns.length};
  entry.tokens.totalTokens=entry.tokens.inputTokens+entry.tokens.outputTokens;
  entry.threadId=events.find(e=>e.type==='thread.started')?.thread_id;
  entry.final=events.filter(e=>e.type==='item.completed'&&e.item?.type==='agent_message').map(e=>e.item.text).join('\n');
}
async function multi(item,workspace,folder,entry,base,stateFile){
  const started=Date.now();entry.startedAt=new Date().toISOString();
  const response=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({nodeId:'BENCH',treeId:'method',progress:true,prompt:item.prompt+'\n\n本题使用IDE真实多Agent执行：请拆为2至3个可独立交付且互补的任务并行完成，使用生产planner与worker执行、合并和检查；先统一公共接口，避免重复做同一需求。不要仅输出分工计划，必须交付当前项目真实文件。'})});
  const data=await response.json();if(!response.ok)throw Error(data.error||JSON.stringify(data));entry.runId=data.id;await save(stateFile,entry);
  let run,previous='';
  for(;;){
    const res=await fetch(base+'/api/codex/run/'+entry.runId);if(!res.ok)throw Error('Run polling HTTP '+res.status);
    run=(await res.json()).run;
    await save(path.join(folder,'run-latest.json'),run);
    const progress=JSON.stringify({status:run.status,parallel:run.parallel?.id,jobs:run.parallel?.jobs?.map(j=>j.status),review:run.review?.status});
    if(progress!==previous){previous=progress;emit({event:'progress',case:item.id,arm:'ide-multi',elapsedMs:Date.now()-started,progress:JSON.parse(progress)});}
    if(['completed','failed','stopped'].includes(run.status))break;
    await delay(2000);
  }
  entry.finishedAt=new Date().toISOString();entry.wallMs=Date.now()-started;
  const parallel=run.parallel?.id?(await(await fetch(base+'/api/codex/parallel/'+run.parallel.id)).json()).run:null;
  if(parallel)await save(path.join(folder,'parallel.json'),parallel);
  entry.status=run.status;entry.error=run.error;entry.tokens=accountParallelTokens(run,parallel);entry.turnTimings=collectParallelTurnTimings(run,parallel);
  entry.executionMode=run.executionMode;entry.review=run.review;entry.final=run.output;
  entry.jobs=parallel?.jobs?.map(j=>({id:j.taskId,status:j.status,dependsOn:j.dependsOn,startedAt:j.startedAt,finishedAt:j.finishedAt,error:j.error}));
  entry.actualMulti=Boolean(parallel&&parallel.jobs?.length>1);
}
async function validate(item,workspace,folder){
  const start=Date.now();
  const result=await command(node,[path.join(evidence,'validate.mjs'),item.id,workspace],{cwd:repo,env:network});
  await writeFile(path.join(folder,'validation.log'),result.stdout+result.stderr);
  return {passed:result.code===0,exitCode:result.code,wallMs:Date.now()-start,output:result.stdout+result.stderr};
}
async function trial(item,arm){
  const folder=path.join(evidence,'results',item.id,arm);await mkdir(folder,{recursive:true});const stateFile=path.join(folder,'state.json');
  if(existsSync(stateFile)){const old=JSON.parse(await readFile(stateFile,'utf8'));if(old.finishedAt){emit({event:'reuse_finished',case:item.id,arm,status:old.status});return old;}throw Error('Unfinished trial exists, inspect checkpoint before resume: '+stateFile);}
  const workspace=path.join(root,'trials',item.id,arm);await mkdir(path.dirname(workspace),{recursive:true});
  if(existsSync(workspace))throw Error('Existing trial directory, refusing overwrite: '+workspace);
  await cp(item.baseline,workspace,{recursive:true});
  const entry={caseId:item.id,arm,model,baseUrl:api,workspace,prompt:item.prompt,createdAt:new Date().toISOString(),status:'preparing',costBoundary:'All native harness requests; external validation separately reported',contextWindow:270000,compactionThreshold:200000};
  await save(stateFile,entry);let server;
  try{
    server=await startServer(workspace,folder);entry.base=server.base;await save(stateFile,entry);emit({event:'start',case:item.id,arm,base:entry.base});
    if(arm==='codex-single')await single(item,workspace,folder,entry);else await multi(item,workspace,folder,entry,server.base,stateFile);
    entry.validation=await validate(item,workspace,folder);
    entry.patch=await command('git',['diff','--stat','HEAD'],{cwd:workspace});
  }catch(error){entry.status='harness-failed';entry.error=error.stack;entry.finishedAt=new Date().toISOString();}
  finally{await save(stateFile,entry);server?.p.kill('SIGTERM');server?.log.end();}
  emit({event:'finished',case:item.id,arm,status:entry.status,wallMs:entry.wallMs,tokens:entry.tokens,passed:entry.validation?.passed,error:entry.error});
  return entry;
}
// Two independent matched pairs at a time (4 entry agents plus IDE children).
const queue=cases.flatMap(item=>(args.arms||'codex-single,ide-multi').split(',').map(arm=>({item,arm})));
const results=[];const width=Math.min(Number(args.width||4),queue.length,8);
await Promise.all(Array.from({length:width},async()=>{while(queue.length){const {item,arm}=queue.shift();try{results.push(await trial(item,arm));}catch(error){emit({event:'dispatch_failed',case:item.id,arm,error:error.message});}}}));
await save(path.join(evidence,`summary-${args.label||'local'}.json`),{finishedAt:new Date().toISOString(),model,api,width,results,limitations:['Small exploratory matched sample; no general statistical superiority claim.','Codex vs IDE compares complete harnesses; parallelism is not isolated causally.','Concurrent pairs share upstream throughput; inspect overlap and API retries.','Provider-reported token counts may exclude failed unreported requests.']});
