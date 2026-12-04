import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import crypto from 'node:crypto';
import vm from 'node:vm';
import {refreshAgentActivity} from './agent-turn-activity.js';
import {syncParallelRecoveryOwner} from './parallel-recovery-owner.js';
const server=await readFile(new URL('../server.js',import.meta.url),'utf8');
const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
test('busy submit follows its real run without claiming a failed send or consuming the draft',async()=>{
 const notices=new Map();let polled='',renders=0;
 const c=vm.createContext({
  closeCodexThreadMenu(){},els:{},setSaveState(){},viewTreeId:'method',
  fetch:async()=>({ok:false,status:409,json:async()=>({code:'CHAT_QUEUE_BUSY',runId:'preparing-run',error:'正在准备'})}),
  directRunActionNotices:notices,directRunNodeKey:r=>r.treeId+':'+r.nodeId,
  pollDirectRun:async id=>{polled=id;},renderDirectRunDialog(){renders++;}
 });
 vm.runInContext(app.slice(app.indexOf('async function runCodex('),app.indexOf('\nfunction directRunStatusLabel(')),c);
 assert.equal(await c.runCodex({progress:true,treeId:'method',nodeId:'ROOT',prompt:'保留这条修改'}),false);
 assert.equal(polled,'preparing-run');
 assert.match(notices.get('method:ROOT'),/正在准备/);
 assert.doesNotMatch(notices.get('method:ROOT'),/未发送|重试/);
 assert.ok(renders>0);
});
test('run list polling refreshes recovered repair owners from a read-only coordinator snapshot',async()=>{
 const route=server.slice(server.indexOf("    if (reqPath === '/api/codex/runs' && req.method === 'GET')"),server.indexOf("    if (reqPath === '/api/codex/drafts'"));
 const run={id:'d',status:'running',parallel:{id:'p',recoveryRequestedAt:'requested',repairJobs:[]}};
 let snapshots=0,payload;
 const handle=vm.runInNewContext(`(async function(req,res){const reqPath='/api/codex/runs';${route}})`,{URL,
  latestNodeRuns:()=>[run],directRuns:new Map(),directRunControllers:new Map(),refreshAgentActivity,syncParallelRecoveryOwner,
  parallelCodex:{snapshot:async id=>{assert.equal(id,'p');snapshots++;return {id,status:'checking',coordination:{phase:'repairing'},jobs:[],repairJobs:[{taskId:'repair',status:'running'}]};}},
  publicDirectRun:r=>r,jsonResponse:(res,status,value)=>{payload=value;}
 });
 await handle({method:'GET',url:'/api/codex/runs',headers:{host:'fixture.invalid'}},{});
 assert.equal(snapshots,1);assert.equal(payload.runs[0].parallel.repairJobs[0].taskId,'repair');
 assert.equal(payload.runs[0].phase,'repairing');
});
const etag=vm.runInNewContext(server.slice(server.indexOf('function directRunEtag('),server.indexOf('\nasync function readBody('))+';directRunEtag',{crypto});
test('conditional tag is valid, covers every public field and ignores only derived clocks',()=>{
  const base={status:'running',output:'AB',progress:{elapsedMs:100,estimatedRemainingMs:200,estimateRangeMs:[100,300],overEstimate:false}};
  const tag=etag(base);assert.match(tag,/^W\/"[a-f0-9]{64}"$/);
  assert.equal(etag({...base,progress:{...base.progress,elapsedMs:110,estimatedRemainingMs:190,estimateRangeMs:[90,290]}}),tag);
  for(const update of [{output:'CD'},{review:{status:'completed'}},{parallel:{jobs:[{status:'completed'}]}},{presentation:{text:'hello'}},{manualDeliveries:[{path:'a'}]},{progress:{...base.progress,overEstimate:true}},{status:'completed'}])assert.notEqual(etag({...base,...update}),tag,JSON.stringify(update));
});
function client(fetch){
  let renders=0,clock=0;const timers=new Map();let nextTimer=1;
  const c=vm.createContext({fetch,Date,Map,Set,AbortController,encodeURIComponent,document:{addEventListener(){}},
    directRunPollers:new Map(),directRunPollRequests:new Map(),directRunStates:new Map([['r',{id:'r',status:'running',progress:{elapsedMs:100}}]]),directRunEtags:new Map([['r','old']]),deletedDirectRunIds:new Set(),
    setTimeout:(f,ms)=>{const id=nextTimer++;timers.set(id,{f,ms});return id;},clearTimeout:id=>timers.delete(id),
    scheduleDirectRunDialogRender:()=>renders++,refreshDirectRunClock:()=>clock++,rememberCodexParallelRun:()=>{},pollTreeChanges:async()=>{},viewTreeId:'method'});
  vm.runInContext(app.slice(app.indexOf('async function readDirectRunResponse('),app.indexOf('function stopDirectRunPolling(')),c);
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
    URL,directRuns:runs,directRunControllers:new Map(),directRunEtag:etag,publicDirectRun:run=>({...run}),refreshAgentActivity,parallelCodex:{},
    jsonResponse:(res,status,payload,headers={})=>{res.writeHead(status,headers);res.end(JSON.stringify(payload))}
  });
  const send=async(headers={},id='r')=>{const result={};await handle({method:'GET',url:'/api/codex/run/'+id,headers:{host:'localhost',...headers}},{writeHead:(status,headers)=>Object.assign(result,{status,headers}),end:body=>{result.body=body||''}},id);return result};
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

for (const stage of ['headers','body']) test(`hung ${stage} releases polling and reconnects without page reload`,async()=>{
 const h=client(async(url,{signal})=>{
   const pending=()=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
   if(stage==='headers')return pending();
   return {ok:true,status:200,json:pending};
 });
 const pending=h.c.pollDirectRun('r');await new Promise(resolve=>setImmediate(resolve));
 const deadline=[...h.timers.values()].find(timer=>timer.ms===10000);
 assert.ok(deadline,'every request, including body parsing, needs a deadline');deadline.f();
 await pending;assert.equal(h.c.directRunPollRequests.size,0);
 assert.equal([...h.timers.values()].some(timer=>timer.ms===1000),true);
 h.c.fetch=async()=>({status:200,ok:true,headers:new Headers(),json:async()=>({run:{id:'r',status:'stopped'}})});
 await h.c.pollDirectRun('r');assert.equal(h.c.directRunStates.get('r').status,'stopped');
});
test('releasing a poll aborts its transport, and a late reply cannot overwrite replacement',async()=>{
 let signal,done;const h=client(async(url,options)=>{signal=options.signal;return new Promise(r=>done=r)});
 const pending=h.c.pollDirectRun('r');h.c.stopDirectRunPolling('r');assert.equal(signal.aborted,true);
 h.c.fetch=async()=>({status:200,ok:true,headers:new Headers(),json:async()=>({run:{id:'r',status:'stopped'}})});
 await h.c.pollDirectRun('r');done({status:304});await pending;
 assert.equal(h.c.directRunStates.get('r').status,'stopped');assert.equal(h.timers.size,0);
});
test('clock and polling recovery work independently of pending network IO',()=>{
 const h=client(()=>new Promise(()=>{}));
 vm.runInContext(app.slice(app.indexOf('function maintainDirectRunProgress('),app.indexOf('async function restoreDirectRunConversations(')),h.c);
 h.c.maintainDirectRunProgress();assert.equal(h.clock,1);assert.equal(h.c.directRunPollRequests.size,1);
 h.c.maintainDirectRunProgress();assert.equal(h.clock,2);assert.equal(h.c.directRunPollRequests.size,1);
});
test('stopping does not reuse the remaining task duration estimate',()=>{
 const c=vm.createContext({Date,directRunDurationLabel:String,directRunStatusLabel:String});
 vm.runInContext(app.slice(app.indexOf('function directRunProgressText('),app.indexOf('function directRunVisibleError(')),c);
 const text=c.directRunProgressText({status:'stopping',progress:{label:'正在停止',elapsedMs:100,estimatedRemainingMs:999999,sampleCount:10}});
 assert.match(text,/停止/);assert.doesNotMatch(text,/预计|历史样本|999999/);
});

test('stop control transport has the same deadline and always reconnects after an unconfirmed response',async()=>{
 const h=client(()=>new Promise(()=>{}));
 Object.assign(h.c,{activeDirectRunId:'r',isDirectRunBusy:()=>true,directRunNodeKey:run=>run.id,
   directRunStoppingNodes:new Set(),renderDirectRunDialog:()=>{},setSaveState:()=>{},directRunActionNotices:new Map()});
 vm.runInContext(app.slice(app.indexOf('async function stopDirectRun()'),app.indexOf('async function exportDirectRun()')),h.c);
 h.c.fetch=async(url,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
 const pending=h.c.stopDirectRun();assert.equal(h.c.directRunStoppingNodes.has('r'),true);
 const deadline=[...h.timers.values()].find(timer=>timer.ms===10000);assert.ok(deadline);
 h.c.fetch=async()=>({status:304});deadline.f();await pending;
 assert.equal(h.c.directRunStoppingNodes.size,0);assert.match(h.c.directRunActionNotices.get('r'),/未确认/);
 await new Promise(resolve=>setImmediate(resolve));assert.equal(h.c.directRunPollRequests.size,0);
});
test('visible tick and reconnect are registered independently of the run poll loop',()=>{
 const callbacks=new Map(),events=new Map();let ticks=0,reconnections=0;
 const start=app.indexOf('  const canRefresh = () => !initialTreeLoading && !document.hidden;');
 assert.notEqual(start,-1);
 const c=vm.createContext({document:{hidden:false,addEventListener:(name,f)=>events.set(name,f)},
 window:{addEventListener:(name,f)=>events.set(name,f)},initialTreeLoading:false,pace:1,setInterval:(f,ms)=>callbacks.set(ms,f),
 maintainDirectRunProgress:options=>options?.reconnect?reconnections++:ticks++,refreshTreeChoices:async()=>{}});
 vm.runInContext(app.slice(start,app.indexOf('  reloadTimer = setInterval',start)),c);
 callbacks.get(1000)();assert.equal(ticks,1);
 for(const event of ['focus','online','visibilitychange'])events.get(event)();assert.equal(reconnections,3);
 c.document.hidden=true;callbacks.get(1000)();events.get('visibilitychange')();assert.equal(ticks,1);assert.equal(reconnections,3);
 c.document.hidden=false;c.initialTreeLoading=true;callbacks.get(1000)();events.get('focus')();assert.equal(ticks,1);assert.equal(reconnections,3);
});

for(const status of ['stopped','blocked','completed','failed','paused'])test(`visible ${status} snapshot reconciles external resume without reload`,async()=>{
 let calls=0;const h=client(async()=>{calls++;return {status:200,ok:true,headers:new Headers(),json:async()=>({run:{id:'r',status:'running',messages:[]}})}});
 Object.assign(h.c,{activeDirectRunId:'r',els:{directRunDialog:{open:true}}});
 h.c.directRunStates.set('r',{id:'r',status});
 vm.runInContext(app.slice(app.indexOf('function maintainDirectRunProgress('),app.indexOf('async function restoreDirectRunConversations(')),h.c);
 h.c.maintainDirectRunProgress();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(calls,1);assert.equal(h.c.directRunStates.get('r').status,'running');
 assert.equal(h.c.directRunPollers.size,1);
});
test('terminal observation is throttled, focuses immediately and never resumes execution',async()=>{
 let calls=0;const h=client(async(url,options)=>{calls++;assert.equal(options.method,undefined);return {status:304}});
 Object.assign(h.c,{activeDirectRunId:'r',els:{directRunDialog:{open:true}}});
 h.c.directRunStates.set('r',{id:'r',status:'stopped'});
 vm.runInContext(app.slice(app.indexOf('function maintainDirectRunProgress('),app.indexOf('async function restoreDirectRunConversations(')),h.c);
 h.c.maintainDirectRunProgress();await new Promise(resolve=>setImmediate(resolve));
 for(let i=0;i<5;i++)h.c.maintainDirectRunProgress();
 assert.equal(calls,1);assert.equal(h.c.directRunPollers.size,0);
 h.c.maintainDirectRunProgress({reconnect:true});await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,2);
 h.c.els.directRunDialog.open=false;h.c.maintainDirectRunProgress({reconnect:true});assert.equal(calls,2);
});


test('progress polling reuses loaded history and fetches full dialogue only when it changes or finishes',async()=>{
 const calls=[],old=[{role:'user',content:'原始问题'}];
 let status='running',messageCount=1;
 const h=client(async url=>{calls.push(url);return {status:200,ok:true,headers:new Headers(),json:async()=>({run:{id:'r',status,...(url.includes('?view=progress')?{messageCount}:{messages:[...old,{role:'assistant',content:'新答案'}]})}})};});
 h.c.directRunStates.get('r').messages=old;
 await h.c.pollDirectRun('r');assert.deepEqual(calls,['/api/codex/run/r?view=progress']);
 assert.equal(h.c.directRunStates.get('r').messages,old);
 calls.length=0;messageCount=2;await h.c.pollDirectRun('r');
 assert.deepEqual(calls,['/api/codex/run/r?view=progress','/api/codex/run/r']);
 assert.equal(h.c.directRunStates.get('r').messages.at(-1).content,'新答案');
 calls.length=0;status='completed';await h.c.pollDirectRun('r');
 assert.deepEqual(calls,['/api/codex/run/r?view=progress','/api/codex/run/r']);assert.equal(h.timers.size,0);
});


test('a resumed turn with unchanged message count refreshes history for its new generation',async()=>{
 const calls=[];const h=client(async url=>{calls.push(url);return {status:200,ok:true,headers:new Headers(),json:async()=>({run:{id:'r',status:'running',createdAt:'new-generation',...(url.includes('?view=progress')?{messageCount:1}:{messages:[{role:'user',content:'修改后的问题'}]})}})};});
 Object.assign(h.c.directRunStates.get('r'),{createdAt:'old-generation',messages:[{role:'user',content:'旧问题'}]});
 await h.c.pollDirectRun('r');assert.equal(calls.length,2);assert.equal(h.c.directRunStates.get('r').messages[0].content,'修改后的问题');
});
