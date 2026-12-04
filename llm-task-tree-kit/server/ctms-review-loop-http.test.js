import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDirectNodeWorkspace} from './direct-node-workspace.js';
import {startDeepSeekTurn} from './deepseek-run.js';
import {createAgentRuntime} from './agent-runtime.js';
import {createCompletionReviewReadonly} from './completion-review-readonly.js';
import {readRequestText} from './test-request-body.js';

test('CTMS receipt-only recovery on an unsupported review host uses two reviews and one evidence handoff',{timeout:200000},async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'ctms-review-http-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const projectRoot=path.join(root,'project'),codexHome=path.join(root,'codex');
 await mkdir(projectRoot);await mkdir(codexHome);
 const report='已从真实源码行号补齐证据；未执行的页面验证已标明范围。\n';
 await writeFile(path.join(projectRoot,'unfinished.md'),report);
 await writeFile(path.join(projectRoot,'task-tree.md'),'# LLM Task Graph\n## ROOT - 修复报告\n- Problem: 报告证据必须完整\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 let reviews=0,repairs=0,requests=0;const providerErrors=[];
 const provider=http.createServer(async(req,res)=>{
  if(req.method!=='POST'||!req.url.endsWith('/chat/completions')){res.writeHead(404);res.end();return;}
  try{
   const raw=await readRequestText(req);
   const body=JSON.parse(raw);requests++;
   assert.ok(!body.tools.some(tool=>['completion_review_verify','completion_review_verify_batch','exec_command'].includes(tool.function.name)));
   const evidenceMessage=body.messages.findLast(m=>m.role==='tool'&&m.name==='read_file'&&/review-candidate\/v[123]/.test(m.content));
   const call=(name,args)=>({role:'assistant',content:null,tool_calls:[{id:'call-'+requests,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
   let message;
   if(!evidenceMessage)message=call('read_file',{path:'.task-tree-runs/review-candidate-evidence.json'});
   else{
    // Native file reading returns a content wrapper. Assert the actual host
    // receipt rather than accepting an executor's claim that it tested.
    const wrapper=JSON.parse(evidenceMessage.content);
    const manifest=JSON.parse(wrapper.content);
    if(!manifest.verificationReceipt.length)message=call('completion_review_submit',{verdict:'blocked',blockedBy:'review-capability',reason:'验收环境无命令验证；只缺报告入口真实回执',evidence:['当前报告未发现业务缺陷'],dependencyScope:{complete:true,files:['unfinished.md']}});
    else{
     assert.equal(manifest.verificationReceipt[0].exitCode,0);
     const outputMessage=body.messages.findLast(m=>m.role==='tool'&&m.name==='read_file'&&body.messages.some(parent=>parent.tool_calls?.some(call=>
      call.id===m.tool_call_id&&JSON.parse(call.function.arguments).path===manifest.verificationReceipt[0].stdoutPath)));
     if(!outputMessage)message=call('read_file',{path:manifest.verificationReceipt[0].stdoutPath});
     else {assert.match(JSON.parse(outputMessage.content).content,/^CTMS_REPORT_VERIFIED\n$/);message=call('completion_review_submit',{verdict:'pass',reason:'原报告与真实命令回执一致',evidence:['CTMS_REPORT_VERIFIED'],dependencyScope:{complete:true,files:['unfinished.md']}});}
    }
   }
   res.writeHead(200,{'content-type':'application/json'});
   res.end(JSON.stringify({choices:[{message,finish_reason:'tool_calls'}]}));
  }catch(error){providerErrors.push(error.message);res.writeHead(400);res.end(error.message);}
 });
 await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>provider.close(resolve)));
 const executor=createDirectNodeWorkspace({projectRoot,reviewTurn:options=>{
  reviews++;
  return startDeepSeekTurn({...options,environment:{...options.environment,CODEX_HOME:codexHome,TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'none.env'),MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:''},
   completionReviewReadonlyFactory:opts=>createCompletionReviewReadonly({...opts,platform:'unsupported'}),
   runtimeFactory:opts=>createAgentRuntime({...opts,homeDir:root})});
 },repairTurn:async options=>{
  assert.equal(++repairs,1,'a missing review tool must not cause 14 business repairs');
  assert.match(options.prompt,/仅恢复验收证据/);
  assert.equal(await readFile(path.join(options.cwd,'unfinished.md'),'utf8'),report);
  const program=`require('node:assert/strict').equal(require('node:fs').readFileSync('unfinished.md','utf8'),${JSON.stringify(report)});console.log('CTMS_REPORT_VERIFIED');`;
  const structuredOutput=JSON.stringify({event:'completed',evidence:'原报告保留，仅补齐真实验证回执',verificationCommands:[{id:'ctms',command:`${JSON.stringify(process.execPath)} -e ${JSON.stringify(program)}`}]});
  assert.equal(await options.completionGuard({structuredOutput}),undefined);
  return {status:'completed',structuredOutput,output:'原报告保留，仅补齐真实验证回执'};
 }});
 const state=await executor.prepare('ctms');
 const result=await executor.finish(state,{nodeId:'ROOT',status:'completed',objective:'修复unfinished.md证据项并完成相关核验'});
 assert.deepEqual(providerErrors,[]);assert.equal(result.status,'completed');
 assert.equal(reviews,2);assert.equal(repairs,1);assert.equal(requests,5);
 assert.equal(await readFile(path.join(projectRoot,'unfinished.md'),'utf8'),report);
});
