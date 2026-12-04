import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {retainedAgentId} from './agent-directory.js';
import {startDeepSeekTurn} from './deepseek-run.js';
import {saveThreadDialogue,loadThreadDialogue} from './thread-dialogue-store.js';
import {readRequestText} from './test-request-body.js';

test('actual HTTP directory and next node conversation discover saved agents without starting their old tasks',{timeout:45000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'agent-directory-http-'));
  const home=path.join(root,'home');await mkdir(home);await mkdir(path.join(root,'.task-tree-runs'));
  const runId=randomUUID(),agentId=retainedAgentId(runId,'original');
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 医生项目\n- Problem: 解释功能\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const saved={id:runId,status:'accepted',sourceTree:{id:'method'},sourceSelection:{treeId:'method',nodeId:'ROOT'},createdAt:'2026-10-20T00:00:00Z',updatedAt:'2026-10-20T01:00:00Z',jobs:[{taskId:'original',nodeId:'ROOT',title:'权限设计',instruction:'区分医生和患者的权限',summary:'权限边界',status:'completed',output:'旧报告：医生录入、患者查看自己记录。',changedFiles:Array.from({length:3092},(_,i)=>`.venv/lib/site-packages/file-${i}.py`),threadId:`deepseek-${randomUUID()}`}]};
  const savedPath=path.join(root,'.task-tree-runs',`${runId}.json`),savedText=JSON.stringify(saved);await writeFile(savedPath,savedText);
  const suspended=[];
  for(const [status,jobStatus] of [['failed','queued'],['paused','running']]){
    const run={...saved,id:randomUUID(),status,error:status==='failed'?'workspace unavailable':'',jobs:[{...saved.jobs[0],status:jobStatus}]};
    const file=path.join(root,'.task-tree-runs',`${run.id}.json`),text=JSON.stringify(run);
    await writeFile(file,text);suspended.push({file,text,run});
  }
  const bodies=[],errors=[];
  const provider=http.createServer(async(req,res)=>{
    try{
      const raw=await readRequestText(req);const body=JSON.parse(raw);bodies.push(body);
      const directory=body.messages.find(message=>String(message.content).includes('【已保留的子 Agent 名录】'));
      assert.ok(directory);assert.match(directory.content,/agent_list/);
      assert.ok(!directory.content.includes(agentId),'new dialogue discovers dormant agents only when needed');
      assert.ok(body.tools.some(tool=>tool.function.name==='agent_read'),'routing does not force new planning before recall');
      const prior=body.messages.find(message=>message.role==='tool'&&message.name==='agent_read');
      const index=body.messages.find(message=>message.role==='tool'&&message.name==='agent_list');
      if(index)assert.ok(JSON.parse(index.content).agents.some(agent=>agent.agentId===agentId));
      const name=prior?'task_tree_answer_only_submit':index?'agent_read':'agent_list';
      if(prior){
        assert.match(prior.content,/旧报告：医生录入/);
        const receipt=JSON.parse(prior.content);assert.equal(receipt.files.count,3092);
        assert.ok(Buffer.byteLength(prior.content)<8000,'real transport gets a directory, not 3092 paths');
        assert.deepEqual(JSON.parse(await readFile(receipt.fileInventory.path,'utf8')).changedFiles,saved.jobs[0].changedFiles);
      }
      const args=prior?{reason:'用户仅询问原Agent做过什么，不授权执行',answer:'原Agent已经设计医生录入、患者仅查看自己的权限边界。'}:index?{agentId,detail:'latest'}:{};
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{tool_calls:[{id:`call-${bodies.length}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]},finish_reason:'tool_calls'}]}));
    }catch(error){errors.push(error.message);res.writeHead(400);res.end(error.message);}
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const child=spawn(process.execPath,['server.js'],{cwd:path.resolve(import.meta.dirname,'..'),env:{...process.env,PORT:'0',TASK_TREE_NO_OPEN:'1',TASK_TREE_PROJECT_ROOT:root,CODEX_HOME:home,TASK_TREE_GLOBAL_ENV_FILE:path.join(home,'.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(home,'api.json'),MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},stdio:['ignore','pipe','pipe']});
  let log='',workerPid;
  t.after(async()=>{
    if(child.exitCode===null){const exit=new Promise(resolve=>child.once('exit',resolve));child.kill();await exit;}
    if(workerPid)try{process.kill(workerPid,'SIGTERM');}catch{}
    await new Promise(resolve=>provider.close(resolve));await rm(root,{recursive:true,force:true});
  });
  const base=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error(log)),12000);
    child.stdout.on('data',chunk=>{log+=chunk;const url=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];if(url){clearTimeout(timer);resolve(url);}});
    child.stderr.on('data',chunk=>log+=chunk);child.once('error',reject);
  });
  const agents=await(await fetch(base+'/api/agents?treeId=method')).json();assert.equal(agents.agents.length,3);
  assert.ok(agents.agents.some(agent=>agent.agentId===agentId));assert.equal(bodies.length,0);
  for(const {run} of suspended){
    const projected=agents.agents.find(agent=>agent.runId===run.id);
    assert.equal(projected.status,run.status==='failed'?'blocked':'paused');
    assert.equal(projected.executionStatus,run.jobs[0].status);assert.deepEqual(projected.activeExecutions,[]);
    if(run.status==='failed')assert.equal(projected.error,run.error);
  }
  const read=await(await fetch(base+`/api/agents/${agentId}`)).json();assert.equal(read.agent.turns[0].report,saved.jobs[0].output);assert.deepEqual(read.agent.turns[0].changedFiles,saved.jobs[0].changedFiles);
  assert.equal((await(await fetch(base+'/api/agents?treeId=other')).json()).agents.length,0);
  assert.equal((await fetch(base+'/api/agents/agent-'+'0'.repeat(64))).status,404);
  const conflict=await fetch(base+`/api/agents/${agentId}/messages`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({content:'',clientMessageId:'invalid'})});
  assert.equal(conflict.status,400);assert.equal(bodies.length,0);
  const start=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({treeId:'method',nodeId:'ROOT',prompt:'只告诉我上次的Agent做过什么，不要执行任何任务',progress:true,open:false})});
  assert.equal(start.status,202);const id=(await start.json()).id;
  let current;
  for(let attempt=0;attempt<700;attempt++){
    current=(await(await fetch(base+`/api/codex/run/${id}`)).json()).run;
    if(['completed','failed','stopped'].includes(current.status))break;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  workerPid=current.timing?.workerPid;
  assert.deepEqual(errors,[]);assert.equal(current.status,'completed',current.error);
  assert.equal(current.executionMode,'answer_only');assert.match(current.output,/医生录入/);
  assert.equal(current.agentActivity.tracking,'complete');
  assert.equal(current.agentActivity.counts.created,0);
  assert.equal(current.agentActivity.counts.observed,1,'reading a saved report does not start a child');
  assert.equal(current.agentActivity.links[0].runId,runId);
  assert.equal(current.agentActivity.links[0].taskId,'original');
  const storedState=JSON.parse(await readFile(path.join(root,'.task-tree-direct-state.json'),'utf8'));
  assert.equal(storedState.runs.find(run=>run.id===id).agentLinks[0].relationship,'observed');
  assert.equal(bodies.length,3,'a history query discovers the directory once and reads the selected report; unrelated turns carry no dormant list');
  assert.equal(await readFile(savedPath,'utf8'),savedText,'discovering and recalling never replays or changes the old run');
  for(const {file,text} of suspended)assert.equal(await readFile(file,'utf8'),text,'owner projection never rewrites resumable snapshots');
});

test('real model transport restores a prior agent dialogue into a new continuation without changing its original archive',{timeout:15000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'agent-memory-transport-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const previous=`deepseek-${randomUUID()}`,messages=[{role:'user',content:'只在旧对话中的事实：医院代码 ZX-17；已完成角色矩阵。'},{role:'assistant',content:'权限矩阵已保存。'}];
  await saveThreadDialogue({codexHome:root,threadId:previous,cwd:root,messages});
  const bodies=[];
  const provider=http.createServer(async(req,res)=>{
    const raw=await readRequestText(req);const body=JSON.parse(raw);bodies.push(body);
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:'已沿用 ZX-17 的原权限设计，只处理新增要求。'},finish_reason:'stop'}]}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const result=await startDeepSeekTurn({cwd:root,forkThreadId:previous,prompt:'在原有工作上补充撤销权限',waitForCompletion:true,
    environment:{CODEX_HOME:root,TASK_TREE_PROJECT_ROOT:root,TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'no.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'no.json'),MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
    runtimeFactory:async()=>({systemPrompt:'沿用此前任务事实，仅完成本轮要求。',skillCount:0,hookSources:[],tools:[],hooks:async()=>({blocked:false,context:''}),
      loadDialogue:threadId=>loadThreadDialogue({codexHome:root,threadId}),saveDialogue:(threadId,messages,contextCache)=>saveThreadDialogue({codexHome:root,threadId,cwd:root,messages,contextCache}),close:async()=>{}})});
  assert.equal(result.status,'completed',result.error?.message);assert.notEqual(result.threadId,previous);
  assert.match(JSON.stringify(bodies[0].messages),/医院代码 ZX-17/);assert.equal(bodies.length,1);
  assert.deepEqual(await loadThreadDialogue({codexHome:root,threadId:previous}),messages);
  assert.ok((await loadThreadDialogue({codexHome:root,threadId:result.threadId})).some(message=>message.content.includes('撤销权限')));
});
