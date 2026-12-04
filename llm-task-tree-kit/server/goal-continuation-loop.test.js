import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {serveAgentCapacity} from './agent-capacity.js';
const {startDeepSeekTurn}=await import(process.env.GOAL_CONTINUATION_RUNTIME||'./deepseek-run.js');
let root,broker;
const measurements=[];
before(async()=>{root=await mkdtemp(path.join(os.tmpdir(),'goal-loop-'));broker=await serveAgentCapacity(path.join(root,'cap.sock'),{idleGraceMs:0});});
after(async()=>{
  await broker.close();await rm(root,{recursive:true,force:true});
  if(process.env.GOAL_CONTINUATION_METRICS)await writeFile(process.env.GOAL_CONTINUATION_METRICS,JSON.stringify(measurements,null,2)+'\n');
});
const schema={type:'function',function:{name:'read_file',description:'read fixture',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}}};
const call=(name,args={},id=name)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
const json=(message,finish_reason='stop')=>new Response(JSON.stringify({choices:[{message,finish_reason}],usage:{prompt_tokens:3,completion_tokens:2,total_tokens:5}}),{headers:{'content-type':'application/json'}});
async function run(t,responses,options={}){
  const requests=[],tools=[],notifications=[],opportunityAtRequest=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    requests.push(JSON.parse(init.body));assert.ok(responses.length,'unexpected extra request');
    const next=responses.shift();return typeof next==='function'?next(init):next;
  });
  const result=await startDeepSeekTurn({cwd:root,prompt:'最新要求：验证同步入口能产生真实任务；历史积压不自动扩大本次范围',
    waitForCompletion:true,historyPolicy:'full',
    environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model'},
    agentCapacityOptions:{socketPath:path.join(root,'cap.sock')},
    providerCircuitOptions:{directory:path.join(root,`circuit-${Math.random()}`),rateLimitWindowMs:1,rateLimitSpacingMs:1},
    runtimeFactory:async()=>({systemPrompt:'fixture',skillCount:0,hookSources:[],tools:[],hooks:async()=>({blocked:false}),call:async()=>assert.fail('unexpected runtime call')}),
    onNotification:event=>{notifications.push(event);if(event.method==='execution/opportunity')opportunityAtRequest.push(requests.length+1);},
    tools:[schema],toolHandler:async(name,args)=>{tools.push(args.path);return {ok:true,content:await readFile(path.join(root,args.path),'utf8')};},...options});
  return {result,requests,tools,notifications,opportunityAtRequest};
}
const notices=request=>request.messages.filter(m=>m.role==='system'&&/【目标续进核对】/.test(m.content||''));

for(const kind of ['core-unfinished','external','out-of-scope','achieved'])test(`bounded real loop: ${kind}`,async t=>{
  const evidence={kind,verified:kind==='achieved'||kind==='out-of-scope',remaining:kind==='core-unfinished'?'sync verification':kind==='external'?'authorized real input':kind==='out-of-scope'?'old 14 sessions':null};
  const file=`${kind}.json`;await writeFile(path.join(root,file),JSON.stringify(evidence));
  const text={
    'core-unfinished':'同步核心验证尚未完成，继续对照实际证据；不能声明目标达到。',
    external:'必要真人输入确实无法取得，保留成果并说明授权恢复条件。',
    'out-of-scope':'本轮同步入口已验证；历史14项在本次范围外。',achieved:'最新目标已实际验证完成。'
  }[kind];
  const state=await run(t,[...Array.from({length:6},(_,i)=>json({tool_calls:[call('read_file',{path:file},`read-${i}`)]},'tool_calls')),json({content:text})]);
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,7);assert.equal(state.tools.length,6);
  const control=!!process.env.GOAL_CONTINUATION_RUNTIME;
  assert.equal(state.notifications.filter(n=>n.method==='execution/opportunity').length,control?0:3,'initial, after third and after sixth normal response');
  assert.deepEqual(state.opportunityAtRequest,control?[]:[1,4,7]);
  for(const [i,request] of state.requests.entries()){
    const blocks=notices(request);assert.equal(blocks.length,control?0:1,`request ${i+1} has one current block`);
    for(const message of request.messages.filter(m=>m.role!=='system'))assert.ok(!String(message.content).includes('【目标续进核对】'));
  }
  measurements.push({kind,requests:state.requests.length,toolCalls:state.tools.length,noticesRefreshed:state.notifications.filter(n=>n.method==='execution/opportunity').length,goalNoticeBytes:state.requests.map(r=>notices(r).reduce((n,m)=>n+Buffer.byteLength(m.content),0)),finalStatus:state.result.status,semanticProgressClaim:false});
});

test('review accepts the original evidence contract without a goal-field correction round',async t=>{
  const verdict={verdict:'pass',reason:'同步入口已实际验证',evidence:['用户入口新增真实任务']};
  const state=await run(t,[json({tool_calls:[call('completion_review_submit',verdict)]},'tool_calls')],{completionReview:true});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(JSON.parse(state.result.structuredOutput).verdict,'pass');
  assert.equal(state.requests.length,1);assert.deepEqual(state.tools,[]);
  assert.ok(state.requests.every(r=>notices(r).length===0),'review has no execution reminder');
});

test('cancelled execution does not buy a reminder request',async t=>{
  const controller=new AbortController();
  const state=await run(t,[()=>{controller.abort();return json({content:'interrupted'});}],{signal:controller.signal});
  assert.equal(state.result.status,'stopped');assert.equal(state.requests.length,1);
});

test('output-length continuation does not count as a normal response',async t=>{
  if(process.env.GOAL_CONTINUATION_RUNTIME)return t.skip('new cadence boundary');
  await writeFile(path.join(root,'length.json'),'actual receipt');
  const state=await run(t,[json({content:'partial'},'length'),...Array.from({length:3},(_,i)=>json({tool_calls:[call('read_file',{path:'length.json'},`length-${i}`)]},'tool_calls')),json({content:'已完成实际验证'})]);
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,5);
  assert.equal(state.notifications.filter(n=>n.method==='execution/opportunity').length,2,'initial and after third normal tool response, excluding length');
  assert.deepEqual(state.opportunityAtRequest,[1,5]);
});

test('HTTP retry resends the same request and does not advance cadence or replay tools',async t=>{
  if(process.env.GOAL_CONTINUATION_RUNTIME)return t.skip('new cadence boundary');
  await writeFile(path.join(root,'retry.json'),'actual receipt');
  const next=n=>json({tool_calls:[call('read_file',{path:'retry.json'},`retry-${n}`)]},'tool_calls');
  const state=await run(t,[next(1),new Response('Bad gateway',{status:502}),next(2),next(3),json({content:'实际验证已完成'})]);
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,5);assert.equal(state.tools.length,3);
  assert.deepEqual(state.requests[1],state.requests[2]);assert.deepEqual(state.opportunityAtRequest,[1,5]);
});
