import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecutionSupervisor,recordSupervisionToolEvent} from './execution-supervision.js';
import {createPeerMailbox} from './peer-mailbox.js';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn){const end=Date.now()+1500;while(!fn()&&Date.now()<end)await delay(2);assert.ok(fn(),'expected observation');}
const fixture=()=>({status:'running',objective:'实现真实入口',jobs:[
 {taskId:'a',status:'running',instruction:'实现模块',dependsOn:[]},
 {taskId:'b',status:'running',instruction:'实现页面',dependsOn:[]}
],peerMessages:[]});
function patch(job,index){
 recordSupervisionToolEvent(job,{method:'tool/completed',params:{toolName:'apply_patch',toolCallId:`patch-${index}`,result:{
  ok:true,exitCode:0,implementation:'codex-standalone-apply-patch',changes:[{path:'feature.js',action:'update',verified:true,sha256:index.toString(16).padStart(64,'0')}]
 }}});
}
function save(job,after){
 recordSupervisionToolEvent(job,{method:'tool/completed',params:{toolName:'task_tree_write',toolCallId:after,result:{
  ok:true,file:'task-tree.md',receiptVerification:{readBack:true},changes:[{kind:'node-field',nodeId:'ROOT',field:'CurrentResult',before:'进行中',after}]
 }}});
}

test('30 separate file patches remain visible without buying coordination decisions',async()=>{
 const run=fixture();let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async()=>{calls++;return {status:'completed'};}});
 try{
  for(let i=1;i<=30;i++){patch(run.jobs[0],i);observer.notify();await delay(5);}
  assert.equal(calls,0,'file content changes alone do not require a new division of work');
  const details=(await observer.toolHandler('task_tree_supervision_inspect',{taskIds:['a']})).branches[0];
  assert.equal(details.goalProgress.files[0].sha256,(30).toString(16).padStart(64,'0'));
 }finally{observer.stop();}
});

test('patching after an observed semantic milestone does not erase it or buy another decision',async()=>{
 const run=fixture();let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async()=>{calls++;return {status:'completed'};}});
 try{
  save(run.jobs[0],'模块真实路径通过');observer.notify();await until(()=>calls===1&&run.supervision.status==='observing');
  for(let i=1;i<=5;i++){patch(run.jobs[0],i);observer.notify();await delay(10);}
  assert.equal(calls,1);
  const details=(await observer.toolHandler('task_tree_supervision_inspect',{taskIds:['a']})).branches[0];
  assert.match(JSON.stringify(details.semanticGoalProgress),/模块真实路径通过/);
 }finally{observer.stop();}
});

test('semantic milestone followed by a patch during inference is observed with both kinds of evidence',async()=>{
 const run=fixture(),pending=Promise.withResolvers();let calls=0;const prompts=[];
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async options=>{prompts.push(options.prompt);calls++;if(calls===1)await pending.promise;return {status:'completed'};}});
 try{
  save(run.jobs[0],'第一份实际进展');observer.notify({immediate:true});await until(()=>calls===1);
  save(run.jobs[0],'接口与实际消费者接通');patch(run.jobs[0],8);observer.notify();pending.resolve();
  await until(()=>calls===2&&run.supervision.status==='observing');
  assert.match(prompts[1],/接口与实际消费者接通/);assert.match(prompts[1],/feature.js/);
  patch(run.jobs[0],9);observer.notify();await delay(20);assert.equal(calls,2);
 }finally{pending.resolve();observer.stop();}
});

test('restoring only file edits does not create a fresh coordination decision',async()=>{
 const run=fixture();patch(run.jobs[0],1);let calls=0;
 const observer=createExecutionSupervisor({run:JSON.parse(JSON.stringify(run)),intervalMs:1,turn:async()=>{calls++;return {status:'completed'};}});
 try{observer.notify({immediate:true});await delay(20);assert.equal(calls,0);}finally{observer.stop();}
});

for(const terminal of ['unavailable','failed'])test(`a coordinator request becoming ${terminal} is observable once`,async()=>{
 const run=fixture();run.peerMessages=[{id:'r',fromTaskId:'@coordinator',toTaskId:'a',key:'input',status:'queued'}];let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async options=>{calls++;assert.match(options.prompt,/共享输入不可读取/);return {status:'completed'};}});
 try{
  Object.assign(run.peerMessages[0],{status:terminal,peerStatus:'failed',peerOutput:'共享输入不可读取'});
  observer.notify({immediate:true});await until(()=>calls===1&&run.supervision.status==='observing');
  observer.notify({immediate:true});await delay(15);assert.equal(calls,1);
 }finally{observer.stop();}
});

test('changed write ownership is a coordination change',async()=>{
 const run=fixture();run.jobs[0].writeSet=['old.js'];let calls=0;
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async()=>{calls++;return {status:'completed'};}});
 try{run.jobs[0].writeSet=['shared.js'];observer.notify({immediate:true});await until(()=>calls===1);}finally{observer.stop();}
});

test('a reply updated during inference is not marked as read by an older snapshot',async()=>{
 const run=fixture(),pending=Promise.withResolvers();let calls=0;const prompts=[];
 run.peerMessages=[{id:'r',fromTaskId:'@coordinator',toTaskId:'a',status:'unavailable',peerOutput:'上游暂时不可达'}];
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async options=>{calls++;prompts.push(options.prompt);if(calls===1)await pending.promise;return {status:'completed'};}});
 try{
  observer.notify({immediate:true});await until(()=>calls===1);
  Object.assign(run.peerMessages[0],{status:'answered',response:'已恢复，真实接口已确认'});observer.notify({immediate:true});pending.resolve();
  await until(()=>calls===2&&run.supervision.status==='observing');assert.match(prompts[1],/真实接口已确认/);
  observer.notify();await delay(15);assert.equal(calls,2);
 }finally{pending.resolve();observer.stop();}
});

test('real mailbox corrected answers are observed during and after an earlier observation',async()=>{
 const run=fixture(),pending=Promise.withResolvers(),mailbox=createPeerMailbox(run);let calls=0;const prompts=[];
 const [message]=await mailbox.sendCoordination([{taskId:'a',key:'interface',content:'请核对接口'}]);
 await mailbox.exchange('a',{resume:'继续原任务',answers:[{requestId:message.id,answer:'初次答复'}]});
 const observer=createExecutionSupervisor({run,intervalMs:1,turn:async options=>{calls++;prompts.push(options.prompt);if(calls===1)await pending.promise;return {status:'completed'};}});
 try{
  observer.notify({immediate:true});await until(()=>calls===1);
  await mailbox.exchange('a',{resume:'继续原任务',answers:[{requestId:message.id,answer:'更正：真实字段是name'}]});observer.notify({immediate:true});pending.resolve();
  await until(()=>calls===2&&run.supervision.status==='observing');assert.match(prompts[1],/真实字段是name/);
  await mailbox.exchange('a',{resume:'继续原任务',answers:[{requestId:message.id,answer:'补充：另有必填字段age'}]});observer.notify({immediate:true});
  await until(()=>calls===3&&run.supervision.status==='observing');assert.match(prompts[2],/必填字段age/);
  observer.notify();await delay(15);assert.equal(calls,3);
 }finally{pending.resolve();observer.stop();}
});
