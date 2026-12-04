import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const reply=status=>({ok:true,status:200,json:async()=>({run:{id:'r',status}})});
function client(fetch){
  const timers=new Map();let next=1,renders=0,forgotten=0;
  const c=vm.createContext({fetch,AbortController,encodeURIComponent,
    codexParallelRunId:'r',codexParallelRun:{id:'r',status:'stopped'},codexParallelPollTimer:null,codexParallelPollRequest:null,
    els:{codexParallelDialog:{open:true},codexParallelState:{textContent:''}},
    setTimeout:(f,ms)=>{const id=next++;timers.set(id,{f,ms});return id;},clearTimeout:id=>timers.delete(id),
    renderParallelRun:run=>{renders++;c.codexParallelRun=run;c.codexParallelRunId=run.id;},
    rememberedCodexParallelRunId:()=> 'r',forgetCodexParallelRun:()=>forgotten++});
  vm.runInContext(app.slice(app.indexOf('async function readDirectRunResponse('),app.indexOf('function stopDirectRunPolling(')),c);
  vm.runInContext(app.slice(app.indexOf('function parallelRunTerminal('),app.indexOf('function rememberCodexParallelRun(')),c);
  const start=app.includes('function stopCodexParallelPolling(')?app.indexOf('function stopCodexParallelPolling('):app.indexOf('async function pollCodexParallelRun(');
  vm.runInContext(app.slice(start,app.indexOf('async function generateCodexParallelPlan(')),c);
  vm.runInContext(app.slice(app.indexOf('async function resumeCodexParallelRun('),app.indexOf('async function openCodexParallelDialog(')),c);
  return {c,timers,get renders(){return renders;},get forgotten(){return forgotten;}};
}

test('visible parallel terminal snapshots keep observing and discover external recovery',async()=>{
  let status='stopped',calls=0;
  const h=client(async(url,options)=>{calls++;assert.equal(options?.method,undefined);return reply(status);});
  await h.c.pollCodexParallelRun();
  const observation=[...h.timers.values()].find(t=>t.ms===5000);
  assert.ok(observation,'terminal resource can resume outside this page');
  status='running';await observation.f();
  assert.equal(h.c.codexParallelRun.status,'running');assert.equal(calls,2);
  assert.ok([...h.timers.values()].some(t=>t.ms===1000));
});

test('parallel poll deduplicates pending reads',async()=>{
  let done,calls=0;const pending=new Promise(resolve=>done=resolve);
  const h=client(async()=>{calls++;return pending;});
  const a=h.c.pollCodexParallelRun(),b=h.c.pollCodexParallelRun();
  assert.equal(calls,1);done(reply('running'));await Promise.all([a,b]);
  assert.equal(h.renders,1);
});

test('late parallel response cannot overwrite a different selected run',async()=>{
  let done;const h=client(()=>new Promise(resolve=>done=resolve));
  const pending=h.c.pollCodexParallelRun();h.c.codexParallelRunId='new-run';
  done(reply('failed'));await pending;
  assert.equal(h.renders,0);assert.equal(h.timers.size,0);
});

test('closing parallel panel cancels observation and discards pending output',async()=>{
  let done,signal;const h=client(async(url,options)=>{signal=options?.signal;return new Promise(resolve=>done=resolve);});
  const pending=h.c.pollCodexParallelRun();h.c.els.codexParallelDialog.open=false;
  h.c.stopCodexParallelPolling();assert.equal(signal.aborted,true);
  done(reply('running'));await pending;
  assert.equal(h.renders,0);assert.equal(h.timers.size,0);
});

for(const phase of ['headers','body'])test(`parallel ${phase} timeout retries without page reload`,async()=>{
  const h=client(async(url,{signal}={})=>{
    const hung=()=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    return phase==='headers'?hung():{ok:true,status:200,json:hung};
  });
  const pending=h.c.pollCodexParallelRun();await new Promise(resolve=>setImmediate(resolve));
  const deadline=[...h.timers.values()].find(t=>t.ms===10000);assert.ok(deadline);
  deadline.f();await pending;
  assert.match(h.c.els.codexParallelState.textContent,/超时/);
  assert.equal(h.c.codexParallelPollRequest,null);
  assert.ok([...h.timers.values()].some(t=>t.ms===5000));
  h.c.fetch=async()=>reply('running');await h.c.pollCodexParallelRun();
  assert.equal(h.c.codexParallelRun.status,'running');
});

test('transient restoration failure retains the saved run and keeps reconnecting',async()=>{
  const h=client(async()=>{throw Error('offline');});
  assert.equal(await h.c.resumeCodexParallelRun(),true);
  assert.equal(h.forgotten,0);assert.equal(h.c.codexParallelRunId,'r');
  assert.match(h.c.els.codexParallelState.textContent,/offline/);
  assert.ok([...h.timers.values()].some(t=>t.ms===5000));
});

test('missing saved run is cleared on an authoritative 404',async()=>{
  const h=client(async()=>({ok:false,status:404,json:async()=>({error:'not found'})}));
  assert.equal(await h.c.resumeCodexParallelRun(),false);
  assert.equal(h.forgotten,1);assert.equal(h.c.codexParallelRunId,'');assert.equal(h.timers.size,0);
});
