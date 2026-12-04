import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startProjectService} from './shared-runtime-service.js';

test('real server rejects reload during an incoming edit, then shuts down idle without changing the tree',{timeout:30000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'shared-runtime-http-'));
 const tree='# LLM Task Graph\n## ROOT - 共享更新\n- Problem: 保留项目状态\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
 await writeFile(path.join(root,'task-tree.md'),tree);
 const ready=path.join(root,'ready.json');
 const service=await startProjectService({kitDir:path.resolve(import.meta.dirname,'..'),projectRoot:root,stubDir:root,port:0,
  environment:{...process.env,TASK_TREE_REMOTE_READY_FILE:ready},pollMs:60000});
 t.after(async()=>{service.stop();await service.done;await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});});
 let port;
 for(let i=0;i<200&&!port;i++){port=await readFile(ready,'utf8').then(JSON.parse).then(x=>x.port).catch(()=>null);if(!port)await new Promise(r=>setTimeout(r,50));}
 assert.ok(port,'actual server must start');const url=`http://127.0.0.1:${port}`;
 const pending=http.request(url+'/api/tree/node-patch',{method:'POST',headers:{'content-length':100}});
 pending.on('error',()=>{});pending.flushHeaders();pending.write('{');
 await new Promise(r=>setTimeout(r,50));
 const busy=await fetch(url+'/api/runtime/reload',{method:'POST'});assert.equal(busy.status,409);
 assert.equal((await busy.json()).error,'PROJECT_BUSY');pending.destroy();
 await new Promise(r=>setTimeout(r,50));
 assert.equal((await fetch(url+'/api/project')).status,200);
 assert.equal((await fetch(url+'/api/runtime/reload',{method:'POST'})).status,202);
 assert.equal(await service.done,0);assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),tree);
});

test('even a checkpoint reload cannot interrupt a real in-flight model request or dirty worker',{timeout:30000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'shared-runtime-busy-http-'));
 const codexHome=await mkdtemp(path.join(os.tmpdir(),'reload-codex-home-'));
 const tree='# LLM Task Graph\n## ROOT - 继续原成果\n- Problem: 保留文件继续\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
 await writeFile(path.join(root,'task-tree.md'),tree);
 let requests=0,workerPid;
 const seen=Promise.withResolvers();
 const provider=http.createServer(async(req,res)=>{
  for await(const chunk of req){}requests++;
  res.writeHead(200,{'content-type':'text/event-stream'});res.flushHeaders();seen.resolve();
 });
 await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
 const ready=path.join(root,'ready.json');
 const service=await startProjectService({kitDir:path.resolve(import.meta.dirname,'..'),projectRoot:root,stubDir:root,port:0,
  environment:{...process.env,CODEX_HOME:codexHome,TASK_TREE_REMOTE_READY_FILE:ready,TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json'),MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture-only',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},pollMs:60000});
 t.after(async()=>{
  service.stop();await service.done;provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));
  if(workerPid)try{process.kill(workerPid,'SIGTERM');}catch{}
  await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});await rm(codexHome,{recursive:true,force:true,maxRetries:10,retryDelay:50});
 });
 let port;for(let i=0;i<200&&!port;i++){port=await readFile(ready,'utf8').then(JSON.parse).then(x=>x.port).catch(()=>null);if(!port)await new Promise(r=>setTimeout(r,30));}
 assert.ok(port);const url=`http://127.0.0.1:${port}`;
 const response=await fetch(url+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({progress:true,treeId:'method',nodeId:'ROOT',prompt:'保留已有成果，继续交付'})});
 assert.equal(response.status,202,await response.clone().text());const submitted=await response.json();const run={id:submitted.id};assert.ok(run.id,JSON.stringify(submitted));
 await seen.promise;
 const running=(await fetch(url+'/api/codex/run/'+run.id).then(r=>r.json())).run;
 assert.equal(running.status,'running');assert.ok(running.workspacePath);workerPid=running.timing?.workerPid;
 await writeFile(path.join(running.workspacePath,'saved-output.txt'),'previously completed useful output');
 assert.equal((await fetch(url+'/api/runtime/reload',{method:'POST'})).status,409,'ordinary reload still cannot kill active work');
 const upgraded=await fetch(url+'/api/runtime/reload',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({checkpoint:true})});
 assert.equal(upgraded.status,409,await upgraded.clone().text());
 const stillRunning=(await fetch(url+'/api/codex/run/'+run.id).then(r=>r.json())).run;
 assert.equal(stillRunning.status,'running');assert.equal(stillRunning.workspacePath,running.workspacePath);
 assert.equal(await readFile(path.join(running.workspacePath,'saved-output.txt'),'utf8'),'previously completed useful output');
 assert.equal(requests,1,'upgrade must not automatically restart business inference');
});
