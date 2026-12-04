import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {StringDecoder} from 'node:string_decoder';
import {startDeepSeekTurn} from './deepseek-run.js';
import {AGENT_DIRECTORY_TOOLS} from './agent-directory.js';

test('model transport preserves a long retained-agent directory and its complete requested report',{timeout:15000},async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'agent-projection-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const directory = '【已保留的子 Agent 名录】' + '完整任务背景。'.repeat(2000) + '目录末尾事实 ZX-17';
  const report = '旧 Agent 完整交付。'.repeat(1000) + '报告末尾事实 AB-29';
  const bodies=[],provider=http.createServer(async(req,res)=>{
    // Decode across chunk boundaries: a multi-byte character can straddle two
    // network chunks, and concatenating per-chunk strings would corrupt it.
    const decoder=new StringDecoder('utf8');let raw='';for await(const chunk of req)raw+=decoder.write(chunk);raw+=decoder.end();
    const body=JSON.parse(raw);bodies.push(body);
    const prior=body.messages.find(m=>m.role==='tool'&&m.name==='agent_read');
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{message:prior?{content:'已复用报告。'}:{tool_calls:[{id:'lookup',type:'function',
      function:{name:'agent_read',arguments:JSON.stringify({agentId:'fixture',detail:'latest'})}}]},finish_reason:prior?'stop':'tool_calls'}]}));
  });
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const result=await startDeepSeekTurn({cwd:root,prompt:'原Agent做过什么？',waitForCompletion:true,tools:AGENT_DIRECTORY_TOOLS,
    toolHandler:async name=>{assert.equal(name,'agent_read');return {report};},
    environment:{CODEX_HOME:root,TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'none.env'),TASK_TREE_API_CONNECTIONS_FILE:path.join(root,'none.json'),
      MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${provider.address().port}`,MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
    runtimeFactory:async()=>({systemPrompt:directory,skillCount:0,hookSources:[],tools:[],hooks:async()=>({blocked:false,context:''}),close:async()=>{}})});
  assert.equal(result.status,'completed',result.error?.message);assert.equal(bodies.length,2);
  for(const body of bodies)assert.ok(body.messages.some(m=>typeof m.content==='string'&&m.content.includes(directory)),
    'the complete directory remains contiguous inside the runtime system rules');
  const receipt=bodies[1].messages.filter(m=>m.role==='tool'&&m.name==='agent_read');
  assert.equal(receipt.length,1);assert.equal(JSON.parse(receipt[0].content).report,report);
  assert.ok(bodies[1].messages.some(m=>m.tool_calls?.some(call=>call.id===receipt[0].tool_call_id)));
});
