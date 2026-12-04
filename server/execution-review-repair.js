import {createWorkerDeliveryGuard} from './execution-coordination.js';
import {apiTreeEnvironment} from './api-connections.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {createAdaptiveNodeExecution,NODE_EXECUTION_TOOL} from './adaptive-node-execution.js';
import {buildReviewRepairPrompt,WORKER_RESULT_SCHEMA,completionReviewFailure} from './node-completion-review.js';
import {executionErrorDetails} from './execution-error.js';
import {coordinationVerificationReceipts,mergeVerificationReceipts} from './review-verification-evidence.js';

// Evidence retrieval does not create a new product. The caller already owns
// and protects this isolated candidate; another prepare/finish/accept cycle
// only copies and re-merges unchanged code. Keep ordinary execution tools and
// actual command verification, then let the outer cycle commit and recheck.
async function recoverVerification({candidatePath,review,attempt,signal},details,startTurn){
  const manager=createGitWorkspaceManager({projectRoot:candidatePath});
  const baseline=await manager.head(candidatePath);
  const job={workerPath:candidatePath};
  const completionGuard=createWorkerDeliveryGuard(job,{projectRoot:details.projectRoot||details.apiProjectRoot||candidatePath,signal,
    onInspection:sample=>details.onTiming?.({role:'repair-verification',attempt,...sample})});
  const prompt=buildReviewRepairPrompt({objective:details.objective,review,attempt});
  let result;
  try{
    result=await startTurn({cwd:candidatePath,prompt,allowAnswerOnly:false,
      ...(details.threadId?{threadId:details.threadId}:{}),
      ...(details.systemPrompt?{systemPrompt:details.systemPrompt}:{}),
      outputSchema:WORKER_RESULT_SCHEMA,completionGuard,signal,
      environment:{...apiTreeEnvironment(details.apiProjectRoot||details.projectRoot||candidatePath,details.treeId),
        TASK_TREE_PROJECT_ROOT:candidatePath,TASK_TREE_CONTEXT_NODE_ID:details.nodeId,TASK_TREE_QUALITY_MODE:'advisory',
        ...(details.treeFile?{TASK_TREE_CONTEXT_TREE_FILE:details.treeFile}:{})},
      historySourceMessages:details.historyMessages||[],
      onNotification:details.onNotification,waitForCompletion:true,persistDialogue:false});
    signal?.throwIfAborted();
    if(result?.status!=='completed'||result.error)throw Object.assign(new Error(`验证证据恢复未完成：${result?.error?.message||result?.status}`),executionErrorDetails(result?.error));
    // Real runtimes submit structuredOutput; a completed provider response may
    // also carry only narration. Host command receipts, never that narration,
    // are the evidence needed by this recovery path.
    let terminal;
    if(result.structuredOutput)terminal=JSON.parse(result.structuredOutput);
    else try{terminal=JSON.parse(result.output);}catch{}
    if(terminal?.event==='blocked')throw completionReviewFailure({verdict:'blocked',reason:terminal.evidence,evidence:[terminal.evidence],recoveryVerified:result.recoveryVerified===true});
    if(terminal?.event!=='completed'&&!job.verificationReceipt?.some(item=>item.ok))
      throw Object.assign(new Error('验证证据恢复未提交有效执行回执'),{failureCategory:'review-capability'});
    return {output:terminal?.evidence||result.output||'',changedFiles:(await manager.inspectChanges(candidatePath,baseline)).changedFiles,
      verificationReceipt:mergeVerificationReceipts(details.verificationReceipt,job.verificationReceipt),...(result.presentation?{presentation:result.presentation}:{})};
  }catch(error){error.workspacePath ||= candidatePath;throw error;}
  finally{details.onTiming?.({role:'repair',attempt,status:result?.status||'failed',timing:result?.timing||null});}
}

// Execute against the retained candidate, never against the live project. A
// repair may use the ordinary adaptive scheduler, but cannot certify itself.
export async function executeReviewRepair({candidatePath,review,attempt,signal},details,startTurn) {
  if(review.failureCategory==='verification-recovery')return recoverVerification({candidatePath,review,attempt,signal},details,startTurn);
  const [{createParallelCodexCoordinator},{createDirectNodeWorkspace}]=await Promise.all([
    import('./codex-coordinator.js'),import('./direct-node-workspace.js')]);
  const originalStartTurn=startTurn;
  const apiEnvironment=apiTreeEnvironment(details.apiProjectRoot||details.projectRoot||candidatePath,details.treeId);
  startTurn=options=>originalStartTurn({...options,environment:{...options.environment,...apiEnvironment}});
  const manager=createGitWorkspaceManager({projectRoot:candidatePath});
  const workspace=createDirectNodeWorkspace({projectRoot:candidatePath,workspace:manager,startTurn,reviewTurn:null});
  const state=await workspace.prepare(`review-repair-${crypto.randomUUID()}`);
  const retained={workspacePath:state.workerPath,sourcePath:state.workerPath,role:'repair-worker'};
  details.onRetainedWorkspace?.(retained);
  let result,started=false,reported=false;
  const reportResult=()=>{
    if(!started||reported)return;
    reported=true;
    details.onTiming?.({role:'repair',attempt,status:result?.status||'failed',timing:result?.timing||null});
  };
  try {
  const coordinator=createParallelCodexCoordinator({projectRoot:candidatePath,startTurn,reviewTurn:null});
  const prompt=[buildReviewRepairPrompt({objective:details.objective,review,attempt}),
    await workspace.sourceContext({...state,snapshotCommit:details.sourceBaselineCommit||state.snapshotCommit}),
    details.sharedContract?`共享接口约定：${details.sharedContract}`:''].filter(Boolean).join('\n\n');
  const history=details.historyMessages||[];
  const execution=createAdaptiveNodeExecution({coordinator,workspace,state,nodeId:details.nodeId,
    treeScope:{tree:{id:details.treeId||'method',path:details.treeFile||'task-tree.md'}},objective:prompt,
    contextMessages:history,historyMessages:history,onProgress:progress=>{
      details.onRepairProgress?.(progress);
      const sample=progress.detail;
      if(sample?.timing&&['worker_turn_timing','worker_integration_timing','merge_resolver_turn_timing','integration_review_turn_timing','final_review_timing'].includes(progress.event)
        &&(!['worker_integration_timing','final_review_timing'].includes(progress.event)||['review','repair','resolve'].includes(sample.role)))
        details.onTiming?.({role:'repair',attempt,taskId:sample.taskId,runId:progress.id,sourceEvent:progress.event,timing:sample.timing,status:sample.status||'completed'});
    }});
  const earlyVerification={workerPath:state.workerPath};
  const completionGuard=createWorkerDeliveryGuard(earlyVerification,{projectRoot:candidatePath,signal,
    onInspection:sample=>details.onTiming?.({role:'repair-verification',attempt,...sample})});
  started=true;
  result=await startTurn({cwd:state.workerPath,prompt,allowAnswerOnly:false,
    ...(details.threadId?{threadId:details.threadId}:{}),
    messages:[...history,{role:'user',content:prompt}],
    environment:{TASK_TREE_PROJECT_ROOT:state.workerPath,TASK_TREE_CONTEXT_NODE_ID:details.nodeId,TASK_TREE_QUALITY_MODE:'advisory',...(details.treeFile?{TASK_TREE_CONTEXT_TREE_FILE:details.treeFile}:{})},
    outputSchema:WORKER_RESULT_SCHEMA,completionGuard:input=>state.delegationReceipt?.runId?undefined:completionGuard(input),tools:[NODE_EXECUTION_TOOL],toolHandler:execution,
    signal,onNotification:details.onNotification,waitForCompletion:true,persistDialogue:true});
  if(state.delegationReceipt?.runId){
    const nested=await coordinator.get(state.delegationReceipt.runId);
    for(const repair of nested?.reviewRepairs||[])details.onTiming?.({role:'repair',attempt,runId:nested.id,taskId:repair.taskId,
      sourceEvent:'review-repair',status:repair.status,timing:repair.timing||null});
  }
  reportResult();
  // The nested scheduler can finish its product before its final persistence
  // queue settles. Close that ownership boundary before handing off the path.
  await coordinator.drain();
  if(result?.status==='failed'||result?.status==='stopped'||result?.error)
    throw Object.assign(new Error(`执行阶段修复未完成：${result?.error?.message||result?.status}`,{cause:result?.error}),
      executionErrorDetails(result?.error),{workspacePath:state.workerPath,
        retainedWorkspaces:[...(result?.error?.retainedWorkspaces||[]),{workspacePath:state.workerPath,role:'repair-worker'}]});
  const receipt=await workspace.finish(state,{...details,signal,status:'completed',keepWorkspace:true});
  if(receipt.status!=='completed')throw Object.assign(new Error('修复分支尚未完成'),{workspacePath:receipt.workspacePath||state.workerPath});
  const terminal=state.delegationReceipt?.runId?null:JSON.parse(result.structuredOutput||result.output||'null');
  if(terminal?.event==='blocked')throw completionReviewFailure({verdict:'blocked',reason:terminal.evidence,
    evidence:[terminal.evidence],recoveryVerified:result.recoveryVerified===true,repairStatus:'blocked'});
  const output=terminal?.evidence||result.output;
  const verificationReceipt=[...(earlyVerification.verificationReceipt||[]),...coordinationVerificationReceipts(state.delegationReceipt)];
  return {...receipt,verificationReceipt,
    ...(typeof output==='string'?{output}:{}),...(result.presentation?{presentation:{...result.presentation,...(terminal?{answer:terminal.evidence}:{})}}:{})};
  }catch(error){
    if(!result&&error.timing)result={status:'failed',timing:error.timing};
    reportResult();
    error.workspacePath ||= state.workerPath;
    error.retainedWorkspaces=[...(error.retainedWorkspaces||[]),retained];
    throw error;
  }
}
