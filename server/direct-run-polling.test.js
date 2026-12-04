import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import crypto from 'node:crypto';
import vm from 'node:vm';
import {refreshAgentActivity} from './agent-turn-activity.js';
const server=await readFile(new URL('../server.js',import.meta.url),'utf8');
const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const etag=vm.runInNewContext(server.slice(server.indexOf('function directRunEtag('),server.indexOf('\nasync function readBody('))+';directRunEtag',{crypto});
test('conditional tag is valid, covers every public field and ignores only derived clocks',()=>{
  const base={status:'running',output:'AB',progress:{elapsedMs:100,estimatedRemainingMs:200,estimateRangeMs:[100,300],overEstimate:false}};
  const tag=etag(base);assert.match(tag,/^W\/"[a-f0-9]{64}"$/);
  assert.equal(etag({...base,progress:{...base.progress,elapsedMs:110,estimatedRemainingMs:190,estimateRangeMs:[90,290]}}),tag);
  for(const update of [{output:'CD'},{review:{status:'completed'}},{parallel:{jobs:[{status:'completed'}]}},{presentation:{text:'hello'}},{manualDeliveries:[{path:'a'}]},{progress:{...base.progress,overEstimate:true}},{status:'completed'}])assert.notEqual(etag({...base,...update}),tag,JSON.stringify(update));
});
function client(fetch){
  let renders=0,clock=0;const timers=new Map();let nextTimer=1;
  const c=vm.createContext({fetch,Date,Map,Set,encodeURIComponent,
    directRunPollers:new Map(),directRunPollRequests:new Map(),directRunStates:new Map([['r',{id:'r',status:'running',progress:{elapsedMs:100}}]]),directRunEtags:new Map([['r','old']]),deletedDirectRunIds:new Set(),
    setTimeout:(f,ms)=>{const id=nextTimer++;timers.set(id,{f,ms});return id;},clearTimeout:id=>timers.delete(id),
    scheduleDirectRunDialogRender:()=>renders++,refreshDirectRunClock:()=>clock++,rememberCodexParallelRun:()=>{},pollTreeChanges:async()=>{},viewTreeId:'method'});
  vm.runInContext(app.slice(app.indexOf('function stopDirectRunPolling('),app.indexOf("\ndocument.addEventListener('parallel-agent-recovery'")),c);
  vm.runInContext(app.slice(app.indexOf('async function pollDirectRun('),app.indexOf('\n// No transcript, cards or Markdown work')),c);
  return {c,timers,get renders(){return renders},get clock(){return clock}};
}
test('304 skips JSON parsing and transcript rendering, keeps a live clock',async()=>{
  const h=client(async()=>({status:304,json:()=>{throw Error('must not parse 304')}}));
  await h.c.pollDirectRun('r');assert.equal(h.renders,0);assert.equal(h.clock,1);assert.equal(h.timers.size,1);
});
test('in-flight polling coalesces and deletion cannot restart a timer',async()=>{
  let done,calls=0;const response=new Promise(r=>done=r);
  const h=client(async()=>{calls++;return response});
  const a=h.c.pollDirectRun('r'),b=h.c.pollDirectRun('r');await Promise.resolve();assert.equal(calls,1);
  h.c.deletedDirectRunIds.add('r');h.c.stopDirectRunPolling('r');done({status:304});await Promise.all([a,b]);assert.equal(h.timers.size,0);
});
test('terminal snapshots stop polling, clear stale errors and 304 does not re-arm terminal runs',async()=>{
  const h=client(async()=>({status:200,ok:true,headers:new Headers({etag:'new'}),json:async()=>({run:{id:'r',status:'completed',progress:{elapsedMs:200}}})}));
  await h.c.pollDirectRun('r');assert.equal(h.timers.size,0);assert.equal(h.c.directRunStates.get('r').status,'completed');
  h.c.fetch=async()=>({status:304});await h.c.pollDirectRun('r');assert.equal(h.timers.size,0);
});
test('304 recovers progress-read errors and a running elapsed clock advances without rerendering',async()=>{
  const h=client(async()=>({status:304}));h.c.directRunStates.get('r').progressReadError='disconnected';
  await h.c.pollDirectRun('r');assert.equal(h.c.directRunStates.get('r').progressReadError,undefined);assert.equal(h.renders,1);
  const context=vm.createContext({Date:{now:()=>5000,parse:Date.parse},directRunDurationLabel:String,directRunStatusLabel:String});
  vm.runInContext(app.slice(app.indexOf('function directRunProgressText('),app.indexOf('\nfunction directRunVisibleError(')),context);
  const running={status:'running',_progressReceivedAt:4000,progress:{elapsedMs:100,estimatedRemainingMs:5000,sampleCount:1}};
  assert.match(context.directRunProgressText(running),/已用时 1100/);
  assert.match(context.directRunProgressText({...running,status:'completed'}),/本轮用时 100/);
});

test('real GET route sends validators, returns empty 304, notices equal-length edits and preserves 404',async()=>{
  const route=server.slice(server.indexOf('    if (directRunMatch && req.method === "GET")'),server.indexOf('    if (reqPath === "/api/codex/parallel" && req.method === "POST")'));
  const runs=new Map([['r',{id:'r',status:'running',output:'AB',review:null,progress:{elapsedMs:1}}]]);
  const handle=vm.runInNewContext(`(async function(req,res,id){const directRunMatch=['',id];${route}})`,{
    directRuns:runs,directRunControllers:new Map(),directRunEtag:etag,publicDirectRun:run=>({...run}),refreshAgentActivity,parallelCodex:{},
    jsonResponse:(res,status,payload,headers={})=>{res.writeHead(status,headers);res.end(JSON.stringify(payload))}
  });
  const send=async(headers={},id='r')=>{const result={};await handle({method:'GET',headers},{writeHead:(status,headers)=>Object.assign(result,{status,headers}),end:body=>{result.body=body||''}},id);return result};
  const first=await send();assert.equal(first.status,200);assert.match(first.headers.etag,/^W\//);
  const second=await send({'if-none-match':first.headers.etag});assert.equal(second.status,304);assert.equal(second.body,'');
  runs.get('r').output='CD';assert.equal((await send({'if-none-match':first.headers.etag})).status,200);
  const current=await send();assert.equal((await send({'if-none-match':'"other", '+current.headers.etag.replace('W/','')})).status,304);
  assert.equal((await send({'if-none-match':'*'},'missing')).status,404);
});

test('streaming a new answer token leaves unchanged reasoning DOM untouched',()=>{
  const context=vm.createContext({renderMarkdownLite:value=>`<p>${value}</p>`});
  vm.runInContext(app.slice(app.indexOf('function updateDirectRunStreamElement('),app.indexOf('\nfunction renderDirectRunError(')),context);
  let writes=0;let text='same reasoning';const element={classList:{toggle(){}},get textContent(){return text},set textContent(v){writes++;text=v}};
  context.updateDirectRunStreamElement(element,'same reasoning',true);assert.equal(writes,0);
  context.updateDirectRunStreamElement(element,'new reasoning',true);assert.equal(writes,1);
});
