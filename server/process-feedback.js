import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {evaluateStep} from './process-feedback-rules/state-controller.mjs';
import {publicNextObligation} from './process-feedback-rules/evidence-planner.mjs';

export const PROCESS_FEEDBACK_VERSION='ide-process-feedback/v1';
const exec=promisify(execFile);
// Git names the actual source scope. Hash tracked and untracked business bytes;
// logs, provider state and caches never become proof of a code revision.
export async function workspaceState(cwd){
  try{
    const [{stdout},{stdout:index}]=await Promise.all([
      exec('git',['ls-files','-mdo','--exclude-standard','-z'],{cwd,maxBuffer:16*1024*1024}),
      exec('git',['ls-files','-s','-z'],{cwd,maxBuffer:16*1024*1024})]);
    const files=[...new Set(stdout.split('\0').filter(Boolean))].filter(p=>!/(^|\/)(?:\.[^/]+|versions|node_modules|credentials?[^/]*|secrets?[^/]*|auth[^/]*|tokens?[^/]*|api-connections[^/]*)(\/|$)/i.test(p)&&/\.(?:[cm]?[jt]sx?|py|rs|go|json|toml|yaml|yml)$/.test(p)&&!/(?:\.log$|package-lock\.json$)/.test(p)).sort();
    const hash=createHash('sha256').update(index);
    for(const file of files){hash.update(file);try{hash.update(await readFile(path.join(cwd,file)));}catch(error){if(error.code!=='ENOENT')throw error;hash.update('deleted');}}
    return hash.digest('hex');
  }catch{return null;}
}
function actionFor(name,args,result,sessions,requiredTests){
  if(['command_session','write_stdin'].includes(name))return sessions.get(args.sessionId??args.session_id)?.action??{tool:'search',query:name};
  if(name==='exec_command'){
    const command=args.command??'';
    // Exact commands are verification scopes, not an inferred test-suite name.
    const tool=requiredTests.includes(command)||/(?:\bnode\s+--test\b|\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|\bpytest\b|\bpython(?:\d+(?:\.\d+)*)?\s+-m\s+unittest\b|\bcargo\s+test\b|\bgo\s+test\b)/.test(command)?'test':'search';
    const action=tool==='test'?{tool,path:command}:{tool,query:command};
    return action;
  }
  if(['read_file','read_document'].includes(name))return {tool:'read',...args};
  if(name==='apply_patch')return {tool:'patch',path:'workspace',oldText:'observed-before',newText:'observed-after'};
  if(name==='finish')return {tool:'finish'};
  return {tool:'search',query:name};
}
export function createProcessFeedback({goal='',currentState='',endState='',requiredTests=[],guidance=false,cwd}={}){
  const records=[],sessions=new Map(),pending=new Set();let blockedUnknown=false,requiresVerification=false;
  // Commands, rather than filenames guessed from prose, are scope identities.
  const proofGoal='';
  function view(){
    const state=records.at(-1)?.stateAfter??null,latest=new Map();
    for(const e of records)if(e.action.tool==='test')latest.set(e.action.path,e);
    const tests=[...latest.values()].map(e=>({path:e.action.path,step:e.index,state:e.stateAfter,current:state!=null&&e.stateBefore===state&&e.stateAfter===state,status:!e.complete||e.infrastructureUnknown?'unknown':e.ok&&e.result.code===0?'passed':e.result.code>0?'failed':'unknown'}));
    // These identities are shell commands, not filesystem paths. In particular
    // an absolute executable must not disappear through a relative-path filter.
    const missing=[...new Set([...tests.map(t=>t.path),...requiredTests])].filter(p=>!tests.some(t=>t.path===p&&t.current&&t.status==='passed'));
    const next=publicNextObligation({goal:proofGoal,records});
    if(pending.size)Object.assign(next,{phase:'observe',reason:'running-command-needs-final-receipt',action:{tool:'command_session',sessionId:[...pending][0],action:'wait',untilExit:true}});
    if(missing.length&&next.phase==='finish')Object.assign(next,{phase:'verify',reason:'public-verification-outstanding',action:{tool:'test',path:missing[0]}});
    return {schema:PROCESS_FEEDBACK_VERSION,goal,currentState,endState,guidance,
      verificationState:{currentState:state,tests,currentPassedTests:tests.filter(t=>t.current&&t.status==='passed').map(t=>t.path),stalePassedTests:tests.filter(t=>!t.current&&t.status==='passed').map(t=>t.path),requiredTests,missingTests:missing,verified:tests.length>0&&!blockedUnknown&&missing.length===0,scope:'public observed commands only; no private acceptance'},
      observations:records.slice(-12),nextObligation:next,actionSource:guidance?'model-with-explicit-evidence-guidance':'model-with-free-posthoc-feedback'};
  }
  async function recordOne({name,args={},result={},stateBefore,stateAfter,invoked=true,rawFeedback=null,callId}){
    if(!invoked)return view();
    const action=actionFor(name,args,result,sessions,requiredTests);
    if(action.tool==='read'&&cwd&&path.isAbsolute(action.path))action.path=path.relative(cwd,action.path);
    if(name==='exec_command'&&result.sessionId)sessions.set(result.sessionId,{action,stateBefore});
    if(['command_session','write_stdin'].includes(name))stateBefore=sessions.get(args.sessionId??args.session_id)?.stateBefore??stateBefore;
    const sessionId=result.sessionId??args.sessionId??args.session_id;
    if(sessionId&&result.running===true)pending.add(sessionId);
    else if(sessionId&&result.running===false)pending.delete(sessionId);
    const changed=stateBefore!=null&&stateAfter!=null&&stateBefore!==stateAfter;
    const unknown=stateBefore==null||stateAfter==null||result.running===true||result.timedOut===true;
    const partial=result.complete===false||result.truncated===true||result.omitted===true;
    if(changed||action.tool==='test'||name==='apply_patch')requiresVerification=true;
    const ok=result.ok!==false&&!result.error&&!result.isError&&!result.hookBlocked&&!(Number.isInteger(result.exitCode)&&result.exitCode!==0
      &&!(result.exitCode===1&&result.ok===true&&result.outcome==='no-matches'&&['exec_command','command_session','write_stdin'].includes(name)));
    const event={index:records.length,callId,action,originalAction:{name,args},stateBefore,stateAfter,ok,
      complete:!unknown&&!partial,truncated:partial,infrastructureUnknown:unknown,
      changes:changed?[{path:'workspace'}]:[],result:{code:result.exitCode??result.processExitCode??null,timedOut:result.timedOut??false,signal:result.signal??null,
        ...(result.stdout?{stdout:result.stdout.slice(-4000)}:{}),...(result.stderr?{stderr:result.stderr.slice(-4000)}:{}),...(result.error?{error:result.error}:{}),
        ...(action.tool==='read'?{text:result.content??'',totalLines:result.totalLines,offset:result.offset??1}:{} )},
      visible:true,rawFeedback,actionSource:'model'};
    const ruleFeedback=await evaluateStep({goal:proofGoal,prefix:records,candidate:action,observation:event});
    const feedback=(unknown||partial)&&action.tool==='test'?{...ruleFeedback,label:'unknown',confidence:null,
      scores:{correctness:null,progress:null,promise:null},evidence:[...ruleFeedback.evidence,'running-or-incomplete-test-is-not-confirmed']}:ruleFeedback;
    event.ruleFeedback=ruleFeedback;event.feedback=feedback;event.validatedFeedback=feedback;event.evidence=feedback.evidence;
    records.push(event);
    // New incomplete/failed verification supersedes earlier proof, even if a
    // later unrelated read is successful. Changed workspace expires all passes.
    if(changed||action.tool==='test'||name==='exec_command'&&unknown)blockedUnknown=changed||unknown||partial||!ok||event.result.code!==0;
    return view();
  }
  // Research feedback is optional advice, never the production delivery gate.
  // Project only current evidence for this request; raw research observations
  // remain available to the host and must not be copied into durable history.
  function message(){
    if(!guidance)return null;
    const {verificationState:state}=view();
    const tests=state.tests.slice(-6).map(({path:command,step,current,status})=>({
      command:command.length>256?command.slice(0,256)+'…':command,
      ...(command.length>256?{commandSha256:createHash('sha256').update(command).digest('hex')}:{}),step,current,status
    }));
    return {role:'system',content:'【当前过程证据】'+JSON.stringify({mode:'advisory',tests,
      omittedTests:Math.max(0,state.tests.length-tests.length),pendingCommands:pending.size,
      evidenceComplete:completion().evidenceComplete})+
      '\n仅描述已观察公开命令及其运行时的工作区状态，不代表用户目标或独立验收通过。根据实际任务决定下一步；本建议不要求额外模型确认，也不阻止提交交付检查。'};
  }
  function completion(){const state=view();return {allowed:true,enforcement:'advisory',
    evidenceComplete:pending.size===0&&(state.verificationState.verified||!requiredTests.length&&!requiresVerification),state};}
  function diagnostics(){const {evidenceComplete,state}=completion();return {enforcement:'advisory',guidance,
    evidenceComplete,pendingCommands:pending.size,observations:records.length,
    publicTests:state.verificationState.tests.length,currentPassedTests:state.verificationState.currentPassedTests.length,
    missingTests:state.verificationState.missingTests.length};}
  let recording=Promise.resolve();
  function record(input){const next=recording.then(()=>recordOne(input));recording=next.catch(()=>{});return next;}
  return {record,view,message,completion,diagnostics};
}
