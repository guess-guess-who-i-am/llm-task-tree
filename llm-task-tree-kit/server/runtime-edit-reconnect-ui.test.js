import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const submit=app.slice(app.indexOf('async function runCodex('),app.indexOf('\nfunction directRunStatusLabel('));
const response=(status,payload)=>({status,ok:status<400,json:async()=>payload});
function client(fetch){
  let clock=0;const notices=new Map(),states=[];
  const context=vm.createContext({fetch,AbortSignal,Date:{now:()=>clock},
    setTimeout:(fn,ms)=>{clock+=ms;queueMicrotask(fn);},
    closeCodexThreadMenu(){},els:{},setSaveState:value=>states.push(value),viewTreeId:'hospital-ctms',
    directRunActionNotices:notices,directRunNodeKey:r=>r.treeId+':'+r.nodeId,
    pollDirectRun:async()=>{},renderDirectRunDialog(){}});
  vm.runInContext(submit,context);
  return {send:body=>context.runCodex(body),context,notices,states};
}
const edit={progress:true,treeId:'hospital-ctms',nodeId:'ROOT',prompt:'修改后的完整目标',sourceRunId:'old-run',editMessageIndex:2,attachments:['original-image']};

test('editing waits across the restart gap and sends the unchanged edit once to the writable service',async()=>{
  const sent=[];let probes=0,applied=0;
  const c=client(async(url,options)=>{
    if(url==='/api/project'){
      probes++;
      if(probes===1)throw new TypeError('connection refused during restart');
      return response(200,{runtimeState:probes===2?'stopping':'ready'});
    }
    sent.push(options.body);
    if(sent.length===1)return response(503,{error:'PROJECT_SHUTTING_DOWN'});
    applied++;return response(202,{id:'edited-run',status:'starting'});
  });
  assert.equal((await c.send(edit)).id,'edited-run');
  assert.equal(probes,3);assert.equal(applied,1);
  assert.deepEqual(sent,[JSON.stringify(edit),JSON.stringify(edit)]);
  assert.equal(c.notices.size,0);
});

test('a refused reload can reopen admission in the same instance',async()=>{
  let posts=0;
  const c=client(async url=>url==='/api/project'?response(200,{runtimeState:'ready'}):
    ++posts===1?response(503,{error:'RUNTIME_RELOADING'}):response(202,{id:'same-instance'}));
  assert.equal((await c.send(edit)).id,'same-instance');assert.equal(posts,2);
});

test('unknown network failures, including after reconnect, never replay a possibly accepted edit',async()=>{
  for(const rejectedFirst of [false,true]){
    let posts=0;
    const c=client(async url=>{
      if(url==='/api/project')return response(200,{runtimeState:'ready'});
      if(++posts===1&&rejectedFirst)return response(503,{error:'PROJECT_SHUTTING_DOWN'});
      throw new TypeError('Failed to fetch');
    });
    assert.equal(await c.send(edit),false);assert.equal(posts,rejectedFirst?2:1);
    assert.match(c.notices.get('hospital-ctms:ROOT'),/输入和附件已保留/);
  }
});

test('ordinary 503s are not restart acknowledgements and are not replayed',async()=>{
  let calls=0;
  const c=client(async()=>{calls++;return response(503,{error:'provider unavailable'});});
  assert.equal(await c.send(edit),false);assert.equal(calls,1);
});

test('an unavailable replacement ends only the send attempt with a readable message and preserves the edit',async()=>{
  let posts=0;
  const before=JSON.stringify(edit);
  const c=client(async url=>{
    if(url==='/api/project')return response(200,{runtimeState:'stopping'});
    posts++;return response(503,{error:'PROJECT_SHUTTING_DOWN'});
  });
  assert.equal(await c.send(edit),false);assert.equal(posts,1);
  const notice=c.notices.get('hospital-ctms:ROOT');
  assert.match(notice,/服务.*恢复/);assert.match(notice,/输入和附件已保留/);
  assert.doesNotMatch(notice,/PROJECT_SHUTTING_DOWN/);
  assert.equal(JSON.stringify(edit),before);
});

test('project readiness reflects admission rather than merely a reachable GET endpoint',async()=>{
  const server=await readFile(new URL('../server.js',import.meta.url),'utf8');
  const route=server.slice(server.indexOf('    if (reqPath === "/api/project"'),server.indexOf('    if (reqPath === "/api/projects"'));
  for(const [shutdown,reloading,expected] of [[false,false,'ready'],[false,true,'reloading'],[true,false,'stopping']]){
    let result;
    const handler=vm.runInNewContext(`(function(){const reqPath='/api/project',req={method:'GET'},res={};${route}})`,{
      projectRoot:'/ctms',kitDir:'/kit',process:{pid:12},serverInstanceId:'instance',serverStartedAt:'now',serverRuntimeRevision:'revision',
      projectShutdownPromise:shutdown,runtimeReload:{active:reloading},path:{basename:()=> 'ctms',relative:()=> 'task-tree.md'},
      executionHost:{mode:'ssh'},treeFile:'/ctms/task-tree.md',tlsListener:null,
      send:(res,status,text)=>{assert.equal(status,200);result=JSON.parse(text);}
    });
    handler();assert.equal(result.runtimeState,expected);
  }
});

test('the real edit composer clears only after acceptance and retains edit position on reconnect failure',async()=>{
  for(const ready of [false,true]){
    let posts=0,accepted;
    const c=client(async(url,options)=>{
      if(url==='/api/project')return response(200,{runtimeState:ready?'ready':'stopping'});
      posts++;
      if(posts===1)return response(503,{error:'PROJECT_SHUTTING_DOWN'});
      accepted=JSON.parse(options.body);return response(202,{id:'new-run'});
    });
    const run={id:'old-run',treeId:'hospital-ctms',nodeId:'ROOT',status:'stopped'};
    const editing={messageIndex:2,runId:run.id,previousDraft:'原草稿'};
    const input={value:'修改后的完整目标'};
    const attachments=[{status:'ready',attachment:{id:'original-image'}}];
    const ctx=c.context;
    Object.assign(ctx,{activeDirectRunId:run.id,directRunStates:new Map([[run.id,run]]),
      els:{directRunMessageInput:input},attachmentDrafts:()=>attachments,directRunEditing:editing,
      directRunSubmittingNodes:new Set(),directRunDeletingNodes:new Set(),renderDirectRunDialog(){},
      waitForNodeMaterialSave:async()=>{},nodes:[],directRunMaterialSelection:new Map(),
      directRunComposerNodeKey:'hospital-ctms:ROOT',beginDirectRunProgress(){}});
    vm.runInContext(app.slice(app.indexOf('async function continueDirectRun('),app.indexOf('\nasync function stopDirectRun(')),ctx);
    await ctx.continueDirectRun();
    assert.equal(ctx.directRunSubmittingNodes.size,0);
    if(ready){
      assert.equal(ctx.directRunEditing,null);assert.equal(input.value,'原草稿');assert.equal(attachments.length,0);
      assert.equal(accepted.editMessageIndex,2);assert.equal(accepted.sourceRunId,run.id);
      assert.deepEqual(accepted.attachments,['original-image']);assert.equal(accepted.prompt,'修改后的完整目标');
    }else{
      assert.equal(ctx.directRunEditing,editing);assert.equal(input.value,'修改后的完整目标');assert.equal(attachments.length,1);
    }
  }
});
