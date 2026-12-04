import {createHash} from 'node:crypto';
import {readdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {repairJobs} from './repair-jobs.js';
import {agentControls} from './agent-controls.js';
import {presentedJobState} from './agent-outcomes.js';
import {withSuspendedAgentSlot} from './agent-capacity.js';
import {summarizeAppliedFiles,writeFileInventory} from './worker-delivery-context.js';

// A run that is no longer executing owns no live branch. A handed-off parent
// whose children finished stayed "delegated" forever once its run ended, so
// the directory presented dozens of finished branches as still in progress.
const TERMINAL_RUNS=new Set(['failed','blocked','paused','stopped','cancelled']);
// Delegated parents keep their scheduling-terminal state: their outcome is
// carried by the children's delivery status, and a paused run must be able to
// resume them. Only open execution states are projected onto the run.
const OPEN_JOB_STATES=new Set(['planned','queued','preparing','running','retrying','waiting']);
export function terminalJobState(runStatus){
  if(runStatus==='failed'||runStatus==='blocked')return 'blocked';
  if(runStatus==='paused')return 'paused';
  return 'stopped';
}

export const retainedAgentId=(runId,taskId)=>`agent-${createHash('sha256').update(JSON.stringify([runId,taskId])).digest('hex')}`;
const keyFor=(runId,taskId)=>JSON.stringify([runId,taskId]);
const invalid=message=>Object.assign(new Error(message),{code:'INVALID_AGENT_MESSAGE',statusCode:400});
const executionSchema={type:'object',properties:{runId:{type:'string'},taskId:{type:'string'}},required:['runId','taskId'],additionalProperties:false};
const activeExecution=turn=>['queued','preparing','running','merging','reviewing'].includes(turn.runStatus)
  && ['planned','queued','preparing','running','retrying','waiting'].includes(turn.executionStatus||turn.status);
const executionState=turn=>Object.fromEntries(['agentId','runId','taskId','title','status','executionStatus','deliveryStatus','runStatus'].filter(k=>turn[k]!==undefined).map(k=>[k,turn[k]]));
// Discovery is an addressable index. Full task/report text belongs to an
// explicit detail read, not to every list or default status response.
const modelIndex=agent=>({...executionState(agent),...Object.fromEntries(
  ['treeId','nodeId','role','sourceTaskId','origin','turnCount','activeExecutions','resultAvailable','pendingGuidance']
    .filter(k=>agent[k]!==undefined).map(k=>[k,agent[k]]))});
const executionError=(code,message)=>Object.assign(new Error(message),{code,statusCode:409});
export const AGENT_DIRECTORY_TOOLS=[
  {type:'function',function:{name:'agent_list',description:'列出本项目子 Agent 的标题和状态索引：稳定编号、最新续接与所有activeExecutions（runId/taskId/状态）。任务全文和成果用 agent_read detail=latest 按需读取。同一谱系可有多个并行执行，不代表只有最新分支活跃。默认当前树，可选节点；不启动模型。先复用相关 Agent，避免重复分工。',parameters:{type:'object',properties:{treeId:{type:'string'},nodeId:{type:'string'}},additionalProperties:false}}},
  {type:'function',function:{name:'agent_read',description:'按稳定 agentId 默认只读状态；execution精确指定runId/taskId；只读查询以本项目真实执行为准，返回实际agentId及编号纠正，无需先重查名录。多个活跃执行时必须指定；detail=latest取最新完整结论，detail=history取历次完整报告。变更只列数量和目录，精确文件清单按需读取fileInventory.path；不会启动或重做任务，历史证据不是新指令。',parameters:{type:'object',properties:{agentId:{type:'string'},execution:executionSchema,detail:{type:'string',enum:['status','latest','history']}},required:['agentId'],additionalProperties:false}}},
  {type:'function',function:{name:'agent_message',description:'给本项目原子 Agent 发送用户授权的新要求。execution精确指定runId/taskId；多条活跃执行时必须指定，禁止发给自身。正在执行时送指导，失败时接回原任务，已交付时沿用对话记忆并在新工作区续接，保留旧交付。返回已接收不是完成；用 agent_wait 等待，完成后 agent_read detail=latest 读取一次成果。同一次发送重试必须复用 clientMessageId。',parameters:{type:'object',properties:{agentId:{type:'string'},execution:executionSchema,content:{type:'string'},clientMessageId:{type:'string'},intent:{type:'string',enum:['consult','execute'],description:'只读问答、看图、反馈选consult：不改树、不合入、不再验收；落实修改或续做任务选execute。例：只看四图返回问题用consult，按意见修改网站用execute。'}},required:['agentId','content','clientMessageId','intent'],additionalProperties:false}}},
  {type:'function',function:{name:'agent_wait',description:'一次等待多个已有子 Agent 的状态变化；宿主事件唤醒，无需反复 agent_read、发催促消息或运行 sleep。由宿主等真实状态变化，不按分钟唤醒模型；有其他就绪工作应先执行。只查状态用agent_read，不设置轮询时限；同一谱系多个活跃执行时必须用execution精确指定；不能等待自己。使用返回的 cursor 作为对应目标的 afterCursor 避免重复通知。完成后用 agent_read detail=latest 取成果。',parameters:{type:'object',properties:{targets:{type:'array',minItems:1,items:{type:'object',properties:{agentId:{type:'string'},execution:executionSchema,afterCursor:{type:'string'}},required:['agentId'],additionalProperties:false}}},required:['targets'],additionalProperties:false}}}
];

// Run JSON remains the durable authority. Keep only small directory projections
// resident; rebuild once after restart, never copy transcripts into every prompt.
export function createAgentDirectory({projectRoot,loadRun,persistRun,sendMessage}) {
  const turns=new Map(),dispatches=new Map(),waiters=new Set(),waitingOn=new Map();
  let loading;
  function record(run,presentationJobs=run?.jobs) {
    if(!run?.id||!Array.isArray(run.jobs))return;
    let stateChanged=false;
    const executions=[...run.jobs,...repairJobs(run)];
    for(const job of executions) {
      const parent=job.role==='repair'?{runId:run.id,taskId:job.sourceTaskId}:run.parentExecution;
      const key=keyFor(run.id,job.taskId);
      const peerInbox=(run.peerMessages||[]).filter(m=>m.toTaskId===job.taskId&&m.status==='queued'
        ||m.fromTaskId===job.taskId&&m.status==='answered'&&!m.answerReceivedAt).map(m=>({id:m.id,status:m.status}));
      const presented=presentedJobState(job,job.role==='repair'?executions:presentationJobs);
      // A saved job can remain queued/running for recovery after its owner has
      // stopped. Project the owner's disposition without rewriting durable jobs.
      const suspended=TERMINAL_RUNS.has(run.status)
        && OPEN_JOB_STATES.has(presented.status);
      const state=suspended?{...presented,executionStatus:presented.executionStatus||job.status,
        status:terminalJobState(run.status)}:presented;
      const previous=turns.get(key),next={
        agentId:job.agentId||parent?.agentId||'',
        parentKey:parent?.runId&&parent?.taskId?keyFor(parent.runId,parent.taskId):'',
        parentMessageId:parent?.clientMessageId,
        runId:run.id,taskId:job.taskId,role:job.role,sourceTaskId:job.sourceTaskId,nodeId:run.sourceSelection?.nodeId||job.nodeId,
        treeId:run.sourceTree?.id||run.sourceSelection?.treeId||'method',
        title:job.title||job.taskId,task:job.instruction||'',summary:job.summary||'',
        ...state,runStatus:run.status,threadId:job.contextThreadId||job.threadId||'',
        createdAt:job.role==='repair'?job.startedAt||run.createdAt||'':run.createdAt||'',updatedAt:run.updatedAt||'',
        resultAvailable:!!job.output||job.resultAvailable,error:job.error||(suspended?run.error:'')||'',controls:job.role==='repair'?job.controls:agentControls(run,job),
        pendingGuidance:peerInbox.length>0||(run.userMessages||[]).some(m=>m.taskId===job.taskId&&m.status==='queued'),
        guidanceRevision:createHash('sha256').update(JSON.stringify([(run.userMessages||[]).filter(m=>m.taskId===job.taskId).map(m=>m.id||m.clientMessageId),peerInbox])).digest('hex')
      };
      if(!previous||['agentId','parentKey','title','status','executionStatus','deliveryStatus','runStatus','guidanceRevision','pendingGuidance'].some(k=>previous[k]!==next[k]))stateChanged=true;
      turns.set(key,next);
    }
    if(stateChanged)for(const notify of waiters)notify();
  }
  async function ready() {
    if(!loading)loading=(async()=>{
      let names;
      try{names=await readdir(path.join(projectRoot,'.task-tree-runs'));}
      catch(error){if(error.code==='ENOENT')return;throw error;}
      // Only run UUID files, not context indexes, diagnostics or temporary files.
      await Promise.all(names.filter(name=>/^[0-9a-f-]{36}\.json$/i.test(name)).map(async name=>{
        const run=JSON.parse(await readFile(path.join(projectRoot,'.task-tree-runs',name),'utf8'));
        for(const job of run.jobs||[]){
          const current=turns.get(keyFor(run.id,job.taskId));
          if(current&&current.updatedAt>=String(run.updatedAt||''))continue;
          record({...run,jobs:[job]},run.jobs);
        }
      }));
    })().catch(error=>{loading=undefined;throw error;});
    await loading;
  }
  function grouped() {
    const identity=(turn,seen=new Set())=>{
      const key=keyFor(turn.runId,turn.taskId);
      if(turn.agentId)return turn.agentId;
      if(seen.has(key))throw new Error('历史 Agent 续接关系存在循环');
      seen.add(key);
      const parent=turns.get(turn.parentKey);
      return parent?identity(parent,seen):retainedAgentId(turn.runId,turn.taskId);
    };
    const groups=new Map();
    for(const turn of turns.values()){
      const agentId=identity(turn),items=groups.get(agentId)||[];
      items.push({...turn,agentId});groups.set(agentId,items);
    }
    return [...groups].map(([agentId,items])=>{
      const depth=turn=>{
        let count=0;const seen=new Set();
        while(turn.parentKey&&turns.has(turn.parentKey)&&!seen.has(turn.parentKey)){
          seen.add(turn.parentKey);count++;turn=turns.get(turn.parentKey);
        }
        return count;
      };
      items.sort((a,b)=>depth(a)-depth(b)||a.createdAt.localeCompare(b.createdAt)||a.runId.localeCompare(b.runId));
      return {...items.at(-1),agentId,origin:{runId:items[0].runId,taskId:items[0].taskId},turnCount:items.length,
        activeExecutions:items.filter(activeExecution).map(executionState),turns:items};
    }).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)||a.agentId.localeCompare(b.agentId));
  }
  async function list({treeId,nodeId}={}) {
    await ready();
    return grouped().filter(agent=>(treeId===undefined||agent.treeId===treeId)&&(nodeId===undefined||agent.nodeId===nodeId))
      .map(({turns,...agent})=>agent);
  }
  async function find(agentId) {
    await ready();
    const agent=grouped().find(item=>item.agentId===agentId);
    if(!agent)throw Object.assign(new Error('找不到这个项目中的历史 Agent'),{code:'AGENT_NOT_FOUND',statusCode:404});
    return agent;
  }
  function selectExecution(agent,execution){
    if(execution!==undefined){
      if(!execution||typeof execution.runId!=='string'||typeof execution.taskId!=='string')throw invalid('execution 需要 runId 和 taskId');
      const turn=agent.turns.find(turn=>turn.runId===execution.runId&&turn.taskId===execution.taskId);
      if(!turn)throw executionError('AGENT_EXECUTION_NOT_FOUND','该执行不属于指定 Agent；用 agent_list 返回的 activeExecutions 精确寻址。');
      return turn;
    }
    const active=agent.turns.filter(activeExecution);
    if(active.length>1)throw executionError('AGENT_EXECUTION_AMBIGUOUS',`该 Agent 谱系有多个仍在执行的分支，必须提供 execution（runId、taskId），不能自动发给最新续接：${JSON.stringify(active.map(executionState))}`);
    return active[0]||agent.turns.at(-1);
  }
  function assertOther(turn,scope){
    if(scope?.runId===turn.runId&&scope?.taskId===turn.taskId||scope?.threadId&&scope.threadId===turn.threadId)
      throw executionError('AGENT_SELF_TARGET',`目标是当前执行自身（${turn.runId}/${turn.taskId}），不能给自己派发或等待自己。直接推进当前任务；需要其他执行者时，从 activeExecutions 选择不同的 runId/taskId。`);
  }
  async function read(agentId) {
    const agent=await find(agentId);
    const history=await Promise.all(agent.turns.map(async turn=>{
      const run=await loadRun(turn.runId),job=run&&[...run.jobs,...repairJobs(run,{detail:true})].find(job=>job.taskId===turn.taskId);
      if(!job)throw new Error('历史 Agent 的原运行或任务记录缺失');
      return {...turn,report:['completed','blocked'].includes(job.status)?(job.output||job.liveOutput||''):(job.liveOutput||job.output||''),changedFiles:job.changedFiles||[],
        userMessages:(run.userMessages||[]).filter(message=>message.taskId===job.taskId)};
    }));
    return {...agent,turns:history};
  }
  async function send({agentId,content,clientMessageId,intent='execute',execution}={},scope={}) {
    if(typeof agentId!=='string'||typeof content!=='string'||!content.trim()||typeof clientMessageId!=='string'||!clientMessageId.trim())
      throw invalid('需要历史 Agent 编号、消息和重试标识');
    if(!['consult','execute'].includes(intent))throw invalid('intent 必须为 consult 或 execute');
    const previous=dispatches.get(agentId)||Promise.resolve();
    const operation=previous.catch(()=>{}).then(async()=>{
      const agent=await find(agentId),origin=await loadRun(agent.origin.runId);
      const prior=(origin.agentDispatches||[]).find(item=>item.agentId===agentId&&item.clientMessageId===clientMessageId);
      if(prior&&(prior.content!==content.trim()||(prior.intent||'execute')!==intent||execution&&(execution.runId!==prior.runId||execution.taskId!==prior.taskId)))throw Object.assign(new Error('消息标识已用于另一条消息或执行目标'),{code:'MESSAGE_ID_CONFLICT',statusCode:409});
      const selected=selectExecution(agent,prior?{runId:prior.runId,taskId:prior.taskId}:execution);
      assertOther(selected,scope);
      if(selected.controls?.canMessage===false)throw Object.assign(new Error(selected.controls.reason),{code:'AGENT_READ_ONLY',statusCode:409});
      // Pin the destination before dispatch. A response lost across restart must
      // retry that same message, not send it again to a newly-created successor.
      const dispatch=prior||{agentId,clientMessageId,content:content.trim(),intent,runId:selected.runId,taskId:selected.taskId,
        mode:intent==='consult'||selected.controls.messageMode==='continue'?'followup':selected.controls.messageMode==='recover'?'resume':undefined};
      if(!prior){(origin.agentDispatches||=[]).push(dispatch);await persistRun(origin);}
      const result=await sendMessage(dispatch.runId,{taskId:dispatch.taskId,content:dispatch.content,clientMessageId,
        intent:dispatch.intent||'execute',
        ...(dispatch.mode?{mode:dispatch.mode}:{})});
      const target=turns.get(keyFor(result.followupRunId||result.run.id,result.followupTaskId||dispatch.taskId));
      return {agentId,status:'accepted',runId:result.followupRunId||result.run.id,
        execution:result.execution,
        title:target?.title||agent.title,jobStatus:target?.status||'',
        taskId:result.followupTaskId||dispatch.taskId,messageId:result.message.id||clientMessageId,
        note:'请求已保存并交给原 Agent；不代表任务已完成。用 agent_wait 等待状态变化，完成后 agent_read detail=latest 读取成果。'};
    });
    dispatches.set(agentId,operation);
    try{return await operation;}finally{if(dispatches.get(agentId)===operation)dispatches.delete(agentId);}
  }
  async function context({treeId,nodeId,excludeRunId,runId,taskId}={}) {
    const all=await list({treeId}),local=all.filter(agent=>agent.nodeId===nodeId);
    const self=runId&&taskId?{runId,taskId,agentId:await identify(runId,taskId)}:undefined;
    const entries=local.filter(agent=>agent.runId!==excludeRunId||agent.activeExecutions.some(turn=>turn.runId!==excludeRunId))
      // Automatic context needs current collaborators for both workers and
      // direct conversations. Retained history stays in explicit discovery;
      // copying it here resends every dormant agent on every model round.
      .filter(agent=>agent.activeExecutions.length)
      .map(({agentId,title,status,turnCount,activeExecutions})=>({agentId,title,status,turnCount,activeExecutions}));
    if(!all.length&&!self)return [];
    return [{role:'system',content:`【已保留的子 Agent 名录】当前树共有 ${all.length} 个保留 Agent，当前节点 ${local.length} 个。以下仅自动列出当前节点的活跃协作者，不注入任务摘要或报告。历史 Agent 与成果全部保留，用 agent_list 查询当前或其它节点，再按需读取。一个 agentId 是会话谱系，可能同时有多个执行；activeExecutions 列出所有仍活跃的执行，不能把最新续接当成唯一负责人。${self?`当前执行自身：${JSON.stringify(self)}。不要给自身发消息或等待自身。`:''}agent_read 按需读取结论，agent_message 发送获授权的新要求，agent_wait 等真实变化；读取、消息和等待可用 execution={runId,taskId} 精确指定，多个活跃执行时必须指定。完成成果直接复用，不重做。\n${JSON.stringify(entries)}`}];
  }
  // Project at the model boundary only. The durable run and human history API
  // retain every path; conclusions and genuinely different summaries are intact.
  async function modelTurn(turn,deliverables=[]) {
    const {changedFiles=[],summary,...result}=turn;
    const files=summarizeAppliedFiles(changedFiles,deliverables);
    const fileInventory=changedFiles.length?{path:await writeFileInventory(path.join(projectRoot,'.task-tree-runs'),{
      schema:'agent-file-inventory/v1',runId:turn.runId,taskId:turn.taskId,changedFiles}),files:changedFiles.length}:undefined;
    return {...result,...(summary&&summary!==turn.task&&summary!==turn.report?{summary}:{}),files,
      ...(fileInventory?{fileInventory}:{})};
  }
  async function tool(name,args={},scope={}) {
    if(name==='agent_list')return {agents:(await list({...scope,...args})).map(modelIndex)};
    if(name==='agent_wait')return wait(args,scope);
    if(name==='agent_read'){
      const detail=args.detail||'status';
      if(detail==='history'){
        const {turns,summary,task,...agent}=await read(args.agentId);
        return {...agent,task,...(summary&&summary!==task?{summary}:{}),turns:await Promise.all(turns.map(turn=>modelTurn(turn)))};
      }
      if(!['status','latest'].includes(detail))throw invalid('detail 必须是 status、latest 或 history');
      let agent, resolvedFromAgentId;
      if(args.execution!==undefined){
        if(!args.execution||typeof args.execution.runId!=='string'||typeof args.execution.taskId!=='string')throw invalid('execution 需要 runId 和 taskId');
        await ready();
        agent=grouped().find(item=>item.turns.some(turn=>turn.runId===args.execution.runId&&turn.taskId===args.execution.taskId));
        if(!agent)throw executionError('AGENT_EXECUTION_NOT_FOUND','本项目找不到该 runId/taskId；请核对实际执行回执。');
        if(agent.agentId!==args.agentId)resolvedFromAgentId=args.agentId;
      }else agent=await find(args.agentId);
      const directoryStatus=modelIndex(agent);
      const selected=selectExecution(agent,args.execution),{task,summary,...status}=selected;
      if(resolvedFromAgentId)status.resolvedFromAgentId=resolvedFromAgentId;
      if(detail==='status')return {...directoryStatus,...modelIndex(selected),error:selected.error,
        ...(resolvedFromAgentId?{resolvedFromAgentId}:{})};
      const run=await loadRun(selected.runId),job=run&&[...run.jobs,...repairJobs(run,{detail:true})].find(job=>job.taskId===selected.taskId);
      if(!job)throw new Error('历史 Agent 的原运行或任务记录缺失');
      return modelTurn({...directoryStatus,...status,task,summary,report:['completed','blocked'].includes(job.status)?(job.output||job.liveOutput||''):(job.liveOutput||job.output||''),changedFiles:job.changedFiles||[]},job.deliverables);
    }
    if(name==='agent_message')return send(args,scope);
    throw new Error(`未知历史 Agent 工具：${name}`);
  }
  // Finite checkpoints are host diagnostics only; the model schema exposes no timer.
  async function wait({targets,waitMs}={},scope={}){
    const {signal}=scope;
    signal?.throwIfAborted();
    if(!Array.isArray(targets)||!targets.length||targets.some(t=>!t||typeof t.agentId!=='string'||!t.agentId
      ||t.afterCursor!==undefined&&typeof t.afterCursor!=='string')
      ||waitMs!==undefined&&(!Number.isInteger(waitMs)||waitMs<0||waitMs>60000))throw invalid('需要 targets（agentId、可选 afterCursor/execution）；waitMs 为0至60000的整数，省略则等真实状态变化');
    await ready();signal?.throwIfAborted();
    targets=await Promise.all(targets.map(async target=>{
      const selected=selectExecution(await find(target.agentId),target.execution);assertOther(selected,scope);
      return {...target,execution:{runId:selected.runId,taskId:selected.taskId}};
    }));
    const snapshot=()=>{
      const agents=grouped();
      return targets.map(target=>{
        const agent=agents.find(a=>a.agentId===target.agentId);
        if(!agent)throw Object.assign(new Error('找不到这个项目中的历史 Agent'),{code:'AGENT_NOT_FOUND',statusCode:404});
        // Exclude token output and updatedAt: streaming/saving must not wake a
        // model round. Continuation identity and delivery state are meaningful.
        const state=executionState(selectExecution(agent,target.execution));
        return {...state,cursor:createHash('sha256').update(JSON.stringify(state)).digest('hex')};
      });
    };
    const initial=snapshot(),baseline=targets.map((t,i)=>t.afterCursor||initial[i].cursor);
    const attention=a=>['completed','failed','blocked','stopped','paused'].includes(a.status)||['delivered','blocked'].includes(a.deliveryStatus)
      ||['accepted','completed','failed','blocked','stopped','paused'].includes(a.runStatus);
    const changed=agents=>agents.filter((a,i)=>a.cursor!==baseline[i]||!targets[i].afterCursor&&attention(a)).map(a=>a.agentId);
    const result=(agents,timedOut)=>({agents,changed:changed(agents),timedOut});
    if(changed(initial).length||waitMs===0||initial.every(attention))return result(initial,changed(initial).length===0&&!initial.every(attention));
    const caller=scope.runId&&scope.taskId?turns.get(keyFor(scope.runId,scope.taskId)):
      scope.threadId?[...turns.values()].find(turn=>turn.threadId===scope.threadId):undefined;
    const callerKey=caller?keyFor(caller.runId,caller.taskId):undefined,callerRevision=caller?.guidanceRevision;
    const dependencies=targets.map(target=>keyFor(target.execution.runId,target.execution.taskId));
    const reachesCaller=(key,seen=new Set())=>{
      if(key===callerKey)return true;
      if(seen.has(key))return false;
      seen.add(key);return [...(waitingOn.get(key)?.values()||[])].flat().some(next=>reachesCaller(next,seen));
    };
    if(callerKey&&dependencies.some(key=>reachesCaller(key)))throw executionError('AGENT_WAIT_CYCLE','检测到执行者相互等待，当前等待未建立。读取已有成果，推进本支可执行工作；不要重复发送同一等待。');
    const token=Symbol();
    if(callerKey){if(!waitingOn.has(callerKey))waitingOn.set(callerKey,new Map());waitingOn.get(callerKey).set(token,dependencies);}
    // Release the parent's host capacity while children do useful work.
    try{return await withSuspendedAgentSlot(()=>new Promise((resolve,reject)=>{
      let timer,finished=false;
      const finish=(error,agents,timedOut=false,reason)=>{
        if(finished)return;finished=true;clearTimeout(timer);waiters.delete(check);signal?.removeEventListener('abort',abort);
        if(error)reject(error);else resolve({...result(agents,timedOut),...(reason?{reason}:{})});
      };
      const check=()=>{try{
        const agents=snapshot();
        if(callerKey&&(turns.get(callerKey)?.pendingGuidance||turns.get(callerKey)?.guidanceRevision!==callerRevision))finish(null,agents,false,'caller-guidance');
        else if(changed(agents).length)finish(null,agents);
      }catch(error){finish(error);}};
      const abort=()=>finish(signal.reason||new Error('Agent wait cancelled'));
      waiters.add(check);signal?.addEventListener('abort',abort,{once:true});
      if(waitMs!==undefined)timer=setTimeout(()=>{try{finish(null,snapshot(),true);}catch(error){finish(error);}},waitMs);
      // Subscribe before checking again so a save during setup cannot be lost.
      if(signal?.aborted)abort();else check();
    }));}finally{
      if(callerKey){const pending=waitingOn.get(callerKey);pending?.delete(token);if(!pending?.size)waitingOn.delete(callerKey);}
    }
  }
  const capture=run=>({id:run.id,status:run.status,error:run.error,createdAt:run.createdAt,updatedAt:run.updatedAt,
    parentExecution:run.parentExecution?{...run.parentExecution}:undefined,
    userMessages:(run.userMessages||[]).map(({id,taskId,clientMessageId,status})=>({id,taskId,clientMessageId,status})),
    peerMessages:(run.peerMessages||[]).map(({id,fromTaskId,toTaskId,status,answerReceivedAt})=>({id,fromTaskId,toTaskId,status,answerReceivedAt})),
    sourceSelection:run.sourceSelection?{...run.sourceSelection}:undefined,
    sourceTree:run.sourceTree?{id:run.sourceTree.id}:undefined,
    reviewRepairs:(run.reviewRepairs||[]).map(job=>Object.fromEntries(['taskId','sourceTaskId','nodeId','title','instruction','status','threadId','error','attempt','startedAt','finishedAt','contextResumed'].map(key=>[key,job[key]]).concat([['output',!!job.output]]))),
    jobs:(run.jobs||[]).map(job=>Object.fromEntries(['agentId','taskId','nodeId','title','instruction','summary','status','contextThreadId','threadId','error','acceptingGuidance','pauseRequested'].map(key=>[key,job[key]]).concat([
      ['output',!!job.output],['splitChildren',job.splitChildren?.slice()],
      ['capacityActivity',job.capacityActivity?{status:job.capacityActivity.status}:undefined],
      ['deliveryActivity',job.deliveryActivity?{status:job.deliveryActivity.status}:undefined]
    ])))});
  async function identify(runId,taskId){await ready();return grouped().find(agent=>agent.turns.some(turn=>turn.runId===runId&&turn.taskId===taskId))?.agentId;}
  async function executionStates(refs){
    await ready();
    return refs.map(({runId,taskId})=>{
      const state=turns.get(keyFor(runId,taskId));
      return {runId,taskId,title:state?.title||'',status:state?.status||'unknown',runStatus:state?.runStatus||''};
    });
  }
  async function continuation(runId,taskId,clientMessageId){
    await ready();
    const turn=[...turns.values()].find(turn=>turn.parentKey===keyFor(runId,taskId)&&turn.parentMessageId===clientMessageId);
    return turn?loadRun(turn.runId):null;
  }
  return {record,capture,list,read,send,context,tool,identify,continuation,executionStates};
}
