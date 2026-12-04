import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {patchNodeFields} from './tree-node-patch.js';
import {addSourceTreeDeliveryJob,createParallelCodexCoordinator} from './codex-coordinator.js';

const graph='# LLM Task Graph\n## ROOT - 完成两项功能\n- Problem: 完成两项功能并保留业务限制\n- Completion: 进行中\n- CurrentResult: 旧业务状态\n- NextIdea: 继续完成业务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';

test('a reporting optimization cannot remove the owner of required business source delivery',()=>{
 const jobs=['a','b'].map(taskId=>({taskId,instruction:taskId,dependsOn:[]}));
 const planned=addSourceTreeDeliveryJob(jobs,{tree:{id:'method',path:'tree.md'},nodeId:'ROOT',hostManaged:true});
 assert.equal(planned.length,3);
 assert.equal(planned[2].deliveryRole,'source-tree-summary');
 assert.deepEqual(planned[2].deliverables,[{path:'tree.md',mode:'update',nodeIds:['ROOT']}]);
});

for(const incremental of [true,false])test(`already merged worker business conclusion is preserved without a second summary (${incremental?'incremental':'aggregate'})`,{timeout:30000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'source-business-owned-'));let coordinator;
 t.after(async()=>{await coordinator?.drain();await rm(root,{recursive:true,force:true});});
 await writeFile(path.join(root,'task-tree.md'),graph);
 const conclusion='导入和查询模块已实现；仅模拟样本验证，真实输入仍缺，不能用于临床。';
 const calls=[];let checks=0;
 coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);
  assert.ok(['a','b'].includes(id),'an existing authored conclusion must not cause another summary model');
  await writeFile(path.join(options.cwd,id+'.txt'),id);
  if(id==='a')await writeFile(path.join(options.cwd,'task-tree.md'),patchNodeFields(await readFile(path.join(options.cwd,'task-tree.md'),'utf8'),'ROOT',{CurrentResult:conclusion}).markdown);
  return {status:'completed',output:id+'模块完成；真实输入仍缺。'};
 },reviewTurn:async options=>{
  checks++;for(const id of ['a','b'])assert.equal(await readFile(path.join(options.cwd,id+'.txt'),'utf8'),id);
  assert.match(await readFile(path.join(options.cwd,'task-tree.md'),'utf8'),new RegExp(conclusion));
  return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'独立验收元数据：模拟验证通过；真实输入仍缺。'})};
 }});
 const run=await coordinator.start(['a','b'].map(taskId=>({taskId,nodeId:'ROOT',instruction:'交付'+taskId+'模块',deliverables:[{path:taskId+'.txt',mode:'update'}]})),
  {treeId:'method',nodeId:'ROOT',incremental,finalReviewOnly:true,ensureSourceTreeDelivery:true,objective:'交付真实业务结论并保留限制'});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.deepEqual(calls.sort(),['a','b']);assert.equal(checks,1);
 const text=await readFile(path.join(root,'task-tree.md'),'utf8');assert.match(text,new RegExp(conclusion));assert.doesNotMatch(text,/独立验收元数据|本轮已合入/);
 assert.equal(done.deliveryTarget.status,'applied');
 assert.ok(done.events.some(event=>event.type==='source_tree_delivery_reused'));
});

test('ordinary execution reporting still needs only the two business workers and one independent review',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'source-report-only-'));let coordinator;
 t.after(async()=>{await coordinator?.drain();await rm(root,{recursive:true,force:true});});
 await writeFile(path.join(root,'task-tree.md'),graph);
 const calls=[];let checks=0;
 coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);
  await writeFile(path.join(options.cwd,id+'.txt'),id);
  return {status:'completed',output:id+'功能已交付'};
 },reviewTurn:async options=>{
  checks++;for(const id of ['a','b'])assert.equal(await readFile(path.join(options.cwd,id+'.txt'),'utf8'),id);
  return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'两项真实功能均已检查。'})};
 }});
 const run=await coordinator.start(['a','b'].map(taskId=>({taskId,nodeId:'ROOT',title:taskId,instruction:'交付'+taskId,deliverables:[{path:taskId+'.txt',mode:'update'}]})),
  {treeId:'method',nodeId:'ROOT',incremental:true,finalReviewOnly:true,objective:'完成两项功能'});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.deepEqual(calls.sort(),['a','b']);assert.equal(checks,1);
 const actual=await readFile(path.join(root,'task-tree.md'),'utf8');
 assert.match(actual,/- CurrentResult: 旧业务状态/);
 assert.match(actual,/- NextIdea: 继续完成业务/);
 assert.match(actual,/- Current: ROOT\n- Next: ROOT/);
 // Execution history is reachable through the run's own branch tree, identified
 // by sourceLink. Writing a folded-subtree marker into the business node would
 // change the document the user and the model treat as the current state.
 assert.equal(done.branchTree.sourceLink.path, 'task-tree.md');
 assert.equal(done.branchTree.sourceLink.nodeId, 'ROOT');
 const branchTree=await readFile(path.join(root,done.branchTree.path),'utf8');
 assert.match(branchTree,/- CurrentResult:/,'the run keeps its own readable progress record');
});

test('a legacy host-managed checkpoint regains its business owner without replaying completed modules',{timeout:30000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'source-legacy-owner-'));let first,recovered;
 t.after(async()=>{await first?.drain();await recovered?.drain();await rm(root,{recursive:true,force:true});});
 await writeFile(path.join(root,'task-tree.md'),graph);
 first=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];await writeFile(path.join(options.cwd,id+'.txt'),id);
  return {status:'completed',output:id+'已完成'};
 },reviewTurn:async()=>({status:'completed',output:'invalid review fixture'})});
 const started=await first.start(['a','b'].map(taskId=>({taskId,nodeId:'ROOT',instruction:'交付'+taskId,deliverables:[{path:taskId+'.txt',mode:'update'}]})),
  {treeId:'method',nodeId:'ROOT',incremental:true,finalReviewOnly:true,objective:'模块与业务结论均需交付'});
 const failed=await first.wait(started.id);await first.drain();assert.equal(failed.status,'failed');
 const recordPath=path.join(root,'.task-tree-runs',started.id+'.json');
 const legacy=JSON.parse(await readFile(recordPath,'utf8'));
 legacy.ensureSourceTreeDelivery=true;legacy.deliveryTarget={treeId:'method',path:'task-tree.md',nodeId:'ROOT',status:'pending',hostManaged:true};
 await writeFile(recordPath,JSON.stringify(legacy));
 const calls=[];
 recovered=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];calls.push(id);assert.equal(id,'source-tree-delivery','completed business modules must not run again');
  const before=await readFile(path.join(options.cwd,'task-tree.md'),'utf8');
  await writeFile(path.join(options.cwd,'task-tree.md'),patchNodeFields(before,'ROOT',{CurrentResult:'模块均已合入，真实输入仍缺，下一步补齐真实输入。'}).markdown);
  return {status:'completed',output:'来源业务结论已写入，真实缺口保留'};
 },reviewTurn:async options=>{
  assert.match(await readFile(path.join(options.cwd,'task-tree.md'),'utf8'),/真实输入仍缺/);
  return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'实际模块与来源业务结论均已核对'})};
 }});
 await recovered.resume(started.id);const done=await recovered.wait(started.id);await recovered.drain();
 assert.equal(done.status,'accepted',done.error);assert.deepEqual(calls,['source-tree-delivery']);
 assert.equal(done.deliveryTarget.hostManaged,undefined);assert.equal(done.deliveryTarget.status,'applied');
 assert.ok(done.events.some(event=>event.type==='source_tree_business_owner_restored'));
});
