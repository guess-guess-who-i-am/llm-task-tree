import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,copyFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createAgentDirectory,retainedAgentId,AGENT_DIRECTORY_TOOLS} from './agent-directory.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createExecutionReassessment} from './execution-reassessment.js';

async function fixture(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'agent-directory-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const folder=path.join(root,'.task-tree-runs');await mkdir(folder);
  const run={id:randomUUID(),status:'accepted',createdAt:'2026-10-20T00:00:00Z',updatedAt:'2026-10-20T00:01:00Z',
    sourceTree:{id:'doctor'},sourceSelection:{treeId:'doctor',nodeId:'N1'},jobs:[{taskId:'a',nodeId:'N1',title:'设计权限',instruction:'区分医生和患者权限',summary:'权限分工',status:'completed',output:'已完成角色矩阵，未实现电子签名。',contextThreadId:`deepseek-${randomUUID()}`} ]};
  const persist=async state=>writeFile(path.join(folder,`${state.id}.json`),JSON.stringify(state));
  await persist(run);
  const loadRun=async id=>JSON.parse(await readFile(path.join(folder,`${id}.json`),'utf8'));
  return {root,run,persist,loadRun};
}

for(const [runStatus,status]of [['failed','blocked'],['blocked','blocked'],['paused','paused'],['stopped','stopped']])
test(`unfinished agent in a ${runStatus} run is not displayed as still queued or running`,async t=>{
 const f=await fixture(t);f.run.status=runStatus;f.run.error=runStatus==='failed'?'workspace cannot start':'';
 f.run.jobs=[{...f.run.jobs[0],status:'queued'}, {...f.run.jobs[0],taskId:'running',status:'running'}, {...f.run.jobs[0],taskId:'done',status:'completed'}];
 await f.persist(f.run);
 const directory=createAgentDirectory({projectRoot:f.root,loadRun:f.loadRun});
 const agents=await directory.list();
 for(const original of ['queued','running']){
  const agent=agents.find(a=>a.taskId===(original==='queued'?'a':'running'));
  assert.equal(agent.status,status);assert.equal(agent.executionStatus,original);
  assert.equal(agent.runStatus,runStatus);assert.deepEqual(agent.activeExecutions,[]);
  if(runStatus==='failed')assert.equal(agent.error,f.run.error);
 }
 assert.equal(agents.find(a=>a.taskId==='done').status,'completed');
 assert.equal((await f.loadRun(f.run.id)).jobs[0].status,'queued','presentation must not mutate resumable execution state');
});
test('owner disposition applies to waiting agents but preserves terminal and delegated outcomes and can resume',async t=>{
 const f=await fixture(t);f.run.status='paused';
 f.run.jobs=['planned','queued','preparing','running','retrying','waiting','completed','failed','blocked','stopped']
  .map(status=>({...f.run.jobs[0],taskId:status,status}));
 f.run.jobs.push({...f.run.jobs[0],taskId:'capacity',status:'running',capacityActivity:{status:'waiting'}},
  {...f.run.jobs[0],taskId:'parent',status:'completed',splitChildren:['queued']});
 await f.persist(f.run);
 const directory=createAgentDirectory({projectRoot:f.root,loadRun:f.loadRun});
 const agents=await directory.list();
 for(const status of ['planned','queued','preparing','running','retrying','waiting']){
  const agent=agents.find(a=>a.taskId===status);assert.equal(agent.status,'paused');assert.equal(agent.executionStatus,status);
 }
 for(const status of ['completed','failed','blocked','stopped'])assert.equal(agents.find(a=>a.taskId===status).status,status);
 assert.equal(agents.find(a=>a.taskId==='capacity').status,'paused');
 assert.equal(agents.find(a=>a.taskId==='capacity').executionStatus,'running');
 assert.equal(agents.find(a=>a.taskId==='parent').status,'delegated');
 f.run.status='running';directory.record(f.run);
 const resumed=await directory.list();
 assert.equal(resumed.find(a=>a.taskId==='queued').status,'queued');
 assert.equal(resumed.find(a=>a.taskId==='running').status,'running');
 assert.equal(resumed.find(a=>a.taskId==='capacity').status,'waiting');
 assert.equal(resumed.find(a=>a.taskId==='running').activeExecutions.length,1);
});
test('live captured snapshots and restarted discovery expose the same owner error and delivery states',async t=>{
 const f=await fixture(t);f.run.status='failed';f.run.error='owner workspace unavailable';
 f.run.jobs=[{...f.run.jobs[0],status:'queued'},
  {...f.run.jobs[0],taskId:'parent',status:'completed',splitChildren:['a']},
  {...f.run.jobs[0],taskId:'capacity',status:'running',capacityActivity:{status:'waiting'}}];
 await f.persist(f.run);
 const live=createAgentDirectory({projectRoot:f.root,loadRun:f.loadRun});
 live.record(live.capture(f.run));
 const fields=agents=>agents.map(({taskId,status,executionStatus,deliveryStatus,error})=>({taskId,status,executionStatus,deliveryStatus,error})).sort((a,b)=>a.taskId.localeCompare(b.taskId));
 const restart=createAgentDirectory({projectRoot:f.root,loadRun:f.loadRun});
 assert.deepEqual(fields(await live.list()),fields(await restart.list()));
 f.run.status='running';f.run.error='';live.record(live.capture(f.run));
 assert.equal((await live.list()).find(a=>a.taskId==='capacity').status,'waiting');
});
test('directory discovers legacy agents after restart, scopes trees, and restores full reports only on demand',async t=>{
  const f=await fixture(t);let called=0;
  const options={projectRoot:f.root,loadRun:f.loadRun,persistRun:f.persist,sendMessage:()=>{called++;}};
  const directory=createAgentDirectory(options);
  const agents=await directory.list({treeId:'doctor',nodeId:'N1'});
  assert.equal(agents.length,1);const id=agents[0].agentId;
  assert.equal(id,retainedAgentId(f.run.id,'a'));assert.equal(agents[0].task,'区分医生和患者权限');
  assert.ok(!JSON.stringify(agents).includes(f.run.jobs[0].output));
  assert.deepEqual(await directory.list({treeId:'other'}),[]);
  const context=await directory.context({treeId:'doctor',nodeId:'N1'});
  assert.match(context[0].content,/1 个保留 Agent/);assert.match(context[0].content,/agent_message/);
  assert.match(context[0].content,/agent_list/);assert.ok(!context[0].content.includes('设计权限'));
  assert.ok(!context[0].content.includes(f.run.jobs[0].output));
  assert.ok(!context[0].content.includes(f.run.jobs[0].summary),'automatic node context carries the directory, not report summaries');
  assert.equal(agents[0].summary,f.run.jobs[0].summary,'explicit discovery still exposes stored summaries');
  const restored=createAgentDirectory(options);
  assert.equal((await restored.read(id)).turns[0].report,f.run.jobs[0].output);
  assert.equal(called,0);await assert.rejects(restored.read('../../outside'),{code:'AGENT_NOT_FOUND'});
  assert.equal((await restored.identify(f.run.id,'a')),id);
});
test('late original snapshots do not hide a successor, and dialogue lineage keeps one stable agent',async t=>{
  const f=await fixture(t),directory=createAgentDirectory({projectRoot:f.root,loadRun:f.loadRun});
  const id=(await directory.list())[0].agentId;
  // Same-millisecond continuations must sort by lineage, not random UUID.
  const next={...f.run,id:'00000000-0000-0000-0000-000000000001',parentExecution:{runId:f.run.id,taskId:'a'},jobs:[{...f.run.jobs[0],taskId:'next',output:'新增了患者只读权限'}]};
  await f.persist(next);directory.record(next);directory.record({...f.run,updatedAt:'2026-10-24T00:00:00Z'});
  const agents=await directory.list();assert.equal(agents.length,1);assert.equal(agents[0].agentId,id);
  assert.equal(agents[0].runId,next.id);assert.equal(agents[0].turnCount,2);
  assert.equal((await directory.read(id)).turns[1].report,'新增了患者只读权限');
});
test('durable dispatch pins retries across restart, serializes same-agent sends, and rejects conflicting IDs',async t=>{
  const f=await fixture(t),calls=[];
  const options={projectRoot:f.root,loadRun:f.loadRun,persistRun:f.persist,sendMessage:async(runId,body)=>{calls.push({runId,body});return {run:{id:runId},message:{id:'same-message'}};}};
  let directory=createAgentDirectory(options);const id=(await directory.list())[0].agentId;
  const body={agentId:id,content:'在原成果上补上撤销权限',clientMessageId:'req-1'};
  assert.equal((await directory.send(body)).status,'accepted');
  directory=createAgentDirectory(options);assert.equal((await directory.send(body)).messageId,'same-message');
  assert.deepEqual(calls[0],calls[1]);assert.equal(calls[0].body.mode,'followup');
  const stored=await f.loadRun(f.run.id);assert.equal(stored.agentDispatches.length,1);
  await assert.rejects(directory.send({...body,content:'另一个请求'}),{code:'MESSAGE_ID_CONFLICT'});
  await assert.rejects(directory.send({...body,content:''}),{code:'INVALID_AGENT_MESSAGE'});
});

const workspace=root=>({async prepare(){return {integrationPath:root,snapshotCommit:'base'};},async head(){return 'base';},
  async createWorker(_,id){const dir=path.join(root,'worker',id);await mkdir(dir,{recursive:true});await copyFile(path.join(root,'task-tree.md'),path.join(dir,'task-tree.md'));return dir;},async inspectChanges(){return {changedFiles:[],violations:[]};},
  async commit(){return null;},async integrate(){},async removeWorker(){},async summarize(){return {changedFiles:[],patchPreview:''};},async accept(){return {appliedFiles:[]};},async cleanup(){}});
test('new conversation can reuse one persisted agent with its previous thread, without rerunning siblings or mutating frozen jobs',async t=>{
  const f=await fixture(t);await writeFile(path.join(f.root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 项目\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const calls=[],ready=Promise.withResolvers(),hold=Promise.withResolvers();t.after(()=>hold.resolve());
  const options={projectRoot:f.root,workspace:workspace(f.root),startTurn:async turn=>{
    calls.push(turn);const threadId=`deepseek-${randomUUID()}`;
    await turn.onAccepted({threadId,turnId:randomUUID()});
    if(calls.length===3){ready.resolve();await hold.promise;}
    else await turn.beforeModelRequest?.();
    return {status:'completed',threadId,output:'已完成分配任务'};
  }};
  let coordinator=createParallelCodexCoordinator(options);
  const run=await coordinator.start(['a','b'].map(taskId=>({taskId,nodeId:'ROOT',instruction:`完成${taskId}`})));
  await coordinator.wait(run.id);await coordinator.drain();
  // Compare the persisted delivery contract on both sides of a restart. The
  // in-memory prompt background is intentionally absent from stored runs.
  const frozen=JSON.stringify((await f.loadRun(run.id)).jobs);
  const id=(await coordinator.listAgents({nodeId:'ROOT'})).find(agent=>agent.taskId==='a').agentId;
  coordinator=createParallelCodexCoordinator(options);
  const context=await coordinator.agentContext({treeId:'method',nodeId:'ROOT'});
  assert.match(context[0].content,/agent_list/);
  assert.ok((await coordinator.listAgents({treeId:'method',nodeId:'ROOT'})).some(agent=>agent.agentId===id));
  const body={agentId:id,content:'只补充新要求，不重做原任务',clientMessageId:'continue-1'};
  const result=await coordinator.messageAgent(body);await ready.promise;
  assert.equal(result.execution,'followup');
  assert.equal(calls.length,3);assert.equal(calls[2].forkThreadId,(await coordinator.snapshot(run.id)).jobs[0].threadId);
  assert.ok(calls[2].tools.some(tool=>tool.function.name==='agent_list'));
  assert.equal((await coordinator.messageAgent(body)).runId,result.runId);
  const guidance=await coordinator.messageAgent({...body,content:'并保留原接口',clientMessageId:'continue-2'});
  assert.equal(guidance.execution,'guidance');
  assert.equal(calls.length,3,'active successor receives guidance, not another execution');
  const queued=await calls[2].beforeModelRequest();assert.ok(queued.some(message=>message.content.includes('并保留原接口')));
  hold.resolve();await coordinator.wait(result.runId);await coordinator.drain();
  assert.equal(JSON.stringify((await f.loadRun(run.id)).jobs),frozen);
  const agents=await coordinator.listAgents({nodeId:'ROOT'});assert.equal(agents.length,2);assert.equal(agents.find(agent=>agent.agentId===id).turnCount,2);
  assert.equal((await coordinator.readAgent(id)).turns.length,2);
  const restored=createParallelCodexCoordinator(options);assert.equal((await restored.messageAgent(body)).runId,result.runId);
  assert.equal(calls.length,3);
  // Simulate shutdown after the successor save but before the origin receipt.
  const origin=await f.loadRun(run.id);delete origin.followups;await f.persist(origin);
  const interrupted=createParallelCodexCoordinator(options);
  assert.equal((await interrupted.messageAgent(body)).runId,result.runId);
  assert.equal(calls.length,3,'durable child lineage prevents duplicate startup after a lost origin receipt');
  const abandoned=await f.loadRun(result.runId);abandoned.status='running';
  Object.assign(abandoned.jobs[0],{status:'running',workerCompleted:false,acceptingGuidance:true});
  await f.persist(abandoned);
  const rebooted=createParallelCodexCoordinator(options);
  await rebooted.listAgents();assert.equal(calls.length,3,'listing never resumes interrupted business');
  const resumed=await rebooted.messageAgent({...body,clientMessageId:'after-shutdown',content:'关机后继续原工作'});
  assert.equal(resumed.execution,'resume');
  await rebooted.wait(resumed.runId);await rebooted.drain();
  assert.equal(resumed.runId,result.runId);assert.equal(calls.length,4,'an explicit message wakes the saved active execution');
});
test('execution state lookup keeps the referenced historical turn when its agent has a newer continuation',async t=>{
  const f=await fixture(t),directory=createAgentDirectory({projectRoot:f.root,loadRun:f.loadRun});
  const agent=(await directory.list())[0];
  const next={...f.run,id:randomUUID(),parentExecution:{runId:f.run.id,taskId:'a'},jobs:[{...f.run.jobs[0],taskId:'new',status:'running'}]};
  directory.record(next);
  const states=await directory.executionStates([{runId:f.run.id,taskId:'a'},{runId:next.id,taskId:'new'}]);
  assert.deepEqual(states.map(s=>s.status),['completed','running']);
  assert.equal((await directory.list())[0].agentId,agent.agentId);
});
test('directory tool schema exposes discovery, full evidence and explicit messaging without model overhead',()=>{
  assert.deepEqual(AGENT_DIRECTORY_TOOLS.map(tool=>tool.function.name),['agent_list','agent_read','agent_message','agent_wait']);
  assert.deepEqual(AGENT_DIRECTORY_TOOLS[2].function.parameters.required,['agentId','content','clientMessageId','intent']);
  assert.deepEqual(AGENT_DIRECTORY_TOOLS[2].function.parameters.properties.intent.enum,['consult','execute']);
});
test('execution reassessment remains advisory and does not add a routing round before retained agent reuse',()=>{
  const tools=[{type:'function',function:{name:'task_tree_plan_execute'}},
    {type:'function',function:{name:'read_file'}},...AGENT_DIRECTORY_TOOLS],before=structuredClone(tools);
  const gate=createExecutionReassessment(tools),hint=gate.request();
  assert.equal(hint.exclusive,false);assert.equal(hint.phase,'opportunity');
  assert.deepEqual(tools,before,'the complete runtime tool catalog stays available');
  const read={id:'input',function:{name:'read_file',arguments:'{"path":"facts.txt"}'}};
  gate.toolsCompleted([read],[{ok:true,message:{tool_call_id:read.id,name:'read_file'}}]);
  assert.equal(gate.request(),null,'reads do not force another model decision');
  gate.continueSingle({category:'tiny_mechanical',scope:'复用原Agent补一个已知字段',evidence:['已读取实际业务输入'],reason:'字段已明确',nextCheckpoint:'核对字段'});
  assert.equal(gate.request(),null);
  const call={id:'reuse',function:{name:'agent_message'}};
  gate.toolsCompleted([call],[{ok:false,message:{tool_call_id:'reuse',name:'agent_message'}}]);
  assert.equal(gate.request(),null,'rejected send does not create a second delegation');
  gate.toolsCompleted([call],[{ok:true,message:{tool_call_id:'reuse',name:'agent_message'}}]);
  assert.equal(gate.request(),null);
});


test('read-only exact execution lookup resolves the project owner in one call but never redirects messages',async t=>{
  const f=await fixture(t),calls=[];
  const directory=createAgentDirectory({projectRoot:f.root,loadRun:f.loadRun,persistRun:f.persist,sendMessage:async(...args)=>calls.push(args)});
  const first=(await directory.list())[0];
  const other={...f.run,id:randomUUID(),jobs:[{...f.run.jobs[0],taskId:'b',output:'真实第二分支成果'}]};
  await f.persist(other);directory.record(other);
  const execution={runId:other.id,taskId:'b'},actual=retainedAgentId(other.id,'b');
  const result=await directory.tool('agent_read',{agentId:first.agentId,execution,detail:'latest'});
  assert.equal(result.agentId,actual);assert.equal(result.report,'真实第二分支成果');
  assert.equal(result.resolvedFromAgentId,first.agentId);
  assert.equal((await directory.tool('agent_read',{agentId:'stale-directory-id',execution})).agentId,actual);
  await assert.rejects(directory.send({agentId:first.agentId,execution,content:'不要误发',clientMessageId:'mismatch'}),{code:'AGENT_EXECUTION_NOT_FOUND'});
  assert.equal(calls.length,0);
  await assert.rejects(directory.tool('agent_read',{agentId:first.agentId,execution:{runId:randomUUID(),taskId:'absent'}}),{code:'AGENT_EXECUTION_NOT_FOUND'});
});

test('executing workers receive live agent addresses while completed history remains available on demand',async t=>{
 const f=await fixture(t);
 f.run.jobs=Array.from({length:120},(_,i)=>({...f.run.jobs[0],taskId:'past-'+i,title:'历史分工-'+i}));
 await f.persist(f.run);
 const directory=createAgentDirectory({projectRoot:f.root,loadRun:f.loadRun});
 const current={...f.run,id:randomUUID(),status:'running',createdAt:'2026-11-18T00:00:00Z',updatedAt:'2026-11-18T00:00:00Z',
  jobs:[{...f.run.jobs[0],taskId:'current',title:'当前执行',status:'running'}]};
 const peer={...current,id:randomUUID(),jobs:[{...current.jobs[0],taskId:'peer',title:'另一个活跃执行'}]};
 directory.record(current);directory.record(peer);
 const context=await directory.context({treeId:'doctor',nodeId:'N1',runId:current.id,taskId:'current',excludeRunId:current.id});
 const text=context.map(m=>m.content).join('\n');
 assert.ok(!text.includes('历史分工-119'),'a worker must not resend all completed agent metadata on every turn');
 assert.match(text,/另一个活跃执行/);assert.match(text,/agent_list/);assert.match(text,/122/);
 const index=await directory.tool('agent_list',{treeId:'doctor',nodeId:'N1'});
 assert.equal(index.agents.length,122);
 const old=index.agents.find(a=>a.title==='历史分工-119');
 assert.equal((await directory.tool('agent_read',{agentId:old.agentId,detail:'latest'})).report,f.run.jobs[0].output);
 const direct=(await directory.context({treeId:'doctor',nodeId:'N1'}))[0].content;
 assert.ok(!direct.includes('历史分工-119'),'direct conversations also discover dormant history on demand');
 assert.match(direct,/另一个活跃执行/);assert.match(direct,/agent_list/);
});
