import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdaptiveNodeExecution, NODE_EXECUTION_TOOL, WORKER_SPLIT_TOOL, ADAPTIVE_NODE_INSTRUCTIONS } from './adaptive-node-execution.js';

test('direct coverage rejects an unowned user goal before checkpoint or model calls',async()=>{
 const handler=createAdaptiveNodeExecution({state:{},nodeId:'ROOT',treeScope:{tree:{}},coordinator:{},workspace:{async hasChanges(){assert.fail('invalid coverage cannot checkpoint');}}});
 assert.ok(NODE_EXECUTION_TOOL.function.parameters.properties.coverage);
 await assert.rejects(handler('task_tree_plan_execute',{jobs:[{taskId:'a',instruction:'实现入口A'},{taskId:'b',instruction:'实现入口B'}],coverage:[{goal:'实际入口可用',taskIds:['unknown']}]}),/coverage/);
});

test('known independent work delegates without a speculative admission handshake',()=>{
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/按工作量、独立交付性和耦合/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/当前轮直接启动分工/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/不要等自己逐项调查完才派发/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/独立来源、独立平台、独立模块/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/可观察验收/);
  assert.doesNotMatch(ADAPTIVE_NODE_INSTRUCTIONS,/不能由单人以相近轮次|若拆分后每支仍要走与单人相近/);
});

test('recursive work expands only unowned unfinished delivery with one shared-file owner',()=>{
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/只委派尚未完成且无人负责的范围/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/有就立即继续分工/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/公共接口、公共入口和共享文件由唯一明确负责人/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/不创建只负责再分组的中间层/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/不设固定人数或轮次/);
});

test('preparation starts independently and actual consumers retain their dependencies',()=>{
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/可提前准备的实现和验证立即并行/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/确实消费尚未产生结果的步骤才等待/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/inputPaths对应上游deliverables/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/非文件关系填写dependencyReason/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/同等质量/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/只有一个实质交付、真实纯串行链/);
});

test('both delegation tools expose immediate independent work and a safe terminal handoff',()=>{
  for(const tool of [NODE_EXECUTION_TOOL,WORKER_SPLIT_TOOL]){
    assert.match(tool.function.description,/独立来源、平台、模块/);
    assert.match(tool.function.description,/不设固定人数/);
    assert.match(tool.function.description,/最长依赖路径/);
    assert.match(tool.function.description,/唯一负责人/);
    assert.match(tool.function.description,/交棒后.*会话结束/);
    assert.doesNotMatch(tool.function.description,/不能由单人以相近轮次/);
  }
  assert.match(WORKER_SPLIT_TOOL.function.description,/只拆未完成、无人负责/);
  assert.match(WORKER_SPLIT_TOOL.function.description,/不把已知工作包挤成两三个大包/);
});

test('recursive split can declare a local shared interface without replacing the inherited contract',()=>{
  const contract=WORKER_SPLIT_TOOL.function.parameters.properties.sharedContract;
  assert.equal(contract?.type,'string');
  assert.match(contract.description,/补充/);
  assert.match(contract.description,/不得覆盖/);
  assert.ok(!WORKER_SPLIT_TOOL.function.parameters.required.includes('sharedContract'));
});

test('shared style is not an artifact dependency',()=>{
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/共享字段、术语、风格本身不构成依赖/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/父级约定继续生效/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/兄弟工作不重复/);
});

test('dependency contracts use produced inputs instead of treating prose as scheduling evidence',()=>{
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/inputPaths匹配上游deliverables或非文件dependencyReason/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/已有快照可直接复用/);
  assert.doesNotMatch(ADAPTIVE_NODE_INSTRUCTIONS,/明确消费语句或dependencyReason|宿主删除伪依赖/);
});

test('delivery example assigns independent final subtrees rather than research followed by assembly',()=>{
  const match=ADAPTIVE_NODE_INSTRUCTIONS.match(/task_tree_plan_execute\((\{[^\n]+\})\)/);
  assert.ok(match,'show the real delegation call, not only permission to split');
  const example=JSON.parse(match[1]);
  assert.ok(example.jobs.length>=2);
  assert.equal(new Set(example.jobs.map(job=>job.taskId)).size,example.jobs.length);
  assert.ok(example.jobs.every(job=>job.title&&job.instruction));
  assert.ok(example.jobs.filter(job=>!(job.dependsOn?.length)).length>=2);
  assert.match(example.sharedContract,/直接.*子树.*宿主合并/);
  assert.ok(example.jobs.every(job=>job.deliverables.length&&/分析.*直接写.*\.md/.test(job.instruction)),'each branch owns a final delivery');
  assert.ok(example.jobs.every(job=>!job.dependsOn?.length),'no default assembly tail');
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/片段不是最终交付/);
  assert.equal(ADAPTIVE_NODE_INSTRUCTIONS.split('task_tree_plan_execute(').length-1,1,'keep one delegation example, not duplicate policy blocks');
});

test('final acceptance only checks and returns concrete issues to original execution',()=>{
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/验收.*只读/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/原.*执行.*修复/);
  assert.match(ADAPTIVE_NODE_INSTRUCTIONS,/修复.*重验/);
  assert.doesNotMatch(ADAPTIVE_NODE_INSTRUCTIONS,/必要修复和复验在同一会话完成|最终检查同一会话将/);
});

test('adaptive delegation reuses the selected source and starts six tasks without a second planner', async () => {
  const operations = [];
  const jobs = Array.from({ length: 6 }, (_, i) => ({ taskId: `task${i}`, title: `交付${i}`, instruction: `完成独立交付${i}` }));
  const signal = new AbortController().signal;
  const contextMessages = [{ role: 'user', content: '本轮资料和历史' }];
  const historyMessages = [{ role: 'user', content: '本轮原始对话' },{role:'assistant',content:'早期独有约定'}];
  const state = { snapshotCommit: 'before-children' };
  const sharedContract = '接口：保存附件返回{id,url,mime}；失败返回{error}。';
  const coverage=[{goal:'用户实际入口可用',taskIds:['task0']}];
  const handler = createAdaptiveNodeExecution({ nodeId: 'N9', treeScope: { tree: { id: 'custom', path: 'trees/custom.md' } }, objective: '完成N9', state,
    contextMessages, historyMessages, workspace: { async hasChanges() { return false; }, async refresh() { operations.push('refresh'); } },
    coordinator: {
      async start(input, options) {
        assert.equal(input.length, 6); assert.ok(input.every(j => j.nodeId === 'N9'));
        assert.equal(options.treeId, 'custom'); assert.equal(options.subtree, 'trees/custom.md');
        assert.equal(options.signal, signal); assert.equal(options.incremental, true);
        assert.equal(options.ensureSourceTreeDelivery, true, 'host owns source delivery before parent completion');
        assert.equal(options.contextMessages, contextMessages);
        assert.equal(options.historyMessages, historyMessages);
        assert.equal(options.sharedContract, sharedContract);
        assert.deepEqual(options.coverage,coverage);
        operations.push('start'); return { id: 'run', jobs: input, status: 'queued' };
      },
      async wait() { operations.push('wait'); return { id: 'run', status: 'accepted', reviewRepairs:[{workspacePath:'/retained/repair',sourceTaskId:'task0',liveOutput:'private trace'.repeat(10000),timing:{large:'timing payload'}}], jobs: jobs.map(j => ({ ...j, status: 'completed', verificationReceipt:[{command:'node --test',ok:true,exitCode:0}] })), result: { appliedFiles: ['a.txt'],delivery:{output:'修复后的实际答复'} } }; }
    } });
  const result = await handler(NODE_EXECUTION_TOOL.function.name, { reason: '六个独立交付物', jobs, sharedContract, coverage,ensureSourceTreeDelivery:true }, { signal });
  assert.equal(result.ok, true); assert.deepEqual(operations, ['start', 'wait']);
  assert.equal(state.delegationReceipt.runId, result.runId);
  assert.equal(state.delegationReceipt.reviewRepairs[0].workspacePath,'/retained/repair','parent receives repair checkpoint locations instead of losing them at delegation boundary');
  assert.equal(state.delegationReceipt.reviewRepairs[0].liveOutput,undefined);
  assert.equal(state.delegationReceipt.reviewRepairs[0].timing,undefined);
  assert.deepEqual(state.delegationReceipt.jobs[0].verificationReceipt,[{command:'node --test',ok:true,exitCode:0}],
    'real child verification receipts must survive the adaptive handoff');
  assert.equal(result.hostCompletion.status,'completed','delegation ends the parent without another model round');
  assert.equal(result.hostCompletion.output,'修复后的实际答复','accepted repair delivers corrected answer instead of stale original output');
  assert.equal(Object.hasOwn(state, 'delegationBaseCommit'), false);
  await assert.rejects(handler(NODE_EXECUTION_TOOL.function.name, { jobs }, { signal }), /已提交/);
});

test('a failed final branch review stops the parent instead of reimplementing that branch', async () => {
  let refreshed = false;
  const handler = createAdaptiveNodeExecution({ state: {}, nodeId: 'A', treeScope: { tree: {} },
    workspace: { async hasChanges() { return false; }, async refresh() { refreshed = true; } },
    coordinator: { async start(jobs) { return { id: 'run', jobs }; }, async wait() { return { status: 'failed', jobs: [{ taskId: 'x', status: 'failed', reviewFailed: true, error: '检查修复失败：根因是接口不匹配' }], result: { appliedFiles: ['successful-sibling.txt'] } }; } }
  });
  await assert.rejects(handler(NODE_EXECUTION_TOOL.function.name, { jobs: [{ taskId: 'x',instruction:'核对接口' }, { taskId: 'y',instruction:'实现消费者' }] }), /接口不匹配/);
  assert.equal(refreshed, false, 'parent does not refresh an abandoned workspace');
});

test('ordinary accepted delegation delivers business conclusions instead of the checker verdict without another turn',async()=>{
  const jobs=[{taskId:'audit',title:'源码审计',instruction:'审计机制',status:'completed',output:'目录机制能按需取证，长期效果未证。'},
    {taskId:'experiment',title:'对照实验',instruction:'运行实验',status:'completed',output:'实跑40次；目录精确18/20，词法0/20；两组预算不等。'},
    {taskId:'source',deliveryRole:'source-tree-summary',status:'completed',output:'来源树已回写。'}];
  let waits=0;
  const handler=createAdaptiveNodeExecution({state:{},nodeId:'ROOT',treeScope:{tree:{id:'method',path:'task-tree.md'}},
    workspace:{async hasChanges(){return false;}},coordinator:{async start(){return {id:'r'};},async wait(){waits++;return {
      status:'accepted',jobs,review:{verdict:'pass',reason:'交付符合要求'},result:{summary:'仅流程状态',appliedFiles:['report.md']}};}}});
  const result=await handler(NODE_EXECUTION_TOOL.function.name,{jobs:jobs.slice(0,2)});
  assert.match(result.hostCompletion.output,/实跑40次；目录精确18\/20/);
  assert.match(result.hostCompletion.output,/长期效果未证/);
  assert.doesNotMatch(result.hostCompletion.output,/交付符合要求|仅流程状态/);
  assert.equal(waits,1);
});

test('cancelled delegation saves retained candidate and repair receipts before propagating abort',async()=>{
  const controller=new AbortController(),state={};
  const retainedWorkspaces=[{role:'review-candidate',workspacePath:'/kept/candidate'},{role:'repair-worker',workspacePath:'/kept/repair'}];
  const handler=createAdaptiveNodeExecution({state,nodeId:'ROOT',treeScope:{tree:{}},
    workspace:{async hasChanges(){return false;}},
    coordinator:{async start(){return {id:'cancelled'};},async wait(){controller.abort();return {id:'cancelled',status:'failed',jobs:[],workspacePath:'/kept/repair',retainedWorkspaces,reviewRepairs:[{workspacePath:'/kept/repair'}]};}}
  });
  await assert.rejects(handler(NODE_EXECUTION_TOOL.function.name,{jobs:[{taskId:'a',instruction:'核对接口'},{taskId:'b',instruction:'实现消费者'}]},{signal:controller.signal}),error=>{
    assert.equal(error.name,'AbortError');assert.deepEqual(error.retainedWorkspaces,retainedWorkspaces);return true;
  });
  assert.deepEqual(state.delegationReceipt.retainedWorkspaces,retainedWorkspaces);
  assert.equal(state.delegationReceipt.reviewRepairs[0].workspacePath,'/kept/repair');
});

test('a serial-only split and a cancelled request never checkpoint or start workers', async () => {
  let starts = 0;
  const make = dirty => createAdaptiveNodeExecution({ state: {}, nodeId: 'A', treeScope: { tree: {} },
    workspace: { async hasChanges() { return dirty; } }, coordinator: { async start() { starts++; } } });
  const jobs = [{ taskId: 'A', instruction: 'A', dependsOn: [] }, { taskId: 'B', instruction: 'B', dependsOn: ['A'] }];
  await assert.rejects(make(false)(NODE_EXECUTION_TOOL.function.name, { jobs }), /纯串行链/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(make(false)(NODE_EXECUTION_TOOL.function.name, { jobs }, { signal: controller.signal }), /abort/i);
  assert.equal(starts, 0);
});

test('invalid delivery criteria are corrected before checkpointing and do not consume the delegation opportunity',async()=>{
  let checkpoints=0,starts=0;
  const handler=createAdaptiveNodeExecution({state:{},nodeId:'ROOT',treeScope:{tree:{path:'task-tree.md'}},
    workspace:{async hasChanges(){return true;},async checkpoint(){checkpoints++;return {appliedFiles:[],treeChanges:[]}; }},
    coordinator:{async start(jobs){starts++;return {id:'fixed',jobs};},async wait(){return {status:'accepted',jobs:[],result:{}};}}});
  const jobs=[{taskId:'a',instruction:'更新代码',deliverables:[{path:'src/example.py',mode:'update',nodeIds:['N1']}]},
    {taskId:'b',instruction:'更新测试'}];
  await assert.rejects(handler(NODE_EXECUTION_TOOL.function.name,{jobs}),e=>e.code==='DELIVERY_CONTRACT_INVALID');
  assert.equal(checkpoints,0);assert.equal(starts,0);
  jobs[0].deliverables=[{path:'src/example.py',mode:'update'},{path:'task-tree.md',mode:'update',nodeIds:['N1']}];
  assert.equal((await handler(NODE_EXECUTION_TOOL.function.name,{jobs})).ok,true);
  assert.equal(checkpoints,1);assert.equal(starts,1);
});

test('delegation after editing checkpoints existing work and keeps its original review baseline', async () => {
  const state = {snapshotCommit:'original',workerPath:'private'};
  const checkpoint = {appliedFiles:['contract.js'],treeChanges:[]};
  const calls=[],progress=[];
  const handler=createAdaptiveNodeExecution({state,nodeId:'ROOT',treeScope:{tree:{id:'method',path:'task-tree.md'}},objective:'完整目标',
    onProgress:event=>progress.push(event),
    workspace:{async hasChanges(){return true;},async checkpoint(actual,details){
      assert.equal(typeof details.onNotification,'function');
      details.onNotification({method:'model/request-started',params:{round:2}});
      assert.equal(actual,state);assert.equal(details.objective,'完整目标');calls.push('checkpoint');return checkpoint;
    }},coordinator:{async start(jobs,options){
      assert.equal(options.reviewBaselineCommit,'original');assert.deepEqual(options.initialReceipt,checkpoint);
      calls.push('start');return {id:'expanded',jobs};
    },async wait(){return {status:'accepted',jobs:[],result:{appliedFiles:['contract.js','a.js','b.js']}};}}});
  const result=await handler(NODE_EXECUTION_TOOL.function.name,{reason:'发现两项独立剩余工作',jobs:[{taskId:'a',instruction:'核对接口'},{taskId:'b',instruction:'实现消费者'}]});
  assert.equal(result.ok,true);assert.deepEqual(calls,['checkpoint','start']);
  assert.ok(progress.some(event=>event.event==='merge_conflict_progress'&&event.detail.notification.params.round===2));
});

test('checkpoint infrastructure failure preserves validated plan and reports failed preparation before a retry',async()=>{
  const state={workerPath:'/retained/worker',snapshotCommit:'original'},events=[];
  let fail=true,starts=0;
  const handler=createAdaptiveNodeExecution({state,nodeId:'ROOT',treeScope:{tree:{id:'method',path:'task-tree.md'}},
    onProgress:event=>events.push(event),
    workspace:{async hasChanges(){return true;},async checkpoint(){
      if(fail)throw Object.assign(new Error('storage not available'),{code:'EACCES',workspacePath:'/retained/checkpoint'});
      return {appliedFiles:['saved.txt'],treeChanges:[]};
    }},coordinator:{async start(jobs){starts++;return {id:'real-parallel',jobs,status:'running'};},async wait(){return {status:'accepted',jobs:[],result:{}};}}});
  const args={reason:'two independent outputs',jobs:[{taskId:'a',instruction:'核对接口'},{taskId:'b',instruction:'实现消费者'}]};
  await assert.rejects(handler(NODE_EXECUTION_TOOL.function.name,args),error=>{
    assert.equal(error.code,'DELEGATION_PREPARATION_FAILED');
    assert.equal(error.causeCode,'EACCES');assert.equal(error.stage,'delegation-checkpoint');
    assert.equal(error.workspacePath,'/retained/checkpoint');return true;
  });
  assert.equal(starts,0);
  assert.equal(events.at(-1).event,'delegation_preparation_failed');
  assert.equal(events.at(-1).status,'failed');
  assert.deepEqual(state.pendingDelegation.jobs.map(j=>j.taskId),['a','b']);
  assert.equal(state.pendingDelegation.status,'failed');
  fail=false;
  assert.equal((await handler(NODE_EXECUTION_TOOL.function.name,args)).ok,true);
  assert.equal(starts,1);assert.equal(state.pendingDelegation.status,'started');
});


test('delegated infrastructure failure retains its code instead of inventing a failed review',async()=>{
  const failure={message:'checkout: no space left on device',code:'ENOSPC',stage:'workspace-checkout'};
  const handler=createAdaptiveNodeExecution({state:{},nodeId:'ROOT',treeScope:{tree:{}},
    workspace:{async hasChanges(){return false;}},coordinator:{async start(){return {id:'disk-full'};},
      async wait(){return {status:'failed',error:failure.message,failure,jobs:[],retainedWorkspaces:[{workspacePath:'/kept/original'}]};}}});
  const result=await handler(NODE_EXECUTION_TOOL.function.name,{jobs:[{taskId:'a',instruction:'实现A'},{taskId:'b',instruction:'实现B'}]});
  assert.equal(result.hostCompletion.error.code,'ENOSPC');
  assert.equal(result.hostCompletion.error.stage,'workspace-checkout');
  assert.deepEqual(result.failure,failure);
  assert.equal(result.hostCompletion.error.review,undefined);
});

test('invalid plans are rejected before checkpointing or touching the worker',async()=>{
  let touched=false;
  const cause=Object.assign(new Error('计划存在循环依赖'),{code:'PARALLEL_PLAN_INVALID'});
  const handler=createAdaptiveNodeExecution({state:{workerPath:'/worker'},nodeId:'ROOT',treeScope:{tree:{}},
    workspace:{async hasChanges(){touched=true;return true;},async checkpoint(){touched=true;}},
    coordinator:{async validatePlan(){throw cause;},async start(){throw cause;}}});
  await assert.rejects(handler('task_tree_plan_execute',{reason:'交付',jobs:[{taskId:'a',instruction:'实现A'},{taskId:'b',instruction:'实现B'}]}),error=>error===cause);
  assert.equal(touched,false,'a deterministic invalid plan must not trigger a potentially expensive checkpoint');
});

test('a new submitted plan cannot be replaced by the retained old parallel run',async()=>{
 const oldJobs=['old-a','old-b'].map(taskId=>({taskId,nodeId:'ROOT',title:taskId,instruction:`旧任务${taskId}`}));
 const submitted=['new-a','new-b'].map(taskId=>({taskId,title:taskId,instruction:`新任务${taskId}`}));
 let starts=0,resumes=0,validated=0,checkpoints=0;
 const state={workerPath:'/retained',snapshotCommit:'base'};
 const coordinator={snapshot:async()=>({jobs:oldJobs}),validatePlan:async jobs=>{validated++;return jobs;},
  start:async jobs=>{starts++;assert.deepEqual(jobs.map(j=>j.taskId),['new-a','new-b']);return {id:'new-run',status:'queued',jobs};},
  resume:async()=>{resumes++;return {id:'old-run',status:'queued',jobs:oldJobs};},
  wait:async id=>({id,status:'accepted',jobs:[]})};
 const workspace={hasChanges:async()=>true,checkpoint:async()=>{checkpoints++;return {appliedFiles:['preserved.txt']};}};
 const execute=createAdaptiveNodeExecution({coordinator,workspace,state,nodeId:'ROOT',treeScope:{tree:{id:'method',path:'task-tree.md'}},objective:'新用户目标',resumeRunId:'old-run'});
 const result=await execute(NODE_EXECUTION_TOOL.function.name,{reason:'两个新交付',jobs:submitted});
 assert.equal(resumes,0,'retained run is evidence, not permission to discard a submitted plan');
 assert.equal(starts,1);assert.equal(validated,1);assert.equal(checkpoints,1);assert.equal(result.runId,'new-run');
});

for(const change of ['none','objective','instruction','sharedContract','inputPaths','acceptanceCriteria','treeDeliveryRemoved','treeDeliveryUnchanged'])test(`retained plan comparison honors ${change} without replaying unchanged work`,async()=>{
 const jobs=['a','b'].map(taskId=>({taskId,nodeId:'ROOT',title:taskId,instruction:`交付${taskId}`,inputPaths:['source.txt']}));
 const old={objective:'原目标',sharedContract:'接口v1',acceptanceCriteria:['真实输入输出'],ensureSourceTreeDelivery:true,jobs:[...jobs,{taskId:'summary',deliveryRole:'source-tree-summary'}]};
 const args={reason:'独立交付',jobs:structuredClone(jobs),sharedContract:old.sharedContract,acceptanceCriteria:old.acceptanceCriteria};
 let objective=old.objective;
 if(change==='objective')objective='用户已修改目标';
 if(change==='instruction')args.jobs[0].instruction='新的实际要求';
 if(change==='sharedContract')args.sharedContract='接口v2';
 if(change==='inputPaths')args.jobs[0].inputPaths=['new-source.txt'];
 if(change==='acceptanceCriteria')args.acceptanceCriteria=['新的用户标准'];
 if(change==='treeDeliveryRemoved')args.ensureSourceTreeDelivery=false;
 if(change==='treeDeliveryUnchanged')args.ensureSourceTreeDelivery=true;
 let started=0,resumed=0;
 const coordinator={snapshot:async()=>old,validatePlan:async jobs=>jobs,start:async()=>{started++;return{id:'new',jobs:[]};},resume:async()=>{resumed++;return{id:'old',jobs:[]};},wait:async id=>({id,status:'accepted',jobs:[]})};
 const execute=createAdaptiveNodeExecution({coordinator,workspace:{hasChanges:async()=>false},state:{},nodeId:'ROOT',treeScope:{tree:{id:'method',path:'task-tree.md'}},objective,resumeRunId:'old'});
 await execute(NODE_EXECUTION_TOOL.function.name,args);
 const unchanged=['none','treeDeliveryUnchanged'].includes(change);
 assert.equal(resumed,unchanged?1:0);assert.equal(started,unchanged?0:1);
});

test('delegation exposes checkpoint merge progress and switches stage before coordinator startup',async()=>{
  const state={},events=[];
  const handler=createAdaptiveNodeExecution({state,nodeId:'ROOT',treeScope:{tree:{path:'task-tree.md'}},onProgress:e=>events.push(e),
    workspace:{async hasChanges(){return true;},async checkpoint(s,details){
      assert.equal(typeof details.onPhase,'function');details.onPhase('merging','正在解决真实冲突');
      assert.equal(typeof details.onTiming,'function');details.onTiming({role:'delegation-workspace',operation:'accept',durationMs:5,status:'completed'});
      return {appliedFiles:[],treeChanges:[]};}},
    coordinator:{async start(){assert.equal(state.pendingDelegation.stage,'delegation-start');return {id:'run'};},async wait(){return {status:'accepted',jobs:[],result:{}};}}});
  await handler(NODE_EXECUTION_TOOL.function.name,{jobs:[{taskId:'a',instruction:'实现a'},{taskId:'b',instruction:'实现b'}]});
  assert.ok(events.some(e=>e.phase==='merging'&&e.message==='正在解决真实冲突'));
  assert.ok(events.some(e=>e.phase==='delegation-start'));
  assert.ok(events.some(e=>e.event==='delegation_timing'&&e.detail.operation==='accept'));
});


test('adaptive entry accepts a shared producer followed by six independent complete modules',async()=>{
  const jobs=[{taskId:'common',title:'公共输入',instruction:'准备公共输入'},...Array.from({length:6},(_,i)=>({taskId:`module${i}`,title:`完整模块${i}`,instruction:`实现和验证模块${i}`,dependsOn:['common'],dependencyReason:'读取公共输入'}))];
  let starts=0;
  const handler=createAdaptiveNodeExecution({state:{},nodeId:'ROOT',treeScope:{tree:{}},workspace:{async hasChanges(){return false;}},
    coordinator:{async start(received){starts++;assert.deepEqual(received.map(job=>job.taskId),jobs.map(job=>job.taskId));return {id:'frontier'};},async wait(){return {status:'accepted',jobs:[],result:{}};}}});
  assert.equal((await handler(NODE_EXECUTION_TOOL.function.name,{jobs})).ok,true);assert.equal(starts,1);
});
