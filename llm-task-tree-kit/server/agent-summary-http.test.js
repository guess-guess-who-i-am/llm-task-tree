import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {readRequestText} from './test-request-body.js';

test('real summary HTTP route returns before generation, isolates missing jobs and caches complete output',async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'agent-summary-http-'));
  await mkdir(path.join(root,'.task-tree-runs'));
  await mkdir(path.join(root,'codex'));
  await writeFile(path.join(root,'.task-tree-internal-project'),'test');
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 测试\n- Problem: 核对总结\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'.task-tree-runs/run-summary.json'),JSON.stringify({id:'run-summary',status:'completed',sourceTree:{id:'method'},jobs:[{id:'worker',taskId:'worker',title:'修复重复写入',status:'completed',output:'用发送编号去重，测试通过，真实环境未验证。'}]}));
  let release,calls=0;
  const barrier=new Promise(r=>{release=r;});
  const summary='为避免重试时重复保存，改为用每次发送的编号识别同一条内容。测试已通过，但还未验证真实环境。';
  const provider=http.createServer(async(req,res)=>{
    const raw=await readRequestText(req);
    const body=JSON.parse(raw);calls++;
    assert.equal(body.tools,undefined);assert.equal(body.reasoning_effort,'low');
    await barrier;res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{delta:{content:summary},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  });
  await new Promise(r=>provider.listen(0,'127.0.0.1',r));
  const source=path.resolve(import.meta.dirname,'..');
  const child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,PORT:'0',HOST:'127.0.0.1',TASK_TREE_NO_OPEN:'1',TASK_TREE_PROJECT_ROOT:root,CODEX_HOME:path.join(root,'codex'),TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json'),MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:''},stdio:['ignore','pipe','pipe']});
  t.after(async()=>{
    release();child.kill();provider.closeAllConnections();await new Promise(r=>provider.close(r));
    if(child.exitCode===null)await new Promise(r=>child.once('exit',r));
    await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  const url=await new Promise((resolve,reject)=>{
    let log='',err='';const timer=setTimeout(()=>reject(Error(err||'server startup failed')),12000);
    child.stderr.on('data',c=>{err+=c;});child.stdout.on('data',c=>{log+=c;const m=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(m){clearTimeout(timer);resolve(m[1]);}});
    child.once('error',reject);
  });
  const endpoint=url+'/api/codex/parallel/run-summary/jobs/worker/summary';
  const first=await fetch(endpoint,{signal:AbortSignal.timeout(3000)});
  assert.equal(first.status,202);assert.equal((await first.json()).status,'pending');
  assert.equal((await fetch(endpoint)).status,202);
  assert.equal((await fetch(url+'/api/codex/parallel/run-summary/jobs/missing/summary')).status,404);
  release();let result;
  for(let i=0;i<100;i++){
    result=await(await fetch(endpoint)).json();if(result.status==='ready')break;
    await new Promise(r=>setTimeout(r,20));
  }
  assert.equal(result.status,'ready');assert.equal(result.summary,summary);
  assert.equal((await(await fetch(endpoint)).json()).summary,summary);assert.equal(calls,1);
});
