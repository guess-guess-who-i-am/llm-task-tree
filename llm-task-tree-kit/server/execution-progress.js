const phaseLabels={preparing:'已收到请求，正在准备执行', 'preparing-attachments':'正在准备本轮附件', 'preparing-workspace':'正在准备隔离工作区', 'preparing-context':'正在准备任务上下文',queued:'请求已收到',loading:'正在加载共享工具',planning:'正在复评独立剩余任务的并发执行方式',model:'正在等待模型响应',summarizing:'正在整理长上下文，完成后继续执行',retrying:'网关暂时异常，正在自动恢复',streaming:'正在接收模型输出',tool:'正在调用工具',saving:'正在保存结果',merging:'正在整合结果，尚未完成',checking:'正在独立检查整合结果（最终验收），尚未完成',repairing:'正在修复检查发现的问题',finalizing:'执行者已输出，正在收尾，尚未完成'};

import {branchActivity,deliveryCounts} from './agent-outcomes.js';
const liveIntegrationPhases=new WeakMap();
// Repair workers belong to execution, even while the coordinator's outer
// acceptance status remains checking. Do not let generic worker events erase it.
export function recordWorkerIntegrationPhase(job,name,label,now=Date.now()) {
  if(job.workerCompleted===true){
    job.workerCompletedAt ||= new Date(now).toISOString();
    if(job.requestActivity)job.requestActivity={...job.requestActivity,status:'completed',at:job.workerCompletedAt};
  }
  const prior=job.integrationPhase;
  const live=liveIntegrationPhases.get(job)===prior&&prior;
  const durationsMs={...(prior?.durationsMs||{})};
  if(live?.name&&live.name!==name&&Number.isFinite(Date.parse(live.startedAt)))durationsMs[live.name]=(durationsMs[live.name]||0)+Math.max(0,now-Date.parse(live.startedAt));
  job.integrationPhase={name,label,startedAt:live?.name===name?live.startedAt:new Date(now).toISOString(),
    updatedAt:new Date(now).toISOString(),durationsMs};
  liveIntegrationPhases.set(job,job.integrationPhase);
}

export function endWorkerIntegrationPhase(job,now=Date.now()) {
  const prior=job.integrationPhase;
  if(!prior?.name)return;
  const durationsMs={...prior.durationsMs};
  const started=Date.parse(prior.startedAt);
  if(prior.name!=='completed'&&liveIntegrationPhases.get(job)===prior&&Number.isFinite(started))
    durationsMs[prior.name]=(durationsMs[prior.name]||0)+Math.max(0,now-started);
  // Retain measured durations, but nobody owns a live phase after this turn.
  // A checkpoint loaded from another process cannot prove elapsed live time.
  liveIntegrationPhases.delete(job);
  job.integrationPhase={durationsMs};
}

export function recordParallelExecutionPhase(run,progress) {
  run.updatedAt=new Date().toISOString();
  const event=progress.event||'',detail=progress.detail||{};
  if(progress.phase==='checkpoint'||event==='delegation_preparing'||event==='delegation_preparation_failed'){
    run.executionMode='single';
    run.phase=event==='delegation_preparation_failed'?'delegation-failed':'delegating';
    run.delegationActivity={status:progress.status,message:progress.message,error:progress.error,at:new Date().toISOString()};
    return progress.message;
  }
  if(progress.id) {run.executionMode='parallel';delete run.delegationActivity;}
  if(event==='merge_conflict_progress'||event==='merge_conflict_detected')run.phase='merging';
  else if(event==='final_review_phase')run.phase=detail.phase;
  else if(event==='final_review_started'||event==='final_review_progress')run.phase='checking';
  else if(event.startsWith('review_repair_')||(progress.coordination||run.parallel?.coordination)?.phase==='repairing')run.phase='repairing';
  else run.phase=progress.status==='checking'?'checking':'parallel';
  let message=event==='final_review_phase'?detail.message:'';
  if(event==='review_repair_started')message=`验收问题已退回原执行阶段，${detail.taskIds?.length||0} 个执行者开始修复；已有成果保留。`;
  if(event==='review_repair_progress'){
    const notification=detail.notification||{},tool=notification.params?.toolName;
    message=`执行阶段修复 ${detail.taskId||''}：${tool?`${notification.method==='tool/completed'?'工具完成':'调用工具'} ${tool}`:'正在处理修复任务'}`;
  }
  if(message)run.reviewActivity={...run.reviewActivity,message,at:new Date().toISOString()};
  return message;
}

import { contextLimitDetails } from './model-context-error.js';

// Review notifications have a separate owner. They must never overwrite the
// executing agent's answer, streams or model timing, nor mark the run accepted.
export function recordIntegrationProgress(run,message) {
  const method=message?.method||'',params=message?.params||{};
  const merging=run.phase==='merging',repairing=run.phase==='repairing';
  if(run.phase==='repairing'&&!method.startsWith('execution/capacity-')){
    const activity=params.toolName?`执行阶段修复：${method==='tool/completed'?'工具完成':'调用工具'} ${params.toolName}`
      : method==='model/request-started'?'执行阶段修复：正在等待执行模型响应'
      : method==='model/request-retrying'?'执行阶段修复：模型请求正在重试'
      : method==='item/updated'?'执行阶段修复：正在处理执行者输出':'';
    if(activity)run.reviewActivity={...run.reviewActivity,message:activity,at:new Date().toISOString(),waitingForCapacity:false};
    return activity;
  }
  let activity='';
  if(method==='execution/capacity-waiting')activity=`正在排队等待 Agent 额度（${params.active??'?'} 个执行中，${params.waiting??'?'} 个等待）；尚未请求${merging?'合并':repairing?'返修':'验收'}模型`;
  else if(method==='execution/capacity-acquired')activity=`已取得执行额度，继续${merging?'合并':repairing?'返修':'验收'}`;
  else if(method==='runtime/loading')activity=merging?'正在加载合并工具':'正在加载最后验收的共享工具';
  else if(method==='model/request-started')activity=merging?'正在等待合并模型响应':'最终验收：正在等待模型响应';
  else if(method==='model/stream-progress')activity='验收模型正在生成，尚未调用新的取证工具';
  else if(method==='item/updated'&&params.item?.type==='agentMessage')activity='正在接收验收输出，整轮尚未结束';
  else if(method==='item/updated'&&params.item?.type==='reasoning')activity='验收模型正在分析，整轮尚未结束';
  else if(method==='model/round-completed')activity='验收模型本次响应已结束，正在处理结果';
  else if(method==='review/submitted')activity='验收判定已收到，正在处理整合与保存';
  else if(method==='review/stage'&&params.operation){
    const labels={'review.completion-guard':'核对验收输入与判定','review.pending-messages':'核对待处理协作消息',
      completionGuard:'核对交付内容','review.dependencies.inspect':'核对并发输入变化',
      'review.dependencies.validate':'核对最终输入版本','review.dependencies.delta-receipt':'核对无关变化回执',
      'review.inputs':'准备验收输入','review.turn':'执行独立验收','review.parse':'读取验收判定'};
    const label=labels[params.operation];
    if(label)activity=`验收${label}${params.status==='started'?'中':params.status==='failed'?'中断':'完成'}`;
  }
  else if(method==='model/request-retrying')activity='验收请求正在自动重试';
  else if(method==='tool/started')activity=`验收调用 ${params.toolName||'工具'}`;
  else if(method==='tool/completed')activity=`验收${params.result?.ok===false?'工具失败':'工具完成'}：${params.toolName||'工具'}`;
  else if(method==='review/verification-preparation')activity=params.status==='started'
    ?'验收正在准备隔离副本，验证命令尚未启动'
    :params.status==='completed'?'验收副本准备完成，正在启动验证命令':'验收副本准备中断，尚未取得验证结果';
  else if(method==='execution/finalizing')activity='验收输出已收到，正在执行收尾 Hook';
  else if(method==='hook/started'&&params.event==='Stop')activity='验收输出已收到，正在执行收尾 Hook';
  else if(method==='hook/completed'&&params.event==='Stop')activity='验收收尾 Hook 已返回，正在处理验收结果';
  else if(method==='hook/failed')activity=params.event==='Stop'?'验收收尾 Hook 执行失败，正在处理错误':'验收准备 Hook 执行失败，正在处理错误';
  else if(method==='execution/saving')activity='正在保存验收结果，整轮尚未结束';
  else if(method==='execution/continuing')activity=params.message;
  else if(method==='review/dependency-clarification')activity=params.message;
  else if(method==='model/continuing')activity=params.message;
  else if(method.startsWith('context/compaction-'))activity=params.message||'正在整理验收上下文';
  if(merging)activity=activity.replaceAll('验收','合并');
  if(method==='tool/completed'&&params.result?.observation?.newInformation===false)
    activity='合并重复读取：相同版本和窗口没有新信息，正在纠偏';
  if(activity) {
    const previous=method==='runtime/loading'?{}:run.reviewActivity||{},now=new Date().toISOString();
    run.reviewActivity={...previous,message:activity,at:now,startedAt:previous.startedAt||now,
      round:(previous.round||0)+(method==='model/request-started'?1:0),
      receivedChars:(previous.receivedChars||0)+(method==='item/updated'?String(params.item?.delta||'').length:0)};
    if(['runtime/loading','model/request-started','tool/started','execution/finalizing','execution/saving','review/submitted'].includes(method)
      ||method==='hook/started'&&params.event==='Stop'||method==='review/verification-preparation'
      ||method==='review/stage'&&params.status==='started') {
      run.reviewActivity.activityStartedAt=now;
      delete run.reviewActivity.activityEndedAt;
    }
    if(['tool/completed','model/round-completed','hook/failed'].includes(method)||method==='hook/completed'&&params.event==='Stop')run.reviewActivity.activityEndedAt=now;
    const stages={'runtime/loading':'loading','model/request-started':'model','model/stream-progress':'streaming',
      'model/round-completed':'model-result','tool/started':'tool','tool/completed':'tool-result',
      'model/continuing':'continuing','review/submitted':'final-result','execution/finalizing':'hook',
      'execution/saving':'saving','execution/capacity-waiting':'capacity','hook/failed':'hook-result'};
    if(stages[method])run.reviewActivity.stage=stages[method];
    if(method==='review/stage'){
      run.reviewActivity.stage='host';
      run.reviewActivity.operation=params.operation;
      if(params.status!=='started')run.reviewActivity.activityEndedAt=now;
    }
    if(method==='review/verification-preparation'){
      run.reviewActivity.stage=params.status==='started'?'verification-preparation':params.status==='completed'?'tool':'tool-result';
      if(params.status==='failed')run.reviewActivity.activityEndedAt=now;
    }
    if(method==='model/request-started')run.reviewActivity.stream=null;
    if(method==='model/stream-progress')run.reviewActivity.stream=Object.fromEntries(
      ['textChars','reasoningChars','toolArgumentChars','toolCalls'].filter(key=>Number.isFinite(params[key])).map(key=>[key,params[key]]));
    if(method==='tool/started'){
      run.reviewActivity.lastToolRound=previous.round||0;
      run.reviewActivity.lastToolAt=now;
      run.reviewActivity.roundsWithoutTools=0;
    }
    if(method==='model/continuing')run.reviewActivity.roundsWithoutTools=Math.max(0,(previous.round||0)-(previous.lastToolRound||0));
    if(method==='execution/capacity-waiting')run.reviewActivity.waitingForCapacity=true;
    if(['execution/capacity-acquired','runtime/loading','model/request-started'].includes(method))run.reviewActivity.waitingForCapacity=false;
    if(method==='execution/capacity-acquired')run.reviewActivity.capacityWaitMs=(previous.capacityWaitMs||0)+(Number(params.waitMs)||0);
    if(method==='model/continuing')run.reviewActivity.continuation={reason:params.reason||'',detail:params.detail||'',at:now};
    if(method==='model/round-completed')run.reviewActivity.lastModelRound=Object.fromEntries(
      ['round','requestMs','streamMs','totalMs','toolCalls','finishReason','outputChars','reasoningChars','errorCode'].filter(key=>params[key]!==undefined).map(key=>[key,params[key]]));
  }
  return activity;
}

export function recordCompactionProgress(run, method) {
  if (method === 'context/compaction-started') run.phase = 'summarizing';
  if (['context/compaction-completed', 'context/compaction-deferred', 'context/compaction-failed', 'context/compaction-capacity-warning'].includes(method)) {
    run.phase = 'model';
    delete run.retryAt;
  }
}

// A retained run id can span many user turns. Model timing identifies the
// latest attempt; its end still includes merge/review, never only model time.
const runStartedAt=run=>{
  const created=Date.parse(run.createdAt),attempt=Date.parse(run.timing?.startedAt);
  return Number.isFinite(attempt)&&(!Number.isFinite(created)||attempt>created)?attempt:created;
};
export function recordRunDuration(samples,run) {
  const totalMs=Date.parse(run.updatedAt)-runStartedAt(run);
  if(run.status!=='completed'||!Number.isFinite(totalMs)||totalMs<=0) return;
  const sample={runId:run.id,treeId:run.treeId,nodeId:run.nodeId,totalMs};
  const index=samples.findIndex(s=>s.runId===run.id);
  if(index<0)samples.push(sample);else samples[index]=sample;
}

export function readableExecutionError(error) {
  const raw=String(error||'');
  const capacity=contextLimitDetails(raw);
  if(capacity && !raw.startsWith('上下文摘要失败'))return `上下文容量恢复未完成${capacity.inputTokens?`：输入 ${capacity.inputTokens} token，模型窗口 ${capacity.windowTokens} token`:''}；不是普通网络故障。原文与已保存成果保留，留空发送可继续恢复。`;
  if (/^git diff 失败(?::\s*)?$/i.test(raw.trim())) {
    return 'Git 差异读取失败：后端没有返回具体诊断；已保留本轮工作区，重新执行会重新建立差异。请检查项目是否仍是 Git 仓库及工作区权限。';
  }
  if (raw.startsWith('上下文摘要失败')) {
    const http = raw.match(/HTTP (\d+)/), code = raw.match(/MODEL_[A-Z_]*TIMEOUT/);
    return `上下文摘要失败${http ? `（网关 HTTP ${http[1]}）` : code ? `（${code[0]}）` : ''}，当前输入需要压缩才能继续；本轮已结束。原文和已保存结果保留，留空点击发送可重试摘要并继续。`;
  }
  if (raw === 'DeepSeek 请求超时') return '本轮累计执行达到时间上限，已结束；不是单次 API 请求超时。输入框留空点击发送可继续，已保存结果不回滚。';
  const http=raw.match(/(?:DeepSeek|模型) HTTP (\d+)/);
  if(http) {
    const retries=raw.match(/已重试 (\d+) 次/);
    return `模型网关返回 HTTP ${http[1]}${retries?`（已自动重试 ${retries[1]} 次，仍失败）`:''}，本轮执行已失败；不是仍在执行。请稍后重试，已有成功保存的修改不会自动回滚。`;
  }
  return raw;
}

export function executionProgress(run,samples=[],now=Date.now()) {
  const terminal=['completed','failed','blocked','stopped'].includes(run.status);
  // A started run is stronger evidence than an old parent checkpoint event.
  // Keep review/repair phases intact; they own the final delivery decision.
  if(!terminal&&['delegating','delegation-failed'].includes(run.phase)&&run.parallel?.id&&run.parallel.jobs?.length&&['running','preparing','queued'].includes(run.parallel.status)) {
    run={...run,phase:'parallel',delegationActivity:undefined};
  }
  const started=runStartedAt(run);
  const ended=terminal?Date.parse(run.updatedAt):now;
  const elapsedMs=Number.isFinite(started)?Math.max(0,(Number.isFinite(ended)?ended:now)-started):0;
  const durations=samples.filter(s=>s.treeId===run.treeId&&s.nodeId===run.nodeId&&Number.isFinite(s.totalMs)&&s.totalMs>0).map(s=>s.totalMs).sort((a,b)=>a-b);
  const mid=Math.floor(durations.length/2);
  const median=durations.length?(durations.length%2?durations[mid]:(durations[mid-1]+durations[mid])/2):null;
  const overEstimate=!terminal&&median!==null&&elapsedMs>=median;
  const countdown=run.phase==='retrying'&&Number.isFinite(run.retryAt)?`（约 ${Math.max(0,Math.ceil((run.retryAt-now)/1000))} 秒后再次请求）`:'';
  const delegationLabel=run.delegationActivity?.status==='failed'?'分工准备失败，子任务尚未启动；成果与计划已保留，等待恢复'
    :run.phase==='delegating'?`${run.delegationActivity?.message||'正在保存分工检查点'}，子任务尚未启动`:'';
  const parallelJobs=run.parallel?.jobs||[];
  const repairJobs=run.parallel?.repairJobs||[];
  const latestRepairAttempt=Math.max(0,...repairJobs.map(job=>Number(job.attempt)||0));
  const repairFrontier=repairJobs.filter(job=>(Number(job.attempt)||0)===latestRepairAttempt);
  const showingRepairs=run.phase==='repairing'&&repairFrontier.length>0;
  const currentJobs=showingRepairs?repairFrontier:parallelJobs;
  const counts=deliveryCounts(currentJobs);
  const stage=branchActivity(currentJobs);
  const stageLabel=parallelJobs.length?[
    currentJobs.some(job=>Number.isSafeInteger(job.activeModelRequests))?`分支模型请求 ${stage.requests} 在途`:'分支模型请求未采集',
    ...(stage.waitingForUpstream?[`等上游 ${stage.waitingForUpstream}`]:[]),
    ...(stage.preparing?[`准备 ${stage.preparing}`]:[]),
    ...(stage.integrating?[`整合 ${stage.integrating}`]:[]),
    ...(stage.tools?[`工具 ${stage.tools}`]:[]),
    ...(stage.retrying?[`重试 ${stage.retrying}`]:[])
  ].join(' · '):'';
  const waitingWithoutActiveBranches=counts.waiting>0&&counts.running===0;
  const scheduledWaiting=currentJobs.some(job=>['planned','queued'].includes(job.status)||job.capacityActivity?.status==='waiting');
  const leaves=currentJobs.filter(job=>!job.splitChildren?.length&&job.status!=='delegated');
  const parallelProgress=parallelJobs.length?`（${counts.completed}/${counts.total} 完成，${leaves.filter(job=>job.status==='failed').length} 失败，${leaves.filter(job=>job.status==='blocked').length} 阻塞，${counts.running} 进行中${counts.waiting?`，${counts.waiting} 等待`:''}${counts.delegated?`，${counts.delegated} 已交棒`:''}） · ${stageLabel}`:'';
  const parallelLabel=waitingWithoutActiveBranches?`${scheduledWaiting?'分支等待执行调度或上游结果':'分支等待用户补充或交付条件变化'}${parallelProgress}`:`正在执行拆分任务${parallelProgress}`;
  const repairProgress=showingRepairs?`返修（${counts.completed}/${counts.total} 完成，${counts.running} 进行中，${counts.waiting} 等待）`:'';
  const integrationActivity=['checking','merging','repairing','finalizing'].includes(run.phase)&&(run.reviewActivity?.message||repairProgress)
    ?[repairProgress,run.reviewActivity?.message].filter(Boolean).join(' · ')+(run.reviewActivity?.roundsWithoutTools>0
      ?`（连续 ${run.reviewActivity.roundsWithoutTools} 轮未执行取证工具）`:''):'';
  const activityStart=Date.parse(run.reviewActivity?.activityStartedAt);
  const activityEnd=Date.parse(run.reviewActivity?.activityEndedAt);
  return {phase:terminal?run.status:run.phase||'model',label:terminal?(run.status==='completed'?'本轮已结束，执行完成':run.status==='stopped'?'本轮已停止':run.status==='blocked'?'待补充条件或协调，已有成果保留':'本轮已结束，执行失败'):run.status==='stopping'?'正在停止模型和工具':run.reviewActivity?.waitingForCapacity?run.reviewActivity.message:run.phase==='capacity'?'正在排队等待 Agent 额度；尚未请求模型':delegationLabel||integrationActivity|| (run.phase==='coordinating'?'协调器正在从已保存检查点恢复，尚未结束':run.phase==='parallel'?parallelLabel:(phaseLabels[run.phase]||phaseLabels.model)+countdown),
    elapsedMs,...(integrationActivity&&Number.isFinite(activityStart)?{
      activityElapsedMs:Math.max(0,(Number.isFinite(activityEnd)?activityEnd:now)-activityStart),
      activityRunning:!Number.isFinite(activityEnd)&&!terminal}:{}),
    lastActivityAt:integrationActivity?run.reviewActivity?.at||run.updatedAt||run.createdAt:run.updatedAt||run.createdAt,
    estimatedRemainingMs:terminal?0:waitingWithoutActiveBranches?null:median!==null&&!overEstimate?Math.round(median-elapsedMs):null,
    estimatedTotalMs:median,estimateRangeMs:waitingWithoutActiveBranches?null:durations.length?[Math.max(0,durations[0]-elapsedMs),Math.max(0,durations.at(-1)-elapsedMs)]:null,
    estimateBasis:waitingWithoutActiveBranches?(scheduledWaiting?'分支等待执行调度或上游结果；等待不代表模型正在推进':'分支正在等待指导或交付条件变化；恢复执行后再参考历史耗时'):durations.length?`同树同节点历史 ${durations.length} 次成功实测的中位耗时；仅供参考，不是完成承诺`:'暂无同节点成功实测，无法可靠预估',sampleCount:durations.length,overEstimate:waitingWithoutActiveBranches?false:overEstimate,
    waitingBranches:counts.waiting,runningBranches:counts.running,
    ...(parallelJobs.length?{branchActivity:stage,branchActivityLabel:stageLabel}:{}),
    ...(showingRepairs?{repairingBranches:counts.running}:{})};
}
