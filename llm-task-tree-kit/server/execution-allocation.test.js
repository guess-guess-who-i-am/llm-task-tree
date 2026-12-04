import test from 'node:test';
import assert from 'node:assert/strict';
import {compareExecutionPlans,COMPARE_EXECUTION_TOOL,ALLOCATION_GUIDANCE} from './execution-allocation.js';
const r=n=>({low:n,high:n});
const job=(id,seconds,tokens=100,dependsOn=[])=>({id,seconds:r(seconds),tokens:r(tokens),dependsOn});
const plan=(id,agents,tasks,readiness='ready')=>({id,agents,tasks,readiness});
const compare=(candidates,extra={})=>compareExecutionPlans({basis:'可重复反例；数字是假设，不是实测',candidates,...extra});
test('single baseline is a whole delivery, not serial execution of the multi-agent decomposition',()=>{
  const x=compare([plan('whole',1,[job('solve',10,90)]),plan('split',2,[job('a',10),job('b',10),job('review',25,100,['a','b'])])]);
  assert.deepEqual(x.conditionalFastestPlanIds,['whole']);assert.deepEqual(x.paretoPlanIds,['whole']);assert.equal(x.candidates[0].seconds.high,10);
});
test('multi-agent reasoning can consume fewer tokens: no forced common base cost',()=>{
  const x=compare([plan('whole',1,[job('solve',100,1000)]),plan('split',2,[job('a',30,100),job('b',30,100),job('check',10,50,['a','b'])])]);
  assert.equal(x.candidates[1].tokens.high,250);assert.deepEqual(x.paretoPlanIds,['split']);assert.deepEqual(x.conditionalFastestPlanIds,['split']);
});
test('different decompositions with the same headcount are distinct candidates',()=>{
  const x=compare([plan('single',1,[job('whole',100)]),plan('balanced',2,[job('a',40),job('b',40)]),plan('skewed',2,[job('a',95),job('b',5)])]);assert.deepEqual(x.conditionalFastestPlanIds,['balanced']);
});
test('planning, integration, review and repair are causal jobs rather than one additive tail',()=>{
  const x=compare([plan('single',1,[job('whole',200)]),plan('pipeline',2,[job('plan',10),job('a',10,100,['plan']),job('b',100,100,['plan']),job('check-a',20,100,['a']),job('merge',5,100,['check-a','b'])])]);
  const c=x.candidates[1];assert.equal(c.seconds.high,115);assert.equal(c.schedule.find(t=>t.id==='check-a').startSeconds,20);
});
test('serial critical path does not speed up with more agents',()=>{
  const x=compare([plan('single',1,[job('whole',100)]),plan('serial',4,[job('a',50),job('b',50,100,['a']),job('check',10,100,['b'])])]);assert.deepEqual(x.conditionalFastestPlanIds,['single']);
});
test('explicit gateway capacity can remove a splitting advantage',()=>{
  const x=compare([plan('single',1,[job('whole',90)]),plan('split',2,[job('a',50),job('b',50)])],{maxConcurrent:1});assert.deepEqual(x.conditionalFastestPlanIds,['single']);assert.equal(x.candidates[1].effectiveConcurrency,1);
});
test('unknown gateway capacity remains explicitly unknown, not a measured capacity of twenty',()=>{
  const x=compare([plan('single',1,[job('whole',90)]),plan('split',2,[job('a',50),job('b',50)])]);assert.equal(x.capacityKnown,false);assert.match(x.limitation,/网关/);assert.equal(x.recommendedAgents,undefined);assert.equal(x.fastestEstimateAgents,undefined);
});
test('readiness is input/test availability, never a fabricated success probability',()=>{
  const x=compare([plan('single',1,[job('whole',90)]),plan('split',2,[job('a',5)],'missing-tests')]);assert.equal(x.candidates[1].eligible,false);assert.match(x.limitation,/质量/);
});
test('budget may exclude a candidate but a speed-token tradeoff has no universal winner',()=>{
  const cs=[plan('single',1,[job('whole',90,100)]),plan('split',2,[job('a',10,100),job('b',10,100)])];assert.deepEqual(compare(cs).paretoPlanIds,['single','split']);const x=compare(cs,{maxTokens:150});assert.equal(x.candidates[1].eligible,false);assert.deepEqual(x.conditionalFastestPlanIds,['single']);
});
test('overlapping estimates cannot produce a certain fastest plan; exact ties stay ties',()=>{
  const x=compare([plan('single',1,[{...job('whole',10),seconds:{low:10,high:100}}]),plan('split',2,[job('a',50)])]);assert.deepEqual(x.conditionalFastestPlanIds,[]);assert.deepEqual(compare([plan('single',1,[job('a',10)]),plan('split',2,[job('a',10)])]).conditionalFastestPlanIds,['single','split']);
});
test('fixed resource order is replayed at both endpoints, preserving a monotone scenario envelope',()=>{
  const x=compare([plan('single',1,[job('whole',100)]),plan('split',2,[{...job('a',10),seconds:{low:0,high:10}},job('b',12),job('c',2,100,['a'])])]);const c=x.candidates[1];assert.ok(c.seconds.low<=c.seconds.high);assert.equal(c.schedule.length,3);
});
test('zero-duration tasks and ineligible plans terminate without a false recommendation',()=>{
  const x=compare([plan('single',1,[job('a',0),job('b',0,0,['a'])],'missing-inputs')]);assert.equal(x.candidates[0].seconds.high,0);assert.deepEqual(x.conditionalFastestPlanIds,[]);
});
test('reject obsolete shared-task schema, missing baseline, cycles, duplicate ids, bad ranges and infinities',()=>{
  assert.throws(()=>compareExecutionPlans({basis:'old',tasks:[job('a',1)],candidates:[]}));assert.throws(()=>compare([plan('split',2,[job('a',1)])]),/1人/);
  for(const tasks of [[job('a',1),job('a',2)],[job('a',1,1,['missing'])],[job('a',1,1,['b']),job('b',1,1,['a'])],[{...job('a',1),seconds:{low:2,high:1}}],[job('a',Infinity)],[job('a',1e308),job('b',1e308,100,['a'])]])assert.throws(()=>compare([plan('single',1,tasks)]));
  assert.throws(()=>compare([plan('single',1,[job('a',1)]),plan('single',2,[job('b',1)])]),/重复/);assert.throws(()=>compare([plan('single',21,[job('a',1)])]),/20/);
});
test('all roles retain delivery-cost policy without requiring a comparator or extra routing call',()=>{
  assert.match(ALLOCATION_GUIDANCE,/先保证所有方案交付相同目标和验收/);
  assert.match(ALLOCATION_GUIDANCE,/帕累托/);assert.match(ALLOCATION_GUIDANCE,/实测/);
  assert.match(ALLOCATION_GUIDANCE,/不要求先调用比较器/);
  assert.equal(COMPARE_EXECUTION_TOOL.function.name,'task_tree_compare_execution');
});

const cost=(seconds,tokens=0)=>({seconds:r(seconds),tokens:r(tokens)});
const partition=(id,agents,items,overheads={setup:cost(0),perWorker:cost(0),finalize:cost(0)})=>({
  id,agents,readiness:'ready',partition:{items,overheads}
});
const item=(id,seconds,tokens=100,together)=>({id,...cost(seconds,tokens),...(together?{together}:{})});
test('partition independent deliverables by estimated work, not alternating item count',()=>{
  // Alternating produces 80/20. The same two workers can deliver 50/50.
  const x=compare([plan('whole',1,[job('solve',100,400)]),partition('balanced',2,[
    item('large-a',40),item('small-a',10),item('large-b',40),item('small-b',10)
  ])]);
  const c=x.candidates[1];
  assert.equal(c.seconds.high,50);
  assert.deepEqual(c.partition.groups.map(g=>g.workItemIds),[['large-a','small-a'],['large-b','small-b']]);
  assert.deepEqual(c.partition.groups.flatMap(g=>g.workItemIds).sort(),['large-a','large-b','small-a','small-b']);
  assert.equal(c.tokens.high,400);
});
test('cohesive results stay together, while shared terminology alone does not create dependencies',()=>{
  const c=compare([plan('whole',1,[job('solve',100)]),partition('coupled',2,[
    item('interface',30,100,'implementation'),item('implementation',30,100,'implementation'),item('independent',20)
  ])]).candidates[1];
  assert.equal(c.partition.groups.length,2);
  assert.deepEqual(c.partition.groups[0].workItemIds,['implementation','interface']);
  assert.equal(c.seconds.high,60);
  assert.equal(c.partition.indivisibleWorkLowerBoundSeconds,60);
});
test('partition costs include setup once, each real worker once, and delivery tail once',()=>{
  const overheads={setup:cost(10,30),perWorker:cost(5,50),finalize:cost(20,40)};
  const x=compare([plan('whole',1,[job('solve',70,400)]),partition('two',2,[item('a',20,100),item('b',20,100)],overheads),
    partition('four-requested',4,[item('a',20,100),item('b',20,100)],overheads)]);
  const c=x.candidates[1];assert.equal(c.seconds.high,55);assert.equal(c.tokens.high,370);
  assert.equal(c.partition.groups.length,2);
  assert.equal(x.candidates[2].partition.groups.length,2,'no empty workers invented');
  assert.equal(x.candidates[2].tokens.high,370);
  assert.equal(compare([plan('whole',1,[job('solve',70,400)]),
    partition('two',2,[item('a',20,100),item('b',20,100)],overheads)],{maxConcurrent:1}).candidates[1].seconds.high,80);
});
test('coordinator, checker and summary overhead can make tiny partitions dominated',()=>{
  const x=compare([plan('whole',1,[job('solve',10,100)]),partition('split',2,[item('a',5),item('b',5)],
    {setup:cost(10,100),perWorker:cost(5,100),finalize:cost(20,100)})]);
  assert.deepEqual(x.paretoPlanIds,['whole']);
});
test('partitioning uses pessimistic work and retains uncertainty rather than claiming measured speed',()=>{
  const c=compare([plan('whole',1,[job('solve',100)]),partition('split',2,[
    {...item('a',40),seconds:{low:5,high:40}},item('b',10),item('c',30)
  ])]).candidates[1];
  assert.ok(c.seconds.low<=c.seconds.high);assert.equal(c.partition.method,'LPT');
  assert.match(c.partition.limitation,/独立/);
});
test('reject missing graphs, ambiguous graphs, duplicate work, hidden dependencies and partition-only fake single baseline',()=>{
  assert.equal(COMPARE_EXECUTION_TOOL.function.strict,false,'Responses-compatible gateways must preserve optional mutually exclusive fields');
  const baseline=plan('whole',1,[job('solve',10)]);
  assert.throws(()=>compare([baseline,{...partition('bad',2,[item('a',1)]),tasks:[job('b',1)]}]),/二选一/);
  assert.throws(()=>compare([baseline,{id:'empty',agents:2,readiness:'ready'}]),/二选一/);
  assert.throws(()=>compare([baseline,partition('bad',2,[item('a',1),item('a',2)])]),/重复/);
  assert.throws(()=>compare([baseline,partition('bad',2,[{...item('a',1),dependsOn:['b']},item('b',1)])]),/dependsOn/);
  assert.throws(()=>compare([partition('fake-single',1,[item('a',1)])]),/整体/);
});
test('critical path identifies the delivery tail instead of only blaming branch imbalance',()=>{
  const c=compare([plan('whole',1,[job('solve',100)]),plan('split',2,[
    job('a',20),job('b',30),job('source-summary',60,100,['a','b']),job('review',40,100,['source-summary'])
  ])]).candidates[1];
  assert.deepEqual(c.criticalPath,['b','source-summary','review']);
  assert.equal(c.dependencySpanSeconds.high,130);
});

test('independent product preparation overlaps model work while final integration waits for real outputs',()=>{
  const result=compare([
    plan('whole',1,[job('whole-delivery',125,500)]),
    plan('deferred-delivery',4,[job('model-output',60),job('all-product-work',65,400,['model-output'])]),
    plan('prepare-then-integrate',4,[
      job('model-output',60),job('interface-and-ui',20),job('contract-tests',20),job('deployment-preparation',10),
      job('real-integration',15,100,['model-output','interface-and-ui','contract-tests','deployment-preparation'])
    ])
  ]);
  const deferred=result.candidates[1],prepared=result.candidates[2];
  assert.equal(deferred.seconds.high,125);
  assert.equal(prepared.seconds.high,75);
  const schedule=new Map(prepared.schedule.map(item=>[item.id,item]));
  for(const id of ['interface-and-ui','contract-tests','deployment-preparation'])
    assert.equal(schedule.get(id).startSeconds,0,'preparation uses the established contract without waiting for model content');
  assert.equal(schedule.get('real-integration').startSeconds,schedule.get('model-output').endSeconds,
    'the integrated business result still consumes the actual model output');
  assert.equal(prepared.tokens.high,deferred.tokens.high,'the example changes dependency placement, not the counted workload');
  assert.deepEqual(result.conditionalFastestPlanIds,['prepare-then-integrate']);
});

test('allocation batches patch-sized helpers while immediately delegating substantive packages',()=>{
  const [first]=ALLOCATION_GUIDANCE.split('\n');
  assert.match(first,/先.*合并微任务.*工作包/);
  assert.match(first,/一次小补丁.*共同验证/);
  assert.match(first,/辅助函数.*字段修改.*即使多文件.*合并/);
  assert.match(first,/不为每个函数或文件.*Agent/);
  assert.ok(first.indexOf('合并微任务')<first.indexOf('当前轮直接启动分工'));
  assert.match(first,/工作包.*各自负责.*同时启动.*用户价值或是必要准备.*当前轮直接启动分工/);
});

test('recursive workers delegate unowned substantive work without another planner call',()=>{
  const recursive=ALLOCATION_GUIDANCE.split('\n').find(line=>line.startsWith('子Agent'));
  assert.match(recursive,/先.*合并微任务.*工作包/);
  assert.match(recursive,/多个独立来源或完整成果.*立即继续分工/);
  assert.match(recursive,/尚未完成且无人负责/);
  assert.match(ALLOCATION_GUIDANCE,/不要求先调用比较器/);
  assert.match(ALLOCATION_GUIDANCE,/不要为决定是否分工再发起规划模型请求/);
  assert.match(ALLOCATION_GUIDANCE,/不设固定人数或轮次/);
  assert.match(ALLOCATION_GUIDANCE,/不限制任务时长或工具次数/);
});

test('empirical comparison remains separate from dispatch permission',()=>{
 assert.match(ALLOCATION_GUIDANCE,/不能把每项独立生成的耗时相加冒充单人基线/);
 assert.match(ALLOCATION_GUIDANCE,/事后评价方法，不是开工前手续/);
 assert.match(ALLOCATION_GUIDANCE,/工作总量、推理难度、可并行性分开/);
 assert.match(ALLOCATION_GUIDANCE,/增加Agent不缩短最长依赖路径/);
 assert.match(ALLOCATION_GUIDANCE,/20是执行中Agent资源上限/);
});
