import test from 'node:test';
import assert from 'node:assert/strict';
import {strategyInstruction,observedStrategy,experimentPrompt} from './benchmark-delegation-strategies.mjs';
const specs=Array.from({length:8},(_,i)=>`lib/part${i}.mjs INTERFACE_${i}`);
test('controlled flat and recursive conditions carry every exact module contract once',()=>{
  for(const strategy of ['flat','recursive','planned2','planned4']){
    const prompt=strategyInstruction(specs,strategy);
    for(let i=0;i<8;i++)assert.equal(prompt.split(`INTERFACE_${i}`).length-1,1);
    assert.match(prompt,/不重做父任务/);assert.match(prompt,/不改变接口/);
  }
  assert.match(strategyInstruction(specs,'recursive'),/task_tree_split_work/);
  assert.match(strategyInstruction(specs,'single'),/不调用task_tree_plan_execute/);
  assert.match(strategyInstruction(specs,'automatic'),/不预设人数/);
  assert.throws(()=>strategyInstruction(specs,'unknown'));
  for(const strategy of ['single','flat','recursive','automatic','planned2','planned4'])
    for(let i=0;i<8;i++)assert.equal(experimentPrompt(specs,strategy).split(`INTERFACE_${i}`).length-1,1,
      'all conditions receive each source interface once, without extra parent copies');
});
test('worker counts distinguish delegated parents, actual leaves and source summary',()=>{
  const jobs=[{taskId:'g',splitChildren:['g.a','g.b']},{taskId:'g.a',parentTaskId:'g'},{taskId:'g.b',parentTaskId:'g'},{taskId:'summary',deliveryRole:'source-tree-summary'}];
  assert.deepEqual(observedStrategy(null,{jobs}),{allBusinessJobs:3,leaves:2,delegated:1,maxDepth:2});
  assert.deepEqual(observedStrategy({},null),{allBusinessJobs:1,leaves:1,delegated:0,maxDepth:1});
});


test('controlled allocation does not forbid the production business-summary owner',()=>{
 const text=strategyInstruction(specs,'planned2');
 assert.doesNotMatch(text,/不另开报工或汇总Agent/);
 assert.match(text,/业务树综合结论保留并计入端到端成本/);
});
