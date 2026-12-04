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

test('consecutive observations without intervention back off while explicit blockers remain immediate',async()=>{
 const run=fixture();let calls=0;const intervalMs=80;
 const observer=createExecutionSupervisor({run,intervalMs,turn:async()=>{calls++;return {status:'completed',output:'existing owners are progressing'};}});
 try{
  observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');
  run.jobs[0].resumeCheckpoint='new ordinary implementation progress';observer.notify();
  await delay(110);assert.equal(calls,1,'normal progress should not buy a second unchanged coordination decision at the base interval');
  await until(()=>calls===2&&run.supervision.status==='observing');
  run.jobs[0].status='blocked';run.jobs[0].error='real required interface is unavailable';observer.notify({immediate:true});
  await until(()=>calls===3&&run.supervision.status==='observing');
 }finally{observer.stop();}
});

test('urgent evidence arriving during an observation is handled next without the quiet-progress delay',async()=>{
 const run=fixture();let calls=0;const pending=Promise.withResolvers();
 const observer=createExecutionSupervisor({run,intervalMs:60000,turn:async()=>{calls++;if(calls===1)await pending.promise;return {status:'completed',output:'observed'};}});
 try{
  observer.notify({immediate:true});await until(()=>calls===1);
  run.jobs[0].status='blocked';run.jobs[0].error='new required input failure';observer.notify({immediate:true});
  pending.resolve();await until(()=>calls===2&&run.supervision.status==='observing');
 }finally{pending.resolve();observer.stop();}
});

test('subsequent supervision carries changed evidence plus the dependency directory, with a terminal decision schema',async()=>{
 const run=fixture();run.jobs[1].output='UNCHANGED_BRANCH_EVIDENCE';const prompts=[];
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async options=>{
  prompts.push(options.prompt);
  assert.equal(options.outputSchema?.properties?.summary?.type,'string');
  assert.ok(options.routingPrompt.includes(run.objective));
  return {status:'completed',structuredOutput:JSON.stringify({summary:'保留分工继续执行'})};
 }});
 try{
  observer.notify({immediate:true});await until(()=>prompts.length===1&&run.supervision.status==='observing');
  run.jobs[0].resumeCheckpoint='NEW_BRANCH_EVIDENCE';observer.notify({immediate:true});
  await until(()=>prompts.length===2&&run.supervision.status==='observing');
  assert.ok(prompts[0].includes('UNCHANGED_BRANCH_EVIDENCE'));
  assert.ok(prompts[1].includes('NEW_BRANCH_EVIDENCE'));
  assert.ok(!prompts[1].includes('UNCHANGED_BRANCH_EVIDENCE'));
  assert.ok(prompts[1].includes('输入验证'),'unchanged branch ownership remains discoverable');
  assert.equal(run.supervision.lastSummary,'保留分工继续执行');
 }finally{observer.stop();}
});

const toolReceipt=(job,id,args,result,name='exec_command')=>{
 recordSupervisionToolEvent(job,{method:'tool/started',params:{toolCallId:id,toolName:name,arguments:args}});
 recordSupervisionToolEvent(job,{method:'tool/completed',params:{toolCallId:id,toolName:name,result}});
};
const workerConsumes=job=>recordSupervisionToolEvent(job,{method:'model/request-sent',params:{round:2}});

test('a no-intervention receipt retains the actual goal-relative reason',async()=>{
 const run=fixture();let sends=0;
 const observer=createExecutionSupervisor({run,send:async()=>{sends++;return [];}});
 try{
  const receipt=await observer.toolHandler('task_tree_coordinate',{reason:'各支正在完成原目标，无需干预'});
  assert.equal(receipt.changed,false);
  assert.equal(receipt.reason,'各支正在完成原目标，无需干预');
  assert.equal(run.status,'running','observation completion is not business completion');
  assert.equal(sends,0);
 }finally{observer.stop();}
});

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
 assert.match(prompt,/原Agent.*task_tree_delegate_work.*独立产物.*保留的主线/);
 assert.match(prompt,/不按耗时或工具数/);
 assert.doesNotMatch(prompt,/难点让它拆独立子任务/);
 const example=prompt.match(/task_tree_coordinate\((\{[^\n]+\})\)/);
 assert.ok(example,'show one concrete guidance message to the current owner');
 const args=JSON.parse(example[1]);
 assert.equal(args.jobs,undefined,'the observer must not add duplicate execution jobs');
 assert.equal(args.messages.length,1);
 assert.match(args.messages[0].content,/task_tree_delegate_work.*隔离回归.*文档/);
 assert.match(args.messages[0].content,/正式部署保留唯一owner/);
 assert.match(args.messages[0].content,/同.*桌面.*DB/);
 assert.match(args.messages[0].content,/自己继续保留的主线/);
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

test('resumed active work exposes current progress instead of its saved pre-resume output',async()=>{
 const run=fixture(),job=run.jobs[0];
 job.output='旧阶段：等待最终部署';
 job.supervisionExcerpt='新阶段：已经部署；财务接口失败，正在定位';
 const observer=createExecutionSupervisor({run,turn:async()=>({status:'completed'})});
 try{
  assert.equal(supervisionSnapshot(run).branches[0].latest,job.supervisionExcerpt);
  let detail=(await observer.toolHandler('task_tree_supervision_inspect',{taskIds:['a']})).branches[0];
  assert.equal(detail.output,job.supervisionExcerpt,'inspection must not conceal live progress behind the saved checkpoint');
  job.liveOutput='本次完整进展：已定位接口失败，隔离修复可交给负责人';
  detail=(await observer.toolHandler('task_tree_supervision_inspect',{taskIds:['a']})).branches[0];
  assert.equal(detail.output,job.liveOutput);
  assert.equal(job.output,'旧阶段：等待最终部署','reading live work preserves the durable prior result');
  job.status='completed';job.output='最终实际结果：接口已修复';
  assert.equal(supervisionSnapshot(run).branches[0].latest,job.output,'terminal work uses its final result, not a previous stream');
  assert.equal((await observer.toolHandler('task_tree_supervision_inspect',{taskIds:['a']})).branches[0].output,job.output);
 }finally{observer.stop();}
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
  const result=await observer.toolHandler('task_tree_coordinate',{reason:'旧计划核对',
   dependencyUpdates:[{taskId:'b',expectedDependsOn:['a'],dependsOn:['a'],reason:'旧计划'}],
   messages:[{taskId:'a',key:'stale',content:'此指导基于旧计划'}]});
  assert.equal(result.applied,false);assert.equal(result.reasonCode,'DEPENDENCY_PLAN_STALE');
  assert.deepEqual(result.currentTasks[0].dependsOn,[]);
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


test('a reason-only observation is a successful no-op rather than a formatting retry',async()=>{
 const run=fixture(),events=[];let writes=0;
 const observer=createExecutionSupervisor({run,persist:async()=>{writes++;},onEvent:event=>events.push(event)});
 try{
  const result=await observer.toolHandler('task_tree_coordinate',{reason:'已核对真实状态，无需干预'});
  assert.equal(result.ok,true);assert.equal(result.changed,false);
  assert.equal(run.supervision.lastIntervention,undefined);assert.equal(writes,0);assert.deepEqual(events,[]);
 }finally{observer.stop();}
});


test('an already applied dependency revision is acknowledged even after its old snapshot becomes stale',async()=>{
 const run=fixture();run.jobs[1].dependsOn=[];let mutations=0;
 const observer=createExecutionSupervisor({run,updateDependencies:async()=>{mutations++;}});
 try{
  const result=await observer.toolHandler('task_tree_coordinate',{reason:'确认原调整已提交',
   dependencyUpdates:[{taskId:'b',expectedDependsOn:['a'],dependsOn:[],reason:'已有输入，无需等待'}]});
  assert.equal(result.ok,true);assert.equal(result.changed,false);assert.equal(mutations,0);
  assert.deepEqual(run.jobs[1].dependsOn,[]);
 }finally{observer.stop();}
});

test('a dependency target that has started returns its current state instead of a formatting retry',async()=>{
 const run=fixture();run.jobs[1].dependsOn=['a'];let mutations=0,saves=0;
 const observer=createExecutionSupervisor({run,updateDependencies:async()=>{mutations++;},persist:async()=>{saves++;}});
 try{
  const result=await observer.toolHandler('task_tree_coordinate',{reason:'解除不需要的等待',
   dependencyUpdates:[{taskId:'b',expectedDependsOn:['a'],dependsOn:[],reason:'已有输入'}]});
  assert.equal(result.ok,true);assert.equal(result.applied,false);assert.equal(result.changed,false);
  assert.equal(result.reasonCode,'DEPENDENCY_TASK_STARTED');
  assert.deepEqual(result.currentTasks,[{taskId:'b',status:'running',dependsOn:['a'],splitChildren:[]}]);
  assert.match(result.nextAction,/原Agent|原执行者/);assert.match(result.nextAction,/结束/);
  assert.deepEqual(run.jobs[1].dependsOn,['a']);assert.equal(mutations,0);assert.equal(saves,0);
  assert.equal(run.supervision.lastIntervention,undefined);
 }finally{observer.stop();}
});

test('a state race inside the serialized dependency owner returns authoritative state and never sends mixed guidance',async()=>{
 const run=fixture();run.jobs[1].status='queued';run.jobs[1].dependsOn=['a'];let sent=0;
 const observer=createExecutionSupervisor({run,send:async()=>{sent++;},updateDependencies:async()=>{
  run.jobs[1].status='running';throw Object.assign(new Error('任务已开始'),{code:'DEPENDENCY_TASK_STARTED'});
 }});
 try{
  const result=await observer.toolHandler('task_tree_coordinate',{reason:'按真实输入调整',
   dependencyUpdates:[{taskId:'b',expectedDependsOn:['a'],dependsOn:[],reason:'已有输入'}]});
  assert.equal(result.reasonCode,'DEPENDENCY_TASK_STARTED');assert.equal(result.applied,false);
  assert.equal(result.currentTasks[0].status,'running');assert.equal(sent,0);
 }finally{observer.stop();}
});


test('persisted goal changes reach supervision before worker termination, not ordinary tree maintenance',async()=>{
 const run=blankFixture(),job=run.jobs[0];let calls=0;const prompts=[];
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async options=>{calls++;prompts.push(options.prompt);return {status:'completed',output:'重新分配剩余实际业务'};}});
 const receipt=changes=>({ok:true,file:'trees/ctms.md',receiptVerification:{readBack:true},changes});
 const change={kind:'node-field',nodeId:'ROOT',field:'CurrentResult',before:'等待发布',after:'登录已通过；财务接口加载失败，仍未完成'};
 try{
  toolReceipt(job,'notes',{},receipt([{...change,field:'Notes',after:'整理排版'}]),'task_tree_write');observer.notify({immediate:true});await delay(10);assert.equal(calls,0);
  toolReceipt(job,'goal',{},receipt([change]),'task_tree_write');observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');
  assert.match(prompts[0],/财务接口加载失败/);assert.equal(job.status,'queued');
  toolReceipt(job,'repeat',{},receipt([change]),'task_tree_write');observer.notify({immediate:true});await delay(10);assert.equal(calls,1,'same persisted values do not purchase another observation');
  toolReceipt(job,'unverified',{}, {ok:true,changes:[{...change,after:'未经落盘核对的成功'}]},'task_tree_write');observer.notify({immediate:true});await delay(10);assert.equal(calls,1);
  const restored=JSON.parse(JSON.stringify(job));assert.ok(restored.goalProgress);
  const details=(await observer.toolHandler('task_tree_supervision_inspect',{taskIds:['a']})).branches[0];assert.match(JSON.stringify(details.goalProgress),/财务接口加载失败/);
 }finally{observer.stop();}
});

test('verified product patches stay inspectable and accompany the next actual coordination event',async()=>{
 const run=blankFixture(),job=run.jobs[0];let calls=0;const prompts=[];
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async options=>{calls++;prompts.push(options.prompt);return {status:'completed',output:'按真实实现进展核对剩余能力'};}});
 const receipt={ok:true,running:false,exitCode:0,implementation:'codex-standalone-apply-patch',changes:[
  {path:'/project/src/login.js',action:'update',verified:true,sha256:'a'.repeat(64)}
 ]};
 try{
  toolReceipt(job,'patch',{},receipt,'apply_patch');observer.notify({immediate:true});
  await delay(15);assert.equal(calls,0,'a verified file edit alone is not a coordination decision');
  const details=(await observer.toolHandler('task_tree_supervision_inspect',{taskIds:['a']})).branches[0];
  assert.equal(details.goalProgress.files[0].path,'/project/src/login.js');
  job.deliveryReceipt=[{path:'output.json',status:'missing',reason:'共享交付未落盘'}];observer.notify({immediate:true});
  await until(()=>calls===1&&run.supervision.status==='observing');
  assert.match(prompts[0],/src\/login\.js/);assert.match(prompts[0],/artifact-update/);
  toolReceipt(job,'same-patch',{},receipt,'apply_patch');observer.notify({immediate:true});await delay(10);assert.equal(calls,1);
  toolReceipt(job,'read',{}, {ok:true,exitCode:0,stdout:'PASS'},'exec_command');observer.notify({immediate:true});await delay(10);assert.equal(calls,1,'ordinary tool output is not a new goal milestone');
  assert.equal(job.status,'queued');assert.ok(JSON.parse(JSON.stringify(job)).goalProgress);
 }finally{observer.stop();}
});

test('one patch wave stays local until a real delivery issue requires coordination',async()=>{
 const run=blankFixture(),job=run.jobs[0];let calls=0;const prompts=[];
 const observer=createExecutionSupervisor({run,intervalMs:20,turn:async options=>{calls++;prompts.push(options.prompt);return {status:'completed',output:'复用新实现，继续原交付'};}});
 try{
  for(let i=0;i<30;i++){
   toolReceipt(job,`patch-${i}`,{},{ok:true,running:false,exitCode:0,implementation:'codex-standalone-apply-patch',changes:[
    {path:'/project/src/login.js',action:'update',verified:true,sha256:i.toString(16).padStart(64,'0')}
   ]},'apply_patch');observer.notify();
  }
  await delay(40);assert.equal(calls,0);
  job.deliveryReceipt=[{path:'output.json',status:'missing',reason:'共享交付未落盘'}];observer.notify({immediate:true});
  await until(()=>calls===1&&run.supervision.status==='observing');
  assert.equal(calls,1);assert.match(prompts[0],/000000000000000000000000000000000000000000000000000000000000001d/);
 }finally{observer.stop();}
});

test('an explicit stage decision reaches supervision without requiring a peer message',async()=>{
 const run=blankFixture();let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async options=>{calls++;assert.match(options.prompt,/等待一次发布/);return {status:'completed',output:'核对剩余工作可并行性'};}});
 try{
  recordSupervisionToolEvent(run.jobs[0],{method:'execution/strategy',params:{mode:'single',reason:'等待一次发布',nextCheckpoint:'镜像生成后重新分工'}});
  observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');
  recordSupervisionToolEvent(run.jobs[0],{method:'execution/strategy',params:{mode:'single',reason:'等待一次发布',nextCheckpoint:'镜像生成后重新分工'}});
  observer.notify({immediate:true});await delay(10);assert.equal(calls,1);
 }finally{observer.stop();}
});

test('supervision can see and inspect already delegated retained executions without starting or duplicating them',async()=>{
 const run=fixture();run.jobs[0].linkedExecutions=[{agentId:'retained-finance',runId:'other-run',taskId:'finance',status:'accepted'}];
 const inspected=[];let options;
 const observer=createExecutionSupervisor({run,readAgent:async(name,args)=>{inspected.push({name,args});return {status:'running',instruction:'财务真实接口修复'};},turn:async value=>{options=value;return {status:'completed',output:'已有财务负责人执行，不重复分工'};}});
 try{
  observer.notify({immediate:true});await until(()=>options&&run.supervision.status==='observing');
  assert.match(options.prompt,/retained-finance/);assert.ok(options.tools.some(t=>t.function.name==='agent_read'));
  assert.ok(!options.tools.some(t=>['agent_message','agent_wait'].includes(t.function.name)),'observation discovers linked owners without dispatching or blocking');
  const result=await options.toolHandler('agent_read',{agentId:'retained-finance',execution:{runId:'other-run',taskId:'finance'}});
  assert.equal(result.status,'running');assert.equal(inspected.length,1);
  assert.match(buildSupervisionPrompt(supervisionSnapshot(run)),/linkedExecutions/);
 }finally{observer.stop();}
});

test('changed command arguments do not hide a repeated failure with the same actual error evidence',()=>{
 const job={};
 toolReceipt(job,'first',{command:'check required-input'},{ok:false,exitCode:1,stderr:'ENOENT: required input missing'});workerConsumes(job);
 toolReceipt(job,'unrelated',{command:'pwd'},{ok:true,exitCode:0});
 toolReceipt(job,'variant',{command:'check required-input '},{ok:false,exitCode:1,stderr:'ENOENT: required input missing'});
 assert.ok(job.supervisionToolFailure,'same observed error must reach supervision despite changed args');
});
test('different errors or an exit code alone do not prove an identical failure cause',()=>{
 for(const [one,two] of [[{ok:false,exitCode:1},{ok:false,exitCode:1}],[{ok:false,exitCode:1,stderr:'missing A'},{ok:false,exitCode:1,stderr:'missing B'}]]){
  const job={};toolReceipt(job,'one',{command:'check A'},one);workerConsumes(job);toolReceipt(job,'two',{command:'check B'},two);
  assert.equal(job.supervisionToolFailure,undefined);
 }
});

test('dependency preflight defers snapshot availability to its authoritative owner while preserving missing-input rejection',async()=>{
 const {planQueuedDependencyUpdates}=await import('./queued-dependency-updates.js');
 for(const available of [true,false]){
  const run=fixture();run.jobs[0].deliverables=[{path:'snapshot.txt',mode:'update'}];
  run.jobs[1].status='queued';run.jobs[1].dependsOn=['a'];run.jobs[1].inputPaths=['snapshot.txt'];
  let checks=0;
  const observer=createExecutionSupervisor({run,updateDependencies:async updates=>{
   checks++;
   const changes=planQueuedDependencyUpdates(run,updates,{availableInputPaths:available?['snapshot.txt']:[]});
   for(const change of changes)run.jobs.find(job=>job.taskId===change.taskId).dependsOn=change.after;
   return changes;
  }});
  try{
   const call=()=>observer.toolHandler('task_tree_coordinate',{reason:'核对实际已有快照',dependencyUpdates:[{
    taskId:'b',expectedDependsOn:['a'],dependsOn:[],reason:'使用已有快照，无需未来版本'
   }]});
   if(available){const reply=await call();assert.equal(reply.ok,true);assert.deepEqual(run.jobs[1].dependsOn,[]);}
   else{await assert.rejects(call(),{code:'DEPENDENCY_INPUT_REQUIRED'});assert.deepEqual(run.jobs[1].dependsOn,['a']);}
   assert.equal(checks,1,'only the mutation owner can decide whether the declared input is actually present');
  }finally{observer.stop();}
 }
});
