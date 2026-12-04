import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createAgentDirectory,AGENT_DIRECTORY_TOOLS} from './agent-directory.js';
import {startDeepSeekTurn} from './deepseek-run.js';

test('model discovery and status carry an index while full evidence remains available on demand',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'agent-index-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const task='完整任务与验收约定。'.repeat(10000)+'任务末尾';
  const summary='保留的独立结论。'.repeat(10000)+'结论末尾';
  const report='完整成果，尚缺真人输入。';
  const run={id:'original',status:'accepted',createdAt:'2026-11-14T00:00:00Z',updatedAt:'2026-11-14T01:00:00Z',
    sourceTree:{id:'method'},sourceSelection:{nodeId:'ROOT'},jobs:[{
      taskId:'analysis',title:'比较真实实验',status:'completed',instruction:task,summary,output:report}]};
  let reads=0;
  const directory=createAgentDirectory({projectRoot,loadRun:async()=>{reads++;return run;}});
  directory.record(run);
  const raw=(await directory.list())[0];
  const index=await directory.tool('agent_list',{nodeId:'ROOT'},{treeId:'method'});
  assert.equal(index.agents.length,1);
  const entry=index.agents[0];
  assert.equal(entry.agentId,raw.agentId);
  assert.equal(entry.title,'比较真实实验');
  assert.equal(entry.resultAvailable,true);
  assert.equal(entry.task,undefined,'discovery must not inject every retained task');
  assert.equal(entry.summary,undefined,'discovery must not inject every retained summary');
  assert.equal(entry.parentKey,undefined,'private lineage metadata is not a model index');
  assert.ok(Buffer.byteLength(JSON.stringify(index))<3000);
  const status=await directory.tool('agent_read',{agentId:entry.agentId});
  assert.equal(status.task,undefined,'default status must not leak the full task via directoryStatus');
  assert.equal(status.summary,undefined);
  assert.equal(status.status,'completed');
  assert.equal(reads,0,'index/status should not load full reports');
  const latest=await directory.tool('agent_read',{agentId:entry.agentId,detail:'latest'});
  assert.equal(latest.task,task);assert.equal(latest.summary,summary);assert.equal(latest.report,report);
  const history=await directory.tool('agent_read',{agentId:entry.agentId,detail:'history'});
  assert.equal(history.turns[0].task,task);assert.equal(history.turns[0].summary,summary);
  assert.equal(history.turns[0].report,report);
  assert.equal((await directory.list())[0].task,task,'human API retains the full task');
  assert.equal((await directory.list())[0].summary,summary);
  assert.deepEqual((await directory.tool('agent_list',{treeId:'other'})).agents,[]);
});

test('model index keeps all active executions and explicit status still explains failures',async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'agent-index-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const directory=createAgentDirectory({projectRoot});
  const make=(id,parentExecution,status,createdAt)=>({id,status:'running',createdAt,updatedAt:createdAt,parentExecution,
    jobs:[{taskId:id,title:id,instruction:'私有长任务',summary:'私有长结论',status,error:status==='failed'?'source missing':''}]});
  const original=make('original',undefined,'failed','2026-11-14T00:00:00Z');
  directory.record(original);
  const parent={runId:'original',taskId:'original'};
  directory.record(make('left',parent,'running','2026-11-14T01:00:00Z'));
  directory.record(make('right',parent,'running','2026-11-14T02:00:00Z'));
  const entry=(await directory.tool('agent_list')).agents[0];
  assert.deepEqual(entry.activeExecutions.map(x=>x.runId),['left','right']);
  await assert.rejects(directory.tool('agent_read',{agentId:entry.agentId}),{code:'AGENT_EXECUTION_AMBIGUOUS'});
  const status=await directory.tool('agent_read',{agentId:entry.agentId,execution:parent});
  assert.equal(status.status,'failed');assert.equal(status.error,'source missing');
  assert.equal(status.task,undefined);assert.equal(status.summary,undefined);
});

test('actual model transport sends a small discovery/status and restores the exact requested evidence',{timeout:15000},async t=>{
  const projectRoot=await mkdtemp(path.join(os.tmpdir(),'agent-index-transport-'));
  t.after(()=>rm(projectRoot,{recursive:true,force:true}));
  const task='完整长任务。'.repeat(7000)+'末尾任务ZX-17',summary='独立结论。'.repeat(7000)+'末尾结论AB-29';
  const run={id:'saved',status:'accepted',jobs:[{taskId:'old',title:'保留的实验',status:'completed',instruction:task,summary,output:'实际实验结果。'}]};
  const directory=createAgentDirectory({projectRoot,loadRun:async()=>run});directory.record(run);
  const agentId=(await directory.list())[0].agentId;
  const bodies=[],errors=[];
  const provider=http.createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));bodies.push(body);
      const receipts=body.messages.filter(m=>m.role==='tool');
      const last=receipts.at(-1),result=last?JSON.parse(last.content):undefined;
      let name,args;
      if(!last){name='agent_list';args={};}
      else if(last.name==='agent_list'){
        assert.equal(result.agents[0].agentId,agentId);assert.ok(Buffer.byteLength(last.content)<3000);
        assert.equal(result.agents[0].task,undefined);name='agent_read';args={agentId};
      }else if(!result.report){
        assert.equal(result.task,undefined);assert.equal(result.summary,undefined);assert.equal(result.status,'completed');
        name='agent_read';args={agentId,detail:'latest'};
      }else{
        assert.equal(result.task,task);assert.equal(result.summary,summary);assert.equal(result.report,run.jobs[0].output);
      }
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({choices:[{message:name?{tool_calls:[{id:`lookup-${bodies.length}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]}:{content:'已读到所需实验结果。'},finish_reason:name?'tool_calls':'stop'}]}));
    }catch(error){errors.push(error.message);res.writeHead(400);res.end(error.message);}
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const result=await startDeepSeekTurn({cwd:projectRoot,prompt:'读取以前的实验结果。',waitForCompletion:true,tools:AGENT_DIRECTORY_TOOLS,
    toolHandler:(name,args)=>directory.tool(name,args),
    environment:{CODEX_HOME:projectRoot,TASK_TREE_GLOBAL_ENV_FILE:path.join(projectRoot,'none.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(projectRoot,'none.json'),
      MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
    runtimeFactory:async()=>({systemPrompt:'按需读取完整证据。',skillCount:0,hookSources:[],tools:[],hooks:async()=>({blocked:false,context:''}),close:async()=>{}})});
  assert.deepEqual(errors,[]);assert.equal(result.status,'completed',result.error?.message);
  assert.equal(bodies.length,4,'four scripted transport turns, no summarization or recovery calls');
});
