import {randomUUID,createHash} from 'node:crypto';
import {mkdir,appendFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createCompletionReviewReadonly} from './completion-review-readonly.js';
import {createCommandSessions} from './command-sessions.js';
import {runReadWaves} from './read-wave.js';

export const VERIFICATION_COMMANDS_SCHEMA={type:'array',minItems:1,description:'可选的本分支已知独立验证命令。完成前由宿主并发实际执行，失败留在当前执行者修复，成功不另开模型。只填本地可复现、无付费或外部副作用的测试/复算入口，不重复刚已执行且证据有效的验证。默认在当前执行者工作区运行，允许正常构建和测试输出，依赖步骤放同一命令；确需隔离副本时显式设testWorkspace=true，能力不足会记录未执行。不是全部目标已通过的声明。',items:{type:'object',additionalProperties:false,required:['id','command'],properties:{id:{type:'string',minLength:1,pattern:'^[a-zA-Z0-9_-]+$'},command:{type:'string',minLength:1,pattern:'\\S'},testWorkspace:{type:'boolean'}}}};
export function normalizeVerificationCommands(commands){
 if(commands===undefined)return;
 if(!Array.isArray(commands)||!commands.length)throw new TypeError('verificationCommands须为非空命令数组');
 const ids=new Set();
 return commands.map(item=>{
  if(!item||typeof item.id!=='string'||!/^[a-zA-Z0-9_-]+$/.test(item.id)||ids.has(item.id)||typeof item.command!=='string'||!item.command.trim()||item.testWorkspace!==undefined&&typeof item.testWorkspace!=='boolean')throw new TypeError('verificationCommands需要唯一字母数字id、非空command和可选布尔testWorkspace');
  ids.add(item.id);return {id:item.id,command:item.command,...(item.testWorkspace===undefined?{}:{testWorkspace:item.testWorkspace})};
 });
}

// Runs only checks explicitly submitted by the executing Agent. Completion
// does not snapshot input/output directories before or after these commands.
export async function verifyWorkerBeforeDelivery(job,{projectRoot,signal,onInspection=()=>{}}={}){
 const commands=normalizeVerificationCommands(job.verificationCommands);
 if(!commands)return;
 signal?.throwIfAborted();
 const cwd=job.workerPath||job.workspacePath;
 // These are execution-owned commands with ordinary worker permissions, not
 // independent review commands. Linux must run them rather than record a
 // sandbox-unavailable receipt and send the same task back to another worker.
 const started=performance.now(),execution=createCommandSessions({cwd,signal,
  env:{...process.env,PATH:[path.dirname(process.execPath),process.env.PATH].filter(Boolean).join(path.delimiter)}});
 const verifier=commands.some(item=>item.testWorkspace===true)?await createCompletionReviewReadonly({cwd,signal}):null;
 const directory=path.join('.task-tree-runs','verification',randomUUID());
 const absolute=path.join(projectRoot||cwd,directory);await mkdir(absolute,{recursive:true});
 try{
  job.verificationReceipt=await runReadWaves(commands,async item=>{
   signal?.throwIfAborted();const startedAt=new Date().toISOString();
   const stdoutPath=path.join(absolute,`${item.id}.stdout.txt`),stderrPath=path.join(absolute,`${item.id}.stderr.txt`);
   let tail='',receipt;
   const collect=async value=>{for(const [field,file] of [['stdout',stdoutPath],['stderr',stderrPath]])if(value[field]){await appendFile(file,value[field]);tail=(tail+value[field]).slice(-3000);}};
   try{
    receipt=item.testWorkspace===true?await verifier.call('completion_review_verify',{command:item.command,testWorkspace:true})
      :await execution.start(item.command);await collect(receipt);
    while(receipt.running){signal?.throwIfAborted();receipt=item.testWorkspace===true
      ?await verifier.call('completion_review_session',{sessionId:receipt.sessionId,action:'wait'})
      :await execution.control({sessionId:receipt.sessionId,action:'wait'});await collect(receipt);}
    signal?.throwIfAborted();
   }catch(error){signal?.throwIfAborted();receipt={ok:false,running:false,exitCode:null,errorCode:error.code||'VERIFICATION_ERROR',error:error.message};}
   return {id:item.id,command:item.command,cwd,workspaceKind:item.testWorkspace===true?'test-copy':'execution',startedAt,finishedAt:new Date().toISOString(),ok:receipt.ok===true&&receipt.exitCode===0&&!receipt.cancelled,
    running:false,exitCode:receipt.exitCode??null,...(receipt.error?{error:receipt.error,errorCode:receipt.errorCode}:{}),stdoutPath,stderrPath,outputTail:tail};
  },{initialWidth:6,maxWidth:6,signal,onWave:wave=>onInspection({operation:'verifyBeforeCompletionWave',...wave})});
  delete job.verificationBasis;
  await writeFile(path.join(absolute,'receipt.json'),JSON.stringify({schema:'worker-verification/v1',checks:job.verificationReceipt,verificationBasis:job.verificationBasis},null,2)+'\n');
  const failed=job.verificationReceipt.filter(item=>!item.ok);
  if(failed.length&&failed.every(item=>item.errorCode==='REVIEW_SANDBOX_UNAVAILABLE')){
   onInspection({operation:'verifyBeforeCompletionUnavailable',status:'unavailable',reason:'当前主机不支持隔离验证；没有执行命令，回执保留给独立验收，不据此认定产品缺陷。'});return;
  }
  if(!failed.length)return;
  const issues=failed.map(item=>({path:item.id,reason:`${item.error||`退出码 ${item.exitCode}`}；${item.outputTail}`,code:item.errorCode||'VERIFICATION_FAILED'}));
  return {status:'verification-failed',issues,signature:createHash('sha256').update(JSON.stringify(issues)).digest('hex'),
   message:`本分支完成前的实际验证未通过，保留当前会话和已有成果，不进入合并或另开最终返修：${JSON.stringify(issues)}。完整回执在${path.join(absolute,'receipt.json')}。先区分测试环境/依赖与实际行为缺陷，再修复对应原因；不要降低原要求或重复已完成工作。修复后再次提交完成，宿主将验证当前产物。`};
 }finally{execution.close();await verifier?.close();onInspection({operation:'verifyBeforeCompletion',durationMs:performance.now()-started});}
}
