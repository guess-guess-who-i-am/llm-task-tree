import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {startDeepSeekTurn} from '../server/deepseek-run.js';
test('独立记忆审查的完整输入模式不注入宿主树',async()=>{
 const cwd=await mkdtemp(path.join(tmpdir(),'recall-audit-isolation-'));let observed;
 const server=createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;observed=JSON.parse(body);
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end('data: '+JSON.stringify({choices:[{delta:{tool_calls:[{index:0,id:'c1',type:'function',function:{name:'structured_result_submit',arguments:'{"ok":true}'}}]},finish_reason:'tool_calls'}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}})+'\n\ndata: [DONE]\n\n');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n## ROOT - HOST_TREE_MUST_NOT_ENTER_AUDIT\n- Problem: 宿主任务不是审查样本\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
  const r=await startDeepSeekTurn({cwd,historyPolicy:'full',waitForCompletion:true,
   environment:{MODEL_AGENT_MAIN_BASE_URL:'http://127.0.0.1:'+server.address().port,MODEL_AGENT_MAIN_API_KEY:'synthetic-test-key',MODEL_AGENT_MAIN_MODEL:'synthetic-model',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
   messages:[{role:'user',content:'ONLY_SUPPLIED_AUDIT_SAMPLE'}],outputSchema:{type:'object',properties:{ok:{type:'boolean'}},required:['ok']},
   runtimeFactory:async()=>({systemPrompt:'独立审查',tools:[],skillCount:0,hookSources:[],hooks:async()=>({context:'',blocked:false})})});
  assert.equal(r.status,'completed');assert.ok(JSON.stringify(observed.messages).includes('ONLY_SUPPLIED_AUDIT_SAMPLE'));
  assert.ok(!JSON.stringify(observed.messages).includes('HOST_TREE_MUST_NOT_ENTER_AUDIT'));assert.equal(r.timing.historyProjection,undefined);
 }finally{await new Promise(resolve=>server.close(resolve));await rm(cwd,{recursive:true,force:true});}
});
