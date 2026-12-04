import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createPeerMailbox} from './peer-mailbox.js';
import {buildWorkerPrompt} from './codex-coordinator.js';
import {stageDependencyInventories} from './worker-delivery-context.js';

const fixture=()=>({jobs:[
 {taskId:'identity',status:'running',parentTaskId:'backend',instruction:'身份',writeSet:[],deliverables:[{path:'identity.js'}]},
 {taskId:'domain',status:'running',parentTaskId:'backend',instruction:'领域',writeSet:[]},
 {taskId:'backend',status:'completed',instruction:'后端',writeSet:[]}
],peerMessages:[],userMessages:[]});
const split=run=>{
 Object.assign(run.jobs[1],{status:'completed',splitChildren:['guard','create']});
 run.jobs.push(...['guard','create'].map(taskId=>({taskId,parentTaskId:'domain',status:'running',writeSet:[],instruction:taskId})));
};
const send=mailbox=>mailbox.exchange('identity',{resume:'继续身份实现',notices:[{toTaskId:'domain',key:'access',content:'项目成员可进入；创建另需system:create。',evidence:'identity.test.js'}]});
const items=messages=>messages.flatMap(message=>JSON.parse(message.content.split('\n')[1]));

test('a split child inherits already delivered interface decisions once, without changing the original receipt',async()=>{
 const run=fixture(),mailbox=createPeerMailbox(run);await send(mailbox);await mailbox.drain('domain');
 split(run);const original=JSON.stringify(run.peerMessages[0]);
 for(const id of ['guard','create']){
  const received=items(await mailbox.drain(id));
  assert.equal(received.length,1);assert.equal(received[0].kind,'inherited-notice');
  assert.equal(received[0].fromTaskId,'identity');assert.equal(received[0].inheritedFromTaskId,'domain');
  assert.match(received[0].content,/项目成员可进入/);
  assert.deepEqual(await createPeerMailbox(JSON.parse(JSON.stringify(run))).drain(id),[]);
 }
 assert.equal(JSON.stringify(run.peerMessages[0]),original,'inherit context, never retarget/answer the old message');
 assert.deepEqual(await mailbox.drain('identity'),[]);
});

test('failed persistence of inherited and direct context retries both once, including concurrent drains',async()=>{
 const run=fixture();let fail=false;
 const mailbox=createPeerMailbox(run,{persist:async()=>{if(fail)throw Error('disk unavailable');}});
 await send(mailbox);await mailbox.drain('domain');split(run);
 await mailbox.exchange('identity',{resume:'继续',notices:[{toTaskId:'guard',key:'enabled',content:'禁用成员不能进入'}]});
 fail=true;
 await assert.rejects(mailbox.drain('guard'),/disk unavailable/);
 assert.equal(run.peerMessages[1].deliveredAt,undefined);
 assert.equal(run.jobs.find(job=>job.taskId==='guard').inheritedPeerMessageIds,undefined);
 fail=false;
 const delivered=await Promise.all([mailbox.drain('guard'),mailbox.drain('guard')]);
 assert.deepEqual(delivered.map(messages=>messages.length),[1,0]);
 assert.deepEqual(items(delivered[0]).map(message=>message.kind),['inherited-notice','notice']);
 assert.deepEqual(await mailbox.drain('guard'),[]);
});

test('parent consultations are not inherited as child assignments or synthesized answers',async()=>{
 const run=fixture(),mailbox=createPeerMailbox(run);
 await mailbox.exchange('identity',{resume:'继续',questions:[{toTaskId:'domain',question:'请修改身份模块'}]});
 await mailbox.drain('domain');split(run);
 assert.deepEqual(await mailbox.drain('guard'),[]);
});

test('children inherit answers their parent actually consumed, not unanswered or unread consultations',async()=>{
 const run=fixture(),mailbox=createPeerMailbox(run);
 const posted=await mailbox.exchange('domain',{resume:'实现守卫',questions:[{toTaskId:'identity',question:'谁能进入？'}]});
 await mailbox.drain('identity');
 await mailbox.exchange('identity',{resume:'继续',answers:[{requestId:posted.receipts[0].requestId,answer:'有域内项目岗位也能进入',evidence:'identity.js'}]});
 split(run);assert.deepEqual(await mailbox.drain('guard'),[],'an unread reply was not in the parent context');
 // Receive the answer in the parent as though it arrived just before delegation.
 run.jobs[1].status='running';delete run.jobs[1].splitChildren;
 await mailbox.drain('domain');split(run);
 const inherited=items(await mailbox.drain('guard'));
 assert.equal(inherited[0].kind,'inherited-answer');assert.match(inherited[0].content,/项目岗位/);
 assert.deepEqual(await mailbox.drain('guard'),[]);
});

test('recursive worker can locate its ancestor sibling without seeing unrelated descendant instructions',()=>{
 const run=fixture();split(run);
 run.jobs.push({taskId:'unrelated',parentTaskId:'elsewhere',title:'无关秘密题目',instruction:'不应复制'});
 const prompt=buildWorkerPrompt(run.jobs.find(j=>j.taskId==='guard'),'',run.jobs,run);
 assert.match(prompt,/identity（/,'identity owns the shared boundary even after domain recursively split');
 assert.doesNotMatch(prompt,/无关秘密题目|不应复制/);
});

test('dependency inventory preserves actual upstream checks and relevant interface notices without executing anything',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'peer-handoff-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const run=fixture(),mailbox=createPeerMailbox(run);await send(mailbox);await mailbox.drain('domain');split(run);
 const identity=run.jobs[0];Object.assign(identity,{status:'completed',appliedFiles:['identity.js'],verificationReceipt:[{id:'identity',ok:true,exitCode:0,stdoutPath:'identity-test.log'}]});
 const job=run.jobs.find(j=>j.taskId==='guard');job.dependsOn=['identity'];
 const inventories=await stageDependencyInventories(root,run,job);
 const saved=JSON.parse(await readFile(inventories.identity.path,'utf8'));
 assert.equal(saved.verificationReceipt[0].ok,true);
 assert.match(saved.interfaceNotices[0].content,/项目成员可进入/);
});
