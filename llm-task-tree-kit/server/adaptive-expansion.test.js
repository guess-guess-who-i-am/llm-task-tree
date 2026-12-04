import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {createAdaptiveNodeExecution,NODE_EXECUTION_TOOL} from './adaptive-node-execution.js';
import {registerReviewInputs} from './review-input-materials.js';
import {patchNodeFields} from './tree-node-patch.js';

const tree='# LLM Task Graph\n## ROOT - 动态并行\n- Problem: 完成全部交付\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

test('recursive contracts do not turn a downstream directory owner into an upstream prerequisite',{timeout:30000},async t=>{
  let coordinator,run;const starts=[];const parallel=deferred();let activeChildren=0;
  const root=await fixture(t,async()=>{if(run)await coordinator.stop(run.id);await coordinator?.drain();});
  await mkdir(path.join(root,'docs'));
  await writeFile(path.join(root,'docs','existing.md'),'existing input');
  coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];starts.push(id);
    if(id==='parent'){
      const receipt=await options.toolHandler('task_tree_split_work',{reason:'two independent implementations and their contract',jobs:[
        ...['a','b'].map(taskId=>({taskId,instruction:`implement ${taskId}`,inputPaths:['docs/existing.md'],deliverables:[{path:`docs/${taskId}.md`,mode:'update'}]})),
        {taskId:'contract',instruction:'combine implementation contracts',inputPaths:['docs/a.md','docs/b.md'],deliverables:[{path:'docs/contract.md',mode:'update'}],dependsOn:['a','b']}
      ]});
      return {status:'completed',output:receipt.hostCompletion.output};
    }
    if(['parent.a','parent.b'].includes(id)){
      if(++activeChildren===2)parallel.resolve();
      await parallel.promise;
    }
    if(id==='parent.contract')for(const name of ['a','b'])await readFile(path.join(options.cwd,`docs/${name}.md`));
    if(id==='final')await readFile(path.join(options.cwd,'docs/contract.md'));
    await writeFile(path.join(options.cwd,`docs/${id.split('.').at(-1)}.md`),id);
    return {status:'completed',output:id};
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"all implementations and contract exist"}'})});
  run=await coordinator.start([
    {taskId:'parent',nodeId:'ROOT',instruction:'implement both modules',deliverables:[{path:'docs/contract.md',mode:'update'}]},
    {taskId:'final',nodeId:'ROOT',instruction:'deliver the combined implementation',dependsOn:['parent'],dependencyReason:'consume complete implementation',deliverables:[{path:'docs',mode:'update'}]}
  ],{nodeId:'ROOT',incremental:true,objective:'deliver both modules'});
  const result=await coordinator.wait(run.id);
  assert.equal(result.status,'accepted',result.error);
  assert.equal(starts[0],'parent');
  assert.deepEqual(starts.slice(1,3).sort(),['parent.a','parent.b'],
    'independent children may enter in either order; both must start before their consumer');
  assert.deepEqual(starts.slice(3),['parent.contract','final']);
});

test('existing files in another job output directory are available snapshots, missing files still wait',async t=>{
  const root=await fixture(t);await mkdir(path.join(root,'src'));
  await writeFile(path.join(root,'src','existing.js'),'existing');
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async()=>{}});
  const existingJobs=[{taskId:'producer',deliverables:[{path:'src/existing.js',mode:'update'},{path:'src/new.js',mode:'update'}],dependsOn:[]}];
  const validated=await coordinator.validatePlan([
    {taskId:'snapshot',nodeId:'ROOT',instruction:'read existing source',inputPaths:['src'],deliverables:[{path:'report.md',mode:'update'}]}
  ],{knownTaskIds:['producer'],existingJobs});
  assert.deepEqual(validated[0].dependsOn,[],'an existing directory snapshot does not consume every future child');
  const consumeNew=()=>coordinator.validatePlan([
    {taskId:'consumer',nodeId:'ROOT',instruction:'consume new source',inputPaths:['src/new.js'],deliverables:[{path:'report.md',mode:'update'}]}
  ],{knownTaskIds:['producer'],existingJobs});
  assert.deepEqual((await consumeNew())[0].dependsOn,['producer'],'an explicitly consumed missing src/new.js is a real prerequisite');
  await writeFile(path.join(root,'src','new.js'),'now available');
  assert.deepEqual((await consumeNew())[0].dependsOn,[],'the actual new file is now available');
  assert.deepEqual((await coordinator.validatePlan([
    {taskId:'snapshot',nodeId:'ROOT',instruction:'read existing source',inputPaths:['src'],deliverables:[{path:'report.md',mode:'update'}]}
  ],{knownTaskIds:['producer'],existingJobs}))[0].dependsOn,[]);
});
async function fixture(t,drain=async()=>{}){
  const root=await mkdtemp(path.join(os.tmpdir(),'adaptive-expansion-'));
  t.after(async()=>{await drain();await rm(root,{recursive:true,force:true});});
  await writeFile(path.join(root,'task-tree.md'),tree);return root;
}

test('declared ignored inputs survive root to worker to child to the single final reviewer', {timeout:30000},async t=>{
  const root=await fixture(t);let checks=0,children=0;
  await writeFile(path.join(root,'.gitignore'),'local/\n');
  await mkdir(path.join(root,'local'));
  await writeFile(path.join(root,'local','root.json'),'root-input');
  await registerReviewInputs(root,{action:'register',paths:['local/root.json']});
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];
    assert.equal(await readFile(path.join(options.cwd,'local/root.json'),'utf8'),'root-input');
    if(id==='large'){
      await writeFile(path.join(options.cwd,'input-analysis.txt'),'已核对root输入；剩余两批使用相同字段');
      await writeFile(path.join(options.cwd,'local/parent.json'),'parent-input');
      await registerReviewInputs(options.cwd,{action:'register',paths:['local/parent.json']});
      const split=await options.toolHandler('task_tree_split_work',{reason:'两份独立片段共享已登记输入',jobs:['a','b'].map(taskId=>({taskId,instruction:`完成${taskId}`}))});
      return {status:'completed',output:split.hostCompletion.output};
    }
    if(id.startsWith('large.')){
      children++;
      assert.equal(await readFile(path.join(options.cwd,'local/parent.json'),'utf8'),'parent-input');
      assert.match(options.prompt,/只读输入|检查输入/);
    }
    await writeFile(path.join(options.cwd,`${id}.txt`),id);
    return {status:'completed',output:`已交付${id}`};
  },reviewTurn:async options=>{
    checks++;
    assert.equal(await readFile(path.join(options.cwd,'local/root.json'),'utf8'),'root-input');
    assert.equal(await readFile(path.join(options.cwd,'local/parent.json'),'utf8'),'parent-input');
    for(const file of ['large.a.txt','large.b.txt','sibling.txt'])await readFile(path.join(options.cwd,file));
    return {status:'completed',output:'{"verdict":"pass","reason":"片段与实际输入均已验证"}'};
  }});
  const run=await coordinator.start(['large','sibling'].map(taskId=>({taskId,nodeId:'ROOT',instruction:`交付${taskId}`})),{nodeId:'ROOT',incremental:true,objective:'完整交付'});
  const result=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(result.status,'accepted',result.error);assert.equal(children,2);assert.equal(checks,1);
  assert.ok(result.jobs.find(job=>job.taskId==='large').reviewInputs.fileCount>=2);
  assert.ok(!result.result.appliedFiles.some(file=>file.startsWith('local/')||file.includes('review-inputs')),'input channel must not leak into deliverables');
});

test('recursive append validates inputs against the checkpointed parent rather than the unmerged live project', {timeout:30000},async t=>{
  let coordinator,splitAttempted=false;const children=new Set();
  const root=await fixture(t,()=>coordinator?.drain());
  coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];
    if(id==='parent'){
      await writeFile(path.join(options.cwd,'interface.txt'),'frozen parent input');
      splitAttempted=true;
      const receipt=await options.toolHandler('task_tree_split_work',{reason:'two independent implementations share the prepared interface',
        jobs:['a','b'].map(taskId=>({taskId,instruction:`implement ${taskId}`,inputPaths:['interface.txt'],deliverables:[{path:`${taskId}.txt`,mode:'update'}]}))});
      return {status:'completed',output:receipt.hostCompletion.output};
    }
    assert.equal(await readFile(path.join(options.cwd,'interface.txt'),'utf8'),'frozen parent input');
    await writeFile(path.join(options.cwd,`${id.split('.').at(-1)}.txt`),id);children.add(id);
    return {status:'completed',output:id};
  },reviewTurn:async options=>{
    for(const file of ['interface.txt','a.txt','b.txt'])await readFile(path.join(options.cwd,file));
    return {status:'completed',output:'{"verdict":"pass","reason":"all checkpoint inputs and outputs are present"}'};
  }});
  const run=await coordinator.start([{taskId:'parent',nodeId:'ROOT',instruction:'prepare interface and implement two independent outputs',
    deliverables:['interface.txt','a.txt','b.txt'].map(path=>({path,mode:'update'}))}],{nodeId:'ROOT',incremental:true,objective:'complete both implementations'});
  let timer;const timed=Symbol('stalled');
  const result=await Promise.race([coordinator.wait(run.id),new Promise(resolve=>{timer=setTimeout(()=>resolve(timed),12000);})]);
  clearTimeout(timer);
  if(result===timed){await coordinator.stop(run.id);assert.fail('children waited on the parent whose scheduling identity they already replaced');}
  assert.equal(splitAttempted,true);assert.equal(result.status,'accepted',result.error);
  assert.deepEqual([...children].sort(),['parent.a','parent.b']);
  assert.ok(result.jobs.filter(j=>j.parentTaskId==='parent').every(j=>!j.dependsOn.includes('parent')));
});

test('edited parent hands off its interface and all results receive one final review', {timeout:30000}, async t=>{
  let coordinator;
  const root=await fixture(t,()=>coordinator?.drain());
  const direct=createDirectNodeWorkspace({projectRoot:root});
  const state=await direct.prepare('parent');let checks=0;
  await writeFile(path.join(state.workerPath,'interface.txt'),'共同输入');
  await writeFile(path.join(root,'unrelated.txt'),'用户并发修改');
  coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    assert.equal(await readFile(path.join(options.cwd,'interface.txt'),'utf8'),'共同输入');
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];
    if(id==='source-tree-delivery'){
      for(const file of ['a.txt','b.txt'])await readFile(path.join(options.cwd,file));
      const {patchNodeFields}=await import('./tree-node-patch.js');
      const file=path.join(options.cwd,'task-tree.md');
      await writeFile(file,patchNodeFields(await readFile(file,'utf8'),'ROOT',{CurrentResult:'接口和两个分支成果已交付。'}).markdown);
      return {status:'completed',output:'已回写来源节点'};
    }
    await writeFile(path.join(options.cwd,`${id}.txt`),id);return {status:'completed',output:id};
  },reviewTurn:async options=>{
    checks++;
    const manifest=JSON.parse(await readFile(path.join(options.cwd,'.task-tree-runs/coordination-evidence.json'),'utf8'));
    assert.ok(manifest.initialReceipt.appliedFiles.includes('interface.txt'));
    for(const file of ['interface.txt','a.txt','b.txt','unrelated.txt'])await readFile(path.join(options.cwd,file));
    return {status:'completed',output:'{"verdict":"pass","reason":"全部交付已验证"}'};
  }});
  const handler=createAdaptiveNodeExecution({coordinator,workspace:direct,state,nodeId:'ROOT',treeScope:{tree:{id:'method',path:'task-tree.md'}},objective:'完整交付'});
  const result=await handler(NODE_EXECUTION_TOOL.function.name,{reason:'实现接口后发现可独立处理',jobs:['a','b'].map(taskId=>({taskId,title:taskId,instruction:`完成${taskId}`}))});
  assert.equal(result.ok,true,result.error);assert.equal(checks,1);
  assert.ok(result.appliedFiles.includes('interface.txt'));
  assert.equal(await readFile(path.join(root,'unrelated.txt'),'utf8'),'用户并发修改');
  await direct.finish(state,{status:'completed'});assert.equal(checks,1);
});

test('running worker splits remaining work in the same pipeline while its sibling continues', {timeout:30000}, async t=>{
  let coordinator;
  const sibling=deferred(),bothChildren=deferred();let children=0,peak=0,active=0,checks=0;
  const root=await fixture(t,()=>{sibling.resolve();return coordinator?.drain();});
  coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];
    if(id==='large'){
      await writeFile(path.join(options.cwd,'shared-interface.txt'),'输入已就绪');
      assert.ok(options.tools.some(tool=>tool.function.name==='task_tree_split_work'),'workers need an executable split tool');
      const result=await options.toolHandler('task_tree_split_work',{reason:'发现两批独立数据',jobs:['a','b'].map(taskId=>({taskId,title:taskId,instruction:`完成数据批次${taskId}`}))});
      assert.equal(result.ok,true);assert.equal(result.hostCompletion.status,'completed');
      const repeated=await options.toolHandler('task_tree_split_work',{reason:'网络重复投递',jobs:[]});
      assert.deepEqual(repeated.taskIds,result.taskIds,'a retried handoff must not spawn duplicate children');
      return {status:'completed',output:result.hostCompletion.output};
    }
    if(id==='consumer'){
      assert.equal(children,2);
      for(const file of ['large.a.txt','large.b.txt'])await readFile(path.join(options.cwd,file));
    }
    else if(id==='sibling'){await sibling.promise;await writeFile(path.join(options.cwd,'sibling.txt'),'sibling');}
    else{
      assert.equal(await readFile(path.join(options.cwd,'shared-interface.txt'),'utf8'),'输入已就绪');
      peak=Math.max(peak,++active);if(++children===2)bothChildren.resolve();
      await bothChildren.promise;
      await writeFile(path.join(options.cwd,`${id.replaceAll('/','_')}.txt`),id);active--;sibling.resolve();
    }
    return {status:'completed',output:id};
  },reviewTurn:async options=>{checks++;assert.equal(children,2);await readFile(path.join(options.cwd,'shared-interface.txt'));
    return {status:'completed',output:'{"verdict":"pass","reason":"动态拆分全部完成"}'};}});
  const run=await coordinator.start(['large','sibling','consumer'].map(taskId=>({taskId,nodeId:'ROOT',instruction:`完成${taskId}`,dependsOn:taskId==='consumer'?['large']:[]})),{nodeId:'ROOT',incremental:true,objective:'完整大任务',sharedContract:'输入使用shared-interface.txt'});
  const result=await coordinator.wait(run.id);
  assert.equal(result.status,'accepted',result.error);assert.equal(peak,2);assert.equal(checks,1);
  assert.equal(result.jobs.length,5);
  assert.equal(result.jobs.find(job=>job.taskId==='large').status,'delegated');
  assert.equal(result.jobs.find(job=>job.taskId==='large').deliveryStatus,'delivered');
  assert.ok(result.jobs.filter(job=>job.taskId!=='large').every(job=>job.status==='completed'));
  assert.deepEqual(result.jobs.find(job=>job.taskId==='consumer').dependsOn,['large.a','large.b']);
  const plan=JSON.parse(await readFile(path.join(root,result.branchTree.planPath),'utf8'));
  assert.deepEqual(plan.jobs.find(job=>job.taskId==='consumer').dependsOn,['large.a','large.b']);
  assert.ok(plan.jobs.every(job=>job.executionNodeId),'saved plan retains every execution identity');
  assert.ok(result.events.some(event=>event.type==='worker_subdivided'));
});

test('a subdivision cannot make its downstream consumer a prerequisite or publish edits on invalid input', {timeout:30000}, async t=>{
  const root=await fixture(t);let checks=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];
    if(id==='large'){
      await writeFile(path.join(options.cwd,'partial.txt'),'尚未交付');
      await assert.rejects(options.toolHandler('task_tree_split_work',{reason:'错误依赖',jobs:[
        {taskId:'one',instruction:'独立一'},{taskId:'two',instruction:'独立二'},
        {taskId:'three',instruction:'等待消费者',dependsOn:['consumer']}
      ]}),/循环|环|cycle/i);
      await assert.rejects(readFile(path.join(root,'partial.txt')),{code:'ENOENT'});
    }
    return {status:'completed',output:id};
  },reviewTurn:async()=>{checks++;return {status:'completed',output:'{"verdict":"pass","reason":"未接受错误拆分"}'};}});
  const run=await coordinator.start([{taskId:'large',nodeId:'ROOT',instruction:'大任务'},
    {taskId:'consumer',nodeId:'ROOT',instruction:'消费者',dependsOn:['large']}],{incremental:true,nodeId:'ROOT'});
  const result=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(result.status,'accepted',result.error);assert.equal(result.jobs.length,2);assert.equal(checks,1);
});

test('children can finish directly while recursive splitting stays available, keeping shared contract and one final review', {timeout:30000}, async t=>{
  const root=await fixture(t);let checks=0;
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];
    assert.match(options.prompt,/相同接口v3/);
    if(id==='large'){
      await writeFile(path.join(options.cwd,'scope-analysis.txt'),'已确认group与leaf互不依赖');
      const names=['group','leaf'];
      const result=await options.toolHandler('task_tree_split_work',{reason:'发现独立剩余部分',jobs:names.map(taskId=>({taskId,instruction:`交付${taskId}`}))});
      return {status:'completed',output:result.hostCompletion.output};
    }
    if(id==='large.group'){
      assert.ok(options.tools.some(tool=>tool.function.name==='task_tree_split_work'));
      await assert.rejects(options.toolHandler('task_tree_split_work',{jobs:[{taskId:'one'},{taskId:'two'}]}),error=>error.code==='SPLIT_EMPTY_TASK');
      for(const part of ['one','two'])await writeFile(path.join(options.cwd,`${id}.${part}.txt`),part);
    }
    if(id==='consumer')for(const file of ['large.leaf','large.group.one','large.group.two'])await readFile(path.join(options.cwd,`${file}.txt`));
    else await writeFile(path.join(options.cwd,`${id}.txt`),id);
    return {status:'completed',output:id};
  },reviewTurn:async()=>{checks++;return {status:'completed',output:'{"verdict":"pass","reason":"递归拆分全部交付"}'};}});
  const run=await coordinator.start([{taskId:'large',nodeId:'ROOT',instruction:'完成大任务'},
    {taskId:'consumer',nodeId:'ROOT',instruction:'读取全部结果',dependsOn:['large']}],{incremental:true,nodeId:'ROOT',sharedContract:'相同接口v3'});
  const result=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(result.status,'accepted',result.error);assert.equal(checks,1);
  assert.deepEqual(new Set(result.jobs.find(job=>job.taskId==='consumer').dependsOn),new Set(['large.leaf','large.group']));
  assert.equal(result.executionTree.nodes.find(node=>node.id==='large.group').parentId,'large');
});

test('100 ready workers execute in waves of at most 20 using isolated Git worktrees', {timeout:180000}, async t=>{
  let coordinator;
  let barrier=deferred();let arrived=0,active=0,peak=0;
  const root=await fixture(t,()=>{barrier.resolve();return coordinator?.drain();});
  const started=performance.now();let lastStarted=0;
  coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];
    peak=Math.max(peak,++active);
    const wave=barrier;
    if(++arrived%20===0){lastStarted=performance.now();barrier=deferred();wave.resolve();}
    await wave.promise;active--;return {status:'completed',output:`${id}已完成只读任务`};
  }});
  const run=await coordinator.start(Array.from({length:100},(_,i)=>({taskId:`data-${i}`,nodeId:'ROOT',instruction:`读取独立数据分片${i}`})),{nodeId:'ROOT',incremental:true});
  const result=await coordinator.wait(run.id);
  assert.equal(result.status,'accepted',result.error);assert.equal(peak,20);assert.equal(arrived,100);
  assert.equal(new Set(result.jobs.map(job=>job.contextKey)).size,100);
  t.diagnostic(JSON.stringify({peak,workers:100,allStartedMs:Math.round(lastStarted-started),totalMs:Math.round(performance.now()-started)}));
});

for (const globalContract of ['', '全局接口：结果必须包含 id。']) test(`recursive delegation preserves inherited and supplemental interfaces (${globalContract ? 'global' : 'local parent'})`, {timeout:30000}, async t=>{
  const root=await fixture(t);
  const parentContract=globalContract || '父分支接口：输入使用 {patientId}。';
  const supplement='子分工接口：输出包含 {score, evidence}。';
  const nestedSupplement='孙分工接口：evidence 使用来源路径。';
  const behaviorContract={preserve:['正式报告必须保留分析依据'],replace:['旧.profile-chart结构允许替换']};
  const seen=[];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];seen.push(id);
    assert.ok(options.prompt.includes(parentContract),`${id} must retain its ancestor interface`);
    assert.ok(options.prompt.includes(behaviorContract.preserve[0]),`${id} must retain business behavior`);
    assert.ok(options.prompt.includes(behaviorContract.replace[0]),`${id} must retain replacement boundary`);
    if(id!=='parent')assert.ok(options.prompt.includes(supplement),`${id} must receive the supplemental child interface`);
    if(id.startsWith('parent.group.'))assert.ok(options.prompt.includes(nestedSupplement),`${id} must receive the nested interface`);
    if(id==='parent'||id==='parent.group'){
      await writeFile(path.join(options.cwd,`${id}.checkpoint.txt`),'范围已核对');
      const result=await options.toolHandler('task_tree_split_work',{reason:'独立剩余交付',sharedContract:id==='parent'?supplement:nestedSupplement,
        jobs:(id==='parent'?['group','leaf']:['one','two']).map(taskId=>({taskId,title:taskId,instruction:`独立交付 ${taskId}`}))});
      return {status:'completed',output:result.hostCompletion.output};
    }
    await writeFile(path.join(options.cwd,`${id}.txt`),id);return {status:'completed',output:id};
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"全部递归接口均保留"}'})});
  const run=await coordinator.start([{taskId:'parent',nodeId:'ROOT',instruction:'完成独立成果',sharedContract:parentContract,behaviorContract}],
    {incremental:true,nodeId:'ROOT',sharedContract:globalContract});
  const result=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(result.status,'accepted',result.error);
  assert.deepEqual(seen.sort(),['parent','parent.group','parent.group.one','parent.group.two','parent.leaf']);
  for(const child of result.jobs.filter(job=>job.taskId!=='parent')){
    assert.ok(child.sharedContract.includes(parentContract));assert.ok(child.sharedContract.includes(supplement));
    if(child.taskId.startsWith('parent.group.'))assert.ok(child.sharedContract.includes(nestedSupplement));
  }
});

test('standalone planner execution exposes recursive delegation and delivers children through one final review', {timeout:30000}, async t=>{
  const root=await fixture(t);let planned=0,checked=0;const called=[];
  const coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    if(options.prompt.includes('Automatic Parallel Planner')){
      planned++;
      return {status:'completed',output:JSON.stringify({summary:'两个独立成果',sharedContract:'使用现有接口。',
        coverage:[{goal:'交付完整实现',taskIds:['parent','sibling']}],jobs:['parent','sibling'].map(taskId=>({taskId,nodeId:'ROOT',title:taskId,instruction:`交付 ${taskId}`,writeSet:[],dependsOn:[]}))})};
    }
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];called.push(id);
    assert.ok(options.tools.some(tool=>tool.function.name==='task_tree_split_work'),`${id}: standalone planner workers need the recursive split tool`);
    if(id==='parent'){
      await writeFile(path.join(options.cwd,'parent.checkpoint.txt'),'已核对两个独立剩余成果');
      const result=await options.toolHandler('task_tree_split_work',{reason:'两份独立剩余成果',jobs:['one','two'].map(taskId=>({taskId,instruction:`独立交付 ${taskId}`}))});
      return {status:'completed',output:result.hostCompletion.output};
    }
    await writeFile(path.join(options.cwd,`${id}.txt`),id);return {status:'completed',output:id};
  },reviewTurn:async options=>{
    checked++;
    for(const id of ['parent.one','parent.two','sibling'])assert.equal(await readFile(path.join(options.cwd,`${id}.txt`),'utf8'),id);
    return {status:'completed',output:'{"verdict":"pass","reason":"完整实现已合入"}'};
  }});
  const run=await coordinator.plan({nodeId:'ROOT',objective:'交付完整实现'});
  const result=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(result.status,'accepted',result.error);assert.equal(planned,1);assert.equal(checked,1);
  assert.deepEqual(called.sort(),['parent','parent.one','parent.two','sibling']);
  for(const id of ['parent.one','parent.two','sibling'])assert.equal(await readFile(path.join(root,`${id}.txt`),'utf8'),id);
});


test('recursively created execution reports share their seeded Git baseline without a merge resolver', {timeout:30000},async t=>{
  let coordinator,checks=0,resolvers=0;
  const root=await fixture(t,()=>coordinator?.drain());
  coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    if(options.tools?.some(tool=>tool.function.name==='merge_conflict_read')){
      resolvers++;
      throw new Error('independent execution reports must not create an add/add conflict');
    }
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];
    if(id==='parent'){
      const result=await options.toolHandler('task_tree_split_work',{reason:'two independent code files',jobs:['a','b'].map(taskId=>({taskId,instruction:`implement ${taskId}`}))});
      return {status:'completed',output:result.hostCompletion.output};
    }
    assert.equal(options.environment.TASK_TREE_CONTEXT_NODE_ID,'ROOT','default model context is the content source');
    const relative=options.prompt.match(/^Branch subtree: (.+)$/m)[1];
    const node=options.prompt.match(/^Execution node: (.+)$/m)[1];
    const file=path.join(options.cwd,relative);
    const before=await readFile(file,'utf8');
    assert.match(before,/尚未执行/);
    const live=path.join(root,relative);
    await writeFile(live,patchNodeFields(await readFile(live,'utf8'),node,{Notes:'用户在执行期间补充的说明必须保留。'}).markdown);
    await writeFile(file,patchNodeFields(before,node,{Completion:'已完成',CurrentResult:`${id}功能已实现并验证。`,NextIdea:'交由宿主整合。'}).markdown);
    await writeFile(path.join(options.cwd,`${id}.txt`),`implemented ${id}`);
    return {status:'completed',output:`${id} delivered`};
  },reviewTurn:async()=>{checks++;return {status:'completed',output:'{"verdict":"pass","reason":"two code files and reports preserved"}'};}});
  const run=await coordinator.start([{taskId:'parent',nodeId:'ROOT',instruction:'implement two independent files'}],{nodeId:'ROOT',incremental:true,objective:'deliver both'});
  const result=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(result.status,'accepted',result.error);
  assert.equal(resolvers,0,'metadata initialization must not call a model merge resolver');
  assert.equal(checks,1);
  for(const job of result.jobs.filter(job=>job.parentTaskId==='parent')){
    assert.equal(await readFile(path.join(root,`${job.taskId}.txt`),'utf8'),`implemented ${job.taskId}`);
    assert.match(await readFile(path.join(root,job.subtreeFile),'utf8'),new RegExp(`${job.taskId}功能已实现并验证`));
    assert.match(await readFile(path.join(root,job.subtreeFile),'utf8'),/用户在执行期间补充的说明必须保留/);
  }
});

test('resumed recursive workers retain their seed baseline and partial report without absorbing output into it', {timeout:30000},async t=>{
  let coordinator;const calls=new Map();
  const root=await fixture(t,()=>coordinator?.drain());
  const options={projectRoot:root,startTurn:async options=>{
    if(options.tools?.some(tool=>tool.function.name==='merge_conflict_read'))throw new Error('unexpected report conflict');
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];
    calls.set(id,(calls.get(id)||0)+1);
    if(id==='parent'){
      const split=await options.toolHandler('task_tree_split_work',{reason:'independent outputs',jobs:['a','b'].map(taskId=>({taskId,instruction:`deliver ${taskId}`}))});
      return {status:'completed',output:split.hostCompletion.output};
    }
    assert.equal(options.environment.TASK_TREE_CONTEXT_NODE_ID,'ROOT');
    const file=path.join(options.cwd,options.prompt.match(/^Branch subtree: (.+)$/m)[1]);
    const node=options.prompt.match(/^Execution node: (.+)$/m)[1];
    const before=await readFile(file,'utf8');
    if(id==='parent.a'&&calls.get(id)===2){
      assert.match(before,/本支已有部分成果/);
      assert.equal(await readFile(path.join(options.cwd,'parent.a.txt'),'utf8'),'partial');
    }
    const partial=id==='parent.a'&&calls.get(id)===1;
    await writeFile(file,patchNodeFields(before,node,{CurrentResult:partial?'本支已有部分成果，继续完成。':`${id}全部交付。`}).markdown);
    await writeFile(path.join(options.cwd,`${id}.txt`),partial?'partial':'complete');
    if(partial)return {status:'failed',error:new Error('fixture model unavailable after partial output')};
    return {status:'completed',output:'delivered'};
  },reviewTurn:async()=>({status:'completed',output:'{"verdict":"pass","reason":"both outputs and reports preserved"}'})};
  coordinator=createParallelCodexCoordinator(options);
  const run=await coordinator.start([{taskId:'parent',nodeId:'ROOT',instruction:'deliver two independent outputs'}],{nodeId:'ROOT',incremental:true,objective:'deliver both'});
  assert.equal((await coordinator.wait(run.id)).status,'failed');await coordinator.drain();
  const saved=JSON.parse(await readFile(path.join(root,'.task-tree-runs',`${run.id}.json`),'utf8'));
  const baseline=saved.jobs.find(job=>job.taskId==='parent.a').sourceCommit;
  coordinator=createParallelCodexCoordinator(options);await coordinator.resume(run.id);
  const result=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(result.status,'accepted',result.error);
  assert.equal(calls.get('parent.a'),2);assert.equal(calls.get('parent.b'),1);
  const completed=JSON.parse(await readFile(path.join(root,'.task-tree-runs',`${run.id}.json`),'utf8'));
  assert.equal(completed.jobs.find(job=>job.taskId==='parent.a').sourceCommit,baseline);
  assert.equal(await readFile(path.join(root,'parent.a.txt'),'utf8'),'complete');
});

test('split rejection distinguishes serial work and inferred dependency on the running parent without changing dependencies', {timeout:30000},async t=>{
  let coordinator;const errors=[];
  const root=await fixture(t,()=>coordinator?.drain());
  coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const serial=[{taskId:'a',instruction:'prepare the shared schema'},
      {taskId:'b',instruction:'consume the schema',dependsOn:['a']}];
    const waiting=[{taskId:'a',instruction:'implement the first independent module',inputPaths:['future-parent.txt']},
      {taskId:'b',instruction:'implement the second independent module',inputPaths:['future-parent.txt']}];
    for(const [input,reason] of [[serial,'serial-only'],[waiting,'waiting-existing']]){
      const original=JSON.stringify(input);
      await assert.rejects(options.toolHandler('task_tree_split_work',{reason:'test actual frontier',jobs:input}),error=>{
        assert.equal(error.code,'SPLIT_NO_PARALLEL_FRONTIER');
        assert.equal(error.frontier.reason,reason);
        errors.push(error);
        return true;
      });
      assert.equal(JSON.stringify(input),original,'failure diagnostics never rewrite declared inputs or dependencies');
    }
    await writeFile(path.join(options.cwd,'future-parent.txt'),'parent completed its real deliverable');
    return {status:'completed',output:'parent delivered without submitting invalid children'};
  }});
  const run=await coordinator.start([{taskId:'parent',nodeId:'ROOT',instruction:'deliver shared parent file',deliverables:[{path:'future-parent.txt',mode:'update'}]}],{nodeId:'ROOT',incremental:true,objective:'keep true dependencies'});
  const result=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(result.status,'accepted',result.error);assert.equal(result.jobs.length,1);
  const [serial,waiting]=errors;
  assert.deepEqual(serial.frontier.ready,['parent.a']);
  assert.deepEqual(serial.frontier.blocked,[{taskId:'parent.b',dependencies:[{taskId:'parent.a',kind:'proposed',status:'planned'}]}]);
  assert.match(serial.message,/纯串行/);assert.match(serial.message,/parent\.b/);
  assert.deepEqual(waiting.frontier.ready,[]);
  assert.deepEqual(waiting.frontier.blocked.map(item=>item.dependencies),[
    [{taskId:'parent',kind:'existing',status:'running'}],[{taskId:'parent',kind:'existing',status:'running'}]
  ]);
  assert.match(waiting.message,/等待现有/);assert.match(waiting.message,/parent.*running/);
  assert.match(waiting.message,/inputPaths/);assert.match(waiting.message,/deliverables/);
});


test('recursive split accepts a later parallel wave waiting on an existing independent producer', {timeout:30000},async t=>{
  let coordinator;const release=deferred();let children=0;
  const root=await fixture(t,()=>{release.resolve();return coordinator?.drain();});
  coordinator=createParallelCodexCoordinator({projectRoot:root,startTurn:async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)[1];
    if(id==='upstream'){await release.promise;await writeFile(path.join(options.cwd,'source.txt'),'shared input');}
    else if(id==='parent'){
      try{
        const split=await options.toolHandler('task_tree_split_work',{reason:'两份独立成果等待已有上游',jobs:['a','b'].map(taskId=>({taskId,instruction:`完成独立成果${taskId}`,inputPaths:['source.txt']}))});
        assert.equal(split.ok,true);
      }finally{release.resolve();}
    }else if(id.startsWith('parent.')){
      assert.equal(await readFile(path.join(options.cwd,'source.txt'),'utf8'),'shared input');
      children++;await writeFile(path.join(options.cwd,`${id}.txt`),id);
    }
    return {status:'completed',output:`已交付${id}`};
  }});
  const run=await coordinator.start([{taskId:'parent',nodeId:'ROOT',instruction:'完成两个下游成果'},
    {taskId:'upstream',nodeId:'ROOT',instruction:'交付真实共享输入',deliverables:[{path:'source.txt',mode:'update'}]}],{nodeId:'ROOT',incremental:true,objective:'等待已有输入后并行完成'});
  const result=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(result.status,'accepted',result.error);assert.equal(children,2);
  for(const id of ['a','b'])assert.equal(await readFile(path.join(root,`parent.${id}.txt`),'utf8'),`parent.${id}`);
});
