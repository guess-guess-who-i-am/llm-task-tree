import test from 'node:test';
import assert from 'node:assert/strict';
import {buildBranchInputContext,buildWorkerPrompt,canWorkerSplit} from './codex-coordinator.js';

test('branch startup keeps goal anchors but leaves unrelated tree bodies on demand',()=>{
  const nodes=[{id:'ROOT',title:'目标',fields:{Problem:'保留全部用户约束',Approach:'沿用既有方法边界',CurrentResult:'ROOT_RESULT_ON_DEMAND'}},
    {id:'STAGE',title:'阶段',fields:{Metrics:'真实交付'}},
    {id:'OWN',title:'本支',fields:{Problem:'完成自己的范围',NextIdea:'STALE_NEXT_IDEA',Notes:'PRIVATE_NOTES_ON_DEMAND'}},
    ...Array.from({length:80},(_,i)=>({id:`OTHER${i}`,title:`其他${i}`,fields:{CurrentResult:'UNRELATED_BODY_'+i+'背景'.repeat(40)}}))];
  const before=JSON.stringify(nodes);
  const context=buildBranchInputContext({nodeId:'OWN'},{goal:{stageNodeId:'STAGE',root:'保留目标'},
    treeSummary:{schema:'task-tree-summary/v1',treeId:'method',treePath:'task-tree.md',nodes,edges:[]}});
  assert.match(context,/保留全部用户约束/);assert.match(context,/真实交付/);assert.match(context,/完成自己的范围/);
  assert.match(context,/沿用既有方法边界/);
  assert.doesNotMatch(context,/UNRELATED_BODY_|ROOT_RESULT_ON_DEMAND|STALE_NEXT_IDEA|PRIVATE_NOTES_ON_DEMAND/);
  assert.equal(JSON.stringify(nodes),before,'the semantic projection must not strip authoritative node fields');
  assert.match(context,/task_tree_summary/,'the omitted map remains discoverable rather than lost');
});

test('a shared root stage and branch keep one exact goal anchor without replaying execution plans',()=>{
  const context=buildBranchInputContext({nodeId:'ROOT'},{goal:{stageNodeId:'ROOT'},treeSummary:{
    schema:'task-tree-summary/v1',treeId:'method',treePath:'task-tree.md',edges:[],nodes:[
      {id:'ROOT',title:'共同锚点',fields:{Problem:'唯一原始目标',Approach:'既有方法',Metrics:'既有完成条件',NextIdea:'STALE_EXECUTION_PLAN'}}
    ]}});
  for(const fact of ['唯一原始目标','既有方法','既有完成条件'])
    assert.equal(context.split(fact).length-1,1,'overlapping role anchors are included once');
  assert.doesNotMatch(context,/STALE_EXECUTION_PLAN/);
});

test('finished branches cannot spawn more work while unfinished descendants retain recursion',()=>{
  const root={taskId:'root',nodeId:'ROOT',instruction:'独立交付',writeSet:[]};
  const child={...root,taskId:'root.child',parentTaskId:'root'};
  assert.equal(canWorkerSplit(child,[root,child]),true);
  assert.equal(canWorkerSplit({...child,status:'completed'},[root,child]),false);
  assert.equal(canWorkerSplit({...child,status:'failed'},[root,child]),false);
  const prompt=buildWorkerPrompt(child,'',[root,child]);
  assert.doesNotMatch(prompt,/不限制拆分层数/);
  assert.match(prompt,/20/);
  assert.match(prompt,/token/);
});
