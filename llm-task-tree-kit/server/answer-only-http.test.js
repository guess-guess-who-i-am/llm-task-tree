import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {readRequestText} from './test-request-body.js';

test('HTTP answer-only skips merge and review, persists the answer, and leaves the candidate usable by the next execution', {timeout:60000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'answer-only-http-'));
  const codexHome=path.join(root,'codex');await mkdir(codexHome);
  let child,provider,phase='answer';const requests=[],providerErrors=[];
  t.after(async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null)await new Promise(resolve=>{
      const timer=setTimeout(()=>child.kill('SIGKILL'),5000);
      child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');
    });
    if(provider)await new Promise(resolve=>{provider.close(resolve);provider.closeAllConnections();});
    await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:50});
  });
  const tree='# LLM Task Graph\n## ROOT - 保留成果\n- Problem: 保留前半段并完成后半段\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
  await writeFile(path.join(root,'task-tree.md'),tree);
  const workspace=createDirectNodeWorkspace({projectRoot:root});
  const checkpoint=await workspace.prepare('original-run');
  await writeFile(path.join(checkpoint.workerPath,'partial.txt'),'原先已完成的成果');
  await writeFile(path.join(root,'.task-tree-direct-state.json'),JSON.stringify({runs:[{
    id:'original-run',treeId:'method',nodeId:'ROOT',conversationId:'["method","ROOT"]',
    status:'failed',workerCompleted:false,checkpoint,workspacePath:checkpoint.workerPath,
    prompt:'保留前半段并完成后半段',output:'前半段已完成，后半段未完成',
    messages:[{role:'user',content:'保留前半段并完成后半段'},{role:'assistant',content:'前半段已完成，后半段未完成'}],
    createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()
  }],conversations:[]}));
  const answer='此前只完成前半段，本轮按要求回顾，不继续执行。';
  const tool=(name,args)=>({content:null,tool_calls:[{id:`tool-${requests.length}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
  provider=http.createServer(async(req,res)=>{
    let message;
    try{
      const raw=await readRequestText(req);
      const body=JSON.parse(raw);requests.push(body);
      const names=body.tools?.map(item=>item.function.name)||[];
      if(phase==='answer'){
        assert.ok(names.includes('task_tree_answer_only_submit'));
        message=tool('task_tree_answer_only_submit',{reason:'最新用户仅要求回顾，不授权继续工程执行',answer});
      }else if(names.includes('completion_review_submit')){
        const receipts=body.messages.filter(item=>item.role==='tool'&&item.name==='read_file');
        if(!receipts.length)message={content:null,tool_calls:['partial.txt','final.txt'].map((file,index)=>({
          id:`review-read-${index}`,type:'function',function:{name:'read_file',arguments:JSON.stringify({path:file})}
        }))};
        else{
          assert.ok(receipts.some(item=>item.content.includes('原先已完成的成果')));
          assert.ok(receipts.some(item=>item.content.includes('本轮补齐')));
          message=tool('completion_review_submit',{verdict:'pass',reason:'前半段保留且后半段补齐',evidence:['已核对partial.txt及final.txt'],dependencyScope:{complete:false,files:[]}});
        }
      }else if(body.tool_choice==='required'&&names.includes('task_tree_continue_single')){
        message=tool('task_tree_continue_single',{category:'tiny_mechanical',scope:'已有partial.txt只补一行final.txt',
          evidence:['夹具已有前半段文件，只需保存一行固定后半段'],reason:'剩余仅一行文本',nextCheckpoint:'保留前半段并验证后半段'});
      }else if(!body.messages.some(item=>item.role==='tool'&&item.name==='exec_command')){
        const program="import {readFile,writeFile} from 'node:fs/promises';if(await readFile('partial.txt','utf8')!=='原先已完成的成果')throw Error('lost candidate');await writeFile('final.txt','本轮补齐');console.log('verified');";
        message=tool('exec_command',{command:`${JSON.stringify(process.execPath)} --input-type=module -e ${JSON.stringify(program)}`});
      }else message={content:'已复用已有成果，补齐后半段并验证。'};
    }catch(error){providerErrors.push(error.message);message={content:'夹具错误：'+error.message};}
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
    let log='',errors='';const timer=setTimeout(()=>reject(new Error('startup timeout '+errors)),15000);
    child.stderr.on('data',chunk=>errors+=chunk);
    child.stdout.on('data',chunk=>{log+=chunk;const match=log.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);if(match){clearTimeout(timer);resolve(match[1]);}});
    child.once('error',error=>{clearTimeout(timer);reject(error);});
  });
  const submit=async prompt=>{
    const response=await fetch(base+'/api/codex/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({progress:true,treeId:'method',nodeId:'ROOT',prompt})});
    assert.equal(response.status,202);return response.json();
  };
  const wait=async id=>{
    let run;const deadline=Date.now()+20000;
    while(Date.now()<deadline){
      ({run}=await(await fetch(base+'/api/codex/run/'+id)).json());
      if(['completed','failed','stopped'].includes(run?.status))return run;
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.fail('run did not finish '+JSON.stringify({status:run?.status,events:run?.events?.slice(-8),providerErrors:providerErrors.slice(-2),requests:requests.length,last:requests.at(-1)?.messages?.slice(-2).map(item=>({...item,content:String(item.content).slice(0,500)}))}));
  };
  const accepted=await submit('回顾一下此前用了什么方法，不用继续做了，就告诉我这些就行了');
  const answered=await wait(accepted.id);
  assert.equal(answered.status,'completed',JSON.stringify(answered.error));
  assert.equal(answered.executionMode,'answer_only');assert.equal(answered.output,answer);
  assert.equal(answered.workspacePath,checkpoint.workerPath);assert.equal(answered.review,null);
  assert.deepEqual(answered.appliedFiles,[]);assert.deepEqual(answered.changedFiles,[]);assert.deepEqual(answered.treeChanges,[]);
  assert.equal(answered.messages.at(-1).content,answer);
  assert.doesNotMatch(answered.messages.at(-1).content,/实际交付回执|成果已合入|验收通过/);
  assert.ok(!answered.events.some(event=>/整合到项目|独立检查正在|正在整合/.test(event.text||'')));
  assert.equal(requests.length,1,'an answer must not launch a reviewer');
  assert.equal(await readFile(path.join(root,'task-tree.md'),'utf8'),tree);
  assert.equal(await readFile(path.join(checkpoint.workerPath,'partial.txt'),'utf8'),'原先已完成的成果');
  let saved;
  for(let index=0;index<100;index++){
    saved=JSON.parse(await readFile(path.join(root,'.task-tree-direct-state.json'),'utf8'));
    if(saved.runs[0].status==='completed')break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(saved.runs[0].executionMode,'answer_only');assert.equal(saved.runs[0].output,answer);
  assert.equal(saved.conversations[0].messages.at(-1).content,answer);
  phase='execution';
  const next=await submit('现在继续实施：保留已有partial.txt，只补一行final.txt并验证。');
  assert.equal(next.id,'original-run','answering must not consume the existing execution candidate');
  const executed=await wait(next.id);
  assert.equal(executed.status,'completed',JSON.stringify({error:executed.error,providerErrors}));
  assert.equal(executed.review?.verdict,'pass');assert.notEqual(executed.executionMode,'answer_only');
  assert.equal(await readFile(path.join(root,'partial.txt'),'utf8'),'原先已完成的成果');
  assert.equal(await readFile(path.join(root,'final.txt'),'utf8'),'本轮补齐');
  assert.deepEqual(providerErrors,[]);
  assert.equal(requests.filter(body=>body.tools?.some(item=>item.function.name==='completion_review_submit')).length,2,'one read plus one verdict, no review during the answer turn');
});
