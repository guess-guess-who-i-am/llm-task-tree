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

test('Stop cancels delegation checkpoint conflict before a parallel run exists',{timeout:60000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'parallel-stop-http-'));
  const codexHome=path.join(root,'codex');await mkdir(codexHome);
  let child,provider,url,calls=0,blocked=0;let parentStage=0;const trace=[];
  const sockets=new Set(),openResponses=new Set();
  t.after(async()=>{
    t.diagnostic(JSON.stringify({calls,blocked,trace:trace.slice(0,5)}));
    if(child&&child.exitCode===null&&child.signalCode===null)await new Promise(resolve=>{
      const timer=setTimeout(()=>child.kill('SIGKILL'),5000);
      child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');
    });
    if(provider)await new Promise(resolve=>{provider.close(resolve);for(const socket of sockets)socket.destroy();});
    await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50});
  });
  await writeFile(path.join(root,'.gitignore'),'codex/\n');
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 停止并发\n- Problem: 保存成果并取消所有请求\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  await writeFile(path.join(root,'shared.txt'),'base\n');
  provider=http.createServer(async(req,res)=>{
    try{
      const raw=await readRequestText(req);
      const body=JSON.parse(raw);calls++;
      const names=body.tools?.map(item=>item.function.name)||[];
      let message;trace.push({names:names.filter(n=>/merge_conflict|plan_execute|exec_command/.test(n)),lastTool:body.messages.findLast(m=>m.role==='tool')?.content?.slice(0,500)});
      if(names.includes('merge_conflict_read_hunks')){
        blocked++;openResponses.add(res);res.on('close',()=>openResponses.delete(res));
        res.writeHead(200,{'content-type':'text/event-stream'});res.write(': waiting for cancellation\n\n');return;
      }
      if(names.includes('task_tree_inspect_first')&&!names.includes('exec_command'))message=tool('task_tree_inspect_first',{reason:'先保存已有父成果再拆分',nextCheckpoint:'保存shared.txt后拆分'});
      else if(names.includes('task_tree_plan_execute')){
        if(parentStage++===0){
          const code=`require('fs').writeFileSync('shared.txt','worker\\n');require('fs').writeFileSync(${JSON.stringify(path.join(root,'shared.txt'))},'live\\n')`;
          message=tool('exec_command',{command:`${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`});
        }else message=tool('task_tree_plan_execute',{reason:'已有父成果后分工',jobs:['A','B'].map(taskId=>({taskId,title:taskId,instruction:`保存独立${taskId}.txt`}))});
      }else throw Error('unexpected child started before checkpoint: '+names.join(','));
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
  const accepted=await post('/api/codex/run',{...selection,progress:true,prompt:'并行保存A和B的独立文件'});
  await until(()=>blocked===1,'checkpoint resolver awaiting model');
  const before=(await(await fetch(url+`/api/codex/run/${accepted.id}`)).json()).run;
  assert.ok(!before.parallel?.id,'checkpoint conflict occurs before child run allocation');
  const state=JSON.parse(await readFile(path.join(root,'.task-tree-direct-state.json'),'utf8'));
  const worker=state.runs.find(r=>r.id===accepted.id).checkpoint.workerPath;
  await post(`/api/codex/run/${accepted.id}/stop`,selection);
  await until(async()=>{const {run}=await(await fetch(url+`/api/codex/run/${accepted.id}`)).json();return run.status==='stopped';},'delegation checkpoint stopped');
  await until(()=>openResponses.size===0,'nested merge provider stream cancelled');
  assert.equal(await readFile(path.join(worker,'shared.txt'),'utf8'),'worker\n');
  assert.equal(await readFile(path.join(root,'shared.txt'),'utf8'),'live\n');
  const count=calls;await delay(300);assert.equal(calls,count,'stop cannot leave an orphan resolver');
});
