import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn){const end=Date.now()+2000;while(!fn()&&Date.now()<end)await delay(2);assert.ok(fn(),'expected coordinator transition');}

test('ordinary goal saves coalesce while urgent delivery issues flush the latest saved state',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'supervision-goal-burst-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const first=Promise.withResolvers(),second=Promise.withResolvers(),finish=Promise.withResolvers();
 let calls=0,worker;
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async commit(){return 'base';},
  async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,reviewTurn:null,
  supervisorTurn:async options=>{
   calls++;
   if(calls===1)first.resolve();
   else{
    assert.match(options.prompt,/模块与接入均通过/,'urgent observation must consume the latest coalesced progress');
    second.resolve();
   }
   return {status:'completed',output:'各负责人按原任务继续'};
  },startTurn:async options=>{
   if(options.prompt.includes('Task id: a'))worker=options;
   await finish.promise;return {status:'completed',output:'已完成原交付'};
  }});
 const initial=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'实现与验证模块',dependsOn:[]},{taskId:'b',nodeId:'ROOT',instruction:'实现独立页面',dependsOn:[]}],{finalReviewOnly:true});
 const save=after=>worker.onNotification({method:'tool/completed',params:{toolName:'task_tree_write',toolCallId:after,result:{ok:true,file:'task-tree.md',receiptVerification:{readBack:true},changes:[{kind:'node-field',nodeId:'ROOT',field:'CurrentResult',before:'进行中',after}]}}});
 try{
  while(!worker)await new Promise(resolve=>setTimeout(resolve,2));
  save('模块测试通过');await first.promise;
  while((await coordinator.get(initial.id)).supervision.status!=='observing')await new Promise(resolve=>setTimeout(resolve,2));
  save('模块与接入均通过');await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(calls,1,'a second ordinary save must not bypass the existing observation interval');
  worker.onNotification({method:'execution/delivery',params:{status:'missing',issues:['真实交付输入缺失']}});
  await second.promise;
  assert.equal(calls,2,'an explicit delivery issue still wakes supervision immediately');
 }finally{
  finish.resolve();await coordinator.wait(initial.id);await coordinator.drain();
 }
});

test('ordinary peer replies coalesce but replies to coordinator guidance still wake immediately',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'supervision-peer-burst-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 任务\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 const finish=Promise.withResolvers(),workers=new Map();let calls=0,coordinatorRequest;
 const workspace={async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},async createWorker(){return root;},
  async inspectChanges(){return {changedFiles:[],violations:[]};},async summarize(){return {changedFiles:[],stat:'',patchPreview:''};},async commit(){return 'base';},
  async integrate(){},async accept(){return {appliedFiles:[]};},async removeWorker(){},async cleanup(){}};
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,reviewTurn:null,
  supervisorTurn:async options=>{
   calls++;
   if(calls===1){const receipt=await options.toolHandler('task_tree_coordinate',{reason:'核对共享接口',messages:[{taskId:'a',key:'proof',content:'请确认实际接口'}]});coordinatorRequest=receipt.messages[0].id;}
   return {status:'completed',output:'继续原分工'};
  },startTurn:async options=>{
   for(const id of ['a','b'])if(options.prompt.includes(`Task id: ${id}`))workers.set(id,options);
   await finish.promise;return {status:'completed',output:'已完成交付'};
  }});
 const initial=await coordinator.start([{taskId:'a',nodeId:'ROOT',instruction:'实现模块',dependsOn:[]},{taskId:'b',nodeId:'ROOT',instruction:'实现独立页面',dependsOn:[]}],{finalReviewOnly:true});
 const save=after=>workers.get('a').onNotification({method:'tool/completed',params:{toolName:'task_tree_write',toolCallId:after,result:{ok:true,file:'task-tree.md',receiptVerification:{readBack:true},changes:[{kind:'node-field',nodeId:'ROOT',field:'CurrentResult',before:'进行中',after}]}}});
 try{
  await until(()=>workers.size===2);save('模块真实接口已接通');
  await until(()=>calls===1&&coordinatorRequest);
  for(let i=0;i<100&&(await coordinator.get(initial.id)).supervision.status!=='observing';i++)await delay(2);
  save('接入页面也已通过');
  const question=await workers.get('a').toolHandler('task_tree_peer_exchange',{resume:'按原任务继续',questions:[{toTaskId:'b',key:'field',question:'字段是什么？'}]});
  await workers.get('b').toolHandler('task_tree_peer_exchange',{resume:'按原页面任务继续',answers:[{requestId:question.receipts[0].requestId,answer:'字段为name'}]});
  await delay(30);assert.equal(calls,1,'a worker reply must not flush ordinary pending progress');
  await workers.get('a').toolHandler('task_tree_peer_exchange',{resume:'接口证据已回复',answers:[{requestId:coordinatorRequest,answer:'实际接口与约定一致'}]});
  await until(()=>calls===2);
 }finally{finish.resolve();await coordinator.wait(initial.id);await coordinator.drain();}
});
