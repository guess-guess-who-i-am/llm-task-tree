import {validateResumeGuidance} from './resume-guidance.js';
import { hasParallelFrontier, assertDistinctTaskScopes, JOB_DELIVERY_PROPERTIES, GOAL_COVERAGE_PROPERTY, normalizeGoalCoverage, normalizeDeliveryContract } from './execution-coordination.js';
import {executionErrorDetails,isExecutionBlocked} from './execution-error.js';
import {withSuspendedAgentSlot} from './agent-capacity.js';
import {ALLOCATION_GUIDANCE} from './execution-allocation.js';
import {isDeepStrictEqual} from 'node:util';
import {RECOVERY_SPLIT_GUIDANCE as BLOCKER_SPLIT_GUIDANCE} from './delivery-guidance.js';

export const NODE_EXECUTION_TOOL = {
  type: 'function',
  function: {
    name: 'task_tree_plan_execute',
    description: '把已明确的独立实质工作当前轮直接派发并启动；独立来源、平台、模块可分别负责，不先自己串行做完。不设固定人数；子Agent发现新的独立剩余工作可继续递归，不创建空管理层。微小批量修改自己完成。公共接口和共享文件由唯一负责人修改，其他分支交独立成果；只让真正消费上游结果的步骤等待。使用已有输入与约定，无需先比较单人模型轮次或证明精确提速；考虑真实最长依赖路径，交接、排队和检查不是额外准入手续。保存已有成果，宿主整合并统一验收，成功交棒后当前会话结束。'+BLOCKER_SPLIT_GUIDANCE,
    parameters: {
      type: 'object', additionalProperties: false, required: ['reason', 'jobs'],
      properties: {
        reason: { type: 'string', minLength: 1, description: '为什么拆分能加快当前目标，哪些交付物可独立完成' },
        sharedContract: { type: 'string', description: 'Planner 一次约定各分支共享的接口、字段、错误语义及负责人；无跨分支接口可省略。原文发给所有 Worker。' },
        acceptanceCriteria: JOB_DELIVERY_PROPERTIES.acceptanceCriteria,
        coverage: GOAL_COVERAGE_PROPERTY,
        ensureSourceTreeDelivery: {type:'boolean',description:'只有用户本轮要求将最终成果写回当前来源节点时填 true。仅从该节点启动业务实现、搜索或分析时省略。其他树或节点的写入由 jobs 的 deliverables 声明。'},
        jobs: { type: 'array', minItems: 2, items: {
          type: 'object', additionalProperties: false, required: ['taskId', 'title', 'instruction'],
          properties: {
            taskId: { type: 'string', minLength: 1 },
            nodeId: { type: 'string', description: '已有的本分支节点 ID；省略时使用当前节点' },
            title: { type: 'string', minLength: 1 },
            instruction: { type: 'string', minLength: 1, description: '独立交付物、输入、接口职责、边界、完成依据及回写节点；避免重复' },
            workEstimate: { type: 'string', description: '剩余工作量、关键路径和估计依据及不确定性；按独立交付收益分组，不设固定分钟目标，不是执行期限' },
            ...JOB_DELIVERY_PROPERTIES,
            dependencyReason: { type: 'string', description: '仅在确实必须等待上游时填写不能并行的真实原因' },
            writeSet: { type: 'array', items: { type: 'string' } },
            dependsOn: { type: 'array', items: { type: 'string' } }
          }
        } }
      }
    }
  }
};

export const ADAPTIVE_NODE_INSTRUCTIONS = [
  ALLOCATION_GUIDANCE,
  '按工作量、独立交付性和耦合分组；仅读规则不算业务进展。',
  '覆盖本轮交付物。dependsOn须有inputPaths匹配上游deliverables或非文件dependencyReason；已有快照可直接复用，不能靠消费语句猜测依赖。sharedContract统一接口、字段、失败语义及负责人，原文发全部Worker；instruction写输入、成果及边界，用户要求树交付时写明目标节点。',
  'deliverables写实际路径、mode（update变化，present已满足，delete删除）及树nodeIds；acceptanceCriteria写可观察验收，沿用用户本轮完成标准，明确实际入口、输入及业务结果，并由交付该能力的任务负责；只交研究报告、工具或缺口记录不能代替用户要的功能。只读论证不强造文件；宿主核对落盘，独立检查判质量。',
  '把最终用户效果拆到实际交付者：每支交可直接使用的功能和必要验证，接口及最终接入有明确负责人；消费分支复用上游有效回执，只验证实际衔接。不创建只为检查兄弟成果的中间任务，不把探针、评估、冻结快照或额外报告设成默认完成条件；只有用户明确要求或直接影响目标才做。不得用细枝末节增加工作量，也不能漏掉真正影响入口的缺陷。',
  '各支优先直交最终功能/子树；有真实产物消费关系时允许先并行准备、再按实际结果接入，综合判断复用现有交付任务。one-shot：task_tree_plan_execute({"reason":"两类需求独立论证","sharedContract":"中文说明医生步骤、输入输出；节点MED和DRUG前缀；各支直接链接实际子树，宿主合并","jobs":[{"taskId":"medical","title":"医疗需求","instruction":"分析需求并直接写subtrees/medical.md的最终节点","deliverables":[{"path":"subtrees/medical.md","mode":"update","nodeIds":["MED"]}]},{"taskId":"pharmacy","title":"药房需求","instruction":"分析需求并直接写subtrees/pharmacy.md的最终节点","deliverables":[{"path":"subtrees/pharmacy.md","mode":"update","nodeIds":["DRUG"]}]}]})。示例路径和节点换成本轮实际值；片段不是最终交付，确需组装由执行者完成。',
  '分支完成即整合；最终验收只读检查目标、接口和实际成果，问题回原执行者修复重验。只有用户要求把结果写回当前来源节点时才设置 ensureSourceTreeDelivery，并交付实际树内容。工具返回最终回执并结束父轮次，不能安排返回后的补写。',
  '执行汇报节点由宿主维护，不需要每支另做读树、写树、复查树。已有明确接口时直接批量实现并运行必要测试，输出结论、证据和未解决缺口；不为措辞修饰重复生成。'
].join('\n');

export const WORKER_SPLIT_TOOL = {
  ...NODE_EXECUTION_TOOL,
  function: {...NODE_EXECUTION_TOOL.function, name:'task_tree_split_work',
    description:'子Agent可立即把本包内独立来源、平台、模块或验证交给更多子Agent启动，不必先自己逐项调查或实施；不把已知工作包挤成两三个大包，不设固定人数。只拆未完成、无人负责的实质工作，微小批量修改自己完成。沿用父级接口，公共文件唯一负责人，子任务用独立产物；只有真实上游消费才填dependsOn及inputPaths或dependencyReason。不要为分工另开规划会话或证明精确提速，考虑最长依赖路径，交接、排队和检查不是额外准入手续。已知工作包直接派发，不建只再分组的中间层。宿主保存已有成果，成功交棒后父会话结束；必要接入交明确后继。'+BLOCKER_SPLIT_GUIDANCE,
    parameters:{...NODE_EXECUTION_TOOL.function.parameters,properties:{
      reason:NODE_EXECUTION_TOOL.function.parameters.properties.reason,
      sharedContract:{type:'string',description:'仅补充本分支子任务共享的接口、字段及负责人；父级已有约定继续生效，不得覆盖或改变。宿主将父级与本次补充原文一并交给子执行者。'},
      jobs:{...NODE_EXECUTION_TOOL.function.parameters.properties.jobs,items:{
        ...NODE_EXECUTION_TOOL.function.parameters.properties.jobs.items,
        properties:{...NODE_EXECUTION_TOOL.function.parameters.properties.jobs.items.properties,
          issueIds:{type:'array',minItems:1,items:{type:'string',minLength:1},description:'返修拆分时关联本次实际问题ID；各孩子只负责自己的instruction、交付物和验收条件，父级负责全部原问题的整体重验。普通执行拆分无需填写。'}}}}
    }}}
};

export const WORKER_DELEGATE_TOOL = {
  type:'function',function:{name:'task_tree_delegate_work',
    description:'把一项或多项独立的剩余成果交给助手立即并行，自己在原会话继续保留的主线，不结束父会话。retained明确自己继续负责的成果，jobs明确助手独立负责的成果，双方不重复实施。宿主把当前已落盘输入保存成同一Git版本交给助手；助手不等待父任务结束。真正消费双方成果的后续任务由宿主等待收齐。回执丢失时用原taskId和原合同重试，复用已提交助手；新委派使用新的taskId。需要全部交棒时用task_tree_split_work。',
    parameters:{type:'object',additionalProperties:false,required:['reason','retained','jobs'],properties:{
      reason:NODE_EXECUTION_TOOL.function.parameters.properties.reason,
      sharedContract:WORKER_SPLIT_TOOL.function.parameters.properties.sharedContract,
      retained:{type:'object',additionalProperties:false,required:['instruction'],properties:{
        instruction:{type:'string',minLength:1,description:'自己继续负责的实际剩余成果，助手负责部分从此移交，不再重复'},
        ...JOB_DELIVERY_PROPERTIES
      }},
      jobs:{...NODE_EXECUTION_TOOL.function.parameters.properties.jobs,minItems:1}
    }}}
};

function acceptedBusinessOutput(result) {
  if (result.result?.delivery?.output) return result.result.delivery.output;
  const delivered = (result.jobs || []).filter(job => job.status === 'completed' && !job.splitChildren?.length && job.output?.trim());
  const business = delivered.filter(job => job.deliveryRole !== 'source-tree-summary');
  const answers = (business.length ? business : delivered)
    .map(job => `### ${job.title || job.taskId}\n\n${job.output.trim()}`);
  // The checker decides acceptance; its reason is not the answer to the user.
  // Reuse completed outputs verbatim instead of paying for another model turn.
  return answers.join('\n\n') || result.result?.summary || '分支已整合并通过检查，但执行者未返回业务结论；请查看已合入成果。';
}

export function createAdaptiveNodeExecution({ coordinator, workspace, state, nodeId, treeScope, objective, contextMessages = [], historyMessages = contextMessages, onProgress = () => {}, resumeRunId, resumeGuidance }) {
  let delegated = false;
  return async (name, args, { signal } = {}) => {
    if (name !== NODE_EXECUTION_TOOL.function.name) throw new Error(`未知执行工具：${name}`);
    if (delegated) throw new Error('本轮已提交拆分，请复用返回的实际分支结果，不重复提交。');
    signal?.throwIfAborted();
    let jobs = args.jobs.map(job => ({ ...job, nodeId: job.nodeId || nodeId, dependsOn: job.dependsOn || [], writeSet: job.writeSet || [] }));
    assertDistinctTaskScopes(jobs);
    // Reject misplaced criteria before even checkpointing the parent. The tool
    // error stays in this session so the planner can correct and submit again.
    for(const job of jobs)normalizeDeliveryContract(job);
    normalizeDeliveryContract({acceptanceCriteria:args.acceptanceCriteria});
    const coverage=normalizeGoalCoverage(args.coverage,jobs);
    // A retained run is not the newly submitted plan. Resume only the same
    // contract; otherwise checkpoint the current candidate and start these jobs.
    const previous=resumeRunId?await coordinator.snapshot(resumeRunId):null;
    const originalJobs=previous?.jobs?.filter(job=>!job.parentTaskId&&job.deliveryRole!=='source-tree-summary')||[];
    const comparableJobs=previous?.jobs?.length===args.jobs.length?previous.jobs:originalJobs;
    const resumeExisting=Boolean(previous&&previous.objective===objective&&comparableJobs.length===args.jobs.length
      &&args.jobs.every(job=>{const old=comparableJobs.find(item=>item.taskId===job.taskId);return old&&Object.entries(job).every(([key,value])=>isDeepStrictEqual(value,old[key]));})
      &&(args.sharedContract===undefined||args.sharedContract===previous.sharedContract)
      &&(args.acceptanceCriteria===undefined||isDeepStrictEqual(args.acceptanceCriteria,previous.acceptanceCriteria))
      &&(args.ensureSourceTreeDelivery===undefined||args.ensureSourceTreeDelivery===Boolean(previous.ensureSourceTreeDelivery))
      &&(args.coverage===undefined||isDeepStrictEqual(coverage,previous.coverage)));
    if(resumeGuidance!==undefined){
      if(!resumeExisting)throw Object.assign(new Error('续接指导必须沿原分工恢复，不能另开计划'),{code:'INVALID_RESUME_GUIDANCE',statusCode:409});
      validateResumeGuidance(previous,resumeGuidance);
    }
    if(!resumeExisting && coordinator.validatePlan)jobs=await coordinator.validatePlan(jobs,{workerPath:state.workerPath,
      sourceSelection:{treeId:treeScope.tree.id,subtree:treeScope.tree.path,nodeId}});
    if (!hasParallelFrontier(jobs)) throw new Error('该拆分没有可并行的实质交付前沿；纯串行链由当前执行者直接完成。');
    state.pendingDelegation={...args,jobs,status:'preparing',stage:'delegation-checkpoint'};
    const preparationFailed=(cause,stage)=>{
      if(signal?.aborted)throw cause;
      if(cause.code==='PARALLEL_PLAN_INVALID'){
        state.pendingDelegation={...state.pendingDelegation,status:'invalid',stage:'plan-validation',
          error:{code:cause.code,message:cause.message}};
        throw cause;
      }
      const error=Object.assign(new Error(`分工准备失败，子任务尚未启动；原成果与分工计划已保留：${cause.message}`,{cause}),{
        code:'DELEGATION_PREPARATION_FAILED',causeCode:cause.code||'',stage,
        workspacePath:cause.workspacePath||state.workerPath,retainedWorkspaces:cause.retainedWorkspaces||[]});
      state.pendingDelegation={...state.pendingDelegation,status:'failed',stage,error:{code:error.code,causeCode:error.causeCode,message:error.message},
        workspacePath:error.workspacePath,retainedWorkspaces:error.retainedWorkspaces};
      onProgress({status:'failed',event:'delegation_preparation_failed',phase:'delegation-failed',reason:args.reason,message:error.message,
        error:{code:error.code,causeCode:error.causeCode,stage,workspacePath:error.workspacePath}});
      throw error;
    };
    // Delegation preparation may itself need a conflict resolver Agent.
    // Yield before checkpoint/start, not only after children have been queued.
    // Reacquire once before this parent returns to its model runtime.
    const {run,result}=await withSuspendedAgentSlot(async()=>{
      try {if (!resumeExisting && await workspace.hasChanges(state)) {
        onProgress({status:'preparing',reason:args.reason,phase:'checkpoint',message:'保存已有成果后拆分剩余工作'});
        const checkpoint=await workspace.checkpoint(state,{nodeId,objective,signal,treeFile:treeScope.tree.path,historyMessages,sharedContract:args.sharedContract,
        onTiming:sample=>onProgress({event:'delegation_timing',status:'preparing',detail:sample,reason:args.reason}),
        onPhase:(phase,message)=>onProgress({event:'delegation_preparing',status:'preparing',phase,message,reason:args.reason}),
        onNotification:notification=>onProgress({event:'merge_conflict_progress',status:'preparing',detail:{notification},reason:args.reason})});
        state.delegationCheckpoint={...checkpoint,appliedFiles:[...new Set([...(state.delegationCheckpoint?.appliedFiles||[]),...checkpoint.appliedFiles])],
          treeChanges:[...(state.delegationCheckpoint?.treeChanges||[]),...(checkpoint.treeChanges||[])]};
      }} catch(error){preparationFailed(error,'delegation-checkpoint');}
      const options = {
        treeId: treeScope.tree.id, subtree: treeScope.tree.path, nodeId, objective,
        ...(resumeGuidance===undefined?{}:{resumeGuidance}),
        incremental: true, finalReviewOnly: true, signal, contextMessages, historyMessages, sharedContract: args.sharedContract || '', acceptanceCriteria:args.acceptanceCriteria, coverage,
        auditDependencies: true, ensureSourceTreeDelivery: args.ensureSourceTreeDelivery===true,
        reviewBaselineCommit: state.snapshotCommit, initialReceipt: state.delegationCheckpoint,
        onProgress: progress => onProgress({ ...progress, reason: args.reason })
      };
      state.pendingDelegation={...state.pendingDelegation,stage:'delegation-start'};
    onProgress({event:'delegation_preparing',status:'preparing',phase:'delegation-start',reason:args.reason,message:'已有成果已保存，正在创建并行工作区'});
      let run;
      try {run = resumeExisting ? await coordinator.resume(resumeRunId,options) : await coordinator.start(jobs,options);}
      catch(error){preparationFailed(error,'delegation-start');}
      delegated = true;
      state.pendingDelegation={...state.pendingDelegation,status:'started',runId:run.id};
      onProgress({ id: run.id, status: run.status, jobs: run.jobs, supervision:run.supervision, reason: args.reason });
      const result = await coordinator.wait(run.id);
      return {run,result};

    });
    // Successful siblings stay applied even when another branch fails or is stopped.
    // Parent won't edit or continue after this operation. Refreshing two
    // worktrees merely to report already integrated results is unnecessary.
    const receipt = {
      ok: result.status === 'accepted', runId: run.id, status: result.status,
      error: result.error || '',
      ...(result.failure?{failure:result.failure}:{}),
      review: result.review || null,
      reviewRepairs:(result.reviewRepairs||[]).map(item=>Object.fromEntries(['taskId','sourceTaskId','attempt','issueIds','status','workspacePath','candidatePath','baseCommit','commit','changedFiles','error'].filter(key=>item[key]!==undefined).map(key=>[key,item[key]]))),
      repairJobs:result.repairJobs||[],
      partialIntegration: result.result?.partialIntegration || null,
      retainedWorkspaces: result.retainedWorkspaces || [],
      ...(result.deliveryTarget?{deliveryTarget:result.deliveryTarget}:{}),
      ...(result.result?.delivery?{delivery:result.result.delivery}:{}),
      workspacePath: result.workspacePath || '',
      sharedContract: args.sharedContract || '',
      reviewBaselineCommit: state.snapshotCommit,
      appliedFiles: result.result?.appliedFiles || [],
      treeChanges: result.result?.treeChanges || [],
      jobs: result.jobs.map(job => ({ taskId: job.taskId, nodeId: job.nodeId, title: job.title, instruction:job.instruction,
        status: job.status, output: job.output, verificationReceipt:job.verificationReceipt||[], error: job.error, failure: job.failure || null, changedFiles: job.changedFiles,
        appliedFiles: job.appliedFiles || [], treeChanges: job.treeChanges || [], commit: job.commit || '', review: job.review || null, subtreeFile: job.subtreeFile, workspacePath: job.workspacePath || '' }))
    };
    // The one final checker owns acceptance. The parent only keeps its receipt.
    state.delegationReceipt = receipt;
    state.finalDelegationReceipt = receipt;
    // A failed dependency frontier can finish without a final review event.
    // Publish the settled run to the owner even on that path.
    onProgress({id:run.id,status:result.status,error:receipt.error,jobs:result.jobs,
      result:result.result,coordination:result.coordination,repairJobs:receipt.repairJobs,
      supervision:result.supervision,reason:args.reason});
    // Cancellation cannot skip the checkpoint handoff: the last repair may
    // contain work that does not exist in the original worker or live project.
    try {signal?.throwIfAborted();}
    catch(error){error.workspacePath=receipt.workspacePath;error.retainedWorkspaces=receipt.retainedWorkspaces;error.delegationReceipt=receipt;throw error;}
    const failedReview = result.jobs.find(job => job.reviewFailed && !isExecutionBlocked(job));
    if (failedReview) {
      const error = new Error(failedReview.error || '分支最后检查失败，本轮停止；已合入的成功分支保留。');
      error.code = 'COMPLETION_REVIEW_FAILED';
      error.review = failedReview.review;
      error.workspacePath = failedReview.workspacePath || receipt.workspacePath;
      error.retainedWorkspaces=receipt.retainedWorkspaces;
      error.delegationReceipt=receipt;
      throw error;
    }
    return { ...receipt, hostCompletion: { status: receipt.ok ? 'completed' : receipt.status==='blocked'?'blocked':'failed',
      output: receipt.ok ? acceptedBusinessOutput(result) : `${receipt.status==='blocked'?'待补充条件或协调':'执行失败'}；已整合成果保留但尚未验收。\n${receipt.error}`,
      ...(receipt.ok ? {} : { error: {message:receipt.error,code:receipt.review?'COMPLETION_REVIEW_FAILED':'EXECUTION_FAILED',
        ...executionErrorDetails(receipt.failure),...(receipt.review?{review:receipt.review}:{})} }) } };
  };
}
