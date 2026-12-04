import test from 'node:test';
import assert from 'node:assert/strict';
import {buildBranchInputContext,buildWorkerPrompt,canWorkerSplit} from './codex-coordinator.js';

test('branch startup keeps goal anchors but leaves unrelated tree bodies on demand',()=>{
  const nodes=[{id:'ROOT',title:'目标',fields:{Problem:'保留全部用户约束'}},
    {id:'STAGE',title:'阶段',fields:{Metrics:'真实交付'}},
    {id:'OWN',title:'本支',fields:{Problem:'完成自己的范围'}},
    ...Array.from({length:80},(_,i)=>({id:`OTHER${i}`,title:`其他${i}`,fields:{CurrentResult:'UNRELATED_BODY_'+i+'背景'.repeat(40)}}))];
  const context=buildBranchInputContext({nodeId:'OWN'},{goal:{stageNodeId:'STAGE',root:'保留目标'},
    treeSummary:{schema:'task-tree-summary/v1',treeId:'method',treePath:'task-tree.md',nodes,edges:[]}});
  assert.match(context,/保留全部用户约束/);assert.match(context,/真实交付/);assert.match(context,/完成自己的范围/);
  assert.doesNotMatch(context,/UNRELATED_BODY_/);
  assert.match(context,/task_tree_summary/,'the omitted map remains discoverable rather than lost');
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
