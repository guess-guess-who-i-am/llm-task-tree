import {validateToolArguments} from './tool-arguments.js';
import {RANGE_SCHEMA,PARTITION_SCHEMA,partitionIndependentWork} from './execution-partition.js';

export const INTEGRATION_HANDOFF_GUIDANCE = '每支交可用功能和适用验证，复用既有环境；新夹具、初始化与适配归能立即开工的功能负责人，只把真实接线留给后继，不将遗漏堆给整合者。共享契约写清行为、状态和失败语义，相关实现者提供公共实现及例子，消费端复用；疑问定向沟通，不加全员握手。验证优先用真实消费端和现有相关用例；排除业务脚本的样式夹具不代表业务可用。可在本地确认的界面修正先合并，再做昂贵构建发布，不逐个微调重建全环境。整合者仍可修真实缺陷；先调相关用例，再跑必要组合。';

// Shared advisory policy. No extra model call, timing gate or tool permission.
// The tested fusion treatment is enabled by the user's explicit adoption.
export const FUSION_METHOD_GUIDANCE = '【融合方法：完整责任与动态剩余工作】接手时直接明确本包最终可用成果、输入、输出接口、必要验证和允许修改范围；负责人对实现及验证一起负责，不只交方案。沿当前目标的最短可用路径先完成真正缺失的功能；与真实结果无关的环境、界面、测试准备可提前并行，只有消费未产生结果的接入步骤等待。执行中读到实际材料、获得新结果或发现新约束改变工作边界时，在同一正常回合重划尚未完成的范围：把可以各自实现并验证的完整功能包交给子Agent，必要接入交明确后继；不额外开规划、监督或协调会话。已完成成果及已有人负责的范围直接复用，不再委派。每次重新分工只描述新增或改变的边界、真实输入路径、结果消费者与完成条件，不复制整段父任务或兄弟上下文；依赖来自实际产物，不能因共享术语或未来需要接线就把当前准备串行化。子Agent遇到新的独立剩余工作同样判断是否值得继续分工；能在相近轮次批量完成的小改动合在一个包，不拆微任务，不设空管理岗，不为了人数或层数递归。不要按工具数量、经过时间、固定人数或固定轮次触发重新规划。判断依据是同等完整质量下是否缩短剩余最长路径，并计入交接、排队、检查、返修成本；不确定时直接利用当前证据推进，不以估算或汇报替代真实交付。';
export const ALLOCATION_GUIDANCE = [
  '优先缩短同等质量下用户等待的最长路径。先合并微任务形成完整工作包：一次小补丁和共同验证即可完成的辅助函数或字段修改即使多文件也合并，不为每个函数或文件启动Agent；独立研究、实现或验证需要各自取得结果时直接分工。多个工作包能各自负责、同时启动且有用户价值或是必要准备，当前轮直接启动分工；不要为决定是否分工再发起规划模型请求，不要等自己逐项调查完才派发。',
  '沿实际输入输出分边界：不同独立来源、独立平台、独立模块和独立假设可以分别取得成果，不因共用模板或主题就捆给同一个人。已知有多项这类工作就直接派出各自负责人，人数随就绪工作增长，不设固定人数或轮次。先派已明确的工作，未知边界只做必要调查；用新证据继续展开剩余工作，不要求一次把全项目规划完。',
  '子Agent先合并微任务形成工作包，再检查本包是否仍包含多个独立来源或完整成果；有就立即继续分工，不以自己也能串行完成或尚未证明提速为由吞下全部工作。只委派尚未完成且无人负责的范围，已知工作包直接派发，不创建只负责再分组的中间层。部分委派可用task_tree_delegate_work把一项独立成果交给助手，父Agent在原会话继续retained范围；只有task_tree_split_work全部交棒才结束父会话，必要接入明确交给后继；已有成果由宿主保存。',
  '公共接口、公共入口和共享文件由唯一明确负责人修改；其他分支用独立文件或明确不重叠范围交付，通过已有通信工具定向对齐接口。共享字段、术语、风格本身不构成依赖。只有确实消费尚未产生结果的步骤才等待，用inputPaths对应上游deliverables，非文件关系填写dependencyReason；可提前准备的实现和验证立即并行。父级约定继续生效，兄弟工作不重复。',
  INTEGRATION_HANDOFF_GUIDANCE,
  '单人继续用于只有一个实质交付、真实纯串行链或一次批量操作即可完成的小改动。不要为了人数拆微任务；增加Agent不缩短最长依赖路径且没有独立工作可承担时不再增加。用户优先速度且允许更多token时，以交付速度选择，不用猜测token成本或比较模型轮数作为分工准入条件；不要求先调用比较器或证明精确净收益。',
  '每支负责实际成果及适用验证；最终接口接入有唯一负责人，宿主统一整合并做一次最终检查，问题回实际执行者。先保证所有方案交付相同目标和验收，再比较真实重叠、完整墙钟、返修和token的帕累托取舍；把工作总量、推理难度、可并行性分开。不能把每项独立生成的耗时相加冒充单人基线，实测与自估分开；这些是事后评价方法，不是开工前手续。20是执行中Agent资源上限，超出者排队，不是目标人数或网关容量；不限制任务时长或工具次数。',
  FUSION_METHOD_GUIDANCE
].join('\n');

const rangeSchema=RANGE_SCHEMA;
const taskSchema={type:'object',additionalProperties:false,required:['id','seconds','tokens'],properties:{id:{type:'string',minLength:1},seconds:rangeSchema,tokens:rangeSchema,dependsOn:{type:'array',items:{type:'string',minLength:1}}}};
export const COMPARE_EXECUTION_TOOL={type:'function',function:{name:'task_tree_compare_execution',strict:false,
  description:'本地比较完整方案及分组，不调用模型或启动Agent。候选用tasks表示真实依赖图，或用partition为独立成果按工作量分组（二选一），含全部上下文、检查、整合、修复成本。返回分组、关键路径及时间/token帕累托取舍。必须有tasks形式的1人整体基线。估计非实测，不证明质量或最佳人数。',
  parameters:{type:'object',additionalProperties:false,required:['basis','candidates'],properties:{
    basis:{type:'string',minLength:1,description:'各方案估计/实测的依据、共同交付与验收要求、未知项；不能编造实测'},
    candidates:{type:'array',minItems:1,items:{type:'object',additionalProperties:false,required:['id','agents','readiness'],properties:{
      id:{type:'string',minLength:1},agents:{type:'integer',minimum:1,maximum:20,description:'本方案同时占用Agent的任务槽位；同人数可有不同拆分'},
      tasks:{type:'array',minItems:1,items:taskSchema},partition:PARTITION_SCHEMA,
      readiness:{type:'string',enum:['ready','missing-inputs','missing-tests'],description:'输入/测试环境可用性；不是质量分或成功概率'}
    }}},
    maxConcurrent:{type:'integer',minimum:1,maximum:20,description:'已知实际可用的并发槽位；省略表示网关容量未知'},
    maxTokens:{type:'number',minimum:0,description:'仅用户给定预算时传入，不设任意固定门槛'}
  }}}};

function finite(value,label){if(!Number.isFinite(value))throw Error(label+': 合计超出有限数值范围');return value;}
function range(value,label){if(!Number.isFinite(value.low)||!Number.isFinite(value.high)||value.low>value.high)throw Error(`${label}: 必须为有限且low不大于high的区间`);}

function evaluate(candidate,capacity){
  const {tasks}=candidate,byId=new Map(tasks.map(t=>[t.id,t]));
  if(byId.size!==tasks.length)throw Error('任务id重复: '+candidate.id);
  const successors=new Map(tasks.map(t=>[t.id,[]]));
  for(const t of tasks){range(t.seconds,t.id+' seconds');range(t.tokens,t.id+' tokens');for(const d of t.dependsOn||[]){if(!byId.has(d))throw Error('未知依赖: '+d);successors.get(d).push(t.id);}}
  const visiting=new Set(),rank=new Map();
  function critical(id){if(visiting.has(id))throw Error('任务依赖成环');if(rank.has(id))return rank.get(id);visiting.add(id);
    const r=finite(byId.get(id).seconds.high+Math.max(0,...successors.get(id).map(critical)),'依赖路径耗时');visiting.delete(id);rank.set(id,r);return r;}
  for(const t of tasks)critical(t.id);
  // Pessimistic downstream-work priority is an explicit scheduling heuristic,
  // not a distributional mean or a claim about the production scheduler.
  const order=[...tasks].sort((a,b)=>rank.get(b.id)-rank.get(a.id)||a.id.localeCompare(b.id));
  const width=Math.min(candidate.agents,capacity??candidate.agents,tasks.length),done=new Set(),running=[],pending=new Set(byId.keys());
  const lanes=Array(width).fill(null),resourceEdges=new Map(),schedule=[];let at=0;
  while(pending.size||running.length){
    for(const t of order){if(running.length>=width)break;if(!pending.has(t.id)||(t.dependsOn||[]).some(d=>!done.has(d)))continue;
      const slot=lanes.findIndex((_,i)=>!running.some(r=>r.slot===i));
      if(lanes[slot])resourceEdges.set(t.id,lanes[slot]);lanes[slot]=t.id;
      pending.delete(t.id);const end=finite(at+t.seconds.high,'排程耗时');running.push({id:t.id,end,slot});schedule.push({id:t.id,slot,startSeconds:at,endSeconds:end});}
    at=Math.min(...running.map(t=>t.end));
    for(let i=running.length-1;i>=0;i--)if(running[i].end===at){done.add(running[i].id);running.splice(i,1);}
  }
  // Freeze resource order, then replay lower durations. Independently rescheduling
  // endpoints can suffer scheduling anomalies and yield a false interval.
  const lowEnds=new Map();
  for(const item of schedule){const t=byId.get(item.id),predecessors=[...(t.dependsOn||[])];if(resourceEdges.has(t.id))predecessors.push(resourceEdges.get(t.id));
    lowEnds.set(t.id,Math.max(0,...predecessors.map(id=>lowEnds.get(id)))+t.seconds.low);}
  const tokens={low:tasks.reduce((s,t)=>s+t.tokens.low,0),high:tasks.reduce((s,t)=>s+t.tokens.high,0)};
  range(tokens,'合计token');
  const lowSpans=new Map();
  function lowSpan(id){if(lowSpans.has(id))return lowSpans.get(id);const t=byId.get(id);const n=finite(t.seconds.low+Math.max(0,...(t.dependsOn||[]).map(lowSpan)),'依赖路径耗时');lowSpans.set(id,n);return n;}
  for(const t of tasks)lowSpan(t.id);
  const criticalPath=[];let next=order[0];
  while(next){criticalPath.push(next.id);next=successors.get(next.id).map(id=>byId.get(id)).sort((a,b)=>rank.get(b.id)-rank.get(a.id)||a.id.localeCompare(b.id))[0];}
  return {id:candidate.id,agents:candidate.agents,effectiveConcurrency:width,seconds:{low:Math.max(...lowEnds.values()),high:at},tokens,schedule,
    criticalPath,dependencySpanSeconds:{low:Math.max(...lowSpans.values()),high:rank.get(order[0].id)}};
}

export function compareExecutionPlans(input){
  validateToolArguments(COMPARE_EXECUTION_TOOL.function.parameters,input);
  if(!input.candidates.some(c=>c.agents===1&&c.tasks&&!c.partition))throw Error('必须包含tasks形式的1人整体完成基线，不能将多人拆法串行冒充');
  if(new Set(input.candidates.map(c=>c.id)).size!==input.candidates.length)throw Error('候选id重复');
  const results=input.candidates.map(c=>{
    if(Boolean(c.tasks)===Boolean(c.partition))throw Error('tasks与partition必须二选一: '+c.id);
    const partition=c.partition?partitionIndependentWork(c.partition,c.agents):null;
    const value=evaluate(partition?{...c,tasks:partition.tasks,agents:partition.groups.length}:c,input.maxConcurrent),withinBudget=input.maxTokens===undefined||value.tokens.high<=input.maxTokens;
    if(partition){const {tasks,...details}=partition;value.partition=details;value.requestedAgents=c.agents;}
    return {...value,eligible:c.readiness==='ready'&&withinBudget,exclusion:c.readiness!=='ready'?c.readiness:!withinBudget?'估计token情景上界超过用户预算':null};});
  const eligible=results.filter(r=>r.eligible);
  const dominates=(a,b)=>a.seconds.high<=b.seconds.low&&a.tokens.high<=b.tokens.low&&(a.seconds.high<b.seconds.low||a.tokens.high<b.tokens.low);
  return {ok:true,basis:input.basis,candidates:results,capacityKnown:input.maxConcurrent!==undefined,
    paretoPlanIds:eligible.filter(r=>!eligible.some(other=>other!==r&&dominates(other,r))).map(r=>r.id),
    conditionalFastestPlanIds:eligible.filter(r=>eligible.every(other=>other===r||r.seconds.high<=other.seconds.low)).map(r=>r.id),
    limitation:'这是按输入区间与固定资源顺序得到的条件情景，不是统计置信区间、质量验证或最优人数推荐。网关容量未提供时未知；任务耗时必须反映各方案实际吞吐与返修。缺少验收或遗漏任务会使比较无效；无用户权重不把时间和token折成唯一分数。'};
}
