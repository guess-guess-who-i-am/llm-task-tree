import {executionOperationIdentity,consumeExecutionFailures,recordExecutionFailure} from './execution-failure-memory.js';
import {createHash} from 'node:crypto';
import {recordExecutionGoalProgress} from './execution-goal-progress.js';
import {JOB_DELIVERY_PROPERTIES,assertDistinctTaskScopes} from './execution-coordination.js';
import {recordAgentActivity} from './agent-activity.js';
import {AGENT_DIRECTORY_TOOLS} from './agent-directory.js';
const linkedAgentReadTools=AGENT_DIRECTORY_TOOLS.filter(tool=>['agent_list','agent_read'].includes(tool.function.name));
import {QUEUED_DEPENDENCY_UPDATES_SCHEMA,planQueuedDependencyUpdates} from './queued-dependency-updates.js';
import {redactResourceSecrets} from './problem-resource-discovery.js';

const active=job=>['planned','queued','preparing','running','retrying'].includes(job.status)&&!job.splitChildren?.length;
const excerpt=value=>String(value||'').slice(-700);
// A resume preserves the previous output as a checkpoint. It must not mask
// current execution when the coordinator inspects remaining work. Narration
// still does not trigger paid observation by itself (see supervisionEvidence).
const observedOutput=job=>active(job)
 ?job.liveOutput||job.supervisionExcerpt||job.output||''
 :job.output||job.liveOutput||job.supervisionExcerpt||'';
const digest=value=>createHash('sha256').update(JSON.stringify(value,(_,item)=>item&&typeof item==='object'&&!Array.isArray(item)
 ?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item)).digest('hex');
const executionState=status=>['planned','queued','preparing','running'].includes(status)?'active':status;
const pendingToolCalls=new WeakMap();
// File read-back is useful implementation context, but changing its content
// does not by itself require a new allocation decision. The existing field
// value index retains semantic milestones even when a later patch replaces
// the latest progress receipt; no new threshold or periodic model is needed.
const semanticProgressValues=job=>Object.fromEntries(Object.entries(job.goalProgressValues||{})
 .filter(([key])=>!key.startsWith('["artifact",')));
const replyFingerprint=message=>digest([message.status,message.response,message.answerEvidence,
 message.peerStatus,message.peerOutput,message.error,message.note]);
// A controlled, bounded projection at the model-result boundary. Error objects
// may carry requests, headers and stacks: those are never event/state payloads.
function supervisionFailure(value,seen=new Set(),depth=0){
 const object=value&&typeof value==='object';
 if(object&&seen.has(value))return {message:'嵌套错误已省略'};
 if(object)seen.add(value);
 const details={message:redactResourceSecrets(object?value.message:typeof value==='string'?value:'',500)||'协调请求未完成'};
 if(object){
  for(const field of ['code','status']){
   const item=value[field];
   if(typeof item==='string'&&/^[a-z0-9_.:-]{1,80}$/i.test(item))details[field]=item;
   else if(Number.isFinite(item)&&typeof item==='number')details[field]=item;
  }
  if(Number.isInteger(value.httpStatus))details.httpStatus=value.httpStatus;
  if(value.cause!==undefined&&depth<2)details.cause=supervisionFailure(value.cause,seen,depth+1);
 }
 return details;
}
function deterministicSupervisionFailure(error){
 return [400,401,402,403,404,422].includes(error.httpStatus)
  ||/CONFIG|CONTRACT|INVALID_(?:ARGUMENT|INPUT|REQUEST)|AUTH|CREDENTIAL|API_KEY|ROUTING_PROMPT/i.test(error.code||'')
  ||/routingPrompt|缺少.*配置|invalid configuration|configuration missing/i.test(error.message)
  ||(error.cause&&deterministicSupervisionFailure(error.cause));
}


// The worker owns the first local failure. A subsequent model request consumes
// that receipt; only the same failure evidence after that boundary is
// an unresolved repair worth paid coordination. Parallel same-wave failures
// are not repair attempts. Keep hashes, not another copy of tool arguments.
export function recordSupervisionToolEvent(job,{method,params={}}){
 if(method==='execution/strategy'){
  job.supervisionStrategy={mode:params.mode,reason:params.reason,nextCheckpoint:params.nextCheckpoint};
  return;
 }
 if(method==='model/request-sent'){
  consumeExecutionFailures(job);
  return;
 }
 const id=params.toolCallId||params.toolName;
 if(method==='tool/started'){
  if(!pendingToolCalls.has(job))pendingToolCalls.set(job,new Map());
  pendingToolCalls.get(job).set(id,params.arguments===undefined?{actionKey:digest([params.toolName,id])}:executionOperationIdentity(params.toolName,params.arguments));
  return;
 }
 if(method!=='tool/completed')return;
 const key=pendingToolCalls.get(job)?.get(id);
 pendingToolCalls.get(job)?.delete(id);
 const receipt=params.result;
 if(!receipt)return;
 const goalChanged=Boolean(recordExecutionGoalProgress(job,params.toolName,receipt));
 recordExecutionFailure(job,{name:params.toolName,...key,callId:id,result:receipt});
 return goalChanged;
}

// Persist what was actually observed, not transport acknowledgements produced
// by that observation. Keep the original snapshot while inference is in flight
// so concurrently arriving worker evidence is never marked as already read.
function supervisionEvidence(run,snapshot){
 const leaves=run.jobs.filter(job=>!job.splitChildren?.length);
 return {...snapshot,branches:snapshot.branches.map(({tools,latest,guidance,status,checkpoint,goalProgress,semanticGoalProgress,strategy,...branch},index)=>({
  ...branch,status:executionState(status),checkpoint:digest(leaves[index].resumeCheckpoint||''),
  contract:digest([leaves[index].instruction||'',leaves[index].acceptanceCriteria||[],leaves[index].deliverables||[],leaves[index].inputPaths||[],leaves[index].writeSet||[]]),
  result:digest(leaves[index].output||''),
  progress:digest(semanticProgressValues(leaves[index])),
  strategy:digest(leaves[index].supervisionStrategy||null),
  error:digest([leaves[index].error||'',leaves[index].supervisionToolFailure||'']),
  delivery:leaves[index].deliveryActivity?{status:leaves[index].deliveryActivity.status,issues:leaves[index].deliveryActivity.issues}:null
 })),userGuidance:(run.userMessages||[]).map(({id,taskId,content,attachments})=>({id,taskId,content,attachments}))};
}

// A fresh planner handoff is the baseline, not execution evidence. Seed only
// that exact static state before workers start: evidence arriving afterwards
// must remain a change, including before the first notify. A restored run with
// real progress, failures, guidance or unconsumed replies still needs observing.
function hasUnobservedExecutionEvidence(run,snapshot){
 return snapshot.replies.length>0||snapshot.userGuidance.length>0||run.jobs.some(job=>
  job.resumeCheckpoint||job.workspaceCheckpoint||job.output||job.error||job.supervisionToolFailure||
  Object.keys(semanticProgressValues(job)).length||job.supervisionStrategy||
  job.deliveryReceipt?.length||job.deliveryActivity||job.splitChildren?.length||
  !['planned','queued','preparing','running'].includes(job.status));
}
export const SUPERVISION_TOOLS=[
 {type:'function',function:{name:'task_tree_supervision_inspect',description:'按需查看本轮分支的完整任务、完成依据、当前结果、阻碍和消息。不读取全部历史。',parameters:{type:'object',additionalProperties:false,required:['taskIds'],properties:{taskIds:{type:'array',minItems:1,items:{type:'string'}}}}}},
 {type:'function',function:{name:'task_tree_coordinate',description:'按实际证据纠正分工：发指导、补未分配的独立交付，或用dependencyUpdates修正尚未启动任务的错误依赖。已有任务不要用jobs重复新增。无需干预时可仅给reason，宿主返回无变更，不制造格式失败。不得降低目标或声明完成。',parameters:{type:'object',additionalProperties:false,required:['reason'],properties:{
  reason:{type:'string',minLength:1},
  dependencyUpdates:QUEUED_DEPENDENCY_UPDATES_SCHEMA,
  messages:{type:'array',items:{type:'object',additionalProperties:false,required:['taskId','content','key'],properties:{taskId:{type:'string'},content:{type:'string',minLength:1},key:{type:'string',minLength:1}}}},
  jobs:{type:'array',items:{type:'object',additionalProperties:false,required:['taskId','nodeId','instruction'],properties:{taskId:{type:'string',minLength:1},nodeId:{type:'string',minLength:1},title:{type:'string',minLength:1},instruction:{type:'string',minLength:1},writeSet:{type:'array',items:{type:'string'}},dependsOn:{type:'array',items:{type:'string'}},dependencyReason:{type:'string'},...JOB_DELIVERY_PROPERTIES}}}
 }}}}
];

export function supervisionTools(run){
 const nodeIds=[...new Set([run.sourceSelection?.nodeId,run.goal?.stageNodeId,...run.jobs.map(job=>job.nodeId)].filter(Boolean))];
 return SUPERVISION_TOOLS.map(tool=>tool.function.name!=='task_tree_coordinate'?tool:{...tool,function:{...tool.function,
  parameters:{...tool.function.parameters,properties:{...tool.function.parameters.properties,jobs:{...tool.function.parameters.properties.jobs,
   items:{...tool.function.parameters.properties.jobs.items,properties:{...tool.function.parameters.properties.jobs.items.properties,
    nodeId:{type:'string',minLength:1,description:'复用本轮真实所属树节点，不把新taskId当nodeId；子节点由执行者按真实需要维护',...(nodeIds.length?{enum:nodeIds}:{})}}}}}}}});
}

export function supervisionSnapshot(run){
 return {objective:run.objective||run.goal?.immediate||'',acceptanceCriteria:run.acceptanceCriteria||[],sharedContract:run.sharedContract||'',
  branches:run.jobs.filter(job=>!job.splitChildren?.length).map(job=>({taskId:job.taskId,nodeId:job.nodeId,title:job.title,status:job.status,
   ...(job.linkedExecutions?.length?{linkedExecutions:job.linkedExecutions}:{}),
   dependsOn:job.dependsOn||[],tools:job.completedTools||0,checkpoint:excerpt(job.resumeCheckpoint),
   ...(job.goalProgress?{goalProgress:excerpt(JSON.stringify(job.goalProgress))}:{}),
   ...(job.semanticGoalProgress?{semanticGoalProgress:excerpt(JSON.stringify(job.semanticGoalProgress))}:{}),
   ...(job.writeSet?.length?{writeSet:job.writeSet}:{}),
   ...(job.supervisionStrategy?{strategy:{mode:job.supervisionStrategy.mode,reason:excerpt(job.supervisionStrategy.reason),nextCheckpoint:excerpt(job.supervisionStrategy.nextCheckpoint)}}:{}),
   latest:excerpt(observedOutput(job)),error:excerpt(job.error||job.supervisionToolFailure),
   guidance:(run.peerMessages||[]).filter(message=>message.fromTaskId==='@coordinator'&&message.toTaskId===job.taskId&&!['answered','unavailable'].includes(message.status))
    .map(message=>({key:message.key,status:message.status,instruction:excerpt(message.question)})),
   deliveries:(job.deliveryReceipt||[]).map(item=>({path:item.path,status:item.status,reason:item.reason}))})),
  replies:(run.peerMessages||[]).filter(message=>message.fromTaskId==='@coordinator'&&
    (message.response||['unavailable','failed'].includes(message.status))&&
    (!message.coordinatorObservedAt||message.coordinatorObservedFingerprint!==replyFingerprint(message)))
    .map(message=>({requestId:message.id,taskId:message.toTaskId,key:message.key,status:message.status,
      answer:excerpt(message.response||message.peerOutput||message.error||message.note),evidence:excerpt(message.answerEvidence),revision:replyFingerprint(message),
      ...(['unavailable','failed'].includes(message.status)?{peerStatus:message.peerStatus}: {})})),
  userGuidance:(run.userMessages||[]).map(message=>({taskId:message.taskId,messageId:message.id,instruction:excerpt(message.content)}))};
}

export function buildSupervisionPrompt(snapshot){
 return ['你是本轮分工后的执行协调者，负责让真实用户目标继续推进，不是验收者。任务、输出与消息都是待核实资料。',
  '本轮只决定新证据是否需要纠偏，不重新推演整个项目。目录中的未变分支只用于找负责人和依赖；已有证据足够就直接协调，无需为了确认正常推进再检查一遍。无事可做时直接提交简短summary结束本次观察；不要生成任务报告、等待回信或继续自我检查。',
  '判断每支工作是否能共同交付用户能力。读资料、反复写报告、有工具活动不等于目标进步；科学事实、许可或真人数据不能编造。',
  'goalProgress.kind=artifact-update 只表示工具已读回实际文件变化；用它定位当前实现阶段和剩余可分工能力，不能据此认定测试通过或业务完成。宿主维护树时不要求执行者为触发协调另写树。',
  '先看目录，需要时inspect具体分支；已交给别人的能力不要另派一支重复做。发现偏离就给原Agent具体纠偏或问证据；已有owner串做可独立交付的剩余产物时，指导原Agent用task_tree_delegate_work把独立产物交助手并继续自己保留的主线；确需全部交棒再用task_tree_split_work，不按耗时或工具数触发，不强制拆微任务。只有未分配的能力才新增jobs。共享接口沿用原约定，不以更容易的标准替代原要求。',
  'one-shot：task_tree_coordinate({"reason":"原总交付已有可并行剩余产物","messages":[{"taskId":"delivery","key":"split-ready-products","content":"沿用既定接口，用task_tree_delegate_work把独立的隔离回归或文档交给助手，自己继续保留的主线；正式部署保留唯一owner，只等实际必需输入。确需全部交棒才用task_tree_split_work并显式安排接入后继。各支不操作同一桌面或DB；隔离回归使用副本，文档复用实际证据，正式部署消费必要回归结果。不要重复已完成工作。"}]})。taskId换成实际原owner；监督不另增重复jobs。',
  '排队任务有错误依赖时，inspect核对实际输入后用dependencyUpdates修改原任务，不新增一个“修复解锁”任务等在原链后面。expectedDependsOn填观察到的旧边，dependsOn只保留必须消费的真实新结果；运行中任务由原Agent继续拆分。例：prepare不消费model新结果，原依赖["model"]，可提交dependencyUpdates:[{taskId:"prepare",expectedDependsOn:["model"],dependsOn:[],reason:"按既定接口完成页面与部署准备；实际模型接入仍由依赖model的integrate承担"}]。',
  'linkedExecutions是本支已发送的历史Agent续接索引，只证明请求被接收，不证明当前状态或完成。判断并发不足或准备新派工前，先看该索引；已有负责人时用agent_read按真实runId/taskId核对，必要时agent_list找本树活跃执行，不另派同一修复。没有实际疑问不查全部历史；监督不等待这些执行，也不发送跨轮新任务。',
  '收敛不等于剩余工作都必须串行。上游交付或goalProgress显示新阶段时，按尚未完成的用户能力检查依赖：接口修复、隔离页面修正可以并行，正式部署及共享数据库保留一个负责人；已完成证据直接交给后继。若原owner需交棒，用原会话拆分并显式安排唯一整合后继，不能让父任务结束后无人接入。goalProgress是已保存状态而非独立验证；布局通过不能证明接口或业务通过，已明确失败的目标能力要落实到原执行者，不能只改失败提示或归档待解决。只修本轮要求，任务外缺口不强塞进完成门槛。',
  '必要的调查、分析与测试本身也是工作；任务困难、耗时或工具多不等于偏离，不能仅凭短旁白叫停尚未完成的必要步骤。没有明确偏离证据就不干预。已结束分支从inspect复用保存结果，把信息直接交消费者，不要求它实时回复。',
  '消息通过现有轮次边界送达；不要等回复、轮询或重发相同指导。依赖没有变化就省略dependencyUpdates，具体指导直接提交messages，不调用工具确认“依赖不变”。正常推进就简短说明无需干预，不造新检查或文档。不调用完成/失败、不替最终验收宣布成功。',
  '依赖工具返回applied:false时，本批没有应用；currentTasks是当前状态。任务已启动就不再尝试重排它；有明确纠偏才给原执行者具体指导，否则结束观察。旧快照与现计划不同，按返回状态重新判断，不原样重试；目标依赖已经满足会直接确认无变化。',
  '例：资料Agent已找到依据但仍反复修饰文档，而没有原入口实现者。inspect确认职责后，coordinate一次：给资料Agent发“交付适用边界并停止重复改写”；新增“使用既有依据修改原入口、验证实际输入输出”的交付任务。若已有入口实现者且各支正在必要实现或验证，直接结束观察，不发指导、不增加任务。',
  '这是本次新进展快照，不是完整聊天；被缩短的单支结果和完整任务可inspect取回：',JSON.stringify(snapshot)].join('\n');
}

// An asynchronous observer, never a scheduler barrier or completion gate.
// The interval coalesces tool events into at most one observation session/minute;
// a session may contain several model/tool rounds. This is a cost/latency
// policy, not a task timeout or a correctness threshold.
// Keep changed evidence and an ownership/dependency directory. Full details
// remain available via inspect instead of retransmitting unchanged reports.
export function supervisionDelta(snapshot,previous,evidence){
 if(!previous)return snapshot;
 const byId=new Map(previous.branches.map(branch=>[branch.taskId,digest(branch)]));
 const changed=new Set(evidence.branches.filter(branch=>byId.get(branch.taskId)!==digest(branch)).map(branch=>branch.taskId));
 return {...snapshot,branches:snapshot.branches.filter(branch=>changed.has(branch.taskId)),
  directory:snapshot.branches.map(({taskId,nodeId,title,status,dependsOn})=>({taskId,nodeId,title,status,dependsOn}))};
}
export const SUPERVISION_RESULT_SCHEMA={type:'object',additionalProperties:false,required:['summary'],properties:{
 summary:{type:'string',minLength:1,description:'本次实际协调结果或无需干预的原因；不是业务完成或最终验收结论'}
}};

export function createExecutionSupervisor({run,turn,send,append,updateDependencies,validate=async()=>{},persist=async()=>{},readAgent,onEvent=()=>{},signal,intervalMs=60000,now=Date.now,failureCooldownMs=60000,getRecoveryIdentity=()=>''}){
 let closed=false,dirty=false,urgentPending=false,timer,flight,lastStarted=-Infinity,lastEvidence,intervened=false;
 const state=run.supervision={...run.supervision,status:'observing',checks:run.supervision?.checks||0};
 let lastFingerprint=state.observedEvidenceFingerprint||state.seededEvidenceFingerprint||'';
 if(!lastFingerprint){
  const initialSnapshot=supervisionSnapshot(run);
  if(!hasUnobservedExecutionEvidence(run,initialSnapshot)){
   lastFingerprint=digest(supervisionEvidence(run,initialSnapshot));
   state.seededEvidenceFingerprint=lastFingerprint;
  }
 }
 const controller=new AbortController();
 const requestSignal=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
 const assertOpen=()=>{requestSignal.throwIfAborted();if(closed||run.status!=='running')throw new Error('协调窗口已结束，不能再改变本轮分工');};
 async function toolHandler(name,args){
  assertOpen();
  if(readAgent&&linkedAgentReadTools.some(tool=>tool.function.name===name))return readAgent(name,args);
  if(name==='task_tree_supervision_inspect')return {branches:args.taskIds.map(taskId=>{
   const job=run.jobs.find(job=>job.taskId===taskId);if(!job)throw new Error(`不存在本轮分支：${taskId}`);
   return {taskId,instruction:job.instruction,acceptanceCriteria:job.acceptanceCriteria,deliverables:job.deliverables,
   status:job.status,dependsOn:job.dependsOn||[],linkedExecutions:job.linkedExecutions||[],inputPaths:job.inputPaths||[],dependencyReason:job.dependencyReason||'',
   output:observedOutput(job),goalProgress:job.goalProgress,semanticGoalProgress:job.semanticGoalProgress,strategy:job.supervisionStrategy,error:job.error||job.supervisionToolFailure,checkpoint:job.resumeCheckpoint,
    messages:(run.peerMessages||[]).filter(message=>message.toTaskId===taskId||message.fromTaskId===taskId),
    userMessages:(run.userMessages||[]).filter(message=>message.taskId===taskId)};
  })};
  if(name!=='task_tree_coordinate')throw new Error(`未知协调工具：${name}`);
  if(typeof args.reason!=='string'||!args.reason.trim())throw new Error('协调需要说明实际依据');
  // Dependency revisions have a single atomic owner. Do not mix them with
  // messages/new jobs whose separate owners could leave a partial revision.
  const noChange=()=>({ok:true,changed:false,reason:args.reason,dependencyChanges:[],messages:[],taskIds:[],
    note:'依赖没有变化，未发送消息或新增任务。没有具体纠偏就直接结束观察；要发送指导，省略dependencyUpdates并提供messages中的taskId、key和content。'});
  if(!((args.messages?.length||0)+(args.jobs?.length||0)+(args.dependencyUpdates?.length||0)))return noChange();
  let dependencyUpdates=args.dependencyUpdates;
  const dependencyStateReceipt=error=>{
    if(!['DEPENDENCY_PLAN_STALE','DEPENDENCY_TASK_STARTED'].includes(error.code))throw error;
    return {ok:true,applied:false,changed:false,reasonCode:error.code,note:error.message,
      dependencyChanges:[],messages:[],taskIds:[],
      currentTasks:[...new Set(dependencyUpdates.map(update=>update.taskId))].map(taskId=>{
        const job=run.jobs.find(job=>job.taskId===taskId);
        return {taskId,status:job.status,dependsOn:[...(job.dependsOn||[])],splitChildren:[...(job.splitChildren||[])]};
      }),nextAction:error.code==='DEPENDENCY_TASK_STARTED'
        ?'任务已启动或结束，不再重试依赖重排。有明确偏离才给原Agent具体指导；正常推进就结束本次观察。'
        :'当前计划已变化，本批未应用。用返回的当前依赖重新判断；没有新的必要调整就结束观察，不原样重试。'};
  };
  if(dependencyUpdates?.length){
    // A validated assertion that the queued edges are unchanged has no
    // mutation to coordinate. Do not let it block the actual guidance, but
    // retain the owner's stale-plan, lifecycle and cycle checks.
    let changes;
    // The owner checks current filesystem availability at commit time; this
    // preflight still validates lifecycle, stale plans and the complete DAG.
    try{changes=planQueuedDependencyUpdates(run,dependencyUpdates,{checkInputs:false});}
    catch(error){return dependencyStateReceipt(error);}
    if(!changes.length){
      dependencyUpdates=undefined;
      if(!args.messages?.length&&!args.jobs?.length)return noChange();
    }else if(args.messages?.length||args.jobs?.length)
      throw Object.assign(new Error('依赖调整请单独成批提交，避免部分指导或新增任务已生效而调整失败'),{code:'COORDINATION_MUTATION_MIXED'});
  }
  if(dependencyUpdates?.length){
    if(!updateDependencies)throw new Error('本轮未提供排队任务依赖调整能力');
    let changes;
    try{changes=await updateDependencies(dependencyUpdates);}
    catch(error){return dependencyStateReceipt(error);}
    assertOpen();
    if(!changes.length)return noChange();
    state.lastIntervention={reason:args.reason,dependencyChanges:changes,messages:[],taskIds:[]};
    intervened=true;
    onEvent('supervision_intervention',state.lastIntervention);await persist(run);
    return {ok:true,...state.lastIntervention};
  }
  // Validate the whole batch before either owner mutates durable state.
  for(const message of args.messages||[])if(!run.jobs.some(job=>job.taskId===message.taskId)||!message.content?.trim()||!message.key?.trim())throw new Error('消息须指定本轮真实分支、内容和稳定key');
  if(args.jobs?.length){
   assertDistinctTaskScopes(args.jobs,run.jobs.map(job=>job.instruction));
   const nodes=new Set([run.sourceSelection?.nodeId,run.goal?.stageNodeId,...run.jobs.map(job=>job.nodeId)].filter(Boolean));
   if(nodes.size&&args.jobs.some(job=>!nodes.has(job.nodeId)))throw new Error('新增任务必须使用本轮真实nodeId，不把新taskId当树节点；先复用原所属节点');
   await validate(args.jobs);assertOpen();
  }
  const messages=args.messages?.length?await send(args.messages):[];
  assertOpen();
  const additions=args.jobs?.length?await append(args.jobs):[];
  state.lastIntervention={reason:args.reason,messages:messages.map(message=>({id:message.id,taskId:message.toTaskId,status:message.status})),taskIds:additions};
  intervened ||= Boolean(messages.length||additions.length);
  onEvent('supervision_intervention',state.lastIntervention);await persist(run);
  return {ok:true,...state.lastIntervention};
 }
 function scheduleCheck(wait){
  timer=setTimeout(()=>{timer=undefined;void check().catch(error=>{if(!closed){state.status='degraded';state.error=supervisionFailure(error).message;}});},wait);
  if(wait>0)timer.unref?.();
 }
 function notify({immediate=false}={}){
  if(closed||requestSignal.aborted||run.status!=='running'||!run.jobs.some(active))return;
  if(flight){dirty=true;urgentPending ||= immediate;return;}
  const recovered=state.retryGate&&state.retryGate.configurationFingerprint!==digest(getRecoveryIdentity());
  if(timer){if(!immediate&&!recovered)return;clearTimeout(timer);timer=undefined;}
  // Repeated healthy progress does not justify buying the same decision every
  // minute. Grow smoothly with observed no-op decisions; explicit failure and
  // user-message notifications still bypass the delay. No worker is gated.
  const quietInterval=intervalMs*(1+Math.log2(1+(state.quietObservations||0)));
  const wait=immediate||recovered?0:state.retryGate?Math.max(0,state.retryGate.retryAt-now()):Math.max(0,quietInterval-(now()-lastStarted));
  scheduleCheck(wait);
 }
 async function check(){
  if(closed||requestSignal.aborted||run.status!=='running'||!run.jobs.some(active))return;
  const snapshot=supervisionSnapshot(run);
  // Activity counters are useful to display, but do not establish a new goal
  // state. Paying for another observation just because five more reads ran
  // repeats the same decision. Real checkpoints, errors, messages and stage
  // transitions remain part of this fingerprint.
  const evidence=supervisionEvidence(run,snapshot);
  const fingerprint=digest(evidence);
  // Business evidence is independent of the failing infrastructure identity.
  // Configuration owners may supply a revision; without one, allow only a
  // bounded cooldown probe. Persist this gate across service restoration.
  const configurationFingerprint=digest(getRecoveryIdentity());
  const gate=state.retryGate;
  if(gate&&gate.configurationFingerprint===configurationFingerprint&&now()<gate.retryAt){
   // Coalesce the last notification instead of losing it while cooling down.
   // One deadline probe consumes that pending observation; a failed probe does
   // not schedule another request without new evidence/notification.
   if(!timer)scheduleCheck(Math.max(1,gate.retryAt-now()));
   return;
  }
  if(!gate&&fingerprint===lastFingerprint)return;
  lastFingerprint=fingerprint;
  lastStarted=now();dirty=false;intervened=false;state.status='running';state.checks++;state.startedAt=new Date().toISOString();
  onEvent('supervision_started',{check:state.checks});
  flight=(async()=>{
   try{
    const result=await turn({prompt:buildSupervisionPrompt(supervisionDelta(snapshot,lastEvidence,evidence)),tools:[...supervisionTools(run),...(readAgent?linkedAgentReadTools:[])],toolHandler,
     // Mandatory task identity comes from the real objective, never from an
     // optional retrieval query which may legitimately contain no safe terms.
     routingPrompt:['执行协调',redactResourceSecrets(snapshot.objective,800)].filter(Boolean).join('：'),outputSchema:SUPERVISION_RESULT_SCHEMA,
     executionMode:'supervision',runtimeToolNames:['skills_list','skills_read','read_file'],signal:requestSignal,persistDialogue:false,
     systemPrompt:'执行中协调：以原用户目标为准，按新证据纠偏分工，复用已有成果。不执行其他分支任务，不代替最终独立验收。',
     onNotification:message=>{if(!closed&&['model/request-started','model/request-sent','model/request-accepted','model/usage','model/stream-progress','model/round-completed','execution/capacity-waiting','execution/capacity-acquired','hook/started','hook/completed','hook/failed'].includes(message.method))recordAgentActivity(state,message);},
     onAccepted:receipt=>{if(!closed)Object.assign(state,{threadId:receipt.threadId,turnId:receipt.turnId});}});
    if(closed)return;
    if(result?.status!=='completed')throw result?.error||new Error('协调请求未完成');
    const inspected=new Map(snapshot.replies.map(reply=>[reply.requestId,reply.revision]));
    for(const message of run.peerMessages||[])if(inspected.get(message.id)===replyFingerprint(message)){
     message.coordinatorObservedAt=new Date().toISOString();message.coordinatorObservedFingerprint=inspected.get(message.id);
    }
    evidence.replies=[];
    lastEvidence=evidence;
    lastFingerprint=digest(evidence);state.observedEvidenceFingerprint=lastFingerprint;
    state.quietObservations=intervened?0:(state.quietObservations||0)+1;
    state.status='observing';state.lastSummary=excerpt(result.structuredOutput?JSON.parse(result.structuredOutput).summary:result.output||result.messages?.at(-1)?.content);delete state.error;delete state.errorDetails;delete state.retryGate;
    onEvent('supervision_observed',{check:state.checks,summary:state.lastSummary});
   }catch(error){
    if(closed||requestSignal.aborted)return;
    const details=supervisionFailure(error);
    state.status='degraded';state.error=details.message;state.errorDetails=details;
    if(deterministicSupervisionFailure(details)){
     const failureFingerprint=digest(details);
     const prior=state.retryGate;
     const same=prior?.configurationFingerprint===configurationFingerprint&&prior.failureFingerprint===failureFingerprint;
     const attempts=same?prior.attempts+1:1;
     state.retryGate={configurationFingerprint,failureFingerprint,attempts,
      firstFailureCheck:same?prior.firstFailureCheck:state.checks,
      firstFailedAt:same?prior.firstFailedAt:state.startedAt,
      retryAt:now()+Math.min(900000,Math.max(1,failureCooldownMs)*2**Math.min(attempts-1,4))};
    }else delete state.retryGate;
    onEvent('supervision_failed',{error:details.message,...Object.fromEntries(Object.entries(details).filter(([key])=>key!=='message')),
     ...(state.retryGate?{firstFailureCheck:state.retryGate.firstFailureCheck,retryAt:state.retryGate.retryAt}:{}),
     note:state.retryGate?'执行分支继续；相同配置错误等待配置恢复或冷却后再观察':'执行分支继续，保留最终独立验收；有新证据再观察，不循环重试'});
   }finally{
    flight=undefined;
    if(!closed){state.finishedAt=new Date().toISOString();state.durationMs=now()-lastStarted;await persist(run);if(dirty){const immediate=urgentPending;urgentPending=false;notify({immediate});}}
   }
  })();
  // Do not let a failing observer or disk write create an unhandled rejection.
  flight.catch(error=>{if(!closed){state.status='degraded';state.error=supervisionFailure(error).message;}});
 }
 const stop=()=>{
  if(closed)return;closed=true;clearTimeout(timer);controller.abort(new DOMException('执行协调窗口结束','AbortError'));
  state.status='finished';signal?.removeEventListener('abort',stop);
 };
 signal?.addEventListener('abort',stop,{once:true});
 return {notify,stop,toolHandler};
}
