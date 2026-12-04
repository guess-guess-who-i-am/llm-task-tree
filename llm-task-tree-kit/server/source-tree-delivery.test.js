import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createParallelCodexCoordinator,buildWorkerPrompt,addSourceTreeDeliveryJob} from './codex-coordinator.js';
import {patchNodeFields} from './tree-node-patch.js';
import {createAdaptiveNodeExecution,NODE_EXECUTION_TOOL} from './adaptive-node-execution.js';

const graph=(id,result='旧状态')=>`# LLM Task Graph\n## ${id} - 当前任务\n- Problem: 交付全部成果\n- Completion: 进行中\n- CurrentResult: ${result}\n- NextIdea: 继续执行\n# GraphState\n- Current: ${id}\n- Next: ${id}\n# Edges\n`;

test('a pending source receipt absorbs new independent work without another summary stage',()=>{
 const tree={id:'method',path:'trees/current.md'},target={tree,nodeId:'ROOT',reuseTerminal:false};
 const initial=addSourceTreeDeliveryJob([{taskId:'a',dependsOn:[]},{taskId:'b',dependsOn:[]}],target);
 const summary=initial.at(-1);summary.status='queued';
 const input=[...initial,{taskId:'c',dependsOn:[]}],before=JSON.stringify(input);
 const result=addSourceTreeDeliveryJob(input,target);
 assert.equal(result.filter(job=>job.deliveryRole==='source-tree-summary').length,1);
 assert.deepEqual(result.find(job=>job.taskId===summary.taskId).dependsOn.sort(),['a','b','c']);
 assert.equal(JSON.stringify(input),before,'planning must not mutate already shared jobs');
});
for(const boundary of ['different-tree','different-node','running','completed','started','paused','failed','blocked-started','downstream'])test(`source receipt reuse preserves ${boundary} boundary`,()=>{
 const tree={id:'method',path:'trees/current.md'},target={tree,nodeId:'ROOT',reuseTerminal:false};
 const initial=addSourceTreeDeliveryJob([{taskId:'a',dependsOn:[]},{taskId:'b',dependsOn:[]}],target);
 const summary=initial.at(-1);summary.status='queued';
 if(['running','completed','paused','failed'].includes(boundary))summary.status=boundary;
 if(boundary==='blocked-started'){summary.status='blocked';summary.startedAt='2026-11-14T00:00:00Z';}
 if(boundary==='started')summary.startedAt='2026-11-14T00:00:00Z';
 const nextTarget=boundary==='different-tree'?{...target,tree:{id:'other',path:'trees/other.md'}}:
  boundary==='different-node'?{...target,nodeId:'OTHER'}:target;
 const input=[...initial,{taskId:'c',dependsOn:boundary==='downstream'?[summary.taskId]:[]}];
 const result=addSourceTreeDeliveryJob(input,nextTarget);
 assert.equal(result.filter(job=>job.deliveryRole==='source-tree-summary').length,2);
 assert.deepEqual(result.find(job=>job.taskId===summary.taskId),summary,'do not rewrite a different or already started receipt');
 assert.ok(result.at(-1).dependsOn.includes('c'));
});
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

test('adding a final business owner while workers run removes the redundant queued source stage',{timeout:30000},async t=>{
 const {root,file}=await fixture(t);let release;const gate=new Promise(resolve=>{release=resolve;});let run;
 const starts=[];
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];starts.push(id);
  if(id==='a'||id==='b'){
   await gate;await writeFile(path.join(options.cwd,`${id}.txt`),id);
  }else{
   for(const name of ['a','b'])await readFile(path.join(options.cwd,`${name}.txt`));
   await summarize(options,file,'全部业务完成，来源状态已更新。');
  }
  return {status:'completed',output:'delivered'};
 },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"fixture"}'})});
 t.after(async()=>{release();if(run)await coordinator.stop(run.id);await coordinator.drain();});
 run=await coordinator.start(jobs(['a','b']),opts);
 try{
  const changed=await coordinator.append(run.id,{jobs:[{taskId:'final',nodeId:'TARGET',instruction:'deliver the integrated business result',dependsOn:['a','b'],dependencyReason:'consume both implementations',
   deliverables:[{path:file,mode:'update',nodeIds:['TARGET']}]}]});
  assert.equal(changed.jobs.filter(j=>j.deliveryRole==='source-tree-summary').length,0,'the final business owner can write the same source state directly');
 }finally{release();}
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.deepEqual(starts.sort(),['a','b','final']);
});
const jobs=ids=>ids.map(taskId=>({taskId,nodeId:'TARGET',title:taskId,instruction:`交付${taskId}模块`,deliverables:[{path:`${taskId}.txt`,mode:'update'}]}));
const opts={treeId:'selected',nodeId:'TARGET',incremental:true,finalReviewOnly:true,ensureSourceTreeDelivery:true,objective:'完成全部模块并回写当前节点'};

for(const required of [false,true])test(`folded source is a deliverable only when requested (required=${required})`,{timeout:30000},async t=>{
 const {root,file}=await fixture(t,{folded:true});
 const before=await readFile(path.join(root,file),'utf8');
 const calls=[];let checks=0,runId;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];calls.push(id);
  if(id!=='source-tree-delivery')await writeFile(path.join(options.cwd,id+'.txt'),id);
  return {status:'completed',output:id+' 功能已落实'};
 },reviewTurn:async options=>{
  checks++;for(const id of ['a','b'])assert.equal(await readFile(path.join(options.cwd,id+'.txt'),'utf8'),id);
  return {status:'completed',output:'{"verdict":"pass","reason":"业务产物存在"}'};
 }});
 t.after(()=>coordinator.drain());
 const execute=createAdaptiveNodeExecution({
  coordinator,workspace:{hasChanges:async()=>false},state:{},nodeId:'TARGET',treeScope:{tree:{id:'selected',path:'trees/selected.md'}},
  objective:required?'完成两项功能并实际回写当前节点':'实现分阶段访谈和聊天分析',
  onProgress:progress=>{if(progress.id)runId=progress.id;}
 });
 const delivery=await execute(NODE_EXECUTION_TOOL.function.name,{reason:'独立功能可并行',jobs:jobs(['a','b']),...(required?{ensureSourceTreeDelivery:true}:{})});
 if(required){
  assert.equal(delivery.ok,false);
  assert.match(delivery.error,/来源节点交付尚未核实/);
 }else assert.equal(delivery.ok,true,delivery.error);
 const done=await coordinator.get(runId);
 assert.equal(await readFile(path.join(root,file),'utf8'),before);
 if(required)assert.equal(done.deliveryTarget.status,'unverified');
 else {
  assert.equal(done.deliveryTarget,null);
  assert.deepEqual(calls.sort(),['a','b']);
  assert.equal(checks,1);
  assert.deepEqual(done.result.treeChanges,[]);
 }
});

test('source summary receives completed dependency answers and real integration receipts instead of rediscovering them',()=>{
 const prompt=buildWorkerPrompt({taskId:'source',nodeId:'TARGET',deliveryRole:'source-tree-summary',sourceTreePath:'trees/selected.md',
  instruction:'汇总当前任务',dependsOn:['a'],writeSet:[]},'',[],{jobs:[
   {taskId:'a',title:'实验',status:'completed',output:'已执行40次，精确18/20；预算不等。',appliedFiles:['report.md'],
    treeChanges:[{treePath:'trees/selected.md',changes:[{nodeId:'TARGET',field:'CurrentResult',before:'旧',after:'真实对比'}]}]},
   {taskId:'unrelated',status:'completed',output:'无关任务不注入'}]});
 assert.match(prompt,/已执行40次，精确18\/20/);
 assert.match(prompt,/report.md/);assert.match(prompt,/真实对比/);
 assert.doesNotMatch(prompt,/无关任务不注入/);
 assert.match(prompt,/不重新运行实验或重复全量验收/);
});

test('large dependency inventories become directory references without losing conclusions, exact entrypoints or gaps',()=>{
 const paths=['docs/report.md','research/results/summary.json',...Array.from({length:3200},(_,i)=>`research/results/subjects/patient-${i}/prediction.json`)];
 const prompt=buildWorkerPrompt({taskId:'join',nodeId:'TARGET',sourceTreePath:'trees/selected.md',instruction:'整合真实研究成果',dependsOn:['a'],writeSet:[],
  dependencyInventories:{a:{path:'/shared/run/deliveries/a.json',files:paths.length}}},'',[],{id:'run',jobs:[
  {taskId:'a',title:'研究',status:'completed',output:'验证通过23项；尚无真实新增，不能宣称科学效度。',appliedFiles:paths,
   deliverables:[{path:'docs/report.md'},{path:'research/results'}],
   treeChanges:[{treePath:'trees/selected.md',changes:[{nodeId:'TARGET',field:'CurrentResult',after:'保留限制'}]}]}]});
 const payload=JSON.parse(prompt.split('\n').find(line=>line.startsWith('【已合入分支交付】')).split('：').slice(1).join('：'))[0];
 assert.ok(Buffer.byteLength(prompt)<20000,`unexpected ${Buffer.byteLength(prompt)}-byte handoff`);
 assert.doesNotMatch(prompt,/patient-3199|patient-0\//);
 assert.match(prompt,/docs\/report\.md/);assert.match(prompt,/research\/results/);
 assert.match(prompt,/尚无真实新增/);assert.match(prompt,/不能宣称科学效度/);assert.match(prompt,/保留限制/);
 assert.equal(payload.files.count,paths.length);
 assert.deepEqual(payload.fileInventory,{path:'/shared/run/deliveries/a.json',files:paths.length});
 assert.ok(payload.files.locations.some(item=>item.path==='research/results/'&&item.changedFiles===3201));
});

test('ordinary dependent workers also receive the compact upstream conclusion without replaying raw inventories',()=>{
 const prompt=buildWorkerPrompt({taskId:'consumer',nodeId:'B',instruction:'基于结果继续实现',dependsOn:['a'],writeSet:[]},'',[],{jobs:[
  {taskId:'a',status:'completed',output:'接口已验证；真实数据仍缺失。',appliedFiles:['src/a.js','src/b.js']}]});
 assert.match(prompt,/接口已验证；真实数据仍缺失/);
 assert.match(prompt,/src\//);assert.doesNotMatch(prompt,/src\/a.js|src\/b.js/);
});

test('fan-in worker references a lossless handoff once instead of resending every producer transcript',()=>{
 const peers=Array.from({length:85},(_,i)=>({taskId:`source-${i}`,title:`模块 ${i}`,status:'completed',
   output:`原报告 ${i}：`+'逐条核验与边界说明。'.repeat(80),appliedFiles:[`src/${i}.js`]}));
 const prompt=buildWorkerPrompt({taskId:'final',nodeId:'TARGET',instruction:'完成最终发布；保留未验证项',writeSet:[],
   dependsOn:peers.map(p=>p.taskId),dependencyHandoff:{path:'/project/.task-tree-runs/delivery-inventories/all.json',branches:85}},'',peers,{jobs:peers});
 assert.match(prompt,/完成最终发布；保留未验证项/);
 assert.match(prompt,/85/);
 assert.match(prompt,/delivery-inventories\/all\.json/);
 assert.doesNotMatch(prompt,/原报告 84|逐条核验与边界说明/);
 assert.ok(Buffer.byteLength(prompt)<16000,`${Buffer.byteLength(prompt)} bytes`);
});

test('downstream worker can retrieve every exact merged path from a real inventory, including undeclared and deleted paths',{timeout:15000},async t=>{
 const {root,file}=await fixture(t);let inventory;
 await writeFile(path.join(root,'obsolete.txt'),'superseded result');
 await writeFile(path.join(root,'external-reference.txt'),'source data belongs to the project');
 const names=Array.from({length:65},(_,i)=>`results/person-${i}.txt`);
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id==='a'){
   await mkdir(path.join(options.cwd,'results'),{recursive:true});for(const name of names)await writeFile(path.join(options.cwd,name),name);
   await rm(path.join(options.cwd,'obsolete.txt'),{force:true});
   await rm(path.join(options.cwd,'external-reference.txt'),{force:true});
   await writeFile(path.join(options.cwd,'a.txt'),'entry');
   return {status:'completed',output:'65个结果已生成；尚有外部条件缺口。'};
  }
  if(id==='b'){await writeFile(path.join(options.cwd,'b.txt'),'independent result');return {status:'completed',output:'独立结果完成'};}
  const payload=JSON.parse(options.prompt.split('\n').find(line=>line.startsWith('【已合入分支交付】')).split('：').slice(1).join('：')).find(item=>item.taskId==='a');
  inventory=JSON.parse(await readFile(payload.fileInventory.path,'utf8'));
  assert.equal(inventory.taskId,'a');assert.equal(inventory.runId,run.id);
  assert.ok(inventory.appliedFiles.includes('obsolete.txt'));
  await assert.rejects(readFile(path.join(options.cwd,'obsolete.txt')),{code:'ENOENT'});
  assert.ok(!inventory.appliedFiles.includes('external-reference.txt'));
  assert.equal(await readFile(path.join(options.cwd,'external-reference.txt'),'utf8'),'source data belongs to the project');
  for(const name of names){assert.ok(inventory.appliedFiles.includes(name));assert.equal(await readFile(path.join(options.cwd,name),'utf8'),name);}
  assert.doesNotMatch(options.prompt,/person-64\.txt/);assert.match(options.prompt,/外部条件缺口/);
  await summarize(options,file,'65份实际结果已整合；外部缺口保留。');return {status:'completed',output:'整合完成，缺口已保留'};
 },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"已核对成果与限制"}'})});
 const [producer,sibling]=jobs(['a','b']);
 producer.deliverables.push({path:'obsolete.txt',mode:'delete'});
 const run=await coordinator.start([producer,sibling,{...jobs(['join'])[0],deliverables:[{path:file,mode:'update',nodeIds:['TARGET']}],dependsOn:['a','b'],dependencyReason:'消费全部实际产物'}],opts);t.after(()=>coordinator.stop(run.id));const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.ok(inventory.appliedFiles.includes('a.txt'));
});

for(const incremental of [true,false])for(const folded of [false,true])test(`source delivery updates exact ${folded?'folded descendant':'selected tree'} in ${incremental?'incremental':'candidate'} mode without touching another ROOT`,async t=>{
 const {root,file,main,stub}=await fixture(t,{folded});let checks=0,summaries=0;
 const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id==='source-tree-delivery'){
   summaries++;assert.equal(options.environment.TASK_TREE_CONTEXT_NODE_ID,'TARGET');
   assert.equal(options.environment.TASK_TREE_MAINTENANCE_OWNER,undefined,'source tree delivery remains worker-owned');
   assert.equal(options.environment.TASK_TREE_CONTEXT_TREE_FILE,file);
   assert.ok(!options.tools.some(tool=>tool.function.name==='task_tree_split_work'),'one source receipt is indivisible');
   for(const name of ['a','b'])assert.equal(await readFile(path.join(options.cwd,`${name}.txt`),'utf8'),name);
   await summarize(options,file,'甲乙成果已交付，相关用例通过。');
  }else await writeFile(path.join(options.cwd,`${id}.txt`),id);
  return {status:'completed',output:`${id} 已保存`};
 },reviewTurn:async options=>{
  checks++;const source=await readFile(path.join(options.cwd,file),'utf8');
  assert.match(source,/甲乙成果已交付，相关用例通过/);assert.match(source,/- Completion: 进行中/);
  return {status:'completed',output:'{"verdict":"pass","reason":"真实模块与来源树均已核对"}'};
 }});
 const run=await coordinator.start(jobs(['a','b']),{...opts,incremental});const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(checks,1);assert.equal(summaries,1,'independent leaves need one real business source owner');
 assert.match(await readFile(path.join(root,file),'utf8'),/甲乙成果已交付，相关用例通过/);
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
   await summarize(options,file,'甲乙已由终端任务整合，验证通过。');
  }
  await writeFile(path.join(options.cwd,`${id}.txt`),id);return {status:'completed',output:`${id} 完成`};
 },reviewTurn:async()=>{checks++;return {status:'completed',output:'{"verdict":"pass","reason":"整合与来源树已核对"}'};}});
 const run=await coordinator.start([...jobs(['a','b']),{...jobs(['join'])[0],nodeId:terminalNode,dependsOn:['a','b'],dependencyReason:'必须读取甲乙的实际产物后整合'}],opts);
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(calls.length,3);assert.equal(calls.at(-1),'join');assert.equal(checks,1);
 assert.equal(done.deliveryTarget.status,'applied');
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
 assert.equal(reviewed.a,'新输入');assert.equal(reviewed.b,'派生自新输入');assert.equal(reviewed.d,'再次派生自新输入');assert.match(reviewed.tree,/输入：新输入；派生成果：再次派生自新输入/);
 assert.match(await readFile(path.join(root,file),'utf8'),/输入：新输入；派生成果：再次派生自新输入/);
 assert.equal(await readFile(path.join(root,'b.txt'),'utf8'),'派生自新输入');
 assert.equal(done.deliveryTarget.status,'applied');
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
 const waiting=state.status;
 planner.resolve();await added;const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.notEqual(waiting,'blocked','pending planner is live work, not an unavailable dependency');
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


test('a source receipt blocked only on dependencies is still pending and absorbs recursive work',()=>{
 const target={tree:{id:'method',path:'trees/current.md'},nodeId:'ROOT',reuseTerminal:false};
 const initial=addSourceTreeDeliveryJob([{taskId:'a',dependsOn:[]},{taskId:'b',dependsOn:[]}],target);
 initial.at(-1).status='blocked';
 const result=addSourceTreeDeliveryJob([...initial,{taskId:'nested-child',dependsOn:[]}],target);
 assert.equal(result.filter(job=>job.deliveryRole==='source-tree-summary').length,1);
 assert.ok(result.find(job=>job.deliveryRole==='source-tree-summary').dependsOn.includes('nested-child'));
});

test('append after an upstream failure reuses the unstarted dependency-blocked source owner',{timeout:15000},async t=>{
 let coordinator,run;
 t.after(async()=>{if(run)await coordinator.stop(run.id);await coordinator?.drain();});
 const {root,file}=await fixture(t);
 coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id==='a')return {status:'failed',output:'',error:{message:'fixture temporary provider failure'}};
  if(id.startsWith('source-tree-delivery'))await summarize(options,file,'fixture');
  else await writeFile(path.join(options.cwd,`${id}.txt`),id);
  return {status:'completed',output:'done'};
 },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"fixture"}'})});
 run=await coordinator.start(jobs(['a','b']),opts);
 const failed=await coordinator.wait(run.id);assert.equal(failed.status,'failed');
 assert.equal(failed.jobs.find(job=>job.taskId==='source-tree-delivery').status,'blocked');
 const appended=await coordinator.append(run.id,{jobs:jobs(['nested-child'])});
 assert.equal(appended.jobs.filter(job=>job.taskId.startsWith('source-tree-delivery')).length,1);
});

test('delegated parent receipts do not manufacture a second terminal source owner',()=>{
 const target={tree:{id:'method',path:'trees/current.md'},nodeId:'ROOT'};
 const input=[{taskId:'parent',status:'completed',splitChildren:['left','right'],dependsOn:[]},
  {taskId:'left',dependsOn:[]},{taskId:'right',dependsOn:[]},
  {taskId:'finalize',instruction:'整合',dependsOn:['left','right'],deliverables:[{path:target.tree.path,nodeIds:['ROOT'],mode:'update'}]}];
 const result=addSourceTreeDeliveryJob(input,target);
 assert.equal(result.length,input.length);assert.equal(result.filter(job=>job.deliveryRole==='source-tree-summary').length,0);
});

test('recursive split retains the original final source owner without extra serial summary Agents',{timeout:30000},async t=>{
 let coordinator,run;let summaries=0;
 t.after(async()=>{if(run)await coordinator.stop(run.id);await coordinator?.drain();});
 const {root,file}=await fixture(t);coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)[1];
  if(id==='large'){
   const receipt=await options.toolHandler('task_tree_split_work',{reason:'独立剩余模块',jobs:jobs(['left','right'])});
   return {status:'completed',output:receipt.hostCompletion.output};
  }
  if(id==='finalize'||id.startsWith('source-tree-delivery')){
   if(id!=='finalize')summaries++;
   await summarize(options,file,'子包和最终结果已经交付。');
   if(id==='finalize')await writeFile(path.join(options.cwd,'finalize.txt'),'finalize');
  }else await writeFile(path.join(options.cwd,`${id.split('.').at(-1)}.txt`),id);
  return {status:'completed',output:'done'};
 },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"fixture"}'})});
 run=await coordinator.start([...jobs(['large']),{...jobs(['finalize'])[0],dependsOn:['large'],dependencyReason:'消费子包',deliverables:[{path:'finalize.txt',mode:'update'},{path:file,mode:'update',nodeIds:['TARGET']}]}],opts);
 const done=await coordinator.wait(run.id);assert.equal(done.status,'accepted',done.error);assert.equal(summaries,0);
 assert.equal(done.jobs.filter(job=>job.taskId.startsWith('source-tree-delivery')).length,0);
});

test('restored old queue removes four unstarted summaries and resumes completed business evidence without replay',{timeout:30000},async t=>{
 let first,restored,run;const starts=[];
 t.after(async()=>{if(run){await first?.stop(run.id);await restored?.stop(run.id);}await first?.drain();await restored?.drain();});
 const {root,file}=await fixture(t);
 const options={projectRoot:root,reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"fixture"}'})};
 first=createParallelCodexCoordinator({...options,startTurn:async o=>{
  const id=o.prompt.match(/^Task id: (.+)$/m)[1];starts.push(id);
  if(id==='a')return {status:'failed',error:{message:'fixture failure before recovery'}};
  await writeFile(path.join(o.cwd,`${id}.txt`),id);return {status:'completed',output:'done'};
 }});
 run=await first.start([...jobs(['a','b']),{...jobs(['finalize'])[0],dependsOn:['a','b'],dependencyReason:'消费全部子包',
  deliverables:[{path:file,mode:'update',nodeIds:['TARGET']},{path:'finalize.txt',mode:'update'}]}],opts);
 assert.equal((await first.wait(run.id)).status,'failed');await first.drain();
 // Reproduce an already-persisted queue while no process owns this fixture.
 const planFile=path.join(root,'.task-tree-runs',`${run.id}.json`),plan=JSON.parse(await readFile(planFile,'utf8'));
 for(let i=1;i<=4;i++)plan.jobs.push({taskId:`old-summary-${i}`,nodeId:'TARGET',title:'来源汇总',instruction:'回写同一来源节点',
  status:'queued',threadId:'',turnId:'',deliveryRole:'source-tree-summary',
  dependsOn:[i===1?'finalize':`old-summary-${i-1}`],writeSet:[file],deliverables:[{path:file,mode:'update',nodeIds:['TARGET']}]});
 await writeFile(planFile,JSON.stringify(plan));
 restored=createParallelCodexCoordinator({...options,startTurn:async o=>{
  const id=o.prompt.match(/^Task id: (.+)$/m)[1];starts.push(id);
  if(id==='finalize'){assert.equal(await readFile(path.join(o.cwd,'b.txt'),'utf8'),'b');await summarize(o,file,'恢复后完整交付。');}
  await writeFile(path.join(o.cwd,`${id}.txt`),id);return {status:'completed',output:'done'};
 }});
 await restored.resume(run.id);const done=await restored.wait(run.id);await restored.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(done.jobs.length,3);
 assert.equal(starts.filter(id=>id==='a').length,2);assert.equal(starts.filter(id=>id==='b').length,1);
 assert.equal(starts.filter(id=>id==='finalize').length,1);assert.equal(starts.length,4);
 assert.match(await readFile(path.join(root,file),'utf8'),/恢复后完整交付/);
});
