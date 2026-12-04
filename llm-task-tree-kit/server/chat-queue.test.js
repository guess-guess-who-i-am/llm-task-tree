import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createChatQueue,agentChatQueueState} from './chat-queue.js';
const target={kind:'node',treeId:'method',nodeId:'ROOT'};
async function setup(t,options={}){const projectRoot=await mkdtemp(path.join(os.tmpdir(),'chat-queue-'));let queue;
 t.after(async()=>{await queue?.close();await rm(projectRoot,{recursive:true,force:true});});
 queue=await createChatQueue({projectRoot,inspect:async()=>({busy:false}),dispatch:async()=>({runId:'run'}),...options});return {queue,projectRoot};}
const msg=(id,content=id)=>({clientMessageId:id,content});
test('agent delivery never waits for child completion or parent integration',()=>{
 for(const [parent,job] of [['checking','delegated'],['running','failed'],['accepted','running'],['running','running']])
  assert.equal(agentChatQueueState({status:parent},{status:job}).busy,false,`${parent}/${job}`);
 assert.equal(agentChatQueueState({status:'stopped'},{status:'completed'}).stopped,true);
});
test('active and failed children receive consecutive guidance without waiting for their parent',async t=>{
 const agent={kind:'agent',runId:'parent',taskId:'a'},calls=[];
 const {queue}=await setup(t,{inspect:async()=>agentChatQueueState({status:'running'},{status:'failed'}),
  dispatch:async(target,item)=>{calls.push([target,item]);return {runId:'parent',taskId:'a',target:agent};}});
 await queue.enqueue(agent,{...msg('one'),attachments:['file-1']});await queue.enqueue(agent,msg('two'));
 await queue.tick();await queue.tick();
 assert.deepEqual(calls.map(c=>c[1].id),['one','two']);assert.deepEqual(calls[0][1].attachments,['file-1']);
 assert.equal((await queue.view(agent)).items.length,0);assert.equal((await queue.view(agent)).lastRun.messageId,'two');
});
test('started agent outbox wakes on new sends and drains consecutive messages without its polling interval',async t=>{
 const agent={kind:'agent',runId:'r',taskId:'a'},calls=[];let delivered;
 const done=new Promise(resolve=>delivered=resolve);
 const {queue}=await setup(t,{intervalMs:60000,inspect:async()=>({busy:false}),dispatch:async(_,item)=>{
  calls.push(item.id);if(calls.length===2)delivered();return {runId:'r',target:agent};}});
 queue.start();await new Promise(resolve=>setTimeout(resolve,10));
 await queue.enqueue(agent,msg('first'));await queue.enqueue(agent,msg('second'));
 const completed=await Promise.race([done.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),500))]);
 assert.equal(completed,true,'new sends must wake delivery, rather than wait for polling or worker completion');
 assert.deepEqual(calls,['first','second']);
});
test('agent lost acknowledgement retries the same payload without restarting the worker twice',async t=>{
 const agent={kind:'agent',runId:'r',taskId:'a'};let calls=0,executions=0;
 const {queue}=await setup(t,{dispatch:async(_,item)=>{calls++;assert.equal(item.id,'same');
  if(calls===1){executions++;throw Error('ack lost');}return {runId:'r',target:agent};}});
 await queue.enqueue(agent,msg('same'));await queue.tick();
 assert.equal((await queue.view(agent)).items[0].status,'dispatching');
 await queue.tick();assert.equal(calls,2);assert.equal(executions,1);assert.equal((await queue.view(agent)).items.length,0);
});
test('busy execution never consumes later messages; FIFO begins only after completion',async t=>{
 let busy=true;const calls=[];const {queue}=await setup(t,{inspect:async()=>({busy}),dispatch:async(_,item)=>{calls.push(item.content);busy=true;return {runId:item.id};}});
 await queue.enqueue(target,msg('first'));await queue.enqueue(target,msg('second'));await queue.tick();assert.deepEqual(calls,[]);
 busy=false;await queue.tick();assert.deepEqual(calls,['first']);await queue.tick();assert.deepEqual(calls,['first']);
 busy=false;await queue.tick();await queue.tick();assert.deepEqual(calls,['first','second']);
});
test('pending messages edit and delete atomically; stale edit cannot overwrite another tab',async t=>{
 const calls=[];const {queue}=await setup(t,{dispatch:async(_,item)=>{calls.push(item.content);return {runId:item.id};}});
 await queue.enqueue(target,msg('a'));await queue.enqueue(target,msg('b'));
 await queue.update(target,'a',{content:'revised',revision:1});
 await assert.rejects(queue.update(target,'a',{content:'stale',revision:1}),/另一页面/);
 await queue.remove(target,'b');await queue.tick();assert.deepEqual(calls,['revised']);
 await assert.rejects(queue.remove(target,'a'),/已经开始发送/);
});
test('queue persists order and attachments without duplicating accepted IDs across restart',async t=>{
 const {queue,projectRoot}=await setup(t,{inspect:async()=>({busy:true})});
 await queue.enqueue(target,{...msg('a'),attachments:['file-1']});await queue.enqueue(target,{...msg('a'),attachments:['file-1']});await queue.enqueue(target,msg('b'));await queue.close();
 const restored=await createChatQueue({projectRoot,inspect:async()=>({busy:true}),dispatch:async()=>assert.fail()});t.after(()=>restored.close());
 assert.deepEqual((await restored.view(target)).items.map(i=>i.id),['a','b']);assert.deepEqual((await restored.view(target)).items[0].attachments,['file-1']);
});
test('separate trees and agents never share pending data; independent conversations overlap',async t=>{
 let running=0,peak=0;const {queue}=await setup(t,{dispatch:async(_,item)=>{running++;peak=Math.max(peak,running);await new Promise(r=>setTimeout(r,20));running--;return {runId:item.id};}});
 const other={...target,treeId:'people'},agent={kind:'agent',runId:'r',taskId:'child'};
 await queue.enqueue(target,msg('a'));await queue.enqueue(other,msg('b'));await queue.enqueue(agent,msg('c'));await queue.tick();
 assert.equal(peak,3);assert.equal((await queue.view(target)).items[0].id,'a');assert.equal((await queue.view(other)).items[0].id,'b');
});
test('stop pauses the queue and explicit resume authorizes only the next execution',async t=>{
 let stopped=true,calls=0;const {queue}=await setup(t,{inspect:async()=>({busy:false,stopped}),dispatch:async()=>{calls++;stopped=false;return {runId:'r'};}});
 await queue.enqueue(target,msg('a'));await queue.pauseAll();await queue.tick();assert.equal((await queue.view(target)).paused,true);assert.equal(calls,0);
 await queue.pause(target,false);await queue.tick();assert.equal(calls,1);
});
test('dispatch error retains editable content; changing the message enables a deliberate retry',async t=>{
 let fail=true,calls=0;const {queue}=await setup(t,{dispatch:async()=>{calls++;if(fail)throw Object.assign(Error('invalid input'),{rejected:true});return {runId:'r'};}});
 await queue.enqueue(target,msg('a'));await queue.tick();await queue.tick();assert.equal(calls,1);assert.equal((await queue.view(target)).items[0].status,'attention');
 fail=false;await queue.update(target,'a',{revision:1,content:'fixed'});await queue.tick();assert.equal(calls,2);
});
test('child successor receives the next queued task and origin remains editable',async t=>{
 const agent={kind:'agent',runId:'old',taskId:'a'},next={kind:'agent',runId:'next',taskId:'b'},calls=[];
 const {queue}=await setup(t,{dispatch:async(t,item)=>{calls.push([t,item.content]);return {runId:'next',taskId:'b',target:next};}});
 await queue.enqueue(agent,msg('one'));await queue.enqueue(agent,msg('two'));await queue.tick();await queue.tick();await queue.tick();
 assert.deepEqual(calls.map(c=>c[0]),[agent,next]);assert.equal((await queue.view(agent)).key,(await queue.view(next)).key);
});
test('claimed message cannot be edited or deleted while dispatch is awaiting acknowledgement',async t=>{
 let release;const wait=new Promise(r=>release=r);const {queue}=await setup(t,{dispatch:async()=>{await wait;return {runId:'r'};}});
 await queue.enqueue(target,msg('a'));const tick=queue.tick();
 while((await queue.view(target)).items[0].status!=='dispatching')await new Promise(r=>setTimeout(r,1));
 await assert.rejects(queue.update(target,'a',{revision:1,content:'late'}),/已经开始发送/);await assert.rejects(queue.remove(target,'a'),/已经开始发送/);release();await tick;
});
test('invalid destination or content does not mutate durable queue',async t=>{
 const {queue,projectRoot}=await setup(t);
 await assert.rejects(queue.enqueue({kind:'node'},msg('a')),/明确/);await assert.rejects(queue.enqueue(target,msg('a','')),/消息或/);
 assert.deepEqual((await queue.view(target)).items,[]);await assert.rejects(readFile(path.join(projectRoot,'.task-tree-chat-queue.json')),e=>e.code==='ENOENT');
});

test('lost dispatch acknowledgement keeps the claimed payload immutable and probes the same id without duplicate execution',async t=>{
 let calls=0,executions=0;const receipts=new Map();const {queue}=await setup(t,{dispatch:async(_,item)=>{
  calls++;if(receipts.has(item.id))return receipts.get(item.id);
  executions++;receipts.set(item.id,{runId:'already-started'});throw Error('acknowledgement lost');
 }});
 await queue.enqueue(target,msg('a'));await queue.tick();assert.equal((await queue.view(target)).items[0].status,'dispatching');
 await assert.rejects(queue.update(target,'a',{content:'different',revision:1}),/已经开始发送/);
 await queue.tick();assert.equal(calls,2);assert.equal(executions,1);assert.equal((await queue.view(target)).items[0].receipt.runId,'already-started');
});
test('resuming a stopped queued execution can advance to the next saved message',async t=>{
 let stopped=false,calls=0;const {queue}=await setup(t,{inspect:async()=>({busy:false,stopped}),dispatch:async()=>{calls++;return {runId:String(calls)};}});
 await queue.enqueue(target,msg('a'));await queue.enqueue(target,msg('b'));await queue.tick();stopped=true;await queue.tick();
 assert.equal((await queue.view(target)).paused,true);await queue.pause(target,false);await queue.tick();await queue.tick();assert.equal(calls,2);
});

test('stopping a parent pauses its child queues, and stopping the service pauses every conversation durably',async t=>{
 const calls=[];const {queue,projectRoot}=await setup(t,{dispatch:async(_,item)=>{calls.push(item.id);return {runId:item.id};}});
 const child={kind:'agent',runId:'parent',taskId:'a'},other={kind:'agent',runId:'other',taskId:'b'};
 await queue.enqueue(child,msg('child'));await queue.enqueue(other,msg('other'));await queue.enqueue(target,msg('node'));
 await queue.pauseAgentRun('parent');assert.equal((await queue.view(child)).paused,true);assert.equal((await queue.view(other)).paused,false);
 await queue.pauseAll();await queue.tick();assert.deepEqual(calls,[]);
 const saved=JSON.parse(await readFile(path.join(projectRoot,'.task-tree-chat-queue.json'),'utf8'));assert.equal(saved.groups.every(g=>g.paused),true);
 await queue.pause(target,false);await queue.tick();assert.deepEqual(calls,['node']);
});


test('moving a pending message into the composer holds its FIFO slot until save or cancel',async t=>{
 const calls=[];const {queue}=await setup(t,{dispatch:async(_,item)=>{calls.push(item.content);return {runId:item.id};}});
 await queue.enqueue(target,msg('one'));await queue.enqueue(target,msg('two'));
 const editing=await queue.beginEdit(target,'one',1);assert.equal(editing.items[0].status,'editing');
 await queue.tick();assert.deepEqual(calls,[]);
 await queue.update(target,'one',{revision:editing.items[0].revision,content:'修改后的第一条'});await queue.tick();
 assert.deepEqual(calls,['修改后的第一条']);
 const second=(await queue.beginEdit(target,'two',1)).items[1];
 await queue.cancelEdit(target,'two',second.revision);assert.equal((await queue.view(target)).items[1].status,'queued');
});


test('a fresh send resumes a paused conversation; duplicate acknowledgement never revokes a later pause',async t=>{
 let calls=0;const {queue}=await setup(t,{inspect:async()=>({busy:false,stopped:true}),dispatch:async()=>{calls++;return {runId:'r'};}});
 await queue.enqueue(target,msg('old'));await queue.pauseAll();await queue.tick();assert.equal(calls,0);
 await queue.enqueue(target,msg('new'));assert.equal((await queue.view(target)).paused,false);
 await queue.tick();assert.equal(calls,1,'new explicit send authorizes FIFO continuation past the old stop');
 await queue.pause(target);await queue.enqueue(target,msg('new'));assert.equal((await queue.view(target)).paused,true,'lost-ack retry is not fresh authorization');
});

test('one slow dispatch cannot block independent conversations or exceed five dispatch owners',async t=>{
 let release;const held=new Promise(r=>release=r),calls=[];let active=0,peak=0;
 t.after(()=>release());
 const {queue}=await setup(t,{dispatch:async(_,item)=>{calls.push(item.id);active++;peak=Math.max(peak,active);try{if(item.id==='slow')await held;return {runId:item.id};}finally{active--;}}});
 await queue.enqueue(target,msg('slow'));const pending=queue.tick();
 while(!calls.length)await new Promise(r=>setTimeout(r,1));
 for(let i=0;i<8;i++)await queue.enqueue({...target,nodeId:'N'+i},msg('fast'+i));
 for(let i=0;i<6;i++)await queue.tick();
 const completedBeforeRelease=calls.filter(id=>id!=='slow').length;
 release();await pending;
 assert.equal(completedBeforeRelease,8,'new conversations must advance without waiting for the slow acknowledgement');assert.ok(peak<=5);
});

test('queue close cancels in-flight transport, retaining its immutable message for reconciliation',async t=>{
 let started;const ready=new Promise(r=>started=r);
 const {queue}=await setup(t,{dispatch:async(_,item,origin,signal)=>{started();await new Promise((resolve,reject)=>signal?.addEventListener('abort',()=>reject(signal.reason),{once:true}));}});
 await queue.enqueue(target,msg('claimed'));const pending=queue.tick();await ready;
 const closed=queue.close();const outcome=await Promise.race([closed.then(()=>true),new Promise(r=>setTimeout(()=>r(false),100))]);
 assert.equal(outcome,true,'shutdown must abort an outstanding dispatch');await pending;
 assert.equal((await queue.view(target)).items[0].status,'dispatching');
});

test('send now after pause promotes the selected instruction, preserves attachments and wakes dispatch',async t=>{
 const calls=[];let stopped=false;
 const {queue}=await setup(t,{inspect:async()=>({busy:false,stopped}),dispatch:async(_,item)=>{calls.push(item);stopped=false;return {runId:item.id};}});
 await queue.enqueue(target,msg('old'));await queue.tick();stopped=true;
 await queue.enqueue(target,msg('next'));await queue.enqueue(target,{...msg('selected'),attachments:['attachment-1']});await queue.pause(target);
 const updated=await queue.sendNow(target,'selected',1);
 assert.equal(updated.paused,false);assert.deepEqual(updated.items.map(i=>i.id),['old','selected','next']);
 await queue.tick();await queue.tick();
 assert.deepEqual(calls.map(i=>i.id),['old','selected']);assert.deepEqual(calls[1].attachments,['attachment-1']);
 assert.deepEqual((await queue.view(target)).items.map(i=>i.id),['selected','next']);
 await assert.rejects(queue.sendNow(target,'selected',1),/开始|状态|变化/);
});
test('send now cannot bypass stopping, edit locks, or another claimed instruction',async t=>{
 let busy=true;const calls=[];
 const {queue}=await setup(t,{inspect:async()=>({busy}),dispatch:async(_,item)=>{calls.push(item.id);return {runId:item.id};}});
 await queue.enqueue(target,msg('one'));await queue.enqueue(target,msg('two'));await queue.pause(target);
 await queue.beginEdit(target,'two',1);
 await assert.rejects(queue.sendNow(target,'two',2),/编辑/);
 await assert.rejects(queue.sendNow(target,'one',0),/修改|变化/);
 await queue.cancelEdit(target,'two',2);await queue.sendNow(target,'one',1);await queue.tick();assert.deepEqual(calls,[]);
 busy=false;await queue.tick();assert.deepEqual(calls,['one']);
});
test('paused child can send a selected saved instruction without creating a new message ID',async t=>{
 const child={kind:'agent',runId:'run',taskId:'a'},calls=[];
 const {queue}=await setup(t,{inspect:async()=>({busy:false,stopped:true}),dispatch:async(_,item)=>{calls.push(item.id);return {runId:'run',target:child};}});
 await queue.enqueue(child,msg('a'));await queue.enqueue(child,msg('b'));await queue.pause(child);
 await queue.sendNow(child,'b',1);await queue.tick();assert.deepEqual(calls,['b']);
 assert.deepEqual((await queue.view(child)).items.map(i=>i.id),['a']);
});

test('send now wakes a paused queue without waiting for a long poll interval',async t=>{
 let busy=true,delivered;const done=new Promise(resolve=>delivered=resolve);
 const {queue}=await setup(t,{intervalMs:60000,inspect:async()=>({busy}),dispatch:async()=>{delivered();return {runId:'woken'};}});
 queue.start();await queue.enqueue(target,msg('saved'));await queue.pause(target);busy=false;
 await queue.sendNow(target,'saved',1);
 assert.equal(await Promise.race([done.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),500))]),true);
});
