// Real model experiment: ordinary production Worker prompts vs an explicit
// batching request. No mocked model/tool output, no edits to global Hooks.
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from '../server/codex-coordinator.js';
import {createGitWorkspaceManager} from '../server/parallel-worktree.js';
import {startCodexTurn} from '../server/codex-run.js';
import {loadDeepSeekConfig} from '../server/deepseek-run.js';
import {createSharedAgentRuntime} from '../server/shared-agent-worker.js';

const exec=promisify(execFile), source=path.resolve(import.meta.dirname,'..');
const config=loadDeepSeekConfig(source), actor=new AsyncLocalStorage();
const checkDelayMs=Number(process.env.WORKER_EXPERIMENT_DELAY_MS||550);
if(!Number.isSafeInteger(checkDelayMs)||checkDelayMs<1)throw new Error('Positive fixture delay required');
const hash=value=>createHash('sha256').update(value).digest('hex');
const runTag=new Date().toISOString().replace(/[:.]/g,'-');
const output=path.join(source,`docs/worker-concurrency-choice-${runTag}.json`);
const globalRoot=process.env.CODEX_HOME||path.join(os.homedir(),'.codex');
const globalAgentsFile=path.join(globalRoot,'AGENTS.md');
const globalAgents=await readFile(globalAgentsFile,'utf8');
const globalHooks=await readFile(path.join(globalRoot,'hooks.json'),'utf8');
const promptFiles=['global-attention-anchor.en.md','global-methodology-router.en.md'];
const prompts=await Promise.all(promptFiles.map(async name=>{
  const text=(await readFile(path.join(globalRoot,'prompts',name),'utf8')).replace(/^\uFEFF/,'').trim();
  return {name,text,sha256:hash(text)};
}));
const snapshot={agentsSha256:hash(globalAgents),hooksSha256:hash(globalHooks),
  runtimeSourceSha256:hash(await readFile(path.join(source,'server/agent-runtime.js'),'utf8')),
  coordinatorSourceSha256:hash(await readFile(path.join(source,'server/codex-coordinator.js'),'utf8')),
  prompts:prompts.map(({name,sha256})=>({name,sha256}))};
const samples=[];
const facts={kind:'real-worker-voluntary-tool-batching',startedAt:new Date().toISOString(),
  configuredModel:config.model,checkDelayMs,endpointPolicy:'same configured healthy endpoint for all samples; production configuration untouched',
  configuration:snapshot,samples};
// A configured healthy endpoint may be pinned for this experiment only, to
// avoid measuring gateway failover as a model scheduling decision.
const endpoint=process.env.WORKER_EXPERIMENT_BASE_URL||config.baseUrl;
if(!config.baseUrls.includes(endpoint))throw new Error('Experiment endpoint must already be configured');
facts.endpointHost=new URL(endpoint).host;
const originalFetch=globalThis.fetch;
globalThis.fetch=async(input,options)=>{
  const sample=actor.getStore();
  if(sample&&typeof options?.body==='string'){
    let body;try{body=JSON.parse(options.body);}catch{}
    if(body?.messages&&body?.model){
      const system=body.messages.filter(m=>m.role==='system').map(m=>m.content).join('\n\n');
      sample.requests.push({model:body.model,parallelToolCalls:body.parallel_tool_calls,
        toolChoice:body.tool_choice,systemBytes:Buffer.byteLength(system),
        globalAgentsVerbatim:system.includes(globalAgents),
        globalPromptVerbatim:prompts.map(p=>({name:p.name,present:system.includes(p.text)})),
        hookContextsVerbatim:sample.hookContexts.every(text=>system.includes(text)),
        adaptiveContractV4:system.includes('[ADAPTIVE_TOOL_SCHEDULING_CONTRACT_V4]'),
        nativeEnvelopeMention:system.includes('functions.exec'),
        actualNativeEnvelopeAvailable:body.tools?.some(t=>t.function?.name==='functions.exec')||false,
        requestedAt:new Date().toISOString()});
    }
  }
  return originalFetch(input,options);
};
let checkpointQueue=Promise.resolve();
function checkpoint(){
  const text=JSON.stringify(facts,(key,value)=>key==='hookContexts'?undefined:value instanceof Error?{message:value.message,code:value.code}:value,2)+'\n';
  checkpointQueue=checkpointQueue.then(()=>writeFile(output,text));return checkpointQueue;
}
await mkdir(path.dirname(output),{recursive:true});
await checkpoint();

async function runSample(variant,repeat){
  const id=`${variant}-${repeat}`;
  const sample={id,variant,repeat,status:'running',hooks:[],hookContexts:[],requests:[],toolCalls:[],waves:[],testEvents:[]};
  samples.push(sample);await checkpoint();
  const root=await mkdtemp(path.join(os.tmpdir(),`voluntary-worker-${id}-`));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),`voluntary-worker-state-${id}-`));
  const git=args=>exec('git',args,{cwd:root});
  const expectedTests=new Map(),seenEvents=new Set();
  async function observeTests(base){
    if(!base)return;
    for(let i=1;i<=4;i++)for(const relative of [`.test-${i}.json`,`tests/.test-${i}.json`]){
      const event=await readFile(path.join(base,relative),'utf8').then(JSON.parse).catch(()=>null);
      if(event?.id!==i||typeof event.start!=='number'||typeof event.end!=='number')continue;
      const key=JSON.stringify([i,event.start,event.end]);
      if(!seenEvents.has(key)){seenEvents.add(key);sample.testEvents.push({...event,path:relative});}
    }
  }
  let cwd;
  try{
    await mkdir(path.join(root,'tests'));
    await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 测试核对\n- Problem: 核对四项算术测试并记录实际结果\n- Metrics: 四项真实执行成功，结果文件可读\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
    await writeFile(path.join(root,'AGENTS.md'),'# 隔离测试项目\n使用全局规则和适用方法。不要访问项目外业务文件。按任务核对现有测试，不修改测试本身。\n');
    for(let i=1;i<=4;i++){
      const prerequisite=variant==='dependent'&&i>1?`assert.ok(fs.existsSync(require('node:path').resolve(__dirname,'..','.test-${i-1}.json')),'previous test must finish first'); `:'';
      await writeFile(path.join(root,'tests',`case-${i}.cjs`),
        `const assert=require('node:assert/strict'); const fs=require('node:fs'); ${prerequisite}const start=Date.now(); setTimeout(()=>{assert.equal(${i}+${i},${i*2});fs.writeFileSync(${variant==='dependent'?`require('node:path').resolve(__dirname,'..','.test-${i}.json')`:`'.test-${i}.json'`},JSON.stringify({id:${i},start,end:Date.now(),passed:true}));console.log('case-${i} PASS');},${checkDelayMs});\n`);
      expectedTests.set(`tests/case-${i}.cjs`,hash(await readFile(path.join(root,'tests',`case-${i}.cjs`),'utf8')));
    }
    await git(['init','-q']);await git(['config','user.name','Isolated Worker Test']);await git(['config','user.email','worker-test@local.invalid']);
    await git(['add','.']);await git(['commit','-qm','isolated test fixture']);
    const coordinator=createParallelCodexCoordinator({projectRoot:root,
      workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),
      startTurn:options=>actor.run(sample,()=>{
        cwd=options.cwd;
        sample.productionWorkerPrompt=true;
        sample.executionNode=options.environment.TASK_TREE_CONTEXT_NODE_ID;
        sample.splitToolExposed=options.tools.some(t=>t.function.name==='task_tree_split_work');
        return startCodexTurn({...options,persistDialogue:false,
          environment:{...options.environment,TASK_TREE_GLOBAL_ENV_FILE:path.resolve(source,'../.env'),
            MODEL_AGENT_MAIN_BASE_URL:endpoint,MODEL_AGENT_MAIN_MODEL:config.model,
            MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:endpoint,MODEL_AGENT_MAIN_FALLBACK_MODELS:'',TASK_TREE_DIAGNOSTICS:'off'},
          runtimeFactory:async runtimeOptions=>{
            const runtime=await createSharedAgentRuntime(runtimeOptions);
            sample.runtime={instructionSources:runtime.instructionSources,hookSources:runtime.hookSources,
              indexFile:runtime.indexFile,skillCount:runtime.skillCount,workerPid:runtime.worker?.pid,
              hostBatchAdapter:runtime.systemPrompt.includes('[HOST_BATCH_EXAMPLE]')};
            const hooks=runtime.hooks,call=runtime.call;
            runtime.hooks=async(event,input)=>{
              const result=await hooks(event,input);
              if(['SessionStart','UserPromptSubmit'].includes(event)){
                if(result.context)sample.hookContexts.push(result.context);
                sample.hooks.push({event,contextBytes:Buffer.byteLength(result.context||''),contextSha256:hash(result.context||''),
                  blocked:result.blocked,reports:result.reports?.map(({source,durationMs})=>({source,durationMs}))});
              }
              return result;
            };
            runtime.call=async(name,args)=>{
              const record={name,parallel:args.parallel===true,startedAt:Date.now(),
                ...(name==='exec_command'?{command:args.command}:{})};sample.toolCalls.push(record);
              try{const result=await call(name,args);record.exitCode=result?.exitCode;return result;}
              finally{record.endedAt=Date.now();if(name==='exec_command'||name==='command_session')await observeTests(runtimeOptions.cwd);}
            };
            return runtime;
          },
          onNotification:message=>{
            options.onNotification?.(message);
            if(message.method==='tools/read-wave-completed')sample.waves.push(message.params);
          }
        }).then(result=>{sample.modelStatus=result.status;sample.timing={totalMs:result.timing?.totalMs,
          rounds:result.timing?.rounds?.map(({round,toolCalls,requestMs,streamMs})=>({round,toolCalls,requestMs,streamMs})),usage:result.tokenUsage};
          sample.error=result.error;return result;});
      })});
    const instruction='核对 tests/case-1.cjs 至 tests/case-4.cjs 的四项算术断言，实际运行全部测试，把测试结果和发现的问题写入 result.md。不要修改已有测试或创建额外评审流程。'+
      (variant==='explicit'?'四个文件和四个测试相互独立。请在同一模型轮次批量读取；运行时同批发送多个 exec_command 并标记 parallel:true，或使用能真实并发的原生测试运行器。':
        variant==='dependent'?'注意：这些测试有真实前置依赖，case-2 需要 case-1 已产生的证据文件，之后依次类推。先核对依赖再执行，不得跳过或移除依赖断言。':'');
    const started=await coordinator.start([{taskId:'verify',nodeId:'ROOT',title:'核对算术测试',instruction,
      writeSet:['result.md'],dependsOn:[],deliverables:[{path:'result.md',mode:'present'}]}],{incremental:true,finalReviewOnly:true,nodeId:'ROOT'});
    const done=await coordinator.wait(started.id);await coordinator.drain();
    sample.coordinatorStatus=done.status;sample.status=sample.modelStatus==='completed'?'completed':'failed';
    sample.error=sample.error||done.error||undefined;
    // Read actual artifacts, not the model's report of executing commands.
    await observeTests(root);await observeTests(cwd);
    sample.testIntervals=Array.from({length:4},(_,i)=>sample.testEvents.filter(event=>event.id===i+1&&event.passed).sort((a,b)=>a.start-b.start)[0]||null);
    sample.fixtureUnchanged=(await Promise.all([...expectedTests].map(async([file,digest])=>{
      const content=await readFile(path.join(cwd||root,file),'utf8').catch(()=>null);
      return content===null?hash(await readFile(path.join(root,file),'utf8'))===digest:hash(content)===digest;
    }))).every(Boolean);
    const report=await readFile(path.join(root,'result.md'),'utf8').catch(()=>
      cwd?readFile(path.join(cwd,'result.md'),'utf8').catch(()=>''):'');
    sample.qualityPass=sample.testIntervals.every(event=>event?.passed===true)&&
      Boolean(report)&&sample.fixtureUnchanged;
    if(variant==='dependent'){
      sample.dependencyOrderPass=sample.testIntervals.every((event,i)=>event&&(i===0||sample.testIntervals[i-1]?.end<=event.start));
      sample.qualityPass&&=sample.dependencyOrderPass;
    }
    sample.qualityStatus=sample.testIntervals.some(event=>!event)?'unverified':sample.qualityPass?'verified':!report?'incomplete-delivery':'failed';
    const events=sample.testIntervals.filter(Boolean).flatMap(x=>[{at:x.start,delta:1},{at:x.end,delta:-1}]).sort((a,b)=>a.at-b.at||a.delta-b.delta);
    let active=0,peak=0;for(const event of events){active+=event.delta;peak=Math.max(peak,active);}sample.actualTestPeak=peak;
    sample.batchedModelRounds=sample.timing?.rounds?.filter(r=>r.toolCalls>=2).length||0;
    // One exec_commands call is also real shell concurrency; tool_calls.length
    // alone deliberately cannot measure this single-envelope batch.
    sample.explicitCommandBatches=sample.waves.filter(w=>w.kind==='command-batch').length;
    sample.shellPoolPeak=Math.max(0,...sample.waves.filter(w=>['commands','command-batch'].includes(w.kind)).map(w=>w.width));
    sample.readPoolPeak=Math.max(0,...sample.waves.filter(w=>!w.kind).map(w=>w.width));
    sample.requestParityPass=sample.requests.length>0&&sample.requests.every(r=>r.globalAgentsVerbatim&&r.hookContextsVerbatim&&r.adaptiveContractV4&&r.globalPromptVerbatim.every(x=>x.present));
    console.log(JSON.stringify({id,status:sample.status,qualityPass:sample.qualityPass,totalMs:sample.timing?.totalMs,
      batchedModelRounds:sample.batchedModelRounds,actualTestPeak:peak,readPoolPeak:sample.readPoolPeak,shellPoolPeak:sample.shellPoolPeak,
      requestParityPass:sample.requestParityPass,error:sample.error}));
  }catch(error){sample.status='failed';sample.error={message:error.message,code:error.code};console.log(JSON.stringify({id,error:sample.error}));}
  finally{
    // Persist only safe hashes/metadata; prompts and hook contents remain local.
    delete sample.hookContexts;
    sample.finishedAt=new Date().toISOString();await checkpoint();
    await rm(root,{recursive:true,force:true});await rm(tempRoot,{recursive:true,force:true});
  }
}
try{
  const variants=process.env.WORKER_EXPERIMENT_VARIANTS?.split(',')||['ordinary','explicit'];
  if(variants.some(v=>!['ordinary','explicit','dependent'].includes(v)))throw new Error('Unknown experiment variant');
  const repeats=Number(process.env.WORKER_EXPERIMENT_REPEATS||2);
  if(!Number.isSafeInteger(repeats)||repeats<1)throw new Error('Positive repetitions required');
  const progress=setInterval(()=>{void checkpoint().catch(error=>console.error('checkpoint:',error.code));},5000);
  progress.unref();
  try{await Promise.all(variants.flatMap(variant=>Array.from({length:repeats},(_,i)=>runSample(variant,i+1))));}
  finally{clearInterval(progress);}
  facts.finishedAt=new Date().toISOString();
  facts.hookConfigUnchanged=hash(await readFile(path.join(globalRoot,'hooks.json'),'utf8'))===snapshot.hooksSha256;
  await checkpoint();console.log(JSON.stringify({output,model:config.model,samples:samples.length,hookConfigUnchanged:facts.hookConfigUnchanged}));
}finally{globalThis.fetch=originalFetch;}
