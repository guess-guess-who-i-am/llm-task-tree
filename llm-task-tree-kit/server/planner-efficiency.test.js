import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createParallelCodexCoordinator,buildPlannerPrompt,buildBranchPlannerPrompt,buildBranchInputContext} from './codex-coordinator.js';
import {buildTreeSummary} from './tree-context.js';

const tree=`# LLM Task Graph
## ROOT - 根目标
- Problem: 保留用户目标
## N1 - 分支一
- Problem: 完成真实交付
- CurrentResult: UNIQUE_CURRENT_FACT
- NextIdea: 继续实现
## N2 - 分支二
- Problem: OTHER_BRANCH_DETAIL
# GraphState
- Current: N1
- Next: N1
# Edges
`;

// The first model turn is deliberately held, rather than relying on relative
// model durations. Failure still releases it so the test cannot leak work.
test('independent planners enter fresh model turns before either finishes', {timeout:10000}, async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'planner-overlap-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await promisify(execFile)('git',['init','-q'],{cwd:root});
  let release,entered;
  const hold=new Promise(r=>release=r),both=new Promise(r=>entered=r),calls=[];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=calls.length+1;
    calls.push({threadId:options.threadId,fresh:options.forceNewThread,start:performance.now()});
    if(id===2)entered();
    await options.onAccepted?.({threadId:`planner-${id}`,turnId:`turn-${id}`});
    await hold;
    calls[id-1].end=performance.now();
    throw new Error(`fixture-planner-exit-${id}`);
  }});
  const runs=await Promise.all([coordinator.plan({nodeId:'N1',objective:'完成分支一'}),coordinator.plan({nodeId:'N2',objective:'完成分支二'})]);
  let timer;
  try {
    const overlapped=await Promise.race([both.then(()=>true),new Promise(r=>timer=setTimeout(()=>r(false),1500))]);
    assert.equal(overlapped,true,'an unrelated fresh planner must not queue behind the held model turn');
  } finally {clearTimeout(timer);release();await coordinator.drain();}
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>c.threadId===''&&c.fresh));
  assert.ok(calls[1].start<calls[0].end);
  for(const run of runs){const done=await coordinator.get(run.id);assert.equal(done.status,'failed');assert.match(done.error,/fixture-planner-exit/);}
});

test('planner includes focused facts once; workers receive a directory with exact read routes',()=>{
  const summary=buildTreeSummary(tree),before=JSON.stringify(summary);
  const prompt=buildPlannerPrompt(tree,'本轮目标',[],summary);
  assert.equal(prompt.split('UNIQUE_CURRENT_FACT').length-1,1,'duplicate focused state wastes every subsequent request');
  const worker=buildBranchInputContext({nodeId:'N1'},{markdown:tree,treeSummary:summary,goal:{root:'保留用户目标',stageNodeId:'N1',stage:'当前阶段',immediate:'本轮目标',success:'实际成功条件'}});
  assert.doesNotMatch(worker,/UNIQUE_CURRENT_FACT|OTHER_BRANCH_DETAIL/);
  assert.match(worker,/N1/);assert.match(worker,/task_tree_node/);
  assert.match(worker,/实际成功条件/);assert.match(worker,/保留用户目标/);
  assert.equal(JSON.stringify(summary),before,'directory projection never destroys authoritative facts');
  assert.equal(summary.nodes.find(n=>n.id==='N1').fields.CurrentResult,'UNIQUE_CURRENT_FACT');
});

test('worker navigation does not grow with unrelated tree branches',()=>{
  const summary=buildTreeSummary(tree);
  for(let i=0;i<500;i++)summary.nodes.push({id:`UNRELATED_${i}`,title:`无关分支${i}`,fields:{CurrentResult:'不属于当前任务'}});
  const prompt=buildBranchInputContext({nodeId:'N1'},{markdown:tree,treeSummary:summary,goal:{stageNodeId:'N1'}});
  assert.doesNotMatch(prompt,/UNRELATED_/, 'workers can read the full map on demand rather than replay every branch directory');
  assert.match(prompt,/task_tree_summary/);
  assert.equal(summary.nodes.length,503);
});

test('overlapping planners retain distinct branch trees and deliver both real Git runs', {timeout:30000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'planner-integration-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'task-tree.md'),tree);
  await promisify(execFile)('git',['init','-q'],{cwd:root});
  let planners=0,release;
  const both=new Promise(r=>release=r);
  t.after(()=>release());
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    if(options.prompt.includes('Automatic Parallel Planner')){
      const id=++planners;if(id===2)release();await both;
      const taskId=`analysis-${id}`,nodeId=id===1?'N1':'N2';
      await options.onAccepted?.({threadId:`planner-${id}`,turnId:`turn-${id}`});
      return {status:'completed',threadId:`planner-${id}`,output:JSON.stringify({summary:'独立分析',coverage:[{goal:'交付分析',taskIds:[taskId]}],jobs:[{taskId,nodeId,title:'独立结论',instruction:`只读分析${nodeId}的当前状态并交付结论`,writeSet:[],dependsOn:[]}]})};
    }
    return {status:'completed',output:JSON.stringify({event:'completed',evidence:'读取并分析了节点当前状态，未修改业务文件',peerRequests:[]})};
  },reviewTurn:async()=>({status:'completed',output:JSON.stringify({verdict:'pass',reason:'独立只读任务均已交付结论'})})});
  const runs=await Promise.all([coordinator.plan({nodeId:'N1',objective:'完成节点一的只读分析'}),coordinator.plan({nodeId:'N2',objective:'完成节点二的只读分析'})]);
  const done=await Promise.all(runs.map(run=>coordinator.wait(run.id)));await coordinator.drain();
  assert.equal(planners,2);
  assert.ok(done.every(run=>run.status==='accepted'),done.map(run=>run.error).join('; '));
  assert.equal(new Set(done.map(run=>run.branchTree.path)).size,2);
  assert.equal(new Set(done.map(run=>run.planner.threadId)).size,2);
});

for(const nodeId of ['N1','N2'])test(`additional branch planner sends fresh ${nodeId} facts once`,()=>{
  const summary=buildTreeSummary(tree);
  summary.nodes.find(node=>node.id===nodeId).fields.CurrentResult='FRESH_FOLDED_ROOT_FACT';
  const prompt=buildBranchPlannerPrompt(tree,nodeId,'新增独立交付',[],summary,'保持已定共享接口');
  assert.equal(prompt.split('FRESH_FOLDED_ROOT_FACT').length-1,1);
  assert.doesNotMatch(prompt,nodeId==='N1'?/UNIQUE_CURRENT_FACT/:/NEVER_PRESENT/);
  assert.match(prompt,/保持已定共享接口/);
  assert.match(prompt,/task_tree_read/);
});

const repeatedObjective='UNIQUE_CURRENT_USER_OBJECTIVE_'+'完成用户要求，保留独立输入、输出和质量标准。'.repeat(180);
for(const success of [undefined,repeatedObjective,`  \r\n${repeatedObjective}\r\n  `])test(`branch context retains the full current objective once when acceptance repeats it (${success===undefined?'fallback':success===repeatedObjective?'exact':'line-ending normalization'})`,()=>{
  const goal={root:'根目标不可删除',stageNodeId:'N1',stage:'阶段目标不可删除',immediate:repeatedObjective,...(success===undefined?{}:{success})};
  const prompt=buildBranchInputContext({nodeId:'N1'},{markdown:tree,goal});
  assert.equal(prompt.split(repeatedObjective).length-1,1,'the full user objective must be sent once, not copied as acceptance');
  assert.match(prompt,/本轮完成依据：.*本轮目标/);
  assert.ok(prompt.includes('根目标不可删除'));assert.ok(prompt.includes('阶段目标不可删除'));
  assert.ok(prompt.includes('保留用户目标'));assert.ok(prompt.includes('完成真实交付'));
  assert.ok(prompt.includes('task_tree_node'));
});

test('branch context preserves independent acceptance verbatim, including differences after a long common prefix',()=>{
  const success=repeatedObjective+'\n必须保留另一条独立验收约束：支持导出患者数据。';
  const prompt=buildBranchInputContext({nodeId:'N1'},{markdown:tree,goal:{immediate:repeatedObjective,success}});
  assert.ok(prompt.includes(`本轮目标：${repeatedObjective}`));
  assert.ok(prompt.includes(`本轮完成依据：${success}`),'no substring or length-based deletion of independent constraints');
});

test('branch context treats spaces inside a protocol example as meaningful acceptance',()=>{
  const immediate='用户示例要求返回 {"code":"a b"}';
  const success='用户示例要求返回 {"code":"a  b"}';
  const prompt=buildBranchInputContext({nodeId:'N1'},{markdown:tree,goal:{immediate,success}});
  assert.ok(prompt.includes(`本轮完成依据：${success}`));
});

test('worker sees existing neighboring topics before deciding to create a new content branch',()=>{
 const tree=`# LLM Task Graph\n## ROOT - 医生需求\n## VISIT - 随访需求\n- CurrentResult: PRIVATE_TOPIC_DETAIL\n## SCALE - 量表需求\n- Folded: true\n- SubtreeFile: subtrees/scale.md\n## OTHER - 无关项目\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n## EV - 随访\n- Endpoints: ROOT, VISIT\n## ES - 量表\n- Endpoints: ROOT, SCALE\n`;
 const context=buildBranchInputContext({nodeId:'ROOT'},{markdown:tree});
 assert.match(context,/VISIT/);assert.match(context,/SCALE/);assert.match(context,/subtrees\/scale.md/);
 assert.doesNotMatch(context,/PRIVATE_TOPIC_DETAIL|无关项目/);
});
