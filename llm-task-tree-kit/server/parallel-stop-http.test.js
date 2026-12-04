import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {readRequestText} from './test-request-body.js';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,label){
  const deadline=Date.now()+15000;
  while(Date.now()<deadline){const value=await check();if(value)return value;await delay(25);}
  throw new Error(`等待超时：${label}`);
}
const tool=(name,args)=>({content:null,tool_calls:[{id:Math.random().toString(36),type:'function',function:{name,arguments:JSON.stringify(args)}}]});

for(const mode of ['stream','retry','orphan','browser','browser-close'])test(`real Stop cancels all branch requests, preserves files, and works again after resume (${mode})`,{timeout:60000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'parallel-stop-http-'));
  const codexHome=path.join(root,'codex');await mkdir(codexHome);
  let child,provider,url,calls=0,blocked=0;
  const sockets=new Set(),openResponses=new Set();
  t.after(async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null)await new Promise(resolve=>{
      const timer=setTimeout(()=>child.kill('SIGKILL'),5000);
      child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');
    });
    if(provider)await new Promise(resolve=>{provider.close(resolve);for(const socket of sockets)socket.destroy();});
    await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50});
  });
  await writeFile(path.join(root,'.gitignore'),'codex/\n');
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 停止并发\n- Problem: 保存成果并取消所有请求\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  provider=http.createServer(async(req,res)=>{
    try{
      const raw=await readRequestText(req);
      const body=JSON.parse(raw);calls++;
      const names=body.tools?.map(item=>item.function.name)||[];
      let message;
      if(names.includes('task_tree_plan_execute'))message=tool('task_tree_plan_execute',{
        reason:'两项独立文件成果',jobs:['A','B'].map(taskId=>({taskId,title:taskId,instruction:`保存${taskId}.txt，再等待继续指导`}))
      });
      else if(names.includes('task_tree_continue_single')&&!names.includes('exec_command'))message=tool('task_tree_continue_single',{
        category:'tiny_mechanical',scope:'本支写入单个固定文本文件',evidence:['本分支合同只要求一个固定文本文件'],reason:'不应再次拆分微任务',nextCheckpoint:'保存文件后'
      });
      else if(!body.messages.some(item=>item.role==='tool'&&item.name==='exec_command')){
        const prompt=body.messages.findLast(item=>typeof item.content==='string'&&/^Task id:/m.test(item.content))?.content||'';
        const taskId=prompt.match(/^Task id: (.+)$/m)?.[1];
        assert.ok(['A','B'].includes(taskId));
        const program=`require('fs').writeFileSync('${taskId}.txt','saved-${taskId}')`;
        message=tool('exec_command',{command:`${JSON.stringify(process.execPath)} -e ${JSON.stringify(program)}`});
      }else{
        blocked++;
        if(mode==='retry'){res.writeHead(503,{'retry-after':'1'});res.end('fixture temporarily unavailable');}
        else{
          openResponses.add(res);res.on('close',()=>openResponses.delete(res));
          res.writeHead(200,{'content-type':'text/event-stream'});res.write(': waiting for cancellation\n\n');
        }
        return;
      }
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message,finish_reason:'tool_calls'}]}));
    }catch(error){res.writeHead(400);res.end(error.stack);}
  });
  provider.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const source=path.resolve(import.meta.dirname,'..');
  async function launch(){
    child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,
    CODEX_HOME:codexHome,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',
    TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json'),
    MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',
    MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:''},stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
    url=await until(()=>{if(child.exitCode!==null)throw new Error(stderr);return stdout.match(/running at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];},'fixture service');
  }
  await launch();
  const post=async(endpoint,body)=>{const response=await fetch(url+endpoint,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const value=await response.json();assert.ok(response.ok,JSON.stringify(value));return value;};
  const selection={treeId:'method',nodeId:'ROOT'};
  let presence,presenceId;
  const openTab=async()=>{presenceId='tab-'+Math.random().toString(36).slice(2);const controller=new AbortController();const response=await fetch(url+'/api/browser-session/events?id='+presenceId,{signal:controller.signal});assert.equal(response.status,200);return controller;};
  if(mode.startsWith('browser'))presence=await openTab();
  let accepted=await post('/api/codex/run',{...selection,progress:true,prompt:'并行保存A和B的独立文件'});
  for(let round=0;round<2;round++){
    await until(()=>blocked>=(round+1)*2,'both branches waiting in model IO');
    const before=(await(await fetch(url+`/api/codex/run/${accepted.id}`)).json()).run;
    const checkpoints=JSON.parse(await readFile(path.join(root,'.task-tree-runs',`${before.parallel.id}.json`),'utf8')).jobs;
    if(mode==='orphan'&&round===0){
      await new Promise(resolve=>{child.once('exit',resolve);child.kill('SIGKILL');});
      const stateFile=path.join(root,'.task-tree-direct-state.json');
      const state=JSON.parse(await readFile(stateFile,'utf8'));
      Object.assign(state.runs.find(run=>run.id===accepted.id),{status:'stopped',parallel:before.parallel});
      await writeFile(stateFile,JSON.stringify(state));
      await launch();
    }
    if(mode==='browser'){
      presence.abort();await delay(3500);
      const {run}=await(await fetch(url+`/api/codex/run/${accepted.id}`)).json();
      assert.equal(run.status,'running','disconnect does not revoke already authorized execution');
      assert.ok(openResponses.size>0,'in-flight worker model requests remain open');
    }
    const response=await post(`/api/codex/run/${accepted.id}/stop`,selection);
    assert.ok(['stopping','stopped'].includes(response.run.status));
    if(mode==='browser-close'){
      const release=await fetch(url+'/api/browser-session/release?id='+presenceId,{method:'POST'});assert.equal(release.status,204);presence.abort();
    }
    const stopped=await until(async()=>{const {run}=await(await fetch(url+`/api/codex/run/${accepted.id}`)).json();return run.status==='stopped'&&run;},'direct run stopped');
    await until(()=>openResponses.size===0,'provider streams closed');
    const parallel=await(await fetch(url+`/api/codex/parallel/${stopped.parallel.id}`)).json();
    assert.equal(parallel.run.status,'stopped',JSON.stringify(parallel));
    if(mode==='browser-close'){
      const saved=JSON.parse(await readFile(path.join(root,'.task-tree-runs',`${stopped.parallel.id}.json`),'utf8'));
      assert.equal(saved.stopRequested,true,'explicit Stop remains durable after closing the viewer');
    }
    for(const job of parallel.run.jobs){
      assert.equal(job.status,'stopped');
      const checkpoint=checkpoints.find(item=>item.taskId===job.taskId);
      if(job.deliveryRole==='source-tree-summary'){assert.equal(job.threadId,'','queued dependent must never start after close');continue;}
      assert.ok(checkpoint?.workerPath,JSON.stringify({round,taskId:job.taskId}));
      assert.equal(await readFile(path.join(checkpoint.workerPath,`${job.taskId}.txt`),'utf8'),`saved-${job.taskId}`);
    }
    const countAtStop=calls;await delay(1400);
    assert.equal(calls,countAtStop,'Stop must cancel retry timers and prevent automatic continuation');
    if(mode.startsWith('browser'))presence=await openTab();
    if(round===0){
      accepted=await post('/api/codex/run',{...selection,progress:true,resumeRunId:accepted.id,prompt:'从保留检查点继续，不重做已有成果'});
      const {run:resuming}=await(await fetch(url+`/api/codex/run/${accepted.id}`)).json();
      assert.equal(resuming.parallel?.id,stopped.parallel.id,'the original branches remain visible immediately after resume, before the first worker event');
    }
  }
  presence?.abort();
});
