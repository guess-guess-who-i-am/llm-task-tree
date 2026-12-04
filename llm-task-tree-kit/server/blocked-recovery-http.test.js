import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {readRequestText} from './test-request-body.js';

test('HTTP blocked delivery persists and resumes only acceptance after actual inputs arrive', {timeout:60000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'blocked-recovery-http-'));
  const codexHome=path.join(root,'codex');await mkdir(codexHome);
  let child,provider,ready=false;const requests=[],errors=[];
  t.after(async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null)await new Promise(resolve=>{
      const timer=setTimeout(()=>child.kill('SIGKILL'),5000);
      child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');
    });
    if(provider)await new Promise(resolve=>{provider.close(resolve);provider.closeAllConnections();});
    await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50});
  });
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 保留成果\n- Problem: 实现交付并核对外部输入\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const checkpoint=await createDirectNodeWorkspace({projectRoot:root}).prepare('blocked-run');
  await writeFile(path.join(checkpoint.workerPath,'result.txt'),'已完成的业务成果');
  await writeFile(path.join(root,'.task-tree-direct-state.json'),JSON.stringify({runs:[{
    id:'blocked-run',treeId:'method',nodeId:'ROOT',conversationId:'["method","ROOT"]',
    status:'blocked',workerCompleted:true,checkpoint,workspacePath:checkpoint.workerPath,
    review:{verdict:'blocked',reason:'外部输入尚未提供'},
    prompt:'实现交付并核对外部输入',output:'业务实现已完成，等待外部输入',
    messages:[{role:'user',content:'实现交付并核对外部输入'},{role:'assistant',content:'业务实现已完成，等待外部输入'}],
    createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()
  }],conversations:[]}));
  const tool=(name,args)=>({content:null,tool_calls:[{id:`tool-${requests.length}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
  provider=http.createServer(async(req,res)=>{
    let message;
    try{
      const raw=await readRequestText(req);
      const body=JSON.parse(raw);requests.push(body);
      assert.ok(body.tools?.some(item=>item.function.name==='completion_review_submit'),'must not restart the completed worker');
      const receipts=body.messages.filter(item=>item.role==='tool'&&item.name==='read_file');
      if(!receipts.length)message=tool('read_file',{path:'result.txt'});
      else if(ready&&!receipts.some(item=>item.content.includes('外部已提供')))
        message=tool('read_file',{path:'external.txt'});
      else{
        assert.ok(receipts.some(item=>item.content.includes('已完成的业务成果')));
        message=tool('completion_review_submit',ready?
          {verdict:'pass',reason:'原成果保留且外部输入已到齐',evidence:['读取原成果和外部输入'],dependencyScope:{complete:true,files:['result.txt','external.txt']}}:
          {verdict:'blocked',reason:'外部输入尚未提供',evidence:['已核对实现成果'],solution:'提供external.txt后继续核对',dependencyScope:{complete:false,files:[]}});
      }
    }catch(error){errors.push(error.message);message={content:'fixture error '+error.message};}
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:message.tool_calls?'tool_calls':'stop',message}]}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const source=path.resolve(import.meta.dirname,'..');
  child=spawn(process.execPath,[path.join(source,'server.js')],{cwd:source,env:{...process.env,
    CODEX_HOME:codexHome,PORT:'0',TASK_TREE_PROJECT_ROOT:root,TASK_TREE_NO_OPEN:'1',
    TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'api.json'),
    MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',
    MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},stdio:['ignore','pipe','pipe']});
  const base=await new Promise((resolve,reject)=>{
    let log='',stderr='';const timer=setTimeout(()=>reject(new Error('startup timeout '+stderr)),15000);
    child.stderr.on('data',chunk=>stderr+=chunk);
    child.stdout.on('data',chunk=>{log+=chunk;const match=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});
    child.once('error',error=>{clearTimeout(timer);reject(error);});
  });
  const submit=async()=>{
    const response=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({progress:true,treeId:'method',nodeId:'ROOT',prompt:'',resumeRunId:'blocked-run'})});
    assert.equal(response.status,202,await response.clone().text());return response.json();
  };
  const wait=async()=>{
    let run;const deadline=Date.now()+20000;
    while(Date.now()<deadline){
      ({run}=await(await fetch(base+'/api/codex/run/blocked-run')).json());
      if(['completed','blocked','failed','stopped'].includes(run?.status))return run;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.fail(JSON.stringify({status:run?.status,error:run?.error,errors,requests:requests.length,last:requests.at(-1)?.messages.slice(-3)}));
  };
  await submit();const blocked=await wait();
  assert.equal(blocked.status,'blocked',blocked.error);assert.equal(blocked.workerCompleted,true);
  assert.equal(blocked.review.verdict,'blocked');assert.match(blocked.error,/待补充必要条件/);
  assert.match(blocked.progress.label,/待补充条件或协调/);assert.equal(blocked.progress.estimatedRemainingMs,0);
  assert.equal(await readFile(path.join(blocked.workspacePath,'result.txt'),'utf8'),'已完成的业务成果');
  await assert.rejects(readFile(path.join(root,'result.txt')),{code:'ENOENT'});
  let saved;
  for(let index=0;index<100;index++){
    saved=JSON.parse(await readFile(path.join(root,'.task-tree-direct-state.json'),'utf8'));
    if(saved.runs[0].status==='blocked')break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(saved.runs[0].status,'blocked');
  await writeFile(path.join(root,'external.txt'),'外部已提供');ready=true;
  await submit();const accepted=await wait();
  assert.equal(accepted.status,'completed',JSON.stringify({error:accepted.error,errors}));
  assert.equal(accepted.review.verdict,'pass');
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'已完成的业务成果');
  assert.equal(await readFile(path.join(root,'external.txt'),'utf8'),'外部已提供');
  assert.deepEqual(errors,[]);assert.equal(requests.length,5,'两次读取/判定，加上续接时读取外部输入，无Worker重做');
});
