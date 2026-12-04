import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {startDeepSeekTurn} from './deepseek-run.js';
import {createSharedAgentRuntime} from './shared-agent-worker.js';
import {serveAgentCapacity} from './agent-capacity.js';

test('shared IDE engine periodically finds a real installed method, reads it and repairs the original output',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'resource-engine-e2e-')),home=path.join(root,'home'),project=path.join(root,'project');
 await mkdir(project);await mkdir(path.join(home,'hooks'),{recursive:true});
 const method=path.join(project,'llm-task-tree/skills/repair-answer/SKILL.md');await mkdir(path.dirname(method),{recursive:true});
 await writeFile(method,'---\nname: repair-answer\ndescription: 修复本项目的答案文件\n---\n把原任务的 value.txt 写成 42，然后读取确认。');
 await writeFile(path.join(project,'value.txt'),'0');
 await writeFile(path.join(home,'hooks/skill-router.mjs'),`let raw='';for await(const c of process.stdin)raw+=c;const i=JSON.parse(raw);if(!i.prompt.includes('value.txt')||i.hook_event_name!=='UserPromptSubmit')process.exit(2);console.log(JSON.stringify({hookSpecificOutput:{additionalContext:${JSON.stringify('- repair-answer [Skill]\n  Read: '+method)}}}));`);
 // A periodic search must not dispatch unrelated lifecycle side effects.
 await writeFile(path.join(home,'hooks/hook-dispatch.mjs'),`throw Error('do not replay dispatcher');`);
 const capacity=await serveAgentCapacity(path.join(root,'cap.sock'),{idleGraceMs:0});let runtime;
 t.after(async()=>{await runtime?.close();if(runtime)try{process.kill(runtime.worker.pid,'SIGTERM');}catch{}await capacity.close();await rm(root,{recursive:true,force:true});});
 const requests=[],events=[];
 const response=(name,args)=>({content:'继续修复 value.txt 的实际输出',tool_calls:[{id:'call-'+requests.length,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
 t.mock.method(globalThis,'fetch',async(_url,init)=>{
  const request=JSON.parse(init.body);requests.push(request);
  const periodic=request.messages.find(m=>m.role==='system'&&m.content?.startsWith('【当前问题的可选资源推荐】'));
  let message;
  if(requests.length<=4){
   // Simulate normal inference latency while the real router process runs.
   await new Promise(resolve=>setTimeout(resolve,80));message=response('read_file',{path:'value.txt'});
  }else if(!request.messages.some(m=>m.role==='tool'&&m.name==='skills_read')){
   assert.match(periodic?.content||'',/repair-answer/);message=response('skills_read',{name:method});
  }else if(!request.messages.some(m=>m.role==='tool'&&m.name==='exec_command')){
   message=response('exec_command',{command:`"${process.execPath}" -e "require('node:fs').writeFileSync('value.txt','42')"`});
  }else message={content:'原任务 value.txt 已修复为42'};
  return new Response(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}),{headers:{'content-type':'application/json'}});
 });
 const result=await startDeepSeekTurn({cwd:project,prompt:'修复 value.txt，让实际输出为42',persistDialogue:false,allowAnswerOnly:false,waitForCompletion:true,
  environment:{CODEX_HOME:home,TASK_TREE_GLOBAL_ENV_FILE:path.join(root,'absent.env'),MODEL_AGENT_MAIN_BASE_URL:'https://resource-test.invalid',MODEL_AGENT_MAIN_API_KEY:'fixture',MODEL_AGENT_MAIN_MODEL:'fixture-model'},
  agentCapacityOptions:{socketPath:path.join(root,'cap.sock')},providerCircuitOptions:{directory:path.join(root,'circuit')},
  runtimeFactory:async options=>runtime=await createSharedAgentRuntime({...options,codexHome:home,homeDir:root,socketPath:path.join(root,'runtime.sock')}),
  onNotification:event=>events.push(event)});
 assert.equal(result.status,'completed',result.error?.message);assert.equal(await readFile(path.join(project,'value.txt'),'utf8'),'42');
 assert.equal(requests.length,7,'only business tool calls and final answer, no search-only model requests');
 assert.ok(events.some(e=>e.method==='resources/search-completed'&&e.params.status==='completed'));
 assert.ok(events.some(e=>e.method==='tool/completed'&&e.params.toolName==='skills_read'));
 assert.ok(requests.every(r=>r.tools.some(t=>t.function.name==='exec_command')),'resource discovery never removes execution tools');
});
