import {BLOCKER_GUIDANCE} from './delivery-guidance.js';
import {completionReviewFailure,completionReviewInterruption} from './node-completion-review.js';

// A reviewer never owns a repair. The host explicitly hands the same candidate
// back to execution, commits its result, then asks a fresh read-only reviewer.
export async function runReviewRepairCycle({candidatePath,review,repair,commit=async()=>{},fingerprint,signal,onPhase}) {
  let attempt=0,previousReview,pendingReview;
  const history=[],failures=new Map(),rejectedCandidates=new Set();
  let verificationRecovery;
  const capabilityPending=(verdict,status)=>completionReviewFailure({...verdict,verdict:'blocked',blockedBy:'review-capability',
    failureCategory:'review-capability',repairStatus:status,
    solution:'保留已完成候选与真实回执；当前障碍归验收能力恢复，不重复派业务返修。恢复所缺验证能力或交接新的原入口回执后，续接同一候选的定向复验。'});
  const key=issue=>JSON.stringify([issue.problem,issue.acceptanceCriteria||'',...(issue.files||[]).slice().sort()]);
  try {
    while(true){
      signal?.throwIfAborted();
      let verdict;
      try {verdict=pendingReview||await review(attempt,previousReview);pendingReview=undefined;}
      catch(error){
        const failure=completionReviewInterruption(error);
        if(!['task-tree-maintenance','review-capability'].includes(failure.review?.failureCategory))throw error;
        verdict=failure.review;
      }
      signal?.throwIfAborted();
      if(verdict.verdict==='pass')return verdict;
      if(verdict.verdict==='blocked'){
        if(verdict.blockedBy==='review-capability'){
          if(verificationRecovery||!repair)throw capabilityPending(verdict,'evidence-unavailable');
          verificationRecovery={...verdict};
          verdict={...verdict,verdict:'failed',failureCategory:'verification-recovery',
            issues:[{id:'verification-recovery',problem:`仅补齐决定性验证证据：${verdict.reason}`,
              acceptanceCriteria:'先读取并复用已有有效验证回执；确有缺口才在原执行环境核对目标入口，提交宿主 verificationCommands 或已有真实回执。调查合法替代验证方法；不得因验收工具未注册改写正确业务或重复执行已通过测试。'}]};
        }else{
        // A read-only prerequisite observation is not proof that execution has
        // exhausted safe alternatives. Hand the actual finding back, without
        // calling it a product defect or letting the reviewer modify files.
        if(!repair||verdict.recoveryVerified===true)throw completionReviewFailure({...verdict,repairStatus:'blocked'});
        verdict={...verdict,verdict:'failed',failureCategory:'prerequisite-recovery',
          issues:[{id:'prerequisite-recovery',problem:`核查并解除最终目标的必要条件阻碍：${verdict.reason}`,
            acceptanceCriteria:'回顾原目标和现有真实取证，按已知根因尝试可执行的合法修复或等价交付；不能降低核心要求、伪造输入或绕过授权。'}],
          solution:BLOCKER_GUIDANCE};
        }
      }
      const hasActionableIssues=Array.isArray(verdict.issues)&&verdict.issues.length>0;
      const executionFinding=hasActionableIssues||verdict.failureCategory==='task-tree-maintenance'&&verdict.maintenanceIssues?.length>0;
      if(!executionFinding)throw completionReviewFailure({...verdict,
        failureCategory:verdict.failureCategory&&!['product-rejected','task-tree-maintenance'].includes(verdict.failureCategory)?verdict.failureCategory:'review-format',
        repairStatus:'no-actionable-issues'});
      const nonRepairable=new Set(['model-gateway','model-quota','model-authentication','model-response-timeout','hook-blocked','hook-execution','awaiting-user','workspace-unavailable','review-format','review-interrupted','review-capability','model-context','workspace-storage']);
      if(!repair||nonRepairable.has(verdict.failureCategory))
        throw completionReviewFailure({...verdict,repairStatus:'not-repairable'});
      // Unchanged evidence retains its finding. It cannot justify another
      // checker, but it also does not prove the executor cannot solve it.
      const keys=(verdict.issues?.length?verdict.issues:verdict.maintenanceIssues||[]).map(issue=>key(typeof issue==='string'?{problem:issue}:issue));
      for(const existing of failures.keys())if(!keys.includes(existing))failures.delete(existing);
      const repeats=Math.max(0,...keys.map(id=>failures.get(id)||0));
      const relevant=history.filter(item=>item.findings.some(id=>keys.includes(id)));
      const before=await fingerprint?.(verdict);
      if(before!==undefined&&before!==null)rejectedCandidates.add(before);
      previousReview={...verdict,repairHistory:relevant,repeatedGoalFailures:repeats};
      attempt++;
      onPhase?.('repairing',verdict.failureCategory==='verification-recovery'
        ?'已有成果保留，正在由原执行环境补齐决定性验证回执；不重做业务。'
        :`验收发现问题，已退回执行阶段修复（第 ${attempt} 次）；已有成果保留。`);
      let product;
      try {product=await repair({candidatePath,review:previousReview,attempt,signal});}
      catch(error){
        signal?.throwIfAborted();
        if(error.review?.verdict==='blocked'&&error.recoveryVerified!==true&&error.review.recoveryVerified!==true){
          // A failure not returned through the execution terminal still belongs
          // to its execution owner; do not buy another independent review.
          history.push({attempt,findings:keys,output:error.message,status:'unverified-blocker'});
          for(const id of keys)failures.set(id,(failures.get(id)||0)+1);
          pendingReview={...verdict,repairHistory:history,repairStatus:'unverified-blocker',
            solution:`上次执行提前报告受阻，尚无执行阶段的明确最终回执。保留已完成候选，复用诊断继续，不重新验收或只重发受阻声明。${BLOCKER_GUIDANCE}`};
          onPhase?.('repairing','执行者的受阻声明尚无执行阶段最终回执，正在继续调查、修复或绕过；任务未结束。');
          continue;
        }
        error.stage ||= 'execution-repair';
        if(error.review){error.review.stage=error.stage;error.review.repairHistory=[...relevant,
          {attempt,findings:keys,output:error.message,status:'blocked-or-failed'}];}
        throw error;
      }
      signal?.throwIfAborted();
      await commit();
      const after=await fingerprint?.(verdict);
      const changed=fingerprint?after!==before:undefined;
      const revisited=after!==undefined&&after!==null&&rejectedCandidates.has(after);
      history.push({attempt,findings:keys,output:product?.output||'',changed});
      previousReview={...previousReview,repairDelta:{known:Array.isArray(product?.changedFiles),
        ...(Array.isArray(product?.changedFiles)?{changedFiles:[...new Set(product.changedFiles)]}:{})}};
      for(const id of keys)failures.set(id,(failures.get(id)||0)+1);
      if(changed===false||revisited){
        if(verdict.failureCategory==='verification-recovery')throw capabilityPending(verificationRecovery,'evidence-unavailable');
        pendingReview={...verdict,repairStatus:'no-progress',
        repairHistory:history,
        rootCause:revisited&&changed
          ?'执行者回到了本次验收链中已确认失败的候选状态；不同版本来回切换不是新增完成证据，重复验收同一候选不能推进原目标。'
          :'执行者已返回，但目标相关产物与交付回答均未变化，原验收问题仍成立；重复调度同一输入不能提供新的完成证据。',
        solution:`原验收问题仍有效，不重复验收。复用已有诊断，定位本次无变化原因，换可检验解法或拆独立难点；有实质修改再送验收。${BLOCKER_GUIDANCE}`};
        onPhase?.('repairing','本次返修没有新增有效结果，原执行者正在按具体诊断换方法继续；不重复验收。');
        continue;
      }
      onPhase?.('checking','执行阶段修复已保存，重新只读验收。');
    }
  }catch(error){
    error.workspacePath ||= candidatePath;
    error.retainedWorkspaces=[...(error.retainedWorkspaces||[]),{workspacePath:candidatePath,sourcePath:candidatePath,role:'review-candidate'}];
    throw error;
  }
}
