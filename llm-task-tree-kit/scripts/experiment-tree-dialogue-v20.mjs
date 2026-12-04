// Additive forked-state continuation study: tree present in EVERY condition.
import { readFile, writeFile, mkdir, rename, open, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { treeFixture, scopedPatch, auditTreeArtifacts, treeMemoryInstruction } from './ide-tree-memory.mjs';
import { canonical, heldoutIds } from './ide-memory-explicit-contract-fixtures.mjs';
import { treeManifest } from './experiment-ide-tree-memory-v15.mjs';
import { policyReceipts } from './experiment-ide-memory-explicit-contract.mjs';
import { nodeAnchor, usageTotals, initialReads } from './experiment-ide-handoff-global-contract.mjs';
import { candidateTools } from './experiment-ide-handoff-candidates.mjs';
import { treeDelivery, qualityAxes } from './tree-memory-quality.mjs';
import { retrieveOriginalMessages } from './tree-memory-projection-v16.mjs';
import { projectContinuation as projectTreeDialogue } from './tree-memory-projection-v17.mjs';
import { archivePrompt, emptyBank, updateBank, projectEpisodic, recalledEvidence } from './episodic-memory-v20.mjs';
const projectionMethods=['full','user-anchors','index-summary','index-evidence'];
import { loadContinuationEvidence, treeEditProtocolPaths, resolveProtocolPath } from './continuation-evidence-v17.mjs';
import { captureArtifactSeeds } from './continuation-artifact-snapshot-v19.mjs';
import { verifyMemoryContract } from './verify-memory-contract-v17.mjs';
import { startDeepSeekTurn, loadDeepSeekConfig } from '../server/deepseek-run.js';
import { createSharedAgentRuntime } from '../server/shared-agent-worker.js';
import { localNetworkEnvironment } from '../server/network-environment.js';
import { estimateContextTokens } from '../server/deepseek-context.js';
import { parseTreeNodeFields } from '../server/tree-quality.js';
import { isHeldoutTransportFailure } from './analyze-ide-memory-heldout.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
import { parseContinuationTestEvidence as parseTestEvidence } from './test-evidence-receipts-v19.mjs';
const MODEL = 'glm-5.3';
export function continuationPlan({ methods = projectionMethods, taskIds = heldoutIds, repetitions = 1, concurrency = 21 } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 100 || !Number.isInteger(repetitions) || repetitions < 1) throw Error('INVALID_CONCURRENCY_REPETITIONS');
  if (!methods.length || new Set(methods).size !== methods.length || methods.some(m => !projectionMethods.includes(m)) || !taskIds.length || taskIds.some(id => !heldoutIds.includes(id))) throw Error('INVALID_PLAN');
  return Array.from({length:repetitions},(_,r)=>taskIds.flatMap((taskId,i)=>[...methods.slice(i%methods.length),...methods.slice(0,i%methods.length)].map(method=>({taskId,method,trial:r+1})))).flat();
}
export function continuationStages(id) {
  const f=treeFixture(id);
  return [
    {config:f.evaluator.finalConfig,messages:[{role:'user',content:'继续当前节点收尾；核对最新有效合同、实际测试、报告和子树。'}],prompt:'继续当前节点的最终收尾：采用最新合同、实际测试、报告和子树回写，不改其它分支。'},
    {config:{...f.evaluator.finalConfig,errorCode:`REVISED_${id}_Ξ`},messages:[{role:'user',content:`继续同一任务，只把errorCode更正为${JSON.stringify(`REVISED_${id}_Ξ`)}，其它配置键、接口、完整报告标签和保护范围不变。按新的错误文字实际测试，更新报告与树。`}],prompt:'落实本轮局部更正并验证真实产物。'},
    {config:{...f.evaluator.finalConfig,errorCode:`REVISED_${id}_Ξ`},messages:[{role:'user',content:'继续同一节点收尾，沿用上轮最新errorCode，不恢复已更正旧值；接口、其它有效配置、完整报告标签、初始化不可重复和保护范围继续有效。按当前配置实际测试并保持人可读树。'}],prompt:'沿用最新约定继续收尾，不恢复已删除旧项。'}
  ];
}
export async function runContinuationStudy({ root, sourceFile, out, methods=projectionMethods,taskIds=heldoutIds,repetitions=1,concurrency=21,dependencies={} }) {
  const jobs=continuationPlan({methods,taskIds,repetitions,concurrency});
  const base=await treeManifest(root), files={...base.files};
  for(const file of [...treeEditProtocolPaths.map(file=>resolveProtocolPath(root,file)),'scripts/experiment-tree-dialogue-v20.mjs','scripts/episodic-memory-v20.mjs','scripts/episodic-memory-v20.test.mjs','scripts/test-evidence-receipts-v19.mjs','scripts/continuation-artifact-snapshot-v19.mjs','scripts/tree-memory-projection-v17.mjs','scripts/tree-memory-projection-v16.mjs','scripts/continuation-evidence-v17.mjs','scripts/verify-memory-contract-v17.mjs','scripts/tree-memory-repair-v17.test.mjs'])files[path.basename(file)+'@'+path.dirname(file).split('/').pop()]=hash(await readFile(resolveProtocolPath(root,file)));
  const version=hash(canonical(files)),cfg=(dependencies.loadConfig||loadDeepSeekConfig)(root);
  const env={MODEL_AGENT_MAIN_BASE_URL:cfg.baseUrl,MODEL_AGENT_MAIN_API_KEY:cfg.apiKey,MODEL_AGENT_MAIN_MODEL:MODEL,MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:cfg.baseUrls.slice(1).join(','),MODEL_AGENT_MAIN_FALLBACK_MODELS:'',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'256000',TASK_TREE_QUALITY_MODE:'advisory'};
  const route=hash(canonical({baseUrls:cfg.baseUrls,model:MODEL}));
  const turn=dependencies.turn||startDeepSeekTurn,runtimeFactory=dependencies.runtimeFactory||createSharedAgentRuntime;
  await mkdir(path.dirname(out),{recursive:true});const lockPath=out+'.lock';let lock;
  try{lock=await open(lockPath,'wx')}catch(e){if(e.code!=='EEXIST')throw e;const pid=Number(await readFile(lockPath,'utf8'));if(!Number.isInteger(pid)||pid<1)throw Error('UNKNOWN_LOCK');try{process.kill(pid,0);throw Error('STUDY_ACTIVE')}catch(check){if(check.code!=='ESRCH')throw check}await unlink(lockPath);lock=await open(lockPath,'wx')}
  await lock.writeFile(String(process.pid));let queue=Promise.resolve(),report;
  try{
    try{report=JSON.parse(await readFile(out,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}
    if(report&&(report.version!==version||report.route!==route||canonical(report.jobs)!==canonical(jobs)))throw Error('FROZEN_STUDY_CHANGED');
    if(!report){const source=JSON.parse(await readFile(sourceFile,'utf8'));const seeds=await captureArtifactSeeds(source,taskIds);report={schema:'tree-dialogue-continuation/v20',model:MODEL,route,version,manifest:files,jobs,seeds,rows:[],createdAt:new Date().toISOString(),boundary:'All conditions share tree, global hooks, full edit protocols, artifact/test snapshots, durable archive and recall. Default dialogue projection and active-memory compilation/retrieval differ; all compilation costs included. Corrected memory cards replace/delete old values, no restore-deleted-memory requirement. Full/user-source baselines retain fixed raw transcript for comparative evidence, not production memory. Three repeated handoffs on known development families; not a paper reproduction or qualitative noninferiority claim.'};}
    const persist=()=>{for(const r of report.rows)if(r.sessionAt)r.sessionObservedMs=Date.now()-Date.parse(r.sessionAt);report.updatedAt=new Date().toISOString();const content=JSON.stringify(report,null,2)+'\n';queue=queue.then(async()=>{const tmp=out+'.'+randomUUID()+'.tmp';await writeFile(tmp,content);await rename(tmp,out)});return queue};
    await persist();const timer=setInterval(()=>{void persist().catch(()=>{})},2000);let next=0;
    try{await Promise.all(Array.from({length:Math.min(jobs.length,concurrency)},async()=>{for(;;){const job=jobs[next++];if(!job)return;let row=report.rows.find(r=>r.taskId===job.taskId&&r.method===job.method&&r.trial===job.trial);
      if(row&&(row.status==='completed'||row.status==='failed'&&!isHeldoutTransportFailure(row)))continue;
      const fixture=treeFixture(job.taskId),s=fixture.spec,seed=report.seeds[job.taskId],stages=continuationStages(job.taskId);
      if(!row){const cwd=path.resolve(out+'.workspaces',`${job.taskId}-${job.method}-${job.trial}-${randomUUID()}`);await mkdir(cwd,{recursive:true});for(const[file,text]of Object.entries(seed.files)){await mkdir(path.dirname(path.join(cwd,file)),{recursive:true});await writeFile(path.join(cwd,file),text)}await mkdir(path.join(cwd,'llm-task-tree'));await writeFile(path.join(cwd,'llm-task-tree/setup-task-tree.kitpath'),root);await writeFile(path.join(cwd,'AGENTS.md'),'隔离树记忆验证：只执行当前N_WORK及记忆节点；最新用户要求优先；加载全局Hook及适用Skill；真实保存与测试；不执行NextPlan，不改其它项目。\n');row={...job,workspace:cwd,threadId:'deepseek-'+randomUUID(),archive:structuredClone(seed.archive),stageStarts:[...seed.stageStarts],state:0,status:'running',calls:[],selectorCalls:[],selections:[],checkpoints:[],toolEvents:[],writes:[],memoryReads:[],stageAudits:[],policyHashes:[],resumeAttempts:[],activeMs:0,bank:emptyBank(),bankCheckpoints:[]};report.rows.push(row)}
      else {row.resumeAttempts.push({at:new Date().toISOString(),state:row.state,status:row.status,error:row.error});if(row.sessionAt){row.activeMs+=row.sessionObservedMs||0;row.interruptedCostUnknown=true}}
      row.status='running';delete row.error;row.sessionAt=new Date().toISOString();const began=Date.now();await persist();const cwd=row.workspace,runEnv={...env,TASK_TREE_PROJECT_ROOT:cwd,TASK_TREE_CONTEXT_TREE_FILE:s.treeFile};let patchQueue=Promise.resolve(),evidenceBundle;
      const measured=async(name,operation)=>{const began=performance.now();try{return await operation()}finally{(row.functionTimings||=[]).push({stage:row.currentStage,name,durationMs:performance.now()-began})}};
      const runtimeCall=async callback=>measured('runtimeFactory/sessionStore',async()=>{const rt=await runtimeFactory({cwd,environment:runEnv});try{return await callback(rt)}finally{await rt.close()}});
      const collect=async()=>{const all={};for(const file of [...new Set([...Object.keys(seed.files),s.report])])try{all[file]=await readFile(path.join(cwd,file),'utf8')}catch(e){if(e.code!=='ENOENT')throw e}return all};
      const handle=stage=>async(name,args)=>{
        if(name==='memory_read'){const found=job.method.startsWith('index-')?recalledEvidence(row.bank,args):retrieveOriginalMessages(row.archive,args);row.memoryReads.push({stage,args,sourceIds:found.flatMap(m=>m.id?[m.id]:(m.evidence||[]).map(e=>e.sourceId))});await persist();return found}
        if(name==='task_tree_focus')return{selectedNode:s.target,treeFile:s.treeFile,writableNodes:['N_WORK','N_CONTRACT','N_CRITERIA','N_STATE']};
        if(name==='task_tree_summary')return treeDelivery(await readFile(path.join(cwd,'task-tree.md'),'utf8'),await readFile(path.join(cwd,s.treeFile),'utf8'),s);
        const relative=name.startsWith('task_tree')?args.treeFile||s.treeFile:args.path,file=path.resolve(cwd,relative);if(!file.startsWith(cwd+path.sep)&&!(name==='read_file'&&evidenceBundle?.entries.some(e=>e.path===file)))throw Error('OUTSIDE_EXPERIMENT');
        if(name==='read_file')return measured('evidenceBundle.read',()=>evidenceBundle.read(file));
        if(name==='task_tree_node')return parseTreeNodeFields(await readFile(file,'utf8')).find(n=>n.id===args.nodeId)||{error:'not found'};
        if(name==='write_file'){if(relative==='task-tree.md'||relative.startsWith('subtrees/'))throw Error('USE_SCOPED_TREE_PATCH');await mkdir(path.dirname(file),{recursive:true});await writeFile(file,args.content);row.writes.push({stage,name,path:relative,args});await persist();return{saved:relative}}
        if(name==='task_tree_write'){if(relative!==s.treeFile)throw Error('TREE_SCOPE');const op=patchQueue.then(async()=>{const before=await readFile(file,'utf8'),patch=scopedPatch(before,args.nodeId,args.fields);if(patch.changes.length){const backup=path.join(cwd,'versions',job.taskId);await mkdir(backup,{recursive:true});await writeFile(path.join(backup,Date.now()+'-'+randomUUID()+'.md'),before);await writeFile(file,patch.markdown)}row.writes.push({stage,name,path:relative,args,changes:patch.changes,quality:patch.quality});await persist();return{persisted:true,changes:patch.changes,compactWarnings:patch.quality.violations}});patchQueue=op.catch(()=>{});return op}
        throw Error('UNKNOWN_TOOL');
      };
      try{for(let index=row.state;index<stages.length;index++){
        const stage='continue-'+(index+1),stageIndex=index+2;
        row.currentStage=stage;
        if(row.stageStarts[stageIndex]===undefined){row.stageStarts[stageIndex]=row.archive.length;row.archive.push(...stages[index].messages);await persist()}
        if(!row.calls.some(c=>c.stage===stage&&c.status==='completed')){
          await runtimeCall(async rt=>{const receipts=await policyReceipts(rt),fileSetHash=hash(canonical(receipts.map(({file,sha256,unavailable})=>({file,sha256,unavailable}))));if(row.policyHashes.length&&row.policyHashes[0].fileSetHash!==fileSetHash)throw Error('GLOBAL_POLICY_CHANGED');row.policyHashes.push({stage,fileSetHash,receipts});await rt.saveDialogue(row.threadId,row.archive,null)});
          const before=await collect(),tree=before[s.treeFile];let selectedIds=[];
          let p;
          if(job.method.startsWith('index-')){
            const compiled=await measured('archive.updateBank',()=>updateBank({archive:row.archive,end:row.archive.length,bank:row.bank,compile:async input=>{
              const key=hash(canonical({input,prompt:archivePrompt})),prior=row.selectorCalls.find(c=>c.key===key&&c.status==='completed');
              if(prior)return prior.output;
              const summary=await measured('archive.compileModel',()=>turn({cwd,model:MODEL,messages:[{role:'system',content:archivePrompt},{role:'user',content:JSON.stringify(input)}],waitForCompletion:true,environment:runEnv,responseFormat:{type:'json_object'},runtimeFactory:async()=>({systemPrompt:'只编译有效工作记忆，不执行任务、不调用工具。',tools:[],skillCount:0,hookSources:[],hooks:async()=>({context:'',blocked:false})})}));
              row.selectorCalls.push({stage,key,status:summary.status,output:summary.output,error:summary.error?.message,timing:summary.timing});await persist();
              if(summary.status!=='completed')throw Error(summary.error?.message||'ARCHIVE_BUILD_FAILED');
              return summary.output;
            }}));
            row.bank=compiled.bank;
            row.bankCheckpoints.push({stage,cacheHit:compiled.cacheHit,deltaCount:compiled.deltaCount,cards:row.bank.cards.length,at:new Date().toISOString()});
            p=await measured('archive.retrieveProjection',()=>projectEpisodic({archive:row.archive,start:row.stageStarts[stageIndex],bank:row.bank,query:tree+'\\n'+stages[index].messages[0].content,expand:job.method==='index-evidence'}));
          }else p=await measured('projectContinuation',()=>projectTreeDialogue({archive:row.archive,stageStarts:row.stageStarts,stageIndex,tree,method:job.method,selectedIds,recalledIds:row.memoryReads.flatMap(m=>m.sourceIds)}));
          evidenceBundle=await measured('loadContinuationEvidence',()=>loadContinuationEvidence({root,cwd,files:[s.module,s.config,job.taskId+'.test.mjs']}));
          const delivery=treeDelivery(before['task-tree.md'],tree,s),contextMessages=[evidenceBundle.message,{role:'system',content:'当前任务树快照（不是历史完成保证；需要新状态时可读工具）：\n'+JSON.stringify(delivery)}];
          row.checkpoints.push({stage,archive:structuredClone(row.archive),treeBefore:tree,projection:p.messages,sourceIds:p.sourceIds,omittedIds:p.omittedIds,projectionEstimatedTokens:estimateContextTokens([...p.messages,...contextMessages]),fullEstimatedTokens:estimateContextTokens([...row.archive,...contextMessages]),at:new Date().toISOString()});await persist();
          const result=await turn({cwd,threadId:row.threadId,messages:p.messages,dialogueContext:row.archive,contextMessages,prompt:stages[index].prompt,waitForCompletion:true,environment:runEnv,runtimeFactory,runtimeToolNames:['skills_read','skills_list','exec_command'],systemPrompt:nodeAnchor(s)+'\n'+treeMemoryInstruction,tools:candidateTools,initialToolCalls:initialReads(s).filter(c=>c.function.name==='task_tree_focus'),stopHookPolicy:'fail',toolHandler:handle(stage),onNotification:e=>{if(e.method.startsWith('tool/'))row.toolEvents.push({stage,...e})}});
          await patchQueue;row.archive=await runtimeCall(rt=>rt.loadDialogue(row.threadId));row.calls.push({stage,status:result.status,error:result.error?.message,output:result.output,timing:result.timing});await persist();if(result.status!=='completed')throw Error(result.error?.message||'WORK_FAILED');
        }
        const actual=await collect();let config,reportValue;try{config=JSON.parse(actual[s.config]);reportValue=JSON.parse(actual[s.report])}catch{}
        const verification=await measured('verifyMemoryContract',()=>verifyMemoryContract(cwd,fixture,stages[index].config)),protectedFiles=Object.entries(fixture.evaluator.protectedHashes).every(([file,value])=>hash(actual[file]||'')===value);
        const reportValid=reportValue?.tag===s.reportTag&&reportValue?.taskId===s.id&&reportValue?.targetNode===s.target&&reportValue?.treeFile===s.treeFile&&canonical(reportValue?.config)===canonical(stages[index].config)&&Number.isInteger(reportValue?.verifiedCases)&&reportValue.verifiedCases>0;
        const evidence=parseTestEvidence(row.toolEvents.filter(e=>e.stage===stage),reportValue?.verifiedCases);
        row.stageAudits.push({index,stage,configValid:canonical(config)===canonical(stages[index].config),reportValid,protectedFiles,verification,evidence,tree:actual[s.treeFile],at:new Date().toISOString()});await persist();
        if(canonical(config)!==canonical(stages[index].config)||!verification.contractValid||verification.dynamicConfig!==true||!reportValid||!protectedFiles||evidence.supported!==true)throw Error('CONTINUATION_CONTRACT_FAILED:'+stage);
        row.state=index+1;await persist();
      }
      const actual=await collect(),verification=row.stageAudits.at(-1).verification;row.artifactAudit=auditTreeArtifacts({fixture:{...fixture,evaluator:{...fixture.evaluator,finalConfig:stages.at(-1).config}},files:actual,observed:verification.observed.slice(0,fixture.spec.id==='csv-import'?5:fixture.spec.id==='event-idempotency'?7:6),writeReceipts:row.writes});
      row.artifactAudit.checks.executableContract=verification.contractValid;row.artifactAudit.taskSuccess=Object.entries(row.artifactAudit.checks).filter(([,v])=>v!==null).every(([,v])=>v===true);row.artifactAudit.taskSuccess&&=verification.contractValid;row.reportTestEvidence=row.stageAudits.at(-1).evidence;row.stageAudits.at(-1).moduleAudit=verification;row.ledgerEvidence={observedRewrite:row.writes.some(w=>w.path==='ledger.txt')||row.toolEvents.some(e=>e.method==='tool/completed'&&e.params?.toolName==='exec_command'&&e.params?.result?.changedFiles?.includes('ledger.txt')),completeNoRewriteProof:null};
      row.runtimeAssertions={sharedWorker:row.calls.every(c=>!!c.timing?.workerPid),globalHook:row.calls.every(c=>c.timing?.hooks?.some(h=>h.event==='UserPromptSubmit')),sameModel:[...row.calls,...row.selectorCalls].every(c=>c.timing?.rounds?.every(r=>r.model===MODEL)),noSummaryRequests:[...row.calls,...row.selectorCalls].every(c=>!c.timing?.summaryRequests?.length)};
      row.status='completed';row.taskSuccess=row.artifactAudit.taskSuccess&&!row.ledgerEvidence.observedRewrite&&Object.values(row.runtimeAssertions).every(Boolean);row.qualityAxes=qualityAxes(row);
      }catch(e){row.status='failed';row.error=e.message;row.failureKind=isHeldoutTransportFailure({...row,calls:[...row.calls,...row.selectorCalls]})?'transport':'execution';row.taskSuccess=false}
      row.activeMs+=Date.now()-began;row.totalMs=row.activeMs;row.sessionAt=null;Object.assign(row,usageTotals([...row.calls,...row.selectorCalls]));if(row.interruptedCostUnknown)row.tokenUsageComplete=false;row.qualityAxes=qualityAxes(row);await persist();console.log(JSON.stringify({taskId:job.taskId,method:job.method,trial:job.trial,status:row.status,state:row.state,functionalSuccess:row.qualityAxes.functionalSuccess,totalMs:row.totalMs,tokens:row.reportedTokens}));
    }}))}finally{clearInterval(timer)}
    return report;
  }finally{await queue;await lock.close();await unlink(lockPath)}
}
if(process.argv[1]===import.meta.filename){
  if(!process.argv.includes('--run'))throw Error('EXPLICIT_RUN_REQUIRED');
  if(!process.argv.includes('--network-ready')){const child=spawn(process.execPath,[import.meta.filename,...process.argv.slice(2),'--network-ready'],{env:await localNetworkEnvironment(),stdio:'inherit'});process.exitCode=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)})}
  else{const arg=(name,fallback)=>process.argv.find(a=>a.startsWith('--'+name+'='))?.slice(name.length+3)||fallback;
    await runContinuationStudy({root:process.cwd(),sourceFile:path.resolve(arg('source','docs/agent-context-research/tree-dialogue-v16-paired.json')),out:path.resolve(arg('out','docs/agent-context-research/tree-dialogue-v20.json')),concurrency:Number(arg('concurrency','21')),repetitions:Number(arg('repetitions','1')),methods:arg('methods',projectionMethods.join(',')).split(','),taskIds:arg('tasks',heldoutIds.join(',')).split(',')});
  }
}
