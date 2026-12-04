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
  await assert.rejects(b.beforeRequest(),{code:'MODEL_PROVIDER_BLOCKED'});
  await createProviderCircuit({...config,apiKey:'other-test-identity'},options).beforeRequest();
  const content=await Promise.all((await readdir(directory)).map(file=>readFile(path.join(directory,file),'utf8')));
  assert.ok(content.every(value=>!value.includes(config.apiKey)&&!value.includes('fixture.invalid')),'no credentials or raw provider detail persisted');
  now+=101;
  const probes=await Promise.allSettled([a.beforeRequest(),b.beforeRequest()]);
  assert.equal(probes.filter(item=>item.status==='fulfilled').length,1);
  const winner=probes[0].status==='fulfilled'?a:b;
  await winner.success();await b.beforeRequest();
});
test('rate limits and generic failures are not mistaken for permanent quota or revoked authentication',async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'provider-circuit-rate-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const circuit=createProviderCircuit({apiKey:'test',baseUrls:['https://rate.invalid']},{directory});
  for(const status of [400,429,500,503])await circuit.failure({status,detail:'try again later'});
  await circuit.beforeRequest();assert.deepEqual(await readdir(directory),[]);
  await circuit.failure({status:401,detail:'revoked'});
  await assert.rejects(circuit.beforeRequest(),{code:'MODEL_PROVIDER_BLOCKED'});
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

test('independent processes allow only one live account recovery probe', {timeout:15000},async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'provider-process-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const config={apiKey:'process-fixture',baseUrls:['https://process.invalid']};
  const options={directory,cooldownMs:0};
  const circuit=createProviderCircuit(config,options);await circuit.failure({status:402});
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
  children.forEach(item=>item.child.stdin.end('release'));await Promise.all(children.map(item=>item.done));
  // The next caller reaps the dead probe but stays fail-closed on that attempt.
  await assert.rejects(circuit.beforeRequest(),{code:'MODEL_PROVIDER_BLOCKED'});
  await circuit.success(await circuit.beforeRequest());
});
