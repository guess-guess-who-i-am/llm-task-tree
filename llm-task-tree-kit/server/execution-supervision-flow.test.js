import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,copyFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';

async function publishCheckpoint(options,resume){
 await options.toolHandler('task_tree_peer_exchange',{resume});
 options.onNotification({method:'tool/completed',params:{toolCallId:'checkpoint',toolName:'task_tree_peer_exchange',result:{ok:true}}});
}

test('real worker notifications keep an initial missing-file probe local, then escalate only a consumed repeated failure',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'supervision-local-recovery-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 原任务\n- Problem: 完成原任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const localRepairDone=Promise.withResolvers(),repeat=Promise.withResolvers(),observed=Promise.withResolvers();let calls=0;
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async commit(){return 'base';},
  async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,reviewTurn:null,
  supervisorTurn:async options=>{calls++;const details=await options.toolHandler('task_tree_supervision_inspect',{taskIds:['a']});assert.match(details.branches[0].error,/exit 1/);observed.resolve();return {status:'completed',output:'持续失败需要协调'};},
  startTurn:async options=>{
   if(options.prompt.includes('Task id: a')){
    const emit=(id,name,args,result)=>{
     options.onNotification({method:'tool/started',params:{toolCallId:id,toolName:name,arguments:args}});
     options.onNotification({method:'tool/completed',params:{toolCallId:id,toolName:name,result}});
    };
    emit('probe','exec_command',{command:'read expected output'},{ok:false,exitCode:1});
    options.onNotification({method:'model/request-sent',params:{round:2}});
    emit('repair','apply_patch',{patch:'create expected output'},{ok:true});
    emit('verify','exec_command',{command:'node verify.mjs'},{ok:true,exitCode:0});localRepairDone.resolve();
    await repeat.promise;
    emit('repeat','exec_command',{command:'read expected output'},{ok:false,exitCode:1});
   }
   await observed.promise;return {status:'completed',output:'业务产物已保留'};
  }});
 const initial=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'原任务A',writeSet:[],dependsOn:[]},{taskId:'b',nodeId:'ROOT',instruction:'原任务B',writeSet:[],dependsOn:[]}],{finalReviewOnly:true});
 try{
  await localRepairDone.promise;await new Promise(resolve=>setTimeout(resolve,20));assert.equal(calls,0,'original worker repaired locally without a paid observer');
  repeat.resolve();const done=await coordinator.wait(initial.id);await coordinator.drain();assert.equal(done.status,'accepted',done.error);assert.ok(calls>=1);
 }finally{repeat.resolve();observed.resolve();}
});

test('real coordinator startup stays free of paid supervision until a worker publishes business evidence',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'supervision-static-start-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 原任务\n- Problem: 完成原任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const bothStarted=Promise.withResolvers(),publish=Promise.withResolvers(),observed=Promise.withResolvers();let started=0,calls=0;
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async commit(){return 'base';},
  async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,reviewTurn:null,
  supervisorTurn:async options=>{calls++;assert.match(options.prompt,/真实字段不符合冻结接口/);observed.resolve();return {status:'completed',output:'已核对接口差异'};},
  startTurn:async options=>{
   if(++started===2)bothStarted.resolve();
   options.onNotification({method:'tool/completed',params:{toolName:'read_file',result:{ok:true}}});
   options.onNotification({method:'item/completed',params:{item:{type:'agentMessage',text:'正在按原计划读取资料'}}});
   await publish.promise;
   if(options.prompt.includes('Task id: a'))await publishCheckpoint(options,'真实字段不符合冻结接口，需要协调原消费者');
   await observed.promise;return {status:'completed',output:'实际工作已完成'};
  }});
 const initial=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'独立交付A',writeSet:[],dependsOn:[]},{taskId:'b',nodeId:'ROOT',instruction:'独立交付B',writeSet:[],dependsOn:[]}],{finalReviewOnly:true});
 await bothStarted.promise;await new Promise(resolve=>setTimeout(resolve,20));assert.equal(calls,0,'no business evidence exists before release');
 publish.resolve();const done=await coordinator.wait(initial.id);await coordinator.drain();assert.equal(done.status,'accepted',done.error);assert.ok(calls>=1);
});

test('a successful retry of the same invocation clears stale supervision error, unrelated success does not',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'supervision-resolved-tool-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 原任务\n- Problem: 完成原任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const retried=Promise.withResolvers(),observed=Promise.withResolvers();let afterUnrelated;
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async commit(){return 'base';},
  async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,reviewTurn:null,
  supervisorTurn:async options=>{
   await retried.promise;
   const snapshot=await options.toolHandler('task_tree_supervision_inspect',{taskIds:['a']});
   observed.resolve();assert.equal(snapshot.branches[0].error,undefined,'successful retry already resolved this exact tool failure');
   return {status:'completed',output:'故障已恢复，无需重复协调'};
  },startTurn:async options=>{
   if(options.prompt.includes('Task id: a')){
    await publishCheckpoint(options,'已核对所需输入，开始复验实际工具故障');
    const emit=(id,args,result)=>{
     options.onNotification({method:'tool/started',params:{toolCallId:id,toolName:'read_file',arguments:args}});
     options.onNotification({method:'tool/completed',params:{toolCallId:id,toolName:'read_file',result}});
    };
    emit('failure',{path:'required.txt'},{ok:false,error:'temporary failure'});
    options.onNotification({method:'model/request-sent',params:{round:2}});
    emit('repeated-failure',{path:'required.txt'},{ok:false,error:'temporary failure'});
    emit('unrelated',{path:'other.txt'},{ok:true});
    afterUnrelated=(await coordinator.get(initial.id)).jobs.find(job=>job.taskId==='a').supervisionToolFailure;
    emit('retry',{path:'required.txt'},{ok:true});retried.resolve();
   }
   await observed.promise;return {status:'completed',output:'已完成原工作'};
  }});
 const initial=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'独立A',writeSet:[],dependsOn:[]},{taskId:'b',nodeId:'ROOT',instruction:'独立B',writeSet:[],dependsOn:[]}],{finalReviewOnly:true});
 const done=await coordinator.wait(initial.id);await coordinator.drain();
 assert.match(afterUnrelated,/temporary failure/);assert.equal(done.supervision.status,'finished');
 assert.notEqual(done.supervision.error,'successful retry already resolved this exact tool failure');
 const job=done.jobs.find(job=>job.taskId==='a');assert.equal(job.supervisionToolFailure,undefined);
});

test('a branch failure wakes live coordination without waiting for an unrelated worker tool',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'supervision-failure-wakeup-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 原任务\n- Problem: 完成原任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const checked=Promise.withResolvers(),failureSeen=Promise.withResolvers();let calls=0,seen=false;
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async commit(){return 'base';},
  async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,reviewTurn:null,
  supervisorTurn:async options=>{
   calls++;const snapshot=await options.toolHandler('task_tree_supervision_inspect',{taskIds:['a']});
   if(calls===1){checked.resolve();return {status:'completed',output:'正在必要工作'};}
   if(snapshot.branches[0].error?.includes('真实分支失败')){seen=true;failureSeen.resolve();}
   return {status:'completed',output:'已定位失败，保留其余工作'};
  },startTurn:async options=>{
   if(options.prompt.includes('Task id: a'))await publishCheckpoint(options,'已完成本支输入核查，继续实现后报告实际错误');
   await checked.promise;await new Promise(resolve=>setTimeout(resolve,10));
   if(options.prompt.includes('Task id: a'))throw new Error('真实分支失败');
   await Promise.race([failureSeen.promise,new Promise(resolve=>setTimeout(resolve,400))]);
   return {status:'completed',output:'其余分支完成'};
  }});
 const initial=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'独立A',writeSet:[],dependsOn:[]},{taskId:'b',nodeId:'ROOT',instruction:'独立B',writeSet:[],dependsOn:[]}],{finalReviewOnly:true});
 await coordinator.wait(initial.id);await coordinator.drain();assert.equal(seen,true,'real errors need an event, not more unrelated polling');
});

for(const result of [{timedOut:true},{hookBlocked:true}])test(`worker failure ${JSON.stringify(result)} reaches the coordinator snapshot`,async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'supervision-receipt-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 原任务\n- Problem: 完成原任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const observed=Promise.withResolvers();let snapshot;
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async commit(){return 'base';},
  async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,reviewTurn:null,
  supervisorTurn:async options=>{
   const deadline=Date.now()+1000;
   do{snapshot=await options.toolHandler('task_tree_supervision_inspect',{taskIds:['a']});if(snapshot.branches[0].error)break;await new Promise(r=>setTimeout(r,5));}while(Date.now()<deadline);
   observed.resolve();return {status:'completed',output:'已查看实际错误'};
  },startTurn:async options=>{
   if(options.prompt.includes('Task id: a')){
    const emit=id=>{
     options.onNotification({method:'tool/started',params:{toolCallId:id,toolName:'exec_command',arguments:{command:'required operation'}}});
     options.onNotification({method:'tool/completed',params:{toolCallId:id,toolName:'exec_command',result}});
    };
    emit('first');options.onNotification({method:'model/request-sent',params:{round:2}});emit('retry');
   }
   await observed.promise;return {status:'completed',output:'已保留交付'};
  }});
 const initial=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'独立能力A',writeSet:[],dependsOn:[]},{taskId:'b',nodeId:'ROOT',instruction:'独立能力B',writeSet:[],dependsOn:[]}],{finalReviewOnly:true});
 await coordinator.wait(initial.id);await coordinator.drain();
 assert.match(snapshot.branches[0].error,/超时|Hook/);assert.doesNotMatch(snapshot.branches[0].error,/undefined/);
});

test('a live coordinator can inspect, redirect a running worker and add missing delivery before final review',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'live-goal-supervision-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 真实入口\n- Problem: 交付可使用的情绪报告\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 let supervisorCalls=0,redirected=false,extraStarted=false,firstFinished=false;
 const workspace={
  async prepare(){const integrationPath=path.join(root,'integration');await mkdir(integrationPath,{recursive:true});await copyFile(path.join(root,'task-tree.md'),path.join(integrationPath,'task-tree.md'));return {integrationPath,snapshotCommit:'base'};},
  async head(){return 'base';},async createWorker(_runId,taskId){const dir=path.join(root,taskId);await mkdir(dir,{recursive:true});await copyFile(path.join(root,'task-tree.md'),path.join(dir,'task-tree.md'));return dir;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},
  async commit(){return 'base';},async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}
 };
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,
  supervisorTurn:async options=>{
   supervisorCalls++;
   const details=await options.toolHandler('task_tree_supervision_inspect',{taskIds:['research']});
   assert.match(JSON.stringify(details),/核查适用材料/);
   const receipt=await options.toolHandler('task_tree_coordinate',{
    reason:'现分工没有实现用户入口的负责人，不能以资料报告替代能力',
    messages:[{taskId:'research',content:'只核实材料适用边界，停止反复改写资料；把已验证依据交给delivery。',key:'research-boundary'}],
    jobs:[{taskId:'delivery',nodeId:'ROOT',title:'原入口交付',instruction:'消费已验证依据，实现用户原入口输出，不另造演示报告',acceptanceCriteria:['原入口对不同输入返回当前多维结果'],writeSet:[],dependsOn:[]}]
   });
   assert.equal(receipt.ok,true);
   return {status:'completed',output:'已补齐交付职责，消息已排队。'};
  },
  startTurn:async options=>{
   const isResearch=options.prompt.includes('Task id: research');
   const isExtra=options.prompt.includes('Task id: delivery');
   if(isExtra){extraStarted=true;assert.equal(firstFinished,false,'new delivery starts while original worker is active');}
   if(isResearch){
    await publishCheckpoint(options,'已取得适用材料；现分工只有资料核查，没有原入口实现负责人');
    const stopAt=Date.now()+1000;
    while(Date.now()<stopAt){
     const mail=await options.beforeModelRequest();
     if(JSON.stringify(mail).includes('停止反复改写资料')){redirected=true;break;}
     await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.equal(redirected,true,'running worker must receive coordinator guidance, not only final rejection');
    const stopAtExtra=Date.now()+1000;
    while(!extraStarted&&Date.now()<stopAtExtra)await new Promise(resolve=>setTimeout(resolve,5));
    firstFinished=true;
   }
   return {status:'completed',output:'实际本支交付完成'};
  },reviewTurn:null});
 const run=await coordinator.start([
  {taskId:'research',nodeId:'ROOT',instruction:'核查适用材料',writeSet:[],dependsOn:[]},
  {taskId:'support',nodeId:'ROOT',instruction:'核查输入边界',writeSet:[],dependsOn:[]}
 ],{objective:'原应用生成当前多维情绪报告',finalReviewOnly:true});
 const done=await coordinator.wait(run.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);
 assert.equal(supervisorCalls>=1,true,'planner must remain available during execution');
 assert.equal(redirected,true);assert.equal(extraStarted,true);
 assert.ok(done.peerMessages.some(message=>message.kind==='coordination'&&message.deliveredAt));
 assert.ok(done.supervision.checks>=1);
});

test('guidance arriving during the final model response is consumed in the same worker context',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'late-coordinator-message-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 收尾指导\n- Problem: 原入口正确\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 let posted=false,continued=false,firstCalls=0;
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async commit(){return 'base';},
  async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,reviewTurn:null,
  supervisorTurn:async options=>{
   await options.toolHandler('task_tree_coordinate',{reason:'补充原入口完成依据',messages:[{taskId:'a',key:'late',content:'请再用负数输入验证原入口'}]});
   posted=true;return {status:'completed',output:'收尾前指导已发送'};
  },startTurn:async options=>{
   if(options.prompt.includes('Task id: a')){
    await publishCheckpoint(options,'原入口实现已完成，等待收尾指导与验证');
    firstCalls++;const deadline=Date.now()+1000;while(!posted&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));
    assert.ok(posted);return {status:'completed',threadId:'same-worker-thread',output:'原请求已完成'};
   }
   if(options.prompt.includes('收尾时收到')){
    assert.equal(options.threadId,'same-worker-thread');const received=await options.beforeModelRequest();assert.match(JSON.stringify(received),/负数输入/);continued=true;
   }
   return {status:'completed',threadId:'same-worker-thread',output:'已落实收尾指导'};
  }});
 const started=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'实现原入口',writeSet:[],dependsOn:[]},{taskId:'b',nodeId:'ROOT',instruction:'输入检查',writeSet:[],dependsOn:[]}],{finalReviewOnly:true});
 const done=await coordinator.wait(started.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(firstCalls,1);assert.equal(continued,true);
 assert.equal(done.supervision.status,'finished');
});

test('a slow supervisor API never becomes a final-delivery barrier and is cancelled when workers finish',{timeout:2000},async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'nonblocking-supervision-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 原任务\n- Problem: 完成原任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const started=Promise.withResolvers();let observerSignal;
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async commit(){return 'base';},
  async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,reviewTurn:null,
  supervisorTurn:options=>{observerSignal=options.signal;started.resolve();return new Promise(resolve=>options.signal.addEventListener('abort',()=>resolve({status:'completed',output:'晚到结果'}),{once:true}));},
  startTurn:async options=>{if(options.prompt.includes('Task id: a'))await publishCheckpoint(options,'实际产物已经完成，继续交付');await started.promise;return {status:'completed',output:'原任务真实交付'};}});
 const initial=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'独立能力A',writeSet:[],dependsOn:[]},{taskId:'b',nodeId:'ROOT',instruction:'独立能力B',writeSet:[],dependsOn:[]}],{finalReviewOnly:true});
 const done=await coordinator.wait(initial.id);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(observerSignal.aborted,true);assert.equal(done.supervision.status,'finished');assert.equal(done.supervision.lastSummary,undefined);
});
