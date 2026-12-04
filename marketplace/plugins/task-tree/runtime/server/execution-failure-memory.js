import {createHash} from 'node:crypto';
import {redactResourceSecrets} from './problem-resource-discovery.js';
const digest=value=>createHash('sha256').update(JSON.stringify(value,(_,item)=>item&&typeof item==='object'&&!Array.isArray(item)
 ?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item)).digest('hex');
const commandTools=new Set(['exec_command','command_session','exec_commands','write_stdin']);
export const executionOperationIdentity=(name,args)=>({actionKey:digest([name,args]),scopeKey:digest(args?.cwd||'')});
export const executionToolFailed=result=>Boolean(result&&(result.ok===false||result.error||result.isError||result.timedOut||result.hookBlocked
 ||Number.isInteger(result.exitCode)&&result.exitCode!==0));

// Compare actual error evidence, never normalize shell code: trailing spaces
// can be meaningful inside quotes/heredocs. Equal symptoms invite diagnosis;
// they do not prove equal causes or authorize stopping/restricting the worker.
function failureIdentity(name,result,scopeKey){
 const error=typeof result.error==='string'?result.error:result.error?.message;
 const diagnostics=[error,result.stderr].filter(value=>typeof value==='string'&&value.trim());
 const text=(diagnostics.length?diagnostics:[result.stdout]).filter(value=>typeof value==='string'&&value.trim()).map(value=>value.trim());
 if(!text.length)return null; // exit 1 alone cannot equate unrelated failures.
 return digest([commandTools.has(name)?'command':name,scopeKey,result.code||result.error?.code||'',result.exitCode??null,text]);
}
export function consumeExecutionFailures(state){
 for(const failure of Object.values(state.localToolFailures||{}))failure.consumed=true;
}
function refresh(state){
 if(state.localToolFailures&&!Object.keys(state.localToolFailures).length)delete state.localToolFailures;
 const messages=Object.values(state.supervisionToolFailures||{});
 if(messages.length)state.supervisionToolFailure=messages.join('\n');
 else {delete state.supervisionToolFailures;delete state.supervisionToolFailure;}
}
export function recordExecutionFailure(state,{name,args,actionKey,scopeKey,callId,result}){
 if(!result)return;
 // These wrappers execute each child through the same event/recording path.
 // Counting their envelope again duplicates failures and hides child identity.
 if(['exec_commands','read_files'].includes(name)&&Array.isArray(result.results))return;
 const identity=executionOperationIdentity(name,args);
 actionKey ||= identity.actionKey;scopeKey ||= identity.scopeKey;
 if(!executionToolFailed(result)){
  if(result.running||['queued','pending','running'].includes(result.status))return;
  for(const [key,failure]of Object.entries(state.localToolFailures||{})){
   if(!failure.actionKeys.includes(actionKey))continue;
   failure.actionKeys=failure.actionKeys.filter(key=>key!==actionKey);
   if(!failure.actionKeys.length){delete state.localToolFailures[key];if(state.supervisionToolFailures)delete state.supervisionToolFailures[key];}
  }
  refresh(state);return;
 }
 const evidence=failureIdentity(name,result,scopeKey),key=evidence||actionKey;
 const previous=state.localToolFailures?.[key];
 if(previous?.callId===callId)return; // transport replay is not another attempt.
 const repeated=previous?.consumed===true;
 const code=result.code||result.error?.code||'';
 // Preserve the mechanism needed for diagnosis, with bounded redaction at
 // this persisted-message boundary; raw tool arguments/results stay outside.
 const error=typeof result.error==='string'?result.error:result.error?.message;
 const detail=redactResourceSecrets(typeof error==='string'?error:typeof result.stderr==='string'?result.stderr:'',300);
 const mechanism=[redactResourceSecrets(code,80),result.timedOut?'工具执行超时':'',result.hookBlocked?'Hook 阻止执行':'',
  Number.isInteger(result.exitCode)?`exit ${result.exitCode}`:'',detail].filter(Boolean).join('；')||'工具执行失败';
 const message=`${name}：${mechanism}；回执 ${callId}${previous?`，前次 ${previous.callId}`:''}`;
 const failure={callId,toolName:name,actionKeys:[...new Set([...(previous?.actionKeys||[]),actionKey])],consumed:false};
 (state.localToolFailures||={})[key]=failure;
 if(repeated)(state.supervisionToolFailures||={})[key]=message;
 refresh(state);
 return {toolCallId:callId,toolName:name,...(previous?{previousToolCallId:previous.callId}:{}),
  ...(repeated?{repeatReason:evidence?'same-failure-evidence':'same-failed-action'}:{})};
}
