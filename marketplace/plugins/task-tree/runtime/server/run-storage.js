// The live progress channel owns token deltas and tool payloads. Recovery needs
// state transitions and timings, not another copy of every model notification.
const fields=(value,keys)=>Object.fromEntries(keys.filter(key=>['string','number','boolean'].includes(typeof value?.[key])).map(key=>[key,value[key]]));
const projectedEvents=new WeakSet();
const liveWorkerEvents=new Set(['model/stream-progress','hook/started','hook/completed','hook/failed']);
const numbers=value=>Object.fromEntries(Object.entries(value&&typeof value==='object'?value:{}).filter(([,v])=>typeof v==='number'));
const roundFields=['round','startedAt','totalMs','requestMs','firstDeltaMs','streamMs','streamTimeoutMs','rateLimitWaitMs','finishReason',
  'requestBytes','toolCalls','toolArgumentChars','outputChars','reasoningChars','model','reasoningEffort','failedStage','errorCode',
  'inputTokens','beforeTokens','afterTokens','promptTokens','completionTokens'];
const attemptFields=['requestId','attempt','model','startedAt','durationMs','status','statusCode','outcome','errorCode','headersTimeoutMs',
  'headersMs','requestMs','backoffMs','reasoningEffort'];
function compactRound(round){
  if(!round||typeof round!=='object')return {};
  const value=fields(round,roundFields);
  if(round.error)value.error=true;
  if(round.tokenUsage)value.tokenUsage=numbers(round.tokenUsage);
  if(round.contextInput)value.contextInput=numbers(round.contextInput);
  if(round.components)value.components=numbers(round.components);
  if(Array.isArray(round.attempts))value.attempts=round.attempts.map(sample=>fields(sample,attemptFields));
  return value;
}
function compactTiming(timing){
  if(!timing||typeof timing!=='object')return timing;
  if(!Array.isArray(timing.rounds))return compactRound(timing);
  const value=fields(timing,['totalMs','startedAt','endedAt','model','status','reasoningEffort','toolCount','toolMs','readWaveCount','hookCount']);
  value.rounds=timing.rounds.map(compactRound);
  if(Array.isArray(timing.tools)){
    value.toolCount=timing.tools.length;
    value.toolMs=timing.tools.reduce((total,item)=>total+(Number(item.durationMs)||0),0);
  }
  if(Array.isArray(timing.readWaves))value.readWaveCount=timing.readWaves.length;
  if(Array.isArray(timing.hooks))value.hookCount=timing.hooks.length;
  return value;
}
export function storedRunEvent(event) {
  if(projectedEvents.has(event))return event;
  const value=projectRunEvent(event);
  if(value)projectedEvents.add(value);
  return value;
}
function projectRunEvent(event) {
  // workerNotification flattens these events. The job already holds their
  // latest state, and detailed timings live in the per-turn diagnostics.
  if(event.type==='worker_execution'&&liveWorkerEvents.has(event.method))return null;
  const {notification,output,...rest}=event;
  if(event.type==='git_command_timing'&&Array.isArray(rest.args)){
    rest.argumentCount=rest.args.length;
    delete rest.args;
  }
  if(event.type==='worker_turn_timing'||event.type==='worker_integration_timing'&&Array.isArray(rest.timing?.rounds))
    rest.timing=compactTiming(rest.timing);
  if(!notification)return rest;
  const method=notification.method||'';
  if(!/^(?:execution\/(?:finished|completion-failed|capacity-waiting|capacity-acquired)|model\/(?:round-completed|request-sent|request-finished)|context\/summary-completed|review\/(?:stage|submitted))$/.test(method))return null;
  const params=notification.params||{};
  return {...rest,notification:{method,params:fields(params,['status','stage','role','phase','requestId','purpose','round',
    'durationMs','requestMs','totalMs','inputBytes','previousBytes','outputBytes','beforeTokens','afterTokens','errorCode','waitMs','limit','active','waiting'])}};
}

export function runStorageSnapshot(run) {
  const result=run.result&&{...run.result};
  if(result&&run.status==='accepted'){
    delete result.patchPreview;delete result.patch;
  }
  return {...run,...(result?{result}:{}),events:(run.events||[]).map(storedRunEvent).filter(Boolean)};
}
