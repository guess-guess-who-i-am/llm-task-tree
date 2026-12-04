import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createProgressSummaryStore,PROGRESS_SUMMARY_PROMPT} from './agent-progress-summary.js';
import {completeModelText} from './deepseek-run.js';
import {readRequestText} from './test-request-body.js';

test('summary generation is asynchronous, deduplicated and stores the complete model explanation',async()=>{
  let finish,calls=0;const summary='实际采用的办法。'.repeat(35)+'仍未在真实环境验证。';
  const store=createProgressSummaryStore({complete:async()=>{calls++;await new Promise(r=>{finish=r;});return {text:summary,model:'gpt-6.1-sol'};}});
  const job={taskId:'a',status:'completed',title:'修复重复写入',output:'已修复重试重复写入，真实环境未验证。'};
  assert.equal(store.read('r',job).status,'pending');
  assert.equal(store.read('r',job).status,'pending');
  await Promise.resolve();assert.equal(calls,1);
  finish();await store.settled();
  assert.equal(store.read('r',job).summary,summary,'no substring or truncation after model generation');
  assert.equal(store.read('r',job).status,'ready');assert.equal(calls,1);
  assert.match(PROGRESS_SUMMARY_PROMPT,/不逐句摘录/);assert.match(PROGRESS_SUMMARY_PROMPT,/未验证/);
});

test('live updates reuse previous semantic summary plus new information, terminal output bypasses display cooldown',async()=>{
  let clock=100000;const requests=[];
  const store=createProgressSummaryStore({now:()=>clock,complete:async messages=>{requests.push(JSON.parse(messages[1].content));return {text:'保留不同来源，同一条重试不重复写入。'};}});
  const job={taskId:'a',status:'running',title:'来源修复',liveOutput:'已定位问题。'};
  store.read('r',job);await store.settled();
  job.liveOutput+='改为每个来源分别保存。';
  assert.equal(store.read('r',job).status,'updating');await store.settled();assert.equal(requests.length,1);
  clock+=30000;store.read('r',job);await store.settled();
  assert.equal(requests.length,2);assert.equal(requests[1].newOutput,'改为每个来源分别保存。');assert.match(requests[1].previousSummary,/不同来源/);
  job.status='completed';job.output='修复完成，但旧丢失的数据不能恢复。';
  store.read('r',job);await store.settled();assert.equal(requests.length,3);
  assert.equal(requests[2].newOutput,job.output);assert.equal(requests[2].previousSummary,'');
});

test('changed source is summarized again, failures do not become raw excerpts and explicit retry recovers',async()=>{
  let fail=true;let calls=0;
  const store=createProgressSummaryStore({complete:async()=>{calls++;if(fail)throw Error('provider offline');return {text:'找到写入错误，改用来源编号去重。'};}});
  const job={taskId:'a',status:'completed',title:'修复',output:'原文不是给用户的简短总结'};
  store.read('r',job);await store.settled();assert.equal(store.read('r',job).status,'error');assert.equal(store.read('r',job).summary,'');assert.equal(calls,1);
  fail=false;store.read('r',job,{retry:true});await store.settled();assert.equal(store.read('r',job).status,'ready');assert.equal(calls,2);
  job.output='另外一种办法，并且存在新的限制';store.read('r',job);await store.settled();assert.equal(calls,3);
  assert.equal(store.read('other-run',job).status,'pending','identical task IDs in different runs stay isolated');await store.settled();
});

test('empty output does not call the model and failure reasons remain part of the material',async()=>{
  const inputs=[];const store=createProgressSummaryStore({complete:async m=>{inputs.push(JSON.parse(m[1].content));return {text:'缺少原图，目前还不能验证。'};}});
  const job={taskId:'a',status:'running',title:'检查图片'};
  assert.equal(store.read('r',job).status,'empty');assert.equal(inputs.length,0);
  job.status='failed';job.error='找不到原图';store.read('r',job);await store.settled();assert.equal(inputs[0].error,'找不到原图');
});

test('explicit retry immediately retries a failed live summary during its display cooldown',async()=>{
  let calls=0;
  const store=createProgressSummaryStore({now:()=>100000,complete:async()=>{
    if(++calls===1)throw Error('temporary provider failure');
    return {text:'已找到重复写入的原因，正在修复。'};
  }});
  const job={taskId:'a',status:'running',title:'修复',liveOutput:'已定位重试重复保存。'};
  store.read('r',job);await store.settled();
  assert.equal(store.read('r',job).status,'error');assert.equal(calls,1);
  store.read('r',job,{retry:true});await store.settled();
  assert.equal(store.read('r',job).status,'ready');assert.equal(calls,2);
});

test('text-only summary uses existing streaming transport, low effort and no tool runtime',async t=>{
  const requests=[];const server=http.createServer(async(req,res)=>{
    const body=await readRequestText(req);requests.push(JSON.parse(body));
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write('data: '+JSON.stringify({choices:[{delta:{content:'已修复重复写入，真实环境仍未验证。'},finish_reason:null}]})+'\n\n');
    res.write('data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:60,completion_tokens:20}})+'\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  const progress=[];
  const result=await completeModelText({onProgress:event=>progress.push(event),cwd:'/tmp',environment:{MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${server.address().port}/v1`,MODEL_AGENT_MAIN_API_KEY:'fixture-only',MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_REASONING_EFFORT:'low',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},messages:[{role:'system',content:PROGRESS_SUMMARY_PROMPT},{role:'user',content:'测试材料'}]});
  assert.equal(result.text,'已修复重复写入，真实环境仍未验证。');assert.equal(requests.length,1);
  assert.equal(requests[0].reasoning_effort,'low');assert.equal(requests[0].model,'gpt-6.1-sol');assert.equal(requests[0].tools,undefined);assert.equal(result.usage.outputTokens,20);
  assert.equal(progress.at(-1).characters,result.text.length);assert.equal(progress.at(-1).phase,'writing');
  assert.ok(progress.every(event=>Object.keys(event).every(key=>['phase','characters'].includes(key))),'progress never exposes reasoning or raw model text');
});

test('closing a page cancels a live summary and never starts its queued summary after reopen',async()=>{
  let generation=new AbortController(),calls=0,started;
  const ready=new Promise(r=>started=r);
  const store=createProgressSummaryStore({getSignal:()=>generation.signal,complete:async(messages,job,signal)=>{
    calls++;started();await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }});
  store.read('r',{taskId:'a',status:'running',liveOutput:'a'});
  store.read('r',{taskId:'b',status:'running',liveOutput:'b'});
  await ready;generation.abort(new DOMException('page closed','AbortError'));generation=new AbortController();
  await store.settled();assert.equal(calls,1);
});
