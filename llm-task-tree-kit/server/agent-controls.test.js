import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import vm from 'node:vm';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {saveAttachment} from './chat-attachments.js';
import {syncParallelRecoveryOwner} from './parallel-recovery-owner.js';
import {refreshAgentActivity} from './agent-turn-activity.js';
import {startDeepSeekTurn} from './deepseek-run.js';
import {parseTreeNodeFields} from './tree-quality.js';
import {readRequestText} from './test-request-body.js';
const exec=promisify(execFile);
async function fixture(t,startTurn) {
  const root=await mkdtemp(path.join(os.tmpdir(),'agent-controls-'));
  const tempRoot=await mkdtemp(path.join(os.tmpdir(),'agent-controls-workspaces-'));
  t.after(async()=>{await rm(tempRoot,{recursive:true,force:true});await rm(root,{recursive:true,force:true});});
  for(const args of [['init'],['config','user.name','Test'],['config','user.email','test@example.invalid']])await exec('git',args,{cwd:root});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 控制\n- Problem: 控制分支\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await exec('git',['add','.'],{cwd:root});await exec('git',['commit','-m','fixture'],{cwd:root});
  const options={projectRoot:root,workspace:createGitWorkspaceManager({projectRoot:root,tempRoot}),startTurn,reviewTurn:null};
  return {root,options,coordinator:createParallelCodexCoordinator(options)};
}
const job=taskId=>({taskId,nodeId:'ROOT',instruction:`创建${taskId}.txt`,writeSet:[`${taskId}.txt`],dependsOn:[]});
const until=async predicate=>{for(let i=0;i<200;i++){const value=await predicate();if(value)return value;await new Promise(r=>setTimeout(r,10));}throw new Error('condition timed out');};

async function assertAttachmentText(messages,expected){
 const refs=messages.flatMap(message=>[...String(message.content).matchAll(/完整文字：(.+?)（\d+ 字节）/g)].map(match=>match[1]));
 assert.ok(refs.length,'attachment directory must expose an accessible full source');
 const sources=await Promise.all(refs.map(file=>readFile(file,'utf8')));
 assert.match(sources.join('\n'),expected);
}

test('stopping a finished parent cancels its active followup without touching an unrelated run',async t=>{
 const entered=Promise.withResolvers();let calls=0,childSignal;
 const f=await fixture(t,async options=>{
  if(++calls===1){await writeFile(path.join(options.cwd,'a.txt'),'original');return {status:'completed',output:'original',threadId:'saved'};}
  childSignal=options.signal;entered.resolve();
  await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
  return {status:'stopped',output:'retained child'};
 });
 t.after(()=>f.coordinator.stopActive());
 const parent=await f.coordinator.start([job('a')],{treeId:'method',nodeId:'ROOT'});
 await f.coordinator.wait(parent.id);await f.coordinator.drain();
 const follow=await f.coordinator.sendAgentMessage(parent.id,{taskId:'a',content:'继续修改',clientMessageId:'child-stop',mode:'followup'});
 await entered.promise;
 const unrelated={...JSON.parse(await readFile(path.join(f.root,'.task-tree-runs',parent.id+'.json'))),id:'c501c200-1111-4111-8111-111111111111',status:'planned',jobs:[]};
 await writeFile(path.join(f.root,'.task-tree-runs',unrelated.id+'.json'),JSON.stringify(unrelated));
 await f.coordinator.stop(parent.id);
 assert.equal(childSignal.aborted,true,'Stop must reach the derived run, even when the original delivery is already accepted');
 assert.equal((await f.coordinator.wait(follow.followupRunId)).status,'stopped');
 assert.equal((await f.coordinator.get(parent.id)).status,'accepted','frozen delivery is retained');
 assert.equal((await f.coordinator.get(unrelated.id)).status,'planned','unrelated history is not stopped');
 const parentFile=path.join(f.root,'.task-tree-runs',parent.id+'.json');
 const saved=JSON.parse(await readFile(parentFile));
 const failed={...unrelated,id:'c501c200-2222-4222-8222-222222222222',status:'failed',error:'original failure',parentExecution:{runId:parent.id}};
 await writeFile(path.join(f.root,'.task-tree-runs',failed.id+'.json'),JSON.stringify(failed));
 saved.followups.push({runId:failed.id});await writeFile(parentFile,JSON.stringify(saved));
 const restored=createParallelCodexCoordinator(f.options);await restored.stop(parent.id);
 assert.equal((await restored.get(failed.id)).status,'failed','already finalized descendant failure remains diagnostic history');
});

test('consulting a completed agent uses one read-only turn without tree delivery, merge or another reviewer',async t=>{
 let calls=0,reviewCalls=0;
 const f=await fixture(t,async options=>{
  calls++;
  if(calls===1){await writeFile(path.join(options.cwd,'a.txt'),'original delivery');return {status:'completed',threadId:'deepseek-original',output:'原成果完成'};}
  assert.equal(options.executionMode,'consultation');
  assert.ok(options.runtimeToolNames.includes('view_image'));
  assert.ok(!options.runtimeToolNames.includes('exec_command'));
  assert.ok(!options.tools.some(t=>/write|coordinate|split|message/.test(t.function.name)));
  assert.equal(options.completionGuard,undefined);
  return {status:'completed',threadId:'deepseek-consultation',output:'四张图已查看，返回具体观察。'};
 });
 const first=await f.coordinator.start([job('a')],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
 await f.coordinator.wait(first.id);await f.coordinator.drain();
 const file=path.join(f.root,'.task-tree-runs',first.id+'.json');
 const original=JSON.parse(await readFile(file,'utf8'));
 Object.assign(original,{ensureSourceTreeDelivery:true,deliveryTarget:{nodeId:'ROOT',treeId:'method',path:'task-tree.md'}});
 await writeFile(file,JSON.stringify(original));
 const treeBefore=await readFile(path.join(f.root,'task-tree.md'),'utf8');
 const coordinator=createParallelCodexCoordinator({...f.options,reviewTurn:async()=>{reviewCalls++;throw Error('consultation must not launch a reviewer');}});
 const body={taskId:'a',content:'只读核对四图，不修改文件或树，返回观察',clientMessageId:'consult-four',mode:'followup',intent:'consult'};
 const sent=await coordinator.sendAgentMessage(first.id,body);
 const done=await coordinator.wait(sent.followupRunId);await coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(calls,2);assert.equal(reviewCalls,0);
 assert.equal(done.jobs.length,1);assert.equal(done.review,null);
 assert.deepEqual(done.jobs[0].changedFiles,[]);assert.deepEqual(done.result.appliedFiles,[]);
 assert.equal(await readFile(path.join(f.root,'task-tree.md'),'utf8'),treeBefore);
 assert.equal((await coordinator.sendAgentMessage(first.id,body)).followupRunId,sent.followupRunId);
 await assert.rejects(coordinator.sendAgentMessage(first.id,{...body,intent:'execute'}),{code:'MESSAGE_ID_CONFLICT'});
});

test('consultation pause aborts the actual request and can resume without replaying a completed sibling',async t=>{
 let calls=0,requestSignal;const entered=Promise.withResolvers();
 const f=await fixture(t,async options=>{
  calls++;
  if(calls===1){await writeFile(path.join(options.cwd,'a.txt'),'original');return {status:'completed',threadId:'saved-thread',output:'original'};}
  if(calls===2){requestSignal=options.signal;entered.resolve();
   await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
   return {status:'stopped',output:'保留的咨询中间结果'};
  }
  return {status:'completed',output:'恢复后的咨询结论'};
 });
 t.after(()=>f.coordinator.stopActive());
 const first=await f.coordinator.start([job('a')],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});
 await f.coordinator.wait(first.id);await f.coordinator.drain();
 const sent=await f.coordinator.sendAgentMessage(first.id,{taskId:'a',content:'只读搜索比较',clientMessageId:'pause-consult',mode:'followup',intent:'consult'});
 await entered.promise;
 const current=await f.coordinator.get(sent.followupRunId),taskId=current.jobs[0].taskId;
 await f.coordinator.controlAgent(current.id,taskId,{action:'pause',clientRequestId:'pause-consult-request'});
 assert.equal(requestSignal.aborted,true,'pause must cancel the consultation request, not only change its label');
 const paused=await f.coordinator.wait(current.id);await f.coordinator.drain();
 assert.equal(paused.status,'paused');assert.equal(paused.jobs[0].status,'paused');
 assert.equal((await f.coordinator.get(first.id)).status,'accepted');
 await f.coordinator.controlAgent(current.id,taskId,{action:'resume',clientRequestId:'resume-consult-request'});
 const done=await f.coordinator.wait(current.id);await f.coordinator.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(calls,3);
 assert.equal(done.result.summary,'恢复后的咨询结论');
});

test('consultation crosses HTTP model transport with global hooks, scoped attachment access and no delivery loop',{timeout:15000},async t=>{
 let first=true,requests=0;const hookEvents=[],wireErrors=[];
 const abort=new AbortController();t.after(()=>abort.abort());
 const f=await fixture(t,async options=>{
  if(first){first=false;await writeFile(path.join(options.cwd,'a.txt'),'saved');return {status:'completed',threadId:'deepseek-saved',output:'已交付'};}
  return startDeepSeekTurn({...options,signal:abort.signal,environment:{...options.environment,CODEX_HOME:f.root,
   TASK_TREE_GLOBAL_ENV_FILE:path.join(f.root,'missing.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(f.root,'missing-api.json'),
   MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
   runtimeFactory:async()=>({systemPrompt:'保留适用全局方法，回答最新问题。',skillCount:0,hookSources:[],
    tools:['read_file','view_image','exec_command','task_tree_write'].map(name=>({type:'function',function:{name,parameters:{type:'object',properties:{}}}})),
    hooks:async event=>{hookEvents.push(event);return {blocked:false,context:''};},close:async()=>{}})});
 });
 const provider=createServer(async(req,res)=>{
  try{
  const raw=await readRequestText(req);const body=JSON.parse(raw);requests++;
  const names=body.tools.map(tool=>tool.function.name);
  assert.ok(names.includes('read_file'));assert.ok(!names.some(name=>/write|exec|split|coordinate|message/.test(name)));
  assert.match(JSON.stringify(body.messages),/只读咨询/);assert.match(JSON.stringify(body.messages),/咨询资料.md/);
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:'已根据当前问题回答，尚未修改任何产物。'},finish_reason:'stop'}],usage:{prompt_tokens:1000,completion_tokens:20}}));
  }catch(error){wireErrors.push(error.message);res.writeHead(400);res.end(error.message);}
 });
 await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>provider.close(resolve)));
 const original=await f.coordinator.start([job('a')],{nodeId:'ROOT',incremental:true,finalReviewOnly:true});await f.coordinator.wait(original.id);
 const attachment=await saveAttachment({projectRoot:f.root,treeId:'method',nodeId:'ROOT',name:'咨询资料.md',bytes:Buffer.from('证据原件可按需读取')});
 const post=await httpBoundary(t,f.coordinator);
 const sent=await post(`/api/codex/parallel/${original.id}/messages`,{taskId:'a',content:'只读咨询，不修改；回答后结束',clientMessageId:'consult-http',intent:'consult',attachments:[attachment.id]});
 assert.equal(sent.status,202);
 const done=await f.coordinator.wait(sent.body.followupRunId);await f.coordinator.drain();
 assert.deepEqual(wireErrors,[]);assert.equal(done.status,'accepted',done.error);assert.equal(done.executionIntent,'consult');assert.equal(requests,1);
 assert.ok(hookEvents.includes('SessionStart'));assert.ok(hookEvents.includes('Stop'));assert.equal(done.review,null);
 assert.deepEqual(done.result.appliedFiles,[]);assert.ok(!done.events.some(event=>event.type==='review_started'));
});

async function httpBoundary(t,coordinator) {
  const source=await readFile(new URL('../server.js',import.meta.url),'utf8');
  const routes=source.slice(source.indexOf('    const parallelAgentMessages ='),source.indexOf('    const parallelBranchPlan ='));
  const readRoute=source.slice(source.indexOf('    if (directRunMatch && req.method === "GET")'),source.indexOf('    if (reqPath === "/api/codex/parallel" && req.method === "POST")'));
  const owners=new Map();
  const handler=vm.runInNewContext(`(async function(req,res){const reqPath=new URL(req.url,'http://localhost').pathname;const directRunMatch=reqPath.match(/^\\/api\\/codex\\/run\\/([A-Za-z0-9-]+)$/);${readRoute}${routes}res.writeHead(404);res.end();})`,{
    URL,messageQueue:{pause:async()=>{}},parallelCodex:coordinator,directRuns:owners,directRunControllers:new Map(),syncParallelRecoveryOwner,refreshAgentActivity,publicDirectRun:run=>run,directRunEtag:run=>`W/"${JSON.stringify(run).length}"`,persistDirectState:async()=>{},
    markParallelRecovery:async run=>{for(const owner of owners.values())if(owner.parallel?.id===run.id){owner.parallel.recoveryRequestedAt||='requested';syncParallelRecoveryOwner(owner,run);}},
    readBody:async req=>{const raw=await readRequestText(req);return raw;},
    jsonResponse:(res,status,payload)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(payload));}
  });
  const server=createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const post=async (route,body)=>{
    const response=await fetch(`http://127.0.0.1:${server.address().port}${route}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  };
  post.owners=owners;
  post.read=async route=>{const response=await fetch(`http://127.0.0.1:${server.address().port}${route}`);return {status:response.status,body:await response.json()};};
  return post;
}

test('selected branch pause preserves dirty work and context, never retries or aborts sibling; restart keeps pause',async t=>{
  let first=true,selectedSignal,siblingSignal,workerPath;
  const entered=Promise.withResolvers(),siblingEntered=Promise.withResolvers(),releaseSibling=Promise.withResolvers();
  const f=await fixture(t,async options=>{
    const input=await options.beforeModelRequest?.();
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
    await options.onAccepted?.({threadId:`thread-${id}`,turnId:`turn-${id}`});
    if(id==='b'){siblingSignal=options.signal;siblingEntered.resolve();await releaseSibling.promise;}
    if(id==='a'&&first){first=false;workerPath=options.cwd;selectedSignal=options.signal;
      await writeFile(path.join(options.cwd,'a.txt'),'saved partial');entered.resolve();
      await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
      return {status:'stopped',threadId:'thread-a',output:'已保留中间成果'};
    }
    if(id==='a'){assert.equal(options.cwd,workerPath);assert.equal(options.threadId,'thread-a');assert.equal(await readFile(path.join(options.cwd,'a.txt'),'utf8'),'saved partial');await assertAttachmentText(input,/暂停后完整资料/);}
    await writeFile(path.join(options.cwd,`${id}.txt`),'done');
    return {status:'completed',threadId:`thread-${id}`,output:'done'};
  });
  t.after(()=>releaseSibling.resolve());
  const started=await f.coordinator.start([job('a'),job('b')],{treeId:'method',nodeId:'ROOT'});
  await Promise.all([entered.promise,siblingEntered.promise]);
  await f.coordinator.controlAgent(started.id,'a',{action:'pause',clientRequestId:'pause-a'});
  await until(async()=> (await f.coordinator.getJob(started.id,'a')).job.status==='paused');
  assert.equal(selectedSignal.aborted,true);assert.equal(siblingSignal.aborted,false);
  assert.equal((await f.coordinator.getJob(started.id,'a')).job.controls.canResume,true);
  const attachment=await saveAttachment({projectRoot:f.root,treeId:'method',nodeId:'ROOT',name:'暂停.md',bytes:Buffer.from('暂停后完整资料')});
  const message=await f.coordinator.sendAgentMessage(started.id,{taskId:'a',content:'继续保留内容',clientMessageId:'paused-message',attachments:[attachment.id]});
  assert.equal(message.message.status,'queued');
  releaseSibling.resolve();
  assert.equal((await f.coordinator.wait(started.id)).status,'paused');await f.coordinator.drain();
  const restarted=createParallelCodexCoordinator(f.options);
  const snapshot=await restarted.get(started.id);
  assert.equal(snapshot.jobs.find(j=>j.taskId==='a').status,'paused');
  await restarted.controlAgent(started.id,'a',{action:'resume',clientRequestId:'resume-a'});
  const done=await restarted.wait(started.id);await restarted.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(done.jobs.find(j=>j.taskId==='a').retryCount||0,0);
});

test('finished branch explicit follow-up receives attachment text, has durable parent link, and freezes old receipt',async t=>{
  const calls=[];
  const f=await fixture(t,async options=>{
    calls.push(options);const injected=await options.beforeModelRequest?.();
    if(calls.length>1){await assertAttachmentText(injected,/完整资料独有文字/);assert.match(options.prompt,/只执行.*最新/);}
    await writeFile(path.join(options.cwd,calls.length===1?'a.txt':'followup.txt'),'done');
    return {status:'completed',threadId:`thread-${calls.length}`,output:'done'};
  });
  const started=await f.coordinator.start([job('a')],{treeId:'method',nodeId:'ROOT'});
  const original=await f.coordinator.wait(started.id);await f.coordinator.drain();
  const frozen=JSON.stringify(original.jobs);
  const attachment=await saveAttachment({projectRoot:f.root,treeId:'method',nodeId:'ROOT',name:'资料.md',bytes:Buffer.from('完整资料独有文字')});
  await assert.rejects(f.coordinator.sendAgentMessage(started.id,{taskId:'a',content:'只核对新资料',clientMessageId:'new'}),{code:'FOLLOWUP_CONFIRMATION_REQUIRED'});
  const response=await f.coordinator.sendAgentMessage(started.id,{taskId:'a',content:'只核对新资料',clientMessageId:'new',mode:'followup',attachments:[attachment.id]});
  assert.ok(response.followupRunId);assert.notEqual(response.followupRunId,started.id);
  const repeated=await f.coordinator.sendAgentMessage(started.id,{taskId:'a',content:'只核对新资料',clientMessageId:'new',mode:'followup',attachments:[attachment.id]});
  assert.equal(repeated.followupRunId,response.followupRunId);
  const done=await f.coordinator.wait(response.followupRunId);await f.coordinator.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal(done.parentExecution.runId,started.id);
  assert.equal(JSON.stringify((await f.coordinator.get(started.id)).jobs),frozen);
  const reload=createParallelCodexCoordinator(f.options);
  assert.equal((await reload.getJob(started.id,'a')).followups[0].runId,response.followupRunId);
  await assert.rejects(f.coordinator.sendAgentMessage(started.id,{taskId:'a',content:'x',clientMessageId:'bad',mode:'followup',attachments:['../../secret']}),/附件/);
});

test('a new execution follow-up owns latest acceptance instead of inheriting mandatory source-tree changes',{timeout:15000},async t=>{
  let calls=0,followupGuard;
  const latest='只核对新资料并保存followup.txt，不写任务树；明确未解决条件';
  const f=await fixture(t,async options=>{
    if(options.executionMode==='supervision')return {status:'completed',output:'无需干预'};
    await options.beforeModelRequest?.();
    calls++;
    if(calls===1){
      const file=path.join(options.cwd,'task-tree.md');
      await writeFile(file,(await readFile(file,'utf8')).replace('- Problem: 控制分支','- Problem: 控制分支\n- CurrentResult: 原任务产物已交付'));
      await writeFile(path.join(options.cwd,'a.txt'),'original');
    }else{
      followupGuard=await options.completionGuard?.();
      if(followupGuard){
        await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));
        return {status:'stopped',output:'保留成果'};
      }
      await writeFile(path.join(options.cwd,'followup.txt'),'new evidence; original gap retained');
    }
    return {status:'completed',threadId:`thread-${calls}`,output:'本次产物已保存，原目标未解决条件保留'};
  });
  t.after(()=>f.coordinator.stopActive());
  const first=await f.coordinator.start([job('a')],{nodeId:'ROOT',incremental:true,finalReviewOnly:true,ensureSourceTreeDelivery:true});
  const original=await f.coordinator.wait(first.id);await f.coordinator.drain();
  assert.equal(original.status,'accepted',original.error);
  const frozen=JSON.stringify(original.jobs),treeBefore=await readFile(path.join(f.root,'task-tree.md'),'utf8');
  const sent=await f.coordinator.sendAgentMessage(first.id,{taskId:'a',content:latest,clientMessageId:'fresh-contract',mode:'followup'});
  const created=await f.coordinator.get(sent.followupRunId);
  assert.deepEqual(created.jobs[0].acceptanceCriteria,[latest]);
  const next=await f.coordinator.wait(sent.followupRunId);await f.coordinator.drain();
  assert.equal(next.status,'accepted',next.error);
  assert.equal(followupGuard,undefined,'latest task does not inherit a forbidden tree update');
  assert.deepEqual(next.jobs[0].acceptanceCriteria,[latest]);
  assert.deepEqual(next.jobs[0].deliverables,[],'the host must not infer artifact paths or remove requirements with prompt regexes');
  assert.equal(await readFile(path.join(f.root,'followup.txt'),'utf8'),'new evidence; original gap retained');
  const treeAfter=await readFile(path.join(f.root,'task-tree.md'),'utf8');
  for(const node of parseTreeNodeFields(treeBefore))
    assert.deepEqual(parseTreeNodeFields(treeAfter).find(item=>item.id===node.id),node,'existing business nodes and outcomes stay unchanged');
  assert.equal(treeAfter.split('# GraphState')[1].split('# Edges')[0],treeBefore.split('# GraphState')[1].split('# Edges')[0],'host visibility must not move user focus');
  assert.equal(treeAfter,treeBefore,'follow-up history must not create business nodes');
  assert.ok(next.branchTree.path,'execution remains available in the run window');
  assert.equal(JSON.stringify((await f.coordinator.get(first.id)).jobs),frozen);
});

test('HTTP controls and live attachment guidance validate scope before accepting IDs and preserve retry receipts',async t=>{
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let delivered;
  const f=await fixture(t,async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
    if(id==='a'){entered.resolve();await release.promise;delivered=await options.beforeModelRequest();}
    else await options.beforeModelRequest?.();
    await writeFile(path.join(options.cwd,`${id}.txt`),'done');
    return {status:'completed',output:'done'};
  });
  t.after(()=>release.resolve());
  const post=await httpBoundary(t,f.coordinator);
  const started=await f.coordinator.start([job('a'),{...job('b'),dependsOn:['a']}],{treeId:'method',nodeId:'ROOT'});
  await entered.promise;
  const prefix=`/api/codex/parallel/${started.id}`;
  assert.equal((await post(`${prefix}/jobs/absent/control`,{action:'pause',clientRequestId:'missing'})).status,404);
  assert.equal((await post(`${prefix}/jobs/a/control`,{action:'no',clientRequestId:'invalid'})).status,400);
  const paused=await post(`${prefix}/jobs/b/control`,{action:'pause',clientRequestId:'pause-queued'});
  assert.equal(paused.status,202);assert.equal(paused.body.job.status,'paused');
  assert.equal((await post(`${prefix}/jobs/b/control`,{action:'pause',clientRequestId:'pause-queued'})).status,202);
  assert.equal((await post(`${prefix}/jobs/b/control`,{action:'pause',clientRequestId:'another-pause'})).status,409);
  assert.equal((await post(`${prefix}/jobs/b/control`,{action:'resume',clientRequestId:'resume-queued'})).status,202);
  const wrong=await saveAttachment({projectRoot:f.root,treeId:'method',nodeId:'OTHER',name:'跨节点.md',bytes:Buffer.from('不应读取')});
  const attachment=await saveAttachment({projectRoot:f.root,treeId:'method',nodeId:'ROOT',name:'实时资料.md',bytes:Buffer.from('实时指导完整内容，不是只有文件名')});
  const payload={taskId:'a',content:'',clientMessageId:'live-attachment',attachments:[wrong.id]};
  assert.equal((await post(`${prefix}/messages`,payload)).status,403);
  assert.equal((await post(`${prefix}/messages`,{...payload,attachments:['../../secret']})).status,400);
  assert.equal((await f.coordinator.getJob(started.id,'a')).userMessages.length,0);
  payload.attachments=[attachment.id];
  const accepted=await post(`${prefix}/messages`,payload);
  assert.equal(accepted.status,202);assert.equal(accepted.body.message.status,'queued');
  assert.match(accepted.body.message.content,/请查看我提供的资料/);
  release.resolve();
  const done=await f.coordinator.wait(started.id);await f.coordinator.drain();
  assert.equal(done.status,'accepted',done.error);await assertAttachmentText(delivered,/实时指导完整内容，不是只有文件名/);
  const retry=await post(`${prefix}/messages`,payload);
  assert.equal(retry.status,202);assert.equal(retry.body.message.id,accepted.body.message.id);assert.equal(retry.body.followupRunId,undefined);
  assert.equal((await post(`${prefix}/messages`,{taskId:'a',content:'新的指导',clientMessageId:'new-after-end'})).status,409);
  assert.equal((await post(`${prefix}/jobs/a/control`,{action:'resume',clientRequestId:'terminal-resume'})).status,409);
});

test('concurrent follow-up retries share one execution but conflicting content never receives its receipt',async t=>{
  const f=await fixture(t,async options=>{await options.beforeModelRequest?.();await writeFile(path.join(options.cwd,'a.txt'),'done');return {status:'completed',output:'done'};});
  const run=await f.coordinator.start([job('a')],{treeId:'method',nodeId:'ROOT'});
  await f.coordinator.wait(run.id);await f.coordinator.drain();
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const start=f.coordinator.start.bind(f.coordinator);let newRuns=0;
  f.coordinator.start=async(...args)=>{newRuns++;entered.resolve();await release.promise;return start(...args);};
  t.after(()=>release.resolve());
  const body={taskId:'a',content:'核对这一件事',clientMessageId:'concurrent-id',mode:'followup'};
  const first=f.coordinator.sendAgentMessage(run.id,body);await entered.promise;
  const retry=f.coordinator.sendAgentMessage(run.id,body);
  const conflict=assert.rejects(f.coordinator.sendAgentMessage(run.id,{...body,content:'完全不同的要求'}),{code:'MESSAGE_ID_CONFLICT'});
  release.resolve();
  const [a,b]=await Promise.all([first,retry]);
  await conflict;assert.equal(a.followupRunId,b.followupRunId);assert.equal(newRuns,1);
  await f.coordinator.wait(a.followupRunId);await f.coordinator.drain();
});

test('follow-up during integration gets a fresh workspace without reopening the frozen original candidate',async t=>{
  let calls=0,candidate;
  const f=await fixture(t,async options=>{
    calls++;await options.beforeModelRequest?.();
    if(calls>1){assert.notEqual(options.cwd,candidate);assert.match(options.prompt,/原成果位置（需要时只读核对）/);}
    await writeFile(path.join(options.cwd,'a.txt'),calls===1?'original':'latest guidance');
    return {status:'completed',output:'done'};
  });
  const run=await f.coordinator.start([job('a')],{treeId:'method',nodeId:'ROOT'});
  await f.coordinator.wait(run.id);await f.coordinator.drain();
  candidate=await mkdtemp(path.join(os.tmpdir(),'frozen-agent-candidate-'));
  t.after(()=>rm(candidate,{recursive:true,force:true}));
  await writeFile(path.join(candidate,'unmerged.txt'),'未合入原成果，禁止覆盖');
  const record=path.join(f.root,'.task-tree-runs',`${run.id}.json`);
  const saved=JSON.parse(await readFile(record,'utf8'));
  saved.status='applying';saved.jobs[0].workspacePath=candidate;
  await writeFile(record,JSON.stringify(saved));
  const frozen=JSON.stringify(saved.jobs);
  const restarted=createParallelCodexCoordinator(f.options);
  const response=await restarted.sendAgentMessage(run.id,{taskId:'a',content:'只落实最新指导',clientMessageId:'during-apply',mode:'followup'});
  const done=await restarted.wait(response.followupRunId);await restarted.drain();
  assert.equal(done.status,'accepted',done.error);
  assert.equal((await restarted.snapshot(run.id)).status,'applying');
  assert.equal(JSON.stringify(JSON.parse(await readFile(record,'utf8')).jobs),frozen);
  assert.equal(await readFile(path.join(candidate,'unmerged.txt'),'utf8'),'未合入原成果，禁止覆盖');
});

test('HTTP failed child resumes original work and blocked descendants after restart, then integrates without replaying completed siblings',async t=>{
  const calls=new Map();let originalPath;
  const f=await fixture(t,async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
    const count=(calls.get(id)||0)+1;calls.set(id,count);
    await options.onAccepted?.({threadId:`saved-${id}`,turnId:`${id}-${count}`});
    if(id==='a'&&count===1){originalPath=options.cwd;await writeFile(path.join(options.cwd,'a.txt'),'partial');return {status:'failed',error:new Error('fixture gateway failed')};}
    if(id==='a'){assert.equal(options.cwd,originalPath);assert.equal(options.threadId,'saved-a');assert.equal(await readFile(path.join(options.cwd,'a.txt'),'utf8'),'partial');}
    await writeFile(path.join(options.cwd,`${id}.txt`),'done');return {status:'completed',threadId:`saved-${id}`,output:'done'};
  });
  const started=await f.coordinator.start([job('a'),job('b'),{...job('c'),dependsOn:['a']}],{treeId:'method',nodeId:'ROOT'});
  assert.equal((await f.coordinator.wait(started.id)).status,'failed');await f.coordinator.drain();
  const restarted=createParallelCodexCoordinator(f.options),post=await httpBoundary(t,restarted);
  post.owners.set('direct',{id:'direct',status:'failed',error:'old gateway failed',parallel:{id:started.id,ownerMessageIndex:0}});
  const detail=await restarted.getJob(started.id,'a');
  assert.equal(detail.job.controls.canResume,true);assert.equal(detail.job.controls.messageMode,'recover');
  const route=`/api/codex/parallel/${started.id}/jobs/a/control`;
  const response=await post(route,{action:'resume',clientRequestId:'recover-original'});
  assert.equal(response.status,202);assert.equal(response.body.run.id,started.id);
  const done=await restarted.wait(started.id);await restarted.drain();
  assert.equal(done.status,'accepted',done.error);assert.deepEqual(Object.fromEntries(calls),{a:2,b:1,c:1});
  const owner=await post.read('/api/codex/run/direct');assert.equal(owner.status,200);assert.equal(owner.body.run.status,'completed');assert.equal(owner.body.run.parallel.id,started.id);
  for(const id of ['a','b','c'])assert.equal(await readFile(path.join(f.root,`${id}.txt`),'utf8'),'done');
  assert.equal((await post(route,{action:'resume',clientRequestId:'recover-original'})).status,202);
  assert.deepEqual(Object.fromEntries(calls),{a:2,b:1,c:1},'response retry never executes a second time');
});

test('failed child accepts attachment guidance and resumes the same run with one durable recovery receipt',async t=>{
  let calls=0,delivered;
  const f=await fixture(t,async options=>{
    calls++;await options.onAccepted?.({threadId:'retained-thread',turnId:`turn-${calls}`});
    if(calls===1){await writeFile(path.join(options.cwd,'a.txt'),'partial');return {status:'failed',error:new Error('fixture gateway failed')};}
    delivered=await options.beforeModelRequest?.();await writeFile(path.join(options.cwd,'a.txt'),'done');
    return {status:'completed',threadId:'retained-thread',output:'done'};
  });
  const started=await f.coordinator.start([job('a')],{treeId:'method',nodeId:'ROOT'});
  assert.equal((await f.coordinator.wait(started.id)).status,'failed');await f.coordinator.drain();
  const post=await httpBoundary(t,f.coordinator),route=`/api/codex/parallel/${started.id}/messages`;
  const attachment=await saveAttachment({projectRoot:f.root,treeId:'method',nodeId:'ROOT',name:'恢复资料.md',bytes:Buffer.from('恢复资料完整独有内容')});
  const body={taskId:'a',content:'沿用成果完成剩余工作',clientMessageId:'recover-message',mode:'resume',attachments:[attachment.id]};
  const response=await post(route,body);assert.equal(response.status,202);assert.equal(response.body.run.id,started.id);assert.equal(response.body.followupRunId,undefined);
  assert.equal((await f.coordinator.wait(started.id)).status,'accepted');await f.coordinator.drain();
  await assertAttachmentText(delivered,/恢复资料完整独有内容/);assert.equal(calls,2);
  const retry=await post(route,body);assert.equal(retry.status,202);assert.equal(retry.body.message.id,response.body.message.id);assert.equal(calls,2);
  assert.equal((await post(route,{...body,content:'冲突内容'})).status,409);
});

test('selected merge recovery reuses completed output and resumes integration without a model turn',async t=>{
  let turns=0,integrations=0;
  const f=await fixture(t,async options=>{turns++;await writeFile(path.join(options.cwd,'a.txt'),'retained');return {status:'completed',output:'done'};});
  const integrate=f.options.workspace.integrate.bind(f.options.workspace);
  f.options.workspace.integrate=async(...args)=>{if(++integrations===1)throw Error('独立合并失败：fixture transport');return integrate(...args);};
  const started=await f.coordinator.start([job('a')],{treeId:'method',nodeId:'ROOT'});
  assert.equal((await f.coordinator.wait(started.id)).status,'failed');await f.coordinator.drain();
  await f.coordinator.controlAgent(started.id,'a',{action:'resume',clientRequestId:'merge-only'});
  const done=await f.coordinator.wait(started.id);await f.coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(turns,1);
  assert.equal(integrations,3,'failed worker integration, recovered integration, then final delivery integration');
  assert.equal(await readFile(path.join(f.root,'a.txt'),'utf8'),'retained');
});

test('guidance after outer delivery failure reaches only the selected completed worker before re-integration',async t=>{
  let calls=0,accepts=0,delivered;
  const f=await fixture(t,async options=>{calls++;delivered=await options.beforeModelRequest?.();await writeFile(path.join(options.cwd,'a.txt'),calls===1?'first':'updated');return {status:'completed',output:'done'};});
  const accept=f.options.workspace.accept.bind(f.options.workspace);
  f.options.workspace.accept=async(...args)=>{if(++accepts===1)throw Error('fixture final delivery failure');return accept(...args);};
  const run=await f.coordinator.start([job('a')],{treeId:'method',nodeId:'ROOT'});
  const failed=await f.coordinator.wait(run.id);await f.coordinator.drain();
  assert.equal(failed.status,'failed');assert.equal(failed.jobs[0].status,'completed');
  await f.coordinator.sendAgentMessage(run.id,{taskId:'a',content:'新指导应送达',clientMessageId:'delivery-guidance',mode:'resume'});
  const done=await f.coordinator.wait(run.id);await f.coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(calls,2);assert.match(JSON.stringify(delivered),/新指导应送达/);
  assert.equal(await readFile(path.join(f.root,'a.txt'),'utf8'),'updated');
});

test('selected recovery never revives an unrelated failed sibling or replays its already recovered peers',async t=>{
  const calls=new Map();
  const f=await fixture(t,async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1],n=(calls.get(id)||0)+1;calls.set(id,n);
    if(n===1&&['a','b'].includes(id))return {status:'failed',error:Error('fixture transport')};
    await writeFile(path.join(options.cwd,`${id}.txt`),'done');return {status:'completed',output:'done'};
  });
  const run=await f.coordinator.start([job('a'),job('b'),{...job('c'),dependsOn:['a']}],{treeId:'method',nodeId:'ROOT'});
  await f.coordinator.wait(run.id);await f.coordinator.drain();
  await f.coordinator.controlAgent(run.id,'a',{action:'resume',clientRequestId:'only-a'});
  const partial=await f.coordinator.wait(run.id);await f.coordinator.drain();
  assert.equal(partial.status,'failed');assert.equal(partial.jobs.find(j=>j.taskId==='b').status,'failed');
  assert.deepEqual(Object.fromEntries(calls),{a:2,b:1,c:1});
  await f.coordinator.controlAgent(run.id,'b',{action:'resume',clientRequestId:'then-b'});
  assert.equal((await f.coordinator.wait(run.id)).status,'accepted');await f.coordinator.drain();
  assert.deepEqual(Object.fromEntries(calls),{a:2,b:2,c:1});
});

test('branch message recovery does not pull failed upstreams through a shared downstream',async t=>{
  const calls=new Map(), guidances=[];
  const f=await fixture(t,async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1],n=(calls.get(id)||0)+1;calls.set(id,n);
    if(n===1&&['a','b'].includes(id))return {status:'failed',error:Error('fixture transport')};
    if(id==='a')guidances.push(...(await options.beforeModelRequest?.()||[]));
    await writeFile(path.join(options.cwd,`${id}.txt`),'done');
    return {status:'completed',output:'done'};
  });
  const run=await f.coordinator.start([job('a'),job('b'),{...job('join'),dependsOn:['a','b']},job('done')],
    {treeId:'method',nodeId:'ROOT',incremental:true,finalReviewOnly:true});
  await f.coordinator.wait(run.id);await f.coordinator.drain();
  const oldCommit=(await f.coordinator.getJob(run.id,'done')).job.commit;
  const post=await httpBoundary(t,f.coordinator);
  const response=await post(`/api/codex/parallel/${run.id}/messages`,
    {taskId:'a',content:'只恢复这一条的交付',clientMessageId:'only-a-message',mode:'resume'});
  assert.equal(response.status,202);assert.equal(response.body.run.id,run.id);
  const partial=await f.coordinator.wait(run.id);await f.coordinator.drain();
  assert.equal(partial.jobs.find(j=>j.taskId==='a').status,'completed');
  assert.equal(partial.jobs.find(j=>j.taskId==='b').status,'failed');
  assert.equal(partial.jobs.find(j=>j.taskId==='join').status,'blocked');
  assert.equal(calls.get('b'),1);assert.equal(calls.has('join'),false);
  assert.match(JSON.stringify(guidances),/只恢复这一条的交付/);
  assert.equal(await readFile(path.join(f.root,'a.txt'),'utf8'),'done');

  // Selecting the join itself does require its failed prerequisite.
  await f.coordinator.controlAgent(run.id,'join',{action:'resume',clientRequestId:'resume-join'});
  const finished=await f.coordinator.wait(run.id);await f.coordinator.drain();
  assert.equal(finished.status,'accepted',finished.error);
  assert.deepEqual(Object.fromEntries(calls),{a:2,b:2,done:1,join:1});
  assert.equal(finished.jobs.find(j=>j.taskId==='done').commit,oldCommit);
});

test('incremental final-review failure accepts new original-worker guidance and rechecks the updated delivery',async t=>{
  let calls=0,reviews=0,delivered;
  const f=await fixture(t,async options=>{calls++;delivered=await options.beforeModelRequest?.();await writeFile(path.join(options.cwd,'a.txt'),calls===1?'first':'updated');return {status:'completed',output:'done'};});
  const coordinator=createParallelCodexCoordinator({...f.options,reviewTurn:async options=>{
    if(++reviews===1)throw Error('fixture final review gateway failure');
    assert.equal(await readFile(path.join(options.cwd,'a.txt'),'utf8'),'updated');
    return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'updated candidate checked',evidence:['a.txt updated']})};
  }});
  const run=await coordinator.start([job('a')],{treeId:'method',nodeId:'ROOT',incremental:true,finalReviewOnly:true});
  assert.equal((await coordinator.wait(run.id)).status,'failed');await coordinator.drain();
  await coordinator.sendAgentMessage(run.id,{taskId:'a',content:'在原成果上应用指导',clientMessageId:'final-review-guidance',mode:'resume'});
  const done=await coordinator.wait(run.id);await coordinator.drain();
  assert.equal(done.status,'accepted',done.error);assert.equal(calls,2);assert.equal(reviews,2);assert.match(JSON.stringify(delivered),/在原成果上应用指导/);
  assert.equal(await readFile(path.join(f.root,'a.txt'),'utf8'),'updated');
});

test('a failed child can recover while its sibling remains explicitly paused',async t=>{
  const entered=Promise.withResolvers();let first=true,aCalls=0;
  const f=await fixture(t,async options=>{
    const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];
    if(id==='a'&&++aCalls===1)return {status:'failed',error:Error('fixture gateway')};
    if(id==='b'&&first){first=false;entered.resolve();await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}));return {status:'stopped'};}
    await writeFile(path.join(options.cwd,`${id}.txt`),'done');return {status:'completed',output:'done'};
  });
  const run=await f.coordinator.start([job('a'),job('b')],{treeId:'method',nodeId:'ROOT'});await entered.promise;
  await f.coordinator.controlAgent(run.id,'b',{action:'pause',clientRequestId:'keep-b-paused'});
  assert.equal((await f.coordinator.wait(run.id)).status,'paused');await f.coordinator.drain();
  await f.coordinator.controlAgent(run.id,'a',{action:'resume',clientRequestId:'recover-a-while-paused'});
  const partial=await f.coordinator.wait(run.id);await f.coordinator.drain();
  assert.equal(partial.status,'paused');assert.equal(partial.jobs.find(j=>j.taskId==='a').status,'completed');assert.equal(partial.jobs.find(j=>j.taskId==='b').status,'paused');
  await f.coordinator.controlAgent(run.id,'b',{action:'resume',clientRequestId:'then-resume-b'});
  assert.equal((await f.coordinator.wait(run.id)).status,'accepted');await f.coordinator.drain();
});

test('explicit recovery of a stopped completed worker clears its previous pause without replaying business',async t=>{
 let turns=0,integrations=0;
 const f=await fixture(t,async options=>{turns++;await writeFile(path.join(options.cwd,'a.txt'),'retained');return {status:'completed',output:'done'};});
 const integrate=f.options.workspace.integrate.bind(f.options.workspace);
 f.options.workspace.integrate=async(...args)=>{if(++integrations===1)throw Error('fixture merge interruption');return integrate(...args);};
 const run=await f.coordinator.start([job('a')],{treeId:'method',nodeId:'ROOT'});
 await f.coordinator.wait(run.id);await f.coordinator.drain();
 const file=path.join(f.root,'.task-tree-runs',run.id+'.json'),saved=JSON.parse(await readFile(file,'utf8'));
 saved.status='stopped';Object.assign(saved.jobs[0],{status:'stopped',pauseRequested:true,workerCompleted:true});await writeFile(file,JSON.stringify(saved));
 const resumed=createParallelCodexCoordinator(f.options);
 await resumed.controlAgent(run.id,'a',{action:'resume',clientRequestId:'resume-stopped-pause'});
 const done=await resumed.wait(run.id);await resumed.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(turns,1);
 assert.equal(JSON.parse(await readFile(file,'utf8')).jobs[0].pauseRequested,undefined);
});

for (const terminal of ['failed','stopped','paused']) test(`selected paused branch resumes from ${terminal} run without replay or waking sibling`,async t=>{
 let turns=0,allowMerge=false;
 const f=await fixture(t,async options=>{turns++;const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];await writeFile(path.join(options.cwd,`${id}.txt`),'retained');return {status:'completed',output:'done'};});
 const integrate=f.options.workspace.integrate.bind(f.options.workspace);
 f.options.workspace.integrate=async(...args)=>{if(!allowMerge)throw Error('fixture merge interruption');return integrate(...args);};
 const run=await f.coordinator.start([job('a'),job('b')],{treeId:'method',nodeId:'ROOT'});
 await f.coordinator.wait(run.id);await f.coordinator.drain();
 const file=path.join(f.root,'.task-tree-runs',run.id+'.json'),saved=JSON.parse(await readFile(file,'utf8'));
 saved.status=terminal;for(const branch of saved.jobs)Object.assign(branch,{status:'paused',pauseRequested:true,workerCompleted:true});
 await writeFile(file,JSON.stringify(saved));allowMerge=true;
 const resumed=createParallelCodexCoordinator(f.options);t.after(()=>resumed.drain());
 const request={action:'resume',clientRequestId:'resume-selected-paused'};
 await resumed.controlAgent(run.id,'a',request);
 let done=await resumed.wait(run.id);await resumed.drain();
 assert.equal(done.jobs.find(j=>j.taskId==='a').status,'completed',done.error);
 assert.equal(done.jobs.find(j=>j.taskId==='b').status,'paused');
 assert.equal(turns,2,'saved completed workers must not call the model again');
 await resumed.controlAgent(run.id,'a',request);
 assert.equal(turns,2,'idempotent control must not replay business');
 await resumed.resume(run.id,{taskIds:['b']});
 done=await resumed.wait(run.id);await resumed.drain();
 assert.equal(done.status,'accepted',done.error);assert.equal(turns,2);
});
