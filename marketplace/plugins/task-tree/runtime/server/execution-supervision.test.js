import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecutionSupervisor,supervisionSnapshot,buildSupervisionPrompt,supervisionTools,recordSupervisionToolEvent} from './execution-supervision.js';
import {createPeerMailbox} from './peer-mailbox.js';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn){const end=Date.now()+1000;while(!fn()&&Date.now()<end)await delay(2);assert.ok(fn(),'observable transition did not occur');}
const fixture=()=>({status:'running',objective:'实际原入口输出当前情绪报告',jobs:[
 {taskId:'a',title:'材料边界',instruction:'完整任务'.repeat(600),acceptanceCriteria:['真实适用材料'],status:'running',dependsOn:[],completedTools:0,resumeCheckpoint:'已核实适用材料边界，继续完成本支交付'},
 {taskId:'b',title:'输入验证',instruction:'不同输入验证',status:'running',dependsOn:[]}
],peerMessages:[]});

const blankFixture=()=>{const run=fixture();delete run.jobs[0].resumeCheckpoint;run.jobs.forEach(job=>{job.status='queued';});return run;};

const toolReceipt=(job,id,args,result,name='exec_command')=>{
 recordSupervisionToolEvent(job,{method:'tool/started',params:{toolCallId:id,toolName:name,arguments:args}});
 recordSupervisionToolEvent(job,{method:'tool/completed',params:{toolCallId:id,toolName:name,result}});
};
const workerConsumes=job=>recordSupervisionToolEvent(job,{method:'model/request-sent',params:{round:2}});

test('first tool failure stays with the worker; only a repeat after consumption wakes paid supervision',async()=>{
 const run=blankFixture(),job=run.jobs[0];let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async()=>{calls++;return {status:'completed',output:'核对持续失败'};}});
 try{
  toolReceipt(job,'first',{command:'read expected output'},{ok:false,exitCode:1});observer.notify({immediate:true});await delay(10);assert.equal(calls,0);
  // Parallel tool receipts in the same model batch are not a repair attempt.
  toolReceipt(job,'same-wave',{command:'read expected output'},{ok:false,exitCode:1});observer.notify({immediate:true});await delay(10);assert.equal(calls,0);
  workerConsumes(job);
  toolReceipt(job,'unrelated',{command:'pwd'},{ok:true,exitCode:0});
  toolReceipt(job,'retry',{command:'read expected output'},{ok:false,exitCode:1});observer.notify({immediate:true});
  await until(()=>calls===1&&run.supervision.status==='observing');assert.match(job.supervisionToolFailure,/exit 1/);
  toolReceipt(job,'other-success',{command:'pwd'},{ok:true,exitCode:0});assert.match(job.supervisionToolFailure,/exit 1/);
  toolReceipt(job,'resolved',{command:'read expected output'},{ok:true,exitCode:0});assert.equal(job.supervisionToolFailure,undefined);
 }finally{observer.stop();}
});

test('normal local repair by a different tool does not escalate stale first-failure evidence',async()=>{
 const run=blankFixture(),job=run.jobs[0];let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async()=>{calls++;return {status:'completed'};}});
 try{
  toolReceipt(job,'probe',{command:'read lib/new.mjs'},{ok:false,exitCode:1});observer.notify({immediate:true});workerConsumes(job);
  toolReceipt(job,'write',{patch:'create lib/new.mjs'},{ok:true},'apply_patch');observer.notify({immediate:true});
  toolReceipt(job,'verify',{command:'node verify.mjs'},{ok:true,exitCode:0});observer.notify({immediate:true});await delay(20);
  assert.equal(calls,0);assert.equal(job.supervisionToolFailure,undefined);
 }finally{observer.stop();}
});

test('a persisted first failure retains its consumption boundary without leaking tool arguments',()=>{
 const job={};toolReceipt(job,'first',{command:'private fixture value'},{ok:false,exitCode:1});workerConsumes(job);
 const restored=JSON.parse(JSON.stringify(job));assert.doesNotMatch(JSON.stringify(restored),/private fixture value/);
 toolReceipt(restored,'retry',{command:'private fixture value'},{ok:false,exitCode:1});assert.match(restored.supervisionToolFailure,/exit 1/);
});

test('an exact successful retry resets local recovery and duplicate transport receipts do not escalate',()=>{
 const job={};
 toolReceipt(job,'first',{command:'required op'},{ok:false,exitCode:1});workerConsumes(job);
 toolReceipt(job,'first',{command:'required op'},{ok:false,exitCode:1});assert.equal(job.supervisionToolFailure,undefined);
 toolReceipt(job,'success',{command:'required op'},{ok:true,exitCode:0});assert.equal(job.localToolFailures,undefined);
 toolReceipt(job,'later',{command:'required op'},{ok:false,exitCode:1});assert.equal(job.supervisionToolFailure,undefined,'a new independent failure is again owned locally');
});

for(const [kind,apply] of [
 ['explicit blocker',run=>{run.jobs[0].status='failed';run.jobs[0].error='缺少必要外部原件，已尝试交付路线';}],
 ['delivery failure',run=>{run.jobs[0].deliveryReceipt=[{path:'output.json',status:'missing',reason:'产物未落盘'}];}],
 ['cross-branch input issue',run=>{run.jobs[0].resumeCheckpoint='已确认共享字段含义互斥，需要原消费者协调';}],
 ['user guidance',run=>{run.userMessages=[{id:'u',taskId:'a',content:'保留原入口兼容'}];}],
 ['unconsumed coordinator reply',run=>{run.peerMessages=[{id:'r',fromTaskId:'@coordinator',toTaskId:'a',response:'上游已核实接口',status:'answered'}];}]
])test(`local recovery never hides a real ${kind}`,async()=>{
 const run=blankFixture();let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async()=>{calls++;return {status:'completed'};}});
 try{toolReceipt(run.jobs[0],'local',{command:'probe'},{ok:false,exitCode:1});apply(run);observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');}
 finally{observer.stop();}
});

test('fresh static plans and ordinary worker startup do not buy an initial supervision turn',async()=>{
 const run=blankFixture();let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async()=>{calls++;return {status:'completed',output:'无需干预'};}});
 try{
  observer.notify({immediate:true});await delay(15);
  for(const status of ['preparing','running']){run.jobs.forEach(job=>{job.status=status;job.completedTools++;job.supervisionExcerpt='正在按原分工读取输入';});observer.notify({immediate:true});await delay(15);}
  assert.equal(calls,0,'the initial plan is already owned by the planner and scheduler');
  assert.equal(run.supervision.checks,0);
  run.jobs[0].resumeCheckpoint='已确认真实输入字段与约定不符';observer.notify({immediate:true});
  await until(()=>calls===1&&run.supervision.status==='observing');
 }finally{observer.stop();}
});

for(const [kind,apply] of [
 ['checkpoint',run=>{run.jobs[0].resumeCheckpoint='原入口实现已就绪，等待独立验证';}],
 ['output',run=>{run.jobs[0].output='产物和真实验证结果已交付';}],
 ['tool failure',run=>{run.jobs[0].supervisionToolFailure='read_file：必要输入读取失败';}],
 ['delivery failure',run=>{run.jobs[0].deliveryReceipt=[{path:'entry.js',status:'missing',reason:'未写入候选'}];}],
 ['user guidance',run=>{run.userMessages=[{id:'user-1',taskId:'a',content:'请保持原入口兼容'}];}],
 ['pending reply',run=>{run.peerMessages=[{id:'reply-1',fromTaskId:'@coordinator',toTaskId:'a',response:'接口已确认',status:'answered'}];}],
 ['contract change',run=>{run.sharedContract='新验证的输入字段必须由所有分支沿用';}]
])test(`fresh observer wakes for actual ${kind}, including evidence arriving before its first notification`,async()=>{
 const run=blankFixture();let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async()=>{calls++;return {status:'completed',output:'已核对新证据'};}});
 try{apply(run);observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');observer.notify({immediate:true});await delay(10);assert.equal(calls,1);}
 finally{observer.stop();}
});

test('restored runs with actual unobserved progress still receive their initial inspection',async()=>{
 const run=fixture();let calls=0;
 const observer=createExecutionSupervisor({run,turn:async()=>{calls++;return {status:'completed',output:'已核对保存的实际进展'};}});
 try{observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');assert.equal(run.supervision.checks,1);}
 finally{observer.stop();}
});

test('a persisted static seed does not hide evidence arriving before service recovery',async()=>{
 const run=blankFixture();let calls=0;
 let observer=createExecutionSupervisor({run,turn:async()=>assert.fail('no work yet')});
 observer.stop();
 const restored=JSON.parse(JSON.stringify(run));restored.jobs[0].resumeCheckpoint='服务退出后已保存的实际工作进展';
 observer=createExecutionSupervisor({run:restored,turn:async()=>{calls++;return {status:'completed',output:'已读恢复进展'};}});
 try{observer.notify({immediate:true});await until(()=>calls===1&&restored.supervision.status==='observing');}
 finally{observer.stop();}
});

test('the first evidence-triggered observation does not consume concurrent worker changes',async()=>{
 const run=blankFixture();let calls=0;const pending=Promise.withResolvers();
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async()=>{calls++;if(calls===1)await pending.promise;return {status:'completed',output:'已读本次快照'};}});
 try{
  run.jobs[0].resumeCheckpoint='第一份实际进展';observer.notify({immediate:true});await until(()=>calls===1);
  run.jobs[1].output='另一支并发交付';observer.notify();pending.resolve();
  await until(()=>calls===2&&run.supervision.status==='observing');observer.notify({immediate:true});await delay(10);assert.equal(calls,2);
 }finally{pending.resolve();observer.stop();}
});

test('supervision asks an existing owner to split independent remaining products without duplicating deployment ownership',()=>{
 const prompt=buildSupervisionPrompt(supervisionSnapshot(fixture()));
 assert.match(prompt,/原Agent.*task_tree_split_work.*剩余独立产物/);
 assert.match(prompt,/不按耗时或工具数/);
 assert.doesNotMatch(prompt,/难点让它拆独立子任务/);
 const example=prompt.match(/task_tree_coordinate\((\{[^\n]+\})\)/);
 assert.ok(example,'show one concrete guidance message to the current owner');
 const args=JSON.parse(example[1]);
 assert.equal(args.jobs,undefined,'the observer must not add duplicate execution jobs');
 assert.equal(args.messages.length,1);
 assert.match(args.messages[0].content,/task_tree_split_work.*隔离回归.*文档/);
 assert.match(args.messages[0].content,/唯一正式部署/);
 assert.match(args.messages[0].content,/同.*桌面.*DB/);
 assert.match(args.messages[0].content,/父会话结束/);
});

test('queued/preparing/running transitions and receipt delivery do not reopen an unchanged coordination decision',async()=>{
 const run=fixture();run.jobs[0].status='queued';let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async()=>{calls++;return {status:'completed',output:'分工完整，继续执行'};}});
 try{
  observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');
  for(const status of ['preparing','running']){run.jobs[0].status=status;observer.notify();await delay(15);}
  assert.equal(calls,1,'the scheduler already owns ordinary startup transitions');
 }finally{observer.stop();}
});

test('sending guidance and receiving its delivery acknowledgement do not make the observer inspect itself',async()=>{
 const run=fixture();const mailbox=createPeerMailbox(run);let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,send:messages=>mailbox.sendCoordination(messages),turn:async options=>{
  calls++;
  if(calls===1)await options.toolHandler('task_tree_coordinate',{reason:'原任务需要证据',messages:[{taskId:'a',key:'proof',content:'交付实际依据后继续'}]});
  return {status:'completed',output:'指导已发送'};
 }});
 try{
  observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');
  observer.notify();await delay(20);await mailbox.drain('a');observer.notify();await delay(20);
  assert.equal(calls,1,'own messages and transport receipts are not new worker evidence');
 }finally{observer.stop();}
});

test('consumed replies stay consumed across later notifications and a restored supervisor',async()=>{
 const run=fixture();let calls=0;
 run.peerMessages.push({id:'r',fromTaskId:'@coordinator',toTaskId:'a',key:'proof',question:'依据？',response:'实际依据已交付',status:'answered'});
 const turn=async()=>{calls++;return {status:'completed',output:'已阅读依据'};};
 let observer=createExecutionSupervisor({run,intervalMs:1,turn});
 try{
  observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');
  observer.notify();await delay(20);assert.equal(calls,1,'marking a reply as read must not buy another check');
  observer.stop();observer=createExecutionSupervisor({run:JSON.parse(JSON.stringify(run)),intervalMs:1,turn});
  observer.notify({immediate:true});await delay(20);assert.equal(calls,1,'durable observed state survives an ordinary service restart');
 }finally{observer.stop();}
});

test('a concurrent worker checkpoint is not swallowed when observer consumes a reply',async()=>{
 const run=fixture();let calls=0,release;const pending=new Promise(resolve=>{release=resolve;});
 run.peerMessages.push({id:'r',fromTaskId:'@coordinator',toTaskId:'a',response:'已回复',status:'answered'});
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async()=>{calls++;if(calls===1)await pending;return {status:'completed',output:'已看'};}});
 try{
  observer.notify({immediate:true});await until(()=>calls===1);
  run.jobs[0].resumeCheckpoint='新的独立验证已完成';observer.notify();release();
  await until(()=>calls===2&&run.supervision.status==='observing');observer.notify();await delay(20);assert.equal(calls,2);
 }finally{release();observer.stop();}
});

test('production supervisionExcerpt narration never creates another paid inspection, but a failed delivery does',async()=>{
 const run=fixture();let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:5,turn:async()=>{calls++;return {status:'completed',output:'无需干预'};}});
 try {
  observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');
  for(let i=0;i<5;i++){run.jobs[0].supervisionExcerpt=`普通旁白 ${i}`;observer.notify();await delay(12);}
  assert.equal(calls,1,'workerNotification changes narration after every model response');
  run.jobs[0].deliveryReceipt=[{path:'report.json',status:'missing',reason:'产物未落盘'}];observer.notify();
  await until(()=>calls===2);await until(()=>run.supervision.status==='observing');
  run.jobs[0].status='failed';run.jobs[0].error='实际交付失败';observer.notify();
  await until(()=>calls===3);
 } finally {observer.stop();}
});

test('unchanged evidence and streaming narration do not create periodic model calls',async()=>{
 const run=fixture();let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:15,turn:async()=>{calls++;return {status:'completed',output:'正在正常推进'};}});
 observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');
 for(let i=0;i<50;i++){run.jobs[0].liveOutput='流式旁白'.repeat(i);observer.notify();}
 await delay(50);assert.equal(calls,1);observer.stop();
});

test('tool counters are activity, not new goal evidence; a real checkpoint still wakes coordination',async()=>{
 const run=fixture();let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:10,turn:async()=>{calls++;return {status:'completed',output:'必要工作正常推进'};}});
 observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');
 for(let i=0;i<5;i++){run.jobs[0].completedTools++;observer.notify();await delay(15);}
 assert.equal(calls,1,'more tools alone must not reopen a paid observation');
 run.jobs[0].resumeCheckpoint='已取得真人数据，冻结划分后开始实测';observer.notify();
 await until(()=>calls===2);observer.stop();
});

test('tool waves coalesce, only one observer runs, and actual changed evidence is considered afterwards',async()=>{
 const run=fixture();let calls=0,concurrent=0,peak=0,release;
 const first=new Promise(resolve=>{release=resolve;});
 const intervals=[];
 const observer=createExecutionSupervisor({run,intervalMs:20,turn:async()=>{
  calls++;concurrent++;peak=Math.max(peak,concurrent);const start=Date.now();
  if(calls===1)await first;
  concurrent--;intervals.push({start,end:Date.now()});return {status:'completed',output:'无需重复分工'};
 }});
 observer.notify({immediate:true});await until(()=>calls===1);
 for(let i=0;i<30;i++){run.jobs[0].completedTools++;run.jobs[0].resumeCheckpoint=`实际阶段结果 ${i}`;observer.notify();}
 assert.equal(calls,1);release();await until(()=>calls===2);await delay(35);
 assert.equal(calls,2);assert.equal(peak,1);assert.ok(intervals[1].start>=intervals[0].end);observer.stop();
});

test('directory is bounded but full contract and full result are available on demand',async()=>{
 const run=fixture();run.jobs[0].output='原始证据'.repeat(2000);
 const observer=createExecutionSupervisor({run,turn:async()=>({status:'completed'})});
 const snapshot=supervisionSnapshot(run);assert.ok(JSON.stringify(snapshot).length<2000);
 assert.doesNotMatch(JSON.stringify(snapshot),/完整任务/);
 const result=await observer.toolHandler('task_tree_supervision_inspect',{taskIds:['a']});
 assert.equal(result.branches[0].instruction,run.jobs[0].instruction);assert.equal(result.branches[0].output,run.jobs[0].output);
 assert.match(buildSupervisionPrompt(snapshot),/不.*降低|不以更容易的标准/);observer.stop();
});

test('coordination messages are durable, idempotent, delivered once and answerable without another agent session',async()=>{
 const run=fixture();let saves=0;
 const mailbox=createPeerMailbox(run,{persist:async()=>{saves++;}});
 const payload=[{taskId:'a',key:'original-entry',content:'不要继续修饰材料，交付原入口需要的依据'}];
 const first=await mailbox.sendCoordination(payload);const again=await mailbox.sendCoordination(payload);
 assert.equal(first[0].id,again[0].id);assert.equal(run.peerMessages.length,1);
 const messages=await mailbox.drain('a');assert.match(messages[0].content,/coordination/);
 assert.equal((await mailbox.drain('a')).length,0);
 await mailbox.exchange('a',{resume:'继续核查材料后交付',answers:[{requestId:first[0].id,answer:'依据已核实，路径是evidence.md'}]});
 assert.match(JSON.stringify(supervisionSnapshot(run).replies),/依据已核实/);assert.ok(saves>=4);
 run.jobs[1].status='completed';
 const ended=await mailbox.sendCoordination([{taskId:'b',key:'ended',content:'已结束任务不重新开会话'}]);
 assert.equal(ended[0].status,'unavailable');
});

test('cancel closes the observer immediately and forbids late changes without waiting for its API',async()=>{
 const run=fixture(),controller=new AbortController();let resolveRequest,appended=0;
 const pending=new Promise(resolve=>{resolveRequest=resolve;});
 const observer=createExecutionSupervisor({run,signal:controller.signal,turn:()=>pending,append:async()=>{appended++;}});
 observer.notify({immediate:true});await until(()=>run.supervision.checks===1);
 controller.abort();assert.equal(run.supervision.status,'finished');
 await assert.rejects(observer.toolHandler('task_tree_coordinate',{reason:'晚到',jobs:[{instruction:'new'}]}),/abort|结束/i);
 resolveRequest({status:'completed',output:'迟到的结果'});await delay(5);
 assert.equal(appended,0);assert.equal(run.supervision.lastSummary,undefined);
});

test('an observer failure does not fail workers or repeatedly retry unchanged evidence',async()=>{
 const run=fixture();let calls=0;const events=[];
 const observer=createExecutionSupervisor({run,intervalMs:10,onEvent:(type,data)=>events.push({type,...data}),turn:async()=>{calls++;throw new Error('模拟网关失败');}});
 observer.notify({immediate:true});await until(()=>run.supervision.status==='degraded');await delay(25);
 assert.equal(run.status,'running');assert.equal(calls,1);assert.match(events.find(event=>event.type==='supervision_failed').error,/网关/);
 run.jobs[0].supervisionToolFailure='download_file：HTTP 403，必要输入未取得';observer.notify();await until(()=>calls===2);observer.stop();
});

test('duplicate existing responsibilities and invalid new contracts cannot mutate messages or schedule jobs',async()=>{
 const run=fixture();let sent=0,appended=0;
 const observer=createExecutionSupervisor({run,turn:async()=>({status:'completed'}),validate:async()=>{throw new Error('交付条件无效');},send:async()=>{sent++;},append:async()=>{appended++;}});
 await assert.rejects(observer.toolHandler('task_tree_coordinate',{reason:'重复',messages:[{taskId:'a',key:'x',content:'指导'}],jobs:[{instruction:run.jobs[0].instruction}]}),/重复|祖先/);
 await assert.rejects(observer.toolHandler('task_tree_coordinate',{reason:'无效',messages:[{taskId:'a',key:'x',content:'指导'}],jobs:[{instruction:'独立交付'}]}),/交付条件无效/);
 assert.equal(sent,0);assert.equal(appended,0);observer.stop();
});

test('observer usage is counted without accumulating a copy of streamed text or tool payloads',async()=>{
 const run=fixture();
 const observer=createExecutionSupervisor({run,turn:async options=>{
  options.onNotification({method:'item/updated',params:{item:{type:'agentMessage',delta:'私有正文'.repeat(10000)}}});
  options.onNotification({method:'model/request-sent',params:{requestId:'observe-1'}});
  options.onNotification({method:'model/usage',params:{requestId:'observe-1',usage:{inputTokens:800,outputTokens:60}}});
  return {status:'completed',output:'没有偏离'};
 }});
 observer.notify({immediate:true});await until(()=>run.supervision.checks===1&&run.supervision.status==='observing');
 assert.equal(run.supervision.modelUsage.inputTokens,800);assert.equal(run.supervision.liveOutput,undefined);observer.stop();
});

test('new task node identities are constrained by the real tree before any message or job is written',async()=>{
 const run=fixture();run.jobs.forEach(job=>{job.nodeId='ROOT';});let writes=0;
 const observer=createExecutionSupervisor({run,send:async()=>{writes++;},append:async()=>{writes++;},turn:async()=>({status:'completed'})});
 const coordinate=supervisionTools(run).find(tool=>tool.function.name==='task_tree_coordinate');
 assert.deepEqual(coordinate.function.parameters.properties.jobs.items.properties.nodeId.enum,['ROOT']);
 await assert.rejects(observer.toolHandler('task_tree_coordinate',{reason:'新任务',messages:[{taskId:'a',key:'x',content:'纠偏'}],jobs:[{instruction:'独立入口实现',nodeId:'invented-task-id'}]}),/真实nodeId/);
 assert.equal(writes,0);observer.stop();
});

test('new evidence arriving during an observation is coalesced; already observed replies leave the next input',async()=>{
 const run=fixture();const mailbox=createPeerMailbox(run);const posted=await mailbox.sendCoordination([{taskId:'a',key:'question',content:'请给边界依据'}]);
 await mailbox.exchange('a',{resume:'继续核查',answers:[{requestId:posted[0].id,answer:'真实边界依据已交付'}]});
 let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:15,turn:async options=>{calls++;assert.match(options.prompt,/真实边界依据已交付/);return {status:'completed',output:'证据已收到'};}});
 observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');await delay(25);
 assert.equal(supervisionSnapshot(run).replies.length,0);assert.equal(calls,1);
 assert.match((await observer.toolHandler('task_tree_supervision_inspect',{taskIds:['a']})).branches[0].messages[0].response,/真实边界/);
 observer.stop();
});

test('a key conflict never queues a partial batch or claims a changed instruction was sent',async()=>{
 const run=fixture();const mailbox=createPeerMailbox(run);
 await mailbox.sendCoordination([{taskId:'a',key:'existing',content:'原指导'}]);
 await assert.rejects(mailbox.sendCoordination([{taskId:'b',key:'new',content:'新指导'},{taskId:'a',key:'existing',content:'不同指导'}]),/同一协调key/);
 assert.equal(run.peerMessages.length,1);assert.equal(run.peerMessages[0].question,'原指导');
});

test('a background progress callback failure degrades observation instead of rejecting outside the worker pipeline',async()=>{
 const run=fixture();let invoked=0;
 const observer=createExecutionSupervisor({run,onEvent:()=>{throw Error('进度接收者失败');},turn:async()=>{invoked++;return {status:'completed'};}});
 observer.notify({immediate:true});await until(()=>run.supervision.status==='degraded');
 assert.equal(run.status,'running');assert.equal(invoked,0);assert.match(run.supervision.error,/进度接收者失败/);observer.stop();
});


test('supervisor exposes real input edges and delegates one atomic dependency revision without duplicating tasks',async()=>{
 const run=fixture();run.jobs[1].status='queued';run.jobs[1].dependsOn=['a'];run.jobs[1].inputPaths=['existing-schema.json'];
 run.jobs[1].dependencyReason='旧依赖';const calls=[],events=[];let saves=0;
 const changes=[{taskId:'b',before:['a'],after:[],reason:'已有接口足以完成独立准备'}];
 const observer=createExecutionSupervisor({run,updateDependencies:async updates=>{calls.push(updates);return changes;},
  append:async()=>assert.fail('must update original task'),send:async()=>assert.fail('must not send another work request'),
  persist:async()=>{saves++;},onEvent:(type,data)=>events.push({type,data})});
 const branch=(await observer.toolHandler('task_tree_supervision_inspect',{taskIds:['b']})).branches[0];
 assert.deepEqual(branch.dependsOn,['a']);assert.deepEqual(branch.inputPaths,['existing-schema.json']);assert.equal(branch.dependencyReason,'旧依赖');
 const updates=[{taskId:'b',expectedDependsOn:['a'],dependsOn:[],reason:'已有接口足以完成独立准备'}];
 const receipt=await observer.toolHandler('task_tree_coordinate',{reason:'核对真实输入后解开准备工作',dependencyUpdates:updates});
 assert.deepEqual(calls,[updates]);assert.deepEqual(receipt.dependencyChanges,changes);assert.equal(saves,1);
 assert.deepEqual(events,[{type:'supervision_intervention',data:run.supervision.lastIntervention}]);
 assert.deepEqual(supervisionTools(run).find(tool=>tool.function.name==='task_tree_coordinate').function.parameters.properties.dependencyUpdates.items.required,
  ['taskId','expectedDependsOn','dependsOn','reason']);observer.stop();
});

test('dependency corrections cannot partly apply alongside messages or jobs; owner errors leave no success receipt',async()=>{
 const run=fixture();run.jobs[1].status='queued';run.jobs[1].dependsOn=['a'];let calls=0,saves=0;
 const observer=createExecutionSupervisor({run,updateDependencies:async()=>{calls++;throw Error('陈旧依赖，重新inspect');},
  send:async()=>assert.fail('no partial message'),append:async()=>assert.fail('no duplicate task'),persist:async()=>{saves++;}});
 const dependencyUpdates=[{taskId:'b',expectedDependsOn:['a'],dependsOn:[],reason:'真实输入已具备'}];
 for(const mixed of [{messages:[{taskId:'a',key:'x',content:'指导'}]},{jobs:[{instruction:'独立工作'}]}]){
  await assert.rejects(observer.toolHandler('task_tree_coordinate',{reason:'更正',dependencyUpdates,...mixed}),/单独成批/);
 }
 assert.equal(calls,0);
 await assert.rejects(observer.toolHandler('task_tree_coordinate',{reason:'更正',dependencyUpdates}),/陈旧依赖/);
 assert.equal(calls,1);assert.equal(saves,0);assert.equal(run.supervision.lastIntervention,undefined);observer.stop();
});

test('unchanged queued dependencies do not block concrete guidance or create a dependency mutation',async()=>{
 const run=fixture();run.jobs[1].status='queued';run.jobs[1].dependsOn=['a'];
 const mailbox=createPeerMailbox(run);let updates=0;
 const observer=createExecutionSupervisor({run,send:messages=>mailbox.sendCoordination(messages),
  updateDependencies:async()=>{updates++;assert.fail('unchanged edges require no mutation');}});
 try{
  const result=await observer.toolHandler('task_tree_coordinate',{reason:'依赖保持不变，原作者补齐真实产物',
   dependencyUpdates:[{taskId:'b',expectedDependsOn:['a'],dependsOn:['a'],reason:'仍需消费真实结果'}],
   messages:[{taskId:'a',key:'deliver-evidence',content:'复用已生成的证据，补齐交付回执，不重复训练。'}]});
  assert.equal(updates,0);assert.equal(result.messages.length,1);
  assert.equal(run.peerMessages.length,1);assert.deepEqual(run.jobs[1].dependsOn,['a']);
  assert.equal((await mailbox.drain('a')).length,1);
 }finally{observer.stop();}
});

test('a dependency no-op is acknowledged without recording a fictitious intervention',async()=>{
 const run=fixture(),events=[];run.jobs[1].status='queued';run.jobs[1].dependsOn=['a'];
 const observer=createExecutionSupervisor({run,updateDependencies:async()=>[],onEvent:(event)=>events.push(event)});
 try{
  const result=await observer.toolHandler('task_tree_coordinate',{reason:'核对依赖不变',
   dependencyUpdates:[{taskId:'b',expectedDependsOn:['a'],dependsOn:['a'],reason:'仍需真实结果'}]});
  assert.equal(result.ok,true);assert.deepEqual(result.dependencyChanges,[]);
  assert.equal(result.changed,false);assert.match(result.note,/未发送消息.*结束观察/);
  assert.equal(run.supervision.lastIntervention,undefined);assert.deepEqual(events,[]);
 }finally{observer.stop();}
});

test('stale dependency no-ops cannot send guidance after a concurrent plan change',async()=>{
 const run=fixture();run.jobs[1].status='queued';run.jobs[1].dependsOn=[];let sent=0;
 const observer=createExecutionSupervisor({run,send:async()=>{sent++;}});
 try{
  await assert.rejects(observer.toolHandler('task_tree_coordinate',{reason:'旧计划核对',
   dependencyUpdates:[{taskId:'b',expectedDependsOn:['a'],dependsOn:['a'],reason:'旧计划'}],
   messages:[{taskId:'a',key:'stale',content:'此指导基于旧计划'}]}),/依赖已变化/);
  assert.equal(sent,0);
 }finally{observer.stop();}
});

test('a running dependency assertion is read-only and cannot obstruct its owners guidance',async()=>{
 const run=fixture();run.jobs[1].dependsOn=['a'];let sent=0;
 const observer=createExecutionSupervisor({run,send:async()=>{sent++;return [{id:'real',toTaskId:'a',status:'queued'}];},updateDependencies:async()=>assert.fail('no edge edit')});
 try{
  const reply=await observer.toolHandler('task_tree_coordinate',{reason:'任务已开始，边保持不变',
   dependencyUpdates:[{taskId:'b',expectedDependsOn:['a'],dependsOn:['a'],reason:'仅断言现有依赖'}],
   messages:[{taskId:'a',key:'deliver',content:'交付已完成的真实结果'}]});
  assert.equal(sent,1);assert.equal(reply.messages[0].id,'real');assert.deepEqual(run.jobs[1].dependsOn,['a']);
 }finally{observer.stop();}
});
