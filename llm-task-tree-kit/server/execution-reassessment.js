import {ALLOCATION_GUIDANCE,COMPARE_EXECUTION_TOOL} from './execution-allocation.js';
import {isBusinessTool} from './agent-evidence.js';
import {recordExecutionGoalProgress} from './execution-goal-progress.js';
import {isDeepStrictEqual} from 'node:util';
export {BUSINESS_EVIDENCE_TOOLS} from './agent-evidence.js';
// Request IDs can change on retry, and task IDs can be reused for different
// work. Match the actual complete contract, excluding only its explanation.
function preparationOperation(call){
  let args=call?.function?.arguments;
  if(typeof args==='string'){try{args=JSON.parse(args);}catch{return null;}}
  if(!Array.isArray(args?.jobs)||!args.jobs.length||args.jobs.some(job=>typeof job?.taskId!=='string'||!job.taskId.trim()))return null;
  const {reason,...contract}=args;
  return {name:call.function.name,contract};
}
// Successful transport is not completed business evidence: a yielded command
// keeps the checkpoint open until an actual successful terminal poll arrives.
function completedBusinessReceipt(call,receipt){
  if(receipt.ok!==true||receipt.message?.tool_call_id!==call.id||receipt.message?.name!==call.function.name)return false;
  let args=call.function.arguments||{};
  if(typeof args==='string'){try{args=JSON.parse(args);}catch{return false;}}
  if(call.function.name==='command_session'&&!['poll','wait'].includes(args.action))return false;
  let result;
  try{result=JSON.parse(receipt.message.content);}catch{return true;}
  const finished=value=>value?.running!==true&&!['queued','pending','running'].includes(value?.status)
    &&value?.cancelled!==true&&value?.ok!==false&&!value?.error&&!value?.isError&&!value?.timedOut
    &&!(Number.isInteger(value?.exitCode)&&value.exitCode!==0)
    &&(!Array.isArray(value?.results)||value.results.some(child=>finished(child.result||child)));
  return finished(result);
}
// Generated host advice is one replaceable input, never a durable requirement.
// Loop cleanup and token accounting share this predicate so a new fault notice
// cannot accumulate or invalidate unchanged empirical context measurements.
export const isExecutionAdvice=message=>message?.role==='system'
  && /^【(?:首次执行方式选择|并行机会提示|分工准备故障|目标续进核对)/.test(String(message.content||''));
// Single-agent choices cover the current stage, not the entire task. Actual
// business progress reopens a non-blocking opportunity to delegate remaining work.
// Answering a question is a separate terminal outcome, not a single-worker
// implementation exception. It never grants permission to run more tools.
export const ANSWER_ONLY_TOOL = {
  type:'function',function:{name:'task_tree_answer_only_submit',
    description:'用户本轮仅要求解释、回顾已有方法或状态，或明确不要继续执行时，单独调用此工具提交最终答案并结束；不创建分支、不回写节点、不整合验收。必须依据最新用户请求，不能跳过已授权但尚未完成的修改或实现。补证据用read_file、history_read、工具清单中的inspect_command等系统只读能力；普通exec_command/exec_commands没有只读合同，调用后仍须工程收尾。证据不足就说明未知，不为回答制造执行任务。',
    parameters:{type:'object',additionalProperties:false,required:['reason','answer'],properties:{
      reason:{type:'string',minLength:1,description:'最新用户请求为何仅需回答、不授权剩余执行'},
      answer:{type:'string',minLength:1,description:'直接给用户的完整最终答案，不是执行计划或完成工程声明'}
    }}}
};

export const CONTINUE_SINGLE_TOOL = {
  type:'function', function:{name:'task_tree_continue_single',
    description:'按事实选择当前阶段单人执行：微小机械任务、真实串行依赖，或新增会话的上下文/交接/整合成本超过预期提速。可选记录当前阶段原因与nextCheckpoint；scope、evidence及依赖信息按需提供。此工具不授予权限，也不是调用业务工具前的必经步骤。不要为凑并发拆微任务；此调用不是完成报告。',
    parameters:{type:'object',additionalProperties:false,required:['reason','nextCheckpoint'],properties:{
      reason:{type:'string',minLength:1},nextCheckpoint:{type:'string',minLength:1},
      category:{type:'string',enum:['tiny_mechanical','confirmed_dependency','coordination_cost']},
      scope:{type:'string',minLength:1,description:'可选记录当前阶段的明确交付目标，不是权限许可'},
      evidence:{type:'array',minItems:1,items:{type:'string',minLength:1},description:'已有输入或实际回执所支持的事实；不得填写未来计划'},
      dependencyChain:{type:'array',minItems:1,description:'按需记录必须消费实际输出而不能并发的关系',items:{
        type:'object',additionalProperties:false,required:['producer','consumer','reason'],properties:{
          producer:{type:'string',minLength:1},consumer:{type:'string',minLength:1},reason:{type:'string',minLength:1}
        }}}
    }}}
};

export const INSPECT_FIRST_TOOL = {
  ...CONTINUE_SINGLE_TOOL,
  function:{...CONTINUE_SINGLE_TOOL.function,name:'task_tree_inspect_first',
    parameters:{type:'object',additionalProperties:false,required:['reason','nextCheckpoint'],properties:{
      reason:{type:'string',minLength:1},nextCheckpoint:{type:'string',minLength:1}}},
    description:'信息不足以确定分工时，记录必要业务调查的检查点；允许继续读取规则、业务材料与接口。这只是可选的工作备忘，不隐藏执行工具，不要求额外选择回合。'}
};

export function initialExecutionDecision(splitName, initial=true, allowAnswerOnly=true, allocationGuidancePresent=false) {
  const intent=allowAnswerOnly?'仅问答、回顾、状态或明确不要执行时，用 task_tree_answer_only_submit 回答结束，不分工、不回写、不验收；已授权的修改和测试不能只回答跳过。'
    :'当前是已授权的限定修复，在当前会话先解决原问题并自检；遇到错误先定位并用已有工具、技能、资料或替代方法继续修复，独立剩余工作可分工。确实不可取得的必要外部条件才保留成果、说明已尝试办法与恢复条件；不要为结束报告制造分工。';
  return `【${initial?'首次执行方式选择':'并行机会提示，无需专门回复'}】最新用户请求优先。${intent}业务工具始终可用，调查或单人实施无需路由许可；需要记检查点才用task_tree_continue_single。分工工具是${splitName}。\n${allocationGuidancePresent?'复用上述分工策略，只根据新事实判断剩余收益，不重复规划已完成范围。':ALLOCATION_GUIDANCE}`;
}


// Planning advises execution; it never reduces the ordinary runtime tool catalog.
// A failed delegation must leave shell/runtime/repair capabilities available.
export function createExecutionReassessment(tools, {now=Date.now,allowAnswerOnly=true,allowAllocation=true,allocationGuidancePresent=false,goalContinuation=false}={}) {
  const sourceTools=Array.isArray(tools)?tools:[];
  const split=sourceTools.find(t=>t.function.name==='task_tree_delegate_work')||sourceTools.find(t=>['task_tree_plan_execute','task_tree_split_work'].includes(t.function.name));
  let first=true,nextHintAt=now()+600000,checkpoint='',failure=null;
  let checkpointPending=false,checkpointEvidence=false,goalPending=false;
  const goalState={};
  let normalResponses=0,continuationPending=goalContinuation,preparationAdvice='',failedOperation=null,adviceDirty=false;
  const continuationMessage='【目标续进核对】对照最新用户目标及当前委派范围，复用已完成成果和有效验证。核心效果尚未实现或尚未验证且已有可执行路径时，继续实际取证、查资料、修复或验证，不以“仍未完成”报告代替执行；独立工作可继续分工。历史遗留不自动属于本轮核心，范围外建议不阻断。必要外部输入确实不可取得时，说明已尝试的办法、保留成果及具体恢复条件，不伪造输入或无限重试。已有证据证明目标达到就结束，不重复检查；仅问答或用户要求停止时尊重该边界。无需专门回复此提醒，直接推进下一项有效动作。';
  return {
    tools:split&&allowAllocation?[INSPECT_FIRST_TOOL]:[],
    choiceTools:split&&allowAllocation?[COMPARE_EXECUTION_TOOL,CONTINUE_SINGLE_TOOL,...(allowAnswerOnly?[ANSWER_ONLY_TOOL]:[])]:[],
    // Count normal model responses, not tool receipts, stream fragments, request
    // retries or format/diagnosis recovery. A fresh turn has a fresh cadence.
    observe(result,{recovery=false}={}){
      if(goalContinuation&&!recovery&&['stop','tool_calls'].includes(result?.finishReason)
        &&(result.text?.trim()||result.toolCalls?.length))normalResponses++;
    },
    toolsCompleted(calls=[],receipts=[]){
      for(const call of calls){
        const receipt=receipts.find(item=>item.ok===true&&item.message?.tool_call_id===call.id&&item.message?.name===call.function.name);
        if(!receipt)continue;
        let result;try{result=JSON.parse(receipt.message.content);}catch{continue;}
        if(recordExecutionGoalProgress(goalState,call.function.name,result))goalPending=true;
      }
      // Reconsider a recorded stage only after actual business evidence, on the
      // next existing request. Never open another inference just to allocate.
      // A checkpoint chosen in this batch starts a new stage; earlier results
      // in the same batch are not evidence that the new stage has finished.
      const choseCheckpoint=calls.some(call=>['task_tree_inspect_first','task_tree_continue_single'].includes(call.function.name));
      if(checkpointPending&&!choseCheckpoint&&calls.some(call=>isBusinessTool(call.function.name,call.function.arguments)
        &&receipts.some(receipt=>completedBusinessReceipt(call,receipt))))checkpointEvidence=true;
      if(split&&failedOperation&&calls.some(call=>call.function.name===split.function.name
        &&isDeepStrictEqual(preparationOperation(call),failedOperation)&&receipts.some(receipt=>receipt.ok===true
        &&receipt.message?.tool_call_id===call.id&&receipt.message?.name===call.function.name))){
        if(preparationAdvice){nextHintAt=now();adviceDirty=true;}
        failure=null;preparationAdvice='';failedOperation=null;
      }
    },
    delegationFailed(error,call){
      if(split&&error?.code==='DELEGATION_PREPARATION_FAILED'){
        failure={message:error.message||error.cause?.message||'准备失败',stage:error.stage||'未记录'};
        failedOperation=preparationOperation(call);
      }
    },
    request({newUser=false}={}){
      if(newUser){
        if(preparationAdvice){nextHintAt=now();adviceDirty=true;}
        normalResponses=0;continuationPending=goalContinuation;failure=null;preparationAdvice='';failedOperation=null;
      }
      const continuation=goalContinuation&&(continuationPending||normalResponses>=3)?continuationMessage:'';
      const advice=message=>{
        if(continuation){normalResponses=0;continuationPending=false;}
        adviceDirty=false;
        return {phase:'opportunity',exclusive:false,toolChoice:'auto',message:[...new Set([message,preparationAdvice,continuation].filter(Boolean))].join('\n')};
      };
      if(failure){const detail=failure;failure=null;
        preparationAdvice=`【分工准备故障】${detail.stage}：${detail.message}。保留原计划与候选，先用实际工具定位并修复准备故障，再续接原分工；所有执行工具保持可用，不要求盲目重试或重做成功部分。`;
        return advice('');}
      // A final-result schema restricts submission, not the ability to recover
      // preparation. Keep that recovery state without adding planning tools.
      if(!split||!allowAllocation)return continuation||adviceDirty?advice(''):null;
      if(!first&&!checkpointEvidence&&!goalPending&&now()<nextHintAt)return continuation?advice(''):null;
      const initial=first;first=false;nextHintAt=now()+600000;
      const goal=goalPending?goalState.goalProgress:null;goalPending=false;
      checkpointPending=false;checkpointEvidence=false;
      return advice(initialExecutionDecision(split.function.name,initial,allowAnswerOnly,allocationGuidancePresent)
        +(checkpoint?` 当前检查点：${checkpoint}。`:'')
        +(goal?(goal.kind==='artifact-update'
          ?' 已核实文件改动落盘，复用工具回执；这不证明功能完成或测试通过，不要求执行者补写树。'
          :' 目标状态刚发生已落盘变化，直接复用本轮写树回执，不再注入另一份树摘要。')
          +' 复用已有成果，只判断剩余实质交付能否继续并行；正式发布保留唯一后继，不为重新分工另发模型请求。':''));
    },
    inspectFirst(args){
      if(!split||!args.reason?.trim()||!args.nextCheckpoint?.trim())throw new Error('调查备忘需提供原因与下一检查点');
      checkpoint=args.nextCheckpoint;
      checkpointPending=true;checkpointEvidence=false;
      return {ok:true,mode:'discovery',reason:args.reason,nextCheckpoint:checkpoint};
    },
    continueSingle(args){
      if(!split||!args.reason?.trim()||!args.nextCheckpoint?.trim())throw new Error('单人执行备忘需提供原因与下一检查点');
      checkpoint=args.nextCheckpoint;
      checkpointPending=true;checkpointEvidence=false;
      return {ok:true,mode:'single',...args};
    }
  };
}
