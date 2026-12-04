import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {materializeParallelBranches,recordParallelBranchResults} from './parallel-branch-tree.js';
import {readLinkedTreeFiles,findLinkedTreeNode} from './tree-node-location.js';
import {parseTreeNodeFields} from './tree-quality.js';
import {patchNodeFields} from './tree-node-patch.js';
const graph=(id,result='原业务结论')=>`# LLM Task Graph\n## ${id} - 医生随访\n- Problem: 完成随访工作\n- CurrentResult: ${result}\n# GraphState\n- Current: ${id}\n- Next: ${id}\n# Edges\n`;
async function fixture(t,{folded=false}={}){
 const root=await mkdtemp(path.join(os.tmpdir(),'source-attachment-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'trees'));await mkdir(path.join(root,'subtrees'));
 const main=graph('ROOT','另一棵树不得改动');await writeFile(path.join(root,'task-tree.md'),main);
 await writeFile(path.join(root,'trees/selected.md'),folded?graph('TARGET').replace('# GraphState','- Folded: true\n- SubtreeFile: subtrees/target.md\n# GraphState'):graph('TARGET'));
 if(folded)await writeFile(path.join(root,'subtrees/target.md'),graph('TARGET'));
 await writeFile(path.join(root,'task-trees.json'),JSON.stringify({activeMethod:'method',trees:[{id:'method',title:'主树',role:'method',path:'task-tree.md'},{id:'selected',title:'当前树',role:'reference',path:'trees/selected.md'}]}));
 const makeRun=id=>({id,objective:'完成随访',status:'running',finalReviewOnly:true,sourceTree:{id:'selected',path:'trees/selected.md'},sourceSelection:{treeId:'selected',nodeId:'TARGET'},jobs:['a','b'].map(taskId=>({taskId,nodeId:'TARGET',title:taskId,instruction:'完成独立随访成果'+taskId,dependsOn:[],writeSet:[]}))});
 return {root,main,makeRun,file:folded?'subtrees/target.md':'trees/selected.md'};
}
for(const folded of [false,true])test(`execution history stays separate from exact original ${folded?'folded node':'tree'}`,async t=>{
 const {root,main,makeRun,file}=await fixture(t,{folded}),run=makeRun('visible-run');
 await materializeParallelBranches(root,run);
 const linked=await readLinkedTreeFiles({projectRoot:root,treeFile:'trees/selected.md'});
 assert.ok(!linked.some(entry=>entry.path===run.branchTree.path),'execution history must not become business content');
 for(const job of run.jobs)assert.ok(!linked.some(entry=>entry.nodes.some(node=>node.id===job.executionNodeId)));
 assert.match(run.branchTree.path,/^subtrees\//);
 const source=await readFile(path.join(root,file),'utf8');assert.equal(source,graph('TARGET'));
 assert.deepEqual(run.branchTree.sourceLink,{treeId:'selected',path:file,nodeId:'TARGET'});
 const history=await readLinkedTreeFiles({projectRoot:root,treeFile:run.branchTree.path});
 for(const job of run.jobs)assert.ok(history.some(entry=>entry.nodes.some(node=>node.id===job.executionNodeId)));
 assert.equal(parseTreeNodeFields(source).find(n=>n.id==='TARGET').fields.CurrentResult,'原业务结论');
 assert.match(source,/- Current: TARGET\n- Next: TARGET/);
 assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),main);
 const registry=JSON.parse(await readFile(path.join(root,'task-trees.json'),'utf8'));
 assert.ok(!registry.trees.some(tree=>tree.id===run.branchTree.id),'a source subtree must not create another independent tree');
 const before=source;await materializeParallelBranches(root,run);assert.equal(await readFile(path.join(root,file),'utf8'),before,'repeat staging is idempotent');
});
test('repeated edits preserve business topics and retain independent live execution results',async t=>{
 const {root,makeRun,file}=await fixture(t),a=makeRun('first'),b=makeRun('second');
 await Promise.all([materializeParallelBranches(root,a),materializeParallelBranches(root,b)]);
 const linked=await readLinkedTreeFiles({projectRoot:root,treeFile:'trees/selected.md'});
 for(const run of [a,b])assert.ok(!linked.some(entry=>entry.path===run.branchTree.path));
 const branch=a.jobs[0];branch.status='completed';a.jobs[1].status='running';
 const content=await readFile(path.join(root,branch.subtreeFile),'utf8');
 await writeFile(path.join(root,branch.subtreeFile),patchNodeFields(content,branch.executionNodeId,{CurrentResult:'随访提醒已实现；真实短信尚未验证。'}).markdown);
 const running=a.jobs[1],pendingText=(await readFile(path.join(root,running.subtreeFile),'utf8')).replace('尚未执行，结果待工作分支完成后合入。','执行中已有草稿，当前未合入');
 await writeFile(path.join(root,running.subtreeFile),pendingText);
 await recordParallelBranchResults(root,a);
 const source=await readFile(path.join(root,file),'utf8');assert.equal(source,graph('TARGET'));
 assert.match(await readFile(path.join(root,a.branchTree.path),'utf8'),/1\/2/);
 assert.equal(await readFile(path.join(root,running.subtreeFile),'utf8'),pendingText,'host progress cannot overwrite a live worker');
 const actual=await findLinkedTreeNode({projectRoot:root,treeFile:a.branchTree.path},branch.executionNodeId);
 assert.match(actual.node.fields.CurrentResult,/随访提醒已实现；真实短信尚未验证/);
 a.status='failed';a.jobs[1].status='failed';await recordParallelBranchResults(root,a);
 assert.equal(await readFile(path.join(root,file),'utf8'),graph('TARGET'));
 assert.match((await findLinkedTreeNode({projectRoot:root,treeFile:a.branchTree.path},branch.executionNodeId)).node.fields.CurrentResult,/随访提醒已实现/);
});

test('coordinator exposes finished branch in execution view without inserting business nodes',{timeout:30000},async t=>{
 const {createParallelCodexCoordinator}=await import('./codex-coordinator.js');
 const {root,file}=await fixture(t);let release;
 const waiting=new Promise(resolve=>{release=resolve;});let coordinator;
 t.after(async()=>{release();await coordinator?.drain();});
 coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
  assert.equal(options.environment.TASK_TREE_CONTEXT_NODE_ID,'TARGET');
  assert.equal(options.environment.TASK_TREE_CONTEXT_TREE_FILE,'trees/selected.md');
  assert.equal(JSON.parse(options.initialToolCalls[0].function.arguments).nodeId,'TARGET');
  if(id==='b')await waiting;
  await writeFile(path.join(options.cwd,id+'.txt'),id);
  const relative=options.prompt.match(/^Branch subtree: (.+)$/m)?.[1];
  const nodeId=options.prompt.match(/^Execution node: (.+)$/m)?.[1];
  const target=path.join(options.cwd,relative);
  await writeFile(target,patchNodeFields(await readFile(target,'utf8'),nodeId,{CurrentResult:id+'随访模块已实现；真实短信待验证。'}).markdown);
  return {status:'completed',output:id+'独立模块已保存'};
 },reviewTurn:async()=>({status:'completed',output:JSON.stringify({verdict:'pass',reason:'两份真实文件与分支结果均已检查'})})});
 const run=await coordinator.start(['a','b'].map(taskId=>({taskId,nodeId:'TARGET',title:taskId,instruction:'实现'+taskId,deliverables:[{path:taskId+'.txt',mode:'update'}]})),
  {treeId:'selected',nodeId:'TARGET',incremental:true,finalReviewOnly:true});
 let current;
 const deadline=Date.now()+20000;
 do{
  current=await coordinator.snapshot(run.id);
  if(current.jobs.find(job=>job.taskId==='a').status==='completed'&&/1\/2/.test(await readFile(path.join(root,current.branchTree.path),'utf8')))break;
  await new Promise(resolve=>setTimeout(resolve,30));
 }while(Date.now()<deadline);
 assert.equal(current.jobs.find(job=>job.taskId==='a').status,'completed');
 assert.equal(current.jobs.find(job=>job.taskId==='b').status,'running');
 assert.equal(await readFile(path.join(root,file),'utf8'),graph('TARGET'));
 const finished=current.jobs.find(job=>job.taskId==='a');
 const actual=await findLinkedTreeNode({projectRoot:root,treeFile:current.branchTree.path},finished.executionNodeId);
 assert.match(actual.node.fields.CurrentResult,/a随访模块已实现；真实短信待验证/);
 release();const done=await coordinator.wait(run.id);await coordinator.drain();assert.equal(done.status,'accepted',done.error);
});

test('restaging preserves authored execution results without reattaching a process subtree',async t=>{
 const {root,makeRun}=await fixture(t),run=makeRun('preserved');
 await materializeParallelBranches(root,run);
 const branch=run.jobs[0],file=path.join(root,branch.subtreeFile);
 await writeFile(file,patchNodeFields(await readFile(file,'utf8'),branch.executionNodeId,{CurrentResult:'保留的真实成果'}).markdown);
 run.branchTree.path='trees/parallel-preserved.md';run.branchTree.planPath='trees/parallel-preserved.plan.json';
 await materializeParallelBranches(root,run);
 assert.equal(run.branchTree.path,'subtrees/parallel-preserved.md');
 assert.match((await findLinkedTreeNode({projectRoot:root,treeFile:run.branchTree.path},branch.executionNodeId)).node.fields.CurrentResult,/保留的真实成果/);
 assert.equal(await readFile(path.join(root,'trees/selected.md'),'utf8'),graph('TARGET'));
});
