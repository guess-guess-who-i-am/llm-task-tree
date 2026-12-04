import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createAgentDirectory,AGENT_DIRECTORY_TOOLS} from './agent-directory.js';
import {startDeepSeekTurn} from './deepseek-run.js';

async function fixture(t){
 const projectRoot=await mkdtemp(path.join(os.tmpdir(),'agent-context-'));
 t.after(()=>rm(projectRoot,{recursive:true,force:true}));
 const runs=new Map();let reads=0;
 const directory=createAgentDirectory({projectRoot,loadRun:async id=>{reads++;return runs.get(id);}});
 const record=(id,status='completed',nodeId='ROOT',treeId='method',parentExecution)=>{
  const run={id,status:status==='running'?'running':'accepted',sourceTree:{id:treeId},sourceSelection:{nodeId},parentExecution,
   createdAt:'2026-11-30T00:00:00Z',updatedAt:'2026-11-30T00:00:00Z',
   jobs:[{taskId:id,title:`任务-${id}`,status,instruction:`完整任务-${id}`,output:`完整成果-${id}`}]};
  runs.set(id,run);directory.record(run);return run;
 };
 return {projectRoot,directory,record,reads:()=>reads};
}
const entries=context=>JSON.parse(context[0].content.split('\n').at(-1));

test('direct context grows with live collaborators, not completed history, while every result stays discoverable',async t=>{
 const f=await fixture(t);f.record('live','running');
 for(let i=0;i<10;i++)f.record(`old-${i}`);
 const before=await f.directory.context({treeId:'method',nodeId:'ROOT'});
 for(let i=10;i<1000;i++)f.record(`old-${i}`);
 const after=await f.directory.context({treeId:'method',nodeId:'ROOT'});
 assert.deepEqual(entries(after).map(a=>a.title),['任务-live'],'automatic context must not copy dormant directory entries');
 assert.deepEqual(entries(before),entries(after));
 assert.ok(Buffer.byteLength(JSON.stringify(after))-Buffer.byteLength(JSON.stringify(before))<20,'only the retained-count digits may grow');
 assert.match(after[0].content,/1001/);assert.match(after[0].content,/agent_list/);
 assert.equal(f.reads(),0,'automatic context does not load task reports');
 const index=await f.directory.tool('agent_list',{treeId:'method',nodeId:'ROOT'});
 assert.equal(index.agents.length,1001);
 const old=index.agents.find(a=>a.title==='任务-old-999');
 const report=await f.directory.tool('agent_read',{agentId:old.agentId,detail:'latest'});
 assert.equal(report.report,'完整成果-old-999');assert.equal(report.task,'完整任务-old-999');
});

test('history-only contexts advertise reuse and live context preserves exact lineage addresses and scope',async t=>{
 const f=await fixture(t);f.record('old');
 const history=await f.directory.context({treeId:'method',nodeId:'ROOT'});
 assert.deepEqual(entries(history),[]);assert.match(history[0].content,/agent_list/);
 const parent={runId:'old',taskId:'old'};
 f.record('left','running','ROOT','method',parent);f.record('right','running','ROOT','method',parent);
 f.record('other-node','running','OTHER');f.record('other-tree','running','ROOT','other');
 const context=await f.directory.context({treeId:'method',nodeId:'ROOT'});
 const active=entries(context);assert.equal(active.length,1);
 assert.deepEqual(active[0].activeExecutions.map(a=>[a.runId,a.taskId]),[['left','left'],['right','right']]);
 assert.ok(!context[0].content.includes('任务-other-node'));assert.ok(!context[0].content.includes('任务-other-tree'));
 assert.deepEqual(await f.directory.context({treeId:'absent',nodeId:'ROOT'}),[]);
});

test('actual two-round model transport omits dormant names and reads the exact selected historical result',{timeout:15000},async t=>{
 const f=await fixture(t);for(let i=0;i<120;i++)f.record(`old-${i}`);f.record('live','running');
 const id=(await f.directory.list()).find(a=>a.title==='任务-old-119').agentId;
 const bodies=[],errors=[],provider=http.createServer(async(req,res)=>{
  try{
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));bodies.push(body);
   const auto=body.messages.find(m=>typeof m.content==='string'&&m.content.includes('【已保留的子 Agent 名录】'));
   assert.ok(auto);assert.ok(!auto.content.includes('任务-old-119'));assert.ok(auto.content.includes('任务-live'));
   const receipt=body.messages.find(m=>m.role==='tool'&&m.name==='agent_read');
   if(receipt)assert.equal(JSON.parse(receipt.content).report,'完整成果-old-119');
   res.writeHead(200,{'content-type':'application/json'});
   res.end(JSON.stringify({choices:[{message:receipt?{content:'已复用。'}:{tool_calls:[{id:'old-read',type:'function',function:{name:'agent_read',arguments:JSON.stringify({agentId:id,detail:'latest'})}}]},finish_reason:receipt?'stop':'tool_calls'}]}));
  }catch(error){errors.push(error.message);res.writeHead(400);res.end(error.message);}
 });
 await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>provider.close(resolve)));
 const result=await startDeepSeekTurn({cwd:f.projectRoot,prompt:'复用指定的历史成果。',waitForCompletion:true,tools:AGENT_DIRECTORY_TOOLS,
  contextMessages:await f.directory.context({treeId:'method',nodeId:'ROOT'}),toolHandler:(name,args)=>f.directory.tool(name,args),
  environment:{CODEX_HOME:f.projectRoot,TASK_TREE_GLOBAL_ENV_FILE:path.join(f.projectRoot,'none.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(f.projectRoot,'none.json'),
   MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
  runtimeFactory:async()=>({systemPrompt:'按需复用。',skillCount:0,hookSources:[],tools:[],hooks:async()=>({blocked:false,context:''}),close:async()=>{}})});
 assert.deepEqual(errors,[]);assert.equal(result.status,'completed',result.error?.message);assert.equal(bodies.length,2);
});
