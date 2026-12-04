import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {startDeepSeekTurn} from './deepseek-run.js';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {createParallelCodexCoordinator} from './codex-coordinator.js';
import {readRequestText} from './test-request-body.js';

const definition=name=>({type:'function',function:{name,description:name,
  parameters:{type:'object',properties:{path:{type:'string'}},additionalProperties:true}}});

for(const mode of ['direct','parallel'])test(`real HTTP reviewer and Git ${mode} acceptance use terminal JSON, not streamed narration`,async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'review-boundary-http-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const previous=Object.fromEntries(['TASK_TREE_GLOBAL_ENV_FILE','TASK_TREE_PROJECT_ROOT'].map(key=>[key,process.env[key]]));
  process.env.TASK_TREE_GLOBAL_ENV_FILE=path.join(root,'.env');process.env.TASK_TREE_PROJECT_ROOT=root;
  t.after(()=>{for(const [key,value]of Object.entries(previous))if(value===undefined)delete process.env[key];else process.env[key]=value;});
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 真实交付\n- Problem: 交付文件\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  let requests=0,reads=0,reviews=0;
  const verdict={verdict:'pass',reason:'候选文件内容正确',evidence:['已实际读取 result.txt'],dependencyScope:{complete:true,files:['result.txt','task-tree.md']}};
  const server=createServer(async(req,res)=>{
    const body=await readRequestText(req);
    const request=JSON.parse(body);requests++;
    assert.ok(request.tools.some(tool=>tool.function.name==='completion_review_submit'));
    const name=requests===1?'read_file':'completion_review_submit';
    const args=requests===1?{path:'result.txt'}:verdict;
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:requests===1?'先读取候选。':'已核对通过。',
      tool_calls:[{id:`call-${requests}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]},finish_reason:'tool_calls'}]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const reviewTurn=async options=>{
    reviews++;
    const result=await startDeepSeekTurn({...options,waitForCompletion:true,
      environment:{...options.environment,MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${server.address().port}`,
        MODEL_AGENT_MAIN_API_KEY:'fixture-only',MODEL_AGENT_MAIN_MODEL:'fixture-model'},
      runtimeFactory:async()=>({systemPrompt:'只读真实HTTP验收夹具',tools:[definition('read_file'),definition('task_tree_node')],
        skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''}),
        call:async(name,args)=>{if(name==='task_tree_node')return {id:'ROOT'};reads++;return {content:await readFile(path.join(options.cwd,args.path),'utf8')};},close:async()=>{}})});
    assert.equal(result.status,'completed',result.error?.message);
    assert.match(result.output,/先读取候选/,'cumulative output really contains narration');
    assert.deepEqual(JSON.parse(result.structuredOutput),verdict);
    return result;
  };
  if(mode==='direct'){
    const executor=createDirectNodeWorkspace({projectRoot:root,reviewTurn});
    const state=await executor.prepare('http-review');
    await writeFile(path.join(state.workerPath,'result.txt'),'verified');
    const result=await executor.finish(state,{nodeId:'ROOT',status:'completed',objective:'交付 result.txt'});
    assert.equal(result.status,'completed');
  }else{
    const coordinator=createParallelCodexCoordinator({projectRoot:root,reviewTurn,
      startTurn:async options=>{await writeFile(path.join(options.cwd,'result.txt'),'verified');return {status:'completed',output:'交付已写入'};}});
    const run=await coordinator.start([{taskId:'deliver',nodeId:'ROOT',instruction:'写入 result.txt',writeSet:['result.txt']}],{finalReviewOnly:true});
    const result=await coordinator.wait(run.id);await coordinator.drain();
    assert.equal(result.status,'accepted',result.error);
  }
  assert.equal(await readFile(path.join(root,'result.txt'),'utf8'),'verified');
  assert.equal(reviews,1);assert.equal(requests,2);assert.equal(reads,1,'no repeated verification');
});
