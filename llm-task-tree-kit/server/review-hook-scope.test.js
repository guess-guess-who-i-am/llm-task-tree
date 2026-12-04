import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,copyFile,rm,readdir} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createAgentRuntime} from './agent-runtime.js';
import {createSharedAgentRuntime} from './shared-agent-worker.js';
import {startDeepSeekTurn} from './deepseek-run.js';

for(const shared of [false,true])test(`review executes shipped and global hooks with its bound tree (${shared?'shared':'local'})`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-hook-scope-')),cwd=path.join(root,'project'),home=path.join(root,'home');
 await mkdir(path.join(cwd,'.codex/hooks'),{recursive:true});await mkdir(home);
 await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n## ROOT - 真实任务\n- Problem: 查验成果\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n');
 await mkdir(path.join(cwd,'subtrees'));
 for(const name of ['turn-start','stop-postflight'])await copyFile(new URL('../templates/codex/hooks/'+name+'.mjs',import.meta.url),path.join(cwd,'.codex/hooks/'+name+'.mjs'));
 await writeFile(path.join(cwd,'.codex/hooks.json'),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:'node .codex/hooks/turn-start.mjs'}]}],Stop:[{hooks:[{type:'command',command:'node .codex/hooks/stop-postflight.mjs'}]}]}}));
 await writeFile(path.join(home,'global.cjs'),`console.log(JSON.stringify({additionalContext:'GLOBAL_STILL_RUNS'}));`);
 await writeFile(path.join(home,'hooks.json'),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:'node '+JSON.stringify(path.join(home,'global.cjs'))}]}]}}));
 const options={cwd,homeDir:home,codexHome:home};
 const runtime=shared?await createSharedAgentRuntime({...options,socketPath:path.join(root,'worker.sock')}):await createAgentRuntime({...options,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
 t.after(async()=>{await runtime.close();if(shared)try{process.kill(runtime.worker.pid,'SIGTERM');}catch{}await rm(root,{recursive:true,force:true});});
 const input={session_id:'review',turn_id:'one',execution_mode:'review',execution_tree_file:'task-tree.md',execution_node_id:'ROOT'};
 const start=await runtime.hooks('UserPromptSubmit',input);
 assert.equal(start.blocked,false);assert.match(start.context,/GLOBAL_STILL_RUNS/);
 assert.ok(start.reports.every(r=>r.ok&&!r.skipped));
 assert.match(start.context,/ROOT/);
 const stop=await runtime.hooks('Stop',{...input,completion_review:{verdict:'pass',reason:'实际产物满足目标'}});
 assert.equal(stop.blocked,false);assert.ok(stop.reports.every(r=>r.ok&&!r.skipped));
 assert.equal((await readdir(cwd)).includes('.task-tree-maintenance'),true,'real hooks run in the isolated review candidate');
 // Ordinary execution still gets the actual error: never switch its assignment to another tree.
 for(const execution_mode of ['worker','review'])await assert.rejects(runtime.hooks('UserPromptSubmit',{...input,execution_mode,execution_tree_file:'subtrees/lab-overview.md'}),/ENOENT/);
 if(!shared){
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return new Response(JSON.stringify({choices:[{index:0,message:{role:'assistant',content:'',tool_calls:[{id:'review-final',type:'function',function:{name:'completion_review_submit',arguments:JSON.stringify({verdict:'pass',reason:'已核对宿主提供的实际交付证据',evidence:['fixture-verified']})}}]},finish_reason:'tool_calls'}],usage:{prompt_tokens:20,completion_tokens:10}}),{headers:{'content-type':'application/json'}});});
  const result=await startDeepSeekTurn({cwd,prompt:'只读核对指定候选',completionReview:true,waitForCompletion:true,
   runtimeFactory:async()=>runtime,
   environment:{MODEL_AGENT_MAIN_BASE_URL:'https://fixture.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',TASK_TREE_CONTEXT_TREE_FILE:input.execution_tree_file,TASK_TREE_CONTEXT_NODE_ID:'ROOT'},
   agentCapacityOptions:{socketPath:path.join(root,'cap.sock')},providerCircuitOptions:{directory:path.join(root,'circuit')}});
  assert.equal(result.status,'completed',result.error?.message);assert.equal(calls,1);
  assert.equal(JSON.parse(result.structuredOutput).verdict,'pass');
  assert.ok(result.timing.hooks.flatMap(h=>h.reports).every(r=>r.ok&&!r.skipped));
 }
});

test('custom project hooks named like the managed hook still run and may block review',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'review-custom-hook-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await mkdir(path.join(root,'.codex/hooks'),{recursive:true});
 await writeFile(path.join(root,'.codex/hooks/turn-start.mjs'),`console.log(JSON.stringify({decision:'block',reason:'CUSTOM_CHECK_REQUIRED'}));`);
 await writeFile(path.join(root,'.codex/hooks.json'),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:'node .codex/hooks/turn-start.mjs'}]}]}}));
 const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:path.join(root,'home'),treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});t.after(()=>runtime.close());
 const result=await runtime.hooks('UserPromptSubmit',{execution_mode:'review'});
 assert.equal(result.blocked,true);assert.match(result.context,/CUSTOM_CHECK_REQUIRED/);
});
