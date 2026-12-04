import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {patchNodeFields} from './tree-node-patch.js';

const graph=(id,result='旧状态')=>`# LLM Task Graph\n## ${id} - 当前任务\n- Problem: 交付全部成果\n- Completion: 进行中\n- CurrentResult: ${result}\n- NextIdea: 继续执行\n# GraphState\n- Current: ${id}\n- Next: ${id}\n# Edges\n`;
async function fixture(t,{folded=false}={}){
 const root=await mkdtemp(path.join(os.tmpdir(),'source-tree-delivery-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const main=graph('ROOT','另一棵树不应改变');
 await writeFile(path.join(root,'task-tree.md'),main);
 await mkdir(path.join(root,'trees'));await mkdir(path.join(root,'subtrees'));
 const stub=graph('TARGET','占位摘要').replace('- NextIdea: 继续执行','- NextIdea: 继续执行\n- SubtreeFile: subtrees/target.md\n- Folded: true');
 await writeFile(path.join(root,'trees/selected.md'),folded?stub:graph('TARGET'));
 if(folded)await writeFile(path.join(root,'subtrees/target.md'),graph('TARGET'));
 await writeFile(path.join(root,'task-trees.json'),JSON.stringify({version:1,activeMethod:'method',trees:[{id:'method',path:'task-tree.md',title:'主树',role:'method'},{id:'selected',path:'trees/selected.md',title:'选中树',role:'reference'}]}));
 const file=folded?'subtrees/target.md':'trees/selected.md';
 return {root,file,main,stub};
}
async function summarize(options,file,value){
 const before=await readFile(path.join(options.cwd,file),'utf8');
 await writeFile(path.join(options.cwd,file),patchNodeFields(before,'TARGET',{CurrentResult:value,NextIdea:'本轮成果已提交，按验收结论推进。'}).markdown);
}
const jobs=ids=>ids.map(taskId=>({taskId,nodeId:'TARGET',title:taskId,instruction:`交付${taskId}模块`,deliverables:[{path:`${taskId}.txt`,mode:'update'}]}));
const opts={treeId:'selected',nodeId:'TARGET',incremental:true,finalReviewOnly:true,ensureSourceTreeDelivery:true,objective:'完成全部模块并回写当前节点'};

for(const incremental of [true,false])for(const folded of [false,true])test(`source delivery updates exact ${folded?'folded descendant':'selected tree'} in ${incremental?'incremental':'candidate'} mode without touching another ROOT`,async t=>{
 const {root,file,main,stub}=await fixture(t,{folded});let checks=0,summaries=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id==='source-tree-delivery'){
   summaries++;assert.equal(options.environment.TASK_TREE_CONTEXT_NODE_ID,'TARGET');
   assert.equal(options.environment.TASK_TREE_CONTEXT_TREE_FILE,file);
   assert.ok(!options.tools.some(tool=>tool.function.name==='task_tree_split_work'),'one source receipt is indivisible');
   for(const name of ['a','b'])assert.equal(await readFile(path.join(options.cwd,`${name}.txt`),'utf8'),name);
   await summarize(options,file,'甲乙成果已交付，相关用例通过。');
  }else await writeFile(path.join(options.cwd,`${id}.txt`),id);
  return {status:'completed',output:`${id} 已保存`};
 },reviewTurn:async options=>{
  checks++;assert.match(await readFile(path.join(options.cwd,file),'utf8'),/甲乙成果已交付/);
  return {status:'completed',output:'{"verdict":"pass","reason":"真实模块与来源树均已核对"}'};
 }});
 const run=await coordinator.start(jobs(['a','b']),{...opts,incremental});const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(checks,1);assert.equal(summaries,1);
 assert.equal(done.deliveryTarget.path,file);assert.equal(done.deliveryTarget.status,'applied');
 assert.ok(done.deliveryTarget.treeChanges.every(receipt=>receipt.changes.every(change=>change.nodeId==='TARGET')));
 assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),main);
 if(folded)assert.equal(await readFile(path.join(root,'trees/selected.md'),'utf8'),stub,'folded stub is not authoritative detailed state');
});

for(const terminalNode of ['TARGET','CHILD'])test(`a unique terminal business worker writes source receipt without an extra summary Agent (${terminalNode})`,async t=>{
 const {root,file}=await fixture(t);const calls=[];let checks=0;
 if(terminalNode==='CHILD'){const content=await readFile(path.join(root,file),'utf8');await writeFile(path.join(root,file),content.replace('# GraphState','## CHILD - 整合子任务\n- Problem: 整合甲乙\n# GraphState'));}
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];calls.push(id);
  if(id==='join'){
   for(const file of ['a.txt','b.txt'])await readFile(path.join(options.cwd,file));
   assert.match(options.prompt,/最终交付时直接回写来源节点/);
   assert.equal(options.environment.TASK_TREE_CONTEXT_TREE_FILE,file);
   assert.equal(options.environment.TASK_TREE_CONTEXT_NODE_ID,'TARGET');
   await summarize(options,file,'甲乙已由终端任务整合，验证通过。');
  }
  await writeFile(path.join(options.cwd,`${id}.txt`),id);return {status:'completed',output:`${id} 完成`};
 },reviewTurn:async()=>{checks++;return {status:'completed',output:'{"verdict":"pass","reason":"整合与来源树已核对"}'};}});
 const run=await coordinator.start([...jobs(['a','b']),{...jobs(['join'])[0],nodeId:terminalNode,dependsOn:['a','b'],dependencyReason:'必须读取甲乙的实际产物后整合'}],opts);
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(calls.length,3);assert.equal(calls.at(-1),'join');assert.equal(checks,1);
 assert.equal(done.deliveryTarget.status,'applied');
});

test('appended task joins the pending source-summary frontier instead of being omitted',async t=>{
 const {root,file}=await fixture(t);let started,release;
 const ready=new Promise(resolve=>{started=resolve;});const gate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
 let count=0,summaries=0,checks=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id==='source-tree-delivery'){
   summaries++;for(const name of ['a','b','extra'])await readFile(path.join(options.cwd,`${name}.txt`));
   await summarize(options,file,'原有两模块和追加模块均已完成。');
  }else {if(['a','b'].includes(id)){if(++count===2)started();await gate;}await writeFile(path.join(options.cwd,`${id}.txt`),id);}
  return {status:'completed',output:`${id} 完成`};
 },reviewTurn:async options=>{checks++;assert.match(await readFile(path.join(options.cwd,file),'utf8'),/追加模块均已完成/);return {status:'completed',output:'{"verdict":"pass","reason":"追加任务也已纳入来源汇总"}'};}});
 const run=await coordinator.start(jobs(['a','b']),opts);await ready;
 await coordinator.append(run.id,{jobs:jobs(['extra'])});release();
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(summaries,1);assert.equal(checks,1);
 assert.ok(done.jobs.find(job=>job.deliveryRole==='source-tree-summary').dependsOn.includes('extra'));
});

test('recursive subdivision cannot bypass the source summary or cause parent reports to count as delivery',async t=>{
 const {root,file}=await fixture(t);let summaries=0,checks=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id==='large'){
   await writeFile(path.join(options.cwd,'contract.txt'),'已调查共享接口');
   const receipt=await options.toolHandler('task_tree_split_work',{reason:'两份独立剩余产物',jobs:jobs(['x','y'])});
   return {status:'completed',output:receipt.hostCompletion.output};
  }
  if(id==='source-tree-delivery'){
   summaries++;for(const file of ['x.txt','y.txt','sibling.txt'])await readFile(path.join(options.cwd,file));
   await summarize(options,file,'子分支与同级成果均已合入。');
  }else await writeFile(path.join(options.cwd,`${id.startsWith('large.')?id.slice(6):id}.txt`),id);
  return {status:'completed',output:`${id} 完成`};
 },reviewTurn:async()=>{checks++;return {status:'completed',output:'{"verdict":"pass","reason":"后代真实产物与来源树已核对"}'};}});
 const run=await coordinator.start([{...jobs(['large'])[0],deliverables:[]},jobs(['sibling'])[0]],opts);
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(summaries,1);assert.equal(checks,1);
 const summary=done.jobs.find(job=>job.deliveryRole==='source-tree-summary');
 assert.ok(summary.dependsOn.includes('large.x')&&summary.dependsOn.includes('large.y'));
});

test('failed source delivery retains successful branches and resume only retries missing summary',async t=>{
 const {root,file}=await fixture(t);const calls=[];let fail=true,checks=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];calls.push(id);
  if(id==='source-tree-delivery'){
   if(fail)return {status:'failed',error:{message:'gateway unavailable',code:'MODEL_PROVIDER_BLOCKED'},output:''};
   for(const name of ['a','b'])await readFile(path.join(options.cwd,`${name}.txt`));
   await summarize(options,file,'保留原成果，只补齐来源汇总。');
  }else await writeFile(path.join(options.cwd,`${id}.txt`),id);
  return {status:'completed',output:`${id} 已保存`};
 },reviewTurn:async()=>{checks++;return {status:'completed',output:'{"verdict":"pass","reason":"原成果与补齐的来源汇总均通过"}'};}});
 const run=await coordinator.start(jobs(['a','b']),opts);const failed=await coordinator.wait(run.id);
 assert.equal(failed.status,'failed');assert.notEqual(failed.deliveryTarget.status,'applied');assert.equal(checks,0);
 for(const name of ['a','b'])assert.equal(await readFile(path.join(root,`${name}.txt`),'utf8'),name);
 fail=false;await coordinator.resume(run.id);const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(checks,1);assert.equal(calls.filter(x=>x==='a').length,1);assert.equal(calls.filter(x=>x==='b').length,1);
 assert.equal(calls.filter(x=>x==='source-tree-delivery').length,2);assert.equal(done.deliveryTarget.status,'applied');
});

test('changing another node or merely claiming completion cannot satisfy the exact source-node contract',async t=>{
 const {root,file}=await fixture(t);let summaries=0,checks=0;
 const original=await readFile(path.join(root,file),'utf8');
 await writeFile(path.join(root,file),original.replace('# GraphState','## OTHER - 无关节点\n- CurrentResult: 不应替代目标\n# GraphState'));
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id==='source-tree-delivery'){
   summaries++;
   if(summaries===1){
    const source=path.join(options.cwd,file);
    await writeFile(source,patchNodeFields(await readFile(source,'utf8'),'OTHER',{CurrentResult:'误写到别的节点。'}).markdown);
    return {status:'completed',output:'所有内容都已经完成了'};
   }
   assert.match(options.prompt,/TARGET|来源节点/);
   await summarize(options,file,'本次目标节点已正确回写。');
  }else await writeFile(path.join(options.cwd,`${id}.txt`),id);
  return {status:'completed',output:'实际交付完成'};
 },reviewTurn:async options=>{checks++;assert.match(await readFile(path.join(options.cwd,file),'utf8'),/本次目标节点已正确回写/);return {status:'completed',output:'{"verdict":"pass","reason":"准确目标与产物均已核对"}'};}});
 const run=await coordinator.start(jobs(['a','b']),opts);const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(summaries,2);assert.equal(checks,1,'missing tree delivery is corrected before invoking final model review');
 assert.ok(done.deliveryTarget.treeChanges.every(receipt=>receipt.changes.every(change=>change.nodeId==='TARGET')));
});

test('work appended during an active summary receives a fresh dependent summary before final acceptance',async t=>{
 const {root,file}=await fixture(t);let started,release;
 const ready=new Promise(resolve=>{started=resolve;});const gate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
 let summaries=0,checks=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id.startsWith('source-tree-delivery')){
   summaries++;
   if(id==='source-tree-delivery'){started();await gate;await summarize(options,file,'原有两模块已完成。');}
   else {await readFile(path.join(options.cwd,'extra.txt'));await summarize(options,file,'原有两模块与晚到的追加任务均已完成。');}
  }else await writeFile(path.join(options.cwd,`${id}.txt`),id);
  return {status:'completed',output:`${id} 已保存`};
 },reviewTurn:async options=>{checks++;assert.match(await readFile(path.join(options.cwd,file),'utf8'),/晚到的追加任务均已完成/);return {status:'completed',output:'{"verdict":"pass","reason":"最后追加任务已入来源树"}'};}});
 const run=await coordinator.start(jobs(['a','b']),opts);await ready;
 await coordinator.append(run.id,{jobs:jobs(['extra'])});release();
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(summaries,2);assert.equal(checks,1);assert.equal(done.deliveryTarget.status,'applied');
});

test('a unique terminal worker that subdivides transfers its source receipt to the descendant frontier',async t=>{
 const {root,file}=await fixture(t);let summaries=0,checks=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id==='large'){
   await writeFile(path.join(options.cwd,'contract.txt'),'已调查共享接口');
   const receipt=await options.toolHandler('task_tree_split_work',{reason:'发现两份独立的剩余产物',jobs:jobs(['x','y'])});
   return {status:'completed',output:receipt.hostCompletion.output};
  }
  if(id.startsWith('source-tree-delivery')){
   summaries++;for(const name of ['x','y'])await readFile(path.join(options.cwd,`${name}.txt`));
   await summarize(options,file,'唯一末端拆分后的全部成果已交付。');
  }else await writeFile(path.join(options.cwd,`${id.split('.').at(-1)}.txt`),id);
  return {status:'completed',output:`${id} 完成`};
 },reviewTurn:async options=>{checks++;assert.match(await readFile(path.join(options.cwd,file),'utf8'),/唯一末端拆分后的全部成果/);return {status:'completed',output:'{"verdict":"pass","reason":"拆分后来源交付仍完整"}'};}});
 const run=await coordinator.start([{...jobs(['large'])[0],deliverables:[]}],opts);
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(summaries,1);assert.equal(checks,1);assert.equal(done.deliveryTarget.status,'applied');
});

for(const incremental of [true,false])test(`independent follow-up retains source-node delivery instead of accepting only a chat report (${incremental?'incremental':'candidate'})`,async t=>{
 const {root,file}=await fixture(t);let followups=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  await options.beforeModelRequest?.();
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1]||'followup-continuation';
  if(id==='a'){
   await writeFile(path.join(options.cwd,'a.txt'),'initial');
   await summarize(options,file,'初次成果已保存。');
  }else{
   followups++;await writeFile(path.join(options.cwd,'followup.txt'),'new result');
   if(options.prompt.includes('最终交付时直接回写来源节点'))await summarize(options,file,'用户后续指导已完成并保存。');
  }
  return {status:'completed',output:JSON.stringify({event:'completed',evidence:'任务已完成'})};
 },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"实际产物已核对"}'})});
 const first=await coordinator.start(jobs(['a']),{...opts,incremental});await coordinator.wait(first.id);await coordinator.drain();
 const receipt=await coordinator.sendAgentMessage(first.id,{taskId:'a',mode:'followup',clientMessageId:'follow-up-source',content:'补充新的成果并更新本节点'});
 const next=await coordinator.wait(receipt.followupRunId);await coordinator.drain();
 assert.equal(next.status,'accepted',next.error);assert.equal(followups,1);
 assert.equal(next.deliveryTarget?.status,'applied','a new execution cannot silently lose the source delivery contract');
 assert.match(await readFile(path.join(root,file),'utf8'),/用户后续指导已完成/);
});

for(const incremental of [true,false])test(`recovery guidance invalidates a completed summary and refreshes it after the changed worker (${incremental?'incremental':'candidate'})`,async t=>{
 const {root,file}=await fixture(t);let checks=0,summaries=0,aCalls=0,bCalls=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id.startsWith('source-tree-delivery')){
   summaries++;const value=await readFile(path.join(options.cwd,'a.txt'),'utf8');
   await summarize(options,file,`甲模块当前结果：${value}。`);
  }else if(id==='a'){
   aCalls++;await options.beforeModelRequest?.();await writeFile(path.join(options.cwd,'a.txt'),aCalls===1?'旧值':'修正后的新值');
  }else{bCalls++;await writeFile(path.join(options.cwd,'b.txt'),'保留的乙成果');}
  return {status:'completed',output:'实际成果已保存'};
 },reviewTurn:async options=>{
  if(++checks===1)throw Object.assign(new Error('验收连接暂时不可用'),{code:'MODEL_HEADERS_TIMEOUT'});
  assert.equal(await readFile(path.join(options.cwd,'a.txt'),'utf8'),'修正后的新值');
  assert.match(await readFile(path.join(options.cwd,file),'utf8'),/修正后的新值/);
  return {status:'completed',output:'{"verdict":"pass","reason":"已恢复验收"}'};
 }});
 const run=await coordinator.start(jobs(['a','b']),{...opts,incremental});const first=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(first.status,'failed');assert.ok(first.jobs.every(job=>job.status==='completed'));
 await coordinator.sendAgentMessage(run.id,{taskId:'a',content:'把甲模块改为新值，再更新来源汇总',clientMessageId:'recovery-new-value',mode:'resume'});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(aCalls,2);assert.equal(bCalls,1);
 assert.equal(summaries,2,'the previously completed summary must not stand in for changed business output');
 assert.match(await readFile(path.join(root,file),'utf8'),/修正后的新值/);
});

for(const incremental of [true,false])for(const restart of [false,true])test(`revising an upstream branch refreshes its completed consumers but preserves independent siblings (${incremental?'incremental':'candidate'}${restart?', restarted':''})`,async t=>{
 const {root,file}=await fixture(t);const calls={a:0,b:0,c:0,d:0};let checks=0,reviewed;
 const configuration={projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id.startsWith('source-tree-delivery')){
   await summarize(options,file,`输入：${await readFile(path.join(options.cwd,'a.txt'),'utf8')}；派生成果：${await readFile(path.join(options.cwd,'d.txt'),'utf8')}。`);
  }else{
   calls[id]++;await options.beforeModelRequest?.();
   if(id==='a')await writeFile(path.join(options.cwd,'a.txt'),calls.a===1?'旧输入':'新输入');
   if(id==='b'){
    const input=await readFile(path.join(options.cwd,'a.txt'),'utf8');
    await writeFile(path.join(options.cwd,'b.txt'),`派生自${input}`);
   }
   if(id==='c')await writeFile(path.join(options.cwd,'c.txt'),'独立成果');
   if(id==='d')await writeFile(path.join(options.cwd,'d.txt'),`再次${await readFile(path.join(options.cwd,'b.txt'),'utf8')}`);
  }
  return {status:'completed',output:'实际产物已保存'};
 },reviewTurn:async options=>{
  if(++checks===1)throw Object.assign(new Error('验收网络中断'),{code:'MODEL_HEADERS_TIMEOUT'});
  reviewed={a:await readFile(path.join(options.cwd,'a.txt'),'utf8'),b:await readFile(path.join(options.cwd,'b.txt'),'utf8'),d:await readFile(path.join(options.cwd,'d.txt'),'utf8'),tree:await readFile(path.join(options.cwd,file),'utf8')};
  return {status:'completed',output:'{"verdict":"pass","reason":"派生成果与更新后的输入一致"}'};
 }};
 let coordinator=createParallelCodexCoordinator(configuration);
 const run=await coordinator.start(jobs(['a','b','c','d']).map(job=>['b','d'].includes(job.taskId)?{...job,dependsOn:[job.taskId==='b'?'a':'b'],inputPaths:[job.taskId==='b'?'a.txt':'b.txt'],dependencyReason:'读取上游生成派生结果'}:job),{...opts,incremental});
 const first=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(first.status,'failed');assert.deepEqual(calls,{a:1,b:1,c:1,d:1});
 if(restart)coordinator=createParallelCodexCoordinator(configuration);
 await coordinator.sendAgentMessage(run.id,{taskId:'a',content:'把上游输入改为新输入，更新受影响成果',clientMessageId:'revise-upstream',mode:'resume'});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.deepEqual(calls,{a:2,b:2,c:1,d:2});
 assert.equal(reviewed.a,'新输入');assert.equal(reviewed.b,'派生自新输入');assert.equal(reviewed.d,'再次派生自新输入');assert.match(reviewed.tree,/派生自新输入/);
 assert.equal(await readFile(path.join(root,'b.txt'),'utf8'),'派生自新输入');
 assert.equal(done.deliveryTarget.status,'applied');
});

test('a reused terminal delivery worker refreshes its input and source node without adding a summary worker',async t=>{
 const {root,file}=await fixture(t);let aCalls=0,joinCalls=0,checks=0,reviewed;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];await options.beforeModelRequest?.();
  if(id==='a'){aCalls++;await writeFile(path.join(options.cwd,'a.txt'),aCalls===1?'旧输入':'新输入');}
  else{
   assert.equal(id,'join');joinCalls++;
   const input=await readFile(path.join(options.cwd,'a.txt'),'utf8');
   await writeFile(path.join(options.cwd,'join.txt'),`整合${input}`);
   await summarize(options,file,`整合当前上游：${input}。`);
  }
  return {status:'completed',output:'实际保存完成'};
 },reviewTurn:async options=>{
  if(++checks===1)throw Object.assign(new Error('连接中断'),{code:'MODEL_HEADERS_TIMEOUT'});
  reviewed=await readFile(path.join(options.cwd,file),'utf8');
  return {status:'completed',output:'{"verdict":"pass","reason":"整合与来源状态一致"}'};
 }});
 const run=await coordinator.start([jobs(['a'])[0],{...jobs(['join'])[0],dependsOn:['a'],inputPaths:['a.txt']}],opts);
 const first=await coordinator.wait(run.id);await coordinator.drain();assert.equal(first.status,'failed');
 await coordinator.sendAgentMessage(run.id,{taskId:'a',content:'更新输入',clientMessageId:'terminal-upstream',mode:'resume'});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(aCalls,2);assert.equal(joinCalls,2);
 assert.equal(done.jobs.length,2);assert.match(reviewed,/新输入/);assert.equal(done.deliveryTarget.status,'applied');
});

for(const target of ['a','large'])test(`recovery refreshes a delegated parent checkpoint before rerunning its children (guidance to ${target})`,async t=>{
 const {root,file}=await fixture(t);const calls={a:0,large:0,'large.x':0,'large.y':0};let checks=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];await options.beforeModelRequest?.();
  if(id.startsWith('source-tree-delivery')){
   if(checks&&calls.large!==2)return {status:'failed',error:{code:'MODEL_PROVIDER_BLOCKED',message:'父分支尚未落实新指导，不应提交旧汇总'}};
   await summarize(options,file,`上游${await readFile(path.join(options.cwd,'a.txt'),'utf8')}；子成果${await readFile(path.join(options.cwd,'x.txt'),'utf8')}。`);
  }else{
   calls[id]++;
   if(id==='a')await writeFile(path.join(options.cwd,'a.txt'),calls.a===1?'旧输入':'新输入');
   else if(id==='large'){
    await writeFile(path.join(options.cwd,'shared.txt'),`共享${calls.large===2?'新输入':await readFile(path.join(options.cwd,'a.txt'),'utf8')}`);
    const receipt=await options.toolHandler('task_tree_split_work',{reason:'两个独立剩余模块',jobs:jobs(['x','y'])});
    return {status:'completed',output:receipt.hostCompletion.output};
   }else await writeFile(path.join(options.cwd,`${id.slice(6)}.txt`),`子成果${await readFile(path.join(options.cwd,'shared.txt'),'utf8')}`);
  }
  return {status:'completed',output:'已保存成果'};
 },reviewTurn:async()=>{
  if(++checks===1)throw Object.assign(new Error('验收网络中断'),{code:'MODEL_HEADERS_TIMEOUT'});
  return {status:'completed',output:'{"verdict":"pass","reason":"已核对产物"}'};
 }});
 const run=await coordinator.start([jobs(['a'])[0],{...jobs(['large'])[0],deliverables:[],dependsOn:['a'],inputPaths:['a.txt']}],opts);
 const first=await coordinator.wait(run.id);await coordinator.drain();assert.equal(first.status,'failed',first.error);
 await coordinator.sendAgentMessage(run.id,{taskId:target,content:'更新共享产物的输入',clientMessageId:'delegated-input',mode:'resume'});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.deepEqual(calls,{a:target==='a'?2:1,large:2,'large.x':2,'large.y':2});
 for(const name of ['shared','x','y'])assert.match(await readFile(path.join(root,name+'.txt'),'utf8'),/新输入/);
 assert.equal(done.jobs.filter(job=>job.parentTaskId==='large').length,2,'recover existing children without duplicating subdivision');
});

test('a pending branch planner is not a broken dependency frontier when existing work finishes',async t=>{
 const {root,file}=await fixture(t);const work=Promise.withResolvers(),planning=Promise.withResolvers(),planner=Promise.withResolvers();
 let coordinator;
 t.after(async()=>{work.resolve();planner.resolve();await coordinator?.drain();});
 coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
  if(!id){planning.resolve();await planner.promise;return {status:'completed',output:JSON.stringify({job:{...jobs(['extra'])[0]}})};}
  if(id==='source-tree-delivery'){
   for(const name of ['a','b','extra'])await readFile(path.join(options.cwd,`${name}.txt`));
   await summarize(options,file,'已有和追加成果都已汇总。');
  }else{if(['a','b'].includes(id))await work.promise;await writeFile(path.join(options.cwd,`${id.startsWith('TARGET-branch-')?'extra':id}.txt`),id);}
  return {status:'completed',output:'实际完成'};
 },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"完整交付"}'})});
 const run=await coordinator.start(jobs(['a','b']),opts);
 const added=coordinator.addBranch(run.id,{nodeId:'TARGET',objective:'追加extra独立成果'});await planning.promise;work.resolve();
 let state;
 for(let i=0;i<500;i++){
  state=await coordinator.snapshot(run.id);
  if(state.jobs.filter(job=>['a','b'].includes(job.taskId)).every(job=>job.status==='completed'))break;
  await new Promise(resolve=>setTimeout(resolve,10));
 }
 await new Promise(resolve=>setTimeout(resolve,1200));state=await coordinator.snapshot(run.id);
 const waiting=state.jobs.find(job=>job.deliveryRole==='source-tree-summary');
 planner.resolve();await added;const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.notEqual(waiting.status,'blocked','pending planner is live work, not an unavailable dependency');
 assert.equal(done.status,'accepted',done.error);assert.match(await readFile(path.join(root,file),'utf8'),/已有和追加成果都已汇总/);
});

for(const incremental of [true,false])test(`concurrent duplicate appends create exactly one task and one stable summary frontier (${incremental?'incremental':'candidate'})`,async t=>{
 const {root,file}=await fixture(t);const gate=Promise.withResolvers(),ready=Promise.withResolvers();let entered=0,coordinator;
 t.after(async()=>{gate.resolve();await coordinator?.drain();});
 coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id.startsWith('source-tree-delivery'))await summarize(options,file,'并发追加已去重并交付。');
  else {if(['a','b'].includes(id)){if(++entered===2)ready.resolve();await gate.promise;}await writeFile(path.join(options.cwd,`${id}.txt`),id);}
  return {status:'completed',output:'已保存'};
 },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"完整交付"}'})});
 const run=await coordinator.start(jobs(['a','b']),{...opts,incremental});await ready.promise;
 const results=await Promise.allSettled([coordinator.append(run.id,{jobs:jobs(['extra'])}),coordinator.append(run.id,{jobs:jobs(['extra'])})]);
 gate.resolve();
 const duplicated=results.filter(result=>result.status==='fulfilled').length!==1;
 if(duplicated)await coordinator.stop(run.id);
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(results.filter(result=>result.status==='fulfilled').length,1,'same task id must be claimed once before materialization');
 assert.equal(done.jobs.filter(job=>job.taskId==='extra').length,1);
 assert.equal(done.status,'accepted',done.error);
});

test('missing source node fails before worker startup in candidate mode instead of requesting endless rewrites',async t=>{
 const {root}=await fixture(t);let calls=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async()=>{calls++;return {status:'failed',error:{code:'MODEL_PROVIDER_BLOCKED',message:'unexpected model request'}};}});
 t.after(()=>coordinator.drain());
 await assert.rejects(coordinator.start(jobs(['a']),{...opts,incremental:false,nodeId:'MISSING'}),{code:'SOURCE_TREE_NODE_NOT_FOUND'});
 assert.equal(calls,0);
});

test('final source correction returns to the source-owning worker with the same exact tree tools',async t=>{
 const {root,file}=await fixture(t,{folded:true});let reviews=0,repairs=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  await writeFile(path.join(options.cwd,'a.txt'),'implemented');await summarize(options,file,'甲模块已实施，结论仍需修正。');
  return {status:'completed',output:'实际产物已保存'};
 },repairTurn:async options=>{
  repairs++;
  assert.equal(options.environment.TASK_TREE_CONTEXT_TREE_FILE,file,'repair must retain source context rather than an unrelated execution subtree');
  assert.equal(options.environment.TASK_TREE_CONTEXT_NODE_ID,'TARGET');
  await summarize(options,file,'甲模块已实施，来源结论已根据证据修正。');
  return {status:'completed',output:'来源结论已修正'};
 },reviewTurn:async options=>{
  reviews++;
  if(reviews===1)return {status:'completed',output:JSON.stringify({verdict:'failed',reason:'来源结论与证据不符',issues:[{id:'source-state',problem:'根据已实施的甲模块修正来源结论',taskIds:['a'],files:[file],acceptanceCriteria:'当前来源节点准确描述甲模块'}]})};
  assert.match(await readFile(path.join(options.cwd,file),'utf8'),/根据证据修正/);
  return {status:'completed',output:'{"verdict":"pass","reason":"来源结论已与真实成果一致"}'};
 }});
 const run=await coordinator.start(jobs(['a']),opts);const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(repairs,1);assert.equal(reviews,2);
 assert.match(await readFile(path.join(root,file),'utf8'),/根据证据修正/);
});
