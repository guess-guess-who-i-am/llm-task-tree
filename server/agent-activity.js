import {isBusinessTool} from './agent-evidence.js';
const pendingEvidence=new WeakMap();
const modelRequests=new WeakMap();
export const activeModelRequests=job=>modelRequests.get(job)?.size||0;
export function resetAgentExecutionActivity(job){
 pendingEvidence.delete(job);modelRequests.delete(job);
 job.activeTools={};
 for(const key of ['requestActivity','streamActivity','hookActivity','contextActivity','summaryActivity'])delete job[key];
 delete job.hasStreamedOutput;delete job.liveOutput;
}
// Store useful live progress without copying tool arguments/results or reasoning.
export function recordAgentActivity(job, notification) {
  const {method, params={}}=notification;
  const at=new Date().toISOString();
  const item=params.item;
  let label,trace;
  if(method==='model/request-finished'&&typeof params.requestId==='string'){
    modelRequests.get(job)?.delete(params.requestId);
    return {method,requestId:params.requestId,at,...(typeof params.stage==='string'?{stage:params.stage}:{})};
  }
  if(method==='model/request-sent'&&typeof params.requestId==='string'){
    if(!modelRequests.has(job))modelRequests.set(job,new Set());
    modelRequests.get(job).add(params.requestId);
  }
  if(['model/request-sent','model/usage'].includes(method)&&typeof params.requestId==='string'){
    const receipts=job.modelUsageReceipts||={};
    const prior=receipts[params.requestId]||={};
    const total=job.modelUsage||={requests:0,reportedRequests:0,inputTokens:0,outputTokens:0};
    if(method==='model/request-sent'&&!prior.sent){prior.sent=true;total.requests++;}
    if(method==='model/usage'&&!prior.reported&&Number.isFinite(params.usage?.inputTokens)&&Number.isFinite(params.usage?.outputTokens)){
      prior.reported=true;total.reportedRequests++;
      total.inputTokens+=Math.max(0,params.usage.inputTokens);total.outputTokens+=Math.max(0,params.usage.outputTokens);
      const usage=prior.usage={inputTokens:Math.max(0,params.usage.inputTokens),outputTokens:Math.max(0,params.usage.outputTokens)};
      // Unknown cache coverage is not zero cache. Keep the accounted subset
      // separate from total input; provider pricing is deliberately not guessed.
      const cached=params.usage.cachedInputTokens,write=params.usage.cacheWriteTokens;
      if(Number.isFinite(cached)&&cached>=0&&cached<=usage.inputTokens){
        usage.cachedInputTokens=cached;
        const cache=total.cache||={reportedRequests:0,inputTokensWithCacheDetails:0,cachedInputTokens:0,uncachedInputTokens:0,cacheWriteReportedRequests:0,cacheWriteTokens:0};
        cache.reportedRequests++;cache.inputTokensWithCacheDetails+=usage.inputTokens;
        cache.cachedInputTokens+=cached;cache.uncachedInputTokens+=usage.inputTokens-cached;
      }
      if(Number.isFinite(write)&&write>=0){
        usage.cacheWriteTokens=write;
        const cache=total.cache||={reportedRequests:0,inputTokensWithCacheDetails:0,cachedInputTokens:0,uncachedInputTokens:0,cacheWriteReportedRequests:0,cacheWriteTokens:0};
        cache.cacheWriteReportedRequests++;cache.cacheWriteTokens+=write;
      }
    }
  }
  if(method==='model/stream-progress'){
    job.streamActivity={at,...Object.fromEntries(['textChars','reasoningChars','toolArgumentChars','toolCalls'].filter(k=>Number.isFinite(params[k])).map(k=>[k,params[k]]))};
    job.requestActivity={...job.requestActivity,at,status:'generating'};
    label=params.toolArgumentChars?'模型正在生成工具参数':params.reasoningChars?'模型正在分析':'模型正在输出';
    trace={method,...job.streamActivity};
  } else if(method==='model/round-completed'){
    job.requestActivity={...job.requestActivity,at,status:'completed',
      ...(Number.isFinite(params.round)?{round:params.round}:{})};
    label='模型本次响应已结束，正在处理结果';
  } else if(['hook/started','hook/completed','hook/failed'].includes(method)){
    job.hookActivity={at,event:params.event||params.hookEvent,status:method==='hook/started'?'running':method==='hook/failed'?'failed':'completed'};
    const active=[...new Set(Object.values(job.activeTools||{}))];
    label=method==='hook/failed'?'规则与技能执行失败':active.length?`正在调用 ${active.join('、')}`:method==='hook/started'?'正在准备规则与技能':'规则与技能准备完成';
    trace={method,...job.hookActivity};
  } else if(method==='item/updated'&&item?.type==='agentMessage') {
    job.liveOutput=(job.liveOutput||'')+(item.delta||'');
    job.hasStreamedOutput=true;
    label='正在输出';
  } else if(method==='item/updated'&&item?.type==='reasoning') label='正在思考';
  else if(method==='item/completed'&&item?.type==='agentMessage') {
    if(!job.hasStreamedOutput&&item.text)job.liveOutput=(job.liveOutput||'')+item.text;
    label='模型本次回复完成';
  } else if(method==='tool/started') {
    if(!pendingEvidence.has(job))pendingEvidence.set(job,new Map());
    pendingEvidence.get(job).set(params.toolCallId||params.toolName,isBusinessTool(params.toolName,params.arguments));
    job.activeTools ||= {};
    job.activeTools[params.toolCallId||params.toolName]=params.toolName;
    label=`正在调用 ${params.toolName}`;
  } else if(method==='tool/completed') {
    const failed=params.result?.ok===false||Boolean(params.result?.error||params.result?.isError||params.result?.hookBlocked||params.result?.timedOut)
      ||(Number.isInteger(params.result?.exitCode)&&params.result.exitCode!==0);
    const key=params.toolCallId||params.toolName;
    const domainTool=pendingEvidence.get(job)?.get(key)??isBusinessTool(params.toolName);
    pendingEvidence.get(job)?.delete(key);
    delete job.activeTools?.[params.toolCallId||params.toolName];
    job.completedTools=(job.completedTools||0)+1;
    // Generated node reads, status messages and planning calls are not evidence
    // of business work. Successful scoped reads/research/commands are valid
    // investigation, including for read-only tasks which should not invent files.
    if(domainTool&&params.result?.observation?.newInformation!==false
      &&!failed&&!params.result?.running)job.substantiveToolCount=(job.substantiveToolCount||0)+1;
    label=params.result?.running===true ? `命令仍在运行（${Math.round((params.result.elapsedMs||0)/1000)} 秒），可查看输出或单独停止`
      : params.result?.cancelled ? '已停止此命令，Agent 可继续修复'
      : `${failed?'调用失败':'已完成'} ${params.toolName}`;
    if(params.result?.observation?.newInformation===false)label='重复读取：相同版本和窗口没有新信息，正在纠偏';
  } else if(method==='execution/strategy') {
    // Keep the decision, not tool arguments/reasoning. A later stream update
    // must not erase why this branch stayed single or where it will split.
    const strategy={at,mode:params.mode||'single',message:params.message||'',
      ...(typeof params.reason==='string'?{reason:params.reason}:{}),
      ...(typeof params.nextCheckpoint==='string'?{nextCheckpoint:params.nextCheckpoint}:{})};
    job.executionStrategy=strategy;
    (job.strategyHistory ||= []).push(strategy);
    label=params.message||params.reason||'已更新执行方式';
    trace={method,...strategy};
  } else if(['context/summary-started','context/summary-completed'].includes(method)) {
    const summary={at,status:method==='context/summary-started'?'running':params.status||'completed'};
    for(const key of ['purpose','startedAt','model','reasoningEffort','errorCode'])
      if(typeof params[key]==='string')summary[key]=params[key];
    for(const key of ['requestMs','streamMs','firstDeltaMs','totalMs','requestBytes','inputBytes','previousBytes','outputBytes','reasoningChars'])
      if(Number.isFinite(params[key]))summary[key]=params[key];
    if(method==='context/summary-completed'&&params.startedAt&&job.lastSummaryReceiptAt!==params.startedAt){
      const totals=job.summaryTotals||={requests:0,completed:0,failed:0,totalMs:0,requestMs:0,streamMs:0};
      totals.requests++;totals[summary.status==='completed'?'completed':'failed']++;
      for(const key of ['totalMs','requestMs','streamMs'])totals[key]+=Math.max(0,Number(summary[key])||0);
      job.lastSummaryReceiptAt=params.startedAt;
    }
    job.summaryActivity=summary;
    label=summary.status==='running'?'正在生成交接摘要':summary.status==='completed'?'本段交接摘要已生成':'本段交接摘要未完成';
    trace={method,...summary};
  } else if(method.startsWith('context/compaction-')) {
    // Count the actual completion event, including turns later stopped or
    // failed. One episode can make several summary model requests.
    if(method==='context/compaction-completed')job.contextCompactions=(Number(job.contextCompactions)||0)+1;
    const context={at,status:method.slice('context/compaction-'.length),message:params.message||'正在整理本分支上下文'};
    for(const key of ['inputTokens','beforeTokens','afterTokens','beforeEstimateTokens','afterEstimateTokens','inputChars','summaryChars','durationMs','attempt','maxAttempts','chunks','resultCount'])
      if(Number.isFinite(params[key]))context[key]=params[key];
    for(const key of ['kind','reason','errorCode'])if(typeof params[key]==='string')context[key]=params[key];
    if(params.components)context.components=Object.fromEntries(Object.entries(params.components).filter(([,v])=>Number.isFinite(v)));
    job.contextActivity=context;label=context.message;trace={method,...context};
  } else if(method==='execution/delivery') {
    job.deliveryActivity={at,status:params.status||'missing',message:params.message||'交付条件尚未满足',
      issues:(params.issues||[]).map(issue=>Object.fromEntries(['path','code','reason'].filter(key=>typeof issue[key]==='string').map(key=>[key,issue[key]])))};
    label=job.deliveryActivity.message;trace={method,...job.deliveryActivity};
  } else if(['model/request-retrying','model/request-started','model/request-sent','model/request-accepted'].includes(method)) {
    job.requestActivity={at,status:method==='model/request-started'?'waiting':'retrying',
      ...(['model/request-sent','model/request-accepted'].includes(method)?{status:method==='model/request-sent'?'waiting':'streaming',model:params.model,reasoningEffort:params.reasoningEffort}:{}),
      ...(Number.isFinite(params.round)?{round:params.round}:{}),
      ...(Number.isFinite(params.attempt)?{attempt:params.attempt}:{})};
    label=params.message||(method==='model/request-started'?'等待模型响应':'正在重试模型请求');
    if(method!=='model/request-started')trace={method,...job.requestActivity,message:label,
      ...(typeof params.stage==='string'?{stage:params.stage}:{}),
      ...(typeof params.requestId==='string'?{requestId:params.requestId}:{})};
  } else if(['execution/capacity-waiting','execution/capacity-acquired'].includes(method)) {
    job.capacityActivity={at,status:method==='execution/capacity-waiting'?'waiting':'acquired',
      ...Object.fromEntries(['limit','active','waiting','waitMs'].filter(k=>Number.isFinite(params[k])).map(k=>[k,params[k]]))};
    label=job.capacityActivity.status==='waiting'?`排队等待 Agent 额度（${params.active??'?'} 个执行中，${params.waiting??'?'} 个等待）`:'已取得执行额度，继续当前任务';
    trace={method,...job.capacityActivity};
  } else if(method.startsWith('execution/')) {
    label=params.message;
    if(label)trace={method,at,message:label};
  }
  if(label){
    job.activity={label,at};
  }
  return trace;
}
