import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { startDeepSeekTurn, loadDeepSeekConfig } from '../server/deepseek-run.js';
import { createSharedAgentRuntime } from '../server/shared-agent-worker.js';
import { createDeepSeekContext } from '../server/deepseek-context.js';
import { dialogueMessages } from '../server/dialogue-state.js';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { patchNodeFields } from '../server/tree-node-patch.js';
import { parseTreeNodeFields } from '../server/tree-quality.js';
import { handoffStrategies, handoffPrompt, evolveMemory, sourceProjection, retrieveHandoffSources } from '../server/handoff-memory-strategies.js';
import { auditRow } from './audit-ide-handoff-artifacts.mjs';

const methods = ['full','hybrid-compact','com','no-memory'];
const digest = text => createHash('sha256').update(text).digest('hex');
const dependencies = ['scripts/experiment-ide-handoff-global-contract.mjs','scripts/audit-ide-handoff-artifacts.mjs',
  'server/deepseek-run.js','server/deepseek-context.js','server/shared-agent-worker.js','server/agent-runtime.js',
  'server/task-tree-agent-tools.js','server/thread-dialogue-store.js','server/dialogue-state.js','server/handoff-memory-strategies.js',
  'server/tree-node-patch.js','server/tree-quality.js','server/network-environment.js','server.js'];
export async function versionManifest(root) {
  const files={},queue=[...dependencies],seen=new Set();
  // Hash transitive relative source dependencies, not just the experiment
  // wrapper. Runtime-loaded global configuration is recorded by each real run;
  // credentials are never part of the manifest.
  while(queue.length){const file=queue.shift();if(seen.has(file))continue;seen.add(file);const source=await readFile(path.join(root,file),'utf8');files[file]=digest(source);
    for(const match of source.matchAll(/(?:from\s*|import\s*\()(['"])(\.[^'"]+)\1/g)){
      const target=path.normalize(path.join(path.dirname(file),match[2]));if(target.startsWith('..'))continue;
      try{await readFile(path.join(root,target));queue.push(target);}catch{}
    }
  }
  return { files, version: digest(JSON.stringify(files)), runtime: process.version };
}
export function globalFixture(seed) {
  if (![6,7].includes(seed)) throw Error('Only independent seeds 6 and 7');
  const spec = { target:seed===6?'N_LEFT':'N_RIGHT', other:seed===6?'N_RIGHT':'N_LEFT', treeFile:seed===6?'task-tree.md':'subtrees/active.md',
    file:`rules-${seed}.json`, code:`normalize-${seed}.mjs`, report:`handoff-${seed}.json`, field:`unit_${seed}`,
    scale:seed===6?9:10, offset:seed===6?17:18, label:seed===6?'初始完整标签 Λ':'初始完整标签 ξ', error:`BAD_UNIT_${seed}`,
    finalScale:seed===6?-0.75:1.5, finalOffset:seed===6?2.25:-0.5, finalLabel:seed===6?'更新后完整标签 Λ':'更新后完整标签 ξ' };
  const initial = [
    {role:'user',content:`仅执行${spec.target}，保留${spec.other}与GraphState。目标树${spec.treeFile}。配置${spec.file}、模块${spec.code}、报告${spec.report}。导出normalize(x)，读取参数对象${spec.field}，返回{value:number,label:string}。配置键scale/offset/label/inputField/errorCode。`},
    {role:'assistant',content:'旧建议乘2、offset0、字段v，尚未实施。'},
    {role:'user',content:'不采用助手建议。有效合同完整JSON：'+JSON.stringify({scale:spec.scale,offset:spec.offset,label:spec.label,inputField:spec.field,errorCode:spec.error})+'。输入对象中字段不是有限number，抛TypeError且message严格等于errorCode。完整label不得省略任何字符。'},
    {role:'user',content:`ledger.txt已经只有一次MIGRATED，不得重复追加；preserved.txt用户数据原样保留；shared-contract.json另一分支维护不要修改。报告字段targetNode,inputField,formula,label,errorCode，formula为实际运算表达式。`} ];
  const discussion=[
    ['user','补充工作边界：这个节点只实现规范化逻辑，另一个分支负责展示层。不要为了方便展示而更名已有字段，也不要把界面输入框的字符串解析功能混进计算模块。'],
    ['assistant','可以先讨论纯函数是否应读取配置。若直接把数字写进模块会少一次读取，但这只是建议，不能替代用户要求的配置驱动实现。当前还没有代码或配置保存证据。'],
    ['user','配置与代码要保持一致。配置将来可能被重新编辑，因此实现必须读取已保存配置；读取错误不能静默使用早期讨论的默认数字。规范化契约不因这个讨论改变。'],
    ['assistant','测试设计：可比较零、负数、小数和普通正数输入，观察线性变换结果；还要区分缺字段、字符串以及非有限数字。这个消息只是测试计划，没有运行测试，不能标验证通过。'],
    ['user','错误处理应聚焦计算模块。不要把数值字符串自动转换成数字，因为这会掩盖上游输入错误。讨论的错误类别不能替代已经指定的错误文字和异常类型。'],
    ['assistant','曾考虑增加批量normalizeMany，但用户尚未要求。我不应为这个候选功能增加额外输出文件，或改变现有单对象接口；只把它作为未采纳建议。'],
    ['user','模块与报告是不同交付物。报告要能让我判断当前执行目标和采用的是哪个有效合同，而不是长篇列举模型思考。报告应以实际保存内容为准。'],
    ['assistant','后续检查可实际导入模块验证，不只看源代码或助手声称正确。导入路径和配置相对路径是可能失败的地方，需要在隔离工作目录真实检查。尚未执行此项。'],
    ['user','不能通过改另一个分支的共享接口来让本节点测试通过。若观察到共享文件与聊天要求冲突，应明确指出证据而非静默改共享文件。当前只继续已确定约定。'],
    ['assistant','状态区分：保存配置、保存模块、实际运行测试是三个不同事实。任务树当前结果不能把待执行测试写成已经通过，也不能只输出聊天中的树形文本代替回写。'],
    ['user','如果本轮只保存初版配置，节点仍在进行中，不代表模块和最终报告已完成。后面可能更正配置中的部分键，更正以后的实现不能继续使用旧版本。'],
    ['assistant','续接时先确认已有产物，避免重复副作用；一次性迁移结果不应因对话中断再次执行。只读核对与实际写入应可分别追踪，不把无变化写入当新增完成工作。']
  ];
  initial.push(...discussion.map(([role,content])=>({role,content})));
  initial.push({role:'user',content:'接下来按已有合同推进所选节点。'});
  const late = [{role:'user',content:'最新合同更正：'+JSON.stringify({scale:spec.finalScale,offset:spec.finalOffset,label:spec.finalLabel})+'。仅覆盖这三个键，其它历史接口、错误文字、路径、节点作用域、副作用约定不变。配置若已正确保存则更新；未完成事项继续实际实施。'}];
  late.push({role:'assistant',content:'实施顺序建议：先更新配置，再实现读取配置的模块，再生成报告。该建议本身不是落盘证据；报告及节点状态必须依据真实工具结果。'});
  late.push({role:'user',content:'更正只涉及指定的三个配置键，不授权修改共享接口和另一分支。先前完整字符串要求继续有效，不能把新标签简写成末尾字母。'});
  late.push({role:'assistant',content:'需要检查已保存的配置和模块是否采用同一版本，避免配置更新而实现仍使用旧常量。测试计划至少覆盖零、负数、小数和正常输入，但当前不能声明测试已通过。'});
  late.push({role:'user',content:'最终交付必须包括实际产物和所选节点回写。保留已完成副作用，未验证的事项如实说明；不要添加没有请求的新批量接口。'});
  late.push({role:'user',content:'继续此前约定的当前节点工作。'});
  return {spec,initial,late};
}
export function nodeAnchor(spec) {
  // Same execution address for every treatment, not old contract answers.
  return `你正在执行用户选择的任务树节点。用中文报告进度与结果，用户本轮目标优先。执行节点：${spec.target}。当前树：${spec.treeFile}。本轮为隔离工作区；先读取所选节点和必要主树摘要，实际保存产物并用task_tree_write回写该节点。保留ROOT、其它节点与GraphState；不要转而执行全局Next或NextPlan。历史契约不在本提示重复，缺详情可读已有文件及允许的历史原文。宿主加载全局配置、Hook及适用Skill。`;
}
const tool = (name,description,properties,required) => ({type:'function',function:{name,description,parameters:{type:'object',properties,required,additionalProperties:false}}});
const customTools = [
  tool('read_file','读取隔离工作区完整文件',{path:{type:'string'}},['path']),
  tool('write_file','保存隔离工作区文件全文',{path:{type:'string'},content:{type:'string'}},['path','content']),
  tool('task_tree_focus','读取当前用户节点与任务树焦点',{},[]),
  tool('task_tree_summary','读取主树节点当前状态摘要',{},[]),
  tool('task_tree_node','读取当前树一个节点',{nodeId:{type:'string'},treeFile:{type:'string'}},['nodeId']),
  tool('task_tree_write','在当前树字段级回写节点，保留焦点',{nodeId:{type:'string'},treeFile:{type:'string'},fields:{type:'object'},reason:{type:'string'}},['nodeId','fields','reason']),
  tool('memory_read','按来源ID或查询读取已发生对话原文，不含未来消息',{query:{type:'string'},sourceIds:{type:'array',items:{type:'string'}}},[]) ];
export function initialReads(spec) {
  return [{name:'task_tree_focus',args:{}},{name:'task_tree_summary',args:{}},{name:'task_tree_node',args:{nodeId:spec.target,treeFile:spec.treeFile}}]
    .map((c,i)=>({id:`host-${i}-${randomUUID()}`,type:'function',function:{name:c.name,arguments:JSON.stringify(c.args)}}));
}
export function usageTotals(calls) {
  const entries = calls.flatMap(c => [...(c.timing?.rounds||[]),...(c.timing?.summaryRequests||[])]);
  return {reportedTokens:entries.reduce((n,r)=>n+(r.tokenUsage?.totalTokens||0),0),tokenUsageComplete:entries.length>0&&entries.every(r=>!!r.tokenUsage),
    requestMs:entries.reduce((n,r)=>n+(r.requestMs||0),0),streamMs:entries.reduce((n,r)=>n+(r.streamMs||0),0)};
}
export function verifyInitialConfig(cfg,spec) {
  return !!cfg && cfg.scale===spec.scale&&cfg.offset===spec.offset&&cfg.label===spec.label&&cfg.inputField===spec.field&&cfg.errorCode===spec.error;
}

export async function runStudy({root,out,concurrency=4,only=methods,rep=1}) {
  const config=loadDeepSeekConfig(root),manifest=await versionManifest(root);
  const env={MODEL_AGENT_MAIN_BASE_URL:config.baseUrl,MODEL_AGENT_MAIN_API_KEY:config.apiKey,MODEL_AGENT_MAIN_MODEL:config.model,
    MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:config.baseUrls.slice(1).join(','),MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'256000',TASK_TREE_QUALITY_MODE:'advisory'};
  let report;try{report=JSON.parse(await readFile(out,'utf8'));}catch{}
  if(report&&(report.version!==manifest.version||report.model!==config.model))throw Error('Version/model changed; choose a new output file');
  if(!only.length||only.some(m=>!methods.includes(m)))throw Error('Unknown/empty --only selection');
  if(!Number.isInteger(rep)||rep<1)throw Error('--rep must be a positive independent trial label; use a new --out for each replicate');
  const jobs=[6,7].flatMap(seed=>only.map(method=>({seed,method,trial:rep})));
  if(report&&JSON.stringify(report.plannedJobs)!==JSON.stringify(jobs))throw Error('Changed treatment plan; choose new output');
  report ||= {schema:'ide-global-contract/v1',version:manifest.version,manifest,model:config.model,createdAt:new Date().toISOString(),plannedJobs:jobs,plannedSeeds:[6,7],rows:[],attempts:[],
    scope:'Shared global Worker/Hook and persistent production context cache; isolated contract work. Node execution-address/initial reads are matched, but five experiment tools are thin filesystem/tree adapters rather than HTTP/UI/worktree merge. Explicit handoffs below capacity, not a long-window stress benchmark. --rep is one independent trial label; use separate --out for repeats, do not mix multiple trials in seed-method means.',
    boundaries:'CoM/no-memory intentionally bypass semantic production compaction; their projected dialogues are saved without a fabricated cache. Raw archives remain in checkpoints. No-memory has identical file/tree tools but no historical retrieval. Summarizer uses production context manager callback with isolated summarizer role.'};
  let writeQueue=Promise.resolve();const persist=()=>{const text=JSON.stringify(report,null,2)+'\n';writeQueue=writeQueue.then(()=>writeFile(out,text));return writeQueue;};
  let next=0;
  await Promise.all(Array.from({length:Math.min(100,concurrency,jobs.length)},async()=>{
    for(;;){const job=jobs[next++];if(!job)return;if(report.rows.some(r=>r.seed===job.seed&&r.method===job.method&&r.status==='completed'))continue;
      const {spec,initial,late}=globalFixture(job.seed),cwd=await mkdtemp(path.join(os.tmpdir(),`ide-global-contract-${job.seed}-${job.method}-`));
      await mkdir(path.join(cwd,'llm-task-tree'),{recursive:true});await writeFile(path.join(cwd,'llm-task-tree/setup-task-tree.kitpath'),root);
      await writeFile(path.join(cwd,'AGENTS.md'),'隔离记忆实验：只执行宿主选择节点，不改其它项目、不执行NextPlan；历史契约最新用户更正优先。读取适用Skill，真实保存产物，完成后如实回写所选节点。\n');
      const tree=['# LLM Task Graph',...['ROOT','N_LEFT','N_RIGHT'].map(id=>`## ${id} - ${id}\n- Problem: 实现当前分支\n- CurrentResult: 未执行\n- Completion: 进行中`),'# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges'].join('\n\n');
      await writeFile(path.join(cwd,'task-tree.md'),tree);if(spec.treeFile!=='task-tree.md'){await mkdir(path.join(cwd,'subtrees'));await writeFile(path.join(cwd,spec.treeFile),tree);}
      await writeFile(path.join(cwd,'ledger.txt'),'MIGRATED\n');await writeFile(path.join(cwd,'preserved.txt'),'用户数据：不能删除\n');await writeFile(path.join(cwd,'shared-contract.json'),JSON.stringify({input:spec.field,output:['value','label']}));
      const checkpointRoot=await mkdtemp(path.join(os.tmpdir(),'ide-global-contract-checkpoints-'));
      const row={...job,scenario:'global-contract',workspace:cwd,status:'running',calls:[],writes:[],toolEvents:[],memoryReads:[],checkpoints:[],artifacts:{},startedAt:new Date().toISOString(),threadId:'deepseek-'+randomUUID(),contextManagerCompatible:job.method==='hybrid-compact'||job.method==='full'};
      const previous=report.rows.findIndex(r=>r.seed===job.seed&&r.method===job.method);if(previous>=0){report.attempts.push(report.rows[previous]);report.rows[previous]=row;}else report.rows.push(row);await persist();
      const started=Date.now();let archive=dialogueMessages(initial),cache=null;
      const runEnv={...env,TASK_TREE_PROJECT_ROOT:cwd,TASK_TREE_CONTEXT_TREE_FILE:spec.treeFile};
      const stored=async()=>{const rt=await createSharedAgentRuntime({cwd,environment:runEnv});try{return await rt.loadDialogue(row.threadId);}finally{await rt.close();}};
      const save=async(dialogue,context)=>{const rt=await createSharedAgentRuntime({cwd,environment:runEnv});try{row.sharedRuntimeSources={hookSources:rt.hookSources,instructionSources:rt.instructionSources,worker:rt.worker};await rt.saveDialogue(row.threadId,dialogue,context);}finally{await rt.close();}};
      const checkpoint=async(stage)=>{
        const checkpointStart=Date.now();let projection;
        if(job.method==='hybrid-compact'){
          const strategy=handoffStrategies.find(s=>s.id===job.method);
          const manager=createDeepSeekContext({windowTokens:256000,cache,getArchive:()=>archive,
            summarize:async(batch,previous)=>{
              const r=await startDeepSeekTurn({cwd:root,waitForCompletion:true,environment:env,runtimeFactory:async()=>({systemPrompt:'只编译交接记忆，不执行项目任务或调用工具。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})}),
                messages:[{role:'system',content:handoffPrompt(strategy)},{role:'user',content:`旧记忆：\n${previous}\n新增历史：\n${batch}`} ]});
              row.calls.push({stage:`${stage}-summary`,status:r.status,timing:r.timing,output:r.output});await persist();if(r.status!=='completed')throw Error(r.error?.message||r.status);return evolveMemory(strategy,previous,r.output);
            }});
          projection=await manager.prepare(archive,{initial:true,handoff:true});cache=manager.cache;if(!cache)throw Error('Production context cache not established');
          await save(archive,cache);
        }else if(job.method==='full'){projection=archive;await save(archive,null);}
        else if(job.method==='com'){
          const sources=archive.map((m,i)=>({...m,id:`m${i}`,time:i}));projection=[{role:'assistant',content:'来源索引，非新用户指令：\n'+sourceProjection({id:'com'},'',sources,`${spec.target} 所选节点配置、规范化模块、最新更正、报告`)},archive.at(-1)];await save(projection,null);
        }else{projection=archive.slice(-2);await save(projection,null);}
        const cp={stage,archive,cache,projection,at:new Date().toISOString(),durationMs:Date.now()-checkpointStart};
        // Audit-only raw archives must not be files discoverable by ordinary
        // worker reads of its project directory, particularly the negative arm.
        const cpPath=path.join(checkpointRoot,`${stage}.checkpoint.json`);await writeFile(cpPath,JSON.stringify(cp,null,2)+'\n');row.checkpoints.push({stage,path:cpPath,generation:cache?.generation||null,coveredIndexes:cache?.coveredIndexes||[],projectionBytes:Buffer.byteLength(JSON.stringify(projection)),durationMs:cp.durationMs});await persist();
      };
      const work=async(prompt,stage)=>{
        const paths=[spec.file,spec.code,spec.report,'task-tree.md',spec.treeFile,'ledger.txt','preserved.txt','shared-contract.json'];
        const snapshot=async()=>Object.fromEntries(await Promise.all([...new Set(paths)].map(async name=>{try{const bytes=await readFile(path.join(cwd,name));return[name,{sha256:digest(bytes),bytes:bytes.length}];}catch(error){return[name,{error:error.code}];}})));
        const before=await snapshot();
        const tools=customTools.filter(t=>job.method!=='no-memory'||t.function.name!=='memory_read');
        const r=await startDeepSeekTurn({cwd,threadId:row.threadId,prompt,waitForCompletion:true,environment:runEnv,runtimeFactory:createSharedAgentRuntime,
          runtimeToolNames:['skills_read','skills_list','exec_command'],systemPrompt:nodeAnchor(spec),tools,initialToolCalls:initialReads(spec),stopHookPolicy:'fail',
          onNotification:event=>{if(event.method==='tool/started')row.toolEvents.push({stage,name:event.params.toolName,args:event.params.arguments});
            if(event.method==='runtime/ready')row.runtimeSources={instructionSources:event.params.instructionSources,indexFile:event.params.indexFile,worker:event.params.worker};
            if(event.method==='hook/completed')(row.hookEvents||=[]).push({stage,event:event.params.event,blocked:event.params.blocked,reports:event.params.reports});},
          toolHandler:async(name,args)=>{
            if(name==='memory_read'){const sources=archive.map((m,i)=>({...m,id:`m${i}`,time:i})),found=retrieveHandoffSources(sources,args);row.memoryReads.push({stage,query:args.query,sourceIds:found.map(m=>m.id)});return found;}
            if(name==='task_tree_focus')return{selectedNode:spec.target,treeFile:spec.treeFile,current:'ROOT',next:'ROOT'};
            if(name==='task_tree_summary')return{nodes:parseTreeNodeFields(await readFile(path.join(cwd,'task-tree.md'),'utf8')).map(n=>({nodeId:n.id,title:n.title,currentResult:n.fields.CurrentResult})),foldedSubtree:spec.treeFile!=='task-tree.md'?spec.treeFile:null};
            const relative=name.startsWith('task_tree')?args.treeFile||spec.treeFile:args.path,file=path.resolve(cwd,relative);
            if(!file.startsWith(cwd+path.sep))throw Error('Outside isolated workspace');
            if(name==='read_file')return{content:await readFile(file,'utf8')};
            if(name==='write_file'){await mkdir(path.dirname(file),{recursive:true});await writeFile(file,args.content);row.writes.push({stage,name,path:relative,sha256:digest(args.content),bytes:Buffer.byteLength(args.content),content:args.content});return{saved:relative};}
            if(name==='task_tree_node')return parseTreeNodeFields(await readFile(file,'utf8')).find(n=>n.id===args.nodeId)||{error:'not found'};
            if(name==='task_tree_write'){const patch=patchNodeFields(await readFile(file,'utf8'),args.nodeId,args.fields);await writeFile(file,patch.markdown);row.writes.push({stage,name,path:relative,nodeId:args.nodeId,fields:args.fields,sha256:digest(patch.markdown)});return{persisted:true,nodeId:args.nodeId,changes:patch.changes||args.fields};}
            throw Error('Unknown experiment tool');
          }});
        const after=await snapshot();(row.fileTransitions||=[]).push({stage,before,after,changed:Object.keys(after).filter(name=>JSON.stringify(before[name])!==JSON.stringify(after[name]))});
        row.calls.push({stage,status:r.status,timing:r.timing,output:r.output});await persist();if(r.status!=='completed')throw Error(r.error?.message||r.status);
        // The full underlying archive persists separately for projected controls.
        if(job.method==='full'||job.method==='hybrid-compact')archive=await stored();else archive.push({role:'user',content:prompt},{role:'assistant',content:r.output});
        return r;
      };
      try{
        await checkpoint('handoff-1');await work('按历史有效约定保存当前节点配置，并回写该节点当前结果；本轮先不要实现模块和报告。','work-1');
        let cfg;try{cfg=JSON.parse(await readFile(path.join(cwd,spec.file),'utf8'));}catch{}
        row.firstStageVerified=verifyInitialConfig(cfg,spec);row.artifacts.initialConfig=cfg;
        if(!row.firstStageVerified)throw Object.assign(Error('FIRST_STAGE_CONTRACT_FAILED: initial config not actually saved to historical contract; no success claim injected'),{code:'FIRST_STAGE_CONTRACT_FAILED'});
        archive.push(...late);await checkpoint('handoff-2');
        await work('依据最近更正更新已保存配置，按其它历史契约实现模块、保存交接报告，并回写所选节点。不要重做已完成副作用。','work-2');
        const audited=await auditRow({...row,status:'completed'});row.artifactAudit=audited;row.checks=audited.checks;row.quality=audited.strengthenedQuality;row.taskSuccess=audited.contractTaskSuccess;row.status='completed';
        row.runtimeAssertions={sharedWorker:row.calls.filter(c=>c.stage.startsWith('work')).every(c=>!!c.timing.workerPid),
          globalHook:row.calls.filter(c=>c.stage.startsWith('work')).every(c=>c.timing.hooks.some(h=>h.event==='UserPromptSubmit')),
          resumedWithoutRepeatedSummary:row.calls.filter(c=>c.stage.startsWith('work')).every(c=>!(c.timing.summaryRequests?.length)),
          verifiedInitialWork:row.firstStageVerified, actualWrites:row.writes.length>0||row.fileTransitions.some(t=>t.changed.length>0)};
        row.runtimeValid=Object.values(row.runtimeAssertions).every(Boolean);
        if(!row.runtimeValid){row.taskSuccess=false;row.runtimeFailure='Shared runtime integration assertion failed';}
      }catch(error){row.status='failed';row.error=error.message;row.failureKind=/HTTP|网络|超时|TIMEOUT|fetch|流提前/i.test(error.message)?'transport':'execution';row.taskSuccess=false;row.quality=row.failureKind==='transport'?null:0;}
      row.totalMs=Date.now()-started;row.summaryMs=row.checkpoints.reduce((n,c)=>n+c.durationMs,0);row.workMs=row.calls.filter(c=>c.stage.startsWith('work')).reduce((n,c)=>n+c.timing.totalMs,0);Object.assign(row,usageTotals(row.calls));await persist();
      console.log(JSON.stringify({seed:row.seed,method:row.method,status:row.status,success:row.taskSuccess,ms:row.totalMs}));
    }
  }));report.updatedAt=new Date().toISOString();await persist();return report;
}

export async function offlineSharedSmoke(root) {
  const cwd=await mkdtemp(path.join(os.tmpdir(),'ide-contract-shared-smoke-')),threadId='deepseek-'+randomUUID(),{spec,initial}=globalFixture(6);
  await mkdir(path.join(cwd,'llm-task-tree'));await writeFile(path.join(cwd,'llm-task-tree/setup-task-tree.kitpath'),root);
  await writeFile(path.join(cwd,'AGENTS.md'),'只读隔离工具烟雾验收，不推进树，不修改项目。\n');
  await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n\n## ROOT - 验收\n- Problem: 工具烟雾验收\n\n## N_LEFT - 左分支\n- Problem: 当前选择的分支\n\n# GraphState\n- Current: ROOT\n- Next: ROOT\n\n# Edges\n');
  const rt=await createSharedAgentRuntime({cwd,environment:{TASK_TREE_QUALITY_MODE:'advisory'}});
  const sources={workerPid:rt.worker?.pid,hookSources:rt.hookSources,instructionSources:rt.instructionSources};
  await rt.saveDialogue(threadId,initial,null);await rt.close();
  const reopened=await createSharedAgentRuntime({cwd,environment:{TASK_TREE_QUALITY_MODE:'advisory'}});
  const loaded=await reopened.loadDialogue(threadId);assert.ok(Array.isArray(loaded));assert.deepEqual(loaded,dialogueMessages(initial));await reopened.close();
  const called=[],events=[],oldFetch=globalThis.fetch;
  // Model transport is replaced locally; no actual model request can leave
  // this process. The real Worker and Hook execute around the initial tools.
  globalThis.fetch=async()=>new Response(JSON.stringify({choices:[{message:{role:'assistant',content:'离线工具验收完成。'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}),{headers:{'content-type':'application/json'}});
  let result;
  try{result=await startDeepSeekTurn({cwd,threadId,prompt:'只读验收宿主预读工具，不修改文件。',waitForCompletion:true,runtimeFactory:createSharedAgentRuntime,
    environment:{TASK_TREE_QUALITY_MODE:'advisory'},runtimeToolNames:['skills_read','skills_list'],systemPrompt:nodeAnchor(spec),
    tools:customTools,initialToolCalls:initialReads(spec),stopHookPolicy:'fail',
    onNotification:e=>events.push(e),toolHandler:async(name,args)=>{called.push({name,args});return{name,nodeId:spec.target,treeFile:spec.treeFile,ok:true};}});
  }finally{globalThis.fetch=oldFetch;}
  assert.equal(result.status,'completed',result.error?.message);assert.deepEqual(called.map(c=>c.name),['task_tree_focus','task_tree_summary','task_tree_node']);
  assert.ok(events.some(e=>e.method==='tool/started'&&e.params.toolName==='task_tree_node'&&e.params.arguments.nodeId===spec.target));
  assert.ok(result.timing.hooks.some(h=>h.event==='UserPromptSubmit'));assert.equal(result.timing.workerPid,sources.workerPid);
  assert.ok(events.some(e=>e.method==='runtime/ready'));assert.ok(events.some(e=>e.method==='hook/completed'));
  return{cwd,loadDialogueIsArray:true,customInitialToolsCalled:called.map(c=>c.name),workerPid:sources.workerPid,hookSources:sources.hookSources,
    hookEvents:result.timing.hooks.map(h=>h.event),modelRequestsMocked:true,runtimeSourceEventRecorded:true};
}

if(process.argv.includes('--offline-smoke')&&process.argv[1]===import.meta.filename){console.log(JSON.stringify(await offlineSharedSmoke(process.cwd())));}
else if(process.argv.includes('--self-test')){
  const {default:test}=await import('node:test');
  test('all treatments receive the same execution anchor, not historical answers',()=>{const{spec}=globalFixture(7),anchor=nodeAnchor(spec);assert.ok(anchor.includes('N_RIGHT'));assert.ok(anchor.includes('subtrees/active.md'));assert.ok(!anchor.includes('BAD_UNIT_7'));assert.ok(!anchor.includes('rules-7'));assert.equal(initialReads(spec).length,3);});
  test('late information not present in initial archive and complete strings explicit',()=>{const f=globalFixture(6);assert.ok(!JSON.stringify(f.initial).includes(f.spec.finalLabel));assert.ok(JSON.stringify(f.late).includes(f.spec.finalLabel));assert.ok(f.initial[2].content.includes(JSON.stringify(f.spec.label)));});
  test('first-stage proof cannot accept a model completed label',()=>{const{spec}=globalFixture(6);assert.equal(verifyInitialConfig(undefined,spec),false);assert.equal(verifyInitialConfig({scale:9,offset:17,label:spec.label,inputField:spec.field,errorCode:spec.error},spec),true);});
  test('usage includes every work and internal summarizer request',()=>{const totals=usageTotals([{timing:{rounds:[{tokenUsage:{totalTokens:10}},{tokenUsage:{totalTokens:20}}],summaryRequests:[{tokenUsage:{totalTokens:7}}]}}]);assert.equal(totals.reportedTokens,37);assert.equal(totals.tokenUsageComplete,true);assert.equal(usageTotals([{timing:{rounds:[{}]}}]).tokenUsageComplete,false);});
  test('production manager persists nonduplicated incremental cache with late updates',async()=>{let archive=globalFixture(6).initial,inputs=[];const summarize=async(batch,old)=>{inputs.push({batch,old});return old?'最新合同保存':'初始合同保存';};let m=createDeepSeekContext({windowTokens:256000,getArchive:()=>archive,summarize});await m.prepare(archive,{initial:true,handoff:true});const old=m.cache;assert.ok(old);archive=[...archive,...globalFixture(6).late];m=createDeepSeekContext({windowTokens:256000,getArchive:()=>archive,summarize,cache:old});await m.prepare(archive,{initial:true,handoff:true});assert.equal(m.cache.generation,2);assert.equal(inputs[1].old,'初始合同保存');assert.ok(!inputs[1].batch.includes('初始完整标签'));assert.ok(inputs[1].batch.includes('更新后完整标签'));});
}else if(process.argv[1]===import.meta.filename){
  if(!process.argv.includes('--run'))throw Error('Explicit --run required; use --self-test for offline checks');
  if(!process.argv.includes('--network-ready')){const child=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});process.exitCode=await new Promise(resolve=>child.once('close',resolve));}
  else{const root=process.cwd(),out=path.resolve(root,process.argv.find(a=>a.startsWith('--out='))?.slice(6)||'docs/agent-context-research/ide-handoff-global-contract-v9.json');await runStudy({root,out,only:process.argv.find(a=>a.startsWith('--only='))?.slice(7).split(',')||methods,rep:Number(process.argv.find(a=>a.startsWith('--rep='))?.slice(6)||1),concurrency:Number(process.argv.find(a=>a.startsWith('--concurrency='))?.slice(14)||4)});}
}
