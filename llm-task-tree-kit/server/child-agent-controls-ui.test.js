import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

async function fixture({summary='已保留不同来源，重试同一消息不会重复写入。旧丢失的来源仍需补充。'}={}) {
  class Element {
    constructor(){this.dataset={};this.listeners={};this.children=[];this.value='';this.open=false;this.files=[];}
    addEventListener(name,fn){this.listeners[name]=fn;}
    get textContent(){return (this.ownText||'')+this.children.map(c=>c.textContent||'').join('');}
    set textContent(value){this.ownText=value;this.children=[];}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.ownText='';this.children=children;}
    setAttribute(){} showModal(){this.open=true;} click(){this.clicked=true;}
  }
  const elements=new Map(),listeners={},posts=[];
  const get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  const scope={treeId:'method',nodeId:'ROOT'};
  const job={taskId:'a',status:'completed',title:'已交付分支',uiSummary:summary,controls:{canMessage:true,canPause:false,canResume:false,messageMode:'continue',attachmentScope:scope}};
  let run={id:'r',status:'applying',jobs:[job]},fail=false;
  const fetch=async(url,options)=>{
    if(options?.method==='POST'){
      const body=typeof options.body==='string'?JSON.parse(options.body):options.body;posts.push({url,body});
      if(fail){fail=false;throw Error('network lost');}
      if(url.includes('/attachments?'))return {ok:true,json:async()=>({attachment:{id:'att',name:'资料.md',kind:'document'}})};
      if(url.endsWith('/control')){
        Object.assign(job.controls,body.action==='pause'?{canPause:false,canResume:true}:{canPause:true,canResume:false});
        job.status=body.action==='pause'?'paused':'running';
        return {ok:true,json:async()=>({run})};
      }
      if(body.mode==='followup')return {ok:true,json:async()=>({run,followupRunId:'next',followupTaskId:'a'})};
      return {ok:true,json:async()=>({run})};
    }
    if(url.includes('/summary'))return {ok:true,json:async()=>({status:'ready',summary:job.uiSummary})};
    if(url.endsWith('?view=progress'))return {ok:true,json:async()=>({run:url.includes('/next?')?{...run,id:'next',status:'running',jobs:[{...job,status:'running',controls:{...job.controls,messageMode:'guidance',canPause:true}}]}:run})};
    return {ok:true,json:async()=>({job,userMessages:[],peerMessages:[]})};
  };
  let id=0;
  const context=vm.createContext({window:{chatQueue:{setTarget(){},async enqueue(target,body){const response=await fetch('/api/chat/queue',{method:'POST',body:JSON.stringify({...body,target})});return (await response.json()).queue;}}},document:{getElementById:get,createElement:()=>new Element(),addEventListener:(name,fn)=>{listeners[name]=fn;}},fetch,URLSearchParams,AbortSignal,Date,crypto:{randomUUID:()=>`req-${++id}`},setTimeout:()=>1,clearTimeout(){}});
  const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const brief=app.slice(app.indexOf('function directRunBrief('),app.indexOf('function directRunAcceptanceHtml('));
  vm.runInContext(brief,context);
  vm.runInContext(await readFile(new URL('../public/parallel-agents.js',import.meta.url),'utf8'),context);
  const settle=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
  listeners.click({target:{closest:()=>({dataset:{agentRun:'r',agentTask:'a'}})}});await settle();
  return {get,posts,job,run,listeners,settle,setFail:()=>{fail=true;}};
}

test('finished branch guidance uses explicit continuation and retains failed drafts/idempotency',async()=>{
  const f=await fixture(),input=f.get('parallelAgentInput');
  assert.equal(input.disabled,false,'completed branch with safe followup capability accepts a new request');
  assert.equal(f.get('parallelAgentSend').textContent,'续接');
  input.value='只做最新要求';input.listeners.input();f.setFail();
  await f.get('parallelAgentForm').listeners.submit({preventDefault(){}});await f.settle();
  assert.equal(input.value,'只做最新要求');
  f.job.controls.messageMode='guidance';
  await f.get('parallelAgentForm').listeners.submit({preventDefault(){}});await f.settle();
  assert.equal(f.posts[0].body.mode,undefined,'dispatch mode belongs to the server at execution time');
  assert.equal(f.posts[0].body.clientMessageId,f.posts[1].body.clientMessageId);
  assert.match(f.get('parallelAgentNotice').textContent,/已提交后台/);
});

test('a queue receipt for recovery in the same execution refreshes a formerly terminal child',async()=>{
 const f=await fixture();f.run.status='failed';f.job.status='failed';f.job.liveOutput='恢复后已执行新消息';
 f.listeners['chat-queue-run']({detail:{target:{kind:'agent',runId:'r',taskId:'a'},runId:'r',taskId:'a',messageId:'recovered'}});
 await f.settle();assert.match(f.get('parallelAgentOutput').textContent||'',/恢复后已执行新消息/);
});

test('read-only consultation is explicit in the child composer and remains distinct from execution on retry',async()=>{
 const f=await fixture(),input=f.get('parallelAgentInput'),intent=f.get('parallelAgentIntent');
 intent.value='consult';intent.listeners.change();
 input.value='只看四图，直接回答';input.listeners.input();f.setFail();
 await f.get('parallelAgentForm').listeners.submit({preventDefault(){}});await f.settle();
 await f.get('parallelAgentForm').listeners.submit({preventDefault(){}});await f.settle();
 assert.equal(f.posts[0].body.intent,'consult');assert.equal(f.posts[0].body.clientMessageId,f.posts[1].body.clientMessageId);
 assert.match(f.get('parallelAgentNotice').textContent,/已提交后台/);
});

test('selected branch pause/resume and scoped attachments are delivered, not just visually enabled',async()=>{
  const f=await fixture();
  Object.assign(f.job.controls,{canPause:true,messageMode:'guidance'});
  f.get('parallelAgentInput').listeners.input();
  await f.get('parallelAgentPause').listeners.click();await f.settle();
  assert.equal(f.posts[0].url,'/api/codex/parallel/r/jobs/a/control');
  assert.equal(f.posts[0].body.action,'pause');
  await f.get('parallelAgentPause').listeners.click();await f.settle();
  assert.equal(f.posts[1].body.action,'resume');
  f.get('parallelAgentFileInput').files=[{name:'资料.md',size:12}];
  await f.get('parallelAgentFileInput').listeners.change();await f.settle();
  assert.match(f.posts[2].url,/attachments\?treeId=method&nodeId=ROOT&name=/);
  f.get('parallelAgentInput').value='参考附件';f.get('parallelAgentInput').listeners.input();
  await f.get('parallelAgentForm').listeners.submit({preventDefault(){}});await f.settle();
  assert.deepEqual(f.posts[3].body.attachments,['att']);
  assert.equal(f.posts[3].body.target.taskId,'a');
});

test('failed child offers original recovery for both message and control instead of an unrelated followup',async()=>{
  const f=await fixture(),input=f.get('parallelAgentInput');
  Object.assign(f.job,{status:'failed',controls:{...f.job.controls,canResume:true,messageMode:'recover'}});
  input.value='复用产物继续整合';input.listeners.input();
  assert.equal(f.get('parallelAgentSend').textContent,'补充并继续');
  assert.equal(f.get('parallelAgentPause').textContent,'重试');
  await f.get('parallelAgentForm').listeners.submit({preventDefault(){}});await f.settle();
  assert.equal(f.posts[0].body.target.taskId,'a');assert.equal(f.posts[0].body.mode,undefined);assert.equal(f.posts[0].url,'/api/chat/queue');
  assert.match(f.get('parallelAgentNotice').textContent,/已提交后台/);
  assert.doesNotMatch(f.get('parallelAgentNotice').textContent,/原任务继续|已恢复/);
});

test('old backend without child capabilities explains the upgrade boundary instead of silent disabled controls',async()=>{
  const f=await fixture();delete f.job.controls;
  f.get('parallelAgentInput').listeners.input();
  assert.match(f.get('parallelAgentHint').textContent,/后台.*版本|后台.*升级/);
});

test('finished and failed children never present an old integration activity as current',async()=>{
  const f=await fixture();f.job.activity={label:'正在整合分支成果'};
  f.get('parallelAgentInput').listeners.input();
  assert.doesNotMatch(f.get('parallelAgentActivity').textContent,/正在整合分支成果/);
});

test('graphical live state distinguishes integration, blocked and delivered without treating narration as proof',async()=>{
  const f=await fixture();
  Object.assign(f.job,{status:'running',workerCompleted:true,integrationPhase:{name:'merging',label:'处理两个文件的合并'},liveOutput:'声称完成并不等于合入'});
  f.get('parallelAgentInput').listeners.input();
  assert.equal(f.get('parallelAgentNowTitle').textContent,'整合检查中');
  assert.equal(f.get('parallelAgentOverview').dataset.state,'integrating');
  assert.equal(f.get('parallelAgentBrief').textContent,f.job.uiSummary);
  f.job.status='failed';f.job.error='真实合并冲突';f.get('parallelAgentInput').listeners.input();
  assert.equal(f.get('parallelAgentOverview').dataset.state,'failed');
  assert.equal(f.get('parallelAgentBrief').textContent,f.job.uiSummary);

  f.job.status='completed';f.job.appliedFiles=['app.js'];delete f.job.error;f.get('parallelAgentInput').listeners.input();
  assert.equal(f.get('parallelAgentOverview').dataset.state,'completed');
  assert.equal(f.get('parallelAgentBrief').textContent,f.job.uiSummary);
  assert.equal(f.get('parallelAgentPause').hidden,true);
});

test('default summary is semantic model content rather than a clipped source, with the whole record preserved',async()=>{
  const summary='原来同一句话再次出现时，新出处会被误当重复而丢掉。现在分别保留不同出处，重试同一条消息也不会重复保存。旧丢失的出处仍不能自动补回。';
  const f=await fixture({summary});
  const original='旧发言'.repeat(300)+'刚刚发现测试失败，需要修正读取行为。';
  Object.assign(f.job,{status:'running',liveOutput:original,activeTools:{x:'read_file'}});
  f.get('parallelAgentInput').listeners.input();
  assert.equal(f.get('parallelAgentNowTitle').textContent,'查看资料与代码');
  assert.equal(f.get('parallelAgentBrief').textContent,summary);
  const output=f.get('parallelAgentOutput');
  assert.ok([...output.children[0].textContent].length<=150);
  assert.equal(output.children[1].children[1].textContent,original);
  assert.ok(!original.includes(summary),'a paraphrase is not a raw excerpt');
});

test('a complete generated summary is never clipped to satisfy a character counter',async()=>{
  const summary='做法与结果，'.repeat(35)+'真实环境仍未验证，不能认定整个项目完成。';
  const f=await fixture({summary});
  assert.equal(f.get('parallelAgentBrief').textContent,summary);
  assert.doesNotMatch(f.get('parallelAgentBrief').textContent,/…/);
});
