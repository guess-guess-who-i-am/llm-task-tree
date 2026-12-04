import test from 'node:test';
import assert from 'node:assert/strict';
import {createPeerMailbox,PEER_EXCHANGE_TOOL,refreshPeerCommunication} from './peer-mailbox.js';
import {validateToolArguments} from './tool-arguments.js';

const fixture=()=>({status:'running',jobs:[
  {taskId:'a',status:'running',instruction:'实现A'},
  {taskId:'b',status:'running',instruction:'实现B'}
]});

const notice=()=>({toTaskId:'b',key:'interface-v2',content:'字段改为id；消费端按此接入',evidence:'docs/contract.md'});

test('late handoff cannot claim delivery to a completed integration owner',async()=>{
 const run=fixture();run.jobs[1].status='completed';run.jobs[1].output='入口骨架已准备';
 const box=createPeerMailbox(run);
 const result=await box.exchange('a',{resume:'交付晚到数据并确认接入',notices:[notice()]});
 assert.equal(result.receipts[0].status,'unavailable');
 assert.match(result.note,/未送达/);
 assert.doesNotMatch(result.note,/通知送达即完成/);
 assert.match(result.receipts[0].note,/agent_message/);
 assert.equal((await box.drain('b')).length,0,'a finished owner is not silently awakened by a notice');
});

test('an answers-only exchange distinguishes a downstream waiting for this delivery from a failed handoff',async()=>{
  const run=fixture();
  Object.assign(run.jobs[1],{status:'queued',dependsOn:['a']});
  run.jobs.push({taskId:'independent',status:'queued',dependsOn:[]});
  const box=createPeerMailbox(run);
  const [inquiry]=await box.sendCoordination([{taskId:'a',key:'handoff',content:'确认当前交付'}]);
  const result=await box.exchange('a',{resume:'收尾交付',answers:[{requestId:inquiry.id,answer:'业务文件已保留'}]});
  assert.deepEqual(result.receipts,[]);
  assert.match(result.note,/b.*等待本分支合入/);
  assert.match(result.note,/无需等待下游/);
  assert.doesNotMatch(result.note,/independent/);
  assert.equal(run.peerMessages[0].status,'answered');
});

test('unchanged communication reads preserve frozen receipts and change time',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const run=fixture();run.status='accepted';run.jobs.forEach(job=>job.status='completed');
  refreshPeerCommunication(run);
  const frozen=JSON.stringify(run.jobs),summary=run.jobs[0].communication;
  t.mock.timers.tick(1000);refreshPeerCommunication(run);
  assert.equal(JSON.stringify(run.jobs),frozen);
  assert.equal(run.jobs[0].communication,summary);
});

test('communication change time advances for recovery changes but stays fixed on repeated reads',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const run=fixture(),box=createPeerMailbox(run);
  await box.exchange('a',{resume:'继续A',notices:[notice()]});
  const before=run.jobs[0].communication;
  Object.assign(run.jobs[1],{status:'blocked',failure:{code:'DEPENDENCY_BLOCKED'},acceptingGuidance:false});
  t.mock.timers.tick(1000);refreshPeerCommunication(run);
  assert.equal(run.jobs[0].communication.waitingForRecovery,1);
  assert.notEqual(run.jobs[0].communication.at,before.at);
  const blocked=run.jobs[0].communication;
  t.mock.timers.tick(1000);refreshPeerCommunication(run);
  assert.equal(run.jobs[0].communication,blocked);
  Object.assign(run.jobs[1],{status:'running',acceptingGuidance:true});
  t.mock.timers.tick(1000);refreshPeerCommunication(run);
  assert.equal(run.jobs[0].communication.waitingForBoundary,1);
  assert.notEqual(run.jobs[0].communication.at,blocked.at);
});

test('dependency-blocked queued mail survives sender drain and restart with recovery vs boundary receipts',async()=>{
  const run=fixture(),mailbox=createPeerMailbox(run);
  const sent=await mailbox.exchange('a',{resume:'继续A',notices:[notice()]});
  Object.assign(run.jobs[1],{status:'blocked',failure:{code:'DEPENDENCY_BLOCKED'},acceptingGuidance:false});
  assert.deepEqual(await mailbox.drain('a'),[]);
  assert.equal(run.peerMessages[0].status,'queued');
  assert.equal(run.peerMessages[0].waitReason,'target-recovery');
  assert.equal(run.peerMessages[0].targetStatus,'blocked');
  assert.equal(run.jobs[0].communication.waitingForRecovery,1);
  assert.match(run.jobs[0].communication.label,/等待目标恢复/);
  const restored=JSON.parse(JSON.stringify(run));Object.assign(restored.jobs[1],{status:'running',acceptingGuidance:true});
  const box=createPeerMailbox(restored);await box.drain('a');
  assert.equal(restored.peerMessages[0].waitReason,'delivery-boundary');
  assert.equal(restored.jobs[0].communication.waitingForBoundary,1);
  assert.equal((await box.drain('b')).length,1);
  assert.equal(restored.peerMessages[0].id,sent.receipts[0].requestId);
  assert.equal(restored.peerMessages[0].waitReason,undefined);
  assert.deepEqual(await box.drain('b'),[]);
});

test('new questions to a recoverable blocked peer queue while terminal blocked peers remain unavailable',async()=>{
  const run=fixture();Object.assign(run.jobs[1],{status:'blocked',failure:{code:'DEPENDENCY_BLOCKED'},acceptingGuidance:false});
  const box=createPeerMailbox(run);
  const result=await box.exchange('a',{resume:'继续A',questions:[{toTaskId:'b',question:'消费合同？'}]});
  assert.equal(result.receipts[0].status,'queued');assert.equal(result.receipts[0].waitReason,'target-recovery');
  assert.deepEqual(await box.drain('b'),[],'blocked task is not a model delivery boundary');
  run.jobs[1].failure={code:'USER_INPUT_REQUIRED'};
  assert.match((await box.drain('a'))[0].content,/unavailable/);
  assert.equal(run.peerMessages[0].status,'unavailable');
});

test('provider recovery metadata waits only before the next execution boundary and does not poison resumed mail',async()=>{
  const run=fixture();Object.assign(run.jobs[1],{status:'queued',failure:{providerFailureKind:'availability',retryAt:Date.now()+1000},acceptingGuidance:false});
  const box=createPeerMailbox(run);
  const receipt=(await box.exchange('a',{resume:'继续A',notices:[notice()]})).receipts[0];
  assert.equal(receipt.status,'queued');assert.equal(receipt.waitReason,'target-recovery');
  Object.assign(run.jobs[1],{status:'running',acceptingGuidance:true});await box.drain('a');
  assert.equal(run.peerMessages[0].waitReason,'delivery-boundary');
  assert.equal((await box.drain('b')).length,1);
});

const splitConsumers=run=>{
  Object.assign(run.jobs[1],{status:'split',splitChildren:['consumer','other']});
  run.jobs.push(
    {taskId:'consumer',parentTaskId:'b',status:'running',inputPaths:['src/contract.js'],instruction:'消费接口并测试'},
    {taskId:'other',parentTaskId:'b',status:'running',inputPaths:['src/styles.css'],instruction:'独立样式检查'});
};

test('artifact notices follow one declared split consumer and remain idempotent after restart',async()=>{
  const run=fixture();splitConsumers(run);
  let saved;
  const mailbox=createPeerMailbox(run,{persist:async state=>{saved=JSON.stringify(state);}});
  const args={resume:'继续A',notices:[{...notice(),artifactPaths:['src/contract.js']}]};
  const sent=await mailbox.exchange('a',args);
  assert.equal(sent.receipts[0].status,'queued');
  assert.equal(sent.receipts[0].routedToTaskId,'consumer');
  assert.equal(run.peerMessages[0].requestedToTaskId,'b');
  assert.deepEqual(await mailbox.drain('other'),[],'do not broadcast to a sibling');
  const items=JSON.parse((await mailbox.drain('consumer'))[0].content.split('\n')[1]);
  assert.equal(items[0].kind,'notice');assert.equal(items[0].content,notice().content);
  assert.deepEqual(items[0].artifactPaths,['src/contract.js']);
  const restored=JSON.parse(saved),restarted=createPeerMailbox(restored);
  const retry=await restarted.exchange('a',args);
  assert.equal(retry.receipts[0].requestId,sent.receipts[0].requestId);
  assert.equal(restored.peerMessages.length,1);
  assert.deepEqual(await restarted.drain('consumer'),[],'durable delivery cannot repeat');
  const before=JSON.stringify(restored);
  await assert.rejects(restarted.exchange('a',{...args,notices:[{...args.notices[0],artifactPaths:['src/styles.css']}]}),/通知key.*不同内容/);
  assert.equal(JSON.stringify(restored),before,'rerouted idempotency keys cannot silently target a different artifact');
});

test('a notice queued before split reaches its declared consumer without another model send',async()=>{
  const run=fixture(),mailbox=createPeerMailbox(run);
  await mailbox.exchange('a',{resume:'继续A',notices:[{...notice(),artifactPaths:['src/contract.js']}]});
  splitConsumers(run);
  assert.deepEqual(await mailbox.drain('a'),[],'a unique contract is not a failed delivery while receiver has not drained yet');
  assert.equal((await mailbox.drain('consumer')).length,1);
  assert.equal(run.peerMessages[0].status,'delivered');
  assert.equal(run.peerMessages[0].toTaskId,'consumer');
  assert.deepEqual(await mailbox.drain('a'),[],'sender need not reroute the same notice');
});

test('ambiguous, partial, malformed and prose-only notice targets never route to descendants',async()=>{
  for(const artifactPaths of [undefined,['src/contract.js','src/styles.css'],['src/unknown.js']]){
    const run=fixture();splitConsumers(run);
    const mailbox=createPeerMailbox(run);
    const sent=await mailbox.exchange('a',{resume:'继续A',notices:[{...notice(),...(artifactPaths?{artifactPaths}:{})}]});
    assert.equal(sent.receipts[0].status,'unavailable');
    assert.deepEqual(await mailbox.drain('consumer'),[]);
    assert.deepEqual(await mailbox.drain('other'),[]);
  }
  const run=fixture();splitConsumers(run);run.jobs[3].inputPaths=['src/contract.js'];
  const mailbox=createPeerMailbox(run);
  const sent=await mailbox.exchange('a',{resume:'继续A',notices:[{...notice(),artifactPaths:['src/contract.js']}]});
  assert.equal(sent.receipts[0].status,'unavailable','multiple consumers require explicit address');
  for(const artifactPaths of [['../src/contract.js'],['/src/contract.js'],['src/*.js'],[]]){
    await assert.rejects(mailbox.exchange('a',{resume:'继续A',notices:[{...notice(),key:JSON.stringify(artifactPaths),artifactPaths}]}));
  }
});

test('failed durable reroute and delivery rolls back route fields and retries the original notice',async()=>{
  const run=fixture();let fail=false;
  const mailbox=createPeerMailbox(run,{persist:async()=>{if(fail)throw new Error('disk unavailable');}});
  await mailbox.exchange('a',{resume:'继续A',notices:[{...notice(),artifactPaths:['src/contract.js']}]});
  splitConsumers(run);fail=true;
  await assert.rejects(mailbox.drain('consumer'),/disk unavailable/);
  assert.equal(run.peerMessages[0].toTaskId,'b');
  assert.equal(run.peerMessages[0].requestedToTaskId,undefined);
  assert.equal(run.peerMessages[0].status,'queued');
  assert.equal(run.peerMessages[0].deliveredAt,undefined);
  fail=false;
  assert.equal((await mailbox.drain('consumer')).length,1);
  assert.deepEqual(await mailbox.drain('consumer'),[]);
});

test('recursive and late-completed split topology routes once; incomplete or cyclic graphs do not guess',async()=>{
  const run=fixture();splitConsumers(run);
  Object.assign(run.jobs[2],{status:'split',splitChildren:['leaf']});
  run.jobs.push({taskId:'leaf',parentTaskId:'consumer',status:'running',inputPaths:['src/contract.js']});
  const mailbox=createPeerMailbox(run);
  await mailbox.exchange('a',{resume:'继续A',notices:[{...notice(),artifactPaths:['src/contract.js']}]});
  assert.equal(run.peerMessages[0].toTaskId,'leaf');
  assert.equal((await mailbox.drain('leaf')).length,1);
  assert.deepEqual(await mailbox.drain('consumer'),[]);
  for(const malformed of ['missing','b']){
    const next=fixture();splitConsumers(next);next.jobs[1].splitChildren.push(malformed);
    const box=createPeerMailbox(next);
    const sent=await box.exchange('a',{resume:'继续A',notices:[{...notice(),artifactPaths:['src/contract.js']}]});
    assert.equal(sent.receipts[0].status,'unavailable');
    assert.deepEqual(await box.drain('consumer'),[]);
    next.jobs[1].splitChildren.pop();
    assert.equal((await box.drain('consumer')).length,1,'a durable unavailable notice can follow the completed ownership graph');
  }
});

test('sender drain cannot overwrite an in-flight recipient reroute when its durable delivery fails',async()=>{
  const run=fixture();let release,started;
  const blocked=new Promise(resolve=>{started=resolve;});
  let fail=false;
  const mailbox=createPeerMailbox(run,{persist:async()=>{
    if(fail){started();await new Promise(resolve=>{release=resolve;});throw new Error('disk unavailable');}
  }});
  await mailbox.exchange('a',{resume:'继续A',notices:[{...notice(),artifactPaths:['src/contract.js']}]});
  splitConsumers(run);fail=true;
  const receiving=mailbox.drain('consumer');await blocked;
  assert.deepEqual(await mailbox.drain('a'),[]);
  release();await assert.rejects(receiving,/disk unavailable/);
  assert.equal(run.peerMessages[0].toTaskId,'b');
  assert.equal(run.peerMessages[0].status,'queued');
  fail=false;
  assert.equal((await mailbox.drain('consumer')).length,1);
});

test('notices have their own schema and deliver once without creating consultation or reply waits',async()=>{
  const run=fixture(),events=[];let saved;
  const mailbox=createPeerMailbox(run,{persist:async state=>{saved=JSON.stringify(state);},onEvent:type=>events.push(type)});
  const args={resume:'接口已定，继续A测试',notices:[notice()]};
  validateToolArguments(PEER_EXCHANGE_TOOL.function.parameters,args);
  const posted=await mailbox.exchange('a',args);
  assert.equal(posted.receipts[0].kind,'notice');assert.equal(posted.receipts[0].status,'queued');
  assert.equal(run.jobs[0].communication.waitingForReply,0);
  assert.equal(run.jobs[1].communication.pendingIncoming,0);
  assert.doesNotMatch(run.jobs[0].communication.label,/回复|咨询/);
  assert.doesNotMatch(run.jobs[1].communication.label,/回复|咨询/);
  const received=await mailbox.drain('b');
  const items=JSON.parse(received[0].content.split('\n')[1]);
  assert.equal(items[0].kind,'notice');assert.equal(items[0].content,notice().content);
  assert.equal(items[0].evidence,notice().evidence);
  assert.match(received[0].content,/notice.*无需答复/);
  assert.equal(run.peerMessages[0].status,'delivered');
  assert.equal(run.jobs[1].communication.received,1);
  assert.equal(run.jobs[1].communication.pendingIncoming,0);
  assert.deepEqual(await createPeerMailbox(JSON.parse(saved)).drain('b'),[],'receipt survives restart');
  run.jobs[1].status='completed';
  assert.deepEqual(await mailbox.drain('a'),[],'delivered notice stays complete when receiver later ends');
  assert.equal(events.filter(type=>type==='peer_delivered').length,1);
  await assert.rejects(mailbox.exchange('b',{resume:'继续B',answers:[{requestId:posted.receipts[0].requestId,answer:'已阅'}]}),/通知.*无需答复/);
});

test('notice retries are idempotent across restart and conflicting batches are rejected before any mutation',async()=>{
  const run=fixture();let mailbox=createPeerMailbox(run);
  const args={resume:'继续A',notices:[notice()]};
  const first=await mailbox.exchange('a',args);
  const restored=JSON.parse(JSON.stringify(run));mailbox=createPeerMailbox(restored);
  assert.equal((await mailbox.exchange('a',args)).receipts[0].requestId,first.receipts[0].requestId);
  assert.equal(restored.peerMessages.length,1);
  for(const notices of [
    [{...notice(),key:'fresh'}, {...notice(),content:'变更字段为other'}],
    [{...notice(),key:'fresh'}, {...notice(),evidence:'different.md'}],
    [{...notice(),key:'fresh',content:'决定一'}, {...notice(),key:'fresh',content:'决定二'}]
  ]){
    const before=JSON.stringify(restored);
    await assert.rejects(mailbox.exchange('a',{resume:'不得覆盖检查点',questions:[{toTaskId:'b',question:'也不得入队'}],notices}),/通知key.*不同内容/);
    assert.equal(JSON.stringify(restored),before,'all messages and checkpoint remain untouched');
  }
});

test('invalid notice contracts and invalid peers reject the whole mixed exchange',async()=>{
  for(const bad of [
    {toTaskId:'b',content:'missing key'}, {...notice(),content:''}, {...notice(),key:'   '},
    {...notice(),unknown:true}, {...notice(),toTaskId:'missing'}, {...notice(),toTaskId:'a'}
  ]){
    const run=fixture(),mailbox=createPeerMailbox(run),before=JSON.stringify(run);
    await assert.rejects(mailbox.exchange('a',{resume:'不可保存',questions:[{toTaskId:'b',question:'不可入队'}],notices:[bad]}));
    assert.equal(JSON.stringify(run),before);
  }
});

test('notice unavailability is explicit before and after sending and never described as a consultation',async()=>{
  for(const afterSend of [false,true]){
    const run=fixture(),mailbox=createPeerMailbox(run);
    if(!afterSend)run.jobs[1].status='completed';
    const result=await mailbox.exchange('a',{resume:'继续A',notices:[notice()]});
    if(afterSend){run.jobs[1].status='completed';assert.match((await mailbox.drain('a'))[0].content,/unavailable/);}
    else assert.equal(result.receipts[0].status,'unavailable');
    assert.equal(run.peerMessages[0].status,'unavailable');
    assert.equal(run.jobs[0].communication.waitingForReply,0);
    assert.equal(run.jobs[1].communication.pendingIncoming,0);
    assert.doesNotMatch(run.jobs[0].communication.label,/回复|咨询/);
    assert.deepEqual(await mailbox.drain('b'),[]);
  }
});

test('consultation and notice keys are independent; mixed batches retain real reply semantics',async()=>{
  const run=fixture(),mailbox=createPeerMailbox(run);
  const sent=await mailbox.exchange('a',{resume:'继续A',questions:[{toTaskId:'b',key:'interface-v2',question:'失败约定？'}],notices:[notice()]});
  assert.equal(run.peerMessages.length,2);
  assert.equal(run.jobs[0].communication.waitingForReply,1);
  assert.equal(run.jobs[1].communication.pendingIncoming,1);
  const items=JSON.parse((await mailbox.drain('b'))[0].content.split('\n')[1]);
  assert.deepEqual(items.map(item=>item.kind),['question','notice']);
  await mailbox.exchange('b',{resume:'继续B',answers:[{requestId:sent.receipts[0].requestId,answer:'失败返回error'}]});
  assert.match((await mailbox.drain('a'))[0].content,/失败返回error/);
  assert.equal(run.jobs[0].communication.waitingForReply,0);
  assert.equal(run.jobs[0].communication.answersReceived,1);
});

test('failed notice delivery can retry durably, and retrying a queued notice observes an ended receiver',async()=>{
  const run=fixture();let fail=false;
  const mailbox=createPeerMailbox(run,{persist:async()=>{if(fail)throw new Error('disk unavailable');}});
  const args={resume:'继续A',notices:[notice()]};
  await mailbox.exchange('a',args);fail=true;
  await assert.rejects(mailbox.drain('b'),/disk unavailable/);
  assert.equal(run.peerMessages[0].status,'queued');assert.equal(run.peerMessages[0].deliveredAt,undefined);
  fail=false;assert.equal((await mailbox.drain('b')).length,1);
  await mailbox.exchange('a',{...args,notices:[{...notice(),key:'later'}]});
  run.jobs[1].status='completed';
  const retry=await mailbox.exchange('a',{...args,notices:[{...notice(),key:'later'}]});
  assert.equal(retry.receipts[0].status,'unavailable');
  assert.equal(run.peerMessages.length,2);
});

test('split parent returns only registered active leaf addresses with output indexes, never forwards mail',async()=>{
  const run=fixture();Object.assign(run.jobs[1],{status:'split',splitChildren:['middle','done','unknown']});
  run.jobs.push(
    {taskId:'middle',title:'中间拆分',status:'split',splitChildren:['leaf','finalizing','b']},
    {taskId:'leaf',title:'接口实现',status:'running',deliverables:[{path:'src/contract.js',mode:'update'}],instruction:'完整任务不应复制',output:'长报告不应复制'},
    {taskId:'finalizing',title:'正在整合',status:'running',acceptingGuidance:false},
    {taskId:'done',title:'已完成',status:'completed'},
    {taskId:'orphan',title:'未登记',status:'running',parentTaskId:'b'});
  const mailbox=createPeerMailbox(run);
  const result=await mailbox.exchange('a',{resume:'继续A',questions:[{toTaskId:'b',question:'接口？'}],notices:[notice()]});
  for(const receipt of result.receipts){
    assert.equal(receipt.status,'unavailable');
    assert.deepEqual(receipt.activeDescendants,[{taskId:'leaf',title:'接口实现',outputs:['src/contract.js']}]);
    assert.match(receipt.note,/显式.*定向/);
  }
  assert.equal(run.peerMessages.length,2);
  assert.ok(run.peerMessages.every(message=>message.toTaskId==='b'));
  assert.deepEqual(await mailbox.drain('leaf'),[],'no implicit forwarding');
  assert.ok(!JSON.stringify(result).includes('长报告不应复制'));
});

test('restart preserves question and coordination delivery receipts without reinjecting pending consultations',async()=>{
  const run=fixture();let saved;
  const persist=async state=>{saved=JSON.stringify(state);};
  const mailbox=createPeerMailbox(run,{persist});
  await mailbox.exchange('a',{resume:'继续A缓存测试',questions:[{toTaskId:'b',question:'接口字段？'}]});
  await mailbox.sendCoordination([{taskId:'b',key:'independent-work',content:'先完成不依赖接口的测试'}]);
  assert.equal((await mailbox.drain('b')).length,1);
  const restored=JSON.parse(saved),events=[];
  const restarted=createPeerMailbox(restored,{onEvent:type=>events.push(type)});
  assert.deepEqual(await restarted.drain('b'),[],'persisted delivery must not be injected again');
  assert.equal(restored.jobs[1].communication.pendingIncoming,2,'unanswered consultations remain visible');
  assert.deepEqual(events,[],'restart must not publish duplicate delivery events');
  await restarted.exchange('b',{resume:'继续B',answers:[{requestId:restored.peerMessages[0].id,answer:'字段为id'}]});
  assert.match((await restarted.drain('a'))[0].content,/字段为id/,'a delivered question remains answerable');
});

test('restart preserves consumed answers but still delivers answers and questions not yet received',async()=>{
  const run=fixture();let saved;
  const persist=async state=>{saved=JSON.stringify(state);};
  let mailbox=createPeerMailbox(run,{persist});
  const posted=await mailbox.exchange('a',{resume:'A继续验证',questions:[{toTaskId:'b',question:'接口字段？'}]});
  await mailbox.drain('b');
  await mailbox.exchange('b',{resume:'B继续验证',answers:[{requestId:posted.receipts[0].requestId,answer:'字段为id'}]});
  const restored=JSON.parse(saved);
  mailbox=createPeerMailbox(restored,{persist});
  assert.match((await mailbox.drain('a'))[0].content,/字段为id/,'an unreceived answer survives restart');
  mailbox=createPeerMailbox(JSON.parse(saved));
  assert.deepEqual(await mailbox.drain('a'),[],'a consumed answer must not be injected after another restart');
  await mailbox.exchange('b',{resume:'B继续独立任务',questions:[{toTaskId:'a',question:'缓存是否完成？'}]});
  assert.match((await mailbox.drain('a'))[0].content,/缓存是否完成/,'new mail still arrives');
});

test('failed durable delivery retries both questions and answers without losing resume or claiming delivery',async()=>{
  const run=fixture();let fail=false;
  const events=[];
  const mailbox=createPeerMailbox(run,{persist:async()=>{if(fail)throw new Error('disk unavailable');},onEvent:(type,detail)=>events.push({type,...detail})});
  const posted=await mailbox.exchange('a',{resume:'A已完成映射，继续缓存测试',questions:[{toTaskId:'b',question:'字段和错误约定是什么？'}]});
  fail=true;
  await assert.rejects(mailbox.drain('b'),/disk unavailable/);
  assert.equal(run.peerMessages[0].deliveredAt,undefined);
  assert.ok(!events.some(event=>event.type==='peer_delivered'));
  fail=false;
  const questions=await mailbox.drain('b');
  assert.equal(questions.length,1);assert.match(questions[0].content,/字段和错误/);
  assert.equal(run.peerMessages[0].status,'delivered');
  await mailbox.exchange('b',{resume:'B继续序列化实现',answers:[{requestId:posted.receipts[0].requestId,answer:'id，失败返回error'}]});
  fail=true;await assert.rejects(mailbox.drain('a'),/disk unavailable/);
  assert.equal(run.peerMessages[0].answerReceivedAt,undefined);
  fail=false;
  const answers=await mailbox.drain('a');
  assert.match(answers[0].content,/A已完成映射/);assert.match(answers[0].content,/失败返回error/);
  assert.deepEqual(await mailbox.drain('a'),[]);
  assert.equal(events.filter(event=>event.type==='peer_delivered').length,1);
  assert.equal(events.filter(event=>event.type==='peer_answer_received').length,1);
});

test('already-ended peer returns saved evidence honestly, never remains a queued live consultation',async()=>{
  const run=fixture();run.jobs[1].status='completed';run.jobs[1].output='B已保存：字段id';
  const mailbox=createPeerMailbox(run);
  const result=await mailbox.exchange('a',{resume:'继续A',questions:[{toTaskId:'b',question:'字段是什么？'}]});
  assert.equal(result.receipts[0].peerStatus,'completed');
  assert.equal(result.receipts[0].peerOutput,'B已保存：字段id');
  assert.equal(result.receipts[0].status,'unavailable');
  assert.equal(run.jobs[0].communication.waitingForReply,0);
  assert.match(run.jobs[0].communication.label,/无法实时回复/);
  assert.deepEqual(await mailbox.drain('b'),[]);
});

test('batch consultation is visible at request boundaries, with separate pending incoming and outgoing counts',async()=>{
  const run=fixture();const mailbox=createPeerMailbox(run);
  const posted=await mailbox.exchange('a',{resume:'继续A测试',questions:[{toTaskId:'b',key:'contract',question:'字段和异常？'}]});
  assert.equal(run.jobs[0].communication.waitingForReply,1);
  assert.equal(run.jobs[1].communication.pendingIncoming,1);
  await mailbox.drain('b');
  assert.match(run.jobs[1].communication.label,/待回复 1/);
  await mailbox.exchange('b',{resume:'继续B测试',answers:[{requestId:posted.receipts[0].requestId,answer:'id/error'}]});
  await mailbox.drain('a');
  assert.equal(run.jobs[0].communication.waitingForReply,0);
  assert.equal(run.jobs[0].communication.answersReceived,1);
  assert.equal(run.jobs[1].communication.pendingIncoming,0);
});

test('same-agent concurrent request drains cannot inject the same peer batch twice',async()=>{
  const run=fixture();let hold=false;
  const blocked=Promise.withResolvers(),started=Promise.withResolvers();
  const mailbox=createPeerMailbox(run,{persist:async()=>{if(hold){started.resolve();await blocked.promise;}}});
  await mailbox.exchange('a',{resume:'继续A',questions:[{toTaskId:'b',question:'接口？'}]});
  // Both calls run at the same request boundary; durable I/O must not duplicate delivery.
  hold=true;const first=mailbox.drain('b');await started.promise;
  const second=mailbox.drain('b');blocked.resolve();
  const results=await Promise.all([first,second]);
  assert.equal(results.flat().length,1);
});

test('a peer ending after send produces a saved-result notice instead of an indefinite reply wait',async()=>{
  const run=fixture();const mailbox=createPeerMailbox(run);
  await mailbox.exchange('a',{resume:'A继续验证',questions:[{toTaskId:'b',question:'边界约定？'}]});
  run.jobs[1].status='completed';run.jobs[1].output='边界约定保存在接口文档';
  const messages=await mailbox.drain('a');
  assert.equal(messages.length,1);assert.match(messages[0].content,/边界约定保存在接口文档/);
  assert.match(messages[0].content,/unavailable/);assert.equal(run.jobs[0].communication.waitingForReply,0);
  assert.deepEqual(await mailbox.drain('a'),[]);
});

test('delivery rollback never erases a reply saved concurrently by the other agent',async()=>{
  const run=fixture();let failNext=false;
  const held=Promise.withResolvers(),started=Promise.withResolvers();
  const mailbox=createPeerMailbox(run,{persist:async()=>{
    if(failNext){failNext=false;started.resolve();await held.promise;throw new Error('temporary write failure');}
  }});
  const result=await mailbox.exchange('a',{resume:'继续A',questions:[{toTaskId:'b',question:'接口？'}]});
  failNext=true;const failed=mailbox.drain('b');await started.promise;
  await mailbox.exchange('b',{resume:'继续B',answers:[{requestId:result.receipts[0].requestId,answer:'统一为id'}]});
  held.resolve();await assert.rejects(failed,/temporary write failure/);
  assert.equal(run.peerMessages[0].status,'answered');
  assert.equal(run.peerMessages[0].response,'统一为id');
  const answer=await mailbox.drain('a');assert.match(answer[0].content,/统一为id/);
});

test('100 independent agent mailboxes deliver in parallel, without extra inference or a global delivery lock',async()=>{
  const jobs=Array.from({length:100},(_,i)=>({taskId:String(i),status:'running',instruction:`继续${i}`}));
  const run={status:'running',jobs};let active=0,peak=0;
  const mailbox=createPeerMailbox(run,{persist:async()=>{
    active++;peak=Math.max(peak,active);await Promise.resolve();active--;
  }});
  const receipts=await Promise.all(jobs.map((job,i)=>mailbox.exchange(job.taskId,{resume:`${i}继续原任务`,
    questions:[{toTaskId:String((i+1)%100),key:'interface',question:'请确认接口，后续继续自己任务'}]})));
  peak=0;
  const deliveries=await Promise.all(jobs.map(job=>mailbox.drain(job.taskId)));
  assert.equal(deliveries.flat().length,100);assert.equal(peak,100);
  await Promise.all(jobs.map((job,i)=>mailbox.exchange(job.taskId,{resume:`${i}继续原任务`,
    answers:[{requestId:receipts[(i+99)%100].receipts[0].requestId,answer:'使用已发布接口'}]})));
  const answers=await Promise.all(jobs.map(job=>mailbox.drain(job.taskId)));
  assert.equal(answers.flat().length,100);
  assert.ok(jobs.every(job=>job.communication.waitingForReply===0&&job.communication.pendingIncoming===0&&job.communication.answersReceived===1));
});
