import {appendFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';

// Host-only, append-only structural events. Never a model input or a transcript.
// Batching avoids a disk write per event; token deltas are never queued.
const pick=(value,keys)=>Object.fromEntries(keys.filter(k=>['string','number','boolean'].includes(typeof value?.[k]))
  .map(k=>[k,value[k]]));
const numeric=value=>Object.fromEntries(Object.entries(value||{}).filter(([,v])=>typeof v==='number'&&Number.isFinite(v)));
const array=value=>Array.isArray(value)?value:[];
const sha256=value=>createHash('sha256').update(value).digest('hex');
const diagnosticCode=value=>typeof value==='string'&&/^[A-Z][A-Z0-9_]*$/.test(value)?value:undefined;
const structuralFailure=(value,depth=0)=>({
 ...(diagnosticCode(value?.code)?{code:value.code}:{}),
 ...pick(value,['exitCode','timedOut']),
 ...(depth<3&&value?.cause&&typeof value.cause==='object'?{cause:structuralFailure(value.cause,depth+1)}:{})
});
const hookFailure=value=>({
 ...pick(value,['hookSource','hookEvent','exitCode','timedOut']),
 ...(diagnosticCode(value?.code)?{errorCode:value.code}:{}),
 ...(diagnosticCode(value?.causeCode)?{causeCode:value.causeCode}:{}),
 ...(['hook','postflight'].includes(value?.stage)?{stage:value.stage}:{}),
 ...(value?.cause?{cause:structuralFailure(value.cause)}:{})
});
const completionReason=value=>['stop','length','tool_calls','content_filter','function_call'].includes(value)?{finishReason:value}:{};
const evidenceReads=new Set(['read_file','read_document','skills_read']);
const canonical=value=>JSON.stringify(value,(_,item)=>item&&typeof item==='object'&&!Array.isArray(item)
  ?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
const identity=value=>createHash('sha256').update(canonical(value)).digest('hex');
const scalarKeys=['round','attempt','requestId','nextAttempt','maxAttempts','delayMs','stage','status','model','reason','purpose','event','toolName','toolCallId',
  'operation','phase','file','strategy','durationMs','runtimeMs','endedAt','requestMs','streamMs','firstDeltaMs','totalMs','requestBytes','toolCalls','outputChars','headersTimeoutMs','nextModel','maintenanceOnly',
  'outputBytes','outputBudgetBytes','inputBytes','previousBytes','reasoningChars','toolArgumentChars','reasoningEffort','startedAt',
  'chunks','resultCount','kind','beforeTokens','afterTokens','beforeEstimateTokens','afterEstimateTokens','savedBytes','duplicateReceipts','errorCode','candidateId','turnId','threadId'];
function project(event,p){
  if(event==='execution/process-feedback')return {
    enforcement:'advisory',...pick(p,['guidance','evidenceComplete']),
    ...numeric(Object.fromEntries(['pendingCommands','observations','publicTests','currentPassedTests','missingTests'].map(key=>[key,p[key]])))
  };
  if(event==='review/verification-preparation')return pick(p,['toolCallId','status','workspaceKind','startedAt','endedAt','durationMs']);
  if(event.startsWith('resources/search-'))return pick(p,['round','querySha256','queryChars','durationMs','status','resultCount','errorCode','purpose']);
  if(event==='execution/repeated-observation')return pick(p,['round','previousRound','toolName','toolCallId','previousToolCallId','argumentSha256','observationSha256','feedbackQueued','supervisionCandidate']);
  if(['execution/capacity-waiting','execution/capacity-acquired'].includes(event))
    return numeric(Object.fromEntries(['limit','active','waiting','waitMs'].map(key=>[key,p[key]])));
  if(event==='model/stream-progress')return numeric(Object.fromEntries(['textChars','reasoningChars','toolArgumentChars','toolCalls'].map(key=>[key,p[key]])));
  if(event==='tool/output-archived')return {...pick(p,['toolCallId','durationMs']),
    archive:pick(p.archive,['receiptPath','textPath','linksPath','stdoutPath','stderrPath','bytes','complete','sha256','linkCount'])};
  if(event==='execution/strategy')return {mode:['discovery','single'].includes(p.mode)?p.mode:'unknown',
    ...(['tiny_mechanical','confirmed_dependency'].includes(p.category)?{category:p.category}:{})};
  if(event==='execution/delegation-failed')return {
    ...(diagnosticCode(p.code)?{errorCode:p.code}:{}),...(diagnosticCode(p.causeCode)?{causeCode:p.causeCode}:{}),
    ...(['delegation-checkpoint','delegation-start'].includes(p.stage)?{stage:p.stage}:{})};
  if(event==='tools/read-wave-completed')return {
    ...pick(p,['round','kind','mode','width','concurrency','itemCount','failed','durationMs','startedAt','endedAt']),
    executions:array(p.executions).map(item=>pick(item,['index','status','failed','durationMs','startedAt','endedAt']))
  };
  if(!/^(?:runtime\/(?:loading|ready)|model\/(?:request-started|request-sent|request-accepted|request-finished|request-retrying|round-completed|continuing)|tool\/(?:started|completed)|hook\/(?:started|completed|failed)|context\/(?:input-prepared|summary-started|summary-completed|duplicates-projected|compaction-[\w-]+)|review\/(?:stage|dependency-clarification|submitted)|execution\/(?:started|finished|continuing|completion-failed|finalizing|saving|delivery|function-completed))$/.test(event))return;
  const result=pick(p,scalarKeys);
  Object.assign(result,completionReason(p.finishReason));
  if(event==='model/request-started')result.availableTools=array(p.availableTools)
    .filter(name=>typeof name==='string'&&/^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  for(const [key,out]of [['endpoint','host'],['nextEndpoint','nextHost']]){
    try{result[out]=new URL(p[key]).host;}catch{}
  }
  if(event.startsWith('hook/'))result.hookEvent=p.event;
  if(event==='hook/failed')Object.assign(result,hookFailure(p));
  if(p.issueCodes)result.issueCodes=array(p.issueCodes).filter(code=>typeof code==='string'&&/^[A-Z][A-Z0-9_]*$/.test(code));
  if(p.timing)result.timing={...pick(p.timing,event==='review/stage'&&p.role==='review-model-round'
    ?['round','startedAt','endedAt','requestMs','streamMs','totalMs','toolCalls','errorCode']
    :['round','startedAt','endedAt','preHookMs','executeMs','postHookMs','durationMs']),...completionReason(p.timing.finishReason)};
  if(p.contextInput)result.contextInput={...numeric(p.contextInput),...pick(p.contextInput,['basis'])};
  if(p.components)result.components=numeric(p.components);
  if(p.tokenUsage)result.tokenUsage=numeric(p.tokenUsage);
  if(p.attempts)result.attempts=array(p.attempts).map(a=>{
    let host;try{host=new URL(a.endpoint).host;}catch{}
    return {...pick(a,['attempt','status','model','startedAt','requestMs','totalMs','headersTimeoutMs','errorCode']),...(host?{host}:{})};
  });
  if(p.reports)result.reports=array(p.reports).map(r=>({...pick(r,['source','event','ok','blocked','startedAt','endedAt','durationMs','queueMs','resolveMs','commandMs','exitCode','timedOut']),
    ...(diagnosticCode(r.errorCode)?{errorCode:r.errorCode}:{})}));
  if(p.changedFiles)result.changedFiles=array(p.changedFiles).filter(f=>typeof f==='string');
  if(event==='review/stage'&&p.role)result.stageRole=p.role;
  if(event==='tool/started'){
    if(evidenceReads.has(p.toolName))result.argumentSha256=identity(p.arguments||{});
    Object.assign(result,pick(p.arguments,['path','cwd','offset','limit','column']));
    result.argumentKeys=Object.keys(p.arguments||{}).filter(key=>['path','cwd','offset','limit','column','action','files','commands','command','cmd','nodeId','treeId','fields','scopeId','runtimeKind','temporary','sessionId'].includes(key));
    const command=p.arguments?.command??p.arguments?.cmd;
    if(typeof command==='string')result.commandSha256=sha256(command);
    if(['task_tree_split_work','task_tree_plan_execute','task_tree_delegate_work'].includes(p.toolName))result.plan={jobs:array(p.arguments?.jobs).map(job=>({
      ...pick(job,['taskId','parentTaskId']),
      inputPaths:array(job.inputPaths).filter(path=>typeof path==='string'),
      deliverables:array(job.deliverables).map(item=>pick(item,['path','mode'])),
      dependsOn:array(job.dependsOn).filter(id=>typeof id==='string')
    }))};
    if(p.toolName==='command_session'){
      if(typeof p.arguments?.sessionId==='string')result.sessionSha256=sha256(p.arguments.sessionId);
      Object.assign(result,numeric(pick(p.arguments,['waitMs'])));
    }
    if(p.toolName?.startsWith('merge_conflict_')){
      if(Number.isSafeInteger(p.arguments?.hunk)&&p.arguments.hunk>=0)result.hunk=p.arguments.hunk;
      if(['current','incoming'].includes(p.arguments?.take))result.take=p.arguments.take;
    }
    if(p.toolName==='task_tree_coordinate')result.coordination={
      messages:array(p.arguments?.messages).length,jobs:array(p.arguments?.jobs).length,
      dependencyUpdates:array(p.arguments?.dependencyUpdates).length};
    // Keep operation identity/ranges, never command bodies, prompts or arbitrary
    // enum-looking arguments. This distinguishes repeated reads from new work.
    if(['task_tree_registry','task_tree_session','command_session','completion_review_session'].includes(p.toolName)
      &&['list','create','register','poll','wait','stop','write','eof'].includes(p.arguments?.action))result.action=p.arguments.action;
  }
  if(event==='tool/completed'){
    // Record preparation only when starting a command. A later wait repeats
    // the same receipt, so counting it again would overstate workspace cost.
    if(p.toolName==='completion_review_verify'&&['readonly-copy','test-copy'].includes(p.result?.workspaceKind)
      &&Number.isFinite(p.result.verificationPreparationMs)&&p.result.verificationPreparationMs>=0){
      result.workspaceKind=p.result.workspaceKind;
      result.verificationPreparationMs=p.result.verificationPreparationMs;
    }
    if(['exec_command','command_session','completion_review_verify','completion_review_session'].includes(p.toolName)){
      Object.assign(result,pick(p.result,['running','elapsedMs','silenceMs','processExited','processExitCode','processExitSignal']));
      if(typeof p.result?.sessionId==='string')result.sessionSha256=sha256(p.result.sessionId);
      if(['exit','output','guidance','diagnostic','cancelled'].includes(p.result?.wakeReason))result.wakeReason=p.result.wakeReason;
      for(const key of ['stdout','stderr'])if(typeof p.result?.[key]==='string'){
        result[key+'Bytes']=Buffer.byteLength(p.result[key]);
        result[key+'Sha256']=sha256(p.result[key]);
      }
    }
    if(p.toolName?.startsWith('merge_conflict_'))result.merge={
      ...pick(p.result,['staged','hunksRemaining']),
      ...(Array.isArray(p.result?.remaining)?{remainingFiles:p.result.remaining.length}:{}),
      ...(p.result?.hunk?{hunkIndex:p.result.hunk.index,hunkCount:p.result.hunk.count}: {}),
      ...(p.result?.observation?pick(p.result.observation,['repeated','newInformation']):{}),
      ...(Array.isArray(p.result?.hunks)?{readHunks:p.result.hunks.length}:{}),
      ...pick(p.result,['nextHunk','totalHunks'])
    };
    if(p.toolName==='skills_read'&&p.result?.source==='global-resource'&&p.result?.kind==='expert'&&/^expert:[^\s:]+:[a-zA-Z0-9_-]+$/.test(p.result?.id||'')&&typeof p.result?.content==='string'&&p.result.content.trim())result.resource={id:p.result.id,kind:'expert',stage:'entry-read'};
    Object.assign(result,pick(p.result,['ok','exitCode','timedOut','hookBlocked','isError','changed']));
    const code=diagnosticCode(p.result?.code)||diagnosticCode(p.result?.error?.code)||String(p.result?.error||'').match(/\b(?:EISDIR|ENOENT|ENOTDIR|EACCES|EPERM|ETIMEDOUT|ECONNRESET)\b/)?.[0];
    if(code)result.errorCode=code;
    if(diagnosticCode(p.result?.causeCode))result.causeCode=p.result.causeCode;
    if(p.result?.code==='HOOK_EXECUTION_FAILED')Object.assign(result,hookFailure(p.result));
    if(['delegation-checkpoint','delegation-start'].includes(p.result?.stage))result.stage=p.result.stage;
    result.failed=p.result?.ok===false||Boolean(p.result?.error||p.result?.isError||p.result?.hookBlocked||p.result?.timedOut)
      ||(Number.isInteger(p.result?.exitCode)&&p.result.exitCode!==0);
    // Operation counts cannot establish that an observation supplied new data.
    // Retain only its identity, never source text. Hook prose is not source
    // evidence; directory entries and window metadata must still participate.
    // Shell output is deliberately excluded: identical output does not imply
    // that a command has no side effects or made no progress.
    if(evidenceReads.has(p.toolName)&&!result.failed&&typeof p.result?.content==='string'){
      const {hookContext,hookBlocked,attemptReceiptId,...observation}=p.result;
      result.observationSha256=identity(observation);
    }
  }
  return result;
}

export function createExecutionDiagnostics({projectRoot,id,role='worker',nodeId='',threadId='',runId,taskId,enabled=true,onError=()=>{}}){
  if(!/^[A-Za-z0-9_-]+$/.test(id))throw new Error('诊断记录ID必须是普通任务ID');
  const directory=path.join(projectRoot,'.task-tree-diagnostics'),file=path.join(directory,id+'.jsonl');
  const owner=Object.fromEntries(Object.entries({runId,taskId}).filter(([,value])=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,256}$/.test(value)));
  let pending=[],timer,queue=Promise.resolve(),disabled=!enabled;
  const flush=()=>{
    clearTimeout(timer);timer=undefined;
    if(!pending.length)return queue;
    const batch=pending.join('');pending=[];
    queue=queue.then(async()=>{
      if(disabled)return;
      await mkdir(directory,{recursive:true,mode:0o700});
      await appendFile(file,batch,{mode:0o600});
    }).catch(error=>{disabled=true;pending=[];try{onError(error);}catch{}});
    return queue;
  };
  return {file,flush,record(event,params={}){
    if(disabled)return;
    const data=project(event,params);if(!data)return;
    pending.push(JSON.stringify({at:new Date().toISOString(),id,role,nodeId,threadId,...data,...owner,event})+'\n');
    if(!timer){timer=setTimeout(()=>void flush(),25);timer.unref();}
  }};
}
