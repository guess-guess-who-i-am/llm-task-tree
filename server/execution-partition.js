// LPT groups only independent, indivisible deliverables. Semantic coupling is
// supplied by the planner; it cannot be inferred from paths or item names.
export const RANGE_SCHEMA={type:'object',additionalProperties:false,required:['low','high'],properties:{low:{type:'number',minimum:0},high:{type:'number',minimum:0}}};
const costSchema={type:'object',additionalProperties:false,required:['seconds','tokens'],properties:{seconds:RANGE_SCHEMA,tokens:RANGE_SCHEMA}};
export const PARTITION_SCHEMA={type:'object',additionalProperties:false,required:['items','overheads'],properties:{
  items:{type:'array',minItems:1,description:'互不等待新结果的最终成果；每项恰好一次。真实依赖改用tasks任务图，不在此隐藏。',items:{
    ...costSchema,required:['id','seconds','tokens'],properties:{id:{type:'string',minLength:1},...costSchema.properties,
      together:{type:'string',minLength:1,description:'必须由同一执行者一起完成的强耦合组；共享术语、目录或风格不构成此约束。'}}}},
  overheads:{type:'object',additionalProperties:false,required:['setup','perWorker','finalize'],properties:{
    setup:{...costSchema,description:'分工准备的时间/token，一次'},
    perWorker:{...costSchema,description:'每个实际Worker新增上下文、Hook及分支检查成本；均按相同增量估计，可与兄弟执行重叠'},
    finalize:{...costSchema,description:'所有成果就绪后必需的来源汇总、整合、最终检查及预期修复，一次；能提前执行的阶段用tasks图表示'}
  }}
}};

const plus=(a,b)=>{const c={low:a.low+b.low,high:a.high+b.high};if(!Number.isFinite(c.high)||!Number.isFinite(c.low))throw Error('分组合计超出有限数值范围');return c;};
const zero=()=>({low:0,high:0});
function checkCost(cost){for(const v of [cost.seconds,cost.tokens])if(v.low>v.high)throw Error('分组成本必须low不大于high');}

export function partitionIndependentWork({items,overheads},agents){
  const ids=new Set(),blocks=new Map();
  for(const item of items){
    if(ids.has(item.id))throw Error('工作项id重复: '+item.id);ids.add(item.id);checkCost(item);
    const key=item.together?`together:${item.together}`:`item:${item.id}`;
    if(!blocks.has(key))blocks.set(key,{key,items:[],seconds:zero(),tokens:zero()});
    const block=blocks.get(key);block.items.push(item.id);block.seconds=plus(block.seconds,item.seconds);block.tokens=plus(block.tokens,item.tokens);
  }
  Object.values(overheads).forEach(checkCost);
  const order=[...blocks.values()].sort((a,b)=>b.seconds.high-a.seconds.high||b.seconds.low-a.seconds.low||a.key.localeCompare(b.key));
  const groups=Array.from({length:Math.min(agents,order.length)},(_,i)=>({taskId:`group-${i+1}`,workItemIds:[],seconds:zero(),tokens:zero()}));
  for(const block of order){
    const group=[...groups].sort((a,b)=>a.seconds.high-b.seconds.high||a.seconds.low-b.seconds.low||a.workItemIds.length-b.workItemIds.length||a.taskId.localeCompare(b.taskId))[0];
    group.workItemIds.push(...block.items.sort());group.seconds=plus(group.seconds,block.seconds);group.tokens=plus(group.tokens,block.tokens);
  }
  const tasks=[{id:'setup',...overheads.setup},...groups.map(group=>({id:group.taskId,
    seconds:plus(group.seconds,overheads.perWorker.seconds),tokens:plus(group.tokens,overheads.perWorker.tokens),dependsOn:['setup']})),
    {id:'finalize',...overheads.finalize,dependsOn:groups.map(group=>group.taskId)}];
  return {tasks,groups,method:'LPT',indivisibleWorkLowerBoundSeconds:Math.max(...order.map(b=>b.seconds.high)),
    limitation:'仅对给定工作量估计下的独立成果做最长项优先分组；不是全局最优或实测提速。强耦合组不可拆，真实产物依赖及可提前的检查须用tasks任务图；成本不能省略。分组须转成实际jobs并保留每项要求，不能只执行组名。'};
}
