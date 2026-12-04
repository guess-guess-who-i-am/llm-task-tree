import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecutionSupervisor} from './execution-supervision.js';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn){for(let i=0;i<200&&!fn();i++)await delay(2);assert.ok(fn(),'observable transition did not occur');}
const fixture=()=>({status:'running',objective:'修复现有项目，使用密码登录验收',jobs:[{taskId:'a',status:'running',resumeCheckpoint:'已验证入口，继续修复'}]});

test('mandatory execution identity survives an empty optional retrieval query',async()=>{
 for(const objective of ['修复现有项目，使用密码登录验收','```password=SYNTHETIC_ONLY_FENCE```']){
  const run=fixture();run.objective=objective;let options;
  const observer=createExecutionSupervisor({run,turn:async value=>{options=value;return {status:'completed'};}});
  try{observer.notify({immediate:true});await until(()=>options&&run.supervision.status==='observing');
   assert.ok(options.routingPrompt.trim(),'a mandatory execution task cannot depend on optional retrieval text');
   assert.doesNotMatch(options.routingPrompt,/SYNTHETIC_/);
   if(!objective.startsWith('```'))assert.match(options.routingPrompt,/密码登录验收/);
   assert.match(options.prompt,/修复现有项目|SYNTHETIC_ONLY_FENCE/,'the execution prompt retains the original task');
  }finally{observer.stop();}
 }
});

test('structured supervision failures preserve only controlled diagnostics without credentials',async()=>{
 const run=fixture(),events=[];
 const observer=createExecutionSupervisor({run,onEvent:(type,data)=>events.push({type,...data}),turn:async()=>({status:'failed',error:{message:'配置拒绝 password=SYNTHETIC_PASSWORD',code:'INVALID_CONFIG',httpStatus:400,status:'rejected',cause:{message:'Authorization: Bearer SYNTHETIC_BEARER',code:'AUTH_INVALID'},request:{apiKey:'SYNTHETIC_REQUEST'},stack:'SYNTHETIC_STACK'}})});
 try{observer.notify({immediate:true});await until(()=>run.supervision.status==='degraded');
  const failure=events.find(event=>event.type==='supervision_failed');
  assert.match(failure.error,/配置拒绝/);assert.equal(failure.code,'INVALID_CONFIG');assert.equal(failure.httpStatus,400);assert.equal(failure.status,'rejected');
  assert.equal(failure.cause.code,'AUTH_INVALID');assert.equal(run.supervision.errorDetails.code,'INVALID_CONFIG');
  assert.doesNotMatch(JSON.stringify({failure,state:run.supervision}),/SYNTHETIC_|\[object Object\]/);
 }finally{observer.stop();}
});

test('string supervision failures retain a safe explanation',async()=>{
 const run=fixture(),events=[];
 const observer=createExecutionSupervisor({run,onEvent:(type,data)=>events.push({type,...data}),turn:async()=>({status:'failed',error:'网关拒绝 api_key=SYNTHETIC_KEY; 请检查配置'})});
 try{observer.notify({immediate:true});await until(()=>run.supervision.status==='degraded');assert.match(run.supervision.error,/网关拒绝/);assert.doesNotMatch(JSON.stringify(events),/SYNTHETIC_/);}
 finally{observer.stop();}
});

test('deterministic config failure is gated across business changes and restarts, then allows one recovery probe',async()=>{
 let time=1000,revision='config-v1',calls=0;
 const run=fixture(),events=[];
 const options={run,now:()=>time,failureCooldownMs:100,getRecoveryIdentity:()=>revision,onEvent:(type,data)=>events.push({type,...data}),turn:async()=>{calls++;return {status:'failed',error:{message:'routingPrompt must not be empty',code:'INVALID_CONFIG',httpStatus:400}};}};
 let observer=createExecutionSupervisor(options);
 try{
  observer.notify({immediate:true});await until(()=>run.supervision.status==='degraded');
  run.jobs[0].resumeCheckpoint='业务文件发生变化';observer.notify({immediate:true});await delay(15);
  assert.equal(calls,1,'business evidence cannot repair the same invalid infrastructure contract');assert.equal(run.status,'running');
  const firstFailure=run.supervision.retryGate.firstFailureCheck;
  observer.stop();observer=createExecutionSupervisor(options);
  run.jobs[0].resumeCheckpoint='服务恢复后业务继续';observer.notify({immediate:true});await delay(15);assert.equal(calls,1,'persisted infrastructure gate survives supervisor recreation');
  revision='config-v2';observer.notify({immediate:true});await until(()=>calls===2&&run.supervision.status==='degraded');
  assert.equal(run.supervision.retryGate.firstFailureCheck,2,'meaningful configuration recovery starts a new failure identity');
  time+=50;run.jobs[0].resumeCheckpoint='更多业务证据';observer.notify({immediate:true});await delay(15);assert.equal(calls,2);
  time+=51;observer.notify({immediate:true});await until(()=>calls===3&&run.supervision.status==='degraded');
  assert.equal(run.supervision.retryGate.firstFailureCheck,2,'bounded probe retains the first failure reference');
  assert.ok(firstFailure<run.supervision.retryGate.firstFailureCheck);
  assert.equal(events.filter(event=>event.type==='supervision_failed').length,3);
 }finally{observer.stop();}
});

test('successful recovery clears the gate even when business evidence has not changed',async()=>{
 const run=fixture();let time=0,calls=0;
 const observer=createExecutionSupervisor({run,now:()=>time,failureCooldownMs:20,turn:async()=>++calls===1?{status:'failed',error:{code:'INVALID_CONFIG',message:'invalid configuration'}}:{status:'completed',output:'继续原任务'}});
 try{observer.notify({immediate:true});await until(()=>run.supervision.status==='degraded');time=21;observer.notify({immediate:true});await until(()=>calls===2&&run.supervision.status==='observing');assert.equal(run.supervision.retryGate,undefined);assert.equal(run.supervision.errorDetails,undefined);assert.equal(run.status,'running');}
 finally{observer.stop();}
});

test('evidence received during cooldown gets one deferred deadline probe without another notification',async()=>{
 const run=fixture();let calls=0;
 const observer=createExecutionSupervisor({run,failureCooldownMs:30,turn:async()=>++calls===1?{status:'failed',error:{code:'INVALID_CONFIG',message:'invalid configuration'}}:{status:'completed',output:'恢复后已观察保留进度'}});
 try{
  observer.notify({immediate:true});await until(()=>run.supervision.status==='degraded');
  run.jobs[0].resumeCheckpoint='冷却期间最后一次真实进度';
  for(let i=0;i<5;i++)observer.notify();
  await until(()=>calls===2&&run.supervision.status==='observing');await delay(40);
  assert.equal(calls,2,'one coalesced probe observes the latest retained evidence');
 }finally{observer.stop();}
});

test('lowercase provider configuration codes retain identity and enforce the same cooldown',async()=>{
 const run=fixture();let calls=0;
 const observer=createExecutionSupervisor({run,failureCooldownMs:1000,turn:async()=>{calls++;return {status:'failed',error:{code:'invalid_api_key',message:'Incorrect API key provided'}};}});
 try{observer.notify({immediate:true});await until(()=>run.supervision.status==='degraded');run.jobs[0].resumeCheckpoint='业务继续';observer.notify({immediate:true});await delay(15);assert.equal(calls,1);assert.equal(run.supervision.errorDetails.code,'invalid_api_key');}
 finally{observer.stop();}
});
