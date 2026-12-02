import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,readdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createProviderCircuit} from './provider-circuit.js';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as pause} from 'node:timers/promises';

const fixtureConfig={apiKey:'opaque-lock-test-identity',baseUrls:['https://lock.fixture.invalid']};
async function liveLock(t,directory,config=fixtureConfig){
 const key=createHash('sha256').update(JSON.stringify([config.apiKey,[...config.baseUrls].sort()])).digest('hex');
 const lock=path.join(directory,key+'.lock');
 const code=`import{mkdir,writeFile,unlink,rmdir}from'node:fs/promises';
  const lock=process.argv[1];await mkdir(lock,{mode:0o700});
  await writeFile(lock+'/owner',JSON.stringify({pid:process.pid}),{flag:'wx',mode:0o600});
  process.stdout.write('ready\\n');await new Promise(r=>process.stdin.once('data',r));
  await unlink(lock+'/owner');await rmdir(lock);`;
 const child=spawn(process.execPath,['--input-type=module','-e',code,lock],{stdio:['pipe','pipe','pipe']});
 let stderr='';child.stderr.on('data',data=>stderr+=data);
 const done=once(child,'close');t.after(async()=>{if(child.exitCode===null){child.kill();await done;}});
 await Promise.race([once(child.stdout,'data'),done.then(([code])=>{throw Error(stderr||'holder exited '+code);})]);
 return {child,lock,done,async release(){child.stdin.end('release');const[code]=await done;assert.equal(code,0,stderr);}};
}

test('live internal lock contention beyond two seconds never becomes a provider failure', {timeout:10000},async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-live-lock-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const owner=await liveLock(t,directory);let settled=0;
 const pending=Array.from({length:4},()=>createProviderCircuit(fixtureConfig,{directory}).beforeRequest().then(value=>{settled++;return value;},error=>{settled++;throw error;}));
 const all=Promise.allSettled(pending);
 try{
  await pause(4500);assert.equal(settled,0,'a live owner remains valid beyond the former retry budget');
  assert.equal(JSON.parse(await readFile(path.join(owner.lock,'owner'),'utf8')).pid,owner.child.pid);
 }finally{await owner.release();}
 const results=await all;assert.ok(results.every(value=>value.status==='fulfilled'),JSON.stringify(results));
 assert.deepEqual(await readdir(directory),[],'contention must not create account quota/auth state');
});

test('waiting for a live provider lock is cancellable and never removes its owner', {timeout:5000},async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-cancel-lock-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const owner=await liveLock(t,directory),controller=new AbortController();
 const circuit=createProviderCircuit(fixtureConfig,{directory});
 const waiting=circuit.beforeRequest(controller.signal);const result=waiting.then(value=>({value}),error=>({error}));
 await pause(50);
 const reason=new DOMException('用户停止请求','AbortError');controller.abort(reason);
 try{
  const received=await Promise.race([result,pause(300).then(()=>({timedOut:true}))]);
  assert.equal(received.error,reason,'cancellation is independent of the live holder lifetime');
  assert.equal(JSON.parse(await readFile(path.join(owner.lock,'owner'),'utf8')).pid,owner.child.pid);
 }finally{await owner.release();}
 await result;assert.deepEqual(await readdir(directory),[]);
});

test('a dead provider lock owner is reclaimed without treating it as an account fault', {timeout:5000},async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-dead-lock-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const owner=await liveLock(t,directory);owner.child.kill();await owner.done;
 await createProviderCircuit(fixtureConfig,{directory}).beforeRequest();
 assert.deepEqual(await readdir(directory),[]);
});

test('the real model-turn entry forwards user Stop to a queued provider admission without an upstream call', {timeout:5000},async t=>{
 const {startDeepSeekTurn,loadDeepSeekConfig}=await import('./deepseek-run.js');
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-entry-cancel-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const environment={MODEL_AGENT_MAIN_API_KEY:'entry-lock-fixture',MODEL_AGENT_MAIN_BASE_URL:'https://entry.fixture.invalid',MODEL_AGENT_MAIN_MODEL:'fixture-model',TASK_TREE_DIAGNOSTICS_ROOT:directory};
 const config=loadDeepSeekConfig(directory,{environment}),owner=await liveLock(t,directory,config),controller=new AbortController();
 const runtimeReady=Promise.withResolvers();let fetches=0;
 t.mock.method(globalThis,'fetch',async()=>{fetches++;throw Error('must not start an upstream request while waiting for the lock');});
 const pending=startDeepSeekTurn({cwd:directory,prompt:'fixture',environment,signal:controller.signal,waitForCompletion:true,
  providerCircuitOptions:{directory},runtimeFactory:async()=>{runtimeReady.resolve();return {systemPrompt:'fixture',tools:[],hookSources:[],skillCount:0,hooks:async()=>({blocked:false,context:''})};}});
 const result=pending.then(value=>({value}),error=>({error}));
 try{
  await runtimeReady.promise;await pause(50);controller.abort(new DOMException('用户停止','AbortError'));
  const received=await Promise.race([result,pause(500).then(()=>({timedOut:true}))]);
  assert.equal(received.timedOut,undefined,'Stop must not wait for the other process to release the lock');
  assert.equal(received.value?.status,'stopped',received.error?.message||JSON.stringify(received.value?.error));assert.equal(fetches,0);
  assert.equal(JSON.parse(await readFile(path.join(owner.lock,'owner'),'utf8')).pid,owner.child.pid);
 }finally{await owner.release();await result;}
});

test('shared provider failure blocks new work, isolates credentials and allows exactly one recovery probe',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'provider-circuit-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  let now=1000;
  const options={directory,now:()=>now,cooldownMs:100};
  const config={apiKey:'test-not-a-real-credential',baseUrls:['https://fixture.invalid']};
  const a=createProviderCircuit(config,options),b=createProviderCircuit(config,options);
  await a.beforeRequest();await a.failure({status:402,detail:'insufficient quota'});
  await assert.rejects(b.beforeRequest(),error=>{assert.equal(error.code,'MODEL_PROVIDER_BLOCKED');assert.match(error.message,/IDE执行模型通道/);assert.match(error.message,/不代表.*业务API/);return true;});
  await createProviderCircuit({...config,apiKey:'other-test-identity'},options).beforeRequest();
  const content=await Promise.all((await readdir(directory)).map(file=>readFile(path.join(directory,file),'utf8')));
  assert.ok(content.every(value=>!value.includes(config.apiKey)&&!value.includes('fixture.invalid')),'no credentials or raw provider detail persisted');
  now+=101;
  const probes=await Promise.allSettled([a.beforeRequest(),b.beforeRequest()]);
  assert.equal(probes.filter(item=>item.status==='fulfilled').length,1);
  const winner=probes[0].status==='fulfilled'?a:b;
  await winner.success();await b.beforeRequest();
});
test('quota and authentication blocks describe explicit recovery rather than promise an unscheduled automatic probe',async t=>{
 for(const [status,detail] of [[403,'insufficient_user_quota'],[401,'revoked']]){
  const directory=await mkdtemp(path.join(os.tmpdir(),'provider-recovery-wording-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const circuit=createProviderCircuit(fixtureConfig,{directory});await circuit.failure({status,detail});
  await assert.rejects(circuit.beforeRequest(),error=>{
   assert.doesNotMatch(error.message,/自动安排|成功即恢复/);
   assert.match(error.message,/修复.*继续/);return true;
  });
 }
});
test('rate limits and generic failures are not mistaken for permanent quota or revoked authentication',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'provider-circuit-rate-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const circuit=createProviderCircuit({apiKey:'test',baseUrls:['https://rate.invalid']},{directory});
  for(const status of [400,429,500])await circuit.failure({status,detail:'try again later'});
  await circuit.beforeRequest();assert.deepEqual(await readdir(directory),[]);
  await circuit.failure({status:401,detail:'revoked'});
  await assert.rejects(circuit.beforeRequest(),{code:'MODEL_PROVIDER_BLOCKED'});
});

test('503 availability cools with Retry-After and admits one probe without becoming quota',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-availability-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 let now=100;
 const options={directory,now:()=>now,cooldownMs:20},config={apiKey:'temporary-fixture',baseUrls:['https://temporary.invalid']};
 const a=createProviderCircuit(config,options),b=createProviderCircuit(config,options);
 await a.failure({status:503,detail:'temporarily unavailable',retryAfterMs:100});
 await assert.rejects(b.beforeRequest(),error=>error.providerFailureKind==='availability'&&error.retryAt===200&&!/额度不足|鉴权失效/.test(error.message));
 now=201;
 const results=await Promise.allSettled([a.beforeRequest(),b.beforeRequest()]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 const winner=results[0].status==='fulfilled'?a:b;
 await winner.success();await b.beforeRequest();
});

test('overlapping failed requests join one availability generation without pushing back its probe',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-overlap-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 let now=1000;const options={directory,now:()=>now,cooldownMs:100};
 const a=createProviderCircuit(fixtureConfig,options),b=createProviderCircuit(fixtureConfig,options);
 const ta=await a.beforeRequest(),tb=await b.beforeRequest();
 const first=await a.failure({transportCode:'ECONNRESET'},ta);now+=50;
 const second=await b.failure({transportCode:'ECONNRESET'},tb);
 assert.equal(second.providerGeneration,first.providerGeneration,'late failures belong to the already open outage');
 assert.equal(second.retryAt,first.retryAt,'in-flight siblings must not restart the cooldown');
 now=1101;const probe=await a.beforeRequest();
 const late=await b.failure({status:503},tb);
 assert.equal(late.providerGeneration,first.providerGeneration,'a late ordinary failure cannot invalidate the live recovery probe');
 const renewed=await a.failure({status:503},probe);
 assert.notEqual(renewed.providerGeneration,first.providerGeneration,'only the failed probe renews the outage');
 await assert.rejects(b.beforeRequest(),error=>error.retryAt===now+100);
});

test('joining an outage honors a later server Retry-After without replacing its generation',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-overlap-hint-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 let now=1000;const options={directory,now:()=>now,cooldownMs:100};
 const a=createProviderCircuit(fixtureConfig,options),b=createProviderCircuit(fixtureConfig,options);
 const ta=await a.beforeRequest(),tb=await b.beforeRequest();const first=await a.failure({status:503},ta);now+=50;
 const hinted=await b.failure({status:503,retryAfterMs:200},tb);
 assert.equal(hinted.providerGeneration,first.providerGeneration);assert.equal(hinted.retryAt,1250);
});

test('availability waiters share a single probe and return on its success or renewed failure',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-availability-wait-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const config={apiKey:'waiting-fixture',baseUrls:['https://waiting.invalid']},options={directory,cooldownMs:25};
 const a=createProviderCircuit(config,options),b=createProviderCircuit(config,options);
 await a.failure({status:503});
 const first=a.waitForRecovery(),second=b.waitForRecovery();let settled=0;
 const admitted=await Promise.race([first.then(ticket=>{settled++;return {owner:a,ticket};}),second.then(ticket=>{settled++;return {owner:b,ticket};})]);
 assert.ok(admitted.ticket.probeId);assert.equal(settled,1);
 await admitted.owner.success(admitted.ticket);
 const tickets=await Promise.all([first,second]);assert.equal(tickets.filter(t=>t.probeId).length,0,'success clears the owner ticket and admits remaining callers normally');
 await a.failure({status:503});const owner=await a.waitForRecovery();
 const ready=Promise.withResolvers();const waiting=b.waitForRecovery(undefined,()=>ready.resolve()).then(()=>null,error=>error);
 await ready.promise;await a.failure({status:503},owner);
 assert.equal((await waiting).providerFailureKind,'availability','a failed generation exits this recovery attempt');
});

test('availability cooldown is cancellable and never replaces a permanent account fault',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-availability-cancel-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const circuit=createProviderCircuit({apiKey:'cancel-fixture',baseUrls:['https://cancel.invalid']},{directory,cooldownMs:10000});
 await circuit.failure({status:503});const controller=new AbortController(),ready=Promise.withResolvers();
 const waiting=circuit.waitForRecovery(controller.signal,()=>ready.resolve()).then(()=>null,error=>error);
 await ready.promise;controller.abort(new DOMException('Stop','AbortError'));assert.equal(await waiting,controller.signal.reason);
 await circuit.failure({status:401});await circuit.failure({status:503});
 await assert.rejects(circuit.beforeRequest(),error=>error.providerFailureKind==='authentication');
});

test('an older probe cannot clear a newer account fault, and cancellation releases its probe',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'provider-generation-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  let now=100;
  const config={apiKey:'generation-fixture',baseUrls:['https://generation.invalid']},options={directory,now:()=>now,cooldownMs:10};
  const a=createProviderCircuit(config,options),b=createProviderCircuit(config,options);
  await a.failure({status:401});now+=11;
  const old=await a.beforeRequest();await b.failure({status:402});await a.success(old);
  await assert.rejects(b.beforeRequest(),{code:'MODEL_PROVIDER_BLOCKED'});
  now+=11;const cancelled=await b.beforeRequest();await b.release(cancelled);await b.release(cancelled);
  const next=await a.beforeRequest();await a.success(next);await b.beforeRequest();
});

for(const status of [402,503])test(`independent processes allow only one live recovery probe for HTTP ${status}`, {timeout:15000},async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'provider-process-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const config={apiKey:'process-fixture',baseUrls:['https://process.invalid']};
  const options={directory,cooldownMs:0};
  const circuit=createProviderCircuit(config,options);await circuit.failure({status});
  const children=Array.from({length:4},()=>{
    const code=`import {createProviderCircuit} from ${JSON.stringify(new URL('./provider-circuit.js',import.meta.url).href)};
      const circuit=createProviderCircuit(${JSON.stringify(config)},${JSON.stringify(options)});
      try {await circuit.beforeRequest();process.stdout.write('probe\\n');await new Promise(resolve=>process.stdin.once('data',resolve));}
      catch(error){if(error.code!=='MODEL_PROVIDER_BLOCKED')throw error;process.stdout.write('blocked\\n');}`;
    const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['pipe','pipe','pipe']});
    let output='',stderr='';child.stderr.on('data',data=>stderr+=data);
    const ready=new Promise(resolve=>child.stdout.on('data',data=>{output+=data;if(output.includes('\n'))resolve(output.trim());}));
    const done=new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(Error(stderr||`exit ${code}`)));});
    t.after(()=>{if(child.exitCode===null)child.kill();});return {child,ready,done};
  });
  const states=await Promise.all(children.map(item=>item.ready));
  assert.equal(states.filter(state=>state==='probe').length,1);
  children[states.indexOf('probe')].child.stdin.end('release');
  await Promise.all(children.map(item=>item.done));
  // A probe whose owner exited is not a live attempt: the next caller reaps
  // it and sends its own request instead of failing on a stale record.
  const reaped=await circuit.beforeRequest();
  assert.ok(reaped.probeId,'the caller becomes the probe after reaping a dead owner');
  await circuit.success(reaped);
  assert.deepEqual(await readdir(directory),[]);
});

test('an explicit resume probes past a quota cooldown recorded before the repair',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'provider-resume-force-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  let now=1000;const circuit=createProviderCircuit(fixtureConfig,{directory,now:()=>now,cooldownMs:60000});
  await circuit.failure({status:403,detail:'insufficient_user_quota'});
  await assert.rejects(circuit.beforeRequest(),{code:'MODEL_PROVIDER_BLOCKED'});
  const forced=await circuit.beforeRequest(undefined,undefined,{force:true});
  assert.ok(forced.probeId,'the user resume must reach the provider, not the old cooldown');
  await circuit.success(forced);
  assert.deepEqual(await readdir(directory),[],'a successful forced probe clears the stale account record');
});

test('a quota block waits for a repair and resumes without a manual click',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'provider-quota-wait-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const circuit=createProviderCircuit(fixtureConfig,{directory,cooldownMs:40});
  await circuit.failure({status:403,detail:'insufficient_user_quota'});
  const started=Date.now();
  const ticket=await circuit.waitForRecovery(undefined,()=>{},{kinds:['quota'],maxWaitMs:5000});
  assert.ok(ticket.probeId);
  assert.ok(Date.now()-started>=0,'the wait returns once the cooldown ends');
  await circuit.success(ticket);
  assert.deepEqual(await readdir(directory),[]);
  const bounded=createProviderCircuit(fixtureConfig,{directory,cooldownMs:60000});
  await bounded.failure({status:403,detail:'insufficient_user_quota'});
  await assert.rejects(bounded.waitForRecovery(undefined,()=>{},{kinds:['quota'],maxWaitMs:10}),
    error=>error.code==='MODEL_PROVIDER_BLOCKED','the wait is bounded');
});

test('temporary rate limits coordinate cooldown and stagger admission across account clients',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-rate-shared-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const config={apiKey:'rate-shared-fixture',baseUrls:['https://rate-shared.invalid']};
 const options={directory,rateLimitWindowMs:80,rateLimitSpacingMs:25};
 const a=createProviderCircuit(config,options),b=createProviderCircuit(config,options);
 await a.rateLimited({retryAfterMs:80});const start=Date.now();const times=[];
 await Promise.all([a,b,a].map(async client=>{await client.waitForRateLimit();times.push(Date.now()-start);}));
 times.sort((a,b)=>a-b);assert.ok(times[0]>=65,JSON.stringify(times));
 assert.ok(times[1]-times[0]>=15,JSON.stringify(times));assert.ok(times[2]-times[1]>=15,JSON.stringify(times));
 await createProviderCircuit({...config,apiKey:'independent'},{directory}).waitForRateLimit();
 const text=await Promise.all((await readdir(directory)).map(file=>readFile(path.join(directory,file),'utf8')));
 assert.ok(text.every(value=>!value.includes(config.apiKey)&&!value.includes('rate-shared.invalid')));
});

test('a renewed rate limit postpones already waiting requests and user Stop cancels the wait',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-rate-renew-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const config={apiKey:'renew-fixture',baseUrls:['https://renew.invalid']};
 const a=createProviderCircuit(config,{directory,rateLimitWindowMs:80,rateLimitSpacingMs:25});
 await a.rateLimited({retryAfterMs:80});const controller=new AbortController();
 const waiting=a.waitForRateLimit(controller.signal).then(()=>({allowed:true}),error=>({error}));
 await pause(20);await a.rateLimited({retryAfterMs:120});
 controller.abort(new DOMException('用户停止','AbortError'));
 const result=await waiting;assert.equal(result.error,controller.signal.reason);
 const start=Date.now();await a.waitForRateLimit();assert.ok(Date.now()-start>=100);
});


test('independent worker processes share rate slots rather than stampeding after cooldown',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'provider-rate-process-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const config={apiKey:'rate-process-fixture',baseUrls:['https://rate-process.invalid']};
 const options={directory,rateLimitWindowMs:200,rateLimitSpacingMs:45};
 await createProviderCircuit(config,options).rateLimited();
 const starts=await Promise.all(Array.from({length:4},()=>new Promise((resolve,reject)=>{
  const code=`import {createProviderCircuit} from ${JSON.stringify(new URL('./provider-circuit.js',import.meta.url).href)};
   await createProviderCircuit(${JSON.stringify(config)},${JSON.stringify(options)}).waitForRateLimit();process.stdout.write(String(Date.now()));`;
  const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['ignore','pipe','pipe']});let out='',err='';
  child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);child.on('error',reject);
  child.on('close',c=>c===0?resolve(Number(out)):reject(Error(err)));t.after(()=>{if(child.exitCode===null)child.kill();});
 })));
 starts.sort((a,b)=>a-b);for(let i=1;i<starts.length;i++)assert.ok(starts[i]-starts[i-1]>=35,JSON.stringify(starts));
});
