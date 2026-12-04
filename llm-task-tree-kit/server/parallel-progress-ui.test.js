import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('main panel polls through final checking and preserves cleanup polling',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const context=vm.createContext({});
  vm.runInContext(source.slice(source.indexOf('function parallelRunTerminal('),source.indexOf('function parallelPollDelay(')),context);
  for(const status of ['planning','queued','preparing','running','paused','applying','checking'])assert.equal(context.parallelRunNeedsPolling({status}),true,status);
  assert.equal(context.parallelRunNeedsPolling({status:'accepted',result:{cleanup:{status:'running'}}}),true);
  for(const status of ['failed','stopped','accepted'])assert.equal(context.parallelRunNeedsPolling({status}),false);
});

test('agent panel requests progress plus only selected full detail, switches terminal branches, and retains guidance output',async()=>{
  class Element {
    constructor(){this.dataset={};this.listeners={};this.children=[];this.value='';this.open=false;}
    addEventListener(name,fn){this.listeners[name]=fn;}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=children;}
    set textContent(value){this.ownText=String(value);this.children=[];}
    get textContent(){return (this.ownText||'')+this.children.map(child=>child.textContent||'').join('');}
    setAttribute(){}
    showModal(){this.open=true;}
  }
  const elements=new Map(),listeners={},requests=[],timers=new Map();let nextTimer=1;
  const get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  const full='完整正文😀'.repeat(6000);
  let status='running';
  const jobs=[{taskId:'a',status:'running',title:'甲',startedAt:'2026-11-19T13:00:00Z',attemptStartedAt:'2026-11-20T01:05:00Z',modelUsage:{requests:3,reportedRequests:2,inputTokens:220,outputTokens:20},deliveryActivity:{status:'waiting',message:'交付暂停模型请求：test.js缺少测试'}},{taskId:'b',status:'completed',title:'乙'},
    {taskId:'parent',status:'delegated',splitChildren:['a','b'],deliveryStatus:'waiting',title:'父协调者'}];
  const fetch=async(url,options)=>{
    requests.push(url);
    if(options?.method==='POST')return {ok:true,json:async()=>({run:{id:'run',status,jobs:jobs.map(job=>({...job,output:full}))}})};
    if(url.includes('/summary'))return {ok:true,json:async()=>({status:'ready',summary:'已修复读取方式，正在核对真实结果。'})};
    if(url.endsWith('?view=progress'))return {ok:true,json:async()=>({run:{id:'run',status,jobs,branchActivity:{requests:2,waitingForUpstream:3}}})};
    const taskId=url.split('/').at(-1);
    assert.ok(['a','b'].includes(taskId),`unexpected full run fetch ${url}`);
    return {ok:true,json:async()=>({job:{...jobs.find(job=>job.taskId===taskId),output:full+taskId,instruction:'完整说明'},userMessages:[],peerMessages:[]})};
  };
  const context=vm.createContext({window:{},document:{getElementById:get,createElement:()=>new Element(),addEventListener:(name,fn)=>{listeners[name]=fn;}},
    fetch,AbortSignal,Date:class extends Date{static now(){return Date.parse('2026-11-20T01:07:12Z');}},crypto:{randomUUID:()=> 'message'},setTimeout:(f,ms)=>{const id=nextTimer++;timers.set(id,{f,ms});return id;},clearTimeout:id=>timers.delete(id)});
  const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  vm.runInContext(app.slice(app.indexOf('function directRunBrief('),app.indexOf('function directRunAcceptanceHtml(')),context);
  vm.runInContext(await readFile(new URL('../public/parallel-agents.js',import.meta.url),'utf8'),context);
  const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
  listeners.click({target:{closest:()=>({dataset:{agentRun:'run',agentTask:'a'}})}});
  await settle();
  assert.equal(get('parallelAgentNotice').textContent,'');
  assert.equal(get('parallelAgentOutput').children[1].children[1].textContent,full+'a');
  assert.ok([...get('parallelAgentOutput').children[0].textContent].length<=150);
  assert.equal(get('parallelAgentTask').textContent,'完整说明');
  assert.match(get('parallelAgentSummary').textContent,/1 完成/);
  assert.match(get('parallelAgentSummary').textContent,/分支模型请求 2 在途 · 等上游 3/);
  assert.match(get('parallelAgentActivity').textContent,/累计模型请求 3.*输入 220 \/ 输出 20.*非账单/);
  assert.match(get('parallelAgentActivity').textContent,/本次已用 2 分 12 秒/);
  assert.match(get('parallelAgentError').textContent,/test.js缺少测试/);
  assert.equal(get('parallelAgentError').hidden,false);
  assert.match(get('parallelAgentHint').textContent,/暂停无进展.*指导/);
  delete jobs[0].deliveryActivity;
  jobs[0].failure={code:'ECONNRESET',message:'此前模型连接重置'};
  jobs[0].error='';
  jobs[0].requestActivity={status:'waiting'};
  listeners.click({target:{closest:()=>({dataset:{agentRun:'run',agentTask:'a'}})}});
  await settle();
  assert.equal(get('parallelAgentError').textContent,'');
  assert.equal(get('parallelAgentError').hidden,true);
  for(const [activity,title] of [
    [{capacityActivity:{status:'waiting'}},'等待 Agent 执行额度'],
    [{capacityActivity:{status:'acquired'},hookActivity:{status:'running'}},'准备规则与技能'],
    [{hookActivity:{status:'completed'},requestActivity:{status:'generating'},streamActivity:{toolArgumentChars:32}},'正在生成工具参数'],
    [{hookActivity:{status:'completed'},requestActivity:{status:'streaming'},contextActivity:{status:'retrying'}},'正在重试整理上下文'],
    [{requestActivity:{status:'generating'},contextActivity:{status:'completed'}},'正在生成工具参数']
  ]){
    Object.assign(jobs[0],activity);
    listeners.click({target:{closest:()=>({dataset:{agentRun:'run',agentTask:'a'}})}});
    await settle();
    assert.equal(get('parallelAgentNowTitle').textContent,title);
  }
  get('parallelAgentInput').value='指导';
  get('parallelAgentInput').listeners.input();
  await get('parallelAgentForm').listeners.submit({preventDefault(){}});
  await settle();
  assert.equal(get('parallelAgentOutput').children[1].children[1].textContent,full+'a');
  jobs[0].status='failed';
  listeners.click({target:{closest:()=>({dataset:{agentRun:'run',agentTask:'a'}})}});
  await settle();
  assert.equal(get('parallelAgentError').textContent,'此前模型连接重置');
  status='accepted';
  get('parallelAgentList').listeners.click({target:{closest:()=>({dataset:{agentSelect:'b'}})}});
  await settle();
  assert.equal(get('parallelAgentOutput').children[1].children[1].textContent,full+'b');
  assert.ok(requests.includes('/api/codex/parallel/run/jobs/a'));
  assert.ok(requests.includes('/api/codex/parallel/run/jobs/b'));
  assert.ok(requests.filter(url=>url.endsWith('/jobs/b')).length===1);
  const observation=[...timers.values()].find(t=>t.ms===5000);
  assert.ok(observation,'a visible finished snapshot still needs slow reconciliation');
  status='running';jobs[1].status='running';observation.f();await settle();
  assert.match(get('parallelAgentActivity').textContent,/执行中/);
  assert.ok([...timers.values()].some(t=>t.ms===1200),'resumed job restores active updates');

});
