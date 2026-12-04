import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startDeepSeekTurn} from './deepseek-run.js';
import {createAgentRuntime} from './agent-runtime.js';
import {projectHookForwarder} from './managed-project-hooks.js';
import {serveAgentCapacity} from './agent-capacity.js';
import {readRequestText} from './test-request-body.js';

// Real HTTP requests, real resumed dialogues, real managed project hooks and
// the host broker. A barrier cannot open if any layer silently serializes at 2.
test('six resumed agents reach model HTTP concurrently and preserve their previous dialogue',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'resume-http-concurrency-')),socketPath=path.join(root,'capacity.sock');
 const broker=await serveAgentCapacity(socketPath,{limit:6,idleGraceMs:0});
 const controller=new AbortController(),arrived=Promise.withResolvers(),received=[],pending=[];
 let active=0,peak=0;
 const server=createServer(async(req,res)=>{
  const body=JSON.parse(await readRequestText(req));
  active++;peak=Math.max(active,peak);received.push(body);pending.push(res);
  if(received.length===6)arrived.resolve();
  try{await arrived.promise;res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'续接已完成'},finish_reason:'stop'}]}));}
  finally{active--;}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const deadline=setTimeout(()=>{controller.abort(Error('six-way HTTP barrier did not open'));arrived.resolve();},8000);
 t.after(async()=>{clearTimeout(deadline);controller.abort();arrived.resolve();for(const res of pending)res.destroy();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await broker.close();await rm(root,{recursive:true,force:true});});
 const results=await Promise.all(Array.from({length:6},async(_,i)=>{
  const cwd=path.join(root,String(i));await mkdir(path.join(cwd,'.codex/hooks'),{recursive:true});await mkdir(path.join(cwd,'llm-task-tree'));
  await writeFile(path.join(cwd,'task-tree.md'),'# Tree\n## ROOT - 目标\n- Problem: 继续已完成成果\n- CurrentResult: 既有成果保留。\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(cwd,'llm-task-tree/task-tree.config.json'),JSON.stringify({sharedKitDir:path.resolve(import.meta.dirname,'..')}));
  for(const name of ['turn-start.mjs','stop-postflight.mjs'])await writeFile(path.join(cwd,'.codex/hooks',name),projectHookForwarder(name));
  await writeFile(path.join(cwd,'.codex/hooks.json'),JSON.stringify({hooks:Object.fromEntries([['UserPromptSubmit','turn-start.mjs'],['Stop','stop-postflight.mjs']].map(([event,file])=>[event,[{hooks:[{type:'command',command:`node .codex/hooks/${file}`}]}]]))}));
  return startDeepSeekTurn({cwd,prompt:`继续第${i}项`,threadId:`deepseek-resumed-${i}`,waitForCompletion:true,persistDialogue:false,
   messages:[{role:'user',content:`历史要求${i}`},{role:'assistant',content:`原成果${i}已保存`},{role:'user',content:`继续第${i}项`}],
   signal:controller.signal,agentCapacityOptions:{socketPath,limit:6},providerCircuitOptions:{directory:path.join(root,'circuit')},
   environment:{TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'none.env'),MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${server.address().port}/v1`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
   runtimeFactory:args=>createAgentRuntime({...args,homeDir:cwd,codexHome:path.join(cwd,'home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})})});
 }));
 assert.equal(peak,6);assert.equal(received.length,6);assert.equal(broker.stats().peak,6);assert.equal(broker.stats().active,0);
 for(const [i,r]of results.entries()){
  assert.equal(r.status,'completed',r.error?.message);assert.equal(r.threadId,`deepseek-resumed-${i}`);
  const body=received.find(b=>b.messages.some(m=>m.content===`继续第${i}项`));
  assert.ok(body.messages.some(m=>m.content===`原成果${i}已保存`));
  assert.ok(r.timing.hooks.every(h=>h.reports.every(p=>p.ok&&!p.timedOut)));
 }
});
