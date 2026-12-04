import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import os from 'node:os';
import path from 'node:path';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {createGitWorkspaceManager} from './parallel-worktree.js';
import {startDeepSeekTurn} from './deepseek-run.js';
import {serveAgentCapacity} from './agent-capacity.js';
import {readRequestText} from './test-request-body.js';

const exec=promisify(execFile);
const tool=(name,properties)=>({type:'function',function:{name,description:name,parameters:{type:'object',properties,additionalProperties:false}}});

test('real HTTP 503 recovery retains real Git producer work and delivers it to a dependent consumer once',{timeout:30000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'provider-git-http-'));
 const state=await mkdtemp(path.join(os.tmpdir(),'provider-git-state-'));
 t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(state,{recursive:true,force:true});});
 const git=args=>exec('git',args,{cwd:root});
 await git(['init','-q']);await git(['config','user.name','Provider Fixture']);await git(['config','user.email','provider@fixture.local']);
 await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 实际恢复\n- Problem: 保留已完成工具并交接产物\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await git(['add','.']);await git(['commit','-qm','base']);
 const capacity=await serveAgentCapacity(path.join(state,'capacity.sock'),{limit:2,idleGraceMs:0});t.after(()=>capacity.close());
 const counts=new Map(),requests=[],writes=new Map(),turns=[],dialogues=new Map(),contexts=new Map(),providerErrors=[];let consumerRead=false,guidanceDelivered=false;
 const call=(id,name,args)=>({choices:[{finish_reason:'tool_calls',message:{tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]});
 const complete=()=>({choices:[{finish_reason:'stop',message:{content:'已完成并核对真实文件内容。'}}]});
 const provider=createServer(async(req,res)=>{
  try{
   const raw=await readRequestText(req);
   const body=JSON.parse(raw),id=body.messages.filter(m=>m.role==='user').map(m=>m.content).join('\n').match(/^Task id: (.+)$/m)?.[1];
   const count=(counts.get(id)||0)+1;counts.set(id,count);requests.push({id,count,body});
   assert.ok(count<=12,`fixture exceeded request limit for ${id}`);
   res.setHeader('content-type','application/json');
   if(id==='producer'&&count>=2&&count<=5){res.writeHead(503);res.end(JSON.stringify({error:{message:'temporary fixture outage'}}));return;}
   let response;
   if(id==='success')response=count===1?call('success-write','write_file',{path:'success.txt',content:'successful sibling'}):complete(id);
   else if(id==='producer'){
    if(count===1)response=call('checkpoint-write','write_file',{path:'checkpoint.txt',content:'saved before outage'});
    else if(count===6){
     assert.ok(body.messages.some(m=>m.role==='user'&&m.content==='恢复后的新指导'),'latest guidance must survive pending request restoration');
     assert.ok(body.messages.some(m=>m.role==='tool'&&m.content?.includes('checkpoint.txt')),'resumed model sees the persisted successful tool receipt');
     response=call('product-write','write_file',{path:'product.txt',content:'recovered product'});
    }else response=complete(id);
   }else if(id==='consumer')response=count===1?call('consumer-read','read_file',{path:'product.txt'}):count===2?
    call('consumer-write','write_file',{path:'consumer.txt',content:'consumed recovered product'}):complete(id);
   else throw Error(`unexpected fixture task ${id}`);
   res.end(JSON.stringify(response));
  }catch(error){providerErrors.push(error);res.writeHead(500);res.end(JSON.stringify({error:{message:error.message}}));}
 });
 await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>provider.close(resolve)));
 const environment={MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}/v1`,MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',
  MODEL_AGENT_MAIN_API_KEY:'local-http-fixture-only',MODEL_AGENT_MAIN_MODEL:'fixture-model',TASK_TREE_GLOBAL_ENV_FILE:path.join(state,'no-global-env'),
  TASK_TREE_DIAGNOSTICS_ROOT:state,CODEX_HOME:state};
 const workspace=createGitWorkspaceManager({projectRoot:root,tempRoot:path.join(state,'workspaces')});
 const coordinator=createParallelCodexCoordinator({projectRoot:root,workspace,startTurn:async options=>{
  const id=options.prompt.match(/^Task id: (.+)$/m)?.[1];turns.push({id,threadId:options.threadId,cwd:options.cwd});
  return startDeepSeekTurn({...options,beforeModelRequest:async()=>{const messages=await options.beforeModelRequest?.()||[];if(!guidanceDelivered&&id==='producer'&&turns.filter(turn=>turn.id==='producer').length===2){guidanceDelivered=true;messages.push({role:'user',content:'恢复后的新指导'});}return messages;},environment:{...options.environment,...environment},historyPolicy:'full',initialToolCalls:[],
   tools:[tool('write_file',{path:{type:'string'},content:{type:'string'}}),tool('read_file',{path:{type:'string'}})],
   providerCircuitOptions:{directory:path.join(state,'circuit'),cooldownMs:30},agentCapacityOptions:{socketPath:path.join(state,'capacity.sock')},
   runtimeFactory:async()=>({systemPrompt:'确定性本地恢复夹具',tools:[],hookSources:[],skillCount:0,hooks:async()=>({blocked:false,context:''}),
    saveDialogue:async(thread,messages,context)=>{dialogues.set(thread,structuredClone(messages));contexts.set(thread,structuredClone(context));},
    loadDialogue:async thread=>structuredClone(dialogues.get(thread)||[]),loadContext:async thread=>structuredClone(contexts.get(thread)||null)}),
   toolHandler:async(name,args)=>{
    if(name==='write_file'){
     writes.set(args.path,(writes.get(args.path)||0)+1);await writeFile(path.join(options.cwd,args.path),args.content);
     return {ok:true,path:args.path,saved:true};
    }
    assert.equal(name,'read_file');assert.equal(id,'consumer');
    assert.equal(await readFile(path.join(options.cwd,'success.txt'),'utf8'),'successful sibling');
    const content=await readFile(path.join(options.cwd,args.path),'utf8');assert.equal(content,'recovered product');consumerRead=true;
    return {ok:true,path:args.path,content};
   }
  });
 },reviewTurn:async options=>{
  assert.equal(await readFile(path.join(options.cwd,'consumer.txt'),'utf8'),'consumed recovered product');
  return {status:'completed',output:JSON.stringify({verdict:'pass',reason:'真实文件已交接消费',evidence:['消费者已读取合入后的生产者产物']})};
 }});
 const started=await coordinator.start([
  {taskId:'success',nodeId:'ROOT',instruction:'写入先完成的独立成果',writeSet:['success.txt'],dependsOn:[]},
  {taskId:'producer',nodeId:'ROOT',instruction:'保留检查点并完成恢复产物',writeSet:['checkpoint.txt','product.txt'],dependsOn:['success']},
  {taskId:'consumer',nodeId:'ROOT',instruction:'读取恢复产物并生成消费结果',inputPaths:['product.txt'],writeSet:['consumer.txt'],dependsOn:['producer']}
 ],{incremental:true,signal:t.signal});
 const done=await coordinator.wait(started.id);await coordinator.drain();
 assert.deepEqual(providerErrors,[]);
 assert.equal(done.status,'accepted',done.error);assert.equal(consumerRead,true);
 assert.deepEqual(Object.fromEntries(writes),{'success.txt':1,'checkpoint.txt':1,'product.txt':1,'consumer.txt':1});
 assert.equal(turns.filter(turn=>turn.id==='success').length,1,'successful predecessor never reruns');
 const producerTurns=turns.filter(turn=>turn.id==='producer');assert.equal(producerTurns.length,2,'failed probe hands the retained worker to durable scheduling');
 assert.ok(producerTurns[1].threadId?.startsWith('deepseek-'));assert.equal(producerTurns[0].cwd,producerTurns[1].cwd);
 assert.ok(done.events.some(event=>event.type==='provider_recovery_scheduled'));
 assert.ok(done.jobs.every(job=>job.status==='completed'&&job.workspaceCheckpoint?.commit));
 for(const job of done.jobs)await git(['cat-file','-e',`${job.workspaceCheckpoint.commit}^{commit}`]);
 const interrupted=requests.find(request=>request.id==='producer'&&request.count===2).body.messages;
 const resumed=requests.find(request=>request.id==='producer'&&request.count===6).body.messages;
 assert.deepEqual(resumed.filter(message=>message.role==='tool'),interrupted.filter(message=>message.role==='tool'));
 assert.equal(resumed.filter(message=>message.role==='user'&&message.content?.includes('Task id: producer')).length,1,'pending request does not accumulate host assignments');
 assert.ok([...contexts.values()].every(context=>!context?.pendingExecutionRequest),'successful recovery removes the execution checkpoint');
 assert.equal(await readFile(path.join(root,'product.txt'),'utf8'),'recovered product');
 assert.equal(await readFile(path.join(root,'consumer.txt'),'utf8'),'consumed recovered product');
 assert.equal(counts.get('producer'),7,'four rejected requests plus exactly one pre-outage write, one resumed write and one final submission');
 t.diagnostic(JSON.stringify({transport:'real loopback HTTP',workspace:'real Git',provider:'deterministic fixture; no paid API',
  producerRequests:counts.get('producer'),writes:Object.fromEntries(writes),consumerRead,commits:done.jobs.map(job=>job.workspaceCheckpoint.commit)}));
});
