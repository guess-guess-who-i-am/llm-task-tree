import {createGitWorkspaceManager} from './parallel-worktree.js';
import {ALLOCATION_GUIDANCE,COMPARE_EXECUTION_TOOL} from './execution-allocation.js';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, appendFile, mkdir, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import {createHash} from 'node:crypto';
import {buildPlannerPrompt} from './codex-coordinator.js';
import { startDeepSeekTurn, loadDeepSeekConfig } from './deepseek-run.js';
import { estimateContextTokens } from './deepseek-context.js';
import {createWorkerDeliveryGuard,DELIVERY_BLOCKER_TOOL} from './execution-coordination.js';
import {serveAgentCapacity,acquireAgentSlot} from './agent-capacity.js';
import {WORKER_RESULT_SCHEMA} from './node-completion-review.js';
import {appendHostAssignment} from './active-user-history.js';
import {createCommandSessions} from './command-sessions.js';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createCompletionReviewReadonly,COMPLETION_REVIEW_READONLY_TOOLS} from './completion-review-readonly.js';
import {readRequestText} from './test-request-body.js';

const nativeFetch=globalThis.fetch;
let root,capacityBroker;
const previous = {};
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'deepseek-loop-test-'));
  capacityBroker=await serveAgentCapacity(path.join(root,'cap.sock'),{idleGraceMs:0});
  for (const key of ['TASK_TREE_GLOBAL_ENV_FILE', 'TASK_TREE_PROJECT_ROOT']) previous[key] = process.env[key];
  process.env.TASK_TREE_GLOBAL_ENV_FILE = path.join(root, '.env');
  process.env.TASK_TREE_PROJECT_ROOT = root;
});
after(async () => {
  await capacityBroker.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

const schema = (name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true } } });

for(const [producer,consumer] of [['web_search','task_tree_session'],['web_search_batch','task_tree_session'],['task_tree_node','task_tree_session'],['mcp_call_tool','mcp_session']])
test(`async capability closure exposes ${consumer} with selected ${producer} without granting unrelated tools`,async t=>{
 const state=await run(t,[json({content:'只读问题已回答'})],{executionMode:'consultation',runtimeToolNames:[producer],
  runtime:{tools:[producer,consumer,'exec_command','write_file'].map(schema)}});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 const names=state.requests[0].tools.map(tool=>tool.function.name);
 assert.ok(names.includes(consumer),'a selected producer must expose its result-consumer capability');
 assert.ok(!names.includes('exec_command'));assert.ok(!names.includes('write_file'));
});

for(const sessionTool of ['task_tree_session','mcp_session'])for(const failed of [false,true])
test(`finished async receipt is collected before inference: ${sessionTool}, failed=${failed}`,async t=>{
 let ready=false,consumed=false,starts=0,polls=0;
 const producer=sessionTool==='task_tree_session'?'web_search_batch':'mcp_call_tool';
 const state=await run(t,[json({tool_calls:[call(producer,{queries:['fixture']},'start')]},'tool_calls'),init=>{
  const messages=JSON.parse(init.body).messages,receipt=messages.findLast(m=>m.name===sessionTool);
  assert.ok(receipt,'final RPC result must reach the next inference without a model-only poll round');
  const value=JSON.parse(receipt.content);assert.equal(value.running,false);assert.equal(value.isError,failed);
  assert.equal(value.content[0].text,failed?'actual RPC failure':'actual search results');
  assert.equal(JSON.parse(messages.find(m=>m.tool_call_id==='start').content).running,true);
  return json({content:failed?'已说明实际检索失败':'已依据真实搜索结果比较'});
 }],{executionMode:'consultation',runtimeToolNames:[producer],runtime:{tools:[producer,sessionTool].map(schema),
  pendingCommands:()=>ready&&!consumed?[{sessionId:'rpc-result',tool:sessionTool,running:false,needsFinalReceipt:true}]:[],
  call:async(name,args)=>{if(name===producer){ready=true;starts++;return {running:true,sessionId:'rpc-result'};}
   assert.equal(name,sessionTool);assert.equal(args.action,'poll');consumed=true;polls++;
   return {running:false,isError:failed,content:[{type:'text',text:failed?'actual RPC failure':'actual search results'}]};}}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2);
 assert.equal(starts,1);assert.equal(polls,1);assert.ok(consumed);
 assert.ok(state.hooks.some(h=>h.event==='PreToolUse'&&h.input.tool_name===sessionTool));
 assert.ok(state.hooks.some(h=>h.event==='PostToolUse'&&h.input.tool_name===sessionTool));
});

test('an unreachable pending receipt fails once with the candidate preserved instead of replaying final answers',async t=>{
 let ready=false;
 const state=await run(t,[json({tool_calls:[call('read_file')]},'tool_calls'),json({content:'已经完成的比较结论，待宿主修复接口。'})],{
  runtime:{tools:[schema('read_file')],pendingCommands:()=>ready?[{tool:'unregistered_session',sessionId:'unreachable',running:false,needsFinalReceipt:true}]:[],
   call:async()=>{ready=true;return {ok:true,content:'actual evidence'};}}});
 assert.equal(state.requests.length,2,'must not ask the model to repair an unavailable host interface');
 assert.equal(state.result.status,'failed');assert.equal(state.result.error.code,'PENDING_TOOL_UNAVAILABLE');
 assert.ok(state.result.output.includes('已经完成的比较结论'));
});

test('unchanged finished receipt cannot cause repeated final-only inference after one explicit recovery opportunity',async t=>{
 let ready=false,polls=0;
 const state=await run(t,[json({tool_calls:[call('read_file')]},'tool_calls'),json({content:'已有比较结论'}),json({content:'已有比较结论'})],{
  runtime:{tools:['read_file','task_tree_session'].map(schema),pendingCommands:()=>ready?[{tool:'task_tree_session',sessionId:'stale',running:false,needsFinalReceipt:true}]:[],
   call:async name=>{if(name==='read_file'){ready=true;return {ok:true,content:'evidence'};}polls++;return {ok:false,error:'receipt unavailable'};}}});
 assert.equal(polls,1,'automatic collection does not retry unchanged failures');
 assert.equal(state.requests.length,3);assert.equal(state.result.status,'failed');
 assert.equal(state.result.error.code,'PENDING_TOOL_RECEIPT_UNRESOLVED');
});

test('no-match query receipts do not create a model failure-recovery round',async t=>{
 const state=await run(t,[json({tool_calls:[call('exec_command',{command:'rg missing file.txt'})]},'tool_calls'),
  json({content:'本范围没有匹配，已核对实际查询结果。'})],{tools:[schema('exec_command')],
  toolHandler:async()=>({ok:true,exitCode:1,outcome:'no-matches',stdout:'',stderr:''})});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,2);
 assert.ok(!state.requests[1].messages.some(m=>m.role==='system'&&m.content?.startsWith('【执行困难恢复】')));
 assert.equal(JSON.parse(state.requests[1].messages.find(m=>m.role==='tool').content).exitCode,1);
});

test('request diagnostics separate image bytes, text bytes, stream finish and protocol done without storing content',async t=>{
 const events=[{choices:[{delta:{reasoning_content:'思考'},finish_reason:null}]},
  {choices:[{delta:{content:'已核对'},finish_reason:'stop'}]}];
 const response=new Response(events.map(event=>`data: ${JSON.stringify(event)}\n\n`).join('')+'data: [DONE]\n\n',
  {headers:{'content-type':'text/event-stream'}});
 const state=await run(t,[response],{
  messages:[{role:'user',content:[{type:'text',text:'请检查图片'},{type:'image_url',image_url:{url:'data:image/png;base64,AABBCC'}}]}]});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 const round=state.result.timing.rounds[0];
 assert.equal(round.components.userImageCount,1);
 assert.equal(round.components.userImageBytes,Buffer.byteLength('data:image/png;base64,AABBCC'));
 assert.ok(round.components.userTextBytes>=Buffer.byteLength('请检查图片'));
 const wire=round.streamObservations;
 assert.ok(wire.chunks>0&&wire.bytes>0);
 assert.ok(wire.firstChunkMs<=wire.finishMs&&wire.finishMs<=wire.doneMs);
 assert.equal(wire.protocolComplete,true);
 assert.ok(wire.lastChunkMs>=wire.firstChunkMs);
 assert.ok(!JSON.stringify(wire).includes('思考'));
});

test('a stream finishing at EOF does not invent a protocol DONE observation',async t=>{
 const state=await run(t,[sse([{choices:[{delta:{content:'已核对'},finish_reason:'stop'}]}])]);
 assert.equal(state.result.status,'completed',state.result.error?.message);
 const wire=state.result.timing.rounds[0].streamObservations;
 assert.equal(wire.protocolComplete,false);
 assert.equal(wire.doneMs,undefined);
 assert.ok(wire.finishMs>=wire.firstChunkMs);
});

test('managed rules shared by runtime hooks and the execution scope are sent once with scope precedence',async t=>{
 const shared='[GLOBAL_ALWAYS_ON_ORIGINAL_EN_V3]\n'+'保留真实成果与用户目标。'.repeat(100)+'\n';
 const state=await run(t,[json({content:'已核对'})],{
  runtime:{systemPrompt:'RUNTIME_ONLY\n'+shared,
   hooks:async event=>({blocked:false,context:event==='UserPromptSubmit'?'HOOK_ONLY\n'+shared:''})},
  systemPrompt:'SCOPE_ONLY\n'+shared});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 const system=state.requests[0].messages.filter(m=>m.role==='system').map(m=>m.content).join('\n');
 assert.equal(system.split('[GLOBAL_ALWAYS_ON_ORIGINAL_EN_V3]').length-1,1);
 for(const unique of ['RUNTIME_ONLY','HOOK_ONLY','SCOPE_ONLY'])assert.ok(system.includes(unique));
 const scoped=state.requests[0].messages.find(m=>m.role==='system'&&m.content.includes('SCOPE_ONLY'));
 assert.ok(scoped.content.includes('SCOPE_ONLY')&&scoped.content.includes(shared.trimEnd()));
 assert.ok(state.result.timing.inputPrepared.instructionProjection.savedBytes>=Buffer.byteLength(shared.trimEnd())*2);
});

for(const guidance of [false,true])test(`research process guidance=${guidance} cannot create stop-only completion loops`,async t=>{
 const controller=new AbortController();
 const state=await run(t,[json({tool_calls:[call('apply_patch',{patch:'edit'})]},'tool_calls'),
  json({tool_calls:[call('exec_command',{command:'python3 -m unittest tests.test_articles -v'})]},'tool_calls'),
  json({content:'已交付并保留实际命令回执'}),()=>{controller.abort();return json({content:'unexpected retry'});}],{
  signal:controller.signal,processFeedback:{guidance},tools:['apply_patch','exec_command'].map(schema),
  toolHandler:async name=>name==='apply_patch'?{ok:true}:{ok:true,exitCode:0,stderr:'Ran 9 tests\nOK'},
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,3,'patch, verification, final response; no research-induced retry');
 assert.equal(state.notifications.some(n=>n.method==='execution/process-completion-blocked'),false);
 for(const request of state.requests){
  const advice=request.messages.filter(m=>m.role==='system'&&m.content?.startsWith('【当前过程证据】'));
  assert.equal(advice.length,guidance?1:0);
  for(const item of advice)assert.ok(Buffer.byteLength(item.content)<8000);
 }
 assert.equal(state.result.messages.filter(m=>m.role==='system'&&m.content?.startsWith('【当前过程证据】')).length,0,'request advice never persists in history');
});

test('ordinary execution does not enable research workspace snapshots or inject process scoring',async t=>{
 const state=await run(t,[json({tool_calls:[call('read_file',{path:'ordinary'})]},'tool_calls'),json({content:'已读取'})],{
  tools:[schema('read_file')],toolHandler:async()=>({ok:true,content:'ordinary evidence'})});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.notifications.some(n=>n.method==='execution/process-feedback'),false);
 assert.equal(state.requests.some(r=>r.messages.some(m=>m.content?.startsWith('【当前过程证据】'))),false);
});

test('optional research advice cannot bypass the actual delivery guard',async t=>{
 let implemented=false,guards=0;
 const state=await run(t,[json({content:'过早宣称完成'}),
  json({tool_calls:[call('implement')]},'tool_calls'),json({content:'实际产物已交付'})],{
  processFeedback:{guidance:true},tools:[schema('implement')],
  toolHandler:async()=>{implemented=true;return {ok:true};},
  completionGuard:async()=>{guards++;return implemented?null:{status:'missing',signature:'missing-artifact',message:'必须先实际生成产物'};}
 });
 assert.equal(state.result.status,'completed');assert.equal(guards,2);
 assert.equal(state.requests.length,3);assert.equal(implemented,true);
 assert.equal(state.notifications.filter(n=>n.method==='execution/continuing'&&n.params.reason==='delivery').length,1);
});

test('restored model context discards obsolete process system state while retaining actual user and tool evidence',async t=>{
 const note='【当前过程证据】'+JSON.stringify({schema:'ide-process-feedback/v1',goal:'STALE_PROCESS_STATE'.repeat(1000)});
 const messages=[{role:'user',content:'继续已有工作，不重做'},...Array.from({length:8},()=>({role:'system',content:note})),
  {role:'assistant',content:'已执行测试',tool_calls:[call('exec_command',{command:'python3 -m unittest tests.test_articles -v'},'saved-test')]},
  {role:'tool',tool_call_id:'saved-test',name:'exec_command',content:'{"ok":true,"exitCode":0}'},
  {role:'user',content:'用户引用【当前过程证据】仍然是原始需求'}];
 const state=await run(t,[json({content:'基于已有证据继续交付'})],{messages});
 assert.equal(state.result.status,'completed');assert.equal(state.requests.length,1);
 assert.equal(state.requests[0].messages.some(m=>m.role==='system'&&m.content?.startsWith('【当前过程证据】')),false);
 assert.ok(state.requests[0].messages.some(m=>m.role==='tool'&&m.tool_call_id==='saved-test'&&m.content.includes('exitCode')));
 assert.ok(state.requests[0].messages.some(m=>m.role==='user'&&m.content==='用户引用【当前过程证据】仍然是原始需求'));
});

for(const review of [true,false])for(const exitCode of [0,7])test(`host collects finished ${review?'review':'inspection'} commands before inference, exit ${exitCode}`,async t=>{
 const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
 let starts=0,collections=0;
 const commands=createCommandSessions({spawnCommand:()=>{starts++;return child;}});
 const startTool=review?'completion_review_verify':'inspect_command',sessionTool=review?'completion_review_session':'inspect_command_session';
 await writeFile(path.join(root,'independent'),'independent evidence');
 const finalResponse=()=>review?json({tool_calls:[call('completion_review_submit',{verdict:exitCode?'failed':'pass',goalSatisfied:exitCode===0,reason:'实际退出结果',evidence:['verified output'],...(exitCode?{issues:[{id:'exit',problem:'命令退出7'}]}:{})})]},'tool_calls'):json({content:'已依据最终回执答复'});
 const evaluate=init=>{
  const messages=JSON.parse(init.body).messages,receipt=messages.findLast(m=>m.name===sessionTool);
  if(!receipt){const first=JSON.parse(messages.find(m=>m.tool_call_id==='start').content);return json({tool_calls:[call(sessionTool,{sessionId:first.sessionId,action:'poll',waitMs:0})]},'tool_calls');}
  const final=JSON.parse(receipt.content);
  assert.equal(final.exitCode,exitCode);assert.equal(final.ok,exitCode===0);assert.equal(final.stdout,'verified output');assert.equal(final.stderr,exitCode?'actual defect':'');
  assert.equal(JSON.parse(messages.find(m=>m.tool_call_id==='start').content).running,true);
  return finalResponse();
 };
 const state=await run(t,[json({tool_calls:[call(startTool,{command:'fixture verification',...(review?{testWorkspace:false}:{}),yieldMs:0},'start'),call('read_file',{path:'independent'},'read')]},'tool_calls'),evaluate,evaluate],{completionReview:review,allowAnswerOnly:!review,tools:[schema('read_file')],
  toolHandler:async()=>{child.stdout.write('verified output');if(exitCode)child.stderr.write('actual defect');child.emit('exit',exitCode,null);child.emit('close',exitCode,null);return {ok:true,content:'independent evidence'};},
  completionReviewReadonlyFactory:async()=>({tools:COMPLETION_REVIEW_READONLY_TOOLS,readRoots:()=>[],pendingCommands:()=>commands.pending(),close:()=>commands.close(),
   call:async(name,args)=>{if(name==='completion_review_verify')return commands.start(args.command,args);assert.equal(name,'completion_review_session');collections++;return commands.control(args);}})});
 if(process.env.TASK_TREE_RECEIPT_EXPERIMENT_REPORT)await appendFile(process.env.TASK_TREE_RECEIPT_EXPERIMENT_REPORT,JSON.stringify({owner:review?'review':'inspection',exitCode,requests:state.requests.length,starts,collections,status:state.result.status,totalMs:state.result.timing.totalMs})+'\n');
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2,'finished output must not need a collection-only inference');assert.equal(starts,1);assert.equal(collections,1);
 assert.ok(state.hooks.some(h=>h.event==='PreToolUse'&&h.input.tool_name===sessionTool));assert.ok(state.hooks.some(h=>h.event==='PostToolUse'&&h.input.tool_name===sessionTool));
});

test('automatic receipts remain scoped to owners even when session IDs collide',async t=>{
 let ready=false;const consumed=new Set();
 const pending=owner=>ready&&!consumed.has(owner)?[{sessionId:'same-id',running:false,needsFinalReceipt:true}]:[];
 const result=owner=>{consumed.add(owner);return {ok:true,running:false,exitCode:0,stdout:owner};};
 const state=await run(t,[json({tool_calls:[call('read_file',{path:'independent'})]},'tool_calls'),init=>{
  const messages=JSON.parse(init.body).messages;
  for(const tool of ['command_session','inspect_command_session'])assert.equal(JSON.parse(messages.find(m=>m.name===tool).content).stdout,tool);
  return json({content:'已取得两份独立回执'});
 }],{tools:[schema('read_file')],toolHandler:async()=>{ready=true;return {ok:true,content:'evidence'};},
  runtime:{tools:[schema('command_session')],pendingCommands:()=>pending('command_session'),call:async name=>result(name)},
  completionReviewReadonlyFactory:async()=>({tools:COMPLETION_REVIEW_READONLY_TOOLS,readRoots:()=>[],pendingCommands:()=>pending('inspect_command_session'),
   close:async()=>{},call:async name=>{assert.equal(name,'completion_review_session');return result('inspect_command_session');}})});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(consumed.size,2);assert.equal(state.requests.length,2);
});

for(const exitCode of [0,7])test(`premature completion collects a near-finished noninteractive command before asking the model again, exit ${exitCode}`,async t=>{
 const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
 let starts=0,collections=0;
 const commands=createCommandSessions({spawnCommand:()=>{starts++;return child;}});t.after(()=>commands.close());
 const reconsider=init=>{
  const messages=JSON.parse(init.body).messages;
  const receipt=messages.findLast(m=>m.name==='command_session');
  if(!receipt){const yielded=JSON.parse(messages.find(m=>m.tool_call_id==='start').content);
   return json({tool_calls:[call('command_session',{sessionId:yielded.sessionId,action:'poll',waitMs:1000})]},'tool_calls');}
  const final=JSON.parse(receipt.content);
  assert.equal(final.exitCode,exitCode);assert.equal(final.ok,exitCode===0);
  assert.equal(final.stdout,'real command output');assert.equal(final.stderr,exitCode?'verification failed':'');
  return json({content:exitCode?'已查证失败':'已查证通过'});
 };
 const state=await run(t,[json({tool_calls:[call('exec_command',{command:'fixture',yieldMs:0},'start')]},'tool_calls'),
  json({content:'未见回执就尝试完成'}),reconsider,reconsider],{
  runtime:{tools:['exec_command','command_session'].map(schema),pendingCommands:()=>commands.pending(),call:async(name,args)=>{
   if(name==='exec_command')return commands.start(args.command,args);
   collections++;
   setImmediate(()=>{child.stdout.write('real command output');if(exitCode)child.stderr.write('verification failed');child.emit('close',exitCode,null);});
   return commands.control(args);
  }}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,3,'no model round solely to request the command result');
 assert.equal(starts,1);assert.equal(collections,1);assert.deepEqual(commands.pending(),[]);
 assert.equal(state.hooks.filter(h=>h.event==='PreToolUse'&&h.input.tool_name==='command_session').length,1);
 assert.doesNotMatch(state.result.output,/未见回执/);
});

for(const mode of ['running','interactive','hook-denied'])test(`premature completion does not loop or hide ${mode} command sessions`,async t=>{
 let running=false,attempts=0;
 const state=await run(t,[json({tool_calls:[call('exec_command',{command:'fixture'})]},'tool_calls'),
  json({content:'过早完成'}),json({content:'再次过早完成'}),init=>{
   const messages=JSON.parse(init.body).messages;
   const receipts=messages.filter(m=>m.name==='command_session');
   assert.equal(receipts.length,mode==='interactive'?0:1);
   if(mode==='hook-denied')assert.match(receipts[0].content,/需要人工核对/);
   return json({tool_calls:[call('command_session',{sessionId:'held',action:'stop'})]},'tool_calls');
  },json({content:'已处理未结束的命令'})],{
  runtime:{tools:['exec_command','command_session'].map(schema),
   hooks:async(event,input)=>{
    if(event!=='PreToolUse'||input.tool_name!=='command_session'||input.tool_input.action!=='poll')return {blocked:false};
    attempts++;assert.equal(input.tool_input.waitMs,1000);
    return {blocked:mode==='hook-denied',context:'需要人工核对'};
   },
   pendingCommands:()=>running?[{sessionId:'held',running:true,needsFinalReceipt:true,interactive:mode==='interactive'}]:[],
   call:async(name,args)=>{
    if(name==='exec_command')running=true;
    if(args.action==='stop')running=false;
    return {ok:true,running,sessionId:'held',...(!running?{exitCode:null,cancelled:true}:{})};
   }}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(attempts,mode==='interactive'?0:1);assert.equal(running,false);
});

for(const asynchronous of [false,true])test(`one receipt owner's ${asynchronous?'async':'sync'} snapshot failure does not suppress another owner's finished output`,async t=>{
 let ready=false,consumed=false,failed=false;
 const state=await run(t,[json({tool_calls:[call('read_file',{path:'independent'})]},'tool_calls'),init=>{
  assert.equal(JSON.parse(JSON.parse(init.body).messages.find(m=>m.name==='command_session').content).stdout,'actual output');
  return json({content:'其他会话结果仍可取得'});
 }],{tools:[schema('read_file')],toolHandler:async()=>{ready=true;return {ok:true,content:'evidence'};},
  runtime:{tools:[schema('command_session')],pendingCommands:()=>ready&&!consumed?[{sessionId:'finished',running:false,needsFinalReceipt:true}]:[],
   call:async()=>{consumed=true;return {ok:true,running:false,exitCode:0,stdout:'actual output'};}},
  completionReviewReadonlyFactory:async()=>({tools:COMPLETION_REVIEW_READONLY_TOOLS,readRoots:()=>[],pendingCommands:()=>{
   if(ready&&!failed){failed=true;if(asynchronous)return Promise.reject(Error('snapshot unavailable'));throw Error('snapshot unavailable');}return [];
  },close:async()=>{}})});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2);
 assert.ok(state.notifications.some(n=>n.method==='tools/final-receipt-check-failed'&&n.params.toolName==='inspect_command_session'));
});

test('a rejected automatic review receipt remains available for explicit recovery without automatic retry',async t=>{
 let ready=false,consumed=false,attempts=0,collections=0;
 await writeFile(path.join(root,'independent'),'independent evidence');
 const verdict={verdict:'pass',goalSatisfied:true,reason:'取得真实回执',evidence:['actual final output']};
 const state=await run(t,[json({tool_calls:[call('read_file',{path:'independent'})]},'tool_calls'),init=>{
  const receipt=JSON.parse(JSON.parse(init.body).messages.find(m=>m.name==='completion_review_session').content);assert.equal(receipt.ok,false);
  return json({tool_calls:[call('read_file',{path:'independent'})]},'tool_calls');
 },()=>{assert.equal(attempts,1,'the host must not retry a denied automatic action');return json({tool_calls:[call('completion_review_session',{sessionId:'finished',action:'poll',waitMs:0})]},'tool_calls');},
 json({tool_calls:[call('completion_review_submit',verdict)]},'tool_calls')],{completionReview:true,tools:[schema('read_file')],
  toolHandler:async()=>{ready=true;return {ok:true,content:'evidence'};},runtime:{hooks:async(event,input)=>{
   if(event==='PreToolUse'&&input.tool_name==='completion_review_session'&&++attempts===1)return {blocked:true,context:'explicit recovery required'};
   return {blocked:false,context:''};}},
  completionReviewReadonlyFactory:async()=>({tools:COMPLETION_REVIEW_READONLY_TOOLS,readRoots:()=>[],pendingCommands:()=>ready&&!consumed?[{sessionId:'finished',running:false,needsFinalReceipt:true}]:[],
   close:async()=>{},call:async()=>{collections++;consumed=true;return {ok:true,running:false,exitCode:0,stdout:'actual final output'};}})});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(attempts,2);assert.equal(collections,1);
});

test('host collects finished command receipts before inference without replay, lost failures or rewriting earlier receipts',async t=>{
 for(const exitCode of [0,9]){
  const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
  let starts=0,collections=0;
  const commands=createCommandSessions({spawnCommand:()=>{starts++;return child;}});t.after(()=>commands.close());
  const state=await run(t,[json({tool_calls:[call('exec_command',{command:'simulated-test',yieldMs:0},'start'),call('read_file',{path:'independent'},'read')]},'tool_calls'),init=>{
   const messages=JSON.parse(init.body).messages,receipt=messages.findLast(m=>m.name==='command_session');
   assert.ok(receipt,'already-finished output must reach this request without a model-only collection turn');
   const final=JSON.parse(receipt.content);assert.equal(final.exitCode,exitCode);assert.equal(final.ok,exitCode===0);
   assert.equal(final.stdout,'actual final output');assert.equal(final.stderr,exitCode?'actual failure':'');
   assert.equal(JSON.parse(messages.find(m=>m.tool_call_id==='start').content).running,true,'the earlier yielded receipt remains immutable');
   const source=messages.find(m=>m.role==='assistant'&&m.tool_calls?.some(c=>c.id===receipt.tool_call_id));assert.ok(source);
   return json({content:exitCode?'已读取失败原因':'已读取真实测试结果'});
  }],{tools:[schema('read_file')],toolHandler:async()=>{
   child.stdout.write('actual final output');if(exitCode)child.stderr.write('actual failure');child.emit('exit',exitCode,null);child.emit('close',exitCode,null);
   return {ok:true,content:'independent evidence'};
  },runtime:{tools:['exec_command','command_session'].map(schema),pendingCommands:()=>commands.pending(),call:async(name,args)=>{
   if(name==='exec_command')return commands.start(args.command,args);
   assert.equal(name,'command_session');collections++;return commands.control(args);
  }}});
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2);
  assert.equal(starts,1);assert.equal(collections,1);assert.deepEqual(commands.pending(),[]);
  assert.equal(state.hooks.filter(h=>h.event==='PreToolUse'&&h.input.tool_name==='command_session').length,1);
  assert.equal(state.hooks.filter(h=>h.event==='PostToolUse'&&h.input.tool_name==='command_session').length,1);
 }
});

test('blocked automatic final receipt is not retried on each round and leaves manual recovery available',async t=>{
 let ready=false,consumed=false,attempts=0,collections=0;
 const state=await run(t,[json({tool_calls:[call('read_file')]},'tool_calls'),json({tool_calls:[call('read_file')]},'tool_calls'),()=>{
  assert.equal(attempts,1,'a Hook rejection needs judgment, not the same automatic retry');
  return json({tool_calls:[call('command_session',{sessionId:'finished',action:'poll',waitMs:0})]},'tool_calls');
 },json({content:'已人工选择恢复收取'})],{tools:[schema('read_file')],toolHandler:async()=>{ready=true;return {ok:true,content:'new independent evidence'};},
 runtime:{tools:[schema('command_session')],pendingCommands:()=>ready&&!consumed?[{sessionId:'finished',running:false,needsFinalReceipt:true}]:[],
 hooks:async(event,input)=>{if(event==='PreToolUse'&&input.tool_name==='command_session'&&++attempts===1)return {blocked:true,context:'本次自动收取被拒绝'};return {blocked:false,context:''};},
 call:async()=>{collections++;consumed=true;return {ok:true,running:false,exitCode:0,stdout:'actual output'};}}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(attempts,2);assert.equal(collections,1);
});

test('review metadata correction preserves a concrete failed verdict without reopening evidence collection',async t=>{
  const verdict={verdict:'failed',goalSatisfied:false,reason:'实际入口返回0，应返回42',evidence:['原始命令输出0'],
    issues:[{id:'entry',problem:'入口返回值错误',files:['entry.js']}]};
  const submit=args=>json({tool_calls:[call('completion_review_submit',args)]},'tool_calls');
  const state=await run(t,[submit({...verdict,sources:[{url:'https://example.org'}]}),submit(verdict)],{
    completionReview:true,tools:[schema('read_file')],toolHandler:async()=>{throw Error('不应重新取证');}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(JSON.parse(state.result.structuredOutput).verdict,'failed');
  assert.deepEqual(JSON.parse(state.result.structuredOutput).issues,verdict.issues);
  assert.deepEqual(state.requests[1].tools.map(t=>t.function.name),['completion_review_submit']);
  assert.equal(state.notifications.filter(n=>n.method==='tool/started').length,0);
  assert.equal(state.notifications.find(n=>n.method==='model/continuing').params.reason,'final-format');
});

test('repeated review attachment rejection requests one typed replacement and locks the substantive verdict',async t=>{
  const verdict={verdict:'failed',reason:'入口仍返回0',evidence:['ACTUAL_COMMAND_RETURNED_0'],goalSatisfied:false,
    issues:[{id:'entry',problem:'入口应返回42',files:['entry.js']}]};
  const bad={...verdict,sources:[{url:'https://example.org'}]};
  const submit=args=>json({tool_calls:[call('completion_review_submit',args)]},'tool_calls');
  const state=await run(t,[submit(bad),submit(bad),init=>{
    const request=JSON.parse(init.body),terminal=request.tools.find(t=>t.function.name==='completion_review_submit');
    assert.deepEqual(Object.keys(terminal.function.parameters.properties),['replacement']);
    assert.equal(terminal.function.parameters.properties.replacement.type,'string');
    assert.match(terminal.function.description,/sources\[0\]\.finding/);
    assert.doesNotMatch(JSON.stringify(request.messages.filter(m=>m.role==='system')),/当前可调用完整目录/);
    return submit({replacement:'该资料说明接口返回要求'});
  }],{completionReview:true,tools:[schema('read_file')],toolHandler:async()=>assert.fail('不能重做取证')});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const final=JSON.parse(state.result.structuredOutput);
  for(const key of Object.keys(verdict))assert.deepEqual(final[key],verdict[key],key);
  assert.deepEqual(final.sources,[{url:'https://example.org',finding:'该资料说明接口返回要求'}]);
  assert.equal(state.requests.length,3);
  for(const request of state.requests){
    const notice=request.messages.filter(m=>m.role==='system'&&m.content?.startsWith('【本轮工具能力】')).at(-1);
    assert.ok(notice?.content.includes(`本次请求实际开放：${request.tools.map(t=>t.function.name).join('、')}。`));
  }
  if(process.env.TASK_TREE_RECOVERY_EXPERIMENT_REPORT){
    const bytes=value=>Buffer.byteLength(JSON.stringify(value));
    const full=state.requests[1].tools.find(t=>t.function.name==='completion_review_submit');
    const focused=state.requests[2].tools.find(t=>t.function.name==='completion_review_submit');
    await writeFile(process.env.TASK_TREE_RECOVERY_EXPERIMENT_REPORT,JSON.stringify({kind:'deterministic-runtime-replay',
      fullRetrySchemaBytes:bytes(full),focusedSchemaBytes:bytes(focused),fullRegeneratedArgumentsBytes:bytes(bad),
      replacementArgumentsBytes:bytes({replacement:'该资料说明接口返回要求'}),requests:state.requests.length,
      evidenceToolExecutions:state.notifications.filter(n=>n.method==='tool/started').length,
      verdictPreserved:final.verdict===verdict.verdict,issuesPreserved:JSON.stringify(final.issues)===JSON.stringify(verdict.issues),
      note:'真实运行器＋固定响应回放；字节不是token，无在线模型速度或成功率结论'},null,2));
  }
});

test('repeated contradictory review switches to a focused judgment with real evidence tools available',async t=>{
  const bad={verdict:'pass',goalSatisfied:false,reason:'尚未核实',evidence:['旧回执']};
  const submit=args=>json({tool_calls:[call('completion_review_submit',args)]},'tool_calls');
  let reads=0;
  const state=await run(t,[submit(bad),submit(bad),init=>{
    const request=JSON.parse(init.body),terminal=request.tools.find(t=>t.function.name==='completion_review_submit');
    assert.equal(request.tool_choice,'required','必须实际取证或提交修正，不空叙述');
    assert.ok(request.tools.some(t=>t.function.name==='read_file'));
    assert.ok(!terminal.function.parameters.properties.sources,'不再重写非核心附件');
    return json({tool_calls:[call('read_file')]},'tool_calls');
  },submit({verdict:'failed',goalSatisfied:false,reason:'入口缺失',evidence:['真实目录缺入口'],issues:[{id:'entry',problem:'缺少入口'}]})],{
    completionReview:true,tools:[schema('read_file')],toolHandler:async()=>{reads++;return {ok:true,content:'目录确实没有入口'};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(JSON.parse(state.result.structuredOutput).verdict,'failed');assert.equal(reads,1);
});

test('different invalid review narratives switch to actual action rather than unlimited auto narration',async t=>{
  const state=await run(t,[json({content:'还在检查甲'}),json({content:'还在检查乙'}),init=>{
    const request=JSON.parse(init.body);assert.equal(request.tool_choice,'required');
    assert.ok(request.tools.some(t=>t.function.name==='read_file'));
    return json({tool_calls:[call('read_file')]},'tool_calls');
  },json({tool_calls:[call('completion_review_submit',{verdict:'failed',goalSatisfied:false,reason:'入口缺失',evidence:['真实文件缺入口'],issues:[{id:'entry',problem:'入口缺失'}]})]},'tool_calls')],{
    completionReview:true,tools:[schema('read_file')],toolHandler:async()=>({ok:true,content:'入口不存在'})
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.result.timing.reviewRecoveries[0].mode,'judgment');
});

test('new input invalidates a frozen review and restores the complete current read-only contract',async t=>{
  const bad={verdict:'failed',goalSatisfied:false,reason:'旧入口缺失',evidence:['旧目录'],issues:[{id:'entry',problem:'旧入口缺失'}],sources:[{url:'https://example.org'}]};
  const submit=args=>json({tool_calls:[call('completion_review_submit',args)]},'tool_calls');let boundaries=0;
  const state=await run(t,[submit(bad),submit(bad),init=>{
    const request=JSON.parse(init.body),terminal=request.tools.find(t=>t.function.name==='completion_review_submit');
    assert.ok(terminal.function.parameters.properties.verdict);assert.ok(!terminal.function.parameters.properties.replacement);
    assert.ok(request.tools.some(t=>t.function.name==='read_file'));
    return submit({verdict:'pass',goalSatisfied:true,reason:'新入口已核实',evidence:['新入口真实成功回执']});
  }],{completionReview:true,tools:[schema('read_file')],beforeModelRequest:async()=>++boundaries===3?[{role:'user',content:'入口刚已修复，请核对新回执'}]:[]});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(JSON.parse(state.result.structuredOutput).verdict,'pass');
});

test('a complete typed review replacement at the output limit finishes without another generation',async t=>{
 const draft={verdict:'failed',goalSatisfied:false,reason:'入口缺失',evidence:['原始目录无入口'],issues:[{id:'entry',problem:'入口缺失'}],sources:[{url:'https://example.org'}]};
 const submit=(args,finish='tool_calls')=>json({tool_calls:[call('completion_review_submit',args)]},finish);
 const state=await run(t,[submit(draft),submit(draft),submit({replacement:'真实接口说明'},'length')],{completionReview:true});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,3);assert.equal(JSON.parse(state.result.structuredOutput).verdict,'failed');
 assert.equal(state.notifications.filter(n=>n.method==='model/tool-recovery').length,0);
});

test('first model request locally restores a referenced older reply across an unrelated intervening turn',async t=>{
  const messages=[{role:'user',content:'给我两个本地检索方案'},
    {role:'assistant',content:'方案一春芽采用线性扫描，方案二银杉采用倒排索引。'},
    {role:'user',content:'结果放在哪个文件'}, {role:'assistant',content:'report.md'},
    {role:'user',content:'按前面第二个方案，只回答代号和算法。'}];
  const state=await run(t,[json({content:'银杉，倒排索引'})],{messages,historyPolicy:'tree-user-history/v3'});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.ok(state.requests[0].messages.some(m=>m.role==='assistant'&&m.content===messages[1].content));
  assert.equal(state.requests.length,1);
  assert.equal(state.notifications.filter(x=>x.method==='tool/started').length,0);
  assert.equal(state.result.timing.historyPrefetch.restoredMessages,1);
});

test('first-request history prefetch keeps latest user correction after the old proposal and out of system authority',async t=>{
  const old='检索方案：旧版用倒排索引，路径 old.mjs。';
  const messages=[{role:'user',content:'提出检索方案'}, {role:'assistant',content:old},
    {role:'user',content:'更正：不用旧版倒排索引，改为线性扫描，路径 current.mjs。'},
    {role:'assistant',content:'已记住更正'}, {role:'user',content:'检索方案最后用的算法和路径是什么？'}];
  const state=await run(t,[json({content:'线性扫描，current.mjs'})],{messages,historyPolicy:'tree-user-history/v3'});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const input=state.requests[0].messages;
  assert.ok(input.some(m=>m.role==='assistant'&&m.content===old));
  assert.ok(!input.some(m=>m.role==='system'&&m.content?.includes(old)));
  assert.ok(input.findIndex(m=>m.content===old)<input.findIndex(m=>m.content===messages[2].content));
  assert.deepEqual(state.result.messages.slice(0,messages.length),messages);
});

test('a consumed tool failure notice does not keep directing later successful work into recovery',async t=>{
  const state=await run(t,[
    json({tool_calls:[call('read_file',{path:'missing.txt'},'failed-read')]},'tool_calls'),
    json({tool_calls:[call('read_file',{path:'actual.txt'},'successful-read')]},'tool_calls'),
    json({content:'已按实际资料回答'})
  ],{tools:[schema('read_file')],toolHandler:async(_name,args)=>args.path==='missing.txt'
    ?{ok:false,error:'ENOENT: missing.txt'}:{ok:true,content:'真实资料'}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.ok(state.requests[1].messages.some(m=>m.role==='system'&&m.content?.startsWith('【执行困难恢复】')));
  assert.ok(!state.requests[2].messages.some(m=>m.role==='system'&&m.content?.startsWith('【执行困难恢复】')),
    'one historical failure must not be reissued as a fresh current recovery requirement');
  assert.ok(state.requests[2].messages.some(m=>m.role==='tool'&&m.tool_call_id==='failed-read'),
    'the original failed receipt remains available; only repeated host advice expires');
});

test('Stop feedback stays host context and never becomes a new durable user request',async t=>{
  const saved=[];let stops=0;
  const state=await run(t,[json({content:'原始完成草稿'}),json({content:'补齐后实际完成'})],{
    prompt:'实际用户目标',runtime:{
      hooks:async event=>event==='Stop'&&++stops===1
        ?{blocked:true,context:'HOST_INTERNAL_REPAIR_REQUIREMENT'}:{blocked:false,context:''},
      saveDialogue:async(_id,messages)=>saved.push(structuredClone(messages))
    }
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(state.requests[1].messages.filter(m=>m.role==='user').map(m=>m.content),['实际用户目标']);
  assert.ok(state.requests[1].messages.some(m=>m.role==='system'&&m.content?.includes('HOST_INTERNAL_REPAIR_REQUIREMENT')));
  assert.ok(saved.length>0);
  for(const messages of saved)assert.ok(!messages.some(m=>m.role==='user'&&m.content.includes('HOST_INTERNAL_REPAIR_REQUIREMENT')));
});

test('a fresh tool failure still receives recovery advice after an older notice expires',async t=>{
  const state=await run(t,[
    json({tool_calls:[call('read_file',{path:'missing-first.txt'},'first-failure')]},'tool_calls'),
    json({tool_calls:[call('read_file',{path:'actual.txt'},'first-progress')]},'tool_calls'),
    json({tool_calls:[call('read_file',{path:'missing-second.txt'},'second-failure')]},'tool_calls'),
    json({tool_calls:[call('read_file',{path:'actual.txt'},'second-progress')]},'tool_calls'),
    json({content:'已恢复并完成'})
  ],{tools:[schema('read_file')],toolHandler:async(_name,args)=>args.path.startsWith('missing-')
    ?{ok:false,error:`ENOENT: ${args.path}`}:{ok:true,content:'真实资料'}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const advice=request=>request.messages.filter(m=>m.role==='system'&&m.content?.startsWith('【执行困难恢复】'));
  assert.match(advice(state.requests[1])[0].content,/first-failure/);
  assert.equal(advice(state.requests[2]).length,0);
  assert.equal(advice(state.requests[3]).length,1);
  assert.match(advice(state.requests[3])[0].content,/second-failure/);
  assert.doesNotMatch(advice(state.requests[3])[0].content,/first-failure/);
  assert.equal(advice(state.requests[4]).length,0);
});

test('isolated merge prompt is included once rather than duplicated as base and scope',async t=>{
  const state=await run(t,[json({content:'冲突处理完成'})],{
    executionMode:'merge-conflict',systemPrompt:'UNIQUE_MERGE_CONTRACT',runtimeToolNames:[],persistDialogue:false
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests[0].messages.map(m=>m.content||'').join('\n').split('UNIQUE_MERGE_CONTRACT').length-1,1);
});

test('bootstrap and lifecycle hooks leave scarce Agent capacity for ready model work',async t=>{
  const observations=[];
  const state=await run(t,[()=>{observations.push(['model',capacityBroker.stats().active]);return json({content:'完成'});}],{
    runtimeFactory:async()=>{
      observations.push(['bootstrap',capacityBroker.stats().active]);
      return {systemPrompt:'GLOBAL_RULE',skillCount:0,hookSources:[],tools:[],
        hooks:async event=>{observations.push([event,capacityBroker.stats().active]);return {blocked:false,context:''};}};
    }
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(observations.find(([name])=>name==='model')[1],1);
  for(const [name,active] of observations.filter(([name])=>name!=='model'))assert.equal(active,0,name+' must not occupy inference capacity');
});

test('delegated routing uses the actual subtask while the model retains its complete execution context',async t=>{
  const task='修复认证响应的中文字符集解码并验证';
  const full=task+'\n【共享交接资料】UNRELATED_HANDOFF_MATERIAL';
  const state=await run(t,[json({content:'完成'})],{prompt:full,routingPrompt:task});
  assert.equal(state.hooks.find(h=>h.event==='UserPromptSubmit').input.prompt,task);
  assert.ok(state.requests[0].messages.some(m=>m.content?.includes('UNRELATED_HANDOFF_MATERIAL')));
  assert.equal(state.requests[0].max_completion_tokens,undefined,'worker reasoning is not capped to hide latency');
});

test('resource discovery refreshes after three responses using current problems without extra model or lifecycle rounds',async t=>{
 const queries=[];
 const steps=Array.from({length:8},(_,i)=>json({content:i<3?'定位进程退出事件':'核对新的接口返回形状',tool_calls:[call('exec_command',{command:'PRIVATE_COMMAND'},'step-'+i)]},'tool_calls'));
 const state=await run(t,[...steps,json({content:'已完成'})],{
  prompt:'分支执行正文含PRIVATE_HANDOFF',routingPrompt:'修复命令挂起并返回结果',tools:[schema('exec_command')],
  runtime:{tools:[schema('skills_list')],call:async(name,args)=>{
   assert.equal(name,'skills_list');queries.push(args.query);
   return {recommendations:'RESOURCE_METHOD_'+queries.length,discovery:{status:'completed',resultCount:1}};
  }},toolHandler:async(_name,_args)=>{await new Promise(resolve=>setImmediate(resolve));return {ok:false,error:'输出管道未关闭',stdout:'PRIVATE_PAGE'.repeat(5000)};}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,9);assert.equal(queries.length,2);
 assert.match(queries[0],/命令挂起/);assert.match(queries[0],/进程退出事件/);assert.match(queries[0],/输出管道未关闭/);
 assert.doesNotMatch(queries.join('\n'),/PRIVATE_/);assert.match(queries[1],/接口返回形状/);
 const advice=request=>request.messages.filter(m=>m.role==='system'&&m.content?.startsWith('【当前问题的可选资源推荐】'));
 assert.equal(advice(state.requests[2]).length,0);assert.match(advice(state.requests[4])[0]?.content||'',/RESOURCE_METHOD_1/);
 assert.equal(advice(state.requests[7]).length,1);assert.match(advice(state.requests[7])[0].content,/RESOURCE_METHOD_2/);
 assert.doesNotMatch(advice(state.requests[7])[0].content,/RESOURCE_METHOD_1/);
 assert.equal(state.hooks.filter(h=>h.event==='UserPromptSubmit').length,1);
 assert.deepEqual(state.notifications.filter(n=>n.method==='resources/search-started').map(n=>n.params.round),[3,6]);
});

test('slow optional resource discovery cannot gate model progress or add a final acknowledgement',async t=>{
 const deferred=Promise.withResolvers();let searches=0;
 const steps=Array.from({length:3},(_,i)=>json({tool_calls:[call('read_file',{},'read-'+i)]},'tool_calls'));
 const state=await run(t,[...steps,json({content:'完成'})],{tools:[schema('read_file')],toolHandler:async()=>({content:'小段证据'}),
  runtime:{tools:[schema('skills_list')],call:async()=>{searches++;return deferred.promise;}}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,4);assert.equal(searches,1);
 deferred.resolve({recommendations:'LATE_RESOURCE',discovery:{status:'completed'}});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(state.notifications.filter(n=>n.method==='resources/search-completed').length,0,'do not publish after completion');
});

test('supervision consumes its typed no-change completion without a model acknowledgement and still runs Stop',async t=>{
 const summary=JSON.stringify({summary:'无需干预，继续原分工'});
 const state=await run(t,[json({tool_calls:[{id:'observe',type:'function',function:{name:'task_tree_coordinate',arguments:'{"reason":"无需干预"}'}}]},'tool_calls')],{
  executionMode:'supervision',tools:[schema('task_tree_coordinate')],outputSchema:{type:'object',required:['summary'],properties:{summary:{type:'string'}},additionalProperties:false},
  toolHandler:async()=>({ok:true,changed:false,reason:'无需干预，继续原分工'})
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,1);
 assert.equal(state.result.structuredOutput,summary);
 assert.equal(state.hooks.filter(h=>h.event==='Stop').length,1,'observer still owns its global/custom Stop');
});

test('unchanged successful reads receive local evidence feedback without another judge or stopping execution',async t=>{
 let ordinal=0;
 const read=()=>json({tool_calls:[call('read_file',{path:'entry.js'},`observe-${++ordinal}`)]},'tool_calls');
 const state=await run(t,[read(),read(),read(),json({content:'依据既有内容继续实现'})],{
  tools:[schema('read_file')],toolHandler:async()=>({ok:true,content:'unchanged implementation'})
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,4);
 const hints=i=>state.requests[i].messages.filter(m=>m.role==='system'&&m.content?.startsWith('【重复观察回执】'));
 assert.equal(hints(1).length,0,'first useful observation is not a repeated observation');
 assert.equal(hints(2).length,1);
 assert.equal(hints(3).length,0,'same content does not buy repeated advice');
 assert.match(hints(2)[0].content,/不代表整个任务没有进展/);
 assert.match(hints(2)[0].content,/observe-1/);assert.match(hints(2)[0].content,/observe-2/);
 assert.equal(state.notifications.filter(n=>n.method==='execution/repeated-observation').length,2);
 assert.deepEqual(state.notifications.filter(n=>n.method==='execution/repeated-observation').map(n=>n.params.feedbackQueued),[true,false]);
});

test('new read content and repeated reads after an executed action are not labelled unchanged',async t=>{
 let content='old';const read=()=>json({tool_calls:[call('read_file',{path:'entry.js'})]},'tool_calls');
 const state=await run(t,[read(),read(),json({tool_calls:[call('edit_file')]},'tool_calls'),read(),json({content:'完成'})],{
  tools:[schema('read_file'),schema('edit_file')],toolHandler:async name=>name==='read_file'?{ok:true,content:content+='new'}:{ok:true}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.notifications.filter(n=>n.method==='execution/repeated-observation').length,0);
});

test('wire requests keep unchanged skill text once and preserve both hook receipts',async t=>{
 const body='真实技能步骤🙂\n'.repeat(280);
 const read=id=>json({tool_calls:[call('skills_read',{name:'validation'},id)]},'tool_calls');
 let reads=0;
 const state=await run(t,[read('skill-original'),read('skill-repeat'),json({content:'按已读方法完成验证'})],{
  tools:[schema('skills_read')],toolHandler:async()=>({path:'/project/validation/SKILL.md',content:body,hookContext:'当前 Hook '+ ++reads})
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,3);
 const skills=i=>state.requests[i].messages.filter(m=>m.role==='tool'&&m.name==='skills_read');
 assert.equal(skills(1)[0].content,skills(2)[0].content,'the cached wire prefix does not change');
 const [original,repeated]=skills(2).map(m=>JSON.parse(m.content));
 assert.equal(original.content,body);
 assert.equal(original.hookContext,'当前 Hook 1');
 assert.equal(repeated.hookContext,'当前 Hook 2');
 assert.equal(repeated.contentReference?.toolCallId,'skill-original');
 assert.equal(repeated.content,undefined);
 assert.equal(reads,2,'the actual skill refresh and hook still run');
});

for(const phase of ['PreToolUse','tool','PostToolUse'])test(`ready inference can run while another agent waits in ${phase}`,async t=>{
  const socketPath=path.join(root,`s${['PreToolUse','tool','PostToolUse'].indexOf(phase)}`,'c');
  const broker=await serveAgentCapacity(socketPath,{limit:1,idleGraceMs:0});
  t.after(()=>broker.close());
  let contender,started=false,overlapped=false,timer,markFetched;
  const fetched=new Promise(resolve=>{markFetched=resolve;});
  const compete=async()=>{
    if(started)return;started=true;
    contender=startDeepSeekTurn({prompt:'READY_CONTENDER',cwd:root,waitForCompletion:true,
      agentCapacityOptions:{socketPath},historyPolicy:'full',
      environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model'},
      providerCircuitOptions:{directory:path.join(root,`contender-${phase}`),rateLimitWindowMs:1,rateLimitSpacingMs:1},
      runtimeFactory:async()=>({systemPrompt:'fixture',skillCount:0,hookSources:[],tools:[],hooks:async()=>({blocked:false,context:''})})});
    overlapped=await Promise.race([fetched.then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),1000);})]);
    clearTimeout(timer);
  };
  const response=init=>{
    assert.equal(broker.stats().active,1,'every real model request still owns capacity');
    if(JSON.parse(init.body).messages.some(m=>m.content==='READY_CONTENDER'))markFetched();
    return json({content:'完成'});
  };
  const state=await run(t,[()=>{assert.equal(broker.stats().active,1);return json({tool_calls:[call('read_file')]},'tool_calls');},response,response],{
    agentCapacityOptions:{socketPath},tools:[schema('read_file')],
    runtime:{hooks:async event=>{if(event===phase)await compete();return {blocked:false,context:''};}},
    toolHandler:async()=>{if(phase==='tool')await compete();return {ok:true,content:'actual evidence'};}
  });
  const other=await contender;
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(other.status,'completed',other.error?.message);
  assert.equal(overlapped,true,`${phase} held the only inference permit while no inference was running`);
  assert.equal(broker.stats().peak,1,'the optimization never bypasses the host ceiling');
});

test('cancelling a tool batch never reacquires capacity held by another request',async t=>{
  const socketPath=path.join(root,'sc','c'),controller=new AbortController();
  const broker=await serveAgentCapacity(socketPath,{limit:1,idleGraceMs:0});
  let contender;
  t.after(async()=>{await contender?.release();await broker.close();});
  const state=await run(t,[json({tool_calls:[call('read_file')]},'tool_calls')],{
    signal:controller.signal,agentCapacityOptions:{socketPath},tools:[schema('read_file')],
    toolHandler:async()=>{
      contender=await acquireAgentSlot({socketPath});
      controller.abort(new DOMException('Stopped during tool','AbortError'));
      return {ok:true,content:'completed evidence'};
    }});
  assert.equal(state.result.status,'stopped');assert.equal(state.requests.length,1);
  assert.equal(state.result.timing.capacityAcquisitions.length,1);
  assert.equal(broker.stats().active,1,'the contender keeps its own permit');
});

test('host pre-reads run without inference capacity and reacquire before the first model request',async t=>{
  let active;
  const state=await run(t,[()=>{assert.equal(capacityBroker.stats().active,1);return json({content:'已核对'});}],{
    initialToolCalls:[call('read_file')],tools:[schema('read_file')],toolHandler:async()=>{active=capacityBroker.stats().active;return {ok:true,content:'evidence'};}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(active,0);assert.equal(state.requests.length,1);
});

test('a completed Stop publishes delivery without rejoining the inference queue',async t=>{
  const socketPath=path.join(root,'stop-complete','cap.sock');
  const broker=await serveAgentCapacity(socketPath,{limit:1,idleGraceMs:0});
  let contender,released=false,timer;
  t.after(async()=>{clearTimeout(timer);await contender?.release();await broker.close();});
  const state=await run(t,[json({content:'完成'})],{agentCapacityOptions:{socketPath},runtime:{hooks:async event=>{
    if(event==='Stop'){
      contender=await acquireAgentSlot({socketPath});
      timer=setTimeout(async()=>{released=true;await contender.release();},300);
    }
    return {blocked:false,context:''};
  }}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(released,false,'completed delivery must not wait for unrelated model work');
  assert.equal(state.result.timing.capacityAcquisitions.length,1);
});

test('a blocked Stop reacquires inference capacity only when real repair resumes',async t=>{
  const socketPath=path.join(root,'stop-repair','cap.sock');
  const broker=await serveAgentCapacity(socketPath,{limit:1,idleGraceMs:0});
  let stops=0,contender,timer;
  t.after(async()=>{clearTimeout(timer);await contender?.release();await broker.close();});
  const state=await run(t,[json({content:'待检查'}),()=>{
    assert.equal(broker.stats().active,1);
    return json({content:'已修复'});
  }],{agentCapacityOptions:{socketPath},runtime:{hooks:async event=>{
    if(event==='Stop'&&++stops===1){
      contender=await acquireAgentSlot({socketPath});
      timer=setTimeout(()=>contender.release(),30);
      return {blocked:true,context:'修正实际交付'};
    }
    return {blocked:false,context:''};
  }}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.result.timing.capacityAcquisitions.length,2);
});

test('stream telemetry accounts for tool arguments without storing their contents',async t=>{
  const args={path:'private-input.txt',secretFixture:'PRIVATE_ARGUMENT_BODY'};
  const state=await run(t,[json({tool_calls:[call('read_file',args)]},'tool_calls'),json({content:'完成'})],{
    tools:[schema('read_file')],toolHandler:async()=>({ok:true,content:'已读取'})});
  assert.equal(state.result.timing.rounds[0].toolArgumentChars,JSON.stringify(args).length);
  const progress=state.notifications.filter(n=>n.method==='model/stream-progress');
  assert.ok(progress.length>0);
  assert.doesNotMatch(JSON.stringify(progress),/PRIVATE_ARGUMENT_BODY|private-input/);
});

test('fragmented SSE reports reasoning and tool argument sizes without private bodies',async t=>{
  const args=JSON.stringify({path:'PRIVATE_SSE_PATH',text:'私有内容'});
  const events=[
    {choices:[{delta:{reasoning_content:'私有推理'},finish_reason:null}]},
    {choices:[{delta:{tool_calls:[{index:0,id:'sse-read',type:'function',function:{name:'read_file',arguments:args.slice(0,9)}}]},finish_reason:null}]},
    {choices:[{delta:{tool_calls:[{index:0,function:{arguments:args.slice(9)}}]},finish_reason:'tool_calls'}]}
  ];
  const state=await run(t,[sse(events),json({content:'完成'})],{tools:[schema('read_file')],toolHandler:async()=>({ok:true})});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.result.timing.rounds[0].toolArgumentChars,args.length);
  const samples=state.notifications.filter(n=>n.method==='model/stream-progress');
  assert.ok(samples.some(n=>n.params.reasoningChars===4&&n.params.toolArgumentChars===args.length));
  assert.doesNotMatch(JSON.stringify(samples),/PRIVATE_SSE_PATH|私有推理|私有内容/);
});

test('command event wait releases capacity and delivers guidance in the next existing request without stopping the command',async t=>{
  const socketPath=path.join(root,'cw','cap.sock');
  const broker=await serveAgentCapacity(socketPath,{limit:1,idleGraceMs:0});t.after(()=>broker.close());
  const commands=createCommandSessions({cwd:root});t.after(()=>commands.close());
  const watchdog=setTimeout(()=>commands.interruptWaits('test-watchdog'),2000);t.after(()=>clearTimeout(watchdog));
  let sessionId,waiting=false,sent=false,idleActive,stops=0;
  const state=await run(t,[json({tool_calls:[call('exec_command',{command:`"${process.execPath}" -e 'setInterval(()=>{},1000)'`,yieldMs:0})]},'tool_calls'),
    init=>{sessionId=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.name==='exec_command').content).sessionId;
      return json({tool_calls:[call('command_session',{sessionId,action:'wait'})]},'tool_calls');},
    init=>{const messages=JSON.parse(init.body).messages,receipt=JSON.parse(messages.findLast(m=>m.name==='command_session').content);
      assert.equal(receipt.wakeReason,'guidance');assert.equal(receipt.running,true);assert.equal(receipt.cancelled,false);
      assert.ok(messages.some(m=>m.role==='user'&&m.content==='用户指导：先诊断这个命令'));
      assert.equal(broker.stats().active,1,'model inference resumes only after capacity is reacquired');
      return json({tool_calls:[call('command_session',{sessionId,action:'stop'})]},'tool_calls');},json({content:'已按指导诊断并停止测试命令'})],{
    agentCapacityOptions:{socketPath},
    runtime:{tools:['exec_command','command_session'].map(schema),pendingCommands:()=>commands.pending(),
      interruptCommandWaits:()=>commands.interruptWaits(),call:async(name,args)=>{
        if(name==='exec_command')return commands.start(args.command,args);
        if(args.action==='wait')waiting=true;
        if(args.action==='stop')stops++;
        return commands.control(args);
      }},
    beforeModelRequest:async()=>{if(waiting&&!sent){sent=true;idleActive=broker.stats().active;return [{role:'user',content:'用户指导：先诊断这个命令'}];}return [];}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,4);
  assert.equal(sent,true);assert.equal(idleActive,0);assert.equal(stops,1);
  assert.equal(state.result.messages.filter(m=>m.content==='用户指导：先诊断这个命令').length,1);
});

test('a real quiet command returns from silence to the next model request and can be diagnosed and stopped',{timeout:75000},async t=>{
  const commands=createCommandSessions({cwd:root});t.after(()=>commands.close());
  let sessionId,waitingAt,receiptAt,stops=0;
  const state=await run(t,[json({tool_calls:[call('exec_command',{command:`"${process.execPath}" -e 'setInterval(()=>{},1000)'`,yieldMs:0})]},'tool_calls'),
    init=>{sessionId=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.name==='exec_command').content).sessionId;
      waitingAt=performance.now();return json({tool_calls:[call('command_session',{sessionId,action:'wait'})]},'tool_calls');},
    init=>{receiptAt=performance.now();
      const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.name==='command_session').content);
      assert.equal(receipt.wakeReason,'diagnostic');assert.equal(receipt.running,true);assert.equal(receipt.cancelled,false);
      assert.ok(receipt.silenceMs>=59000);assert.ok(receiptAt-waitingAt<68000);
      return json({tool_calls:[call('command_session',{sessionId,action:'stop'})]},'tool_calls');},
    json({content:'已取得静默诊断并停止测试进程'})],{
    runtime:{tools:['exec_command','command_session'].map(schema),pendingCommands:()=>commands.pending(),
      interruptCommandWaits:()=>commands.interruptWaits(),call:async(name,args)=>{
        if(name==='exec_command')return commands.start(args.command,args);
        if(args.action==='stop')stops++;
        return commands.control(args);
      }}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,4);
  assert.equal(stops,1);assert.deepEqual(commands.pending(),[]);
  assert.ok(state.notifications.some(n=>n.method==='tool/completed'&&n.params.result?.wakeReason==='diagnostic'));
});

test('a decisive missing prerequisite can be reported without an arbitrary operation quota',async t=>{
 const state=await run(t,[json({tool_calls:[call('exec_command',{cmd:'check-required-input'})]},'tool_calls'),
 json({tool_calls:[call('structured_result_submit',{event:'blocked',evidence:'已核对唯一指定的真实受试者输入，当前不存在；不能合成替代。已有成果保留，收到真实输入后继续'})]},'tool_calls')],{
 outputSchema:WORKER_RESULT_SCHEMA,tools:[schema('exec_command')],toolHandler:async()=>({ok:false,error:'required real input unavailable'}),
 completionGuard:async()=>assert.fail('a blocker must not be treated as completed delivery')});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(JSON.parse(state.result.structuredOutput).event,'blocked');assert.equal(state.result.recoveryVerified,true);
 assert.equal(state.requests.length,2);assert.ok(!state.notifications.some(n=>n.params?.reason==='unverified-blocker'));
});
test('removing recovery quotas still rejects unsupported runtime capability claims',async t=>{
 let blockers=0;
 const state=await run(t,[json({tool_calls:[call('task_tree_delivery_blocked',{kind:'runtime-capability',reason:'不能读',evidence:['猜测'],blockedTools:['read_file']})]},'tool_calls'),
 init=>{assert.match(JSON.stringify(JSON.parse(init.body).messages),/CAPABILITY_CLAIM_UNVERIFIED|未经回执证实/);return json({content:'使用实际可用能力继续交付'});}],{
 tools:[DELIVERY_BLOCKER_TOOL,schema('read_file')],toolHandler:async()=>{blockers++;return {ok:true};}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(blockers,0);assert.equal(state.requests.length,2);
});
test('business tool results do not carry a second recovery ledger or duplicate receipt ids',async t=>{
 let cache;
 const state=await run(t,[json({tool_calls:[call('read_files',{files:[0,1,2].map(i=>({path:`source-${i}.md`}))},'sources')]},'tool_calls'),
  json({tool_calls:[call('structured_result_submit',{event:'completed',evidence:'输入已读并完成目标'})]},'tool_calls')],{
  outputSchema:WORKER_RESULT_SCHEMA,tools:[schema('read_file')],toolHandler:async()=>({ok:true,content:'实际输入'}),
  runtime:{saveDialogue:async(id,messages,context)=>{cache=context;}}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2);
 assert.doesNotMatch(JSON.stringify(state.requests[1]),/attemptReceiptId/);
 assert.equal(cache?.attemptReceipts,undefined);
});

test('a scoped blocker retains its exact coordination request through the real runtime boundary',async t=>{
 const deliveryBlocker={kind:'delegation-constraint',taskId:'budget-child',constraint:'分工禁止改runner',requestedChange:'父执行者核对原要求后修复计量'};
 const state=await run(t,[json({tool_calls:[call('task_tree_delivery_blocked',{...deliveryBlocker,taskId:undefined,reason:'当前分工冻结首个失败处',evidence:['真实入口仍未修复']})]},'tool_calls')],{
  tools:[DELIVERY_BLOCKER_TOOL],toolHandler:async()=>{throw Object.assign(new Error('局部分工不能代替用户授权边界'),{
   code:'DELEGATION_CONSTRAINT',failureCategory:'delivery-blocked',deliveryBlocker});}
 });
 assert.equal(state.result.status,'blocked');assert.equal(state.requests.length,1);
 assert.equal(state.result.error.recoveryVerified,true);
 assert.deepEqual(state.result.error.deliveryBlocker,deliveryBlocker);
});

test('a failed child scope is tool feedback for the owner, not completed delivery or a new recovery loop',async t=>{
 let writes=0;
 const state=await run(t,[json({tool_calls:[call('task_tree_split_work')]},'tool_calls'),
  json({tool_calls:[call('fix-owned-runner')]},'tool_calls'),json({content:'真实入口修复完成'})],{
  tools:[schema('task_tree_split_work'),schema('fix-owned-runner')],toolHandler:async name=>{
   if(name==='task_tree_split_work')return {ok:false,code:'DELEGATION_CONSTRAINT',recoveryVerified:true,
    deliveryBlocker:{kind:'delegation-constraint',constraint:'子范围冻结runner',requestedChange:'由上层修复'},
    recovery:'成功兄弟已整合，由上层核对用户授权后继续'};
   writes++;return {ok:true};
  }
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(writes,1);assert.equal(state.requests.length,3);
 assert.equal(state.result.recoveryVerified,undefined,'the child finding does not certify an unmodified parent');
});

test('a failed nonessential operation can be bypassed and real delivery continues without five unnecessary attempts',async t=>{
 const target=path.join(root,'bypass-delivery.txt');
 const state=await run(t,[json({tool_calls:[call('exec_command',{cmd:'optional-metadata'})]},'tool_calls'),
  json({tool_calls:[call('exec_command',{cmd:'deliver-core'})]},'tool_calls'),
  json({tool_calls:[call('structured_result_submit',{event:'completed',evidence:'跳过非关键元数据，核心交付已实际写入'})]},'tool_calls')],{
  outputSchema:WORKER_RESULT_SCHEMA,tools:[schema('exec_command')],toolHandler:async(name,args)=>{
   if(args.cmd==='optional-metadata')return {ok:false,error:'optional helper unavailable'};
   await writeFile(target,'core output');return {ok:true};
  }});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(await readFile(target,'utf8'),'core output');
 assert.ok(state.requests[1].messages.some(m=>m.role==='system'&&/非关键.*绕过/.test(m.content)));
 assert.equal(state.requests.length,3);
});

test('ready work guidance gives one native batch example and scoped tree reuse without an extra planner',async t=>{
  const state=await run(t,[json({content:'已完成'})],{tools:['read_file','exec_command','task_tree_node'].map(schema)});
  const prompt=state.requests[0].messages[0].content;
  assert.match(prompt,/本轮就绪工作/);
  assert.match(prompt,/已提供.*字段|已携带.*字段/);
  assert.match(prompt,/exec_commands/);
  assert.match(prompt,/同轮.*tool_calls/);
  assert.equal(state.requests.length,1);
});

test('inspection event wait releases capacity and receives guidance without waiting for command exit',async t=>{
  const socketPath=path.join(root,'iw','cap.sock');
  const broker=await serveAgentCapacity(socketPath,{limit:1,idleGraceMs:0});t.after(()=>broker.close());
  const commands=createCommandSessions({cwd:root});t.after(()=>commands.close());
  let sessionId,waiting=false,sent=false,idleActive,contenderRan=false,stops=0;
  const watchdog=setTimeout(()=>commands.interruptWaits('test-watchdog'),1800);t.after(()=>clearTimeout(watchdog));
  const state=await run(t,[json({tool_calls:[call('inspect_command',{command:`"${process.execPath}" -e 'setInterval(()=>{},1000)'`,yieldMs:0})]},'tool_calls'),
    init=>{sessionId=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.name==='inspect_command').content).sessionId;
      return json({tool_calls:[call('inspect_command_session',{sessionId,action:'wait',untilExit:true})]},'tool_calls');},
    init=>{const messages=JSON.parse(init.body).messages,receipt=JSON.parse(messages.findLast(m=>m.name==='inspect_command_session').content);
      assert.equal(receipt.wakeReason,'guidance');assert.equal(receipt.running,true);assert.equal(receipt.cancelled,false);
      assert.ok(messages.some(m=>m.role==='user'&&m.content==='先诊断，不要继续等待'));
      assert.equal(broker.stats().active,1);
      return json({tool_calls:[call('inspect_command_session',{sessionId,action:'stop'})]},'tool_calls');},json({content:'已按指导停止测试命令'})],{
    agentCapacityOptions:{socketPath},completionReviewReadonlyFactory:async()=>({tools:COMPLETION_REVIEW_READONLY_TOOLS,readRoots:()=>[],
      pendingCommands:()=>commands.pending(),interruptCommandWaits:()=>commands.interruptWaits(),close:()=>commands.close(),
      call:async(name,args)=>{if(name==='completion_review_verify')return commands.start(args.command,args);
        if(args.action==='wait')waiting=true;if(args.action==='stop')stops++;return commands.control(args);}}),
    beforeModelRequest:async()=>{if(waiting&&!sent){sent=true;idleActive=broker.stats().active;
      if(idleActive===0){const contender=await acquireAgentSlot({socketPath});contenderRan=true;await contender.release();}
      return [{role:'user',content:'先诊断，不要继续等待'}];}return [];}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,4);
  assert.equal(idleActive,0);assert.equal(contenderRan,true);assert.equal(stops,1);
  assert.equal(state.result.messages.filter(m=>m.content==='先诊断，不要继续等待').length,1);
});

test('inspection polls overlap across sessions and owners while a repeated cursor and stop stay ordered',async t=>{
  const spans=[];
  const observe=async(id,owner)=>{const entry={id,owner,start:performance.now()};spans.push(entry);
    await new Promise(resolve=>setTimeout(resolve,35));entry.end=performance.now();return {ok:true,running:false,exitCode:0,stdout:owner};};
  let inspectionCalls=0;
  const state=await run(t,[json({tool_calls:[
    call('command_session',{sessionId:'same',action:'poll'},'normal'),
    call('inspect_command_session',{sessionId:'same',action:'poll'},'inspection'),
    call('inspect_command_session',{sessionId:'second',action:'poll'},'second'),
    call('inspect_command_session',{sessionId:'same',action:'poll'},'repeat'),
    call('inspect_command_session',{sessionId:'second',action:'stop'},'stop')
  ]},'tool_calls'),json({content:'已取得全部真实回执'})],{
    runtime:{tools:[schema('command_session')],call:()=>observe('normal','normal')},
    completionReviewReadonlyFactory:async()=>({tools:COMPLETION_REVIEW_READONLY_TOOLS,readRoots:()=>[],pendingCommands:()=>[],close:async()=>{},
      call:()=>observe(['inspection','second','repeat','stop'][inspectionCalls++],'inspection')})
  });
  if(process.env.TASK_TREE_INSPECTION_EXPERIMENT_REPORT)await appendFile(process.env.TASK_TREE_INSPECTION_EXPERIMENT_REPORT,
    JSON.stringify({requests:state.requests.length,status:state.result.status,spans,toolsMs:state.result.timing.tools.reduce((sum,s)=>sum+s.durationMs,0),
      receipts:state.requests[1].messages.filter(m=>m.role==='tool').map(m=>({id:m.tool_call_id,result:JSON.parse(m.content)}))})+'\n');
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const span=id=>spans.find(s=>s.id===id),first=['normal','inspection','second'].map(span);
  assert.ok(Math.max(...first.map(s=>s.start))<Math.min(...first.map(s=>s.end)),'distinct session owners must overlap');
  assert.ok(span('repeat').start>=span('inspection').end);assert.ok(span('stop').start>=span('repeat').end);
  assert.deepEqual(state.requests[1].messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['normal','inspection','second','repeat','stop']);
  assert.equal(state.hooks.filter(h=>h.event==='PreToolUse'&&h.input.tool_name==='inspect_command_session').length,4);
  assert.equal(state.hooks.filter(h=>h.event==='PostToolUse'&&h.input.tool_name==='inspect_command_session').length,4);
});

test('independent session polls overlap but duplicate sessions and stop remain barriers',async t=>{
  const spans=[];
  const state=await run(t,[json({tool_calls:[
    call('task_tree_session',{sessionId:'a',action:'poll'},'pa'),call('task_tree_session',{sessionId:'b',action:'poll'},'pb'),
    call('task_tree_session',{sessionId:'a',action:'poll'},'pa2'),call('task_tree_session',{sessionId:'b',action:'stop'},'stop')
  ]},'tool_calls'),json({content:'已收集回执'})],{tools:[schema('task_tree_session')],toolHandler:async(name,args,meta)=>{
    const entry={id:meta.toolCallId,start:performance.now()};spans.push(entry);
    await new Promise(r=>setTimeout(r,30));entry.end=performance.now();return {ok:true,running:false};
  }});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const byId=id=>spans.find(x=>x.id===id);
  assert.ok(Math.max(byId('pa').start,byId('pb').start)<Math.min(byId('pa').end,byId('pb').end),'distinct sessions should overlap');
  assert.ok(byId('pa2').start>=byId('pa').end,'same session cursor must not race');
  assert.ok(byId('stop').start>=byId('pa2').end,'stop remains ordered');
  assert.deepEqual(state.requests[1].messages.filter(x=>x.role==='tool').map(x=>x.tool_call_id),['pa','pb','pa2','stop']);
  assert.ok(state.result.timing.readWaves.some(x=>x.kind==='session-polls'&&x.width===2));
});
test('Stop Hook startup failure preserves workspace identity and raw cause through final turn serialization',async t=>{
  const cause=Object.assign(new Error('Hook 工作区目录不存在',{cause:Object.assign(new Error('spawn /bin/sh ENOENT'),{code:'ENOENT'})}),{
    code:'WORKSPACE_DIRECTORY_MISSING',workspacePath:'/retained/review',hookSource:'/home/hooks.json',hookEvent:'Stop'});
  const state=await run(t,[json({content:'已检查候选'})],{runtime:{hooks:async event=>{
    if(event==='Stop')throw cause;
    return {blocked:false,context:'',reports:[]};
  }}});
  assert.equal(state.result.status,'failed');assert.equal(state.result.error.code,'HOOK_EXECUTION_FAILED');
  assert.equal(state.result.error.causeCode,'WORKSPACE_DIRECTORY_MISSING');
  assert.equal(state.result.error.workspacePath,'/retained/review');
  assert.equal(state.result.error.hookSource,'/home/hooks.json');
  assert.equal(state.result.error.cause.code,'WORKSPACE_DIRECTORY_MISSING');
  assert.equal(state.result.error.cause.cause.code,'ENOENT');
});
test('failed Hook closes live activity and retains source timing without copying stderr into performance records',async t=>{
 const source='/fixture/hooks.json';
 const report={event:'UserPromptSubmit',source,ok:false,blocked:false,durationMs:17,errorCode:'HOOK_COMMAND_FAILED',exitCode:7,timedOut:false,stderr:'PRIVATE_STDERR'};
 const failure=Object.assign(new Error('fixture failed'),{code:'HOOK_COMMAND_FAILED',hookSource:source,exitCode:7,timedOut:false,hookReports:[report]});
 const state=await run(t,[],{runtime:{hooks:async event=>{if(event==='UserPromptSubmit')throw failure;return {blocked:false,context:'',reports:[]};}}});
 assert.equal(state.requests.length,0);assert.equal(state.result.status,'failed');
 const terminal=state.notifications.find(n=>n.method==='hook/failed');assert.ok(terminal);
 assert.equal(terminal.params.hookSource,source);assert.equal(terminal.params.causeCode,'HOOK_COMMAND_FAILED');
 const recorded=state.result.timing.hooks.find(h=>h.event==='UserPromptSubmit');
 assert.equal(recorded.reports[0].errorCode,'HOOK_COMMAND_FAILED');assert.equal(recorded.reports[0].exitCode,7);
 assert.doesNotMatch(JSON.stringify(recorded),/PRIVATE_STDERR/);assert.equal(state.result.error.exitCode,7);
});
const tinySingle=(reason,nextCheckpoint)=>({reason,nextCheckpoint,category:'tiny_mechanical',scope:'将已有单个标签机械替换并运行定向验证',
  evidence:['用户明确仅要求已有标签的一处文字替换']});
const dependencySingle=(reason,nextCheckpoint)=>({reason,nextCheckpoint,category:'confirmed_dependency',scope:'按既有事务ID依赖顺序回放事件链',
  evidence:['现有事件协议要求后一条事件消费前一条实际生成的事务ID'],dependencyChain:[{
    producer:'前一事件生成事务ID',consumer:'后一事件消费该事务ID',reason:'后一输入必须使用前一实际输出，不能同时开始'}]});

test('host conflict mode exposes only conflict capabilities and never executes legacy business Hooks',async t=>{
  const names=['merge_conflict_read','merge_conflict_resolve'];let resolved=false;
  const state=await run(t,[json({tool_calls:[call('exec_command',{cmd:'forbidden'}),call(names[0],{path:'result.txt'})]},'tool_calls'),
    json({tool_calls:[call(names[1],{path:'result.txt',content:'merged'})]},'tool_calls'),json({content:'已保留双方意图'})],{
      executionMode:'merge-conflict',runtimeToolNames:[],historyPolicy:'isolated-conflict',allowAnswerOnly:false,persistDialogue:false,forceNewThread:true,
      systemPrompt:'HOST_CONFLICT_SCOPE',tools:names.map(schema),toolHandler:async name=>{
        assert.ok(names.includes(name));if(name===names[1])resolved=true;return {ok:true};
      },completionGuard:async()=>resolved?null:'仍有冲突',
      runtime:{systemPrompt:'OLD_FULL_BUSINESS_CONTEXT',tools:[schema('exec_command'),schema('task_tree_write'),schema('task_tree_split_work')],
        hooks:async()=>{throw new Error('legacy business Hook must not run');}}
    });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(state.requests[0].tools.map(tool=>tool.function.name).sort(),names);
  assert.ok(!JSON.stringify(state.requests[0].messages).includes('OLD_FULL_BUSINESS_CONTEXT'));
  assert.ok(state.notifications.some(n=>n.method==='tool/completed'&&n.params.toolName==='exec_command'&&n.params.result.ok===false));
});

test('isolated conflict keeps corrective tools available after repeated prose and a rejected action',async t=>{
  let resolved=false,waited=false;
  const state=await run(t,[json({content:'还有冲突'}),json({content:'尚未解决'}),
    json({tool_calls:[call('merge_conflict_resolve',{path:'result.txt',content:'partial'})]},'tool_calls'),
    json({content:'需要重新读取'}),json({tool_calls:[call('merge_conflict_read',{path:'result.txt'})]},'tool_calls'),
    json({tool_calls:[call('merge_conflict_replace',{path:'result.txt',oldText:'conflict',newText:'both'})]},'tool_calls')],{
      executionMode:'merge-conflict',runtimeToolNames:[],historyPolicy:'isolated-conflict',allowAnswerOnly:false,persistDialogue:false,forceNewThread:true,
      tools:['merge_conflict_read','merge_conflict_resolve','merge_conflict_replace'].map(schema),
      toolHandler:async name=>{if(name==='merge_conflict_resolve')throw Error('大文件必须精确替换');if(name==='merge_conflict_replace')resolved=true;return {ok:true,content:'conflict'};},
      completionGuard:async()=>resolved?null:'Git 仍有未解决冲突：result.txt',
      onNotification:n=>{if(n.method==='execution/delivery'&&n.params.status==='waiting')waited=true;}
    });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(resolved,true);assert.equal(waited,false);
  assert.equal(state.requests.length,6,'actual Git completion needs no extra acknowledgement round');
  assert.ok(state.requests[2].tools.some(tool=>tool.function.name==='merge_conflict_replace'));
});

for(const code of ['MERGE_CONFLICT_STALLED','MERGE_CONFLICT_CAPABILITY_REQUIRED'])test(`restricted resolver returns its retained candidate after one tool receipt (${code})`,async t=>{
 const state=await run(t,[json({tool_calls:[call('merge_conflict_read',{path:'a'})]},'tool_calls')],{
  executionMode:'merge-conflict',runtimeToolNames:[],persistDialogue:false,tools:[schema('merge_conflict_read')],
  toolHandler:async()=>{throw Object.assign(new Error('受限工具无法推进，换完整工具继续'),{code,workspacePath:'/retained-conflict'});}});
 assert.equal(state.result.error?.code,code);assert.equal(state.requests.length,1);
 assert.equal(state.result.error.workspacePath,'/retained-conflict');
});

test('a verified merge coordination blocker propagates as blocked instead of failed',async t=>{
  const state=await run(t,[json({tool_calls:[call('merge_conflict_blocked',{reason:'三方已核对，两边目标互斥，需要确认含义'})]},'tool_calls')],{
    executionMode:'merge-conflict',runtimeToolNames:[],historyPolicy:'isolated-conflict',allowAnswerOnly:false,persistDialogue:false,
    tools:[schema('merge_conflict_blocked')],toolHandler:async()=>{throw Object.assign(new Error('需要确认字段定义'),{
      code:'MERGE_CONFLICT_BLOCKED',failureCategory:'merge-blocked',stage:'merge-conflict',workspacePath:'/retained-conflict'});}});
  assert.equal(state.result.status,'blocked',state.result.error?.message);
  assert.equal(state.result.error.workspacePath,'/retained-conflict');
  assert.equal(state.requests.length,1);
});

test('a definitive account failure blocks another turn before fetch instead of spreading retries',async t=>{
  const directory=path.join(root,'shared-provider-fixture');
  const options={providerCircuitOptions:{directory}};
  const first=await run(t,[new Response('{"error":{"message":"invalid fixture key"}}',{status:401})],options);
  assert.equal(first.result.status,'failed');assert.equal(first.result.error.code,'MODEL_PROVIDER_UNAVAILABLE');
  assert.equal(first.requests.length,1);
  const next=await run(t,[],options);
  assert.equal(next.result.status,'failed');assert.equal(next.result.error.code,'MODEL_PROVIDER_BLOCKED');
  assert.equal(next.requests.length,0,'blocked turns do not issue another upstream request');
});

test('HTTP 200 quota errors inside SSE open the shared circuit without replaying the stream',async t=>{
  const options={providerCircuitOptions:{directory:path.join(root,'stream-quota-fixture')}};
  const first=await run(t,[sse([{error:{code:'insufficient_quota',message:'quota exhausted'}}])],options);
  assert.equal(first.result.status,'failed');assert.equal(first.result.error.code,'MODEL_PROVIDER_UNAVAILABLE');
  assert.equal(first.requests.length,1);
  const next=await run(t,[],options);
  assert.equal(next.result.error.code,'MODEL_PROVIDER_BLOCKED');assert.equal(next.requests.length,0);
});

test('every real model attempt and provider usage receipt has a stable request identity',async t=>{
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'business.txt'})]},'tool_calls'),json({content:'已核对业务输入'})],{
    tools:[schema('read_file')],toolHandler:async()=>({ok:true,content:'fixture'})});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const sent=state.notifications.filter(item=>item.method==='model/request-sent');
  const usage=state.notifications.filter(item=>item.method==='model/usage');
  assert.equal(sent.length,2);assert.equal(usage.length,2);
  assert.equal(new Set(sent.map(item=>item.params.requestId)).size,2);
  assert.deepEqual(usage.map(item=>item.params.requestId),sent.map(item=>item.params.requestId));
  assert.deepEqual(usage.map(item=>item.params.usage.inputTokens),[3,3]);
});

test('request fingerprints cover actual wire bodies and provider identities remain separate from configured model',async t=>{
  let actualHash,actualBytes;
  const state=await run(t,[init=>{
    actualHash=createHash('sha256').update(init.body).digest('hex');actualBytes=Buffer.byteLength(init.body);
    return new Response(JSON.stringify({id:'provider-response-fixture',model:'provider-reported-model',choices:[{message:{content:'fixture reply'},finish_reason:'stop'}],usage:{prompt_tokens:250,completion_tokens:3,total_tokens:253}}),{headers:{'content-type':'application/json'}});
  }]);
  assert.equal(state.result.status,'completed');
  const round=state.result.timing.rounds[0];
  assert.equal(round.attempts[0].requestSha256,actualHash);assert.equal(round.attempts[0].requestBytes,actualBytes);
  assert.deepEqual(round.providerResponse,{ids:['provider-response-fixture'],models:['provider-reported-model']});
  assert.equal(round.model,'test-model','never silently relabel the requested model from an untrusted receipt');
});

for (const effort of ['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) test(`reasoning ${effort} reaches the wire and request receipts`, async t => {
  const state = await run(t, [json({content:'已完成'})], { environment: {
    MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid', MODEL_AGENT_MAIN_API_KEY:'test-only', MODEL_AGENT_MAIN_MODEL:'test-model',
    MODEL_AGENT_MAIN_REASONING_EFFORT:effort
  } });
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  assert.equal(state.requests[0].reasoning_effort, effort === 'auto' ? undefined : effort);
  assert.equal(state.result.timing.reasoningEffort, effort);
  assert.equal(state.result.timing.rounds[0].reasoningEffort, effort);
  assert.equal(state.result.timing.rounds[0].attempts[0].reasoningEffort, effort);
  const sent = state.notifications.find(event => event.method === 'model/request-sent');
  assert.equal(sent.params.reasoningEffort, effort);
  assert.match(sent.params.message, effort === 'auto' ? /未指定/ : new RegExp(effort));
});

test('an unsupported effort is actionable and never silently dropped or downgraded', async t => {
  const state = await run(t, [new Response(JSON.stringify({error:{message:'Unsupported parameter: reasoning_effort'}}), {status:400})], { environment: {
    MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid', MODEL_AGENT_MAIN_API_KEY:'test-only', MODEL_AGENT_MAIN_MODEL:'test-model',
    MODEL_AGENT_MAIN_REASONING_EFFORT:'high'
  } });
  assert.equal(state.result.status, 'failed');
  assert.match(state.result.error.message, /API 配置.*模型默认/);
  assert.equal(state.requests.length, 1);
});

test('planner and completion-review roles choose their overrides at runtime', async t => {
  const environment = { MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid', MODEL_AGENT_MAIN_API_KEY:'test-only', MODEL_AGENT_MAIN_MODEL:'test-model',
    MODEL_AGENT_MAIN_REASONING_EFFORT:'high', TASK_TREE_PLANNER_REASONING_EFFORT:'low', TASK_TREE_REVIEW_REASONING_EFFORT:'medium' };
  const planner = await run(t, [json({content:'已完成'})], { environment, role:'planner' });
  assert.equal(planner.requests[0].reasoning_effort, 'low');
  const review = await run(t, [json({tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'已核对',evidence:['回执']})]},'tool_calls')], { environment, completionReview:true });
  assert.equal(review.result.status, 'completed', review.result.error?.message);
  assert.equal(review.requests[0].reasoning_effort, 'medium');
  assert.ok(review.hooks.length>0);
  assert.ok(review.hooks.every(hook=>hook.input.execution_mode==='review'),'all review lifecycle events identify their read-only owner');
});

test('answer-only retrospective terminates without execution, delivery checks or engineering Stop hooks',async t=>{
  const answer='此前采用本地解包和官方分发包两种来源；本轮不继续提取。';
  let completed;
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_answer_only_submit',{reason:'用户只要求回顾，不授权继续工作',answer})]},'tool_calls')],{
    prompt:'回顾你的方法，不用继续做了，就告诉我这些就行了',
    tools:[schema('read_file'),schema('task_tree_plan_execute'),schema('write_file'),schema('task_tree_answer_only_submit')],
    toolHandler:async name=>{if(name!=='read_file')assert.fail('answer-only must not invoke execution');return {ok:true,content:'已有方法证据'};},
    completionGuard:async()=>assert.fail('answer-only is not an engineering delivery'),
    onCompleted:result=>{completed=result;}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.result.output,answer);assert.equal(completed.executionMode,'answer_only');
  assert.equal(state.requests.length,2);
  assert.ok(state.requests[0].tools.some(tool=>tool.function.name==='task_tree_answer_only_submit'));
  assert.ok(state.requests[1].tools.some(tool=>tool.function.name==='task_tree_answer_only_submit'));
  assert.ok(!state.hooks.some(hook=>hook.event==='Stop'));
});

test('batched native reads retain the informational exit instead of creating an engineering delivery',async t=>{
  const answer='已根据现有记录核实状态，当前没有新增修改。';
  const reads=[];
  const state=await run(t,[json({tool_calls:[call('read_files',{files:[{path:'state.json'},{path:'report.md'}]})]},'tool_calls'),
    json({tool_calls:[call('task_tree_answer_only_submit',{reason:'最新用户只问已有状态',answer})]},'tool_calls')],{
    prompt:'现在在运行吗？记录了什么？',tools:[schema('read_file'),schema('task_tree_plan_execute')],
    toolHandler:async(_name,args)=>{reads.push(args.path);return {ok:true,content:'实际已保存状态'};},
    completionGuard:async()=>assert.fail('native read batches must not require engineering delivery')
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(reads,['state.json','report.md']);
  assert.equal(state.result.executionMode,'answer_only');assert.equal(state.result.output,answer);
  assert.equal(state.requests.length,2);assert.ok(!state.hooks.some(h=>h.event==='Stop'));
});

test('unsupported review commands do not leak a batch wrapper or fictitious command instructions',async t=>{
  const state=await run(t,[json({tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'实际文件与已有回执足够',evidence:['已核对产物']})]},'tool_calls')],{
    completionReview:true,completionReviewReadonlyFactory:options=>createCompletionReviewReadonly({...options,platform:'unsupported'})
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const request=state.requests[0];
  for(const name of ['completion_review_verify','completion_review_verify_batch','completion_review_session'])
    assert.ok(!request.tools.some(t=>t.function.name===name),name);
  assert.match(request.messages[0].content,/当前宿主未提供隔离命令验证/);
  assert.ok(!request.messages[0].content.includes('优先一次用 completion_review_verify_batch'));
});

test('real reviewer forwards preparation progress with tool attribution and no extra model request',{skip:process.platform!=='darwin'},async t=>{
 const cwd=await mkdtemp(path.join(root,'prepare-progress-'));
 await writeFile(path.join(cwd,'fact.txt'),'verified');
 const state=await run(t,[
  json({tool_calls:[call('completion_review_verify',{command:'cat fact.txt',testWorkspace:true,yieldMs:30000},'verify-copy')]},'tool_calls'),
  json({tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'原始产物正确',evidence:['真实命令输出verified']})]},'tool_calls')
 ],{cwd,completionReview:true});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 const progress=state.notifications.filter(event=>event.method==='review/verification-preparation');
 assert.deepEqual(progress.map(event=>event.params.status),['started','completed']);
 assert.ok(progress.every(event=>event.params.toolCallId==='verify-copy'));
 assert.equal(state.requests.length,2);
 assert.ok(state.notifications.some(event=>event.method==='tool/completed'&&event.params.result?.stdout==='verified'));
});

test('a hallucinated unavailable verifier is corrected in the same review and retains host failure ownership',async t=>{
  const state=await run(t,[json({tool_calls:[call('completion_review_verify_batch',{calls:[{command:'echo test'}]})]},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',{verdict:'blocked',goalSatisfied:false,reason:'需要入口真实回执',evidence:['命令工具不可用']})]},'tool_calls')],{
    completionReview:true,completionReviewReadonlyFactory:options=>createCompletionReviewReadonly({...options,platform:'unsupported'})
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(JSON.parse(state.result.structuredOutput).blockedBy,'review-capability');
  assert.deepEqual(state.result.reviewRuntime,{commandsAvailable:false,sandboxCapability:{available:false,backend:'unsupported'},capabilityFailures:[{tool:'completion_review_verify_batch',code:'TOOL_NOT_REGISTERED'}]});
  assert.ok(state.requests[1].messages.some(m=>m.role==='tool'&&m.content.includes('不要求业务返修')));
  assert.equal(state.requests.length,2);
});

test('a status query can inspect commands read-only and answer without engineering acceptance',{skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const cwd=await mkdtemp(path.join(root,'status-query-'));await writeFile(path.join(cwd,'state.txt'),'running');
  const answer='记录显示正在运行。';
  const state=await run(t,[json({tool_calls:[call('inspect_command',{command:'cat state.txt'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_answer_only_submit',{reason:'只查询实际状态',answer})]},'tool_calls')],{
    cwd,prompt:'现在还在运行吗？',tools:[schema('task_tree_plan_execute')],
    completionGuard:async()=>assert.fail('observational shell is not a product change')
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const receipt=state.notifications.find(n=>n.method==='tool/completed'&&n.params.toolName==='inspect_command')?.params.result;
  assert.equal(receipt?.exitCode,0);assert.equal(receipt.stdout,'running');
  assert.equal(state.result.executionMode,'answer_only');assert.equal(state.result.output,answer);
  assert.equal(state.requests.length,2);assert.ok(!state.hooks.some(h=>h.event==='Stop'));
});

test('observational commands cannot write, and ordinary shell still cannot bypass engineering delivery',{skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const cwd=await mkdtemp(path.join(root,'status-query-denied-'));await writeFile(path.join(cwd,'state.txt'),'original');
  const state=await run(t,[json({tool_calls:[call('inspect_command',{command:'echo replaced > state.txt'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_answer_only_submit',{reason:'本轮只有查询，写入被系统拒绝',answer:'未能获取新证据，保留原状态。'})]},'tool_calls')],{
    cwd,tools:[schema('task_tree_plan_execute')],completionGuard:async()=>assert.fail('denied observational write creates no product delivery')
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(await readFile(path.join(cwd,'state.txt'),'utf8'),'original');
  const receipt=state.notifications.find(n=>n.method==='tool/completed'&&n.params.toolName==='inspect_command')?.params.result;
  assert.equal(receipt?.ok,false);assert.ok(Number.isInteger(receipt?.exitCode));assert.notEqual(receipt?.exitCode,0);
});

test('status answers wait for their real observational command exit',{skip:!['darwin','linux'].includes(process.platform)},async t=>{
 const cwd=await mkdtemp(path.join(root,'status-query-pending-'));let sessionId;
 const answer=()=>json({tool_calls:[call('task_tree_answer_only_submit',{reason:'查询结束',answer:'已查到状态'})]},'tool_calls');
 const state=await run(t,[json({tool_calls:[call('inspect_command',{command:'sleep 0.1',yieldMs:0})]},'tool_calls'),
  answer(),init=>{const messages=JSON.parse(init.body).messages;const receipt=messages.find(m=>m.name==='inspect_command');sessionId=JSON.parse(receipt.content).sessionId;
   return json({tool_calls:[call('inspect_command_session',{sessionId,action:'wait'})]},'tool_calls');},answer()],{
  cwd,tools:[schema('task_tree_plan_execute')],completionGuard:async()=>assert.fail('query must stay informational')
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.result.executionMode,'answer_only');
 assert.ok(state.requests[2].messages.some(m=>m.role==='tool'&&m.name==='task_tree_answer_only_submit'&&m.content.includes('尚未退出')));
 assert.equal(state.requests.length,4);
});

for(const action of ['list','status'])test(`native service ${action} and runtime identity remain informational observations`,async t=>{
 const state=await run(t,[json({tool_calls:[call('runtime_info'),call('service_manage',{action,name:'memory'})]},'tool_calls'),
  json({tool_calls:[call('task_tree_answer_only_submit',{reason:'只查询当前服务和运行位置',answer:'服务状态已核实'})]},'tool_calls')],{
  tools:[schema('task_tree_plan_execute'),schema('runtime_info'),schema('service_manage')],
  toolHandler:async()=>({ok:true,status:'running'}),completionGuard:async()=>assert.fail('service status is not service deployment')
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.result.executionMode,'answer_only');
 assert.equal(state.requests.length,2);assert.ok(!state.hooks.some(h=>h.event==='Stop'));
});

test('service restart retains normal engineering completion instead of escaping through informational submit',async t=>{
 let checked=0;
 const state=await run(t,[json({tool_calls:[call('service_manage',{action:'restart',name:'memory'})]},'tool_calls'),
  json({tool_calls:[call('task_tree_answer_only_submit',{reason:'尝试跳过工程收尾',answer:'服务已重启'})]},'tool_calls'),json({content:'服务已重启并读回核实'})],{
  tools:[schema('task_tree_plan_execute'),schema('service_manage')],toolHandler:async()=>({ok:true,status:'running'}),
  completionGuard:async()=>{checked++;}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.result.executionMode,undefined);
 assert.equal(checked,1);assert.equal(state.requests.length,3);assert.equal(state.hooks.filter(h=>h.event==='Stop').length,1);
});

test('a plain informational reply is corrected toward answer-only, not forced to manufacture execution',async t=>{
  const answer='只需回顾已有方法，当前没有授权剩余执行。';
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),json({content:answer}),
    json({tool_calls:[call('task_tree_answer_only_submit',{reason:'最新用户只询问方法',answer})]},'tool_calls')],{
    prompt:'回顾一下方法，不继续做',tools:[schema('read_file'),schema('task_tree_plan_execute'),schema('task_tree_answer_only_submit')],
    toolHandler:async name=>{if(name!=='read_file')assert.fail('answer correction must not execute');return {ok:true,content:'已有方法证据'};},
    completionGuard:async()=>assert.fail('answer correction must not enter delivery')
  });
  assert.equal(state.result.status,'completed');assert.equal(state.result.executionMode,'answer_only');
  assert.equal(state.requests.length,3);
  assert.equal(state.requests[2].tool_choice,'required','the correction must produce an answer submission or a real action, not another prose-only round');
  assert.ok(state.requests[2].tools.some(tool=>tool.function.name==='task_tree_answer_only_submit'),'an informational answer must remain possible');
  assert.match(state.requests[2].messages.at(-1).content,/task_tree_answer_only_submit/);
  assert.ok(state.requests[2].messages.some(message=>/不要为了回答制造执行任务/.test(message.content||'')));
});

test('answer decision correction releases required choice after a real evidence read',async t=>{
 const state=await run(t,[json({content:'还要核对已有证据'}),
  json({tool_calls:[call('read_file',{path:'result.txt'})]},'tool_calls'),
  json({tool_calls:[call('task_tree_answer_only_submit',{reason:'状态已核对',answer:'已核实原结果'})]},'tool_calls')],{
  prompt:'只核对当前状态',tools:[schema('read_file'),schema('task_tree_answer_only_submit')],
  toolHandler:async()=>({ok:true,content:'现有结果'}),
  completionGuard:async()=>assert.fail('status answer must not enter engineering acceptance')
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests[1].tool_choice,'required');
 assert.notEqual(state.requests[2].tool_choice,'required','a real action consumes the correction');
 assert.equal(state.result.executionMode,'answer_only');
});

test('an authorized repair may report unresolved work after actual investigation and a valid execution choice',async t=>{
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'result.txt'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',tinySingle('核对一处既有结果','定向核对'))]},'tool_calls'),
    json({content:'现有候选已保留，本次没有形成修复，问题仍未解决。'})],{
    allowAnswerOnly:false,tools:[schema('read_file'),schema('task_tree_split_work')],toolHandler:async name=>{
      assert.equal(name,'read_file','no synthetic delegation');return {ok:true,content:'已有候选仍有缺项'};
    }});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,3);
  assert.match(state.result.output,/仍未解决/);
  assert.equal(state.result.executionMode,undefined,'this is an execution report, not an accepted business result or answer-only bypass');
  assert.ok(!state.requests[0].tools.some(tool=>tool.function.name==='task_tree_answer_only_submit'));
});

test('answer-only submit mixed with writes or split rejects the entire batch, then accepts a standalone answer',async t=>{
  const answer={reason:'仅回答状态，不执行',answer:'已有成果保留，本轮仅回答。'};
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_answer_only_submit',answer),call('write_file',{path:'bad'}),call('task_tree_plan_execute',{jobs:[]})]},'tool_calls'),
    json({tool_calls:[call('task_tree_answer_only_submit',answer)]},'tool_calls')],{
    tools:[schema('read_file'),schema('task_tree_plan_execute'),schema('write_file'),schema('task_tree_answer_only_submit')],
    toolHandler:async name=>{if(name!=='read_file')assert.fail('mixed answer batch must not execute');return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.result.executionMode,'answer_only');assert.equal(state.result.timing.tools.length,1);
});

test('after one inspection an informational answer may finish instead of manufacturing delegated work',async t=>{
  const calls=[];
  const state=await run(t,[json({tool_calls:[call('task_tree_inspect_first',{reason:'需要核对已有清单',nextCheckpoint:'清单事实'})]},'tool_calls'),
    json({tool_calls:[call('read_file',{path:'inventory'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_answer_only_submit',{reason:'用户仅询问已有状态，证据已足够',answer:'清单里有两项，未继续操作。'})]},'tool_calls')],{
    tools:[schema('task_tree_plan_execute'),schema('read_file'),schema('task_tree_answer_only_submit')],toolHandler:async name=>{calls.push(name);return {ok:true,content:'两项'};},
    completionGuard:async()=>assert.fail('no integration for an answer')
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.deepEqual(calls,['read_file']);
  assert.equal(state.result.executionMode,'answer_only');
  assert.ok(state.requests[2].tools.some(tool=>tool.function.name==='task_tree_answer_only_submit'));
});

for(const failure of ['throw','receipt'])test(`a partially failed execution tool (${failure}) cannot escape delivery through answer-only`,async t=>{
  let checks=0,writes=0;
  const state=await run(t,[
    json({tool_calls:[call('read_file',{path:'partial.txt'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',tinySingle('恢复微小修改','定向验证回执'))]},'tool_calls'),
    json({tool_calls:[call('write_file',{path:'partial.txt'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_answer_only_submit',{reason:'试图把失败执行改称问答',answer:'仅回答，跳过收尾。'})]},'tool_calls'),
    json({content:'原修改失败，已经核对并保留部分成果。'})
  ],{
    tools:[schema('read_file'),schema('task_tree_continue_single'),schema('task_tree_answer_only_submit'),schema('write_file')],
    toolHandler:async name=>{if(name==='read_file')return {ok:true,content:'已有文件事实'};writes++;if(failure==='throw')throw new Error('部分写入后失败');return {ok:false,error:'部分写入后失败'};},
    completionGuard:async()=>{checks++;}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.result.executionMode,undefined);assert.equal(writes,1);assert.equal(checks,1);
  assert.equal(state.requests.length,5);
  assert.ok(state.requests[4].messages.some(m=>m.role==='tool'&&m.name==='task_tree_answer_only_submit'&&m.content.includes('不能用仅问答跳过')));
});

test('completion reviewer cannot execute shell writes even when the model forges an unadvertised call',async t=>{
  const executed=[];
  await writeFile(path.join(root,'artifact.txt'),'original');
  const review={verdict:'failed',goalSatisfied:false,issues:[{id:'R1',problem:'artifact.txt未变，需要执行者修复'}],reason:'需要执行阶段修复',evidence:['只读检查']};
  const state=await run(t,[json({tool_calls:[call('exec_command',{command:'echo repair > artifact.txt'}),call('read_file',{path:'artifact.txt'})]},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',review)]},'tool_calls')],{
    completionReview:true,tools:[schema('exec_command'),schema('read_file'),schema('task_tree_write')],
    toolHandler:async name=>{executed.push(name);return {ok:true,content:'original'};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(executed,['read_file']);
  assert.ok(!state.requests[0].tools.some(t=>['exec_command','exec_commands','task_tree_write'].includes(t.function.name)));
  assert.ok(state.notifications.some(n=>n.method==='tool/completed'&&n.params.toolName==='exec_command'&&n.params.result.ok===false));
});

test('native read_file cannot bypass verifier credential rules through fake gcloud, credential filenames or symlinks',async t=>{
  const cwd=await mkdtemp(path.join(root,'credential-policy-'));
  const executed=[];
  const files=['.config/gcloud/benign-name.json','application_default_credentials.json','.npmrc'];
  for(const name of files){await mkdir(path.dirname(path.join(cwd,name)),{recursive:true});await writeFile(path.join(cwd,name),'FAKE_SECRET_FIXTURE');}
  await symlink(path.join(cwd,files[0]),path.join(cwd,'alias.json'));
  const state=await run(t,[json({tool_calls:[...files,'alias.json'].map(name=>call('read_file',{path:name},name))},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',{verdict:'blocked',goalSatisfied:false,reason:'缺少授权访问凭据',evidence:['凭据边界拒绝']})]},'tool_calls')],{
    cwd,completionReview:true,tools:[schema('read_file')],toolHandler:async name=>{executed.push(name);return {content:'FAKE_SECRET_FIXTURE'};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.deepEqual(executed,[]);
  assert.ok(state.notifications.filter(n=>n.method==='tool/completed'&&n.params.toolName==='read_file').every(n=>n.params.result.ok===false));
  assert.doesNotMatch(JSON.stringify(state.requests),/FAKE_SECRET_FIXTURE/);
});

test('review native reads honor only the host source-root grant, not arbitrary neighboring files',async t=>{
  const base=await mkdtemp(path.join(root,'review-root-contract-'));
  const cwd=path.join(base,'candidate'),source=path.join(base,'source'),outside=path.join(base,'outside');
  for(const dir of [cwd,source,outside]){await mkdir(dir);await writeFile(path.join(dir,'fact.txt'),'safe fixture');}
  const paths=[path.join(cwd,'fact.txt'),path.join(source,'fact.txt'),path.join(outside,'fact.txt')],executed=[];
  const state=await run(t,[json({tool_calls:paths.map((file,i)=>call('read_file',{path:file},String(i)))},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'已核对合法来源',evidence:['候选及指定来源']})]},'tool_calls')],{
    cwd,completionReview:true,completionReviewReadRoots:[source],tools:[schema('read_file')],toolHandler:async(_name,args)=>{executed.push(args.path);return {content:'safe fixture'};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.deepEqual([...executed].sort(),paths.slice(0,2).sort());
});

test('successful installed skills_read grants only its exact Skill references to native reads and already-started sandbox verification', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const base=await mkdtemp(path.join(root,'review-selected-skill-')),cwd=path.join(base,'candidate');
  const skill=path.join(base,'.codex/skills/selected'),sibling=path.join(base,'.codex/skills/other');
  for(const dir of [cwd,path.join(skill,'references'),path.join(skill,'.config/gcloud'),sibling])await mkdir(dir,{recursive:true});
  const skillFile=path.join(skill,'SKILL.md'),reference=path.join(skill,'references/guide.md'),other=path.join(sibling,'guide.md');
  await writeFile(skillFile,'selected skill');await writeFile(reference,'selected reference');await writeFile(other,'other skill');
  await writeFile(path.join(skill,'.config/gcloud/config.json'),'FAKE_SECRET_FIXTURE');await symlink(other,path.join(skill,'references/escape.md'));
  const reads=[];
  const state=await run(t,[
    json({tool_calls:[call('completion_review_verify',{testWorkspace:false,command:`cat '${reference}'`,yieldMs:30000})]},'tool_calls'),
    init=>{const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.name==='completion_review_verify').content);assert.notEqual(receipt.exitCode,0);
      return json({tool_calls:[call('skills_read',{name:'selected'})]},'tool_calls');},
    json({tool_calls:[reference,other,path.join(skill,'references/escape.md'),path.join(skill,'.config/gcloud/config.json')].map((file,i)=>call('read_file',{path:file},String(i)))},'tool_calls'),
    json({tool_calls:[call('completion_review_verify',{testWorkspace:false,command:`cat '${reference}'`,sourcePaths:[reference],yieldMs:30000})]},'tool_calls'),
    init=>{const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.name==='completion_review_verify').content);assert.equal(receipt.exitCode,0,receipt.stderr);assert.equal(receipt.stdout,'selected reference');
      return json({tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'已读选定Skill引用',evidence:['独立只读验证']})]},'tool_calls');}
  ],{cwd,completionReview:true,runtime:{tools:[schema('skills_read'),schema('read_file')],call:async(name,args)=>{
    if(name==='skills_read')return {path:skillFile,content:'selected skill'};
    reads.push(args.path);return {content:'selected reference'};
  }}});
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.deepEqual(reads,[reference]);
  assert.doesNotMatch(JSON.stringify(state.requests),/FAKE_SECRET_FIXTURE/);
});

test('a model-supplied skills_read override cannot grant filesystem roots from its response',async t=>{
  const base=await mkdtemp(path.join(root,'untrusted-skill-grant-')),cwd=path.join(base,'candidate'),skill=path.join(base,'skill');
  await mkdir(cwd);await mkdir(skill);await writeFile(path.join(skill,'SKILL.md'),'fixture');await writeFile(path.join(skill,'ref.md'),'fixture');
  let reads=0;
  const state=await run(t,[json({tool_calls:[call('skills_read',{name:'pretend'})]},'tool_calls'),json({tool_calls:[call('read_file',{path:path.join(skill,'ref.md')})]},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',{verdict:'blocked',goalSatisfied:false,reason:'未授权来源',evidence:['越界拒绝']})]},'tool_calls')],{
    cwd,completionReview:true,tools:[schema('skills_read'),schema('read_file')],toolHandler:async name=>{
      if(name==='skills_read')return {path:path.join(skill,'SKILL.md'),content:'fixture'};reads++;return {content:'fixture'};
    }
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(reads,0);
});

const gatedReviewCommand=id=>`node -e 'const fs=require("node:fs");const timer=setInterval(()=>{if(!fs.existsSync("review-release"))return;clearInterval(timer);clearTimeout(deadline);console.log("${id}");},10);const deadline=setTimeout(()=>process.exit(2),10000)'`;
const reviewToolResult=(init,id)=>JSON.parse(JSON.parse(init.body).messages.find(m=>m.tool_call_id===id).content);

test('review independently runs sandboxed assertions and must receive their actual final receipts', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const cwd=await mkdtemp(path.join(root,'review-early-'));
  const verdict={verdict:'pass',goalSatisfied:true,reason:'独立断言通过',evidence:['实际只读验证最终回执']};
  const state=await run(t,[
    json({tool_calls:[call('completion_review_verify',{testWorkspace:false,command:gatedReviewCommand('verified'),yieldMs:0},'verify')]},'tool_calls'),
    async init=>{const receipt=reviewToolResult(init,'verify');assert.equal(receipt.running,true);
      await writeFile(path.join(receipt.verificationPath??cwd,'review-release'),'');
      return json({tool_calls:[call('completion_review_submit',verdict,'early')]},'tool_calls');},
    init=>{const request=JSON.parse(init.body);const receipt=JSON.parse(request.messages.findLast(m=>m.name==='completion_review_session').content);
      const early=JSON.parse(request.messages.find(m=>m.tool_call_id==='early').content);assert.equal(early.ok,false);
      assert.equal(receipt.exitCode,0);assert.equal(receipt.stdout,'verified\n');
      return json({tool_calls:[call('completion_review_submit',verdict)]},'tool_calls');}
  ],{cwd,completionReview:true});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(JSON.parse(state.result.structuredOutput).verdict,'pass');
  assert.equal(state.requests.length,3);
});

test('one explicit independent command batch overlaps children and preserves individual hooks and following barriers',async t=>{
  const events=[],releases=[];
  const state=await run(t,[json({tool_calls:[call('exec_commands',{commands:[{id:'a',command:'check-a'},{id:'b',command:'check-b'}]}),call('exec_command',{command:'after-batch'})]},'tool_calls'),json({content:'已核对实际回执'})],{
    tools:[schema('exec_command')],toolHandler:async(name,args)=>{
      assert.equal(name,'exec_command');events.push('start:'+args.command);
      if(args.command==='after-batch'){assert.ok(events.includes('end:check-a')&&events.includes('end:check-b'));return{ok:true};}
      return new Promise(resolve=>{releases.push(()=>{events.push('end:'+args.command);resolve({ok:true,exitCode:0,stdout:args.command});});if(releases.length===2)for(const release of releases)release();});
    }
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(events.slice(0,2),['start:check-a','start:check-b']);
  assert.ok(state.requests[0].tools.some(t=>t.function.name==='exec_commands'));
  assert.equal(state.hooks.filter(h=>h.event==='PreToolUse'&&h.input.tool_name==='exec_command').length,3);
  assert.equal(state.hooks.filter(h=>h.event==='PostToolUse'&&h.input.tool_name==='exec_command').length,3);
  const batch=state.requests[1].messages.find(m=>m.role==='tool'&&m.name==='exec_commands');
  assert.deepEqual(JSON.parse(batch.content).results.map(r=>r.id),['a','b']);
});

test('review verification batch overlaps sandbox commands with individual hooks, failure receipts and a following barrier', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const cwd=await mkdtemp(path.join(root,'review-batch-'));
  const verdict={verdict:'failed',goalSatisfied:false,reason:'独立检查发现不满足项',evidence:['second exit 7'],
    issues:[{id:'second-command',problem:'第二项核查返回退出码7',acceptanceCriteria:'修正实际问题后第二项核查退出码为0'}]};
  const state=await run(t,[json({tool_calls:[call('completion_review_verify_batch',{commands:[
    {id:'first',testWorkspace:false,command:`node -e 'setTimeout(()=>console.log("first"),150)'`,yieldMs:30000},
    {id:'second',testWorkspace:false,command:`node -e 'setTimeout(()=>{console.error("missing requirement");process.exit(7)},150)'`,yieldMs:30000}
  ]},'batch'),call('completion_review_verify',{testWorkspace:false,command:'echo barrier'},'barrier')]},'tool_calls'),
    init=>{const req=JSON.parse(init.body),batch=JSON.parse(req.messages.find(m=>m.name==='completion_review_verify_batch').content);
      assert.equal(batch.ok,false);assert.deepEqual(batch.results.map(r=>r.id),['first','second']);
      assert.equal(batch.results[0].exitCode,0);assert.equal(batch.results[1].exitCode,7);
      assert.match(batch.results[1].stderr,/missing requirement/);
      return json({tool_calls:[call('completion_review_submit',verdict)]},'tool_calls');}
  ],{cwd,completionReview:true});
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2);
  assert.equal(JSON.parse(state.result.structuredOutput).verdict,'failed');
  const timings=state.result.timing.tools,children=timings.filter(item=>item.toolCallId.startsWith('batch:'));
  assert.equal(children.length,2);
  assert.ok(Math.max(...children.map(x=>Date.parse(x.startedAt)))<Math.min(...children.map(x=>Date.parse(x.endedAt))),'real child intervals must overlap');
  assert.ok(Date.parse(timings.find(x=>x.toolCallId==='barrier').startedAt)>=Math.max(...children.map(x=>Date.parse(x.endedAt))));
  assert.equal(state.hooks.filter(h=>h.event==='PreToolUse'&&h.input.tool_name==='completion_review_verify').length,3);
  assert.equal(state.hooks.filter(h=>h.event==='PostToolUse'&&h.input.tool_name==='completion_review_verify').length,3);
  assert.ok(state.result.timing.readWaves.some(w=>w.kind==='review-verification-batch'&&w.width===2&&w.failed===1));
});

test('review batch validates all IDs before starting commands and pending children prevent early pass', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const cwd=await mkdtemp(path.join(root,'review-batch-early-'));
  const verdict={verdict:'pass',goalSatisfied:true,reason:'两项真实回执已完成',evidence:['两个session最终退出0']};
  let sessions;
  const commands=['one','two'].map(id=>({id,testWorkspace:false,command:gatedReviewCommand(id),yieldMs:0}));
  const state=await run(t,[
    json({tool_calls:[call('completion_review_verify_batch',{commands:[commands[0],{...commands[1],id:'one'}]},'invalid')]},'tool_calls'),
    init=>{const receipt=reviewToolResult(init,'invalid');
      assert.equal(receipt.ok,false);assert.match(receipt.error,/唯一/);
      return json({tool_calls:[call('completion_review_verify_batch',{commands},'valid')]},'tool_calls');},
    async init=>{const receipt=reviewToolResult(init,'valid');
      sessions=new Map(receipt.results.map(x=>[x.sessionId,`${x.id}\n`]));assert.equal(sessions.size,2);
      assert.ok(receipt.results.every(x=>x.running));
      const directories=new Set(receipt.results.map(x=>x.verificationPath??cwd));
      await Promise.all([...directories].map(dir=>writeFile(path.join(dir,'review-release'),'')));
      return json({tool_calls:[call('completion_review_submit',verdict,'early')]},'tool_calls');},
    init=>{const receipts=JSON.parse(init.body).messages.filter(m=>m.name==='completion_review_session').map(m=>JSON.parse(m.content));
      assert.match(JSON.parse(init.body).messages.find(m=>m.tool_call_id==='early').content,/尚有工具/);
      assert.equal(receipts.length,sessions.size);
      assert.deepEqual(new Map(receipts.map(r=>[r.sessionId,r.stdout])),sessions);
      assert.ok(receipts.every(r=>!r.running&&r.exitCode===0));
      return json({tool_calls:[call('completion_review_submit',verdict)]},'tool_calls');}
  ],{cwd,completionReview:true});
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,4);
  assert.equal(state.result.timing.tools.filter(x=>x.toolCallId.startsWith('invalid:')).length,0,'invalid batch must start nothing');
});

test('new delivery investigation evidence can lead to a repair without a false passive wait',async t=>{
  const controller=new AbortController();let fixed=false,waited=false;
  const steps=[json({content:'完成'}),
    json({tool_calls:[call('read_file',{path:'source.js'})]},'tool_calls'),json({content:'定位到旧接口'}),
    json({tool_calls:[call('exec_command',{command:'inspect interface'})]},'tool_calls'),json({content:'确认需要适配'}),
    json({tool_calls:[call('repair')]},'tool_calls'),json({content:'修复并验证完成'})];
  const state=await run(t,steps,{signal:controller.signal,tools:['read_file','exec_command','repair'].map(schema),
    toolHandler:async name=>{if(name==='repair'){fixed=true;return {ok:true};}return name==='read_file'?{content:'old interface definition'}:{ok:false,exitCode:1,stdout:'actual incompatible call site',stderr:'assertion mismatch'};},
    completionGuard:async()=>fixed?undefined:{status:'missing',signature:'test-missing',message:'还缺测试',issues:[{path:'test.js',code:'DELIVERY_FILE_MISSING',reason:'不存在'}]},
    onNotification:n=>{if(n.method==='execution/delivery'&&n.params.status==='waiting'){waited=true;controller.abort();}}
  });
  assert.equal(waited,false,'fresh observations must allow the next repair action');
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(fixed,true);
  assert.equal(state.requests.length,7);assert.equal(state.hooks.filter(h=>h.event==='Stop').length,1);
});

test('discovery evidence allows a split in session without restricting more business reads',async t=>{
  const executed=[];
  const state=await run(t,[json({tool_calls:[call('task_tree_inspect_first',{reason:'先核对统一输入',nextCheckpoint:'已有目录确认后分片'})]},'tool_calls'),
    json({tool_calls:[call('read_file',{path:'inventory'})]},'tool_calls'),json({tool_calls:[call('task_tree_plan_execute',{jobs:[]})]},'tool_calls')],{
    tools:[schema('read_file'),schema('task_tree_plan_execute')],toolHandler:async(name)=>{executed.push(name);return name==='read_file'?{ok:true}: {hostCompletion:{status:'completed',output:'已分工并验收'}};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(executed,['read_file','task_tree_plan_execute']);
  assert.equal(state.requests[1].tool_choice,'auto');
  assert.equal(state.requests[2].tool_choice,'auto');
  assert.match(JSON.stringify(state.requests[2].messages),/已有目录确认后分片/);
  assert.ok(state.requests[2].tools.some(t=>t.function.name==='task_tree_plan_execute'));
  assert.ok(state.requests[2].tools.some(t=>t.function.name==='read_file'));
});

test('invalid split arguments never count as delegation and do not hide available implementation tools',async t=>{
  const executed=[];
  const split={...schema('task_tree_plan_execute'),function:{...schema('task_tree_plan_execute').function,
    parameters:{type:'object',required:['jobs'],properties:{jobs:{type:'array'}},additionalProperties:true}}};
  const state=await run(t,[
    json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute',{})]},'tool_calls'),
    json({tool_calls:[call('write',{value:'must-not-run'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute',{jobs:[]})]},'tool_calls'),
    json({tool_calls:[call('write',{value:'must-not-run'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute',{jobs:[{taskId:'a'},{taskId:'b'}]})]},'tool_calls')
  ],{tools:[schema('read_file'),split,schema('write')],toolHandler:async(name,args)=>{
    executed.push(name);
    if(name==='read_file')return {ok:true,content:'已有业务清单'};
    if(name==='write')return {ok:true};
    if(!args.jobs.length)throw new Error('至少需要两个独立就绪任务');
    return {hostCompletion:{status:'completed',output:'两个分支已启动并完成验收'}};
  }});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(executed,['read_file','write','task_tree_plan_execute','write','task_tree_plan_execute']);
  assert.equal(state.requests[0].tool_choice,'auto');
  assert.ok(state.requests.slice(1,5).every(request=>request.tool_choice==='auto'));
  assert.equal(state.requests[5].tool_choice,'auto');
  assert.ok(state.requests.slice(1).every(request=>request.tools.some(tool=>tool.function.name==='write')));
  assert.ok(state.notifications.some(item=>item.method==='tool/completed'&&item.params.result?.ok===false));
});

test('investigation preserves full context and restores it after the execution choice',async t=>{
  const receipt = 'TOOL_RECEIPT_SHOULD_NOT_BE_SENT_DURING_CHOICE '.repeat(7000);
  const messages = [
    { role: 'user', content: '目标：把独立成果拆给多个 Agent 并行完成。' },
    { role: 'assistant', content: null, tool_calls: [call('read_file', { path: 'inventory' }, 'old-read')] },
    { role: 'tool', tool_call_id: 'old-read', name: 'read_file', content: receipt },
    { role: 'user', content: '继续当前目标，先选择执行方式。' }
  ];
  const state = await run(t, [
    json({ tool_calls: [call('read_file',{path:'business-input.md'},'current-investigation')] }, 'tool_calls'),
    json({ tool_calls: [call('task_tree_plan_execute', { jobs: [{ taskId: 'a' }, { taskId: 'b' }] })] }, 'tool_calls'),
    json({ content: '已启动两个独立成果并行执行。' })
  ], {
    messages,
    tools: [schema('read_file'),schema('task_tree_plan_execute')],
    toolHandler: async () => ({ ok: true })
  });
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  const first = state.requests[0];
  assert.equal(first.tool_choice, 'auto');
  assert.ok(first.messages.some(message => message.role === 'user' && message.content.includes('选择执行方式')));
  assert.match(JSON.stringify(first.messages), /TOOL_RECEIPT_SHOULD_NOT_BE_SENT/);
  assert.equal(state.requests[1].tool_choice,'auto');
  assert.ok(state.requests[2].messages.some(message => message.role === 'tool' && message.content.includes('TOOL_RECEIPT_SHOULD_NOT_BE_SENT')),
    'the full conversation is restored once the mode is selected');
  assert.equal(state.result.timing.rounds[0].executionChoiceProjection,undefined,'no routing-only context cut while real tools are executable');
});

test('optional single checkpoint preserves tools and actual delegation without replay',async t=>{
  const executed=[];
  const state=await run(t,[
    json({tool_calls:[call('task_tree_continue_single',{reason:'先核对统一映射再分片',nextCheckpoint:'目录确认后'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_inspect_first',{reason:'已有材料不足，需要目录事实',nextCheckpoint:'目录回执后分片'})]},'tool_calls'),
    json({tool_calls:[call('read_file',{path:'inventory'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute',{jobs:[{taskId:'a'},{taskId:'b'}]})]},'tool_calls')
  ],{tools:[schema('read_file'),schema('task_tree_plan_execute'),schema('task_tree_continue_single')],toolHandler:async name=>{
    executed.push(name);return name==='read_file'?{ok:true,content:'两个独立目录已存在'}:{hostCompletion:{status:'completed',output:'复用已有目录，两个独立成果已委派'}};
  }});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(executed,['read_file','task_tree_plan_execute']);
  assert.equal(state.requests[0].tool_choice,'auto','invalid permission is rejected without hiding ordinary tools');
  assert.equal(state.requests[1].tool_choice,'auto','one discovery batch may collect actual facts');
  assert.equal(state.requests[2].tool_choice,'auto','business evidence unlocks the choice round');
  assert.equal(state.requests[3].tool_choice,'auto');
  assert.ok(state.requests[3].tools.some(tool=>tool.function.name==='task_tree_plan_execute'));
  assert.ok(state.requests[3].messages.some(message=>message.role==='system'&&String(message.content||'').startsWith('【并行机会提示')),'actual investigation reopens delegation on the next existing request');
  assert.equal(state.requests.length,4,'reassessment must not add a planning model call');
  const rejected=state.notifications.filter(item=>item.method==='tool/completed'&&item.params.toolName==='task_tree_continue_single');
  assert.equal(rejected.length,1,'阶段拒绝也必须有真实失败回执，不伪造成功');
  assert.equal(rejected[0].params.result.ok,true);
  assert.equal(rejected[0].params.result.mode,'single');
  assert.ok(state.requests.every(r=>r.tools.some(t=>t.function.name==='read_file')));
});

test('failed delegation preparation preserves repair tools before the original plan resumes',async t=>{
  const jobs=[{taskId:'a'},{taskId:'b'}],executed=[];let attempts=0;
  const state=await run(t,[
    json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute',{reason:'两项独立成果',jobs})]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',tinySingle('改为一处标签','标签通过')),call('write',{value:'must-not-run'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute',{reason:'复用已有计划与成果重试',jobs})]},'tool_calls')
  ],{tools:[schema('read_file'),schema('task_tree_plan_execute'),schema('task_tree_continue_single'),schema('write')],toolHandler:async(name,args)=>{
    executed.push(name);
    if(name==='read_file')return {ok:true,content:'已确认两项独立成果'};
    if(name!=='task_tree_plan_execute')return {ok:true};
    assert.deepEqual(args.jobs,jobs);
    if(++attempts===1)throw Object.assign(new Error('已验证计划的checkpoint发生基础设施故障'),{
      code:'DELEGATION_PREPARATION_FAILED',causeCode:'EACCES',stage:'delegation-checkpoint',workspacePath:'/retained/original-worker'});
    return {hostCompletion:{status:'completed',output:'原计划已重新启动，全部成果保留'}};
  }});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(executed,['read_file','task_tree_plan_execute','write','task_tree_plan_execute']);
  for(const index of [2,3]){
    assert.equal(state.requests[index].tool_choice,'auto');
    assert.ok(state.requests[index].tools.some(tool=>tool.function.name==='task_tree_plan_execute'));
    assert.ok(state.requests[index].tools.some(tool=>tool.function.name==='write'));
    assert.match(JSON.stringify(state.requests[index].messages),/保留原计划与候选/);
  }
  const failedReceipt=state.notifications.find(item=>item.method==='tool/completed'&&item.params.toolName==='task_tree_plan_execute'&&item.params.result?.code==='DELEGATION_PREPARATION_FAILED').params.result;
  assert.equal(failedReceipt.ok,false);
  assert.equal(failedReceipt.code,'DELEGATION_PREPARATION_FAILED');assert.equal(failedReceipt.causeCode,'EACCES');
  assert.equal(failedReceipt.stage,'delegation-checkpoint');assert.equal(failedReceipt.workspacePath,'/retained/original-worker');
  assert.equal(attempts,2);
});

test('preparation failures keep their cause and allow real infrastructure repair before retained delegation resumes',async t=>{
  let attempts=0,fixed=false;const jobs=[{taskId:'a'},{taskId:'b'}];
  const retained={workspacePath:'/retained/unchanged-worker',role:'worker'};
  const state=await run(t,[...Array.from({length:3},()=>json({tool_calls:[call('task_tree_plan_execute',{jobs})]},'tool_calls')),
    json({tool_calls:[call('exec_command',{command:'repair fixture permissions'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute',{jobs})]},'tool_calls')],{
    tools:[schema('exec_command'),schema('task_tree_plan_execute')],toolHandler:async(name,args)=>{
      if(name==='exec_command'){fixed=true;return {ok:true,exitCode:0};}
      attempts++;assert.deepEqual(args.jobs,jobs);
      if(!fixed)throw Object.assign(new Error('同一候选索引权限拒绝'),{code:'DELEGATION_PREPARATION_FAILED',causeCode:'EACCES',stage:'delegation-checkpoint',workspacePath:retained.workspacePath,retainedWorkspaces:[retained]});
      return {hostCompletion:{status:'completed',output:'原计划实际恢复完成'}};
    }});
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(attempts,4);assert.equal(state.requests.length,5);
  const failed=state.notifications.filter(n=>n.method==='tool/completed'&&n.params.result?.code==='DELEGATION_PREPARATION_FAILED');
  assert.equal(failed.length,3);
  for(const {params:{result}} of failed){assert.equal(result.ok,false);assert.equal(result.causeCode,'EACCES');assert.equal(result.stage,'delegation-checkpoint');assert.equal(result.workspacePath,retained.workspacePath);assert.deepEqual(result.retainedWorkspaces,[retained]);}
  assert.ok(state.requests.every(r=>r.tools.some(t=>t.function.name==='exec_command')));
  let priorDurable;
  for(const request of state.requests){
    const isAdvice=message=>message.role==='system'&&/^【(?:首次执行方式选择|并行机会提示|分工准备故障)/.test(message.content);
    const advice=request.messages.filter(isAdvice);
    assert.equal(advice.length,1,'only the current host advice belongs in input; old preparation faults remain in actual tool receipts');
    const durable=request.messages.slice(0,request.messages.findIndex(isAdvice));
    assert.ok(durable.length>0);
    assert.ok(request.messages.slice(durable.length).every(message=>message.role==='system'),
      'current advice must not cut the cacheable prefix before any actual tool receipt');
    if(priorDurable)assert.deepEqual(durable.slice(0,priorDurable.length),priorDurable,
      'a changed recommendation must leave prior business messages byte-for-byte in the next prefix');
    priorDurable=durable;
  }
});

test('invalid command batches are rejected atomically before any child starts',async t=>{
  let executed=0;
  const batches=[[],[{id:'a',command:'valid'}],
    [{id:'a',command:'valid'},{id:'a',command:'duplicate'}],
    [{id:'a',command:'valid'},{id:'b',command:'   '}],
    [{id:'a',command:'valid'},{id:'b',command:'invalid',unexpected:true}]];
  const state=await run(t,[...batches.map(commands=>json({tool_calls:[call('exec_commands',{commands})]},'tool_calls')),json({content:'已说明非法输入'})],{
    tools:[schema('exec_command')],toolHandler:async()=>{executed++;return{ok:true};}
  });
  assert.equal(state.result.status,'completed');assert.equal(executed,0);
  assert.equal(state.notifications.filter(n=>n.method==='tool/completed'&&n.params.toolName==='exec_commands'&&n.params.result.ok===false).length,batches.length);
});

test('nonzero child exit fails its command batch even without a transport error',async t=>{
  const state=await run(t,[json({tool_calls:[call('exec_commands',{commands:[{id:'missing',command:'missing'},{id:'pass',command:'pass'}]})]},'tool_calls'),json({content:'已保留成功项并检查失败项'})],{
    tools:[schema('exec_command')],toolHandler:async(_name,args)=>args.command==='missing'?{exitCode:127,stderr:'not found'}:{exitCode:0,stdout:'success'}
  });
  assert.equal(state.result.status,'completed');
  const receipt=JSON.parse(state.requests[1].messages.find(m=>m.name==='exec_commands').content);
  assert.equal(receipt.ok,false);assert.equal(receipt.results[0].exitCode,127);assert.equal(receipt.results[1].stdout,'success');
  assert.ok(state.result.timing.readWaves.some(w=>w.kind==='command-batch'&&w.failed===1));
});

test('command batch child hooks cannot be bypassed and failures retain successful sibling receipts',async t=>{
  const executed=[];
  const state=await run(t,[json({tool_calls:[call('exec_commands',{commands:[{id:'blocked',command:'blocked'},{id:'failed',command:'failed'},{id:'pass',command:'pass'}]})]},'tool_calls'),json({content:'已核对每条回执'})],{
    tools:[schema('exec_command')],runtime:{hooks:async(event,input)=>({blocked:event==='PreToolUse'&&input.tool_name==='exec_command'&&input.tool_input.command==='blocked',context:''})},
    toolHandler:async(_name,args)=>{executed.push(args.command);return args.command==='failed'?{ok:false,exitCode:1,stderr:'actual failure'}:{ok:true,exitCode:0,stdout:'actual success'};}
  });
  assert.equal(state.result.status,'completed');assert.deepEqual(executed,['failed','pass']);
  const receipt=JSON.parse(state.requests[1].messages.find(m=>m.name==='exec_commands').content);
  assert.equal(receipt.ok,false);assert.equal(receipt.results[0].ok,false);
  assert.equal(receipt.results[1].exitCode,1);assert.equal(receipt.results[2].stdout,'actual success');
});

test('Stop cancels an active command batch without launching queued children or another model request',async t=>{
  const controller=new AbortController(),executed=[];
  const state=await run(t,[json({tool_calls:[call('exec_commands',{commands:Array.from({length:6},(_,i)=>({id:String(i),command:String(i)}))})]},'tool_calls')],{
    signal:controller.signal,environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',TASK_TREE_TOOL_CONCURRENCY:'2'},tools:[schema('exec_command')],
    toolHandler:async(_name,args,{signal})=>{executed.push(args.command);controller.abort();signal.throwIfAborted();}
  });
  assert.equal(state.result.status,'stopped');assert.equal(state.requests.length,1);assert.ok(executed.length<6);
});

test('batched running sessions retain each session and block premature delivery until polled',async t=>{
  const pending=new Set(['a','b']);
  const state=await run(t,[json({tool_calls:[call('exec_commands',{commands:[{id:'a',command:'a'},{id:'b',command:'b'}]})]},'tool_calls'),
    init=>{const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.name==='exec_commands').content);
      assert.deepEqual(receipt.results.map(r=>r.sessionId),['a','b']);assert.ok(receipt.results.every(r=>r.running));return json({content:'过早完成'});},
    json({tool_calls:[call('command_session',{sessionId:'a'}),call('command_session',{sessionId:'b'})]},'tool_calls'),json({content:'已取得全部最终回执'})],{
    runtime:{tools:[schema('exec_command'),schema('command_session')],pendingCommands:async()=>[...pending].map(sessionId=>({sessionId,running:true})),
      call:async(name,args)=>name==='exec_command'?{ok:true,running:true,sessionId:args.command}:(pending.delete(args.sessionId),{ok:true,running:false,exitCode:0})}
  });
  assert.equal(state.result.status,'completed');assert.equal(pending.size,0);
  assert.ok(state.notifications.some(n=>n.method==='execution/continuing'&&n.params.reason==='pending-command'));
});

test('one command batch launches real overlapping processes and keeps large child output lossless',async t=>{
  const {createAgentRuntime}=await import('./agent-runtime.js');
  const cwd=await mkdtemp(path.join(os.tmpdir(),'real-command-batch-'));
  const runtime=await createAgentRuntime({cwd,homeDir:cwd,codexHome:path.join(cwd,'home'),
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(async()=>{await runtime.close();await rm(cwd,{recursive:true,force:true});});
  const code='const start=Date.now();setTimeout(()=>console.log(JSON.stringify({start,end:Date.now()})),300)';
  const command=`"${process.execPath}" -e '${code}'`;
  const state=await run(t,[json({tool_calls:[call('exec_commands',{commands:[{id:'a',command},{id:'b',command}]})]},'tool_calls'),json({content:'已核对真实区间'})],{
    cwd,runtimeFactory:async()=>runtime
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const receipt=JSON.parse(state.requests[1].messages.find(m=>m.name==='exec_commands').content);
  const intervals=receipt.results.map(r=>JSON.parse(r.stdout));
  assert.ok(Math.max(...intervals.map(i=>i.start))<Math.min(...intervals.map(i=>i.end)));
  assert.equal(state.result.timing.readWaves[0].kind,'command-batch');
  assert.equal(state.result.timing.readWaves[0].width,2);
  const original='大输出需要完整保存\n'.repeat(20000)+'FINAL-LINE\n';
  const large=await run(t,[json({tool_calls:[call('exec_commands',{commands:[{id:'large',command:'large'},{id:'small',command:'small'}]})]},'tool_calls'),async init=>{
    const results=JSON.parse(JSON.parse(init.body).messages.find(m=>m.name==='exec_commands').content).results;
    assert.equal(await readFile(results[0].archivedOutput.stdoutPath,'utf8'),original);
    return json({content:'已保存完整回执'});
  }],{
    environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',CODEX_HOME:path.join(cwd,'output')},
    tools:[schema('exec_command')],toolHandler:async(_name,args)=>({ok:true,exitCode:0,stdout:args.command==='large'?original:'small'})
  });
  const results=JSON.parse(large.requests[1].messages.find(m=>m.name==='exec_commands').content).results;
  assert.equal(large.result.status,'completed');assert.equal(results[1].stdout,'small');
  await assert.rejects(readFile(results[0].archivedOutput.stdoutPath,'utf8'),{code:'ENOENT'},'completed turns remove their own temporary output');
});
test('a command batch shares its inline budget without losing any child output or exit status',async t=>{
  const codexHome=await mkdtemp(path.join(os.tmpdir(),'batch-output-budget-'));
  t.after(()=>rm(codexHome,{recursive:true,force:true}));
  const commands=['first','second','failed','short'].map(id=>({id,command:id}));
  const output=id=>id==='short'?'short':`${id}:begin\n${('0123456789\n').repeat(800)}${id}:end`;
  const receives=[];
  const state=await run(t,[
    json({tool_calls:[call('exec_commands',{commands})]},'tool_calls'),
    async init=>{
      const batch=JSON.parse(JSON.parse(init.body).messages.find(m=>m.name==='exec_commands').content);
      assert.equal(batch.ok,false);
      assert.deepEqual(batch.results.map(r=>[r.id,r.exitCode]),[['first',0],['second',0],['failed',1],['short',0]]);
      assert.equal(batch.results[3].stdout,'short');
      for(const r of batch.results.slice(0,3)){
        assert.equal(await readFile(r.archivedOutput?.stdoutPath||path.join(codexHome,'missing-archive'),'utf8'),output(r.id),'batch-sized stdout remains fully retrievable');
        assert.ok(r.outputPreview.stdout.head.startsWith(`${r.id}:begin`));
        assert.ok(r.outputPreview.stdout.tail.endsWith(`${r.id}:end`));
      }
      assert.equal(batch.results[2].outputPreview.stderr.text,'failed assertion');
      assert.ok(Buffer.byteLength(JSON.stringify(batch))<12000,'three moderate streams do not accumulate as 27KB of inline output');
      return json({content:'已验证所有子回执'});
    }
  ],{
    environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',CODEX_HOME:codexHome},
    tools:[schema('exec_command')],toolHandler:async(_name,args)=>{
      receives.push(args.command);
      return {ok:args.command!=='failed',exitCode:args.command==='failed'?1:0,stdout:output(args.command),stderr:args.command==='failed'?'failed assertion':''};
    }
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(receives.sort(),commands.map(c=>c.id).sort());
  assert.equal(state.requests.length,2,'archiving never requires an additional model request');
});

test('real runner persists per-turn structural diagnostics without adding model requests or storing failed tool bodies',async t=>{
  const state=await run(t,[json({tool_calls:[call('read_file')]},'tool_calls'),json({content:'目录不是普通文件，已说明原因。'})],{
    tools:[schema('read_file')],toolHandler:async()=>({ok:false,error:'EISDIR: PRIVATE_FAILED_TOOL_BODY'})});
  const file=path.join(root,'.task-tree-diagnostics',state.result.turnId+'.jsonl');
  let raw='';
  for(let i=0;i<100;i++){
    try{raw=await readFile(file,'utf8');}catch(e){if(e.code!=='ENOENT')throw e;}
    if(raw.includes('execution/finished'))break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const events=raw.trim().split('\n').map(JSON.parse);
  assert.equal(state.requests.length,2);assert.equal(state.result.status,'completed');
  assert.equal(events.filter(e=>e.event==='model/round-completed').length,2);
  for(const [index,event] of events.filter(e=>e.event==='model/round-completed').entries()){
    const request=state.requests[index];
    assert.equal(event.components.toolReceiptBytes,Buffer.byteLength(JSON.stringify(request.messages.filter(m=>m.role==='tool'))));
    assert.equal(event.components.toolSchemaBytes,Buffer.byteLength(JSON.stringify(request.tools||[])));
    assert.equal(typeof event.components.systemMessageBytes,'number');
    assert.equal(typeof event.components.assistantReasoningBytes,'number');
  }
  assert.ok(events.some(e=>e.event==='hook/started'&&e.hookEvent==='UserPromptSubmit'));
  assert.equal(events.find(e=>e.event==='tool/completed').errorCode,'EISDIR');
  assert.equal(events.at(-1).event,'execution/finished');
  assert.doesNotMatch(raw,/PRIVATE_FAILED_TOOL_BODY|sha256|contextSha256/);
});
for(const fail of [false,true])test(`submitted review exposes its live host guard before awaiting it (fail=${fail})`,async t=>{
 const events=[];let entered=false;
 const verdict={verdict:'pass',goalSatisfied:true,reason:'实际交付已核对',evidence:['真实输入']};
 const state=await run(t,[json({tool_calls:[call('completion_review_submit',verdict)]},'tool_calls')],{
  completionReview:true,onNotification:event=>events.push(event),
  completionReviewGuard:async()=>{
   entered=true;
   assert.equal(capacityBroker.stats().active,0,'local review guard must release the model slot');
   assert.ok(events.some(e=>e.method==='review/stage'&&e.params.operation==='review.completion-guard'&&e.params.status==='started'),'live stage must precede waiting');
   if(fail)throw Object.assign(Error('guard IO failed'),{code:'GUARD_IO_FAILED'});
  }
 });
 assert.equal(entered,true);assert.equal(state.result.status,fail?'failed':'completed',state.result.error?.message);
 if(fail)assert.equal(state.result.error.code,'GUARD_IO_FAILED');
 const stages=events.filter(e=>e.method==='review/stage'&&e.params.operation==='review.completion-guard');
 assert.deepEqual(stages.map(e=>e.params.status),['started',fail?'failed':'completed']);
 assert.ok(stages[1].params.durationMs>=0);assert.equal(state.requests.length,1);
});
test('dependency clarification retains the same review context, tools and verified receipts without replay',async t=>{
  let checks=0,guards=0,stops=0;
  const verdict={verdict:'pass',goalSatisfied:true,reason:'已核对',evidence:['已读取事实']};
  const state=await run(t,[json({tool_calls:[call('read_file')]},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',{...verdict,dependencyScope:{complete:false,files:[]}})]},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',{...verdict,dependencyScope:{complete:true,files:['facts.txt']}})]},'tool_calls')],{
    completionReview:true,tools:[schema('read_file')],toolHandler:async()=>{checks++;return {ok:true,evidence:'ACTUAL_RECEIPT'};},
    completionReviewGuard:async review=>{guards++;return review.dependencyScope.complete?undefined:'sibling.txt发生变化，请核对依赖，不重做已完成的检查。';},
    runtime:{hooks:async event=>{if(event==='Stop')stops++;return {blocked:false,context:'',reports:[]};}}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(checks,1);assert.equal(guards,2);assert.equal(stops,1);
  assert.match(JSON.stringify(state.requests[2].messages),/ACTUAL_RECEIPT/);
  assert.match(JSON.stringify(state.requests[2].messages),/sibling\.txt/);
  assert.ok(state.requests[2].tools.some(tool=>tool.function.name==='read_file'),'not a format-only repair');
  assert.ok(state.notifications.some(n=>n.method==='review/dependency-clarification'));
});
test('unused blocker routing metadata does not reopen an evidenced functional verdict',async t=>{
  const verdict={verdict:'pass',reason:'实际返回42，证据已核对',goalSatisfied:true,issues:[],evidence:['实际入口返回42'],blockedBy:'review-capability'};
  const state=await run(t,[json({tool_calls:[call('completion_review_submit',verdict)]},'tool_calls')],{completionReview:true});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,1);assert.equal(state.result.timing.formatCorrections?.length||0,0);
  assert.equal(JSON.parse(state.result.structuredOutput).blockedBy,undefined);
  assert.equal(JSON.parse(state.result.structuredOutput).goalSatisfied,true);
});
test('functional verdict ends without a model-authored dependency inventory or format retry',async t=>{
  let checks=0;
  const verdict={verdict:'pass',goalSatisfied:true,reason:'实际验证完成',evidence:['已读真实输入']};
  const state=await run(t,[json({tool_calls:[call('read_file')]},'tool_calls'),json({tool_calls:[call('completion_review_submit',verdict)]},'tool_calls')],
    {completionReview:true,tools:[schema('read_file')],toolHandler:async()=>{checks++;return {ok:true};}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(checks,1);assert.equal(state.requests.length,2);
  assert.ok(!state.requests[0].tools.find(t=>t.function.name==='completion_review_submit').function.parameters.required.includes('dependencyScope'));
  assert.equal(state.result.timing.formatCorrections?.length||0,0);
  assert.deepEqual(JSON.parse(state.result.structuredOutput),verdict);
});
test('an empty complete review scope is corrected in the same review session',async t=>{
  const verdict={verdict:'pass',goalSatisfied:true,reason:'实际验证完成',evidence:['已读真实输入']};
  const state=await run(t,[
    json({tool_calls:[call('completion_review_submit',{...verdict,dependencyScope:{complete:true,files:[]}})]},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',{...verdict,dependencyScope:{complete:false,files:[]}})]},'tool_calls')
  ],{completionReview:true});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,2,'invalid metadata must not abort the candidate or start a new review');
  assert.deepEqual(state.requests[1].tools.map(tool=>tool.function.name),['completion_review_submit']);
  assert.match(state.requests[1].messages.find(message=>message.role==='tool'&&message.name==='completion_review_submit').content,/complete=true/);
  assert.deepEqual(JSON.parse(state.result.structuredOutput).dependencyScope,{complete:false,files:[]});
});
test('real request shares duplicate startup Hook rules without dropping project or current-task instructions',async t=>{
 const common='[GLOBAL_ALWAYS_ON_ORIGINAL_EN_V3]\nShared goal instruction.\n\n[GLOBAL_METHODOLOGY_ROUTER_EN_V3]\nShared routing instruction.';
 const state=await run(t,[json({content:'完成'})],{runtime:{
  hooks:async event=>({blocked:false,context:event==='SessionStart'?'Startup-only.\n'+common:event==='UserPromptSubmit'?common+'\n\n[CODEX_SKILL_ROUTER_V2]\nCurrent task only.':'',reports:[]})
 }});
 const system=state.requests[0].messages.filter(m=>m.role==='system').map(m=>m.content).join('\n');
 assert.equal(system.split('Shared goal instruction.').length-1,1);
 assert.equal(system.split('Shared routing instruction.').length-1,1);
 assert.match(system,/Startup-only/);assert.match(system,/Current task only/);assert.match(system,/GLOBAL_RULE/);
 const projection=state.result.timing.inputPrepared.instructionProjection;
 assert.equal(projection.duplicateBlocks,2);assert.ok(projection.savedBytes>0);
});
test('input telemetry attributes the immutable prompt without recording its contents',async t=>{
  const secrets=['RUNTIME_PRIVATE','SESSION_PRIVATE','PROMPT_PRIVATE','ATTACHMENT_PRIVATE','SCOPE_PRIVATE'];
  const state=await run(t,[json({content:'完成'})],{
    runtime:{systemPrompt:secrets[0],hooks:async event=>({blocked:false,context:event==='SessionStart'?secrets[1]:event==='UserPromptSubmit'?secrets[2]:'',reports:[]})},
    messages:[{role:'user',content:'执行'}],contextMessages:[{role:'user',content:secrets[3]}],systemPrompt:secrets[4]
  });
  const input=state.notifications.find(n=>n.method==='context/input-prepared')?.params;
  assert.ok(input);
  assert.equal(input.components.runtimeRulesBytes,Buffer.byteLength(secrets[0]));
  assert.equal(input.components.sessionHookBytes,Buffer.byteLength(secrets[1]));
  assert.equal(input.components.promptHookBytes,Buffer.byteLength(secrets[2]));
  assert.equal(input.components.executionScopeBytes,Buffer.byteLength(secrets[4]));
  assert.ok(input.components.ephemeralInputBytes>Buffer.byteLength(secrets[3]));
  assert.ok(input.messageBytes>0&&input.toolDefinitionBytes>0);
  assert.ok(!secrets.some(s=>JSON.stringify(input).includes(s)));
});
test('investigation then single choice keeps the full tool surface during long execution', async t => {
  let executions=0;
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',dependencySingle('已确认事件事务ID形成不可并发依赖','映射事件按顺序验证完成'))]},'tool_calls'),
    ...Array.from({length:12},(_,i)=>json({tool_calls:[call('exec_command',{},`work-${i}`)]},'tool_calls')),
    json({content:'已完成'})],{
    tools:[schema('read_file'),schema('task_tree_continue_single'),schema('exec_command'),schema('task_tree_plan_execute')],toolHandler:async name=>{if(name==='read_file')return {ok:true,content:'已确认事务依赖'};assert.equal(name,'exec_command');executions++;return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests[0].tool_choice,'auto');
  assert.equal(state.requests[1].tool_choice,'auto');
  assert.equal(state.requests[2].tool_choice,'auto');
  assert.ok(state.requests[2].tools.some(t=>t.function.name==='exec_command'));
  assert.equal(executions,12,'reassessment cannot replay work');
  assert.ok(state.notifications.some(n=>n.method==='execution/strategy'&&n.params.mode==='single'&&/映射/.test(n.params.message)));
});
test('ordinary writes remain executable at every scheduling boundary without replay or corrective rounds', async t => {
  const executed=[];
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',dependencySingle('现有事务迁移必须顺序消费实际事件ID','依赖链迁移验证通过'))]},'tool_calls'),
    ...Array.from({length:12},(_,i)=>json({tool_calls:[call('write',{value:i},`w-${i}`)]},'tool_calls')),
    json({tool_calls:[call('write',{value:'resumed'},'resumed')]},'tool_calls'),json({content:'完成'})],{
    tools:[schema('read_file'),schema('task_tree_continue_single'),schema('write'),schema('task_tree_plan_execute')],toolHandler:async(name,args)=>{if(name==='read_file')return {ok:true,content:'已确认事务依赖'};executed.push(args.value);return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(executed,[...Array.from({length:12},(_,i)=>i),'resumed']);
  assert.equal(state.requests[2].tool_choice,'auto');
  assert.equal(state.requests[14].tool_choice,'auto');
});
test('manual stop at reassessment remains a real cancellation, never a hidden automatic retry', async t => {
  const controller=new AbortController();let executed=0;
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',dependencySingle('既有事务ID构成单一事件链','依赖链回放完成'))]},'tool_calls'),...Array.from({length:12},()=>json({tool_calls:[call('read')]},'tool_calls')),
    ()=>{controller.abort();throw Object.assign(new Error('aborted'),{name:'AbortError'});}],{
    signal:controller.signal,tools:[schema('read_file'),schema('task_tree_continue_single'),schema('read'),schema('task_tree_split_work')],toolHandler:async name=>{if(name==='read_file')return {ok:true,content:'已确认事务依赖'};executed++;return {ok:true};}
  });
  assert.equal(state.result.status,'stopped');
  assert.equal(state.requests.length,15);assert.equal(executed,12);
});
test('implementation tools remain available before and after an optional checkpoint without replay',async t=>{
  let writes=0;
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',tinySingle('只改一处小标签','标签和相关测试完成'))]},'tool_calls'),
    json({tool_calls:[call('write')]},'tool_calls'),json({content:'已交付'})],{
    tools:[schema('read_file'),schema('task_tree_continue_single'),schema('write'),schema('task_tree_plan_execute')],toolHandler:async name=>{if(name==='read_file')return {ok:true,content:'已有标签事实'};writes++;return {ok:true};}
  });
  assert.equal(state.result.status,'completed');assert.equal(writes,1);assert.equal(state.requests.length,4);
  assert.equal(state.requests[0].tool_choice,'auto');assert.ok(state.requests[0].tools.some(t=>t.function.name==='write'));
  assert.equal(state.requests[1].tool_choice,'auto');assert.ok(state.requests[1].tools.some(t=>t.function.name==='write'));
  assert.equal(state.requests[2].tool_choice,'auto');assert.ok(state.requests[2].tools.some(t=>t.function.name==='write'));
  assert.ok(state.requests[0].messages.some(m=>/业务工具始终可用/.test(m.content||'')));
});
test('runtime investigation tools and host single choice work without caller-supplied routing schemas',async t=>{
  const executed=[];
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'business-input.md'},'runtime-investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',tinySingle('只改已有标签','标签验证通过'))]},'tool_calls'),
    json({tool_calls:[call('write_file',{path:'label.txt'})]},'tool_calls'),json({content:'已修改并验证'})],{
    tools:[schema('task_tree_plan_execute')],
    runtime:{tools:[schema('read_file'),schema('write_file')],call:async name=>{executed.push(name);return {ok:true,content:'一个既有标签'};}}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(executed,['read_file','write_file']);
  assert.ok(state.requests[0].tools.some(tool=>tool.function.name==='read_file'));
  assert.ok(state.requests[0].tools.some(tool=>tool.function.name==='write_file'));
  assert.equal(state.requests[1].tool_choice,'auto');
  assert.ok(state.notifications.some(item=>item.method==='execution/strategy'&&item.params.mode==='single'));
  assert.ok(state.requests.every(r=>r.tools.some(tool=>tool.function.name==='write_file')));
});

test('delivery guard rejects an empty repair while execution remains available',async t=>{
  const executed=[];
  const state=await run(t,[
    json({tool_calls:[call('task_tree_inspect_first',{reason:'需核对验收文件',nextCheckpoint:'读取实际脚本'})]},'tool_calls'),
    json({content:'只有调查工具，无法修复；本轮零修改'}),
    json({tool_calls:[call('read_file',{path:'script.js'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',tinySingle('一个已定位的常量错误','常量修复验证'))]},'tool_calls'),
    json({tool_calls:[call('exec_command',{command:'fix fixture'})]},'tool_calls'),json({content:'实际修复完成'})],{
    completionGuard:async()=>executed.includes('exec_command')?null:{status:'missing',signature:'missing-fix',message:'常量尚未实际修复'},
    allowAnswerOnly:false,tools:[schema('task_tree_plan_execute')],
    runtime:{tools:[schema('read_file'),schema('exec_command')],call:async name=>{executed.push(name);return {ok:true,content:'实际常量错误'};}}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(executed,['read_file','exec_command']);
  assert.equal(state.requests.length,6);
  assert.ok(state.requests[2].tools.some(t=>t.function.name==='read_file'));
  assert.ok(state.notifications.some(n=>n.method==='execution/continuing'&&n.params.reason==='delivery'));
});

test('an ignored delivery guard with a real producer waits visibly without paid polling and remains cancellable',async t=>{
  const controller=new AbortController();let waiting=false;
  const state=await run(t,[json({content:'工具被阻断，零修改'}),json({content:'仍然零修改'})],{
    signal:controller.signal,allowAnswerOnly:false,tools:[schema('read_file'),schema('task_tree_plan_execute')],toolHandler:async()=>assert.fail(),
    deliveryProgressSources:()=>[{kind:'child',id:'real-producer'}],
    completionGuard:async()=>({status:'missing',signature:'unmodified',message:'没有目标产物'}),
    onNotification:n=>{if(n.method==='execution/delivery'&&n.params.status==='waiting'){waiting=true;controller.abort();}}
  });
  assert.equal(state.result.status,'stopped');assert.equal(state.result.error,undefined);assert.equal(waiting,true);
  assert.equal(state.requests.length,2);assert.equal(state.requests[1].tool_choice,'required');
  assert.equal(state.hooks.filter(h=>h.event==='Stop').length,0,'missing delivery never reaches successful postflight');
});

test('a ready host-supplied plan can delegate without requiring irrelevant investigation tools',async t=>{
  let delegated=0;
  const state=await run(t,[json({tool_calls:[call('task_tree_plan_execute',{jobs:[{taskId:'a'},{taskId:'b'}]})]},'tool_calls')],{
    allowAnswerOnly:false,tools:[schema('task_tree_plan_execute')],toolHandler:async()=>{delegated++;return {hostCompletion:{status:'completed',output:'现有输入足够，直接分工完成'}};}});
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,1);assert.equal(delegated,1);
  assert.equal(state.requests[0].tool_choice,'auto');
});

test('execution tools work from the first request without a routing permission handshake',async t=>{
  const executed=[];
  const state=await run(t,[json({tool_calls:[call('exec_command',{command:'not yet'},'early-write')]},'tool_calls'),
    json({tool_calls:[call('read_file',{path:'input.js'})]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',tinySingle('一处常量','常量验证'))]},'tool_calls'),
    json({tool_calls:[call('exec_command',{command:'fix fixture'},'real-write')]},'tool_calls'),json({content:'实际修复'})],{
    allowAnswerOnly:false,tools:[schema('task_tree_plan_execute')],
    runtime:{tools:[schema('read_file'),schema('exec_command')],call:async name=>{executed.push(name);return {ok:true,content:'常量错误'};}}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(executed,['exec_command','read_file','exec_command']);
  const denied=state.notifications.find(n=>n.method==='tool/completed'&&n.params.toolCallId==='early-write')?.params.result;
  assert.equal(denied?.ok,true);
  assert.ok(state.requests.every(r=>r.tools.some(tool=>tool.function.name==='exec_command')));
});

test('execution choice retains the actual investigation receipts with their matching calls',async t=>{
  const fact='OBSERVED_BUSINESS_FACT:两个目录各有独立消费者';
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'business-input.md'},'decision-evidence')]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute',{jobs:[{taskId:'a'},{taskId:'b'}]})]},'tool_calls')],{
    tools:[schema('read_file'),schema('task_tree_plan_execute')],
    toolHandler:async name=>name==='read_file'?{ok:true,content:fact}:{ok:true,hostCompletion:{status:'completed',output:'两个成果已验收'}}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const decision=state.requests[1];
  assert.equal(decision.tool_choice,'auto');
  assert.ok(decision.messages.some(message=>message.role==='tool'&&message.tool_call_id==='decision-evidence'&&message.content.includes(fact)));
  assert.ok(decision.messages.some(message=>message.role==='assistant'&&message.tool_calls?.some(call=>call.id==='decision-evidence')));
});

test('authorized verification cannot bypass its evidence guard with prose or a disabled answer-only exit',async t=>{
  let inspected=false;
  const state=await run(t,[json({content:'全部完成，无需调查'}),
    json({tool_calls:[call('task_tree_answer_only_submit',{reason:'跳过调查',answer:'过早结束'})]},'tool_calls'),
    json({tool_calls:[call('read_file',{path:'business-input.md'},'required-evidence')]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',tinySingle('已有标签的核对','核对完成'))]},'tool_calls'),
    json({content:'调查后已核对'})],{
    allowAnswerOnly:false,completionGuard:async()=>inspected?null:{status:'missing',signature:'unverified',message:'实际输入尚未核对'},
    tools:[schema('read_file'),schema('task_tree_plan_execute')],toolHandler:async()=>{inspected=true;return {ok:true,content:'已有标签'};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,5);
  assert.equal(state.result.output,'调查后已核对');
  assert.equal(state.result.executionMode,undefined);
});

test('single stages can be renewed after progress and later delegate without replay or forced routing rounds',async t=>{
  const executed=[];
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'business-input.md'},'initial-investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',tinySingle('先修复已有标签','标签验证完成后检查剩余工作'))]},'tool_calls'),
    json({tool_calls:[call('write_file',{path:'label.txt'},'stage-one')]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',tinySingle('新事实显示需要先核对公共约定','约定确认后检查剩余工作'))]},'tool_calls'),
    json({tool_calls:[call('read_file',{path:'remaining-work.md'},'next-stage')]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute',{jobs:[{taskId:'a'},{taskId:'b'}]})]},'tool_calls')],{
    tools:[schema('read_file'),schema('write_file'),schema('task_tree_plan_execute')],
    toolHandler:async name=>{executed.push(name);return name==='task_tree_plan_execute'
      ?{ok:true,hostCompletion:{status:'completed',output:'保留第一阶段成果，剩余两项已分工完成'}}
      :{ok:true,content:'实际阶段回执'};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,6);
  assert.deepEqual(executed,['read_file','write_file','read_file','task_tree_plan_execute']);
  assert.equal(state.notifications.filter(item=>item.method==='execution/strategy'&&item.params.mode==='single').length,2);
  assert.ok(state.requests.slice(2).every(request=>request.tool_choice==='auto'));
  assert.ok(state.requests.slice(2).every(request=>request.tools.some(tool=>tool.function.name==='task_tree_plan_execute')));
  const checkpoint=state.requests[3].messages.findLast(message=>message.role==='tool'&&message.name==='task_tree_continue_single');
  assert.equal(JSON.parse(checkpoint.content).mode,'single');
  assert.equal(JSON.parse(checkpoint.content).nextCheckpoint,'标签验证完成后检查剩余工作');
  assert.ok(!state.requests[2].messages.some(message=>message.role==='system'&&String(message.content||'').startsWith('【调查完成后的执行方式选择】')));
});

test('ignored or malformed initial choices continue in session and cannot falsely complete',async t=>{
  let writes=0;
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({content:'全部已完成'}),json({tool_calls:[call('write')]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',{})]},'tool_calls'),
    json({tool_calls:[call('task_tree_continue_single',tinySingle('一个标签','用例通过'))]},'tool_calls'),
    json({tool_calls:[call('write')]},'tool_calls'),json({content:'真实交付'})],{
    allowAnswerOnly:false,completionGuard:async()=>writes===2?null:{status:'missing',signature:'missing-write',message:'两个目标写入尚未完成'},
    tools:[schema('read_file'),schema('task_tree_continue_single'),schema('write'),schema('task_tree_plan_execute')],toolHandler:async name=>{if(name==='read_file')return {ok:true,content:'已确认业务输入'};writes++;return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(writes,2);
  assert.equal(state.requests[2].tool_choice,'required','a real missing artifact requires action, not a routing decision');
  assert.ok(state.notifications.some(n=>n.method==='tool/completed'&&n.params.toolName==='task_tree_continue_single'&&n.params.result.ok===false));
  assert.equal(state.requests[5].tool_choice,'auto');
  assert.equal(state.result.messages.at(-1).content,'真实交付');
  assert.equal(state.hooks.filter(h=>h.event==='Stop').length,1);
});
test('tool narration is presentation-only process, final answer stays distinct through persistence',async t=>{
  const saves=[],history=[{role:'user',content:'完成任务'}];
  const state=await run(t,[json({content:'先读取文件。',tool_calls:[call('read')]},'tool_calls'),json({content:'再进行修改。',tool_calls:[call('write')]},'tool_calls'),json({content:'修改完成，测试通过。'})],{
    dialogueContext:history,tools:[schema('read'),schema('write')],toolHandler:async()=>({ok:true}),
    runtime:{saveDialogue:async(_id,messages)=>saves.push(structuredClone(messages))}
  });
  assert.equal(state.result.status,'completed');
  assert.equal(state.result.messages.at(-1).content,'修改完成，测试通过。');
  assert.deepEqual(state.result.messages.at(-1).presentation,{process:'先读取文件。再进行修改。',answer:'修改完成，测试通过。'});
  assert.deepEqual(saves.at(-1).at(-1).presentation,state.result.messages.at(-1).presentation);
  assert.ok(state.notifications.some(n=>n.method==='assistant/presentation'&&n.params.presentation.answer==='修改完成，测试通过。'));
  assert.equal(state.result.output,'先读取文件。再进行修改。修改完成，测试通过。','consumer output remains complete');
});
test('presentation survives resumed archive but is never sent as extra model context',async t=>{
  const messages=[{role:'user',content:'之前要求'},{role:'assistant',content:'之前回答',presentation:{process:'DISPLAY_ONLY_SENTINEL',answer:'之前回答'}},{role:'user',content:'继续'}];
  const state=await run(t,[json({content:'继续完成。'})],{messages,historyPolicy:'full'});
  assert.equal(state.result.status,'completed');assert.equal(state.requests.length,1);
  assert.ok(!JSON.stringify(state.requests[0].messages).includes('DISPLAY_ONLY_SENTINEL'));
  assert.deepEqual(state.result.messages[1],messages[1]);
});
test('live user guidance reaches the next request and durable session history without mutating shared caller history',async t=>{
  const history=[{role:'user',content:'完成原始任务'}],saves=[];
  let polls=0;
  const state=await run(t,[json({content:'已完成原始任务'}),json({content:'已根据用户指导补齐验收说明'})],{
    dialogueContext:history,
    beforeModelRequest:async()=>++polls===2?[{role:'user',content:'用户实时指导：补上验收说明'}]:[],
    runtime:{saveDialogue:async(_id,messages)=>saves.push(structuredClone(messages))}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,2,'only actual late guidance continues the session');
  assert.ok(state.requests[1].messages.some(m=>m.role==='user'&&m.content==='用户实时指导：补上验收说明'));
  assert.ok(saves.at(-1).some(m=>m.role==='user'&&m.content==='用户实时指导：补上验收说明'));
  assert.ok(state.result.messages.some(m=>m.content==='用户实时指导：补上验收说明'));
  assert.deepEqual(history,[{role:'user',content:'完成原始任务'}]);
});
test('unsolicited compaction narrative is not task completion and never becomes the final dialogue',async t=>{
  const handoff='<analysis>现在的这个压缩请求需要记录技术细节。</analysis>\n<summary>1. 当前工作：已经定位。\n9. 可选下一步：修改文件，继续完成原始任务。</summary>';
  let writes=0;
  const state=await run(t,[json({content:handoff}),json({tool_calls:[call('write_result')]},'tool_calls'),json({content:'已修改 result.txt 并验证。'})],{
    dialogueContext:[{role:'user',content:'请实际修改 result.txt'}],tools:[schema('write_result')],toolHandler:async()=>{writes++;return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(writes,1);
  assert.equal(state.requests.length,3);
  assert.equal(state.hooks.filter(h=>h.event==='Stop').length,1);
  assert.equal(state.result.messages.at(-1).content,'已修改 result.txt 并验证。');
  assert.ok(!state.result.output.includes('<summary>'));
  assert.ok(state.notifications.some(n=>n.method==='model/continuing'&&/交接摘要/.test(n.params.message)));
});
test('ordinary requested summaries and literal XML documentation are not mistaken for compaction',async t=>{
  for(const content of ['<summary>项目摘要：实现已经交付。</summary>',
    '示例代码：```xml\n<analysis>分析压缩请求</analysis><summary>当前工作，可选下一步</summary>\n```']){
    const state=await run(t,[json({content})]);
    assert.equal(state.requests.length,1);
    assert.equal(state.result.status,'completed');
    assert.equal(state.result.output,content);
  }
});
test('hook timing retains per-source measurements without copying hook context or stderr', async t => {
  const report={event:'UserPromptSubmit',source:'/fixture/global/hooks.json',ok:true,startedAt:'2026-10-13T00:00:00Z',endedAt:'2026-10-13T00:00:02Z',durationMs:2000,contextSha256:'fingerprint',stderr:'private diagnostic',additionalContext:'private context'};
  const state=await run(t,[json({content:'完成'})],{runtime:{hooks:async event=>({blocked:false,context:'',reports:event==='UserPromptSubmit'?[report]:[]})}});
  const recorded=state.result.timing.hooks.find(h=>h.event==='UserPromptSubmit').reports;
  assert.equal(recorded?.[0]?.source,report.source);
  assert.equal(recorded[0].durationMs,2000);
  assert.equal(recorded[0].startedAt,report.startedAt);
  assert.equal(recorded[0].stderr,undefined);
  assert.equal(recorded[0].additionalContext,undefined);
});
test('review submits a terminal verdict with narration, without a formatting or acknowledgement round', async t => {
  const state = await run(t, [json({content:'已实际核对通过。',tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'测试通过',evidence:['真实断言通过']})]},'tool_calls')], {completionReview:true});
  assert.equal(state.result.status,'completed');
  assert.equal(JSON.parse(state.result.messages.at(-1).content).verdict,'pass');
  assert.ok(state.requests[0].tools.some(t=>t.function.name==='completion_review_submit'));
  assert.equal(state.requests.length,1);
  assert.ok(state.hooks.some(h=>h.event==='Stop'));
});
test('terminal review cannot bypass unfinished tools and can resubmit after their receipts', async t => {
  let executions=0;
  const verdict={verdict:'pass',goalSatisfied:true,reason:'通过',evidence:['断言']};
  const state = await run(t, [json({tool_calls:[call('completion_review_submit',verdict),call('read_file')]},'tool_calls'),json({tool_calls:[call('completion_review_submit',verdict)]},'tool_calls')], {completionReview:true,tools:[schema('read_file')],toolHandler:async()=>{executions++;return {ok:true};}});
  assert.equal(state.result.status,'completed');
  assert.equal(executions,1);
  assert.equal(state.requests.length,2);
  assert.match(state.requests[1].messages.find(m=>m.role==='tool'&&m.name==='completion_review_submit').content,/单独/);
});
test('invalid review prose and tool arguments recover without replaying successful tools',async t=>{
  let executions=0;
  const state=await run(t,[json({tool_calls:[call('read_file')]},'tool_calls'),json({content:'全部测试通过。\n{"verdict":"pass","reason":"通过","evidence":["测试"]}'}),json({tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'通过',evidence:'wrong type'})]},'tool_calls'),json({tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'通过',evidence:['已执行verify']})]},'tool_calls')],{completionReview:true,tools:[schema('read_file')],toolHandler:async()=>{executions++;return {ok:true};}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(executions,1);
  assert.equal(state.requests.length,4);
  assert.ok(state.requests[2].tools.some(t=>t.function.name==='completion_review_submit'));
  assert.ok(state.requests[2].tools.some(t=>t.function.name==='read_file'),'no substantive verdict exists; evidence tools remain available');
});
test('planner malformed final output is corrected by the same model',async t=>{
  const outputSchema={type:'object',required:['jobs'],properties:{jobs:{type:'array',minItems:1,items:{type:'string'}}},additionalProperties:false};
  const state=await run(t,[json({content:'计划：先做A。'}),json({tool_calls:[call('structured_result_submit',{jobs:['A']})]},'tool_calls')],{outputSchema});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,2);
  assert.deepEqual(state.requests[1].tool_choice,{type:'function',function:{name:'structured_result_submit'}});
});

test('repeated format-only repairs replace rejected attempts, preserving real task receipts',async t=>{
  const bad='INVALID_FINAL_SENTINEL_';
  const state=await run(t,[json({tool_calls:[call('read_file')]},'tool_calls'),
    json({content:bad+'ONE'}),json({content:bad+'TWO'}),json({content:bad+'THREE'}),
    json({tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'已核对',evidence:['ACTUAL_EVIDENCE']})]},'tool_calls')],{
    completionReview:true,tools:[schema('read_file')],toolHandler:async()=>({ok:true,evidence:'ACTUAL_EVIDENCE'})});
  assert.equal(state.result.status,'completed');
  const final=JSON.stringify(state.requests.at(-1).messages);
  assert.match(final,/ACTUAL_EVIDENCE/);
  assert.match(final,/INVALID_FINAL_SENTINEL_THREE/);
  assert.match(final,/INVALID_FINAL_SENTINEL_ONE/,'original conclusion remains available');
  assert.doesNotMatch(final,/INVALID_FINAL_SENTINEL_TWO/);
});
test('unrelated checker text is not a verdict: verification tools remain available before any conclusion',async t=>{
  let calls=0;
  const state=await run(t,[json({content:'Make today count.'}),init=>{
    const request=JSON.parse(init.body);
    assert.ok(request.tools.some(tool=>tool.function.name==='read_file'),'missing evidence cannot be fixed by forcing a verdict');
    assert.equal(request.tool_choice,'auto');
    assert.doesNotMatch(JSON.stringify(request.messages),/请保持原结论和证据|不再执行任务工具/);
    return json({tool_calls:[call('read_file')]},'tool_calls');
  },json({tool_calls:[call('completion_review_submit',{verdict:'failed',goalSatisfied:false,issues:[{id:'R1',problem:'七个要求的模块未实现'}],reason:'七个要求的模块尚未实现',evidence:['实际文件清单只有 lib/part0.mjs']})]},'tool_calls')],{completionReview:true,tools:[schema('read_file')],toolHandler:async()=>{calls++;return {ok:true,content:'只有 lib/part0.mjs，其余七个不存在'};}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(calls,1);
  assert.equal(state.requests.length,3);
  assert.equal(JSON.parse(state.result.messages.at(-1).content).verdict,'failed');
});
test('host delegation result ends the parent with no acknowledgement or parent Stop loop',async t=>{
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({content:'将拆为独立任务。',tool_calls:[call('task_tree_plan_execute',{})]},'tool_calls')],{
    dialogueContext:[{role:'user',content:'完成六份成果'}],
    tools:[schema('read_file'),schema('task_tree_plan_execute')],toolHandler:async name=>name==='read_file'?{ok:true,content:'已确认六份独立成果'}:{ok:true,hostCompletion:{status:'completed',output:'六份成果已统一验收'}},
    runtime:{hooks:async event=>({blocked:event==='Stop',context:'不应重复父检查',reports:[]})}
  });
  assert.equal(state.result.status,'completed');assert.equal(state.requests.length,2);
  assert.equal(state.result.output,'六份成果已统一验收');
  assert.deepEqual(state.result.messages.at(-1).presentation,{process:'将拆为独立任务。',answer:'六份成果已统一验收'});
  assert.ok(!state.hooks.some(h=>h.event==='Stop'));
});
test('worker subdivision ends only this branch without another model request or Stop loop',async t=>{
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_split_work')]},'tool_calls')],{
    tools:[schema('read_file'),schema('task_tree_split_work')],toolHandler:async name=>name==='read_file'?{ok:true,content:'已确认剩余工作可拆分'}:{ok:true,taskIds:['A.one','A.two'],hostCompletion:{status:'completed',output:'剩余工作已交给同轮子分支'}},
    runtime:{hooks:async event=>({blocked:event==='Stop',context:'分支已交接，不应重复执行',reports:[]})}
  });
  assert.equal(state.result.status,'completed');assert.equal(state.requests.length,2);
  assert.equal(state.result.output,'剩余工作已交给同轮子分支');assert.ok(!state.hooks.some(h=>h.event==='Stop'));
});
test('tools following final delegation in the same batch cannot mutate accepted output',async t=>{
  const executed=[];
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute'),call('mutate_after_review')]},'tool_calls')],{
    tools:[schema('read_file'),schema('task_tree_plan_execute'),schema('mutate_after_review')],
    toolHandler:async name=>{executed.push(name);if(name==='read_file')return {ok:true,content:'已确认可分工'};return {ok:true,hostCompletion:{status:'completed',output:'整体已验收'}};}
  });
  assert.equal(state.result.status,'completed');
  assert.deepEqual(executed,['read_file','task_tree_plan_execute']);
  assert.equal(state.requests.length,2);
});
test('whole fenced review JSON is normalized locally in one request',async t=>{
  const state=await run(t,[json({content:'```json\n{"verdict":"pass","goalSatisfied":true,"reason":"通过","evidence":["真实验证"]}\n```'})],{completionReview:true});
  assert.equal(state.result.status,'completed');assert.equal(state.requests.length,1);
});

test('unfinalized checker handoff continues the same review with tools until an actual verdict',async t=>{
  const narrative='##### 仍未解决\n\n1. 尚未完成真实验证。\n\n执行者工作已结束，结果待宿主整合验收。';
  const state=await run(t,[json({content:narrative}),json({tool_calls:[call('read_file',{path:'api.js'})]},'tool_calls'),json({tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'原入口已核实',evidence:['读取实际实现与有效测试回执']})]},'tool_calls')],{completionReview:true,tools:[schema('read_file')],toolHandler:async()=>({ok:true,content:'真实实现及已验证证据'})});
  assert.equal(state.result.status,'completed');
  assert.equal(state.requests.length,3);
  const review=JSON.parse(state.result.structuredOutput);
  assert.equal(review.verdict,'pass');
  assert.ok(state.requests[1].tools.some(t=>t.function.name==='read_file'));
});
const isSummary = body => /只生成中文(?:工具批次)?交接摘要|只语义精炼已有中文交接摘要|只整理一个独立历史片段的中文交接摘要|只按原始时间顺序合并编号历史片段的中文交接摘要/.test(body.messages[0]?.content||'');

test('final Stop receives the actual verdict and host node without another model round',async t=>{
  const verdict={verdict:'pass',goalSatisfied:true,reason:'修复已验证',evidence:['实际测试通过']};
  const inputs=[];
  const state=await run(t,[json({tool_calls:[call('completion_review_submit',verdict)]},'tool_calls')],{
    completionReview:true,stopHookPolicy:'fail',
    environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',TASK_TREE_CONTEXT_NODE_ID:'N9',TASK_TREE_CONTEXT_TREE_FILE:'trees/work.md'},
    runtime:{hooks:async(event,input)=>{inputs.push({event,input});return {blocked:false,context:'',reports:[]};}}
  });
  assert.equal(state.result.status,'completed');
  assert.equal(state.requests.length,1);
  assert.equal(inputs.find(i=>i.event==='UserPromptSubmit').input.execution_node_id,'N9');
  assert.equal(inputs.find(i=>i.event==='Stop').input.execution_tree_file,'trees/work.md');
  assert.deepEqual(inputs.find(i=>i.event==='Stop').input.completion_review,verdict);
});

test('final reviewer retains Stop Hook but does not start a hook-driven repair loop', async t => {
  const state = await run(t, [json({ content: '{"verdict":"failed","reason":"修复失败"}' })], {
    stopHookPolicy: 'fail', runtime: { hooks: async event => ({ blocked: event === 'Stop', context: '验收仍失败', reports: [] }) }
  });
  assert.equal(state.result.status, 'failed');
  assert.match(state.result.error.message, /Stop Hook/);
  assert.equal(state.requests.length, 1);
});

test('reviewer returns structured maintenance to execution and never reopens write tools',async t=>{
  let stops=0,patches=0,prompts=0;
  const review={verdict:'pass',goalSatisfied:true,reason:'产物已通过',evidence:['实际断言']};
  const state=await run(t,[json({content:'判定通过'}),json({tool_calls:[call('completion_review_submit',review)]},'tool_calls'),
    json({tool_calls:[call('maintain_tree')]},'tool_calls'),json({tool_calls:[call('completion_review_submit',review)]},'tool_calls')],{
    completionReview:true,stopHookPolicy:'fail',tools:[schema('maintain_tree')],toolHandler:async()=>{patches++;return {ok:true};},
    runtime:{hooks:async event=>{if(event==='UserPromptSubmit')prompts++;return event==='Stop'&&++stops===1?{blocked:true,maintenanceOnly:true,context:'TREE_NOT_UPDATED',reports:[]}:{blocked:false,context:'',reports:[]};}}
  });
  assert.equal(state.result.status,'failed');
  assert.equal(patches,0);assert.equal(stops,1);
  assert.equal(state.requests.length,2);
  assert.equal(state.result.error.code,'STOP_HOOK_BLOCKED');
  assert.equal(state.result.error.failureCategory,'task-tree-maintenance');
  assert.ok(!state.requests[0].tools.some(t=>t.function.name==='maintain_tree'));
  assert.equal(prompts,1);
});

test('legacy maintenance Hook context is classified separately and returns to execution',async t=>{
  let stops=0;
  const review={verdict:'pass',goalSatisfied:true,reason:'产物已通过',evidence:['实际断言']};
  const state=await run(t,[json({tool_calls:[call('completion_review_submit',review)]},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',review)]},'tool_calls')],{
    completionReview:true,stopHookPolicy:'fail',
    runtime:{hooks:async event=>event==='Stop'&&++stops===1
      ?{blocked:true,maintenanceOnly:false,context:'任务维护未闭环：TREE_NOT_UPDATED',reports:[]}
      :{blocked:false,context:'',reports:[]}}
  });
  assert.equal(state.result.status,'failed');
  assert.equal(state.result.error.failureCategory,'task-tree-maintenance');
  assert.equal(stops,1);assert.equal(state.requests.length,1);
});

test('mixed maintenance and unrelated Hook blocks remain a real Hook failure',async t=>{
  const review={verdict:'pass',goalSatisfied:true,reason:'产物已通过',evidence:['实际断言']};
  const state=await run(t,[json({tool_calls:[call('completion_review_submit',review)]},'tool_calls')],{
    completionReview:true,stopHookPolicy:'fail',
    runtime:{hooks:async event=>event==='Stop'
      ?{blocked:true,maintenanceOnly:false,context:'TREE_NOT_UPDATED；权限策略阻止',nonMaintenanceBlockers:['global-hook'],reports:[]}
      :{blocked:false,context:'',reports:[]}}
  });
  assert.equal(state.result.status,'failed');
  assert.match(state.result.error.message,/Stop Hook/);
  assert.equal(state.requests.length,1);
});

test('Hook failure details survive the model turn result boundary',async t=>{
  const review={verdict:'pass',goalSatisfied:true,reason:'产物通过',evidence:['断言']};
  const reports=[{event:'Stop',source:'policy-hook',blocked:true,maintenanceOnly:false}];
  const state=await run(t,[json({tool_calls:[call('completion_review_submit',review)]},'tool_calls')],{
    completionReview:true,stopHookPolicy:'fail',runtime:{hooks:async event=>event==='Stop'
      ?{blocked:true,maintenanceOnly:false,maintenanceIssues:['TREE_NOT_UPDATED'],nonMaintenanceBlockers:['policy-hook'],context:'TREE_NOT_UPDATED；权限拒绝',reports}
      :{blocked:false,context:'',reports:[]}}
  });
  assert.equal(state.result.status,'failed');
  assert.equal(state.result.error.failureCategory,'hook-blocked');
  assert.deepEqual(state.result.error.maintenanceIssues,['TREE_NOT_UPDATED']);
  assert.deepEqual(state.result.error.nonMaintenanceBlockers,['policy-hook']);
  assert.deepEqual(state.result.error.hookReports,reports);
});

test('maintenance block cannot grant a failed reviewer another implementation or promotion round',async t=>{
  let stops=0;
  const failed={verdict:'failed',goalSatisfied:false,reason:'真实断言失败',evidence:['实际失败'],rootCause:'接口错误',issues:[{id:'R1',problem:'真实接口断言失败',files:['api.js']}]};
  const state=await run(t,[json({tool_calls:[call('completion_review_submit',failed)]},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',{...failed,verdict:'pass',reason:'维护已补齐'})]},'tool_calls')],{
    completionReview:true,stopHookPolicy:'fail',runtime:{hooks:async event=>event==='Stop'&&++stops===1?{blocked:true,maintenanceOnly:true,context:'TREE_NOT_UPDATED',reports:[]}:{blocked:false,context:'',reports:[]}}
  });
  assert.equal(state.result.status,'failed');
  assert.equal(state.result.error.failureCategory,'task-tree-maintenance');
  assert.equal(state.requests.length,1);assert.equal(stops,1);
});

test('a delegated final-review failure preserves its candidate and returns to execution for recovery', async t => {
 const review={verdict:'failed',reason:'接口不匹配'};
 const state=await run(t,[json({tool_calls:[call('task_tree_plan_execute')]},'tool_calls'),
  json({tool_calls:[call('exec_command',{cmd:'inspect-original-owner-and-retained-candidate'})]},'tool_calls'),json({content:'保留原分支，核查实际修复路径'})],{
  tools:['task_tree_plan_execute','exec_command'].map(schema),toolHandler:async name=>{
   if(name==='exec_command')return {ok:true};
   throw Object.assign(new Error('最后检查修复失败：接口不匹配'),{code:'COMPLETION_REVIEW_FAILED',review,workspacePath:'/fixture/failed-candidate'});
  }});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,3);
 const receipt=JSON.parse(state.requests[1].messages.find(m=>m.role==='tool').content);
 assert.deepEqual(receipt.review,review);assert.equal(receipt.workspacePath,'/fixture/failed-candidate');assert.match(receipt.error,/接口不匹配/);
});
const call = (name, args = {}, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const json = (message, finish_reason = 'stop') => new Response(JSON.stringify({ choices: [{ message, finish_reason }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }), { headers: { 'content-type': 'application/json' } });
const sse = (events, trailingNewline = true) => {
  const bytes = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}`).join('\n\n') + (trailingNewline ? '\n\n' : ''));
  return new Response(new ReadableStream({ start(controller) {
    // Deliberately split every UTF-8 code point and every JSON/tool argument fragment.
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } });
};

async function run(t, responses, options = {}) {
  const requests = [], requestUrls=[], notifications = [], hooks = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requestUrls.push(url);
    requests.push(JSON.parse(init.body));
    assert.ok(responses.length, 'unexpected model round');
    const response = responses.shift();
    return typeof response === 'function' ? response(init) : response;
  });
  const runtime = {
    systemPrompt: 'GLOBAL_RULE', skillCount: 15656, hookSources: ['global'], tools: [],
    hooks: async (event, input) => { hooks.push({ event, input }); return { blocked: false, context: event === 'UserPromptSubmit' ? 'GLOBAL_HOOK' : '' }; },
    call: async () => { throw new Error('unexpected runtime tool'); },
    ...(options.runtime || {})
  };
  const { runtime: ignored, ...turnOptions } = options;
  const result = await startDeepSeekTurn({
    prompt: '真实执行', cwd: root, waitForCompletion: true,
    // These legacy tests exercise the full-history capacity fallback separately.
    historyPolicy: 'full',
    // Model calls are fixtures; never consume the user's live host Agent slots.
    agentCapacityOptions:{socketPath:path.join(root,'cap.sock')},
    providerCircuitOptions:{directory:path.join(root,`circuit-${requests.length}-${Math.random().toString(36).slice(2)}`),rateLimitWindowMs:1,rateLimitSpacingMs:1},
    environment: { MODEL_AGENT_MAIN_BASE_URL: 'https://isolated.invalid', MODEL_AGENT_MAIN_API_KEY: 'test-only', MODEL_AGENT_MAIN_MODEL: 'test-model' },
    runtimeFactory: async () => runtime,
    onNotification: message => notifications.push(message),
    ...turnOptions
  });
  return { result, requests, requestUrls, notifications, hooks };
}

test('host checkpoint delegation resumes before irrelevant history compaction',async t=>{
 let resumed=0;
 const messages=[{role:'user',content:'原任务'},
  ...Array.from({length:12},(_,i)=>({role:i%2?'assistant':'user',content:`历史${i}：`+'旧记录'.repeat(1400)})),
  {role:'user',content:'从原检查点继续，保留已经成功的分支'}];
 const state=await run(t,[],{messages,tools:[schema('task_tree_plan_execute')],
  resumeDelegationCall:call('task_tree_plan_execute',{reason:'恢复原检查点',jobs:[]},'resume-original'),
  environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'8192'},
  toolHandler:async(name)=>{assert.equal(name,'task_tree_plan_execute');resumed++;return {hostCompletion:{status:'completed',output:'原分支已验收交付'},runId:'original-run'};}
 });
 assert.equal(resumed,1,'the trusted host recovery must run without a summary-model dependency');
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,0,'a host-completed recovery does not need a model or history summary');
 assert.equal(state.notifications.filter(n=>n.method==='context/summary-started').length,0);
 assert.ok(state.hooks.some(h=>h.event==='PreToolUse'),'ordinary tool hooks remain active');
});

test('host checkpoint delegation without completion still asks the model with its actual receipt',async t=>{
 const state=await run(t,[init=>{
  const body=JSON.parse(init.body);
  const receipt=body.messages.find(m=>m.role==='tool'&&m.tool_call_id==='resume-pending');
  assert.ok(receipt?.content.includes('ORIGINAL_CHECKPOINT_NEEDS_GUIDANCE'));
  return json({content:'原检查点需要进一步核对'});
 }],{tools:[schema('task_tree_plan_execute')],
  resumeDelegationCall:call('task_tree_plan_execute',{},'resume-pending'),
  toolHandler:async()=>({ok:true,status:'pending',detail:'ORIGINAL_CHECKPOINT_NEEDS_GUIDANCE'})});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,1);
});

for(const [status,kind] of [[403,'quota'],[401,'authentication']])test(`${kind} failure retains the exact next request for explicit resume without repeating completed tools`,async t=>{
 let saved,reads=0;
 const threadId='deepseek-retained-provider-fixture',executionCheckpointKey=`provider/${kind}/1`;
 const runtime={loadContext:async()=>saved,saveDialogue:async(_id,_messages,context)=>{saved=structuredClone(context);}};
 const options={threadId,executionCheckpointKey,runtime,initialToolCalls:[call('read_file',{},'already-read')],
  tools:[schema('read_file')],toolHandler:async()=>{reads++;return {ok:true,content:'EXACT_SAVED_TOOL_RECEIPT'};}};
 const rejected=new Response(JSON.stringify({error:{code:kind==='quota'?'insufficient_user_quota':'invalid_api_key',message:kind}}),
  {status,headers:{'content-type':'application/json'}});
 const first=await run(t,[rejected],options);
 assert.equal(first.result.status,'failed');assert.equal(first.result.error.providerFailureKind,kind);
 assert.equal(first.requests.length,1,'account faults must not schedule automatic retries');
 assert.ok(saved?.pendingExecutionRequest,'keep the tool-bearing execution view, not only UI narration');
 assert.match(JSON.stringify(saved.pendingExecutionRequest.messages),/EXACT_SAVED_TOOL_RECEIPT/);
 t.mock.restoreAll();
 const resumed=await run(t,[init=>{assert.match(init.body,/EXACT_SAVED_TOOL_RECEIPT/);return json({content:'原成果继续完成'});}],
  {...options,resumeExecutionRequest:true});
 assert.equal(resumed.result.status,'completed',resumed.result.error?.message);
 assert.equal(reads,1,'explicit resume must not replay the successful initial read');
 assert.equal(resumed.requests.length,1);assert.ok(!saved?.pendingExecutionRequest,'consume the checkpoint after the response succeeds');
});
test('pending execution request rejects stale workspace generations and ordinary chat continuation',async t=>{
 const threadId='deepseek-checkpoint-fixture',generation='run/task/1';
 const pendingMessages=[{role:'system',content:'prior request'},{role:'user',content:'old assignment'},
  {role:'assistant',content:null,tool_calls:[call('read_file',{},'retained-read')]},
  {role:'tool',tool_call_id:'retained-read',name:'read_file',content:'UNIQUE_RETAINED_RECEIPT'}];
 const checkpoint={identity:JSON.stringify([threadId,path.resolve(root),generation]),inputPolicy:'full',messages:pendingMessages};
 for(const changed of [{executionCheckpointKey:'run/task/2'},{resumeExecutionRequest:false},{threadId:'deepseek-other'},
  {cwd:await mkdtemp(path.join(root,'checkpoint-other-'))}]){
  let saved,reads=0;
  const state=await run(t,[json({content:'fresh assignment complete'})],{threadId,executionCheckpointKey:generation,resumeExecutionRequest:true,
   initialToolCalls:[call('read_file',{},'fresh-read')],tools:[schema('read_file')],toolHandler:async()=>{reads++;return {ok:true};},
   runtime:{loadContext:async()=>({pendingExecutionRequest:checkpoint}),saveDialogue:async(_id,_messages,context)=>{saved=context;}},...changed});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(reads,1);assert.doesNotMatch(JSON.stringify(state.requests[0].messages),/UNIQUE_RETAINED_RECEIPT/);
  assert.ok(!saved?.pendingExecutionRequest);
  t.mock.restoreAll();
 }
});

test('completion checks release inference capacity and successful delivery does not requeue',async t=>{
 let observed;
 const state=await run(t,[json({content:'实际交付'})],{completionGuard:async()=>{observed=capacityBroker.stats().active;}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(observed,0);
 assert.equal(state.requests.length,1);
});

test('duplicate verification ids are corrected as terminal formatting without forced business edits',async t=>{
 const cwd=await mkdtemp(path.join(root,'verification-format-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
 const check={id:'same',command:'true',testWorkspace:false};const job={workerPath:cwd};
 const terminal=verificationCommands=>json({tool_calls:[call('structured_result_submit',{event:'completed',evidence:'实际验证',verificationCommands})]},'tool_calls');
 const state=await run(t,[terminal([check,check]),terminal([check])],{cwd,outputSchema:WORKER_RESULT_SCHEMA,completionGuard:createWorkerDeliveryGuard(job,{projectRoot:cwd})});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2);assert.equal(job.verificationReceipt[0].exitCode,0);
 assert.equal(state.notifications.filter(x=>x.method==='tool/started').length,0,'format repair does not manufacture a business action');
});

test('worker declared verification fails before Stop and fixes in the same real model loop',async t=>{
 const cwd=await mkdtemp(path.join(root,'early-public-verify-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
 await writeFile(path.join(cwd,'artifact.txt'),'bad');
 await writeFile(path.join(cwd,'verify.cjs'),`require('node:assert/strict').equal(require('node:fs').readFileSync('artifact.txt','utf8'),'good')`);
 const job={workerPath:cwd};
 const done=()=>json({tool_calls:[call('structured_result_submit',{event:'completed',evidence:'实际交付',verificationCommands:[{id:'public-verify',command:'node verify.cjs',testWorkspace:false}]})]},'tool_calls');
 const state=await run(t,[done(),json({tool_calls:[call('implement')]},'tool_calls'),done()],{
  cwd,outputSchema:WORKER_RESULT_SCHEMA,tools:[schema('implement')],toolHandler:async()=>{await writeFile(path.join(cwd,'artifact.txt'),'good');return {ok:true};},
  completionGuard:createWorkerDeliveryGuard(job,{projectRoot:cwd})
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,3);assert.equal(state.hooks.filter(h=>h.event==='Stop').length,1);
 assert.ok(state.requests[1].messages.some(m=>m.role==='system'&&m.content?.includes('public-verify')));
 assert.equal(job.verificationReceipt[0].exitCode,0);
 assert.equal(await readFile(path.join(cwd,'artifact.txt'),'utf8'),'good');
});

test('missing delivery continues in the same session before Stop without a retry-count limit',async t=>{
  let guards=0,executed=0;
  const partial=path.join(root,'delivery-progress.txt');
  const state=await run(t,[...Array.from({length:6},()=>[json({content:'过早完成'}),
    json({tool_calls:[call('write_test')]},'tool_calls')]).flat(),json({content:'测试和证据已完成'})],{
    tools:[schema('write_test')],toolHandler:async()=>{executed++;await writeFile(partial,String(executed));return {ok:true};},
    completionGuard:async()=>{guards++;return executed>=6?undefined:{status:'missing',signature:await readFile(partial,'utf8').catch(()=>''),
      message:'缺少 tests/module.test.js，请实际补齐并运行测试，不要重做已经完成的实现。'};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,13);
  assert.equal(executed,6);
  assert.equal(guards,7);
  assert.equal(state.hooks.filter(h=>h.event==='Stop').length,1,'missing delivery is not another Hook/checker round');
  assert.ok(state.requests[1].messages.some(m=>m.role==='system'&&/缺少 tests/.test(m.content||'')));
  assert.equal(state.result.messages.at(-1).content,'测试和证据已完成');
  assert.ok(!state.result.messages.some(m=>m.role==='user'&&/缺少 tests/.test(m.content||'')),'host feedback is not user dialogue');
  assert.equal(state.notifications.filter(n=>n.method==='execution/continuing'&&n.params.reason==='delivery').length,6);
});

test('ordinary completion in the real model loop adds no directory scan or model round',async t=>{
 const cwd=await mkdtemp(path.join(root,'directory-delivery-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
 const job={workerPath:cwd,deliverables:[{path:'lifelong_memory/',mode:'update'}]};
 const state=await run(t,[json({content:'工作完成'})],{cwd,completionGuard:createWorkerDeliveryGuard(job,{projectRoot:cwd})});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,1);assert.equal(job.deliveryReceipt,undefined);
});

test('delivery guard preserves an explicit inability and user cancellation without another repair loop',async t=>{
  const failure=await run(t,[json({content:'无法完成，已提供实际阻碍证据'})],{
    completionGuard:async()=>{throw Object.assign(new Error('缺少必须由用户提供的样本，无法执行真实测试'),{code:'DELIVERY_BLOCKED',stage:'delivery'});}
  });
  assert.equal(failure.result.status,'failed');
  assert.equal(failure.result.error.code,'DELIVERY_BLOCKED');
  assert.equal(failure.requests.length,1);
});

test('the first observed delivery gap requires actual action without an extra prose-only round',async t=>{
  let executed=0;
  const feedback={status:'missing',signature:'same-artifact-state',message:'缺少验证，请运行测试',issues:[{path:'tests/example.test.js',code:'DELIVERY_FILE_MISSING',reason:'文件不存在'}]};
  const state=await run(t,[json({content:'已完成'}),
    json({tool_calls:[call('write_test')]},'tool_calls'),json({content:'已实际补齐'})],{
    tools:[schema('write_test')],toolHandler:async()=>{executed++;return {ok:true};},
    completionGuard:async()=>executed?undefined:feedback
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests[1].tool_choice,'required');
  assert.equal(state.requests[2].tool_choice,'auto','after an actual tool action the model must be allowed to finish normally');
  assert.equal(state.requests[1].messages.filter(m=>m.role==='system'&&String(m.content).includes('缺少验证')).length,1);
  assert.equal(state.requests[1].messages.filter(m=>m.role==='assistant'&&m.content==='已完成').length,1,'retain the rejected draft as context exactly once');
  assert.equal(state.requests.length,3);
  assert.equal(state.result.output,'已实际补齐','rejected completion must not contaminate the accepted output');
  const rejected=state.result.messages.find(m=>m.role==='assistant'&&m.content==='已完成');
  assert.equal(rejected.presentation.answer,'');
  assert.ok(state.notifications.some(n=>n.method==='execution/delivery'&&n.params.status==='missing'&&n.params.issues[0].code==='DELIVERY_FILE_MISSING'));
  assert.ok(state.notifications.some(n=>n.method==='execution/delivery'&&n.params.status==='resolved'));
  assert.equal(state.hooks.filter(h=>h.event==='Stop').length,1);
});

test('a gateway ignoring required delivery actions waits visibly without more model calls and remains cancellable',async t=>{
  const controller=new AbortController();let waiting=false;
  const state=await run(t,[json({content:'已完成'}),json({content:'还是已完成'})],{
    signal:controller.signal,tools:[schema('write_test')],
    deliveryProgressSources:()=>[{kind:'peer-message',id:'pending-question'}],
    completionGuard:async()=>({status:'missing',signature:'same',message:'缺少测试',issues:[{path:'test.js',code:'DELIVERY_FILE_MISSING',reason:'文件不存在'}]}),
    onNotification:n=>{if(n.method==='execution/delivery'&&n.params.status==='waiting'){waiting=true;setTimeout(()=>controller.abort(),5);}}
  });
  assert.equal(waiting,true);assert.equal(state.requests.length,2);
  assert.equal(state.result.status,'stopped');
});

test('a local delivery gap returns to its executor instead of waiting for its own artifact',async t=>{
  const controller=new AbortController();let executed=false,waited=false;
  const watchdog=setTimeout(()=>controller.abort(),1500);t.after(()=>clearTimeout(watchdog));
  const state=await run(t,[json({content:'已完成'}),json({content:'还是完成'}),
    json({tool_calls:[call('write_test')]},'tool_calls'),json({content:'实际完成'})],{
    signal:controller.signal,tools:[schema('write_test')],toolHandler:async()=>{executed=true;return {ok:true};},
    completionGuard:async()=>executed?undefined:{status:'missing',signature:'local-gap',message:'请实际补齐测试'},
    onNotification:n=>{if(n.method==='execution/delivery'&&n.params.status==='waiting')waited=true;}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(waited,false,'a missing local artifact has no external producer to wake a passive wait');
  assert.equal(executed,true);assert.equal(state.requests.length,4);
  assert.equal(state.requests[2].tool_choice,'required');
});

test('delivery wait leaves when its real producer ends without changing the artifact',async t=>{
  const controller=new AbortController();let producerActive=true,executed=false;
  const watchdog=setTimeout(()=>controller.abort(),2500);t.after(()=>clearTimeout(watchdog));
  const state=await run(t,[json({content:'完成'}),json({content:'还是完成'}),
    json({tool_calls:[call('write_test')]},'tool_calls'),json({content:'实际完成'})],{
    signal:controller.signal,tools:[schema('write_test')],toolHandler:async()=>{executed=true;return {ok:true};},
    deliveryProgressSources:()=>producerActive?[{kind:'child',id:'actual-child'}]:[],
    completionGuard:async()=>executed?undefined:{status:'missing',signature:'same-gap',message:'交付尚缺测试'},
    onNotification:n=>{if(n.method==='execution/delivery'&&n.params.status==='waiting')producerActive=false;}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(executed,true);assert.equal(state.requests.length,4);
});

test('repeated identical tool evidence cannot reset an unchanged delivery indefinitely',async t=>{
  const controller=new AbortController();let waited=false,reads=0;
  const state=await run(t,[json({content:'完成'}),
    json({tool_calls:[call('read_file',{path:'README.md'})]},'tool_calls'),json({content:'还是完成'}),
    json({tool_calls:[call('read_file',{path:'README.md'})]},'tool_calls'),json({content:'仍然完成'})],{
    signal:controller.signal,tools:[schema('read_file')],toolHandler:async()=>{reads++;return {ok:true,content:'unchanged',elapsedMs:reads*100,hookContext:'dynamic hook '+reads};},
    deliveryProgressSources:()=>[{kind:'child',id:'active-producer'}],
    completionGuard:async()=>({status:'missing',signature:'unchanged-artifacts',message:'缺少交付',issues:[{path:'test.js',code:'DELIVERY_FILE_MISSING',reason:'不存在'}]}),
    onNotification:n=>{if(n.method==='execution/delivery'&&n.params.status==='waiting'){waited=true;controller.abort();}}
  });
  assert.equal(waited,true,'no artifact progress must wait without another paid request');
  assert.equal(reads,2);assert.equal(state.requests.length,5);
  assert.equal(state.result.status,'stopped');
});

test('guidance wakes a waiting delivery in the same session, then real tools can complete it',async t=>{
  const socketPath=path.join(root,'waiting-capacity','broker.sock');
  const broker=await serveAgentCapacity(socketPath,{limit:1,idleGraceMs:0});
  t.after(()=>broker.close());
  let waiting=false,mailSent=false,executed=0;
  let idleActive;
  const events=[];
  const feedback={status:'missing',signature:'unchanged',message:'缺少测试',issues:[{path:'test.js',code:'DELIVERY_FILE_MISSING',reason:'文件不存在'}]};
  const state=await run(t,[json({content:'已完成'}),json({content:'还是完成'}),
    json({tool_calls:[call('write_test')]},'tool_calls'),json({content:'已实际完成'})],{
    agentCapacityOptions:{socketPath},
    deliveryProgressSources:()=>[{kind:'child',id:'actual-child'}],
    tools:[schema('write_test')],toolHandler:async()=>{assert.equal(broker.stats().active,0,'repair tools leave inference capacity available');executed++;return {ok:true};},
    completionGuard:async()=>executed?undefined:feedback,
    beforeModelRequest:async()=>{if(waiting&&!mailSent){idleActive=broker.stats().active;mailSent=true;return [{role:'user',content:'请实际补齐测试'}];}return [];},
    onNotification:n=>{events.push(n);if(n.method==='execution/delivery'&&n.params.status==='waiting')waiting=true;}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(idleActive,0,'passive delivery wait must return its scarce agent slot');
  assert.equal(state.requests.length,4);assert.equal(executed,1);assert.equal(mailSent,true);
  assert.equal(state.requests[2].tool_choice,'required');assert.equal(state.requests[3].tool_choice,'auto');
  assert.ok(state.requests[2].messages.some(m=>m.role==='user'&&m.content==='请实际补齐测试'));
  const deliveryEvents=events.filter(n=>n.method==='execution/delivery');
  const waitIndex=deliveryEvents.findIndex(n=>n.params.status==='waiting');
  assert.equal(deliveryEvents[waitIndex+1].params.status,'action-required','resumption must clear the stale waiting label');
  assert.equal(deliveryEvents.at(-1).params.status,'resolved');
});

test('a real artifact change wakes waiting delivery without a model polling loop or accepting an unverified report',async t=>{
  const file=path.join(root,'wake-test.txt');let changed;
  const events=[];
  const state=await run(t,[json({content:'已完成'}),json({content:'还是完成'}),json({content:'现已验证文件存在'})],{
    tools:[schema('write_test')],
    deliveryProgressSources:()=>[{kind:'process',id:'actual-artifact-producer'}],
    completionGuard:async()=>{
      try{await readFile(file);return undefined;}catch(e){if(e.code!=='ENOENT')throw e;}
      return {status:'missing',signature:'file-absent',message:'缺少文件',issues:[{path:'wake-test.txt',code:'DELIVERY_FILE_MISSING',reason:'不存在'}]};
    },
    onNotification:n=>{events.push(n);if(n.method==='execution/delivery'&&n.params.status==='waiting')changed=writeFile(file,'真实产物');}
  });
  await changed;
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,3);assert.equal(state.requests[2].tool_choice,'auto');
  assert.equal(await readFile(file,'utf8'),'真实产物');
  assert.ok(events.some(n=>n.method==='execution/delivery'&&n.params.status==='resolved'));
  assert.equal(state.result.timing.functions.filter(sample=>sample.operation==='completionGuard').length,3,
    'passive polling must not append one timing/event record for each unchanged inspection');
  assert.equal(state.result.timing.deliveryWaits[0].checks,1);
  assert.equal(events.filter(n=>n.method==='execution/function-completed'&&n.params.operation==='completionGuard').length,3);
});

test('explicitly independent shell calls overlap while an ordinary command remains an ordering barrier',async t=>{
  let active=0,peak=0,completed=0;
  const order=[];
  const commandSchema={type:'function',function:{name:'exec_command',description:'shell',parameters:{type:'object',properties:{command:{type:'string'},parallel:{type:'boolean'}},required:['command'],additionalProperties:false}}};
  const state=await run(t,[json({tool_calls:[call('exec_command',{command:'a',parallel:true},'a'),
    call('exec_command',{command:'b',parallel:true},'b'),call('exec_command',{command:'barrier'},'barrier')]},'tool_calls'),json({content:'完成'})],{
    tools:[commandSchema],toolHandler:async(_name,args)=>{
      if(args.command==='barrier'){assert.equal(completed,2);assert.equal(active,0);order.push('barrier');return {ok:true};}
      active++;peak=Math.max(peak,active);order.push('start-'+args.command);
      await new Promise(resolve=>setTimeout(resolve,30));
      active--;completed++;order.push('end-'+args.command);return {ok:true};
    }
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(peak,2);
  assert.deepEqual(order.slice(0,2),['start-a','start-b']);
  const receipts=state.requests[1].messages.filter(m=>m.role==='tool');
  assert.deepEqual(receipts.map(m=>m.tool_call_id),['a','b','barrier']);
  assert.ok(state.result.timing.readWaves.some(w=>w.kind==='commands'&&w.width===2));
});

test('real shell processes overlap when explicitly independent, not just mock promises',async t=>{
  const {createAgentRuntime}=await import('./agent-runtime.js');
  const cwd=await mkdtemp(path.join(os.tmpdir(),'model-command-parallel-'));
  const runtime=await createAgentRuntime({cwd,homeDir:cwd,codexHome:path.join(cwd,'home'),
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(async()=>{await runtime.close();await rm(cwd,{recursive:true,force:true});});
  const code='const start=Date.now();setTimeout(()=>console.log(JSON.stringify({start,end:Date.now()})),300)';
  const command=`"${process.execPath}" -e '${code}'`;
  const state=await run(t,[json({tool_calls:[call('exec_command',{command,parallel:true},'a'),
    call('exec_command',{command,parallel:true},'b')]},'tool_calls'),json({content:'已实际并行执行'})],{
    runtime,runtimeFactory:async()=>runtime
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const intervals=state.requests[1].messages.filter(m=>m.role==='tool').map(m=>JSON.parse(JSON.parse(m.content).stdout));
  assert.equal(intervals.length,2);
  assert.ok(Math.max(...intervals.map(i=>i.start))<Math.min(...intervals.map(i=>i.end)),'real child-process intervals overlap');
  assert.equal(state.result.timing.readWaves[0].width,2);
  assert.equal(runtime.tools.find(t=>t.function.name==='exec_command').function.parameters.properties.parallel.type,'boolean');
});

test('manual stop while missing delivery remains a real cancellation',async t=>{
  const controller=new AbortController();
  const state=await run(t,[json({content:'过早结束'})],{signal:controller.signal,
    completionGuard:async()=>{controller.abort();return '继续补齐测试';}
  });
  assert.equal(state.result.status,'stopped');
  assert.equal(state.requests.length,1);
});

test('real yielded command can be diagnosed and stopped without ending the model turn or falsely completing',async t=>{
  const {createAgentRuntime}=await import('./agent-runtime.js');
  const cwd=await mkdtemp(path.join(os.tmpdir(),'model-command-yield-'));
  const controller=new AbortController();
  const runtime=await createAgentRuntime({cwd,homeDir:cwd,codexHome:path.join(cwd,'home'),signal:controller.signal,
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  t.after(async()=>{controller.abort();await runtime.close();await rm(cwd,{recursive:true,force:true});});
  let sessionId;
  const state=await run(t,[
    json({tool_calls:[call('exec_command',{command:`"${process.execPath}" -e 'console.log("loop-started");for(;;){}'`,yieldMs:100})]},'tool_calls'),
    init=>{const messages=JSON.parse(init.body).messages;const receipt=JSON.parse(messages.findLast(m=>m.name==='exec_command').content);sessionId=receipt.sessionId;assert.equal(receipt.running,true);return json({content:'过早宣称已完成'});},
    init=>{assert.match(JSON.stringify(JSON.parse(init.body).messages),/尚有工具执行未取得最终回执/);return json({tool_calls:[call('command_session',{sessionId,action:'stop'})]},'tool_calls');},
    init=>{const messages=JSON.parse(init.body).messages;const stopped=JSON.parse(messages.findLast(m=>m.name==='command_session').content);assert.equal(stopped.cancelled,true);return json({tool_calls:[call('exec_command',{command:'echo repaired-and-continued'})]},'tool_calls');},
    json({content:'已修复并完成'})
  ],{cwd,runtimeFactory:async()=>runtime});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,5);
  assert.ok(state.notifications.some(n=>n.method==='execution/continuing'&&n.params.reason==='pending-command'));
  assert.equal(state.notifications.filter(n=>n.method==='item/completed'&&n.params.item.type==='agentMessage').length,1);
  assert.doesNotMatch(state.result.output,/过早宣称/);
});

test('structured final submission also waits for command receipts and keeps implementation tools available',async t=>{
  let pending=true;
  const resultSchema={type:'object',properties:{summary:{type:'string'}},required:['summary'],additionalProperties:false};
  const state=await run(t,[json({tool_calls:[call('structured_result_submit',{summary:'premature'},'too-early')]},'tool_calls'),
    init=>{const body=JSON.parse(init.body);assert.ok(body.tools.some(tool=>tool.function.name==='command_session'));assert.ok(body.messages.some(m=>m.role==='tool'&&m.tool_call_id==='too-early'));return json({tool_calls:[call('command_session',{sessionId:'pending',action:'poll'})]},'tool_calls');},
    json({tool_calls:[call('structured_result_submit',{summary:'verified'})]},'tool_calls')],{
    outputSchema:resultSchema,runtime:{tools:[schema('command_session')],pendingCommands:async()=>pending?[{sessionId:'pending',running:false,exitCode:0}]:[],
      call:async()=>{pending=false;return {ok:true,running:false,sessionId:'pending',exitCode:0};}}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(JSON.parse(state.result.structuredOutput).summary,'verified');
  assert.equal(state.requests.length,3);
});

test('completion publication failure reaches the host once without replaying model or acceptance', async t => {
  let publications=0, failures=0;
  const state=await run(t,[json({content:'执行者工作已结束，结果待宿主整合验收。'})],{
    onCompleted:async()=>{publications++;throw new Error('host acceptance unavailable');},
    onCompletedError:async(error,completed)=>{
      failures++;
      assert.match(error.message,/host acceptance unavailable/);
      assert.equal(completed.status,'completed');
    }
  });
  assert.equal(state.result.status,'failed');
  assert.equal(state.result.error.code,'HOST_COMPLETION_FAILED');
  assert.match(state.result.output,/执行者工作已结束/);
  assert.equal(publications,1);assert.equal(failures,1);
  assert.equal(state.requests.length,1);
});

test('detached background completion settles the host after callback failure',async t=>{
  let release,failed,publications=0;
  const ready=new Promise(resolve=>{release=resolve;});
  const settled=new Promise(resolve=>{failed=resolve;});
  const state=await run(t,[async()=>{await ready;return json({content:'交付已完成'});}],{
    waitForCompletion:false,
    onCompleted:async()=>{publications++;throw new Error('host failure');},
    onCompletedError:async()=>{failed();}
  });
  assert.equal(state.result.status,'running');
  release();await settled;
  assert.equal(publications,1);
  await new Promise(resolve=>setImmediate(resolve));
});

const fallbackEnvironment={MODEL_AGENT_MAIN_BASE_URL:'https://primary.invalid/v1',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'https://backup-a.invalid/v1,https://backup-b.invalid/v1'};

test('production history tools survive planner tool filtering and restore only requested old narration',async t=>{
  const messages=[{role:'user',content:'讨论附件字符编码'},
    {role:'assistant',content:'旧约定：文件使用 UTF-8，不丢中文。'},
    {role:'user',content:'另一个话题'}, {role:'assistant',content:'已确认'},
    {role:'user',content:'现在只回答七乘九是多少'}];
  const state=await run(t,[json({tool_calls:[call('history_search',{query:'UTF-8'})]},'tool_calls'),json({content:'使用 UTF-8'})],{
    historyPolicy:'tree-user-history/v3',messages,runtimeToolNames:['skills_read']
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.ok(!JSON.stringify(state.requests[0].messages).includes('旧约定：'));
  assert.ok(state.requests[0].tools.some(t=>t.function.name==='history_search'));
  assert.ok(state.requests[1].messages.some(m=>m.role==='tool'&&m.content.includes('旧约定：')));
  assert.equal(state.requests.length,2);
  assert.ok(state.hooks.some(h=>h.event==='PreToolUse'&&h.input.tool_name==='history_search'));
});

test('model history wire bounds broad results and a partial page does not hide the remaining source',async t=>{
  const marker='HISTORY_EXACT_MARKER', original=marker+'验收资料😀'.repeat(8000)+'精确末尾';
  let id;
  const state=await run(t,[json({tool_calls:[call('history_search',{query:marker},'search')]},'tool_calls'),req=>{
    const receiptText=JSON.parse(req.body).messages.find(m=>m.tool_call_id==='search').content;
    assert.ok(Buffer.byteLength(receiptText)<34*1024);
    const receipt=JSON.parse(receiptText);
    id=receipt.deferredSources.find(s=>s.chars===original.length).id;
    return json({tool_calls:[call('history_read',{sourceIds:[id],range:{offset:0,limit:64}},'page')]},'tool_calls');
  },req=>{
    const receipt=JSON.parse(JSON.parse(req.body).messages.find(m=>m.tool_call_id==='page').content);
    assert.equal(receipt.page.content,original.slice(0,receipt.page.nextOffset));
    return json({tool_calls:[call('history_search',{query:marker},'searchAgain')]},'tool_calls');
  },req=>{
    const receipt=JSON.parse(JSON.parse(req.body).messages.find(m=>m.tool_call_id==='searchAgain').content);
    assert.ok(receipt.deferredSources.some(s=>s.id===id));
    assert.ok(!receipt.alreadyInInput.includes(id));
    return json({content:'完成'});
  }],{historyPolicy:'tree-user-history/v3',historySourceMessages:[{role:'user',content:original}]});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,4);
});

test('saved candidates do not tell an executing worker to hand unfinished work to review',async t=>{
  let inspected=0,guarded=0,stopAttempts=0;
  const tools=[schema('read')];
  const sequence=Array.from({length:9},(_,i)=>json({tool_calls:[call('read',{},`read-${i}`)]},'tool_calls'));
  const state=await run(t,[...sequence,json({content:'已交付候选，等待独立验收'})],{
    tools,toolHandler:async()=>({ok:true}),
    completionReadiness:async()=>{inspected++;return true;},
    completionGuard:async()=>{guarded++;return null;},
    runtime:{hooks:async event=>{if(event==='Stop')stopAttempts++;return {blocked:false,context:''};}}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const notices=state.requests.map(request=>request.messages.some(message=>String(message.content).includes('【候选交付就绪提示】')));
  assert.ok(notices.every(value=>!value),'file existence cannot decide when the worker should finish');
  assert.equal(state.requests.length,10);
  assert.equal(inspected,0,'no periodic artifact-readiness polling during execution');
  assert.equal(guarded,1,'a readiness notice cannot take the place of the completion guard');
  assert.equal(stopAttempts,1);
});

test('saved candidates do not cause polling or stop hints during verification',async t=>{
  let inspected=0,received=0;
  const steps=Array.from({length:17},(_,i)=>json({tool_calls:[call('read',{},`read-${i}`)]},'tool_calls'));
  const state=await run(t,[...steps,json({content:'完成'})],{
    tools:[schema('read')],toolHandler:async()=>{received++;return {ok:true};},
    completionReadiness:async()=>{inspected++;return true;},completionGuard:async()=>null,
    runtime:{pendingCommands:async()=>received>=8&&received<16?[{id:'real-test',running:true}]:[]}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(inspected,0);
  assert.ok(!state.requests.some(request=>request.messages.some(message=>String(message.content).includes('【候选交付就绪提示】'))));
});

test('structured workers recover a failed delegation while retaining execution tools and their final schema',async t=>{
  let attempts=0;
  const args={jobs:[{taskId:'helper',instruction:'实现独立输入解析'}]};
  const state=await run(t,[json({tool_calls:[call('task_tree_delegate_work',args,'first-delegate')]},'tool_calls'),
    init=>{
      const request=JSON.parse(init.body);
      assert.ok(request.messages.some(message=>message.role==='system'&&String(message.content).includes('【分工准备故障】')));
      assert.ok(request.tools.some(tool=>tool.function.name==='exec_command'));
      assert.ok(request.tools.some(tool=>tool.function.name==='structured_result_submit'));
      assert.ok(!request.tools.some(tool=>tool.function.name==='task_tree_inspect_first'),'recovery must not add a planning ritual');
      return json({tool_calls:[call('exec_command',{command:'repair actual preparation'},'fix')]},'tool_calls');
    },json({tool_calls:[call('task_tree_delegate_work',args,'retry-delegate')]},'tool_calls'),
    init=>{
      assert.ok(!JSON.parse(init.body).messages.some(message=>message.role==='system'&&String(message.content).includes('【分工准备故障】')));
      return json({tool_calls:[call('structured_result_submit',{event:'completed',evidence:'准备已修复且对应委派已成功'})]},'tool_calls');
    }],{outputSchema:WORKER_RESULT_SCHEMA,tools:[schema('task_tree_delegate_work'),schema('exec_command')],
      toolHandler:async(name)=>{
        if(name==='exec_command'){await writeFile(path.join(root,'worker-preparation.txt'),'repaired');return {ok:true,exitCode:0};}
        if(++attempts===1)throw Object.assign(new Error('checkpoint unavailable'),{code:'DELEGATION_PREPARATION_FAILED',stage:'checkpoint'});
        assert.equal(await readFile(path.join(root,'worker-preparation.txt'),'utf8'),'repaired');return {ok:true};
      }});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,4);assert.equal(attempts,2);
});

test('parent sources are lazy retrieval only, not model input, routing input or child persisted dialogue',async t=>{
 const marker='PARENT_ONLY_RULE_7E6：id=0有效';let saved;
 const sources=[{role:'user',content:'建议配置'},{role:'assistant',content:marker}];
 const state=await run(t,[json({tool_calls:[call('history_search',{query:'PARENT_ONLY_RULE_7E6'},'parent')]},'tool_calls'),json({content:'已取回约定'})],{
  prompt:'只做当前分支',historyPolicy:'tree-user-history/v3',historySourceMessages:sources,runtime:{saveDialogue:async(_,messages)=>{saved=messages;}}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.ok(!JSON.stringify(state.requests[0].messages).includes(marker));
 assert.ok(state.requests[1].messages.some(m=>m.role==='tool'&&m.content.includes(marker)),'actual history handler must recover parent source');
 assert.ok(!JSON.stringify(saved).includes(marker),'retrieved source is not a new child user turn');
 assert.ok(!JSON.stringify(state.hooks.filter(h=>h.event==='UserPromptSubmit')).includes(marker));
 assert.equal(sources.length,2);
});

test('ordinary turn has no retrieval, and parallel history reads use the existing read wave',async t=>{
  let opens=0;
  const runtime={openHistory:async()=>{opens++;return async()=>({sources:[],modelCalls:0});}};
  const ordinary=await run(t,[json({content:'完成'})],{historyPolicy:'tree-user-history/v3',runtime});
  assert.equal(ordinary.requests.length,1);assert.equal(opens,0);
  const state=await run(t,[json({tool_calls:[call('history_search',{query:'配置'},'h1'),call('history_search',{query:'约定'},'h2')]},'tool_calls'),json({content:'完成'})],{historyPolicy:'tree-user-history/v3',runtime});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(opens,1);
  assert.ok(state.result.timing.readWaves.some(w=>w.width===2));
});

test('repeat search does not resend already restored sources while explicit read can restore them',async t=>{
  const messages=[{role:'user',content:'编码要求'}, {role:'assistant',content:'CSV必须UTF-8'},
    {role:'user',content:'别的事'}, {role:'assistant',content:'最近答复'}, {role:'user',content:'现在只回答七乘九是多少'}];
  const state=await run(t,[json({tool_calls:[call('history_search',{query:'UTF-8'},'h1')]},'tool_calls'),
    json({tool_calls:[call('history_search',{query:'UTF-8'},'h2')]},'tool_calls'),json({content:'完成'})],{historyPolicy:'tree-user-history/v3',messages});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const receipts=state.requests[2].messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
  assert.ok(receipts[0].sources.some(s=>s.content==='CSV必须UTF-8'));
  assert.equal(receipts[1].sources.length,0);
});

test('default production policy projects scoped users plus tree once, keeps tools and raw archive', async t => {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(root,'task-tree.md'),'# LLM Task Graph\n## ROOT - 测试目标\n- Problem: 留存验收要求\n## A - 当前分支\n- CurrentResult: 已保存A\n# GraphState\n- Current: A\n- Next: A\n# Edges\n');
  const messages=[{role:'user',content:'验收：端口配置完整JSON：{"port":1,"mode":"safe"}'},
    {role:'assistant',content:'过时旁白'}, {role:'user',content:'最新更正：{"port":3}'},
    {role:'assistant',content:'方案二：保存结果'}, {role:'user',content:'按方案二继续'}];
  let saved;
  const state=await run(t,[json({tool_calls:[call('write')]},'tool_calls'),json({content:'完成'})],{
    historyPolicy:'tree-user-history/v3',messages,tools:[schema('write')], toolHandler:async()=>({ok:true,receipt:'真实回执'}),
    runtime:{saveDialogue:async(_,archive)=>{saved=archive;},loadContext:async()=>({summary:'旧旁白摘要',sourceCount:1,fingerprint:'invalid'})}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const input=JSON.stringify(state.requests[0].messages);
  assert.ok(input.includes('留存验收要求')); assert.ok(input.includes('已保存A'));
  assert.ok(input.includes('safe'));assert.ok(input.includes('方案二：保存结果'));
  assert.ok(!input.includes('过时旁白'));assert.ok(!input.includes('旧旁白摘要'));
  assert.ok(input.includes('\\"port\\":1'));
  assert.ok(state.requests[1].messages.some(m=>m.role==='tool'&&m.content.includes('真实回执')));
  assert.deepEqual(saved,[...messages,{role:'assistant',content:'完成'}]);
  assert.equal(state.result.timing.historyProjection.treeStatus,'included');
  assert.equal(state.result.timing.summaryRequests?.length||0,0);
});

const glmEnvironment = { ...fallbackEnvironment, MODEL_AGENT_MAIN_MODEL: 'glm-5.3', MODEL_AGENT_MAIN_FALLBACK_MODELS: 'deepseek-v4.1-flash', MODEL_AGENT_MAIN_HEADERS_TIMEOUT_MS: '60000' };

test('post-200 socket failure records the stream stage without replaying accepted output', async t => {
  const response = () => new Response(new ReadableStream({start(controller) {
    controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"保留这段"},"finish_reason":null}]}\n\n'));
    setImmediate(()=>controller.error(Object.assign(new Error('terminated'),{cause:{code:'UND_ERR_SOCKET'}})));
  }}), {headers:{'content-type':'text/event-stream'}});
  const state=await run(t,[response,json({content:'然后完成'})]);
  assert.equal(state.result.status,'completed',state.result.error?.message); assert.equal(state.result.output,'保留这段然后完成');
  assert.equal(state.requests.length,2);
  assert.ok(state.requests[1].messages.some(m=>m.role==='assistant'&&m.content==='保留这段'));
  assert.equal(state.result.timing.rounds[0].errorCode,'UND_ERR_SOCKET');
  assert.equal(state.result.timing.rounds[0].failedStage,'model-stream');
  assert.ok(Number.isFinite(state.result.timing.rounds[0].attempts[0].totalMs));
});

test('healthy long tools and more than two Stop repairs have no cumulative turn deadline', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let stops = 0, writes = 0;
  const state = await run(t, [json({tool_calls:[call('write')]},'tool_calls'),
    ...Array.from({length:5},()=>json({content:'继续修复'}))], {
    completionTimeoutMs:1000, tools:[schema('write')],
    toolHandler:async()=>{writes++;t.mock.timers.tick(3600000);return {ok:true};},
    runtime:{hooks:async event=>({blocked:event==='Stop' && ++stops<5,context:'仍有可修复事项'})}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(writes,1);assert.equal(stops,5);
  assert.ok(state.result.timing.totalMs>=3600000);
});

test('API stream stall recovers while preserving partial output and a saved write', async t => {
  let writes=0;
  const state=await run(t,[json({tool_calls:[call('write')]},'tool_calls'),new Response(new ReadableStream({start(stream){
    stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"已保存进度"}}]}\n\n'));
  }}),{headers:{'content-type':'text/event-stream'}}),json({content:'已恢复完成'})],{
    environment:{...glmEnvironment,MODEL_AGENT_MAIN_STREAM_IDLE_TIMEOUT_MS:'1000'},
    tools:[schema('write')],toolHandler:async()=>{writes++;await writeFile(path.join(root,'stream-saved.txt'),'saved');return {ok:true,saved:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.result.timing.rounds[1].errorCode,'MODEL_STREAM_IDLE_TIMEOUT');
  assert.match(state.result.output,/已保存进度/);assert.match(state.result.output,/已恢复完成/);
  assert.equal(state.requests.length,3);assert.equal(writes,1);
  assert.equal(await readFile(path.join(root,'stream-saved.txt'),'utf8'),'saved');
});

test('SSE DONE ends a completed response without waiting for a gateway to close its connection', async t => {
  let cancelled=0;
  const frames=[
    {choices:[{delta:{content:'完整结果'},finish_reason:null}]},
    {choices:[{delta:{},finish_reason:'stop'}]},
    {choices:[],usage:{prompt_tokens:17,completion_tokens:3,total_tokens:20}}
  ];
  const response=new Response(new ReadableStream({start(stream){
    const text=frames.map(frame=>`data: ${JSON.stringify(frame)}\r\n\r\n`).join('')+'data: [DONE]\r\n\r\n';
    for(const byte of new TextEncoder().encode(text))stream.enqueue(Uint8Array.of(byte));
    // A gateway can leave its HTTP body open after its protocol terminator.
  },cancel(){cancelled++;}}),{headers:{'content-type':'text/event-stream'}});
  const state=await run(t,[response],{environment:{...fallbackEnvironment,MODEL_AGENT_MAIN_STREAM_IDLE_TIMEOUT_MS:'100'}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.result.output,'完整结果');
  assert.equal(state.result.timing.rounds[0].tokenUsage.totalTokens,20);
  assert.equal(state.requests.length,1);assert.equal(cancelled,1);
});

test('DONE without a completion reason cannot execute partial tools or claim success',async t=>{
  let writes=0;
  const text='data: '+JSON.stringify({choices:[{delta:{tool_calls:[{index:0,...call('write',{value:'partial'})}]}}]})+'\n\ndata: [DONE]\n\n';
  const response=new Response(new ReadableStream({start(stream){stream.enqueue(new TextEncoder().encode(text));stream.close();}}),{headers:{'content-type':'text/event-stream'}});
  const state=await run(t,[response,json({tool_calls:[call('write',{value:'complete'},'regenerated')]},'tool_calls'),json({content:'重新生成调用并完成'})],{tools:[schema('write')],toolHandler:async()=>{writes++;return {ok:true};}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,3);assert.equal(writes,1,'the unconfirmed stream is not executed, only the regenerated complete call is');
  assert.equal(state.result.timing.rounds[0].errorCode,'MODEL_STREAM_INCOMPLETE');
});

test('HTTP200 stream timeouts fail over without growing context or replaying a saved write',async t=>{
  let writes=0;
  const state=await run(t,[json({tool_calls:[call('write')]},'tool_calls'),sse([{error:{message:'Request timed out.',type:'timeout'}}]),json({content:'已恢复完成'})],{
    environment:{...fallbackEnvironment,MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
    tools:[schema('write')],toolHandler:async()=>{writes++;return {saved:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(writes,1);
  assert.notEqual(state.requestUrls[1],state.requestUrls[2]);
  assert.deepEqual(state.requests[1].messages,state.requests[2].messages,'a gateway error is not new user context');
  assert.ok(state.requests.every(r=>r.model==='gpt-6.1-sol'));
  assert.equal(state.hooks.filter(h=>h.event==='UserPromptSubmit').length,1);
  assert.equal(state.result.timing.rounds[1].errorCode,'MODEL_UPSTREAM_TIMEOUT');
});

test('three empty HTTP200 stream failures end as an API failure, not an endless task continuation',async t=>{
  const failure=()=>sse([{error:{message:'Request timed out.'}}]);
  const state=await run(t,[failure(),failure(),failure()],{environment:{...fallbackEnvironment,MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_MODELS:''}});
  assert.equal(state.result.status,'failed');assert.equal(state.requests.length,3);
  assert.equal(state.result.error.code,'MODEL_STREAM_REQUEST_FAILED');
  assert.equal(new Set(state.requestUrls).size,3);
  assert.ok(state.requests.every(r=>JSON.stringify(r.messages)===JSON.stringify(state.requests[0].messages)));
  assert.match(state.result.error.message,/HTTP 200.*响应流.*3/);
});

test('healthy API streaming resets idle timeout and can exceed ten minutes', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let stream,ready;const started=new Promise(r=>ready=r);
  const encode=data=>new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
  const pending=run(t,[new Response(new ReadableStream({start(s){stream=s;
    s.enqueue(encode({choices:[{delta:{content:'开始'}}]}));
  }}),{headers:{'content-type':'text/event-stream'}})],{completionTimeoutMs:1000,
    environment:{...glmEnvironment,MODEL_AGENT_MAIN_STREAM_IDLE_TIMEOUT_MS:'60000'},
    onNotification:e=>{if(e.method==='item/updated')ready();}
  });
  await started;
  for(let i=0;i<30;i++){
    await new Promise(r=>setImmediate(r));t.mock.timers.tick(30000);
    stream.enqueue(encode({choices:[{delta:{content:'继续'}}]}));
  }
  stream.enqueue(encode({choices:[{delta:{},finish_reason:'stop'}]}));stream.close();
  const state=await pending;assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.ok(state.result.timing.totalMs>=900000);assert.equal(state.requests.length,1);
});

test('manual Stop interrupts a pending API body read even when the body ignores fetch cancellation', async t=>{
  const controller=new AbortController();let ready;const started=new Promise(r=>ready=r);
  const pending=run(t,[new Response(new ReadableStream({start(s){
    s.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"进度"}}]}\n\n'));
  }}),{headers:{'content-type':'text/event-stream'}})],{signal:controller.signal,
    onNotification:e=>{if(e.method==='item/updated')ready();}});
  await started;controller.abort();const state=await pending;
  assert.equal(state.result.status,'stopped');assert.match(state.result.output,/进度/);
});

test('GLM failures switch model and gateway in the same turn without replaying saved tools or Hooks', async t => {
  let writes = 0;
  const state = await run(t, [json({ tool_calls: [call('write')] }, 'tool_calls'), gatewayFailure(),
    json({ tool_calls: [call('read_file')] }, 'tool_calls'), json({ content: '恢复完成' })], {
    environment: glmEnvironment, tools: ['write', 'read_file'].map(schema),
    toolHandler: async name => { if (name === 'write') writes++; return { ok: true }; }
  });
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  assert.deepEqual(state.requests.map(r => r.model), ['glm-5.3', 'glm-5.3', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash']);
  assert.deepEqual(state.requests[1].messages, state.requests[2].messages);
  assert.equal(writes, 1);
  assert.equal(state.hooks.filter(h => h.event === 'UserPromptSubmit').length, 1);
  assert.equal(state.result.timing.rounds[1].model, 'deepseek-v4.1-flash');
  assert.equal(state.result.timing.rounds[1].attempts[0].model, 'glm-5.3');
  assert.match(state.notifications.find(n => n.params?.nextModel).params.message, /glm-5.3.*deepseek-v4.1-flash/);
});

test('silent response headers switch to DeepSeek within the configured header budget rather than 300 seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let started;
  const ready = new Promise(resolve => started = resolve);
  const silent = init => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }); started();
  });
  const pending = run(t, [silent, json({ content: '备用模型完成' })], {
    environment: { ...glmEnvironment, MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: '' }, completionTimeoutMs: 120000
  });
  await ready;
  t.mock.timers.tick(60000);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1000);
  const state = await pending;
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  assert.deepEqual(state.requests.map(r => r.model), ['glm-5.3', 'deepseek-v4.1-flash']);
  assert.equal(state.result.timing.rounds[0].attempts[0].errorCode, 'MODEL_HEADERS_TIMEOUT');
});

test('a missing GLM alias can fall back, but authentication errors cannot', async t => {
  const unavailable = await run(t, [new Response('model_not_found', { status: 404 }), json({ content: '完成' })], { environment: glmEnvironment });
  assert.equal(unavailable.result.status, 'completed');
  assert.equal(unavailable.requests[1].model, 'deepseek-v4.1-flash');
  t.mock.restoreAll();
  const denied = await run(t, [new Response('denied', { status: 401 })], { environment: glmEnvironment });
  assert.equal(denied.result.status, 'failed');
  assert.equal(denied.requests.length, 1);
});

test('a partial streamed reply continues without switching models or replaying the turn', async t => {
  // Start the stream when fetch is called, not before runtime/capacity setup.
  const state = await run(t, [()=>new Response(new ReadableStream({ start(stream) {
    stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"已输出"}}]}\n\n'));
    setImmediate(() => stream.error(Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' })));
  } }), { headers: { 'content-type': 'text/event-stream' } }),json({content:'继续完成'})], { environment: glmEnvironment });
  assert.equal(state.result.status, 'completed');
  assert.equal(state.requests.length, 2);
  assert.equal(state.result.output,'已输出继续完成');
});

test('GLM is the unconfigured model default and planner can select its own fallback', () => {
  const env = { MODEL_AGENT_MAIN_BASE_URL: 'https://fixture.invalid', MODEL_AGENT_MAIN_API_KEY: 'test-only', MODEL_AGENT_MAIN_MODEL: '', TASK_TREE_PLANNER_MODEL: '' };
  const config = loadDeepSeekConfig(root, { environment: env });
  assert.equal(config.model, 'glm-5.3');
  assert.equal(config.contextWindowTokens, 270000);
  assert.equal(config.contextCompactionThresholdTokens, 200000);
  assert.deepEqual(config.fallbackModels, ['deepseek-v4.1-flash']);
  const planner = loadDeepSeekConfig(root, { role: 'planner', environment: { ...env, TASK_TREE_PLANNER_FALLBACK_MODELS: 'deepseek-v4.1-flash' } });
  assert.deepEqual(planner.fallbackModels, ['deepseek-v4.1-flash']);
});

test('GLM and DeepSeek share three attempts before a new recovery request', async t => {
  const state = await run(t, [gatewayFailure(), gatewayFailure(503), gatewayFailure(504),json({content:'恢复'})], { environment: glmEnvironment });
  assert.equal(state.result.status, 'completed');
  assert.deepEqual(state.requests.map(r => r.model), ['glm-5.3', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash','glm-5.3']);
  assert.equal(state.result.timing.rounds[0].attempts.length,3);
});

test('exhausted API recovery fails honestly instead of retrying an empty request forever',async t=>{
  let writes=0;
  const state=await run(t,[json({tool_calls:[call('write')]},'tool_calls'),
    ...Array.from({length:6},()=>gatewayFailure()),json({content:'must not hide the outage'})],{
    tools:[schema('write')],toolHandler:async()=>{writes++;return {ok:true};}
  });
  assert.equal(state.result.status,'failed');
  assert.equal(state.requests.length,7,'initial successful tool request plus two three-attempt API bursts');
  assert.equal(writes,1,'successful writes are never replayed');
  assert.match(state.result.error.message,/API.*失败/);
});

test('connect timeout gets one bounded recovery burst without replaying successful tools',async t=>{
  let writes=0;
  const outage=()=>Promise.reject(Object.assign(new TypeError('fetch failed'),{cause:Object.assign(new Error('connect timeout'),{code:'UND_ERR_CONNECT_TIMEOUT'})}));
  const state=await run(t,[json({tool_calls:[call('write')]},'tool_calls'),outage,outage,outage,json({content:'连接恢复后完成'})],{
    tools:[schema('write')],toolHandler:async()=>{writes++;return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(writes,1);
  assert.equal(state.requests.length,5);
  assert.ok(state.notifications.some(n=>n.method==='model/continuing'&&n.params.reason==='api-recovery'));
});

test('persistent connect outage ends after bounded recovery and preserves diagnostic identity',async t=>{
  const outage=()=>Promise.reject(Object.assign(new TypeError('fetch failed'),{cause:Object.assign(new Error('connect timeout'),{code:'UND_ERR_CONNECT_TIMEOUT'})}));
  const state=await run(t,Array.from({length:7},()=>outage));
  assert.equal(state.result.status,'failed');
  assert.equal(state.requests.length,6,'two three-attempt bursts, never an endless retry loop');
  assert.equal(state.result.error.code,'UND_ERR_CONNECT_TIMEOUT');
  assert.equal(state.result.error.stage,'model-request');
});

test('successful inference resets API recovery without imposing a task or tool-round limit',async t=>{
  let writes=0;
  const state=await run(t,[...Array.from({length:3},()=>gatewayFailure()),json({tool_calls:[call('write')]},'tool_calls'),
    ...Array.from({length:3},()=>gatewayFailure()),json({content:'恢复完成'})],{
    tools:[schema('write')],toolHandler:async()=>{writes++;return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(writes,1);assert.equal(state.requests.length,8);
});

test('cancellation while awaiting GLM headers never launches DeepSeek', async t => {
  const controller = new AbortController();
  const state = await run(t, [init => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    setImmediate(() => controller.abort());
  })], { environment: glmEnvironment, signal: controller.signal });
  assert.equal(state.result.status, 'stopped');
  assert.equal(state.requests.length, 1);
});

test('main generation does not impose a fixed 4000 token ceiling on reasoning plus tool arguments', async t => {
  const state=await run(t,[json({content:'完整结果'})]);
  assert.equal(state.result.status,'completed');
  assert.equal(Object.hasOwn(state.requests[0],'max_tokens'),false);
});

test('user cancellation interrupts a live stream, retains partial dialogue and publishes only after cleanup', async t => {
  const controller = new AbortController(), saved = [], lifecycle = [];
  const state = await run(t, [init => new Response(new ReadableStream({ start(stream) {
    stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"已收到的中文"}}]}\n\n'));
    init.signal.addEventListener('abort', () => stream.error(init.signal.reason), { once: true });
    setImmediate(() => controller.abort());
  } }), { headers: { 'content-type': 'text/event-stream' } })], {
    signal: controller.signal, dialogueContext: [{ role: 'user', content: '原问题' }],
    runtime: { saveDialogue: async (_, messages) => saved.push(messages), close: async () => lifecycle.push('closed') },
    onCompleted: result => { lifecycle.push('published'); assert.equal(result.status, 'stopped'); }
  });
  assert.equal(state.result.status, 'stopped'); assert.equal(state.result.error, undefined);
  assert.equal(state.result.output, '已收到的中文'); assert.equal(state.requests.length, 1);
  assert.deepEqual(state.result.messages, [{ role: 'user', content: '原问题' }, { role: 'assistant', content: '已收到的中文',presentation:{process:'已收到的中文',answer:''} }]);
  assert.deepEqual(saved.at(-1), state.result.messages); assert.deepEqual(lifecycle, ['closed', 'published']);
});

test('user cancellation during retry backoff prevents all subsequent requests', async t => {
  const controller = new AbortController();
  const state = await run(t, [() => { setTimeout(() => controller.abort(), 30); return new Response('暂时异常', { status: 502 }); }], { signal: controller.signal });
  assert.equal(state.result.status, 'stopped'); assert.equal(state.requests.length, 1);
});

test('cancelling a tool stops its signal and prevents the next write and model round', async t => {
  const controller = new AbortController(), executed = [];
  const state = await run(t, [json({ content: '开始工具', tool_calls: [call('long_tool'), call('next_write')] }, 'tool_calls')], {
    signal: controller.signal, tools: [schema('long_tool'), schema('next_write')],
    toolHandler: async (name, _, context) => {
      executed.push(name);
      return new Promise((resolve, reject) => { context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true }); setImmediate(() => controller.abort()); });
    }
  });
  assert.equal(state.result.status, 'stopped'); assert.deepEqual(executed, ['long_tool']);
  assert.equal(state.requests.length, 1); assert.equal(state.result.output, '开始工具');
});

test('already cancelled turns do not load a runtime or send a request', async t => {
  const controller = new AbortController(); controller.abort();
  const cancelled = await run(t, [], { signal: controller.signal, runtimeFactory: async () => { throw new Error('must not load'); } });
  assert.equal(cancelled.result.status, 'stopped'); assert.equal(cancelled.requests.length, 0);
});

test('local image tool outputs become native user image blocks after all tool receipts, never Base64 tool text', async t => {
  const state = await run(t, [json({ tool_calls: [call('view_image')] }, 'tool_calls'), json({ content: '背景是蓝色。' })], {
    tools: [schema('view_image')], toolHandler: async () => ({ path: 'photo.jpg', image: { mimeType: 'image/jpeg', data: '/9j/fixture-original' } })
  });
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  const tool = state.requests[1].messages.find(m => m.role === 'tool');
  assert.ok(!tool.content.includes('/9j/fixture-original'), 'Base64 must not be serialized as textual tool output');
  const imageMessage = state.requests[1].messages.find(m => m.role === 'user' && Array.isArray(m.content));
  assert.equal(imageMessage?.content.find(c => c.type === 'image_url')?.image_url.url, 'data:image/jpeg;base64,/9j/fixture-original');
  assert.ok(state.requests[1].messages.indexOf(imageMessage) > state.requests[1].messages.indexOf(tool));
  assert.equal(state.result.timing.tools.length, 1, 'reading JPEG does not require conversion commands');
});

test('MCP render image blocks use native vision, not textual Base64, and keep all receipts and captions', async t => {
  const bytes = 'MCP_RENDER_BYTES'.repeat(80000);
  const state = await run(t, [json({tool_calls:[call('task_tree_render',{},'render'),call('read_file',{},'read')]},'tool_calls'),json({content:'看图完成'})], {
    tools:[schema('task_tree_render'),schema('read_file')],
    toolHandler:async name => name === 'task_tree_render' ? {content:[
      {type:'image',mimeType:'image/png',data:bytes},
      {type:'text',text:'任务图：测试，当前节点 ROOT'},
      {type:'image',mimeType:'image/jpeg',data:'SECOND_IMAGE'}
    ]} : {ok:true}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const messages=state.requests[1].messages, receipts=messages.filter(m=>m.role==='tool');
  assert.equal(receipts.length,2);
  assert.ok(!receipts.some(m=>m.content.includes(bytes)),'MCP image bytes cannot become text tokens');
  const visual=messages.find(m=>Array.isArray(m.content));
  assert.equal(visual?.content.filter(c=>c.type==='image_url').length,2);
  assert.ok(receipts.every(m=>messages.indexOf(m)<messages.indexOf(visual)));
  assert.ok(receipts.some(m=>m.content.includes('当前节点 ROOT')));
  assert.ok(!JSON.stringify(state.hooks).includes(bytes));
  assert.ok(!JSON.stringify(state.notifications).includes(bytes));
  assert.ok(!JSON.stringify(state.result.messages).includes(bytes));
  const smallImages = structuredClone(messages);
  for (const message of smallImages) if (Array.isArray(message.content)) {
    for (const block of message.content) if (block.type === 'image_url') block.image_url.url = 'data:image/png;base64,small';
  }
  assert.equal(estimateContextTokens(messages), estimateContextTokens(smallImages), 'image payload size must not become text tokens, regardless of instruction size');
});

test('blocked MCP render images never bypass PostToolUse',async t=>{
  const state=await run(t,[json({tool_calls:[call('task_tree_render')]},'tool_calls'),json({content:'已阻止'})],{
    tools:[schema('task_tree_render')],toolHandler:async()=>({content:[{type:'image',mimeType:'image/png',data:'BLOCKED_MCP_BYTES'}]}),
    runtime:{hooks:async event=>({blocked:event==='PostToolUse',context:event==='PostToolUse'?'禁止发送':''})}
  });
  assert.ok(!JSON.stringify(state.requests[1]).includes('BLOCKED_MCP_BYTES'));
});

test('user-facing task graph screenshots never enter model requests, while image provenance is measured',async t=>{
  const state=await run(t,[json({tool_calls:[call('task_tree_render')]},'tool_calls'),json({content:'已展示；读取结构继续任务。'})],{
    tools:[schema('task_tree_render')],toolHandler:async()=>({content:[{type:'image',mimeType:'image/png',data:'ONLY_USER_GRAPH',annotations:{audience:['user']}},{type:'text',text:'任务图已生成'}]})
  });
  assert.equal(state.result.status,'completed');
  assert.ok(!JSON.stringify(state.requests).includes('ONLY_USER_GRAPH'));
  assert.ok(!JSON.stringify(state.hooks).includes('ONLY_USER_GRAPH'));
  assert.equal(state.result.timing.tools[0].imageSource,'task_tree_render');
  assert.equal(state.result.timing.tools[0].imageInputs,0);
});

test('image stays in a failed request retry, disappears after one successful tool-only response, and deduplicates rereads',async t=>{
  const bytes='ONE_TIME_IMAGE';
  const state=await run(t,[json({tool_calls:[call('view_image')]},'tool_calls'),new Response('upstream',{status:502}),
    json({tool_calls:[call('work')]},'tool_calls'),json({tool_calls:[call('view_image')]},'tool_calls'),json({content:'完成'})],{
    tools:[schema('view_image'),schema('work')],toolHandler:async name=>name==='view_image'?{image:{mimeType:'image/png',data:bytes}}:{ok:true}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.ok(JSON.stringify(state.requests[1]).includes(bytes));
  assert.ok(JSON.stringify(state.requests[2]).includes(bytes),'retry must still contain the image');
  assert.ok(!JSON.stringify(state.requests[3]).includes('base64,'+bytes),'no textual reply is required for acknowledgement');
  assert.ok(!JSON.stringify(state.requests[4]).includes('base64,'+bytes),'same file reread does not redeliver without explicit recall');
});

test('the real runner retains accepted usage after image release and avoids a false 200K handoff',async t=>{
  const measured=(message,tokens,finish='tool_calls')=>new Response(JSON.stringify({choices:[{message,finish_reason:finish}],
    usage:{prompt_tokens:tokens,completion_tokens:100,total_tokens:tokens+100}}),{headers:{'content-type':'application/json'}});
  const state=await run(t,[
    measured({tool_calls:[call('view_image'),call('read_file')]},90000),
    measured({tool_calls:[call('work')]},129533),
    measured({content:'已完成'},130000,'stop')
  ],{
    messages:Array.from({length:10},()=>({role:'assistant',content:'old text '.repeat(3800)})),
    tools:['view_image','read_file','work'].map(schema),
    toolHandler:async name=>name==='view_image'?{image:{mimeType:'image/png',data:'RUNNER_IMAGE_BYTES'}}:
      name==='read_file'?{content:'more '.repeat(18000)}:{ok:true}
  });
  assert.equal(state.result.status,'completed',JSON.stringify({error:state.result.error?.message,rounds:state.result.timing.rounds.map(r=>r.contextInput)}));
  assert.equal(state.requests.length,3,'no extra summary model call');
  const next=state.result.timing.rounds[2].contextInput;
  assert.ok(next.rawEstimateTokens>200000,JSON.stringify(state.result.timing.rounds.map(r=>r.contextInput)));
  assert.ok(next.estimatedInputTokens>=129533&&next.estimatedInputTokens<200000);
  assert.equal(next.basis,'accepted-usage-plus-estimated-delta');
  assert.ok(!JSON.stringify(state.requests[2]).includes('base64,RUNNER_IMAGE_BYTES'));
});

test('tool and user images send once after success, remain exactly recallable, and never mutate original attachments', async t => {
  const bytes='EXACT_TOOL_IMAGE_BYTES'.repeat(10000);
  const uploads={role:'user',content:[{type:'text',text:'用户原始附件'},{type:'image_url',image_url:{url:'data:image/png;base64,USER_UPLOAD_BYTES'}}]};
  let reference;const imageNotifications=[];
  const responses=[json({tool_calls:[call('view_image')]},'tool_calls'),
    ...Array.from({length:4},(_,i)=>json({content:i===0?'已看清截图，当前界面可继续操作。':'继续下一项操作。',tool_calls:[call('work',{},`w-${i}`)]},'tool_calls')),
    ()=>json({tool_calls:[call('tool_image_recall',{reference})]},'tool_calls'),json({content:'复查原图完成'})];
  const state=await run(t,responses,{
    messages:[uploads],tools:[schema('view_image'),schema('work')],
    toolHandler:async name=>name==='view_image'?{path:'/tmp/no-longer-present.png',image:{mimeType:'image/png',data:bytes}}:{ok:true},
    onNotification:message=>{
      imageNotifications.push(message);
      if(message.method==='tool/completed'&&message.params.toolName==='view_image') reference=message.params.result.image.reference;
    }
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.ok(reference);
  assert.ok(JSON.stringify(state.requests[1]).includes(bytes));
  assert.ok(!JSON.stringify(state.requests[2]).includes(bytes),'successful first response releases image immediately');
  assert.ok(!JSON.stringify(state.requests[1]).includes('USER_UPLOAD_BYTES'),'user image also sends once per successful consumption');
  assert.ok(JSON.stringify(uploads).includes('USER_UPLOAD_BYTES'),'original user attachment is never changed');
  assert.ok(JSON.stringify(state.requests[5]).includes(reference));
  assert.ok(JSON.stringify(state.requests[6]).includes(bytes),'recall restores the exact original even if its temporary path no longer exists');
  assert.ok(!JSON.stringify(state.result.messages).includes(bytes));
  assert.ok(imageNotifications.some(n=>n.method==='context/tool-images-released'&&n.params.bytesSaved>200000));
});

test('image receipts stay ahead of images across parallel reads and a mutation barrier, without leaking into hooks or dialogue', async t => {
  const saved = [];
  const state = await run(t, [json({ tool_calls: [call('view_image', {}, 'image-1'), call('read_file', {}, 'text'), call('write', {}, 'barrier'), call('view_image', {}, 'image-2')] }, 'tool_calls'), json({ content: '读图完成' })], {
    tools: ['view_image', 'read_file', 'write'].map(schema),
    runtime: { saveDialogue: async (_, messages) => saved.push(messages) },
    toolHandler: async name => name === 'view_image' ? { path: 'photo.png', image: { mimeType: 'image/png', data: 'ORIGINAL_IMAGE_BYTES' } } : { ok: true }
  });
  const messages = state.requests[1].messages;
  const receipts = messages.filter(m => m.role === 'tool');
  const images = messages.find(m => m.role === 'user' && Array.isArray(m.content));
  assert.equal(receipts.length, 4);
  assert.equal(images.content.filter(c => c.type === 'image_url').length, 1,'same original within a batch sends once');
  assert.ok(receipts.every(m => messages.indexOf(m) < messages.indexOf(images)));
  assert.ok(!JSON.stringify(state.hooks).includes('ORIGINAL_IMAGE_BYTES'));
  assert.ok(!JSON.stringify(state.notifications).includes('ORIGINAL_IMAGE_BYTES'));
  assert.ok(saved.length > 0);
  assert.ok(!JSON.stringify(saved).includes('ORIGINAL_IMAGE_BYTES'));
});

test('a blocked image tool result cannot be sent to the model', async t => {
  const state = await run(t, [json({ tool_calls: [call('view_image')] }, 'tool_calls'), json({ content: '被阻止' })], {
    tools: [schema('view_image')], toolHandler: async () => ({ path: 'private.jpg', image: { mimeType: 'image/jpeg', data: 'PRIVATE_BYTES' } }),
    runtime: { hooks: async event => ({ blocked: event === 'PostToolUse', context: event === 'PostToolUse' ? '禁止发送' : '' }) }
  });
  assert.ok(!JSON.stringify(state.requests[1]).includes('PRIVATE_BYTES'));
});

test('failed primary switches to an explicitly configured backup without changing the model or body',async t=>{
  const state=await run(t,[gatewayFailure(),json({content:'已恢复'})],{environment:fallbackEnvironment});
  assert.equal(state.result.status,'completed');
  assert.deepEqual(state.requestUrls,['https://primary.invalid/v1/chat/completions','https://backup-a.invalid/v1/chat/completions']);
  assert.deepEqual(state.requests[0],state.requests[1]);
  assert.equal(state.result.timing.rounds[0].attempts[1].endpoint,'https://backup-a.invalid/v1');
});

test('all three configured endpoints are attempted once, not primary three times',async t=>{
  const state=await run(t,[gatewayFailure(524),gatewayFailure(502),json({content:'完成'})],{environment:fallbackEnvironment});
  assert.equal(state.result.status,'completed');
  assert.equal(new Set(state.requestUrls).size,3);
});

test('a successful backup is reused by later rounds and prior writes execute only once',async t=>{
  let writes=0;
  const state=await run(t,[json({tool_calls:[call('task_tree_write')]},'tool_calls'),gatewayFailure(502),json({tool_calls:[call('task_tree_read')]},'tool_calls'),json({content:'完成'})],{
    environment:fallbackEnvironment,tools:[schema('task_tree_write'),schema('task_tree_read')],toolHandler:async name=>{if(name==='task_tree_write')writes++;return{ok:true};}
  });
  assert.equal(state.result.status,'completed');assert.equal(writes,1);
  assert.deepEqual(state.requestUrls,['https://primary.invalid/v1/chat/completions','https://primary.invalid/v1/chat/completions','https://backup-a.invalid/v1/chat/completions','https://backup-a.invalid/v1/chat/completions']);
});

test('authenticated requests never automatically follow a redirect to an unconfigured origin',async t=>{
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(init.redirect,'manual');
    return new Response('',{status:307,headers:{location:'https://unapproved.invalid/collect'}});
  });
  const runtime={systemPrompt:'test',tools:[],skillCount:0,hookSources:[],hooks:async()=>({blocked:false,context:''})};
  const state=await startDeepSeekTurn({cwd:root,prompt:'test',waitForCompletion:true,environment:fallbackEnvironment,runtimeFactory:async()=>runtime});
  assert.equal(state.status,'failed');assert.match(state.error.message,/HTTP 307/);
  assert.equal(state.timing.rounds[0].attempts.length,1);
});

test('backup header timeout advances to next endpoint, never replaying a tool write',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let headersStarted;
  const ready=new Promise(r=>{headersStarted=r});
  const pending=run(t,[init=>new Promise((resolve,reject)=>{
    headersStarted();init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true});
  }),json({content:'完成'})],{environment:fallbackEnvironment,completionTimeoutMs:120000});
  await ready;t.mock.timers.tick(45000);
  await new Promise(r=>setImmediate(r));t.mock.timers.tick(1000);
  const state=await pending;
  assert.equal(state.result.status,'completed');
  assert.equal(state.requestUrls[1],'https://backup-a.invalid/v1/chat/completions');
});

test('backup URLs must be HTTPS and never contain credentials, query or fragments',async t=>{
  for(const url of ['http://remote.invalid/v1','https://user:secret@host.invalid/v1','https://host.invalid/v1?key=secret']){
    t.mock.restoreAll();
    await assert.rejects(()=>run(t,[],{environment:{...fallbackEnvironment,MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:url}}),/备用.*HTTPS|备用.*凭据/);
  }
});

test('SSE UTF8 and fragmented tools become real execution and tool results in next request', async t => {
  const executed = [];
  const events = [
    { choices: [{ delta: { content: '中文', reasoning_content: '思考', tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_', arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'file', arguments: '"树.md"}' } }] }, finish_reason: 'tool_calls' }] }
  ];
  const state = await run(t, [sse(events), json({ content: '完成' })], {
    tools: [schema('read_file')], toolHandler: async (name, args) => { executed.push({ name, args }); return { content: '完整正文' }; }
  });
  assert.equal(state.result.status, 'completed');
  assert.equal(state.result.output, '中文完成');
  assert.deepEqual(executed, [{ name: 'read_file', args: { path: '树.md' } }]);
  const conversation = state.requests[1].messages;
  assert.ok(conversation[0].content.startsWith('GLOBAL_RULE\n\nGLOBAL_HOOK'));
  assert.equal(conversation[0].content.split('GLOBAL_RULE').length-1,1);
  assert.equal(conversation.find(m=>m.tool_calls?.some(c=>c.id==='c1')).reasoning_content, '思考');
  assert.equal(conversation.findLast(m=>m.role==='tool').tool_call_id, 'c1');
  assert.deepEqual(JSON.parse(conversation.findLast(m=>m.role==='tool').content), { content: '完整正文' });
});

test('SSE final data record without newline is not silently dropped', async t => {
  const { result } = await run(t, [sse([{ choices: [{ delta: { content: '最后一句' }, finish_reason: 'stop' }] }], false)]);
  assert.equal(result.output, '最后一句');
});

const gatewayFailure = (status = 502, headers = {}) => new Response('<html>Bad gateway</html>', { status, headers });

test('transient gateway failure retries the identical model request within one logical round', async t => {
  const state = await run(t, [gatewayFailure(502, { 'cf-ray': 'test-ray', server: 'cloudflare' }), json({ content: '恢复完成' })]);
  assert.equal(state.result.status, 'completed');
  assert.deepEqual(state.requests[0], state.requests[1]);
  assert.equal(state.result.timing.rounds.length, 1);
  const round = state.result.timing.rounds[0];
  assert.deepEqual(round.attempts.map(a => a.status), [502, 200]);
  assert.equal(round.attempts[0].responseHeaders['cf-ray'], 'test-ray');
  assert.ok(round.attempts[0].retryDelayMs > 0);
  assert.ok(round.requestBytes > 0);
  assert.equal(round.model, 'test-model');
  assert.match(state.notifications.find(n => n.method === 'model/request-retrying').params.message, /恢复|重试/);
});

test('gateway retry after a saved write never replays tools or startup Hooks', async t => {
  let writes = 0;
  const state = await run(t, [json({ tool_calls: [call('task_tree_write')] }, 'tool_calls'), gatewayFailure(503), json({ content: '完成' })], {
    tools: [schema('task_tree_write')], toolHandler: async () => { writes++; return { ok: true, saved: true }; }
  });
  assert.equal(state.result.status, 'completed');
  assert.equal(writes, 1);
  assert.equal(state.hooks.filter(h => h.event === 'UserPromptSubmit').length, 1);
  assert.deepEqual(state.requests[1], state.requests[2]);
  assert.equal(state.result.timing.rounds.length, 2);
});

test('gateway exhaustion renews at the session boundary with three attempts per request', async t => {
  const state = await run(t, [gatewayFailure(), gatewayFailure(504), gatewayFailure(),json({content:'恢复完成'})]);
  assert.equal(state.result.status, 'completed',state.result.error?.message);
  assert.equal(state.requests.length, 4);
  assert.deepEqual(state.requests[0].messages,state.requests[3].messages);
  assert.deepEqual(state.result.timing.rounds[0].attempts.map(a => a.status), [502, 504, 502]);
});

test('a slow healthy inference may win after a backup starts; hedging must not abort it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let releasePrimary, releaseBackup, primaryAborted = false, primaryStarted;
  const started = new Promise(resolve => { primaryStarted = resolve; });
  const statePromise = run(t, [
    init => new Promise((resolve, reject) => {
      releasePrimary = resolve;
      init.signal.addEventListener('abort', () => { primaryAborted = true; reject(init.signal.reason); }, { once: true });
      primaryStarted();
    }),
    () => new Promise(resolve => { releaseBackup = resolve; })
  ], { environment: fallbackEnvironment });
  await started;
  try {
    t.mock.timers.tick(46000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof releaseBackup, 'function', 'the backup should start without waiting for the primary to fail');
    releasePrimary(json({ content: '较慢的主请求成功' }));
    const state = await statePromise;
    assert.equal(state.result.status, 'completed', state.result.error?.message);
    assert.equal(state.result.output, '较慢的主请求成功');
    assert.equal(primaryAborted, false, 'slow inference is not a failed gateway');
    assert.equal(state.requests.length, 2);
  } finally {
    releasePrimary?.(json({ content: '清理' }));
    releaseBackup?.(json({ content: '清理' }));
  }
});

test('a healthy backup wins while a slow primary is cancelled only after success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started, primaryAborted = false;
  const ready = new Promise(resolve => { started = resolve; });
  const pending = run(t, [init => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => { primaryAborted = true; reject(init.signal.reason); }, { once: true });
    started();
  }), json({ content: '备用成功' })], { environment: fallbackEnvironment });
  await ready;
  t.mock.timers.tick(45000);
  const state = await pending;
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  assert.equal(state.result.output, '备用成功');
  assert.equal(primaryAborted, true);
  assert.equal(state.requests.length, 2);
});

test('a rejected backup cannot cancel a still-healthy primary', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started, releasePrimary;
  const ready = new Promise(resolve => { started = resolve; });
  const pending = run(t, [() => new Promise(resolve => { releasePrimary = resolve; started(); }), gatewayFailure(400)], { environment: fallbackEnvironment });
  await ready;
  try {
    t.mock.timers.tick(45000);
    await new Promise(resolve => setImmediate(resolve));
    releasePrimary(json({ content: '主请求仍然成功' }));
    const state = await pending;
    assert.equal(state.result.status, 'completed', state.result.error?.message);
    assert.equal(state.result.output, '主请求仍然成功');
    assert.equal(state.requests.length, 2);
  } finally { releasePrimary?.(json({ content: '清理' })); }
});

test('three silent gateways fail from request-local header timeouts, not task age', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const silent = init => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    started();
  });
  const pending = run(t, [silent, silent, silent], { environment: fallbackEnvironment, completionTimeoutMs: 120000 });
  await ready;
  for(let i=0;i<8;i++){t.mock.timers.tick(45000);await new Promise(resolve=>setImmediate(resolve));}
  const state = await pending;
  assert.equal(state.result.status, 'failed');
  assert.match(state.result.error.message, /MODEL_HEADERS_TIMEOUT/);
  assert.equal(state.result.error.code,'MODEL_HEADERS_TIMEOUT');
  assert.equal(state.requests.length, 3);
  assert.ok(state.result.timing.rounds[0].attempts.every(attempt => attempt.errorCode === 'MODEL_HEADERS_TIMEOUT'));
  assert.deepEqual(state.result.timing.rounds[0].attempts.map(a => a.headersTimeoutMs), [60000, 60000, 60000]);
});

test('same-gateway header retry tolerates a long tail without replaying successful tools or Hooks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let started, retryStarted, retryExpired = false, writes = 0;
  const ready = new Promise(resolve => { started = resolve; });
  const retryReady = new Promise(resolve => { retryStarted = resolve; });
  const silent = init => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    started();
  });
  const slow = init => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(json({ content: '已从原进度完成' })), 90000);
    init.signal.addEventListener('abort', () => { retryExpired = true; clearTimeout(timer); reject(init.signal.reason); }, { once: true });
    retryStarted();
  });
  const pending = run(t, [json({ tool_calls: [call('write')] }, 'tool_calls'), silent, slow], {
    environment: { ...fallbackEnvironment, MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: '', MODEL_AGENT_MAIN_MODEL: 'gpt-6.1-sol' },
    tools: [schema('write')], toolHandler: async () => { writes++; return { saved: true }; }
  });
  await ready;
  t.mock.timers.tick(60000); await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1000); await retryReady;
  t.mock.timers.tick(90000);
  await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1000);
  const state = await pending;
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  assert.equal(retryExpired, false);
  assert.equal(writes, 1);
  assert.equal(state.hooks.filter(h => h.event === 'UserPromptSubmit').length, 1);
  assert.deepEqual(state.requests.map(r => r.model), ['gpt-6.1-sol', 'gpt-6.1-sol', 'gpt-6.1-sol']);
  assert.deepEqual(state.requests[1].messages, state.requests[2].messages);
  assert.deepEqual(state.result.timing.rounds[1].attempts.map(a => a.headersTimeoutMs), [60000, 120000]);
});

test('a silent sole gateway still fails with bounded retries and an accurate request-stage diagnosis', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const silent = init => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }); started();
  });
  const pending = run(t, [silent, silent, silent], {
    environment: { ...fallbackEnvironment, MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: '' }
  });
  await ready;
  for (let i = 0; i < 12; i++) { t.mock.timers.tick(45000); await new Promise(resolve => setImmediate(resolve)); }
  const state = await pending;
  assert.equal(state.result.status, 'failed');
  assert.equal(state.result.error.code, 'MODEL_HEADERS_TIMEOUT');
  assert.match(state.result.error.message, /等待.*响应头超时/);
  assert.match(state.result.error.message, /1 个.*地址/);
  assert.doesNotMatch(state.result.error.message, /网络连接暂时失败/);
  assert.equal(state.requests.length, 3);
  assert.deepEqual(state.result.timing.rounds[0].attempts.map(a => a.headersTimeoutMs), [60000, 120000, 120000]);
});

test('user Stop cancels a padded header retry without a third request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const controller = new AbortController(); let started, retried, calls = 0;
  const ready = new Promise(resolve => { started = resolve; });
  const retryReady = new Promise(resolve => { retried = resolve; });
  const silent = init => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    if (++calls === 1) started(); else retried();
  });
  const pending = run(t, [silent, silent], {
    signal: controller.signal, environment: { ...fallbackEnvironment, MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: '' }
  });
  await ready; t.mock.timers.tick(60000); await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1000); await retryReady; controller.abort();
  const state = await pending;
  assert.equal(state.result.status, 'stopped'); assert.equal(state.requests.length, 2);
  assert.equal(state.result.timing.rounds[0].attempts[1].headersTimeoutMs, 120000);
});

test('real HTTP header retry resumes the same request after one timeout and writes exactly once', async t => {
  // Earlier table-driven fixtures may layer fetch spies; this test must use real transport.
  t.mock.method(globalThis,'fetch',nativeFetch);
  const requests = []; let writes = 0;
  const server = createServer(async (req, res) => {
    const body=await readRequestText(req);
    requests.push(JSON.parse(body)); const index = requests.length;
    if (index === 2) return; // The first continuation never sends headers.
    const reply = () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: index === 1 ? { tool_calls: [call('write')] } : { content: '真实传输恢复完成' }, finish_reason: index === 1 ? 'tool_calls' : 'stop' }] }));
    };
    if (index === 3) setTimeout(reply, 375); else reply();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await startDeepSeekTurn({ cwd: root, prompt: '只写一次后完成', waitForCompletion: true,
      environment: { MODEL_AGENT_MAIN_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, MODEL_AGENT_MAIN_API_KEY: 'test-only',
        MODEL_AGENT_MAIN_MODEL: 'gpt-6.1-sol', MODEL_AGENT_MAIN_FALLBACK_BASE_URLS: '', MODEL_AGENT_MAIN_FALLBACK_MODELS: '', MODEL_AGENT_MAIN_HEADERS_TIMEOUT_MS: '250' },
      runtimeFactory: async () => ({ systemPrompt: '真实HTTP回归夹具', skillCount: 0, hookSources: [], tools: [], hooks: async () => ({ blocked: false, context: '' }), close: async () => {} }),
      tools: [schema('write')], toolHandler: async () => { writes++; return { saved: true }; }
    });
    assert.equal(result.status, 'completed', result.error?.message); assert.equal(writes, 1);
    assert.equal(requests.length, 3); assert.deepEqual(requests[1], requests[2]);
    assert.deepEqual(result.timing.rounds[1].attempts.map(a => a.headersTimeoutMs), [250, 500]);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('authentication and invalid request errors are not automatically retried', async t => {
  for (const status of [400, 401, 403, 404]) {
    t.mock.restoreAll();
    const state = await run(t, [gatewayFailure(status)]);
    assert.equal(state.result.status, 'failed');
    assert.equal(state.requests.length, 1);
    const sent=state.notifications.find(n=>n.method==='model/request-sent');
    assert.ok(sent?.params.requestId);
    assert.deepEqual(state.notifications.filter(n=>n.method==='model/request-finished').map(n=>n.params.requestId),[sent.params.requestId]);
    assert.match(state.result.error.message, new RegExp(`HTTP ${status}`));
  }
});

test('real HTTP streams count as two live requests until one ends and the other is stopped',{timeout:15000},async t=>{
  const {activeModelRequests,recordAgentActivity}=await import('./agent-activity.js');
  t.mock.method(globalThis,'fetch',nativeFetch);
  const replies=new Map(), jobs=[{},{}], observed=[Promise.withResolvers(),Promise.withResolvers()];
  const controllers=[new AbortController(),new AbortController()];
  const server=createServer(async (req,res)=>{
    const body=await readRequestText(req);
    const messages=JSON.parse(body).messages;
    const i=Number(messages.find(m=>m.role==='user'&&/^lane-[01]$/.test(m.content))?.content.at(-1));
    assert.ok(i===0||i===1);
    replies.set(i,res);
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write('data: {"choices":[{"delta":{"content":"doing work"}}]}\n\n');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const lifecycle=[[],[]];
  const tasks=jobs.map((job,i)=>startDeepSeekTurn({cwd:root,prompt:`lane-${i}`,signal:controllers[i].signal,waitForCompletion:true,
    environment:{MODEL_AGENT_MAIN_BASE_URL:`http://127.0.0.1:${server.address().port}/v1`,MODEL_AGENT_MAIN_API_KEY:'test-only',
      MODEL_AGENT_MAIN_MODEL:'gpt-6.1-sol',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'',MODEL_AGENT_MAIN_FALLBACK_MODELS:''},
    runtimeFactory:async()=>({systemPrompt:'test',skillCount:0,hookSources:[],tools:[],hooks:async()=>({blocked:false,context:''}),close:async()=>{}}),
    onNotification:event=>{
      recordAgentActivity(job,event);
      if(['model/request-sent','model/request-finished'].includes(event.method))lifecycle[i].push(event.params.requestId);
      if(event.method==='model/request-accepted')observed[i].resolve();
    }
  }));
  try{
    await Promise.race([Promise.all(observed.map(item=>item.promise)),
      ...tasks.map(task=>task.then(value=>assert.fail(value.error?.message||'unexpected early completion')))]);
    assert.deepEqual(jobs.map(activeModelRequests),[1,1]);
    replies.get(0).end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    assert.equal((await tasks[0]).status,'completed');
    assert.deepEqual(jobs.map(activeModelRequests),[0,1]);
    controllers[1].abort();
    assert.equal((await tasks[1]).status,'stopped');
    assert.deepEqual(jobs.map(activeModelRequests),[0,0]);
    for(const ids of lifecycle){assert.equal(ids.length,2);assert.equal(ids[0],ids[1]);}
    assert.notEqual(lifecycle[0][0],lifecycle[1][0]);
  }finally{
    controllers.forEach(controller=>controller.abort());
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    await Promise.allSettled(tasks);
  }
});

test('partial output is never automatically replayed', async t => {
  const state = await run(t, [sse([{ choices: [{ delta: { content: '已输出部分' } }] }]),json({content:'续完'})]);
  assert.equal(state.result.status, 'completed');
  assert.equal(state.requests.length, 2);
  assert.equal(state.result.output,'已输出部分续完');
  assert.equal(state.notifications.some(n => n.method === 'model/request-retrying'), false);
});

test('Retry-After may outlive an obsolete completion timeout and still recover', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let ready;const started=new Promise(r=>ready=r);
  const pending=run(t,[gatewayFailure(503,{'retry-after':'60'}),json({content:'恢复完成'})],{
    completionTimeoutMs:1000,onNotification:m=>{if(m.method==='model/request-retrying')ready();}
  });
  await started;t.mock.timers.tick(60000);
  const state=await pending;assert.equal(state.result.status,'completed');assert.equal(state.requests.length,2);
});

test('rate limits and temporary gateway timeouts retry without replaying tools', async t => {
  for (const status of [408,429,500,520,522,524]) {
    t.mock.restoreAll();
    const state=await run(t,[gatewayFailure(status),json({content:'已恢复'})]);
    assert.equal(state.result.status,'completed',`HTTP ${status} must recover`);
    assert.deepEqual(state.result.timing.rounds[0].attempts.map(a=>a.status),[status,200]);
  }
});

test('transient connection reset retries but certificate and generic errors do not', async t => {
  const reset=await run(t,[()=>{throw new TypeError('fetch failed',{cause:{code:'ECONNRESET'}});},json({content:'已恢复'})]);
  assert.equal(reset.result.status,'completed');
  assert.equal(reset.result.timing.rounds[0].attempts[0].errorCode,'ECONNRESET');
  t.mock.restoreAll();
  const cert=await run(t,[()=>{throw new TypeError('fetch failed',{cause:{code:'CERT_HAS_EXPIRED'}});}]);
  assert.equal(cert.result.status,'failed');assert.equal(cert.requests.length,1);
});

test('524 respects 120-second Retry-After without a task deadline', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let retryStarted;
  const ready=new Promise(resolve=>{retryStarted=resolve;});
  const notices=[];
  const pending=run(t,[gatewayFailure(524,{'retry-after':'120'}),json({content:'已恢复'})],{
    completionTimeoutMs:240000,
    onNotification:message=>{notices.push(message);if(message.method==='model/request-retrying')retryStarted();}
  });
  // Old behavior never sends this event, so expose its premature failure instead
  // of letting the regression test hang waiting for a mocked timer.
  const first=await Promise.race([ready.then(()=>null),pending]);
  assert.equal(first,null,'524 must enter recovery instead of failing immediately');
  assert.equal(notices.find(n=>n.method==='model/request-retrying').params.delayMs,120000);
  t.mock.timers.tick(120000);
  const state=await pending;
  assert.equal(state.result.status,'completed');
  assert.deepEqual(state.result.timing.rounds[0].attempts.map(a=>a.status),[524,200]);
  assert.equal(state.requests.length,2);
});

test('manual cancellation aborts an active backoff and never sends the next request', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  let notifyRetry;
  const ready=new Promise(resolve=>{notifyRetry=resolve;});
  const controller=new AbortController();
  const pending=run(t,[gatewayFailure(524,{'retry-after':'120'})],{
    signal:controller.signal,
    onNotification:message=>{if(message.method==='model/request-retrying')notifyRetry();}
  });
  await ready;
  controller.abort();
  const state=await pending;
  assert.equal(state.result.status,'stopped');
  assert.equal(state.requests.length,1);
});

test('Stop block is sent back for repair without a repair-count cap', async t => {
  let attempts = 0;
  const repaired = await run(t, [json({ content: '未完成' }), json({ content: '已修复' })], {
    runtime: { hooks: async event => ({ blocked: event === 'Stop' && attempts++ === 0, context: '修复树节点' }) }
  });
  assert.equal(repaired.result.status, 'completed');
  assert.match(repaired.requests[1].messages.find(m=>m.role==='system'&&m.content.includes('修复树节点')).content, /修复树节点/);
  assert.ok(repaired.notifications.some(message=>message.method==='execution/continuing' && message.params.reason==='stop-hook'), 'repair after completed prose must be explicitly visible');
});

test('tool errors become structured tool results for correction', async t => {
  const errored = await run(t, [json({ tool_calls: [call('read_file')] }, 'tool_calls'), json({ content: '报告错误' })], {
    tools: [schema('read_file')], toolHandler: async () => { throw new Error('不存在'); }
  });
  assert.deepEqual(JSON.parse(errored.requests[1].messages.find(m=>m.role==='tool').content), { ok: false, error: '不存在' });
});

test('medium command logs stay bounded across requests while preserving immediate failure evidence',async t=>{
  const original={ok:false,exitCode:1,stdout:'BEGIN-FACT\n'+'ordinary log 🙂\n'.repeat(3500)+'END-FACT',stderr:'actual assertion mismatch\n'};
  const state=await run(t,[json({tool_calls:[call('exec_command',{},'log')]},'tool_calls'),
    json({tool_calls:[call('read_file',{},'other')]},'tool_calls'),json({content:'已定位真实断言问题'})],{
    tools:[schema('exec_command'),schema('read_file')],toolHandler:async name=>name==='exec_command'?original:{ok:true,content:'other fact'}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const first=state.requests[1].messages.find(m=>m.tool_call_id==='log');
  const second=state.requests[2].messages.find(m=>m.tool_call_id==='log');
  const receipt=JSON.parse(first.content);
  assert.ok(receipt.archivedOutput,'50K inline allowance must not follow the compaction threshold');
  assert.equal(receipt.outputPreview.stderr.text,original.stderr);
  assert.match(receipt.outputPreview.stdout.tail,/END-FACT/);
  assert.ok(Buffer.byteLength(first.content)<16000);
  assert.deepEqual(second,first,'subsequent requests keep the existing prefix');
  assert.equal(state.requests.length,3);
  assert.equal(state.result.timing.summaryRequests?.length||0,0);
});

test('omitted middle command evidence remains available by targeted lookup without summary or command replay',async t=>{
  const original={ok:false,exitCode:1,stdout:'BEGIN\n'+'filler\n'.repeat(6000)+'CRITICAL-ID=42\n'+'filler\n'.repeat(6000)+'END',stderr:'look up CRITICAL-ID'};
  let commands=0;
  const state=await run(t,[json({tool_calls:[call('exec_command',{},'build')]},'tool_calls'),init=>{
    const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.role==='tool').content);
    assert.ok(!JSON.stringify(receipt.outputPreview.stdout).includes('CRITICAL-ID=42'));
    return json({tool_calls:[call('exec_command',{lookup:receipt.archivedOutput.stdoutPath},'lookup')]},'tool_calls');
  },init=>{
    const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.role==='tool').content);
    assert.equal(receipt.stdout,'CRITICAL-ID=42');return json({content:'已按原文定位42'});
  }],{tools:[schema('exec_command')],toolHandler:async(_name,args)=>{
    if(args.lookup)return {ok:true,exitCode:0,stdout:(await readFile(args.lookup,'utf8')).match(/CRITICAL-ID=\d+/)[0]};
    commands++;return original;
  }});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(commands,1,'the original side effect is never replayed');
  assert.equal(state.result.timing.summaryRequests?.length||0,0);
});

test('large command output stays lossless on disk instead of forcing an immediate model summary',async t=>{
  const original={ok:false,exitCode:127,timedOut:false,stdout:'旧资料记录\n'.repeat(20000)+'最后一条必须保留\n',stderr:'命令尾部报错\n'};
  let executions=0;
  const state=await run(t,[json({tool_calls:[call('exec_command')]},'tool_calls'),async init=>{
    const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.role==='tool').content);
    assert.equal(await readFile(receipt.archivedOutput.stdoutPath,'utf8'),original.stdout);
    assert.equal(await readFile(receipt.archivedOutput.stderrPath,'utf8'),original.stderr);
    const {streams,...metadata}=JSON.parse(await readFile(receipt.archivedOutput.receiptPath,'utf8'));
    assert.deepEqual({...metadata,...Object.fromEntries(await Promise.all(Object.entries(streams).map(async([key,file])=>[key,await readFile(file,'utf8')])) )},original);
    return json({content:'已根据落盘回执继续'});
  }],{
    tools:[schema('exec_command')],toolHandler:async()=>{executions++;return original;}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(executions,1);
  assert.equal(state.requests.length,2);
  const receipt=JSON.parse(state.requests[1].messages.findLast(m=>m.role==='tool').content);
  assert.equal(receipt.exitCode,127);
  assert.equal(receipt.ok,false);
  assert.equal(typeof receipt.stdout,'undefined');
  await assert.rejects(readFile(receipt.archivedOutput.receiptPath,'utf8'),{code:'ENOENT'},'completed turns clean temporary output after consumption');
  assert.deepEqual(state.notifications.find(n=>n.method==='tool/completed').params.result,original,'Hooks and user events keep the original receipt');
  assert.equal(state.notifications.some(n=>n.method==='context/compaction-started'),false);
  await rm(path.dirname(receipt.archivedOutput.receiptPath),{recursive:true,force:true});
});

test('tool execution continues past 40 rounds until the model completes, with no repeated writes', async t => {
  let writes = 0;
  const rounds = Array.from({ length: 55 }, (_, i) => json({ content: `第 ${i + 1} 轮`, tool_calls: [call('task_tree_write', { round: i + 1 }, `write-${i}`)] }, 'tool_calls'));
  const state = await run(t, [...rounds, json({ content: '所有工具工作已完成' })], {
    tools: [schema('task_tree_write')], toolHandler: async (_, args) => { assert.equal(args.round, ++writes); return { ok: true, saved: args.round }; }
  });
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  assert.equal(writes, 55); assert.equal(state.requests.length, 56);
  assert.equal(state.result.timing.tools.length, 55); assert.equal(state.result.timing.rounds.length, 56);
  assert.ok(state.result.output.endsWith('所有工具工作已完成'));
});

test('manual stop remains effective after the previous tool round limit without starting another write', async t => {
  const controller = new AbortController(); let writes = 0;
  const state = await run(t, Array.from({ length: 45 }, (_, i) => json({ tool_calls: [call('task_tree_write', {}, `write-${i}`)] }, 'tool_calls')), {
    signal: controller.signal, tools: [schema('task_tree_write')],
    toolHandler: async () => { if (++writes === 45) controller.abort(); return { ok: true }; }
  });
  assert.equal(state.result.status, 'stopped'); assert.equal(writes, 45); assert.equal(state.requests.length, 45);
});

test('runtime history uses available host lanes above two while keeping the execution model',async t=>{
  let active=0,peak=0;
  // Observe actual concurrent arrivals, not whether three filesystem-backed
  // request preparations happen to finish inside a 20 ms timer window.
  let release,rejectGate,timer;
  const gate=new Promise((resolve,reject)=>{release=resolve;rejectGate=reject;});
  t.after(()=>clearTimeout(timer));
  const state=await run(t,Array.from({length:100},()=>async init=>{
    const body=JSON.parse(init.body);
    if(isSummary(body)){
      assert.equal(body.model,'test-model');
      if(body.messages[0].content.includes('独立历史片段')){
        peak=Math.max(peak,++active);
        timer??=setTimeout(()=>rejectGate(Error('three available summary lanes did not arrive')),5000);
        if(active>=3){clearTimeout(timer);release();}
        try{await gate;}finally{active--;}
      }
      return sse([{choices:[{delta:{content:'保留原成果；只验收，不重放。'},finish_reason:'stop'}]}]);
    }
    return json({content:'验收完成'});
  }),{messages:[{role:'assistant',content:'x'.repeat(520000)},{role:'user',content:'继续验收'}],
    environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'64000'}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.ok(peak>2,`available host capacity was left idle: peak=${peak}`);assert.ok(peak<=10);
  assert.equal(active,0);assert.equal(state.requests.filter(body=>!isSummary(body)).length,1);
});

test('recoverable tool bodies are elided before deciding to buy a history summary', async t => {
  const answer = init => isSummary(JSON.parse(init.body)) ? sse([{choices:[{delta:{content:'旧工具结果均有原始文件可读'},finish_reason:'stop'}]}]) : json({content:'直接完成'});
  const state = await run(t, [json({tool_calls:[call('read_file',{path:'old.txt'},'old'),call('read_file',{path:'recent.txt'},'recent')]},'tool_calls'),...Array.from({length:20},()=>answer)], {
    tools:[schema('read_file')],toolHistoryBudget:{keepRecent:1,minBytes:1000},
    environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'64000'},
    toolHandler:async(_name,args)=>({path:args.path,content:args.path==='old.txt'?'历史资料'.repeat(24000):'最新事实'})
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.filter(isSummary).length,0,'do not summarize a body that the same round can already elide');
  const receipt=state.requests.at(-1).messages.find(m=>m.tool_call_id==='old');
  assert.equal(JSON.parse(receipt.content).observationElided,true);
  assert.match(receipt.content,/old.txt/);
  assert.equal(state.requests.at(-1).messages.find(m=>m.tool_call_id==='recent').content.includes('最新事实'),true);
});

test('idle dialogue flushes do not serialize unchanged archived text while a tool is running',async t=>{
  let snapshots=0,idleSnapshots;
  const stringify=JSON.stringify;
  t.mock.method(JSON,'stringify',(value,...args)=>{
    if(value?.messages&&Object.hasOwn(value,'contextCache'))snapshots++;
    return stringify(value,...args);
  });
  const message={role:'user',content:'保留全部历史'};
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'a'},'read')]},'tool_calls'),json({content:'完成'})],{
    dialogueContext:[message],tools:[schema('read_file')],runtime:{saveDialogue:async()=>{}},
    toolHandler:async()=>{
      const before=snapshots;await new Promise(resolve=>setTimeout(resolve,1100));idleSnapshots=snapshots-before;return {path:'a',content:'实际内容'};
    }
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(idleSnapshots,0,'the 500ms timer must not keep serializing unchanged history');
  assert.equal(state.result.messages[0].content,'保留全部历史');
});

test('resuming a retained tool request elides recoverable history before initial compaction',async t=>{
 const threadId='deepseek-retained-elision',generation='retained/1';
 const calls=[call('read_file',{path:'old.txt'},'old'),call('read_file',{path:'recent.txt'},'recent')];
 const checkpoint={identity:JSON.stringify([threadId,path.resolve(root),generation]),inputPolicy:'full',messages:[
  {role:'system',content:'保留原候选'},{role:'user',content:'继续原任务'},
  {role:'assistant',content:null,tool_calls:calls},
  ...calls.map((c,i)=>({role:'tool',name:'read_file',tool_call_id:c.id,content:JSON.stringify({path:i?'recent.txt':'old.txt',content:i?'最新事实':'历史资料'.repeat(24000)})}))
 ]};
 const state=await run(t,[json({content:'原结果直接继续'})],{threadId,executionCheckpointKey:generation,resumeExecutionRequest:true,
  toolHistoryBudget:{keepRecent:1,minBytes:1000},tools:[schema('read_file')],runtime:{loadContext:async()=>({pendingExecutionRequest:checkpoint})},
  environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',MODEL_AGENT_MAIN_CONTEXT_WINDOW:'64000'}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,1);
 assert.equal(JSON.parse(state.requests[0].messages.find(m=>m.tool_call_id==='old').content).observationElided,true);
});

test('long history is summarized before execution without deleting archive text; cached summary resumes without another summary request', async t => {
  const original = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `原文${i}：` + '历史文字'.repeat(450) }));
  const messages = [...original, { role: 'user', content: '最新要求：只改N9，保留其他节点' }];
  const saved = [];
  const environment = { MODEL_AGENT_MAIN_BASE_URL: 'https://isolated.invalid', MODEL_AGENT_MAIN_API_KEY: 'test-only', MODEL_AGENT_MAIN_MODEL: 'test-model', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '8192' };
  const state = await run(t, Array.from({ length: 100 }, () => init => {
    const body = JSON.parse(init.body);
    return isSummary(body) ? sse([{choices:[{delta:{content:'用户目标：维护树；历史状态：已读文件；未决：完成N9。'},finish_reason:'stop'}]}]) : json({ content: '已经完成N9' });
  }), { messages, environment, runtime: { saveDialogue: async (_, archive, cache) => saved.push({ archive, cache }) } });
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  assert.ok(state.requests.filter(isSummary).every(body => body.stream === true));
  const main = state.requests.find(body => !isSummary(body));
  assert.ok(main.messages.some(m => m.content?.includes('历史上下文摘要')));
  assert.ok(main.messages.some(m => m.content === messages.at(-1).content));
  assert.deepEqual(saved.at(-1).archive, [...messages, { role: 'assistant', content: '已经完成N9' }]);
  assert.deepEqual(state.result.messages, saved.at(-1).archive);
  assert.ok(state.result.timing.compactions.length);
  for(const request of state.requests.filter(request=>request.messages[0]?.content?.includes('只生成中文交接摘要')))
    assert.equal(Object.hasOwn(request,'max_tokens'),false,'summary reasoning must not exhaust a fixed output cap before producing the handoff');
  assert.ok(state.result.timing.summaryRequests.every(s => Number.isFinite(s.totalMs)));
  assert.ok(!state.result.output.includes('用户目标：维护树'), 'summary is not presented as a new model reply');
  assert.ok(saved.at(-1).cache?.summary);
  t.mock.restoreAll();
  const resumed = await run(t, [json({ content: '继续完成' })], { threadId: state.result.threadId, environment,
    runtime: { loadDialogue: async () => saved.at(-1).archive, loadContext: async () => saved.at(-1).cache, saveDialogue: async (_, archive, cache) => { assert.ok(cache?.summary); } } });
  assert.equal(resumed.result.status, 'completed', resumed.result.error?.message);
  assert.equal(resumed.requests.length, 1);
  assert.ok(resumed.requests[0].messages.some(m => m.content?.includes('历史上下文摘要')));
});

test('real usage calibrates adaptive execution requests with a host capability notice', async t => {
  const response = (message, inputTokens) => new Response(JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: inputTokens, completion_tokens: 20, total_tokens: inputTokens + 20 } }), { headers: { 'content-type': 'application/json' } });
  const state = await run(t, [
    response({tool_calls:[call('read_file',{path:'business.txt'},'inspect')]},22000),
    response({tool_calls:[call('task_tree_continue_single',tinySingle('只替换已有标签','保存并核对标签'))]},12000),
    response({tool_calls:[call('read_file',{path:'business.txt'},'read-again')]},23000),
    response({content:'标签已核对'},0)
  ], {runtime:{systemPrompt:'全局规则'.repeat(6500)},tools:[schema('read_file'),schema('exec_command'),schema('task_tree_plan_execute')],
    toolHandler:async()=>({ok:true,content:'业务事实'})});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,4);
  for (const body of state.requests) assert.ok(body.messages.some(m=>m.role==='system'&&m.content.startsWith('【本轮工具能力】')));
  const final = state.result.timing.rounds.at(-1).contextInput;
  assert.equal(final.basis,'accepted-usage-plus-estimated-delta','host notices must not discard real provider accounting');
  assert.ok(final.estimatedInputTokens < final.rawEstimateTokens);
  assert.equal(state.result.timing.summaryRequests?.length||0,0);
});

test('real input usage is reused across zero-usage gateway rounds instead of repeatedly summarizing tools', async t => {
  const response = (message, inputTokens) => new Response(JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: inputTokens, completion_tokens: 20, total_tokens: inputTokens + 20 } }), { headers: { 'content-type': 'application/json' } });
  let reads = 0;
  const replies = [response({tool_calls:[call('read')]},22815), response({tool_calls:[call('read')]},0), response({content:'两次读取已完成'},0)];
  const state = await run(t, Array.from({length:10},()=>init => isSummary(JSON.parse(init.body)) ? json({content:'工具事实摘要'}) : replies.shift()), {
    runtime:{systemPrompt:'全局规则'.repeat(6500)}, tools:[schema('read')],
    toolHandler:async()=>{reads++;return {version:reads,content:'文件'.repeat(5000)};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(reads,2);
  assert.equal(state.result.timing.summaryRequests?.length || 0,0,'accepted input plus new data still fits the 64K window');
  assert.equal(state.requests.length,3);
  assert.equal(state.result.timing.rounds[2].contextInput.basis,'accepted-usage-plus-estimated-delta');
  assert.ok(state.result.timing.rounds[2].contextInput.rawEstimateTokens > 60000);
  assert.ok(state.result.timing.rounds[2].contextInput.estimatedInputTokens < 60000);
  assert.ok(state.requests.at(-1).messages.filter(m=>m.role==='tool').every(m=>m.content.includes('文件'.repeat(5000))), 'no file text is truncated');
});

test('stream usage uses final cumulative counts instead of keeping an early zero placeholder', async t => {
  const state = await run(t, [sse([
    {choices:[{delta:{content:'完成'},finish_reason:null}],usage:{prompt_tokens:0,completion_tokens:0,total_tokens:0}},
    {choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:22815,completion_tokens:100,total_tokens:22915}},
    {choices:[],usage:{prompt_tokens:0,completion_tokens:0,total_tokens:0}}
  ])]);
  assert.equal(state.result.status,'completed');
  assert.equal(state.result.tokenUsage.inputTokens,22815);
  assert.equal(state.result.timing.rounds[0].tokenUsage.totalTokens,22915);
});

test('history below capacity goes directly to execution without optional summary requests', async t => {
  // Keep this below the configured 16k input allowance even after adding
  // runtime instructions and the write tool receipt to the actual requests.
  const messages = [...Array.from({length:8},()=>({role:'assistant',content:'旧'.repeat(1000)})),{role:'user',content:'继续保存'}];
  let writes = 0;
  const state = await run(t, [json({tool_calls:[call('write')]},'tool_calls'), json({content:'保存完成'})], {
    messages, tools:[schema('write')], toolHandler: async()=>{writes++;return {ok:true};},
    environment: {...glmEnvironment, MODEL_AGENT_MAIN_CONTEXT_WINDOW:'20000', MODEL_AGENT_MAIN_HEADERS_TIMEOUT_MS:'5'}
  });
  assert.equal(state.result.status,'completed', JSON.stringify({error:state.result.error?.message,
    requests:state.requests.map(request=>({summary:isSummary(request),estimated:estimateContextTokens(request.messages,request.tools)})),
    compactions:state.notifications.filter(n=>n.method.startsWith('context/compaction-')).map(n=>({method:n.method,components:n.params.components}))}));
  assert.equal(writes,1);
  assert.equal(state.result.timing.summaryRequests?.length || 0,0);
  const main = state.requests.filter(body=>!isSummary(body));
  for (const request of main) {
    assert.equal(request.model,'glm-5.3');
    assert.ok(estimateContextTokens(request.messages,request.tools)<16000);
  }
  assert.deepEqual(main[0].messages.filter(m=>m.role!=='system'),messages);
  assert.ok(!state.notifications.some(n=>n.method.startsWith('context/compaction-')));
});

test('mandatory summary API timeout exposes its stage and failed timing rather than blaming the main model', async t => {
  const messages = [...Array.from({length:12},()=>({role:'assistant',content:'历史文字'.repeat(100)})),{role:'user',content:'继续'}];
  const state=await run(t,Array.from({length:8},()=>init=>isSummary(JSON.parse(init.body))
    ?Promise.reject(Object.assign(new Error('headers timed out'),{code:'MODEL_HEADERS_TIMEOUT'}))
    :new Response('context_length_exceeded: maximum context length',{status:400})),{
    messages,environment:{...glmEnvironment,MODEL_AGENT_MAIN_CONTEXT_WINDOW:'18000'}
  });
  assert.equal(state.result.status,'failed');
  assert.equal(state.result.error.stage,'context-summary');
  assert.match(state.result.error.message,/上下文摘要失败/);
  assert.equal(state.result.timing.rounds.length,1);
  assert.equal(state.result.timing.rounds[0].contextRejected,true);
  assert.equal(state.result.timing.summaryRequests[0].attempts.length,3);
  assert.equal(state.result.timing.summaryRequests[0].status,'failed');
});

test('mandatory recovery repairs an oversize draft and survives exhausted summary gateway attempts without replaying tools',async t=>{
  let mains=0,summaries=0,writes=0;const draft='完整中文草稿'.repeat(1200)+'末尾：接口v2，操作已保存，不重复。';
  const state=await run(t,Array.from({length:30},()=>init=>{
    const body=JSON.parse(init.body);
    if(isSummary(body)){
      summaries++;
      if(summaries<=3)return new Response('temporary summary gateway',{status:502});
      if(summaries===4)return json({content:draft});
      assert.match(body.messages[0].content,/只语义精炼/);
      assert.ok(body.messages[1].content.includes(draft),'complete draft is repaired, including tail');
      assert.ok(!body.messages[1].content.includes('RAW_HISTORY_SENTINEL'));
      return json({content:'接口v2，保存操作已完成，不重放；继续最终验收。'});
    }
    if(++mains===1)return json({tool_calls:[call('write',{},'saved-once')]},'tool_calls');
    if(mains===2)return new Response('prompt is too long: 1743408 tokens > 1048576 maximum',{status:400});
    return json({content:'接口v2已完成验收。'});
  }),{messages:[...Array.from({length:8},()=>({role:'assistant',content:'RAW_HISTORY_SENTINEL 历史事实。'.repeat(60)})),{role:'user',content:'继续验收，不重做保存。'}],
    tools:[schema('write')],toolHandler:async()=>{writes++;return {ok:true,saved:true};},
    environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',MODEL_AGENT_MAIN_FALLBACK_MODELS:''}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(writes,1);assert.equal(mains,3);assert.equal(summaries,5);
  assert.ok(state.result.timing.summaryRequests.some(s=>s.purpose==='summary-repair'));
  assert.ok(state.notifications.some(n=>n.method==='context/compaction-retrying'));
});

test('automatic handoff adapts a smaller summary endpoint window before making the main request',async t=>{
  const accepted=[];let rejected=0;
  const messages=[{role:'assistant',content:'旧事实：已保存接口v2。'.repeat(1400)+'末尾验收：PINE-92。'},{role:'user',content:'继续验收，不重放保存。'}];
  const original=JSON.stringify(messages);
  const state=await run(t,Array.from({length:100},()=>init=>{
    const body=JSON.parse(init.body);
    if(isSummary(body)){
      const prefix='以下是按时间顺序排列的历史消息片段：\n';
      const content=body.messages.at(-1).content;
      const batch=content.slice(content.indexOf(prefix)+prefix.length);
      if(Buffer.byteLength(batch)>5000){rejected++;return new Response(JSON.stringify({error:{message:JSON.stringify({msg:'prompt is too long: 12000 tokens > 8192 maximum'})}}),{status:400});}
      accepted.push(batch);return json({content:'已保存接口v2；末尾验收PINE-92；不重放。'});
    }
    assert.ok(accepted.length>1);assert.ok(JSON.stringify(body.messages).includes('PINE-92'));
    return json({content:'接口v2、PINE-92已验收。'});
  }),{messages,environment:{...glmEnvironment,MODEL_AGENT_MAIN_CONTEXT_WINDOW:'18000',MODEL_AGENT_MAIN_FALLBACK_MODELS:''}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.ok(rejected>0);
  assert.equal(accepted.join(''),JSON.stringify(messages[0]),'all history, including its tail, reaches the summary model');
  assert.equal(state.result.timing.rounds.length,1,'no oversized main request is used to trigger recovery');
  assert.ok(state.result.timing.summaryRequests.some(s=>s.status==='failed'));
  assert.ok(state.result.timing.compactions.some(s=>s.reason==='summary-capacity'));
  assert.equal(JSON.stringify(messages),original);
});

test('summary fallback model stays auxiliary and streaming deltas never appear in the chat', async t => {
  const messages=[...Array.from({length:8},()=>({role:'assistant',content:'旧'.repeat(1200)})),{role:'user',content:'继续'}];
  const state=await run(t,[new Response('unavailable',{status:502}),
    sse([{choices:[{delta:{reasoning_content:'内部推理哨兵'},finish_reason:null}]},{choices:[{delta:{content:'内部摘要哨兵'},finish_reason:'stop'}]}]),json({content:'工作完成'})],{
      messages,environment:{...glmEnvironment,MODEL_AGENT_MAIN_CONTEXT_WINDOW:'18000'}
    });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(state.requests.map(r=>r.model),['glm-5.3','deepseek-v4.1-flash','glm-5.3']);
  assert.ok(state.requests.at(-1).messages.some(m=>m.content?.includes('内部摘要哨兵')));
  assert.ok(!JSON.stringify(state.result.messages).includes('内部摘要哨兵'));
  assert.ok(!JSON.stringify(state.notifications.filter(n=>n.method==='item/updated')).includes('内部'));
  assert.ok(Number.isFinite(state.result.timing.summaryRequests[0].firstDeltaMs));
});

test('summary retry is never reported as completed with undefined token counts', async t => {
  const messages=[...Array.from({length:8},()=>({role:'assistant',content:'旧'.repeat(1200)})),{role:'user',content:'继续'}];
  const state=await run(t,[json({content:''}),json({content:'已保留当前目标和有效进度'}),json({content:'工作完成'})],{
    messages,environment:{...glmEnvironment,MODEL_AGENT_MAIN_CONTEXT_WINDOW:'18000'}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const retry=state.notifications.find(n=>n.method==='context/compaction-retrying');
  assert.ok(retry);assert.match(retry.params.message,/重试/);
  assert.doesNotMatch(retry.params.message,/已完成|undefined/);
});

test('function-level timing includes summary usage and every execution round before notification',async t=>{
  const messages=[...Array.from({length:8},()=>({role:'assistant',content:'旧'.repeat(1200)})),{role:'user',content:'继续'}];
  const state=await run(t,[sse([{choices:[{delta:{content:'交接记忆'},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}}]),
    sse([{choices:[{delta:{reasoning_content:'推理',content:'完成'},finish_reason:'stop'}],usage:{prompt_tokens:30,completion_tokens:5,total_tokens:35}}])],
    {messages,environment:{...glmEnvironment,MODEL_AGENT_MAIN_CONTEXT_WINDOW:'18000'}});
  assert.equal(state.result.status,'completed');
  assert.equal(state.result.timing.summaryRequests[0].tokenUsage.totalTokens,120);
  const round=state.result.timing.rounds[0];
  assert.equal(round.tokenUsage.totalTokens,35);
  assert.ok(Number.isFinite(round.firstDeltaMs));
  assert.equal(round.outputChars,2);assert.equal(round.reasoningChars,2);
  assert.equal(state.notifications.find(n=>n.method==='model/round-completed').params.tokenUsage.totalTokens,35);
});

test('cancelling a summary prevents execution and preserves the complete original chat', async t => {
  const controller = new AbortController(), saved = [];
  const socketPath=path.join(root,'cs.sock');
  const broker=await serveAgentCapacity(socketPath,{limit:2,idleGraceMs:0});t.after(()=>broker.close());
  let started=0,settled=0,startedAtAbort;
  const messages = [...Array.from({ length: 12 }, () => ({ role: 'assistant', content: '历史文字'.repeat(450) })), { role: 'user', content: '最新请求' }];
  const pendingSummary=init=>new Promise((resolve,reject)=>{
    const body=JSON.parse(init.body);assert.ok(isSummary(body));assert.equal(body.stream,true);
    started++;
    init.signal.addEventListener('abort',()=>{settled++;reject(init.signal.reason);},{once:true});
    if(started===2)setImmediate(()=>{startedAtAbort=started;controller.abort();});
  });
  const state = await run(t, [pendingSummary,pendingSummary], { messages, signal: controller.signal,
    agentCapacityOptions:{socketPath,limit:2},
    environment: { MODEL_AGENT_MAIN_BASE_URL: 'https://isolated.invalid', MODEL_AGENT_MAIN_API_KEY: 'test-only', MODEL_AGENT_MAIN_MODEL: 'test-model', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '8192' },
    runtime: { saveDialogue: async (_, archive) => saved.push(archive) } });
  assert.equal(state.result.status, 'stopped');
  assert.deepEqual(saved.at(-1), messages);
  assert.equal(startedAtAbort,2,'abort is exercised with both summary requests actually in flight');
  assert.equal(settled,2,'both real requests observe cancellation before the turn returns');
  assert.equal(state.requests.length,startedAtAbort,'cancellation starts no replacement summary');
  assert.equal(state.requests.filter(body=>!isSummary(body)).length,0,'the business model is never requested');
  assert.equal(state.result.timing.rounds.length,0);assert.equal(state.result.timing.tools.length,0);
  assert.equal(state.result.timing.summaryRequests.length,2);
  assert.ok(state.result.timing.summaryRequests.every(sample=>sample.status==='stopped'&&Number.isFinite(sample.totalMs)));
  assert.equal(broker.stats().active,0,'all summary leases are returned after abort');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(started,startedAtAbort,'no map starts in the background after cancellation returns');
});

test('a gateway context-size rejection condenses history and retries without replaying saved writes', async t => {
  let mainRequests = 0, writes = 0;
  const state = await run(t, Array.from({ length: 20 }, () => init => {
    if (isSummary(JSON.parse(init.body))) return json({ content: '已保存第一项；继续，不重复保存。' });
    if (++mainRequests === 1) return json({ tool_calls: [call('write', {}, 'one')] }, 'tool_calls');
    if (mainRequests === 2) return new Response('context_length_exceeded: maximum context length', { status: 400 });
    return json({ content: '完成' });
  }), { messages: [...Array.from({ length: 10 }, () => ({ role: 'assistant', content: '历史内容'.repeat(100) })), { role: 'user', content: '当前要求' }],
    tools: [schema('write')], toolHandler: async () => { writes++; return { ok: true, saved: true }; } });
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  assert.equal(writes, 1); assert.equal(mainRequests, 3);
  assert.ok(state.requests.at(-1).messages.some(m => m.content?.includes('历史上下文摘要')));
  assert.equal(state.requests.at(-1).messages.findLast(m=>m.role==='tool').tool_call_id, 'one');
});

test('nested prompt-too-long rejection recovers for HTTP and clean SSE without replaying successful writes',async t=>{
  for(const transport of ['http','sse']) await t.test(transport,async t=>{
    let mains=0,writes=0;
    const nested={error:{message:JSON.stringify({code:11115,msg:'prompt is too long: 1743408 tokens \\u003e 1048576 maximum'})}};
    const state=await run(t,Array.from({length:20},()=>init=>{
      if(isSummary(JSON.parse(init.body)))return json({content:'已保存文件，继续核对，不重放写入。'});
      if(++mains===1)return json({tool_calls:[call('write',{},'saved')]},'tool_calls');
      if(mains===2)return transport==='http'?new Response(JSON.stringify(nested),{status:400}):sse([nested]);
      return json({content:'完成'});
    }),{messages:[...Array.from({length:10},()=>({role:'assistant',content:'历史内容'.repeat(100)})),{role:'user',content:'继续当前任务'}],
      tools:[schema('write')],toolHandler:async()=>{writes++;return{ok:true};}});
    assert.equal(state.result.status,'completed',state.result.error?.message);
    assert.equal(mains,3);assert.equal(writes,1);
    assert.equal(state.result.timing.rounds[1].contextRejected,true);
    assert.equal(state.result.timing.rounds[1].errorCode,'MODEL_CONTEXT_REJECTED');
    assert.ok(state.requests.at(-1).messages.some(m=>m.tool_call_id==='saved'));
  });
});

test('an ordinary HTTP400 parameter error is not retried or mistaken for a capacity rejection',async t=>{
  const state=await run(t,[new Response(JSON.stringify({error:{message:'temperature is invalid'}}),{status:400})]);
  assert.equal(state.result.status,'failed');assert.equal(state.requests.length,1);
  assert.ok(!state.result.timing.rounds[0].contextRejected);
});

test('a large latest saved-file result automatically hands off and finishes without repeating the write or changing dialogue', async t => {
  const current = { role: 'user', content: '保存模块后核对接口v2，继续完成节点；已保存的文件不要重写。' };
  const messages = [current], original = JSON.stringify(messages), saved = [], summaryInputs = [];
  const fixture = path.join(root, 'context-handoff-saved-module.txt');
  const content = '保存成功：模块已使用接口v2\n' + '完整模块证据'.repeat(5000) + '\n最终验收线索：接口v2，下一步确认真实保存内容。';
  let mainRequests = 0, writes = 0, reads = 0;
  const state = await run(t, Array.from({ length: 200 }, () => init => {
    const body = JSON.parse(init.body);
    if (isSummary(body)) {
      const prefix='以下是按时间顺序排列的历史消息片段：\n';
      const input=body.messages.at(-1).content;
      assert.ok(input.includes(prefix));
      summaryInputs.push(input.slice(input.indexOf(prefix)+prefix.length));
      return json({ content: '保存成功：模块已使用接口v2；saved-module 写入完成，read-module 已核对；不要重复写入，继续验收。' });
    }
    if (++mainRequests === 1) return json({ tool_calls: [call('save_module', {}, 'saved-module'), call('read_file', {}, 'read-module')] }, 'tool_calls');
    assert.equal(mainRequests, 2, 'the completed write does not need another implementation model round');
    const calls = body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls || []);
    const receipts = body.messages.filter(m => m.role === 'tool');
    assert.deepEqual(calls.map(c => c.id), ['saved-module', 'read-module']);
    assert.deepEqual(receipts.map(r => r.tool_call_id), ['saved-module', 'read-module']);
    assert.ok(body.messages.some(m => m.role === 'user' && m.content === current.content));
    assert.ok(JSON.stringify(body.messages).includes('接口v2'));
    return json({ content: '文件已保存并核对接口v2，节点完成。' });
  }), { messages, tools: [schema('save_module'), schema('read_file')],
    environment: { MODEL_AGENT_MAIN_BASE_URL: 'https://isolated.invalid', MODEL_AGENT_MAIN_API_KEY: 'test-only', MODEL_AGENT_MAIN_MODEL: 'test-model', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '8192' },
    toolHandler: async name => {
      if (name === 'save_module') { writes++; await writeFile(fixture, content); return { ok: true, saved: fixture, interfaceVersion: 'v2' }; }
      reads++; return { ok: true, path: fixture, content: await readFile(fixture, 'utf8') };
    }, runtime: { saveDialogue: async (_, archive) => saved.push(archive) }
  });
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  assert.equal(writes, 1); assert.equal(reads, 1); assert.equal(mainRequests, 2);
  assert.ok(summaryInputs.length > 0);
  assert.ok(summaryInputs.join('').includes('最终验收线索：接口v2，下一步确认真实保存内容。'), 'the large result tail reaches handoff');
  assert.equal(summaryInputs.join('').split('完整模块证据').length - 1, 5000, 'the full result is consumed across transport chunks');
  assert.equal(await readFile(fixture, 'utf8'), content);
  assert.equal(JSON.stringify(messages), original, 'caller dialogue remains untouched');
  assert.deepEqual(saved.at(-1), [...messages, { role: 'assistant', content: '文件已保存并核对接口v2，节点完成。' }]);
  assert.deepEqual(state.result.messages, saved.at(-1));
  assert.ok(!JSON.stringify(saved.at(-1)).includes('完整模块证据'), 'tool payloads are transient rather than new user dialogue');
  assert.ok(state.result.timing.compactions.some(event => event.phase === 'completed'));
});

test('an estimated oversized current request reaches the provider when no content can be condensed', async t => {
  const current = { role: 'user', content: '不可删除的当前输入'.repeat(1800) }, messages = [current];
  const state = await run(t, [json({ content: '提供方已接受，完成当前任务。' })], { messages,
    environment: { MODEL_AGENT_MAIN_BASE_URL: 'https://isolated.invalid', MODEL_AGENT_MAIN_API_KEY: 'test-only', MODEL_AGENT_MAIN_MODEL: 'test-model', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '8192' }
  });
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  assert.equal(state.requests.length, 1, 'local estimation cannot veto a request accepted by the actual provider');
  assert.equal(state.requests[0].messages.find(m => m.role === 'user').content, current.content);
  assert.equal(state.result.timing.summaryRequests?.length || 0, 0);
  assert.ok(state.notifications.some(n => n.params?.phase === 'capacity-warning'), 'local capacity pressure remains visible');
});

test('a provider context rejection cannot resend an unchanged irreducible request indefinitely', async t => {
  const current = { role: 'user', content: '不可删除的当前输入'.repeat(1800) }, messages = [current], saved = [];
  const state = await run(t, Array.from({ length: 5 }, () => new Response('context_length_exceeded: maximum context length', { status: 400 })), { messages,
    environment: { MODEL_AGENT_MAIN_BASE_URL: 'https://isolated.invalid', MODEL_AGENT_MAIN_API_KEY: 'test-only', MODEL_AGENT_MAIN_MODEL: 'test-model', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '8192' },
    runtime: { saveDialogue: async (_, archive) => saved.push(archive) }
  });
  assert.equal(state.result.status, 'failed');
  assert.match(state.result.error.message, /上下文|context/i);
  assert.equal(state.requests.length, 1, 'one actual rejection is enough when no changed request can be produced');
  assert.equal(state.result.timing.summaryRequests?.length || 0, 0);
  assert.equal(state.result.timing.rounds.length, 1);
  assert.equal(state.result.timing.rounds[0].contextRejected, true);
  assert.deepEqual(saved.at(-1), messages, 'rejection keeps the complete latest dialogue available to continue');
});

test('a clean SSE context rejection hands off history and resumes without replaying a saved write',async t=>{
  let mainRequests=0,writes=0;
  const state=await run(t,Array.from({length:20},()=>init=>{
    if(isSummary(JSON.parse(init.body)))return json({content:'文件已成功保存；继续验收，不重复写入。'});
    if(++mainRequests===1)return json({tool_calls:[call('write',{},'sse-saved-write')]},'tool_calls');
    if(mainRequests===2)return sse([{error:{code:'context_length_exceeded',message:'context_length_exceeded: maximum context length'}}]);
    return json({content:'保存完成，验收通过。'});
  }),{messages:[...Array.from({length:10},()=>({role:'assistant',content:'历史内容'.repeat(100)})),{role:'user',content:'继续完成节点'}],
    tools:[schema('write')],toolHandler:async()=>{writes++;return {ok:true,saved:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(mainRequests,3);assert.equal(writes,1);
  assert.equal(state.result.timing.rounds[1].contextRejected,true);
  assert.equal(state.result.timing.rounds[1].failedStage,'model-stream');
  const main=state.requests.filter(body=>!isSummary(body));
  assert.notDeepEqual(main[1].messages,main[2].messages,'the rejected request is replaced before retry');
  assert.equal(main[2].messages.findLast(m=>m.role==='tool').tool_call_id,'sse-saved-write');
  assert.ok(main[2].messages.some(m=>m.content?.includes('历史上下文摘要')));
});

test('unchanged or expanding recovery summaries cannot create an unbounded provider rejection loop',async t=>{
  for(const summary of ['固定记忆：已保存，继续验收。','膨胀摘要'.repeat(20000)]){
    t.mock.restoreAll();
    const current={role:'user',content:'保存后继续核对，不重复写入。'};
    const messages=[...Array.from({length:10},()=>({role:'assistant',content:'已知历史'.repeat(100)})),current];
    const snapshot=JSON.stringify(messages),saved=[],rejected=[];
    let mainRequests=0,writes=0;
    const state=await run(t,Array.from({length:30},()=>init=>{
      const body=JSON.parse(init.body);
      if(isSummary(body))return json({content:summary});
      if(++mainRequests===1)return json({tool_calls:[call('write',{},'once-only')]},'tool_calls');
      rejected.push(JSON.stringify(body.messages));
      return new Response('context_length_exceeded: maximum context length',{status:400});
    }),{messages,tools:[schema('write')],toolHandler:async()=>{writes++;return {ok:true,saved:true};},
      runtime:{saveDialogue:async(_,archive)=>saved.push(archive)}
    });
    assert.equal(state.result.status,'failed');
    assert.equal(writes,1,'recovery never replays the successful write');
    assert.ok(mainRequests<=3,'after a failed recovery there is no further unchanged model request');
    assert.equal(new Set(rejected).size,rejected.length,'the same rejected projection is never sent twice');
    assert.equal(JSON.stringify(messages),snapshot);
    assert.deepEqual(saved.at(-1),messages);
    assert.match(state.result.error.message,/摘要|上下文/);
  }
});

test('ongoing tool history compacts between complete groups, while all writes execute once past forty rounds', async t => {
  let round = 0, writes = 0;
  const state = await run(t, Array.from({ length: 150 }, () => init => {
    const body = JSON.parse(init.body);
    if (isSummary(body)) return json({ content: '已经逐项保存；不重做先前写入，继续下一项。' });
    // This capacity test needs growing usage, not the generic fixture's fixed
    // three input tokens (which now correctly overrides the byte estimate).
    const input = estimateContextTokens(body.messages, body.tools);
    const message = ++round <= 50 ? { tool_calls: [call('write', { round }, `write-${round}`)] } : { content: '全部保存完成' };
    return new Response(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}],
      usage:{prompt_tokens:input,completion_tokens:10,total_tokens:input+10}}),{headers:{'content-type':'application/json'}});
  }), { tools: [schema('write')], toolHandler: async (_, args) => { assert.equal(args.round, ++writes); return { ok: true, saved: writes, receipt: '完整返回'.repeat(60) }; },
    environment: { MODEL_AGENT_MAIN_BASE_URL: 'https://isolated.invalid', MODEL_AGENT_MAIN_API_KEY: 'test-only', MODEL_AGENT_MAIN_MODEL: 'test-model', MODEL_AGENT_MAIN_CONTEXT_WINDOW: '8192' } });
  assert.equal(state.result.status, 'completed', state.result.error?.message);
  assert.equal(writes, 50); assert.equal(round, 51);
  assert.ok(state.result.timing.compactions.length > 0);
  for (const body of state.requests.filter(b => b.stream)) {
    const calls = new Set();
    for (const m of body.messages) {
      for (const c of m.tool_calls || []) calls.add(c.id);
      if (m.role === 'tool') assert.ok(calls.has(m.tool_call_id), 'no orphan receipts after summary');
    }
  }
});

test('web research reads overlap but file downloads remain mutation barriers', async t => {
  const order=[];let active=0,peak=0;
  const calls=['web_search','fetch_url','read_document','download_file','fetch_url'];
  const state=await run(t,[json({tool_calls:calls.map((name,i)=>call(name,{},`web-${i}`))},'tool_calls'),json({content:'完成'})],{
    tools:[...new Set(calls)].map(schema),toolHandler:async name=>{
      order.push(`start:${name}`);active++;peak=Math.max(peak,active);
      await new Promise(resolve=>setTimeout(resolve,12));active--;order.push(`end:${name}`);return {ok:true};
    }
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(peak,3);
  assert.ok(order.indexOf('start:download_file')>order.indexOf('end:read_document'));
  assert.ok(order.lastIndexOf('start:fetch_url')>order.indexOf('end:download_file'));
  assert.equal(state.requests.length,2);
});

test('distinct non-overwriting downloads overlap and following reads wait for persistence',async t=>{
  const events=[];let active=0,peak=0;
  const state=await run(t,[json({tool_calls:[
    call('download_file',{url:'https://example.com/a',path:'papers/a.pdf'},'d1'),
    call('download_file',{url:'https://example.com/b',path:'papers/b.pdf'},'d2'),
    call('read_document',{path:'papers/a.pdf'},'r1')
  ]},'tool_calls'),json({content:'完成'})],{tools:[schema('download_file'),schema('read_document')],toolHandler:async(name,args)=>{
    events.push(`start:${args.path}`);peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,10));active--;events.push(`end:${args.path}`);return {ok:true};
  }});
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(peak,2);
  assert.ok(events.lastIndexOf('start:papers/a.pdf')>events.indexOf('end:papers/b.pdf'));assert.equal(state.requests.length,2);
});
test('tool pool concurrency can be configured above 100 without changing model requests',async t=>{
  let active=0,peak=0;
  const state=await run(t,[json({tool_calls:Array.from({length:120},(_,i)=>call('read_file',{path:String(i)},`read-${i}`))},'tool_calls'),json({content:'完成'})],{
    environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',TASK_TREE_TOOL_CONCURRENCY:'120'},
    tools:[schema('read_file')],toolHandler:async()=>{peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,10));active--;return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(peak,120);assert.equal(state.requests.length,2);
});
test('same-path aliases and explicit overwrites remain download ordering barriers',async t=>{
  let active=0,peak=0;
  const state=await run(t,[json({tool_calls:[call('download_file',{path:'papers/a.pdf'},'d1'),call('download_file',{path:'papers/../papers/a.pdf'},'d2'),call('download_file',{path:'papers/b.pdf',overwrite:true},'d3')]},'tool_calls'),json({content:'完成'})],{tools:[schema('download_file')],toolHandler:async()=>{
    peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,5));active--;return {ok:true};
  }});
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(peak,1);
});
test('symlinked download directories and ancestor destinations do not overlap',async t=>{
  const dir=await mkdtemp(path.join(root,'download-targets-'));await mkdir(path.join(dir,'real'));
  await symlink(path.join(dir,'real'),path.join(dir,'alias'),'dir');
  let active=0,peak=0;
  const state=await run(t,[json({tool_calls:[
    call('download_file',{path:path.join(dir,'real','a.txt')},'d1'),
    call('download_file',{path:path.join(dir,'alias','a.txt')},'d2'),
    call('download_file',{path:'new-parent'},'d3'),
    call('download_file',{path:'new-parent/child.txt'},'d4')
  ]},'tool_calls'),json({content:'完成'})],{tools:[schema('download_file')],toolHandler:async()=>{
    peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,5));active--;return {ok:true};
  }});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  // d2 and d3 may overlap; the alias pair and ancestor pair may not.
  const spans=state.result.timing.tools;const overlaps=(a,b)=>Date.parse(a.startedAt)<Date.parse(b.endedAt)&&Date.parse(b.startedAt)<Date.parse(a.endedAt);
  assert.equal(overlaps(spans.find(s=>s.toolCallId==='d1'),spans.find(s=>s.toolCallId==='d2')),false);
  assert.equal(overlaps(spans.find(s=>s.toolCallId==='d3'),spans.find(s=>s.toolCallId==='d4')),false);assert.equal(peak,2);
});
test('safe reads overlap, mutations form ordering barriers, and per-call timing is recorded', async t => {
  const order = []; let active = 0, peak = 0;
  const calls = ['read_file', 'skills_read', 'task_tree_write', 'task_tree_focus', 'exec_command'];
  const state = await run(t, [json({ tool_calls: calls.map(name => call(name)) }, 'tool_calls'), json({ content: '完成' })], {
    tools: calls.map(schema), toolHandler: async name => {
      order.push(`start:${name}`); active++; peak = Math.max(active, peak);
      await new Promise(resolve => setTimeout(resolve, 12));
      active--; order.push(`end:${name}`); return { ok: true };
    }
  });
  assert.equal(state.result.status, 'completed');
  assert.equal(peak, 2, 'independent read-only calls should overlap');
  assert.ok(order.indexOf('start:task_tree_write') > order.indexOf('end:read_file'));
  assert.ok(order.indexOf('start:task_tree_write') > order.indexOf('end:skills_read'));
  assert.ok(order.indexOf('start:task_tree_focus') > order.indexOf('end:task_tree_write'));
  assert.ok(order.indexOf('start:exec_command') > order.indexOf('end:task_tree_focus'));
  assert.deepEqual(state.requests[1].messages.filter(x => x.role === 'tool').map(x => x.name), calls);
  assert.equal(state.result.timing.rounds.length, 2);
  for (const round of state.result.timing.rounds) {
    assert.ok(round.requestMs >= 0); assert.ok(round.streamMs >= 0); assert.ok(round.totalMs >= round.requestMs);
  }
  assert.equal(state.result.timing.tools.length, 5);
  for (const event of state.notifications.filter(x => x.method === 'tool/completed')) assert.ok(event.params.durationMs >= 0);
});

test('host prepares focus and full tree before the first model request, without another model round', async t => {
  const prepared = [], trace = [];
  const state = await run(t, [json({ content: '资料已齐，本轮已完成' })], {
    initialToolCalls: [call('task_tree_focus', {nodeId:'N9'}, 'seed-focus'), call('task_tree_read', {}, 'seed-tree')],
    tools: ['task_tree_focus', 'task_tree_read'].map(schema),
    toolHandler: async name => {
      trace.push(`start:${name}`);
      await new Promise(r=>setTimeout(r, 10));
      trace.push(`end:${name}`); prepared.push(name);
      return {ok:true,content:'完整资料'.repeat(1000)};
    }
  });
  assert.equal(state.result.status, 'completed');
  assert.equal(prepared.length, 2);
  assert.equal(state.requests.length, 1);
  assert.ok(trace.indexOf('start:task_tree_read') < trace.indexOf('end:task_tree_focus'));
  assert.equal(state.requests[0].parallel_tool_calls, true);
  assert.equal(state.requests[0].messages.filter(m=>m.role==='tool').length, 2);
  assert.equal(state.result.timing.tools[0].round, 0);
  assert.equal(state.result.timing.readWaves[0].width, 2);
});

test('tree input reuses a successful host node receipt without dropping goal facts or masking read errors', async t => {
  for (const mode of ['success','failed','other-node']) {
    const cwd=await mkdtemp(path.join(root,'tree-input-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
    await writeFile(path.join(cwd,'task-tree.md'),'# LLM Task Graph\n## ROOT - 根目标\n- Problem: ROOT_GOAL_FACT\n## N1 - 执行节点\n- CurrentResult: UNIQUE_NODE_FACT\n# GraphState\n- Current: N1\n- Next: N1\n# Edges\n');
    const state=await run(t,[json({content:'完成'})],{cwd,historyPolicy:'tree-user-history/v3',
      environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',TASK_TREE_CONTEXT_NODE_ID:'N1'},
      tools:[schema('task_tree_node')],initialToolCalls:[call('task_tree_node',{nodeId:mode==='other-node'?'N2':'N1'},'host-node')],
      toolHandler:async()=>mode==='failed'?{ok:false,error:'真实读取失败'}:{ok:true,node:{id:mode==='other-node'?'N2':'N1',fields:{CurrentResult:mode==='other-node'?'OTHER_NODE_FACT':'UNIQUE_NODE_FACT'}}}
    });
    assert.equal(state.result.status,'completed',state.result.error?.message);
    assert.equal(state.requests.length,1,'deduplication must not require a model round');
    const wire=JSON.stringify(state.requests[0].messages);
    assert.equal(wire.split('UNIQUE_NODE_FACT').length-1,1,mode);
    assert.match(wire,/ROOT_GOAL_FACT/);
    if(mode==='failed')assert.match(wire,/真实读取失败/);
    t.mock.restoreAll();
  }
});

test('standalone planner wire carries focused state once and retains directory and Hooks',async t=>{
  const cwd=await mkdtemp(path.join(root,'planner-tree-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const markdown='# LLM Task Graph\n## ROOT - 根目标\n- Problem: ROOT_GOAL_FACT\n## N1 - 执行节点\n- CurrentResult: UNIQUE_NODE_FACT\n# GraphState\n- Current: N1\n- Next: N1\n# Edges\n';
  await writeFile(path.join(cwd,'task-tree.md'),markdown);
  const state=await run(t,[json({content:'计划完成'})],{cwd,historyPolicy:'tree-user-history/v3',role:'planner',prompt:buildPlannerPrompt(markdown,'本轮目标')});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  const wire=JSON.stringify(state.requests[0].messages);
  assert.equal(wire.split('UNIQUE_NODE_FACT').length-1,1);
  assert.match(wire,/task_tree_node/);assert.match(wire,/GLOBAL_HOOK/);assert.match(wire,/GLOBAL_RULE/);
});

test('host preparation cannot execute writes or bypass tool rejection', async t => {
  let executed = 0;
  const state = await run(t, [], { initialToolCalls: [call('task_tree_write')], tools:[schema('task_tree_write')], toolHandler: async()=>{executed++;} });
  assert.equal(state.result.status,'failed'); assert.match(state.result.error.message,/只读/); assert.equal(executed,0);
  t.mock.restoreAll();
  const rejected=await run(t,[json({content:'报告权限拒绝'})],{
    initialToolCalls:[call('task_tree_read')],tools:[schema('task_tree_read')],toolHandler:async()=>{executed++;},
    runtime:{hooks:async event=>({blocked:event==='PreToolUse',context:'拒绝读取'})}
  });
  assert.equal(executed,0);
  assert.equal(JSON.parse(rejected.requests[0].messages.findLast(m=>m.role==='tool').content).ok,false);
});

test('invalid required argument is rejected before PreToolUse or execution', async t => {
  const tool = schema('task_tree_read');
  tool.function.parameters = { type: 'object', properties: { nodeId: { type: 'string' } }, required: ['nodeId'], additionalProperties: false };
  let executed = false;
  const state = await run(t, [json({ tool_calls: [call('task_tree_read', { nodeID: 'ROOT' })] }, 'tool_calls'), json({ content: '错误已告知' })], {
    tools: [tool], toolHandler: async () => { executed = true; }
  });
  assert.equal(executed, false);
  assert.equal(state.hooks.some(x => x.event === 'PreToolUse'), false);
  assert.equal(JSON.parse(state.requests[1].messages.findLast(m=>m.role==='tool').content).ok, false);
});

test('versions and subtree reads overlap but their modifying actions stay exclusive', async t => {
  const toolCalls = [
    call('task_tree_versions', { action: 'list' }, 'list'),
    call('task_tree_subtree', { action: 'context' }, 'context'),
    call('task_tree_versions', { action: 'restore' }, 'restore'),
    call('task_tree_subtree', { action: 'read' }, 'read'),
    call('task_tree_subtree', { action: 'write' }, 'write')
  ];
  const trace = []; let active = 0, peak = 0;
  const state = await run(t, [json({ tool_calls: toolCalls }, 'tool_calls'), json({ content: 'done' })], {
    tools: ['task_tree_versions', 'task_tree_subtree'].map(schema),
    toolHandler: async (_name, args) => {
      trace.push(`start:${args.action}`); active++; peak = Math.max(peak, active);
      if (['restore', 'write'].includes(args.action)) assert.equal(active, 1);
      await new Promise(resolve => setTimeout(resolve, 5));
      trace.push(`end:${args.action}`); active--; return { ok: true };
    }
  });
  assert.equal(state.result.status, 'completed'); assert.equal(peak, 2);
  assert.ok(trace.indexOf('start:restore') > trace.indexOf('end:context'));
  assert.ok(trace.indexOf('start:write') > trace.indexOf('end:read'));
});

test('PreToolUse rejection never reaches execution, but model receives correction context', async t => {
  let executed = false;
  const state = await run(t, [json({ tool_calls: [call('exec_command')] }, 'tool_calls'), json({ content: 'blocked' })], {
    tools: [schema('exec_command')], toolHandler: async () => { executed = true; },
    runtime: { hooks: async event => ({ blocked: event === 'PreToolUse', context: event === 'PreToolUse' ? '禁止当前命令' : '' }) }
  });
  assert.equal(executed, false);
  assert.deepEqual(JSON.parse(state.requests[1].messages.findLast(m=>m.role==='tool').content), { ok: false, error: '禁止当前命令' });
});

test('length exhaustion and truncated SSE continue without claiming premature success', async t => {
  const truncated = await run(t, [json({ content: '尚未完成' }, 'length'),json({content:'现在完成'})]);
  assert.equal(truncated.result.status, 'completed',truncated.result.error?.message);
  assert.equal(truncated.result.output,'尚未完成现在完成');
  assert.equal(truncated.notifications.filter(n=>n.method==='item/completed').length,1);
  t.mock.restoreAll();
  const disconnected = await run(t, [sse([{ choices: [{ delta: { content: '半截' } }] }]),json({content:'后半截'})]);
  assert.equal(disconnected.result.status, 'completed',disconnected.result.error?.message);
  assert.equal(disconnected.result.output,'半截后半截');
});

test('continuation keeps every received paragraph in the durable answer and respects user stop',async t=>{
  const archive=[{role:'user',content:'原始目标'}];const saved=[];
  const state=await run(t,[json({content:'第一段'},'length'),json({content:'第二段'},'length'),json({content:'第三段'})],{
    dialogueContext:archive,runtime:{saveDialogue:async(_,messages)=>saved.push(messages)}
  });
  assert.equal(state.result.status,'completed');
  assert.deepEqual(saved.at(-1),[...archive,{role:'assistant',content:'第一段第二段第三段'}]);
  assert.deepEqual(state.result.messages,saved.at(-1));
  t.mock.restoreAll();
  const controller=new AbortController();
  const stopped=await run(t,[json({content:'已输出'},'length'),init=>new Promise((_,reject)=>{
    init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true});
    setImmediate(()=>controller.abort());
  })],{signal:controller.signal});
  assert.equal(stopped.result.status,'stopped');
  assert.equal(stopped.result.output,'已输出');
  assert.equal(stopped.requests.length,2);
});

test('incomplete tool arguments are not executed and completed writes are not replayed',async t=>{
  let writes=0;
  const state=await run(t,[json({tool_calls:[call('write')]},'tool_calls'),sse([{choices:[{delta:{tool_calls:[{index:0,id:'broken',function:{name:'write',arguments:'{"path":'}}]}}]}]),
    json({tool_calls:[call('read_file',{path:'saved.txt'})]},'tool_calls'),json({tool_calls:[call('write',{path:'next.txt'})]},'tool_calls'),json({content:'已有保存结果，完成'})],{
    tools:[schema('write'),schema('read_file')],toolHandler:async name=>{if(name==='write')writes++;return {ok:true,path:name==='write'?'saved.txt':'verified saved.txt'};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(writes,2,'only the completed first write and the newly generated next operation execute');
  assert.ok(state.requests[2].messages.some(m=>m.role==='tool'&&m.content.includes('saved.txt')));
  assert.ok(!state.requests[2].messages.some(m=>m.tool_calls?.some(c=>c.id==='broken')));
});

test('successful dialogue save clears an earlier background error',async t=>{
  let saves=0;
  const state=await run(t,[json({tool_calls:[call('slow')]},'tool_calls'),json({content:'完成'})],{
    tools:[schema('slow')],toolHandler:async()=>{await new Promise(r=>setTimeout(r,650));return {ok:true};},
    runtime:{saveDialogue:async()=>{if(++saves===2)throw new Error('temporary disk error');}}
  });
  assert.ok(saves>=2);
  assert.equal(state.result.status,'completed',state.result.error?.message);
});

test('explicit tool handlers override the shared runtime implementation with the same name', async t => {
  let customCalls = 0, runtimeCalls = 0;
  const state = await run(t, [json({ tool_calls: [call('task_tree_read')] }, 'tool_calls'), json({ content: 'done' })], {
    tools: [schema('task_tree_read')],
    toolHandler: async () => { customCalls++; return { tree: 'selected-tree' }; },
    runtime: { tools: [schema('task_tree_read')], call: async () => { runtimeCalls++; return { tree: 'wrong-default-tree' }; } }
  });
  assert.equal(state.result.status, 'completed');
  assert.equal(runtimeCalls, 0); assert.equal(customCalls, 1);
  assert.equal(state.requests[0].tools.filter(x => x.function.name === 'task_tree_read').length, 1);
});

test('timing measures real request, stream and hooks, including failed model requests', async t => {
  const delay = () => new Promise(resolve => setTimeout(resolve, 12));
  const state = await run(t, [async () => {
    await delay();
    return new Response(new ReadableStream({ async start(controller) {
      await delay();
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"完成"},"finish_reason":"stop"}]}\n\n'));
      controller.close();
    } }), { headers: { 'content-type': 'text/event-stream' } });
  }], { runtime: { hooks: async () => { await delay(); return { blocked: false, context: '' }; } } });
  assert.equal(state.result.status, 'completed');
  const [round] = state.result.timing.rounds;
  assert.ok(round.requestMs >= 8); assert.ok(round.streamMs >= 8);
  assert.ok(round.totalMs >= round.requestMs + round.streamMs);
  for (const hook of state.result.timing.hooks) assert.ok(hook.durationMs >= 8);
  t.mock.restoreAll();
  const failed = await run(t, [async () => { await delay(); throw new Error('network unavailable'); }]);
  assert.equal(failed.result.status, 'failed');
  assert.ok(failed.result.timing.rounds[0].totalMs >= 8);
  assert.equal(failed.result.timing.rounds[0].requestMs, null);
});

test('resumed conversations retain all prior user messages and run UserPromptSubmit without SessionStart', async t => {
  const prior = [
    { role: 'user', content: '历史问题一' }, { role: 'assistant', content: '历史答案一' },
    { role: 'user', content: '历史问题二' }, { role: 'assistant', content: '历史答案二' },
    { role: 'user', content: '历史问题三' }, { role: 'assistant', content: '历史答案三' }
  ];
  const writes = [];
  const state = await run(t, [json({ content: '继续回答' })], {
    threadId: 'deepseek-existing', prompt: '新的问题',
    runtime: {
      loadDialogue: async id => { assert.equal(id, 'deepseek-existing'); return prior; },
      saveDialogue: async (id, messages) => writes.push({ id, messages })
    }
  });
  assert.equal(state.result.status, 'completed');
  assert.equal(state.result.threadId, 'deepseek-existing');
  assert.equal(state.hooks.filter(x => x.event === 'UserPromptSubmit').length, 1);
  assert.equal(state.hooks.filter(x => x.event === 'SessionStart').length, 0);
  assert.deepEqual(state.requests[0].messages.filter(x => x.role === 'user').map(x => x.content), ['历史问题一', '历史问题二', '历史问题三', '新的问题']);
  assert.equal(writes.at(-1).messages.filter(x => x.role === 'user').length, 4);
});

test('planner JSON mode narrows tools but preserves global rules and the prompt Hook', async t => {
  const state = await run(t, [json({ content: '{"tasks":[]}' })], {
    responseFormat: { type: 'json_object' }, runtimeToolNames: ['skills_read'],
    runtime: { tools: ['skills_read', 'exec_command', 'read_file'].map(schema) }
  });
  assert.equal(state.result.status, 'completed');
  assert.deepEqual(state.requests[0].response_format, { type: 'json_object' });
  assert.deepEqual(state.requests[0].tools.map(x => x.function.name), ['skills_read','inspect_command','inspect_command_session']);
  assert.ok(!state.requests[0].tools.some(x=>x.function.name==='exec_command'),'planner filtering must still exclude normal execution');
  assert.match(state.requests[0].messages[0].content, /GLOBAL_RULE/);
  assert.match(state.requests[0].messages[0].content, /GLOBAL_HOOK/);
});

test('blocked startup cannot overwrite an existing durable conversation with empty history', async t => {
  let writes = 0;
  const state = await run(t, [], {
    forkThreadId: 'deepseek-existing',
    runtime: {
      hooks: async event => ({ blocked: event === 'SessionStart', context: 'startup blocked' }),
      loadDialogue: async () => [{ role: 'user', content: 'must survive' }],
      saveDialogue: async () => { writes++; }
    }
  });
  assert.equal(state.result.status, 'failed');
  assert.equal(state.requests.length, 0);
  assert.equal(writes, 0);
});

test('completion is published only after durable writes and runtime close on success and failure', async t => {
  for (const failed of [false, true]) {
    const events = [];
    await run(t, [failed ? () => { throw new Error('network failure'); } : json({ content: '答复' })], {
      runtime: {
        loadDialogue: async () => [],
        saveDialogue: async () => { events.push('save'); },
        close: async () => { events.push('close'); }
      },
      onCompleted: async () => { events.push('completed'); }
    });
    assert.equal(events.at(-1), 'completed');
    assert.ok(events.indexOf('close') < events.indexOf('completed'));
    assert.ok(events.lastIndexOf('save') < events.indexOf('completed'));
  }
});

test('ephemeral review turns receive their task but never persist or return its prompt as dialogue',async t=>{
  let saves=0;
  const prompt='【独立合并检查】REVIEW_PROMPT_PRIVATE\n只核对候选产物';
  const state=await run(t,[json({content:'{"verdict":"pass","reason":"已核对"}'})],{
    prompt,messages:[{role:'user',content:prompt}],persistDialogue:false,
    runtime:{saveDialogue:async()=>{saves++;}}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.ok(state.requests[0].messages.some(message=>message.role==='user'&&message.content===prompt));
  assert.equal(saves,0);
  assert.deepEqual(state.result.messages,[{role:'assistant',content:'{"verdict":"pass","reason":"已核对"}'}]);
  assert.ok(!state.notifications.some(message=>message.method==='execution/saving'));
});

for(const phase of ['first-token','text','reasoning','tool-arguments'])test(`SSE heartbeats cannot extend ${phase} progress deadline and recovery remains cancellable`,async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const controller=new AbortController();let stream,ready,expired=false;
  const started=new Promise(resolve=>ready=resolve),encoder=new TextEncoder();
  const delta=phase==='text'?{content:'已保存进度'}:phase==='reasoning'?{reasoning_content:'正在推理'}:
    phase==='tool-arguments'?{tool_calls:[{index:0,id:'pending',type:'function',function:{name:'read_file',arguments:'{"path":'}}]}:null;
  const pending=run(t,[new Response(new ReadableStream({start(value){
    stream=value;if(delta)value.enqueue(encoder.encode(`data: ${JSON.stringify({choices:[{delta}]})}\n\n`));
  }}),{headers:{'content-type':'text/event-stream'}})],{
    signal:controller.signal,tools:[schema('read_file')],toolHandler:async()=>assert.fail('partial tool arguments must not execute'),
    environment:{...glmEnvironment,MODEL_AGENT_MAIN_STREAM_IDLE_TIMEOUT_MS:'1000',MODEL_AGENT_MAIN_STREAM_FIRST_PROGRESS_TIMEOUT_MS:'1000'},
    onNotification:event=>{
      if(event.method===(phase==='first-token'?'model/request-accepted':'item/updated')||phase==='tool-arguments'&&event.method==='model/request-accepted')ready();
      if(event.method==='model/continuing'&&event.params.reason==='stream-idle-recovery'){expired=true;controller.abort();}
    }
  });
  await started;await new Promise(resolve=>setImmediate(resolve));
  for(let i=0;i<3;i++){
    t.mock.timers.tick(400);await new Promise(resolve=>setImmediate(resolve));
    if(!expired)stream.enqueue(encoder.encode(': ping\n\ndata: {"choices":[],"usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}}\n\n'));
    await new Promise(resolve=>setImmediate(resolve));
  }
  if(!expired)controller.abort();const state=await pending;
  assert.equal(expired,true,'transport heartbeat is not model generation progress');
  assert.equal(state.result.timing.rounds[0].errorCode,'MODEL_STREAM_IDLE_TIMEOUT');
  assert.equal(state.result.timing.rounds[0].streamWaitPhase,phase==='first-token'?'first-token':'generation-gap');
  assert.equal(state.result.status,'stopped');assert.equal(state.requests.length,1,'user stop cancels the recovery before another paid request');
  if(phase==='text')assert.match(state.result.output,/已保存进度/);
});


test('cyclic delegation feedback can be corrected in the same model turn without infrastructure recovery',async t=>{
  let attempts=0;
  const invalid=[{taskId:'a',dependsOn:['b']},{taskId:'b',dependsOn:['a']}];
  const corrected=[{taskId:'a',dependsOn:[]},{taskId:'b',dependsOn:[]}];
  const state=await run(t,[
    json({tool_calls:[call('read_file',{path:'inventory'},'investigation')]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute',{reason:'独立成果',jobs:invalid})]},'tool_calls'),
    json({tool_calls:[call('task_tree_plan_execute',{reason:'纠正互相依赖',jobs:corrected})]},'tool_calls')
  ],{tools:[schema('read_file'),schema('task_tree_plan_execute')],toolHandler:async(name,args)=>{
    if(name==='read_file')return {ok:true,content:'已确认独立成果'};
    attempts++;
    if(attempts===1)throw Object.assign(new Error('并行计划存在循环依赖：a → b → a'),{code:'PARALLEL_PLAN_INVALID'});
    assert.deepEqual(args.jobs,corrected);
    return {hostCompletion:{status:'completed',output:'已纠正计划并交付'}};
  }});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(attempts,2);
  assert.equal(state.requests.length,3);
  const receipt=state.notifications.find(item=>item.method==='tool/completed'&&item.params.result?.code==='PARALLEL_PLAN_INVALID');
  assert.match(receipt.params.result.error,/a → b → a/);
  assert.ok(!state.notifications.some(item=>item.params?.code==='DELEGATION_PREPARATION_BLOCKED'));
});

test('standalone structured planner can compare balanced partitions without a delegation tool',async t=>{
  const r=n=>({low:n,high:n}),cost=n=>({seconds:r(n),tokens:r(10)});
  const args={basis:'确定性本地分组用例，不是实测模型耗时',candidates:[
    {id:'whole',agents:1,readiness:'ready',tasks:[{id:'solve',...cost(100)}]},
    {id:'split',agents:2,readiness:'ready',partition:{items:[40,10,40,10].map((n,i)=>({id:'part'+i,...cost(n)})),
      overheads:{setup:cost(0),perWorker:cost(0),finalize:cost(0)}}}
  ]};
  const state=await run(t,[json({tool_calls:[call(COMPARE_EXECUTION_TOOL.function.name,args)]},'tool_calls'),
    json({tool_calls:[call('structured_result_submit',{choice:'split'})]},'tool_calls')],{
    role:'planner',runtimeToolNames:[],systemPrompt:ALLOCATION_GUIDANCE,tools:[COMPARE_EXECUTION_TOOL],
    outputSchema:{type:'object',additionalProperties:false,required:['choice'],properties:{choice:{type:'string'}}},
    toolHandler:async()=>assert.fail('comparison must execute locally')});
  const receipt=JSON.parse(state.requests[1].messages.find(m=>m.name===COMPARE_EXECUTION_TOOL.function.name).content);
  assert.equal(state.requests[0].tools.find(t=>t.function.name===COMPARE_EXECUTION_TOOL.function.name).function.strict,false);
  assert.equal(receipt.ok,true,receipt.error);
  assert.equal(receipt.candidates[1].seconds.high,50);
  assert.deepEqual(receipt.candidates[1].partition.groups.map(g=>g.workItemIds),[['part0','part1'],['part2','part3']]);
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,2);
  assert.deepEqual(JSON.parse(state.result.structuredOutput),{choice:'split'});
});

test('worker allocation policy in the task body is transmitted only once on every request',async t=>{
  const state=await run(t,[json({tool_calls:[call('read_file',{path:'entry.js'})]},'tool_calls'),json({content:'已确认入口'})],{
    prompt:'当前分支交付要求\n'+ALLOCATION_GUIDANCE,
    tools:[schema('task_tree_split_work'),schema('read_file')],
    toolHandler:async()=>({ok:true,content:'actual entry'})});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,2,'deduplication must not buy a routing round');
  for(const request of state.requests){
    assert.equal(request.messages.map(m=>m.content).join('\n').split(ALLOCATION_GUIDANCE).length-1,1);
    assert.ok(request.tools.some(tool=>tool.function.name==='task_tree_split_work'));
    assert.ok(request.tools.some(tool=>tool.function.name==='read_file'));
  }
});

for(const split of ['task_tree_plan_execute','task_tree_split_work'])test(`local allocation comparison reaches the real model loop: ${split}`,async t=>{
  const r=n=>({low:n,high:n});
  const args={basis:'单人整体10秒，分工35秒',candidates:[
    {id:'whole',agents:1,readiness:'ready',tasks:[{id:'solve',seconds:r(10),tokens:r(100)}]},
    {id:'split',agents:2,readiness:'ready',tasks:[{id:'a',seconds:r(10),tokens:r(100)},{id:'b',seconds:r(10),tokens:r(100)},{id:'check',seconds:r(25),tokens:r(100),dependsOn:['a','b']}]}
  ]};
  const state=await run(t,[json({tool_calls:[call(COMPARE_EXECUTION_TOOL.function.name,args)]},'tool_calls'),json({content:'直接完成本轮单人工作'})],{
    systemPrompt:ALLOCATION_GUIDANCE,tools:[schema(split),schema('read_file')],
    toolHandler:async()=>assert.fail('local comparison must not delegate or invoke runtime tools')});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,2,'comparison adds no extra model-only routing round');
  assert.equal(state.requests[0].tool_choice,'auto');
  for(const request of state.requests){
    assert.equal(request.messages.map(m=>m.content).join('\n').split(ALLOCATION_GUIDANCE).length-1,1,'shared policy is sent once');
    assert.ok(request.tools.some(t=>t.function.name===COMPARE_EXECUTION_TOOL.function.name));
    assert.ok(request.tools.some(t=>t.function.name==='read_file'),'execution tools remain available');
  }
  const receipt=state.requests[1].messages.find(m=>m.role==='tool'&&m.name===COMPARE_EXECUTION_TOOL.function.name);
  assert.deepEqual(JSON.parse(receipt.content).conditionalFastestPlanIds,['whole']);
});

test('cached input tokens survive gateway normalization into round diagnostics',async t=>{
  for(const usage of [
    {prompt_tokens:100,completion_tokens:10,prompt_tokens_details:{cached_tokens:70}},
    {input_tokens:100,output_tokens:10,input_tokens_details:{cached_tokens:70}},
    {prompt_tokens:100,completion_tokens:10,prompt_cache_hit_tokens:70}
  ]){
    const state=await run(t,[new Response(JSON.stringify({choices:[{message:{content:'完成'},finish_reason:'stop'}],usage}),{headers:{'content-type':'application/json'}})]);
    assert.equal(state.result.tokenUsage.cachedInputTokens,70);
    assert.equal(state.result.timing.rounds[0].tokenUsage.cachedInputTokens,70);
  }
});

test('unsubstantiated failure is clarified in the same review session and external blockers never pretend to pass',async t=>{
  let reads=0;
  const state=await run(t,[json({tool_calls:[call('read_file')]},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',{verdict:'failed',goalSatisfied:false,reason:'必要数据库离线，无法验证',evidence:['连接被拒绝']})]},'tool_calls'),
    json({tool_calls:[call('completion_review_submit',{verdict:'blocked',goalSatisfied:false,reason:'必要数据库离线，恢复后续接',evidence:['连接被拒绝']})]},'tool_calls')],
    {completionReview:true,tools:[schema('read_file')],toolHandler:async()=>{reads++;return {ok:true,content:'已读取实际配置及离线回执'};}});
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(JSON.parse(state.result.structuredOutput).verdict,'blocked');
  assert.equal(reads,1);assert.equal(state.requests.length,3);
  assert.match(JSON.stringify(state.requests[2].messages),/failed必须提供具体issues/);
  assert.ok(state.hooks.some(h=>h.event==='Stop'));
});


test('yielded local MCP returns control, blocks early completion, then delivers the final image',async t=>{
 let pending=true;
 const state=await run(t,[json({tool_calls:[call('task_tree_render',{},'start')]},'tool_calls'),
  json({content:'过早完成'}),json({tool_calls:[call('task_tree_session',{sessionId:'render-id',action:'poll'},'poll')]},'tool_calls'),json({content:'截图已返回，继续交付'})],{
  runtime:{tools:[schema('task_tree_render'),schema('task_tree_session')],
   pendingCommands:()=>pending?[{sessionId:'render-id',tool:'task_tree_session',running:true}]:[],
   call:async name=>name==='task_tree_render'?{running:true,sessionId:'render-id'}:(pending=false,{running:false,content:[{type:'image',mimeType:'image/png',data:'LATE_GRAPH_BYTES',annotations:{audience:['user']}},{type:'text',text:'真实截图'}]})}
 });
 assert.equal(state.result.status,'completed');assert.equal(pending,false);
 assert.equal(state.requests.length,4);
 assert.ok(state.notifications.some(n=>n.method==='execution/continuing'&&n.params.reason==='pending-command'));
 assert.equal(state.result.timing.tools.find(t=>t.toolName==='task_tree_session')?.imageInputs,0);
 assert.ok(!JSON.stringify(state.requests).includes('LATE_GRAPH_BYTES'));
 assert.ok(state.requests.at(-1).messages.some(m=>m.role==='tool'&&m.content.includes('真实截图')));
});

test('known ordered file reads need one model tool round and preserve every Hook and receipt',async t=>{
 const order=[],hooks=[];
 const state=await run(t,[json({tool_calls:[call('read_files',{mode:'ordered',files:[{path:'protocol.md'},{path:'schema.md',offset:1,limit:5},{path:'evidence.md'}]})]},'tool_calls'),init=>{
   const body=JSON.parse(init.body),receipt=JSON.parse(body.messages.findLast(m=>m.role==='tool').content);
   assert.deepEqual(receipt.results.map(x=>x.path),['protocol.md','schema.md','evidence.md']);
   assert.equal(receipt.results[1].result.ok,false);assert.equal(receipt.results[2].result.content,'evidence.md');
   return json({content:'已按顺序读取，schema不存在，其余两份已核对。'});
 }],{tools:[schema('read_file')],toolHandler:async(name,args)=>{order.push(args.path);return args.path==='schema.md'?{ok:false,error:'missing fixture'}:{ok:true,content:args.path};},
 runtime:{hooks:async(event,input)=>{if(input.tool_name==='read_file')hooks.push([event,input.tool_input.path]);return {blocked:false,context:'',reports:[]};}}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2);
 assert.deepEqual(order,['protocol.md','schema.md','evidence.md']);
 assert.deepEqual(hooks,[['PreToolUse','protocol.md'],['PostToolUse','protocol.md'],['PreToolUse','schema.md'],['PostToolUse','schema.md'],['PreToolUse','evidence.md'],['PostToolUse','evidence.md']]);
 assert.equal(state.result.timing.tools.filter(t=>t.toolName==='read_file').length,3);
});

test('repeated batch reads execute again but only send the first full source to the model',async t=>{
 let reads=0;
 const full='actual protocol fact\n'.repeat(1800);
 const request=id=>json({tool_calls:[call('read_files',{files:[{path:'protocol.md'}]},id)]},'tool_calls');
 const state=await run(t,[request('first'),request('second'),init=>{
  const request=JSON.parse(init.body),receipts=request.messages.filter(m=>m.role==='tool'&&m.name==='read_files');
  assert.equal(receipts.length,2);
  const first=JSON.parse(receipts[0].content),second=JSON.parse(receipts[1].content);
  assert.equal(first.results[0].result.content,full);
  const result=second.results[0].result;
  assert.equal(result.content,undefined);
  const ref=result.contentReference;
  assert.equal(ref.batchToolCallId,'first');assert.equal(ref.resultIndex,0);
  assert.equal(ref.toolCallId,first.results[0].toolCallId);
  assert.equal(result.hookContext,'read 2');
  return json({content:'已复核实际原文，可继续实施。'});
 }],{tools:[schema('read_file')],toolHandler:async()=>({ok:true,path:'protocol.md',content:full,offset:1,column:0,totalLines:1801,complete:true,hookContext:'read '+(++reads)})});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(reads,2,'projection must never skip actual tool execution');
 assert.equal(state.requests.length,3,'projection does not add model requests');
 assert.ok(state.notifications.some(n=>n.method==='context/duplicates-projected'));
});

test('tool-only streaming measures first semantic response instead of leaving latency unknown',async t=>{
 const state=await run(t,[sse([{choices:[{delta:{tool_calls:[{index:0,id:'read',type:'function',function:{name:'read_file',arguments:'{}'}}]},finish_reason:null}]},{choices:[{delta:{},finish_reason:'tool_calls'}]}]),json({content:'已核对'})],{tools:[schema('read_file')],toolHandler:async()=>({ok:true})});
 assert.equal(state.result.status,'completed');assert.ok(Number.isFinite(state.result.timing.rounds[0].firstDeltaMs));
});

test('ordered reads validate the whole batch before starting and are not offered without read capability',async t=>{
 let reads=0;
 const state=await run(t,[json({tool_calls:[call('read_files',{files:[{path:'valid.md'},{path:7}]})]},'tool_calls'),json({content:'参数错误，未执行'})],{
  tools:[schema('read_file')],toolHandler:async()=>{reads++;return {ok:true};}});
 assert.equal(state.result.status,'completed');assert.equal(reads,0);
 assert.equal(state.notifications.filter(n=>n.method==='tool/started'&&n.params.toolName==='read_file').length,0);
 const none=await run(t,[json({content:'没有读取能力'})],{tools:[schema('write_file')]});
 assert.ok(!none.requests[0].tools.some(x=>x.function.name==='read_files'));
 assert.ok(!JSON.stringify(none.requests[0].messages).includes('【成组读取】'));
});

test('ordered review reads keep host grants, credential and symlink boundaries for every child',async t=>{
 const base=await mkdtemp(path.join(root,'ordered-review-')),cwd=path.join(base,'candidate'),outside=path.join(base,'outside');
 await mkdir(cwd);await mkdir(outside);await writeFile(path.join(cwd,'safe.md'),'safe');
 await writeFile(path.join(cwd,'.npmrc'),'FAKE_SECRET_FIXTURE');await writeFile(path.join(outside,'escape.md'),'outside');
 await symlink(path.join(outside,'escape.md'),path.join(cwd,'alias.md'));
 const reads=[];
 const state=await run(t,[json({tool_calls:[call('read_files',{files:['safe.md','.npmrc','alias.md'].map(path=>({path}))})]},'tool_calls'),
  json({tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'只读边界正常',evidence:['安全文件回执及两项拒绝']})]},'tool_calls')],{
  cwd,completionReview:true,tools:[schema('read_file')],toolHandler:async(_name,args)=>{reads.push(args.path);return {ok:true,content:'safe'};}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.deepEqual(reads,['safe.md']);
 const result=JSON.parse(state.requests[1].messages.findLast(m=>m.role==='tool').content);
 assert.deepEqual(result.results.map(x=>x.ok),[true,false,false]);assert.doesNotMatch(JSON.stringify(state.requests),/FAKE_SECRET_FIXTURE/);
});

test('ordered read cancellation never launches a later file or requests another model round',async t=>{
 const controller=new AbortController(),reads=[];
 const state=await run(t,[json({tool_calls:[call('read_files',{mode:'ordered',files:[{path:'a.md'},{path:'b.md'}]})]},'tool_calls')],{
  signal:controller.signal,tools:[schema('read_file')],toolHandler:async(_name,args)=>{reads.push(args.path);controller.abort();return {ok:true,content:'a'};}});
 assert.deepEqual(reads,['a.md']);assert.equal(state.requests.length,1);assert.equal(state.result.status,'stopped');
});

test('ordered read failures retain successful image inputs without serializing image data in receipts',async t=>{
 const state=await run(t,[json({tool_calls:[call('read_files',{files:[{path:'a.md'},{path:'missing.md'}]})]},'tool_calls'),json({content:'图片已保留，另一文件缺失'})],{
  tools:[schema('read_file')],toolHandler:async(_name,args)=>args.path==='a.md'?{content:[{type:'image',mimeType:'image/png',data:'BATCH_IMAGE_FIXTURE'},{type:'text',text:'图片说明'}]}:{ok:false,error:'missing'}});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 const messages=state.requests[1].messages;
 assert.ok(messages.some(m=>Array.isArray(m.content)&&m.content.some(x=>x.type==='image_url')));
 assert.ok(!messages.filter(m=>m.role==='tool').some(m=>m.content.includes('BATCH_IMAGE_FIXTURE')));
});


test('independent file batch overlaps reads, deduplicates exact windows and preserves input receipts',async t=>{
 const starts=[],ends=[],activeReads=new Set();let peak=0;
 const state=await run(t,[json({tool_calls:[call('read_files',{files:[{path:'a.md'},{path:'b.md'},{path:'a.md'},{path:'a.md',offset:2,limit:1}]})]},'tool_calls'),json({content:'完成'})],{
 tools:[schema('read_file')],toolHandler:async(_name,args)=>{const key=JSON.stringify(args);starts.push(key);activeReads.add(key);peak=Math.max(peak,activeReads.size);await new Promise(r=>setTimeout(r,25));ends.push(key);activeReads.delete(key);return {ok:true,content:key};}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2);
 assert.equal(starts.length,3);assert.equal(peak,3);assert.equal(ends.length,3);
 const batch=JSON.parse(state.requests[1].messages.findLast(m=>m.role==='tool').content);
 assert.equal(batch.mode,'parallel');assert.deepEqual(batch.results.map(x=>x.path),['a.md','b.md','a.md','a.md']);
 assert.equal(batch.results[2].result,undefined,'duplicate payload must not be sent to the model twice');assert.equal(batch.results[2].reusedFrom,0);
 const wave=state.result.timing.readWaves.find(x=>x.kind==='file-batch');assert.equal(wave.width,3);
 assert.ok(Math.max(...wave.executions.map(x=>Date.parse(x.startedAt)))<Math.min(...wave.executions.map(x=>Date.parse(x.endedAt))));
 assert.equal(state.hooks.filter(x=>x.event==='PreToolUse'&&x.input.tool_name==='read_file').length,3);
});

test('explicit ordered file batch does not overlap or reuse repeated reads',async t=>{
 let active=0,peak=0;const reads=[];
 const state=await run(t,[json({tool_calls:[call('read_files',{mode:'ordered',files:[{path:'a.md'},{path:'b.md'},{path:'a.md'}]})]},'tool_calls'),json({content:'完成'})],{
 tools:[schema('read_file')],toolHandler:async(_name,args)=>{peak=Math.max(peak,++active);reads.push(args.path);await new Promise(r=>setTimeout(r,5));active--;return {ok:true,content:String(reads.length)};}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(peak,1);assert.deepEqual(reads,['a.md','b.md','a.md']);
 const receipt=JSON.parse(state.requests[1].messages.findLast(m=>m.role==='tool').content);assert.equal(receipt.mode,'ordered');assert.equal(receipt.results[2].result.content,'3');
});

test('independent batch deduplication expires before writes and does not survive into later calls',async t=>{
 let value='old',reads=0;
 const state=await run(t,[json({tool_calls:[call('read_files',{files:[{path:'a.md'},{path:'a.md'}]},'first'),call('write_file',{path:'a.md'},'write'),call('read_files',{files:[{path:'a.md'},{path:'a.md'}]},'second')]},'tool_calls'),json({content:'完成'})],{
 tools:[schema('read_file'),schema('write_file')],toolHandler:async(name)=>{if(name==='write_file'){value='new';return {ok:true};}reads++;return {ok:true,content:value};}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(reads,2);
 const receipts=state.requests[1].messages.filter(x=>x.role==='tool');assert.equal(JSON.parse(receipts[0].content).results[0].result.content,'old');assert.equal(JSON.parse(receipts[2].content).results[0].result.content,'new');
});

test('independent file batches honor the lower configured width and cap actual child overlap at twenty',async t=>{
 for(const [configured,expected] of [[100,20],[2,2]]){
  let active=0,peak=0,reads=0;
  const state=await run(t,[json({tool_calls:[call('read_files',{files:Array.from({length:24},(_,i)=>({path:`fact-${i}.md`}))})]},'tool_calls'),json({content:'完成'})],{
   environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',TASK_TREE_TOOL_CONCURRENCY:String(configured)},
   tools:[schema('read_file')],toolHandler:async()=>{reads++;peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,5));active--;return {ok:true};}});
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(reads,24);assert.equal(peak,expected);
  assert.equal(state.result.timing.readWaves.find(w=>w.kind==='file-batch').width,expected);
 }
});

test('independent file batches overlap native reads under one shared child limit',async t=>{
 for(const width of [1,2,4]){
  let active=0,peak=0;const intervals=[],started=[];
  const calls=[call('read_files',{files:[{path:'slow-a'},{path:'fast-b'}]},'batch-a'),
   call('read_file',{path:'fast-c'},'native'),call('read_files',{files:[{path:'fast-d'},{path:'fast-e'}]},'batch-b')];
  const state=await run(t,[json({tool_calls:calls},'tool_calls'),json({content:'完成'})],{
   environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',TASK_TREE_TOOL_CONCURRENCY:String(width)},
   tools:[schema('read_file')],toolHandler:async(_name,args)=>{
    const interval={path:args.path,start:performance.now()};intervals.push(interval);started.push(args.path);peak=Math.max(peak,++active);
    await new Promise(resolve=>setTimeout(resolve,args.path==='slow-a'?80:10));
    active--;interval.end=performance.now();return {ok:true,content:args.path};
   }});
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2);
  assert.equal(peak,width,'nested batches share the real leaf concurrency limit');
  const slow=intervals.find(x=>x.path==='slow-a');
  if(width>1){
   assert.ok(intervals.find(x=>x.path==='fast-c').start<slow.end,'unrelated native read must not wait for a batch straggler');
   assert.ok(intervals.find(x=>x.path==='fast-d').start<slow.end,'the next independent batch must not wait for a batch straggler');
  }
  assert.equal(started.length,5);
  const receipts=state.requests[1].messages.filter(x=>x.role==='tool');
  assert.deepEqual(receipts.map(x=>x.tool_call_id),calls.map(x=>x.id));
  assert.deepEqual(JSON.parse(receipts[0].content).results.map(x=>x.result.content),['slow-a','fast-b']);
  assert.equal(state.hooks.filter(x=>x.event==='PreToolUse'&&x.input.tool_name==='read_file').length,5);
  assert.equal(state.hooks.filter(x=>x.event==='PostToolUse'&&x.input.tool_name==='read_file').length,5);
 }
});

test('ordered file batches and mutations remain barriers among parallel batches',async t=>{
 let active=0,value='old';const events=[];
 const state=await run(t,[json({tool_calls:[
  call('read_files',{files:[{path:'a'},{path:'b'}]},'parallel-before'),
  call('read_files',{mode:'ordered',files:[{path:'c'},{path:'d'}]},'ordered'),
  call('write_file',{path:'a'},'write'),
  call('read_files',{files:[{path:'a'},{path:'b'}]},'parallel-after')
 ]},'tool_calls'),json({content:'完成'})],{
 tools:[schema('read_file'),schema('write_file')],toolHandler:async(name,args)=>{
  if(name==='write_file'){assert.equal(active,0);value='new';events.push('write');return {ok:true};}
  if(['c','d'].includes(args.path))assert.equal(active,0,'ordered wrapper stays a barrier and its children run sequentially');
  active++;events.push('start-'+args.path);await new Promise(r=>setTimeout(r,5));active--;events.push('end-'+args.path);
  return {ok:true,content:value};
 }});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.ok(events.indexOf('start-c')>events.indexOf('end-a'));assert.ok(events.indexOf('start-d')>events.indexOf('end-c'));
 const receipts=state.requests[1].messages.filter(x=>x.role==='tool');
 assert.equal(JSON.parse(receipts[0].content).results[0].result.content,'old');
 assert.equal(JSON.parse(receipts[3].content).results[0].result.content,'new');
});

test('independent file batch cancellation preserves running siblings and starts no queued child',async t=>{
 const controller=new AbortController(),reads=[];
 const state=await run(t,[json({tool_calls:[call('read_files',{files:['a','b','c','d'].map(path=>({path}))})]},'tool_calls')],{
 signal:controller.signal,environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',TASK_TREE_TOOL_CONCURRENCY:'2'},
 tools:[schema('read_file')],toolHandler:async(_name,args)=>{reads.push(args.path);await new Promise(r=>setTimeout(r,5));if(args.path==='a')controller.abort();return {ok:true};}});
 assert.deepEqual(reads,['a','b']);assert.equal(state.result.status,'stopped');assert.equal(state.requests.length,1);
});

test('large web receipt is offloaded after Hooks and the model can recover a tail fact without summary or refetch',async t=>{
 const original={url:'https://example.org/study',status:200,title:'study',content:'background material\n'.repeat(24000)+'TAIL-FACT=verified\n',links:[{url:'https://example.org/paper.pdf',text:'PDF'}],truncated:false,bytes:500000};
 let fetches=0,hookSawFull=false,source;
 const state=await run(t,[json({tool_calls:[call('fetch_url',{url:original.url},'page')]},'tool_calls'),init=>{
  const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.role==='tool').content);source=receipt.source;
  assert.ok(source?.complete);assert.ok(!receipt.content.includes('TAIL-FACT'));
  return json({tool_calls:[call('read_file',{path:source.textPath},'tail')]},'tool_calls');
 },init=>{
  const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.role==='tool').content);assert.equal(receipt.content,'TAIL-FACT=verified');
  return json({content:'尾部事实已核对'});
 }],{tools:[schema('fetch_url'),schema('read_file')],runtime:{hooks:async(event,args)=>{
  if(event==='PostToolUse'&&args.tool_name==='fetch_url')hookSawFull=args.tool_response.content===original.content;
  return{blocked:false,context:'',reports:[]};
 }},toolHandler:async(name,args)=>{
  if(name==='fetch_url'){fetches++;return original;}
  return{path:args.path,content:(await readFile(args.path,'utf8')).match(/TAIL-FACT=\w+/)[0],complete:false};
 }});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(fetches,1);assert.equal(hookSawFull,true);
 assert.equal(state.result.timing.summaryRequests?.length||0,0);assert.equal(state.requests.length,3);
 await assert.rejects(readFile(source.receiptPath),{code:'ENOENT'});
});

test('automatic execution tree context never advertises an unregistered synthetic execution ID',async t=>{
 const cwd=await mkdtemp(path.join(os.tmpdir(),'tree-identity-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
 await mkdir(path.join(cwd,'subtrees'));
 await writeFile(path.join(cwd,'subtrees','worker.md'),'# LLM Task Graph\n## BRANCH - 分支\n- Completion: 进行中\n- Problem: 完成当前工作\n# GraphState\n- Current: BRANCH\n- Next: BRANCH\n# Edges\n');
 const state=await run(t,[json({content:'完成'})],{cwd,historyPolicy:'tree-user-history/v3',environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',TASK_TREE_CONTEXT_NODE_ID:'BRANCH',TASK_TREE_CONTEXT_TREE_FILE:'subtrees/worker.md'},tools:[schema('task_tree_focus')]});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 const context=state.requests[0].messages.find(m=>m.role==='system'&&m.content.includes('【当前任务树状态】'));
 assert.ok(context);assert.doesNotMatch(context.content,/"treeId":"execution"/);assert.match(context.content,/省略.*treeId/);
 assert.match(context.content,/subtrees\/worker[.]md/);
});

test('completion reviewer can read its exact archived web evidence without granting other home files',async t=>{
 const page={url:'https://example.org/review-study',status:200,title:'study',content:'background\n'.repeat(12000)+'REVIEW-FACT=42\n',links:[],truncated:false,bytes:132020};
 let source;
 const verdict={verdict:'pass',goalSatisfied:true,reason:'核对到42',evidence:['真实来源尾部事实42']};
 const state=await run(t,[json({tool_calls:[call('fetch_url',{url:page.url},'web-review')]},'tool_calls'),init=>{
  source=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.role==='tool').content).source;
  return json({tool_calls:[call('read_file',{path:source.textPath},'source-fact')]},'tool_calls');
 },init=>{
  const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.role==='tool').content);assert.equal(receipt.content,'REVIEW-FACT=42');
  return json({tool_calls:[call('completion_review_submit',verdict)]},'tool_calls');
 }],{completionReview:true,tools:[schema('fetch_url'),schema('read_file')],toolHandler:async(name,args)=>name==='fetch_url'?page:{path:args.path,content:(await readFile(args.path,'utf8')).match(/REVIEW-FACT=\d+/)[0]}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.deepEqual(JSON.parse(state.result.structuredOutput),verdict);assert.equal(state.requests.length,3);
});


test('review model can read its own generated test artifact through the native read boundary', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
  const cwd=await mkdtemp(path.join(root,'review-generated-artifact-'));
  let artifact,executed=0;
  const state=await run(t,[
    json({tool_calls:[call('completion_review_verify',{command:'mkdir -p outputs && echo verified > outputs/report.txt',testWorkspace:true,yieldMs:30000},'verify-copy')]},'tool_calls'),
    init=>{const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.name==='completion_review_verify').content);
      assert.equal(receipt.exitCode,0,receipt.stderr);artifact=path.join(receipt.verificationPath,'outputs/report.txt');
      return json({tool_calls:[call('read_file',{path:artifact},'read-artifact')]},'tool_calls');},
    init=>{const receipt=JSON.parse(JSON.parse(init.body).messages.findLast(m=>m.name==='read_file').content);
      assert.match(receipt.content,/verified/);
      return json({tool_calls:[call('completion_review_submit',{verdict:'pass',goalSatisfied:true,reason:'本轮测试产物已核实',evidence:['报告读取成功']})]},'tool_calls');}
  ],{cwd,completionReview:true,tools:[schema('read_file')],toolHandler:async(_name,args)=>{executed++;return {content:await readFile(args.path,'utf8')};}});
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(executed,1);
  await assert.rejects(readFile(artifact),{code:'ENOENT'});
});

test('a merge-only turn finishes at the host index gate after its last successful mutation without an acknowledgement round',async t=>{
 let staged=false;
 const state=await run(t,[json({tool_calls:[call('merge_conflict_resolve',{path:'report.md',content:'merged'})]},'tool_calls')],{
  executionMode:'merge-conflict',persistDialogue:false,runtimeToolNames:[],tools:[schema('merge_conflict_resolve')],
  toolHandler:async()=>{staged=true;return {staged:true,remaining:[]};},completionGuard:async()=>staged?null:{message:'index unresolved',signature:'before'}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,1);
 assert.ok(state.notifications.some(n=>n.method==='execution/delivery'&&n.params.status==='resolved'));
});

test('an authored merge batch finishes without a redundant model acknowledgement after the index gate passes',async t=>{
 let staged=false;
 const state=await run(t,[json({tool_calls:[call('merge_conflict_write_hunks',{path:'report.md',decisions:[{hunkId:'v:0',content:'both',reason:'保留双方'}]})]},'tool_calls')],{
  executionMode:'merge-conflict',persistDialogue:false,runtimeToolNames:[],tools:[schema('merge_conflict_write_hunks')],
  toolHandler:async()=>{staged=true;return {staged:true,remaining:[]};},completionGuard:async()=>staged?null:{message:'index unresolved',signature:'before'}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,1);
 assert.ok(state.notifications.some(n=>n.method==='execution/delivery'&&n.params.status==='resolved'));
});

test('a merge-only turn keeps running when its real index gate is unresolved after a successful partial write',async t=>{
 let writes=0;
 const state=await run(t,[json({tool_calls:[call('merge_conflict_replace',{oldText:'first',newText:'one'})]},'tool_calls'),json({tool_calls:[call('merge_conflict_replace',{oldText:'second',newText:'two'})]},'tool_calls')],{
  executionMode:'merge-conflict',persistDialogue:false,runtimeToolNames:[],tools:[schema('merge_conflict_replace')],
  toolHandler:async()=>({staged:++writes===2,remaining:writes===2?[]:['report.md']}),completionGuard:async()=>writes===2?null:{message:'index unresolved',signature:String(writes)}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(writes,2);assert.equal(state.requests.length,2);
});

test('merge transient observation feedback reaches exactly its next request without accumulating in dialogue',async t=>{
 let feedback='',reads=0;
 const state=await run(t,[
  json({tool_calls:[call('merge_conflict_read',{path:'a'},'r1')]},'tool_calls'),
  init=>{const messages=JSON.parse(init.body).messages;assert.equal(messages.filter(m=>m.content==='REPEATED_OBSERVATION').length,1);return json({tool_calls:[call('merge_conflict_read',{path:'a'},'r2')]},'tool_calls');},
  init=>{assert.ok(!JSON.parse(init.body).messages.some(m=>m.content==='REPEATED_OBSERVATION'));return json({tool_calls:[call('merge_conflict_resolve_hunks',{path:'a',decisions:[]},'apply')]},'tool_calls');}
 ],{executionMode:'merge-conflict',persistDialogue:false,runtimeToolNames:[],tools:['merge_conflict_read','merge_conflict_resolve_hunks'].map(schema),
  requestContext:()=>feedback?[{role:'system',content:feedback}]:[],
  toolHandler:async name=>{if(name==='merge_conflict_read'){feedback=++reads===1?'REPEATED_OBSERVATION':'';return {ok:true};}return {staged:true,remaining:[]};},
  completionGuard:async()=>null});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,3,'no acknowledgement round after batch staging');
 assert.ok(!state.result.messages.some(m=>m.content==='REPEATED_OBSERVATION'));
 assert.ok(state.notifications.some(n=>n.method==='execution/capacity-acquired'&&n.params.waitMs>=0));
 assert.equal(state.result.timing.capacityAcquisitions.length,3,'each inference reacquires after tool execution');
});

test('merge file reads overlap before a batch mutation barrier',async t=>{
 const spans=[];
 const state=await run(t,[json({tool_calls:[call('merge_conflict_read',{path:'a'},'a'),call('merge_conflict_read_hunks',{path:'b'},'b'),call('merge_conflict_resolve_hunks',{path:'b'},'write')]},'tool_calls')],{
  executionMode:'merge-conflict',persistDialogue:false,runtimeToolNames:[],tools:['merge_conflict_read','merge_conflict_read_hunks','merge_conflict_resolve_hunks'].map(schema),
  toolHandler:async(name,args)=>{const span={name,start:performance.now()};spans.push(span);await new Promise(r=>setTimeout(r,25));span.end=performance.now();return {staged:name==='merge_conflict_resolve_hunks',remaining:[]};},completionGuard:async()=>null});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.ok(Math.max(spans[0].start,spans[1].start)<Math.min(spans[0].end,spans[1].end));
 assert.ok(spans[2].start>=Math.max(spans[0].end,spans[1].end));assert.equal(state.requests.length,1);
});


test('repeated truncated calls recover through smaller operations without replaying completed writes',async t=>{
  const writes=[];
  const destination=path.join(root,'recovered-chunks.txt');
  const fragment=()=>json({tool_calls:[{id:'partial',type:'function',function:{name:'record',arguments:'{"value":"UNFINISHED_PAYLOAD'}}]},'length');
  const state=await run(t,[json({tool_calls:[call('record',{value:'saved'},'saved')]},'tool_calls'),fragment(),fragment(),
    json({tool_calls:[call('record',{value:'chunk-1'},'part1')]},'tool_calls'),
    json({tool_calls:[call('record',{value:'chunk-2'},'part2')]},'tool_calls'),json({content:'完成'})],{
    tools:[schema('record')],toolHandler:async(_name,args)=>{writes.push(args.value);await writeFile(destination,writes.join('\n'));return {ok:true,saved:args.value};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.deepEqual(writes,['saved','chunk-1','chunk-2']);
  assert.equal(await readFile(destination,'utf8'),'saved\nchunk-1\nchunk-2');
  assert.equal(state.requests[2].tool_choice,'required');
  assert.equal(state.requests[2].parallel_tool_calls,false);
  assert.equal(state.requests[3].tool_choice,'required');
  assert.equal(state.requests[3].parallel_tool_calls,false);
  assert.ok(state.requests[3].messages.some(m=>m.role==='tool'&&m.content.includes('saved')));
  assert.ok(!JSON.stringify(state.requests[3].messages).includes('UNFINISHED_PAYLOAD'));
  assert.equal(state.requests[3].messages.filter(m=>m.content?.startsWith('【工具调用恢复】')).length,1);
  assert.equal(state.requests[4].tool_choice,'auto','normal batching resumes after a real successful operation');
  assert.ok(state.notifications.some(n=>n.method==='model/tool-recovery'&&n.params.stage==='decompose'));
});

test('repeated truncated calls use a configured alternate route after rebuilding and decomposition',async t=>{
  let writes=0;
  const fragment=()=>json({tool_calls:[{id:'partial',type:'function',function:{name:'record',arguments:'{"value":"'}}]},'length');
  const state=await run(t,[fragment(),fragment(),fragment(),json({content:'换路由后先用简短参数重建调用'}),json({tool_calls:[call('record',{value:'done'})]},'tool_calls'),json({content:'完成'})],{
    environment:{MODEL_AGENT_MAIN_BASE_URL:'https://first.invalid',MODEL_AGENT_MAIN_FALLBACK_BASE_URLS:'https://second.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model'},
    tools:[schema('record')],toolHandler:async()=>{writes++;return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(writes,1);
  assert.match(state.requestUrls[3],/^https:\/\/second\.invalid/);
  assert.ok(state.requests.every(request=>request.model==='test-model'));
});

test('tool recovery does not accept a prose success claim in place of the unfinished operation',async t=>{
  let writes=0;
  const state=await run(t,[json({tool_calls:[{id:'partial',type:'function',function:{name:'record',arguments:'{"value":"'}}]},'length'),
    json({content:'已经完成'}),json({tool_calls:[call('record',{value:'actual'})]},'tool_calls'),json({content:'真实完成'})],{
    tools:[schema('record')],toolHandler:async()=>{writes++;return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(writes,1);
  assert.equal(state.result.output,'真实完成');
});

test('diagnostic search does not erase an unfinished mutation or turn reasoning into delivery',async t=>{
  let writes=0;
  const state=await run(t,[json({tool_calls:[{id:'partial',type:'function',function:{name:'record',arguments:'{"value":"'}}]},'length'),
    json({tool_calls:[call('web_search',{query:'write smaller payload'})]},'tool_calls'),json({content:'找到了分段方法，可以完成'}),
    json({tool_calls:[call('record',{value:'actual'})]},'tool_calls'),json({content:'已真实写入'})],{
    tools:[schema('record'),schema('web_search')],toolHandler:async name=>{if(name==='record')writes++;return {ok:true,content:'small chunks'};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(writes,1);
  assert.equal(state.result.output,'已真实写入');
});

test('identical truncated tool arguments enter model diagnosis and keep working beyond eight fragments',async t=>{
  let completed=0;
  const fragment=id=>({id,type:'function',function:{name:'record',arguments:'{"value":"'}});
  const state=await run(t,[...Array.from({length:8},(_,i)=>json({tool_calls:[fragment(String(i))]},'length')),
    json({content:'原调用过大，应改为局部写入，先查询正确的分块方式。'}),
    json({tool_calls:[call('web_search',{query:'write file in chunks safely'})]},'tool_calls'),
    json({tool_calls:[call('record',{value:'small complete chunk'})]},'tool_calls'),json({content:'已实际保存，完成'})],{
    tools:[schema('record'),schema('web_search')],toolHandler:async name=>{if(name==='record')completed++;return {ok:true,content:name==='web_search'?'Use small exact writes':'saved'};}
  });
  assert.equal(completed,1);assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.result.output,'已实际保存，完成');
  // Diagnosis narrows to read-only evidence rather than closing the channel.
  const diagnoseTools=(state.requests[3].tools||[]).map(tool=>tool.function.name);
  assert.ok(diagnoseTools.includes('web_search'),'诊断请求仍带只读检索，能以证据说明原因');
  assert.ok(!diagnoseTools.includes('record'),'损坏的写入调用不在诊断请求里');
  assert.ok(state.requests[9].messages.some(m=>m.content?.includes('原调用过大')));
  assert.ok(state.requests[9].tools.some(tool=>tool.function.name==='web_search'));
  assert.ok(state.notifications.some(n=>n.method==='model/tool-recovery'&&n.params.stage==='diagnose'));
});

test('the first incomplete call retains search and alternate tools for model-selected repair',async t=>{
  const names=[];
  const state=await run(t,[json({tool_calls:[{id:'partial',type:'function',function:{name:'record',arguments:'{"value":"'}}]},'length'),
    json({tool_calls:[call('web_search',{query:'repair incomplete tool argument generation'})]},'tool_calls'),
    json({tool_calls:[call('record',{value:'fixed'})]},'tool_calls'),json({content:'完成'})],{
    tools:[schema('record'),schema('web_search')],toolHandler:async name=>{names.push(name);return {ok:true,content:'use smaller payload'};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.deepEqual(names,['web_search','record']);
  assert.ok(state.requests[1].tools.some(tool=>tool.function.name==='web_search'));
  assert.equal(state.requests[1].tool_choice,'required');
});

test('a length finish with schema-valid complete calls executes them rather than regenerating them',async t=>{
  const calls=[];
  const state=await run(t,[json({tool_calls:[call('record',{value:'complete'},'closed')]},'length'),json({content:'完成'})],{
    tools:[{type:'function',function:{name:'record',description:'record',parameters:{type:'object',required:['value'],properties:{value:{type:'string'}},additionalProperties:false}}}],
    toolHandler:async(_name,args)=>{calls.push(args.value);return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.deepEqual(calls,['complete']);
  assert.ok(state.requests[1].messages.some(m=>m.role==='tool'&&m.tool_call_id==='closed'));
  assert.equal(state.notifications.filter(n=>n.method==='model/tool-recovery').length,0);
});

test('closed but schema-invalid length calls and mixed incomplete batches are regenerated without side effects',async t=>{
  const writes=[];
  const schemaRecord={type:'function',function:{name:'record',description:'record',parameters:{type:'object',required:['value'],properties:{value:{type:'string'}},additionalProperties:false}}};
  const state=await run(t,[json({tool_calls:[call('record',{})]},'length'),
    json({tool_calls:[call('record',{value:'first'}),{id:'partial',type:'function',function:{name:'record',arguments:'{"value":"'}}]},'length'),
    json({tool_calls:[call('record',{value:'first'},'full')]},'tool_calls'),json({content:'完成'})],{
    tools:[schemaRecord],toolHandler:async(_name,args)=>{writes.push(args.value);return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.deepEqual(writes,['first']);
});

test('a completed read before an incomplete write does not misidentify search as recovered delivery',async t=>{
 const names=[];
 const state=await run(t,[json({tool_calls:[call('read_file',{path:'source.txt'}),{id:'partial',type:'function',function:{name:'record',arguments:'{"value":"'}}]},'length'),
   json({tool_calls:[call('web_search',{query:'small write'})]},'tool_calls'),json({content:'搜索完成'}),
   json({tool_calls:[call('record',{value:'actual'})]},'tool_calls'),json({content:'写入完成'})],{
   tools:[schema('read_file'),schema('record'),schema('web_search')],toolHandler:async name=>{names.push(name);return {ok:true,content:'evidence'};}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.deepEqual(names,['web_search','record']);
 assert.equal(state.result.output,'写入完成');
});

test('user cancellation still interrupts repeated incomplete-call diagnosis',async t=>{
  const controller=new AbortController();let completed=0;
  const fragment=()=>json({tool_calls:[{id:'partial',type:'function',function:{name:'record',arguments:'{"value":"'}}]},'length');
  const state=await run(t,[fragment(),fragment(),fragment(),init=>new Promise((_,reject)=>{
    init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true});setImmediate(()=>controller.abort());
  })],{signal:controller.signal,tools:[schema('record')],toolHandler:async()=>{completed++;return {ok:true};}});
  assert.equal(state.result.status,'stopped');assert.equal(completed,0);assert.equal(state.requests.length,4);
});

test('a complete length-capped structured result is validated and submitted without another generation',async t=>{
  const state=await run(t,[json({tool_calls:[call('structured_result_submit',{summary:'真实结果'})]},'length')],{
    outputSchema:{type:'object',properties:{summary:{type:'string'}},required:['summary'],additionalProperties:false}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,1);
  assert.deepEqual(JSON.parse(state.result.structuredOutput),{summary:'真实结果'});
});

test('truncation in a final-format repair restores the allowed diagnostic tools',async t=>{
  let searches=0;
  const state=await run(t,[json({content:'结果还需要整理'}),
    json({tool_calls:[{id:'partial',type:'function',function:{name:'structured_result_submit',arguments:'{"summary":"'}}]},'length'),
    json({tool_calls:[call('web_search',{query:'short structured tool result'})]},'tool_calls'),
    json({tool_calls:[call('structured_result_submit',{summary:'取证完成，完整结果'})]},'tool_calls')],{
    outputSchema:{type:'object',properties:{summary:{type:'string'}},required:['summary'],additionalProperties:false},
    tools:[schema('web_search')],toolHandler:async()=>{searches++;return {ok:true,content:'complete evidence'};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(searches,1);
  assert.ok(state.requests[2].tools.some(tool=>tool.function.name==='web_search'));
  assert.deepEqual(JSON.parse(state.result.structuredOutput),{summary:'取证完成，完整结果'});
});

test('different growing tool arguments still recover and completed actions are not replayed',async t=>{
  let completed=0;
  const partial=args=>({id:'partial',type:'function',function:{name:'record',arguments:args}});
  const state=await run(t,[json({tool_calls:[partial('{"value":"a')]},'length'),json({tool_calls:[partial('{"value":"abc')]},'length'),
    json({tool_calls:[call('record',{value:'abcdef'})]},'tool_calls'),json({content:'完成'})],{
    tools:[schema('record')],toolHandler:async()=>{completed++;return {ok:true};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(completed,1);assert.equal(state.requests.length,4);
});

test('supervision finishes after consuming a successful no-change coordination receipt',async t=>{
  let mutations=0;
  const state=await run(t,[json({tool_calls:[call('task_tree_coordinate',{reason:'无需调整'})]},'tool_calls'),json({content:'must not reach'})],{
    executionMode:'supervision',outputSchema:{type:'object',properties:{summary:{type:'string'}},required:['summary']},
    tools:[schema('task_tree_coordinate')],toolHandler:async()=>{mutations++;return {ok:true,changed:false,messages:[],taskIds:[]};}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,1);assert.equal(mutations,1);
  assert.equal(state.hooks.filter(h=>h.event==='Stop').length,1);
  assert.ok(JSON.parse(state.result.output).summary);
});

test('supervision stale-plan receipt permits inspection and one corrected coordination batch',async t=>{
  let calls=0;
  const state=await run(t,[json({tool_calls:[call('task_tree_coordinate')]},'tool_calls'),json({tool_calls:[call('task_tree_supervision_inspect')]},'tool_calls'),
    json({tool_calls:[call('task_tree_coordinate',{reason:'更正后提交'})]},'tool_calls'),json({content:'must not reach'})],{
    executionMode:'supervision',outputSchema:{type:'object',properties:{summary:{type:'string'}},required:['summary']},
    tools:[schema('task_tree_coordinate'),schema('task_tree_supervision_inspect')],toolHandler:async name=>name==='task_tree_coordinate'
      ?(++calls===1?{ok:true,applied:false,reasonCode:'DEPENDENCY_PLAN_STALE'}:{ok:true,messages:['a'],taskIds:[]}):{branches:[]}
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,3);assert.equal(calls,2);
});

function sustainedToolStream(insideString){
 let cancelled=false;
 return new Response(new ReadableStream({async start(controller){
  const frame=delta=>controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify({choices:[{delta}]})+'\n\n'));
  frame({tool_calls:[{index:0,id:'sustained',type:'function',function:{name:'record',arguments:insideString?'{"value":"':'{"value":"done"}'}}]});
  for(let i=0;i<50&&!cancelled;i++){
   await new Promise(resolve=>setTimeout(resolve,5));if(cancelled)return;
   frame({tool_calls:[{index:0,function:{arguments:' '.repeat(8)}}]});
  }
  if(cancelled)return;
  if(insideString)frame({tool_calls:[{index:0,function:{arguments:'"}'}}]});
  controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify({choices:[{delta:{},finish_reason:'tool_calls'}]})+'\n\ndata: [DONE]\n\n'));controller.close();
 },cancel(){cancelled=true;}}),{headers:{'content-type':'text/event-stream'}});
}

test('JSON padding cannot keep an incomplete transport alive indefinitely',async t=>{
 let calls=0;
 const state=await run(t,[()=>sustainedToolStream(false),()=>sustainedToolStream(false),json({tool_calls:[call('record',{value:'fixed'})]},'tool_calls'),json({content:'完成'})],{
  environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',MODEL_AGENT_MAIN_STREAM_IDLE_TIMEOUT_MS:'80'},
  tools:[schema('record')],toolHandler:async()=>{calls++;return {ok:true};}
 });
 assert.equal(state.requests.length,4);assert.equal(calls,1);assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.ok(state.result.timing.rounds.slice(0,2).every(r=>r.errorCode==='MODEL_STREAM_IDLE_TIMEOUT'));
});

test('three partially generated stalled tool streams still reach diagnostic recovery',async t=>{
 let calls=0;
 const state=await run(t,[...Array.from({length:3},()=>()=>sustainedToolStream(false)),json({tool_calls:[call('record',{value:'fixed'})]},'tool_calls'),json({content:'完成'})],{
  environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',MODEL_AGENT_MAIN_STREAM_IDLE_TIMEOUT_MS:'80'},
  tools:[schema('record')],toolHandler:async()=>{calls++;return {ok:true};}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(calls,1);
 assert.ok(state.notifications.some(n=>n.method==='model/tool-recovery'&&n.params.stage==='diagnose'));
});

test('JSON whitespace inside a code string remains useful generation and is not interrupted',async t=>{
 let calls=0;
 const state=await run(t,[()=>sustainedToolStream(true),json({content:'完成'})],{
  environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',MODEL_AGENT_MAIN_STREAM_IDLE_TIMEOUT_MS:'80'},
  tools:[schema('record')],toolHandler:async(_name,args)=>{calls++;assert.equal(args.value,' '.repeat(400));return {ok:true};}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2);assert.equal(calls,1);
});

test('trickling tool arguments recover without executing the abandoned call',async t=>{
 let cancelled=false;
 const executed=[];
 const slow=()=>new Response(new ReadableStream({
  async start(controller){
   const push=(delta,finish_reason)=>controller.enqueue(new TextEncoder().encode(
    'data: '+JSON.stringify({choices:[{delta,finish_reason}]})+'\n\n'));
   push({tool_calls:[{index:0,id:'very-slow',function:{name:'record',arguments:'{"value":"'}}]});
   for(let i=0;i<12;i++){
    await new Promise(resolve=>setTimeout(resolve,15));
    if(cancelled)return;
    push({tool_calls:[{index:0,function:{arguments:'字'}}]});
   }
   push({tool_calls:[{index:0,function:{arguments:'"}'}}]},'tool_calls');
   controller.close();
  },
  cancel(){cancelled=true;}
 }),{headers:{'content-type':'text/event-stream'}});
 const state=await run(t,[slow,json({tool_calls:[call('record',{value:'重新生成'})]},'tool_calls'),json({content:'完成'})],{
  environment:{...glmEnvironment,MODEL_AGENT_MAIN_STREAM_IDLE_TIMEOUT_MS:'100'},
  tools:[schema('record')],toolHandler:async(_name,args)=>{executed.push(args.value);return {ok:true};}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(cancelled,true);
 assert.deepEqual(executed,['重新生成']);
 assert.equal(state.result.timing.rounds[0].errorCode,'MODEL_STREAM_IDLE_TIMEOUT');
 assert.ok(!state.requests[1].messages.some(message=>message.tool_calls?.some(call=>call.id==='very-slow')));
});

test('a failed delegated host operation returns its retained evidence to execution instead of ending the parent',async t=>{
 const state=await run(t,[json({tool_calls:[call('task_tree_plan_execute',{jobs:[]},'delegate')]},'tool_calls'),
  json({tool_calls:[call('exec_command',{cmd:'repair-infrastructure-and-reuse-candidate'})]},'tool_calls'),json({content:'复用候选，实际修复基础设施后完成'})],{
  tools:['task_tree_plan_execute','exec_command'].map(schema),toolHandler:async name=>name==='task_tree_plan_execute'
   ?{ok:false,hostCompletion:{status:'failed',output:'候选保留在 /retained/existing',error:{code:'DELEGATION_PREPARATION_FAILED',message:'共享目录需要修复'}}}:{ok:true}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,3);
 const receipt=JSON.parse(state.requests[1].messages.find(m=>m.role==='tool'&&m.name==='task_tree_plan_execute').content);
 assert.equal(receipt.ok,false);assert.match(JSON.stringify(receipt),/retained\/existing/);
});
test('an unverified delegated review interruption returns to execution with its real error identity',async t=>{
 const state=await run(t,[json({tool_calls:[call('task_tree_plan_execute',{jobs:[]})]},'tool_calls'),
  json({tool_calls:[call('exec_command',{cmd:'diagnose-retained-review-environment'})]},'tool_calls'),json({content:'定位环境问题，原成果保持'})],{
  tools:['task_tree_plan_execute','exec_command'].map(schema),toolHandler:async name=>{
   if(name==='task_tree_plan_execute')throw Object.assign(new Error('review environment missing cwd'),{code:'COMPLETION_REVIEW_FAILED',failureCategory:'workspace-unavailable'});
   return {ok:true};
  }});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,3);
 const receipt=JSON.parse(state.requests[1].messages.find(m=>m.role==='tool').content);assert.equal(receipt.code,'COMPLETION_REVIEW_FAILED');
});

test('delivery-required recovery can temporarily diagnose without tool schema and then restore actual execution',async t=>{
 let writes=0;
 const fragment=id=>json({tool_calls:[{id,type:'function',function:{name:'record',arguments:'{"value":"'}}]},'length');
 const state=await run(t,[json({content:'尚需实际交付'}),fragment('one'),fragment('two'),fragment('three'),
  json({content:'大参数始终无法完整生成，应先查分段写入方法再提交小调用。'}),
  json({tool_calls:[call('web_search',{query:'small file patch'})]},'tool_calls'),
  json({tool_calls:[call('record',{value:'actual'})]},'tool_calls'),json({content:'核心产物已实际保存'})],{
  allowAnswerOnly:false,tools:['record','web_search'].map(schema),
  completionGuard:async()=>writes?null:{status:'missing',signature:'required-record',message:'缺少核心写入'},
  toolHandler:async name=>{if(name==='record')writes++;return {ok:true,results:[{url:'https://example.org/small-patch'}]};}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(writes,1);
 // Diagnosis keeps the read-only surface: a damaged write call needs a smaller
 // toolbox, not a blind one, so the search that finds the fix is still possible.
 const diagnoseTools=(state.requests[4].tools||[]).map(t=>t.function.name);
 assert.ok(diagnoseTools.includes('web_search'),'诊断阶段仍可检索证据，而不是被迫空口分析');
 assert.ok(!diagnoseTools.includes('record'),'损坏的写入工具在诊断阶段不开放');
 assert.ok(state.requests[5].tools.some(t=>t.function.name==='record'));
});

test('an unverified nested external blocker label cannot bypass the parent recovery process',async t=>{
 const state=await run(t,[json({tool_calls:[call('task_tree_plan_execute')]},'tool_calls'),json({tool_calls:[call('exec_command',{cmd:'inspect-safe-alternative'})]},'tool_calls'),json({content:'核对替代方案后继续原目标'})],{
  tools:['task_tree_plan_execute','exec_command'].map(schema),toolHandler:async name=>{
   if(name==='task_tree_plan_execute')throw Object.assign(new Error('外部条件缺失'),{code:'COMPLETION_REVIEW_FAILED',failureCategory:'review-blocked',review:{verdict:'blocked',reason:'只看了当前目录'}});
   return {ok:true};
  }});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,3);
});

test('a nonessential malformed operation can be explicitly skipped after goal assessment without blocking core delivery',async t=>{
 const core=path.join(root,'nonessential-fragment-core.txt');let commands=0;
 const fragment=id=>json({tool_calls:[{id,type:'function',function:{name:'record',arguments:'{"optional":"'}}]},'length');
 const assessment={essential:false,goalImpact:'核心文件已真实写入，此失败仅影响额外装饰记录',whyNonessential:'用户要求交付核心文件，没有要求额外装饰记录'};
 const state=await run(t,[json({tool_calls:[call('exec_command',{cmd:'write-core'})]},'tool_calls'),fragment('one'),fragment('two'),fragment('three'),
  json({content:JSON.stringify({recoveryDisposition:'skip-nonessential',...assessment})}),json({content:'核心交付完成，已跳过非关键装饰记录'})],{
  allowAnswerOnly:false,tools:['record','exec_command'].map(schema),completionGuard:async()=>await readFile(core,'utf8').catch(()=>null)==='actual-core'?null:'核心文件仍缺失',
  toolHandler:async name=>{assert.equal(name,'exec_command');commands++;await writeFile(core,'actual-core');return {ok:true};}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(commands,1);assert.equal(state.requests.length,6);
 assert.ok(state.notifications.some(n=>n.method==='model/tool-recovery'&&n.params.stage==='skip-nonessential'));
});

test('skipping an optional malformed operation cannot certify a missing core deliverable',async t=>{
 const core=path.join(root,'skip-still-requires-core.txt');let writes=0,missingChecks=0;
 const fragment=id=>json({tool_calls:[{id,type:'function',function:{name:'record',arguments:'{"optional":"'}}]},'length');
 const state=await run(t,[fragment('one'),fragment('two'),fragment('three'),
  json({content:JSON.stringify({recoveryDisposition:'skip-nonessential',essential:false,
   goalImpact:'装饰记录与核心文件内容无关',whyNonessential:'原目标不要求此装饰记录，核心文件仍需交付'})}),
  json({content:'可选操作已跳过，准备结束'}),
  json({tool_calls:[call('exec_command',{cmd:'write-required-core'})]},'tool_calls'),json({content:'核心文件现已交付'})],{
  allowAnswerOnly:false,tools:['record','exec_command'].map(schema),
  completionGuard:async()=>{
   if(await readFile(core,'utf8').catch(()=>null)==='required-core')return null;
   missingChecks++;return {status:'missing',signature:'required-core',message:'核心文件仍缺失，跳过装饰不代表目标完成'};
  },
  toolHandler:async name=>{assert.equal(name,'exec_command');writes++;await writeFile(core,'required-core');return {ok:true};}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.ok(missingChecks>0);assert.equal(writes,1);assert.equal(state.requests.length,7);
 assert.equal(await readFile(core,'utf8'),'required-core');
});


test('RPM cooldown without Retry-After is shared instead of consuming retries in a short burst',async t=>{
 let writes=0;const directory=path.join(root,'rpm-real-path');
 const state=await run(t,[json({tool_calls:[call('edit_file')]},'tool_calls'),
  new Response(JSON.stringify({error:{message:'当前 RPM 已达上限，请稍后重试'}}),{status:429}),json({content:'完成'})],{
  providerCircuitOptions:{directory,rateLimitWindowMs:800,rateLimitSpacingMs:25},
  tools:[schema('edit_file')],toolHandler:async()=>{writes++;return {ok:true};}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 const retry=state.notifications.find(n=>n.method==='model/request-retrying'&&n.params.status===429);
 assert.ok(retry.params.delayMs>=790,JSON.stringify(retry));
 assert.equal(writes,1,'cooldown must retry inference only, never completed tools');
 assert.equal(state.requests.length,3);
});

test('429 cooldown releases inference capacity and reacquires before resuming without replaying tools',async t=>{
 let writes=0,waiting=0,fetches=0,coolingActive;const directory=path.join(root,'rpm-capacity-release');
 const response=()=>{fetches++;assert.equal(capacityBroker.stats().active,1,'real fetch owns one host slot');return json({content:'完成'});};
 const state=await run(t,[json({tool_calls:[call('edit_file')]},'tool_calls'),new Response('RPM limit',{status:429}),response],{
  providerCircuitOptions:{directory,rateLimitWindowMs:60,rateLimitSpacingMs:1},tools:[schema('edit_file')],
  toolHandler:async()=>{writes++;return {ok:true};},
  onNotification:n=>{if(n.method==='model/request-retrying'&&n.params.status===429){waiting++;coolingActive=capacityBroker.stats().active;}}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(waiting,1);assert.equal(writes,1);assert.equal(fetches,1);
 assert.equal(coolingActive,0,'shared cooldown cannot occupy a scarce inference slot');
 assert.equal(state.requests.length,3);assert.deepEqual(state.requests[1].messages,state.requests[2].messages);
});

test('Stop during a shared 429 admission cancels without retaining capacity or launching inference',async t=>{
 const {createProviderCircuit}=await import('./provider-circuit.js');const directory=path.join(root,'rpm-capacity-stop'),controller=new AbortController();
 const environment={MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model'};
 await createProviderCircuit(loadDeepSeekConfig(root,{environment}),{directory,rateLimitWindowMs:10000}).rateLimited();
 let observed;
 const state=await run(t,[],{environment,signal:controller.signal,providerCircuitOptions:{directory},onNotification:n=>{
  if(n.method==='model/request-retrying'&&n.params.reason==='provider-rate-limit'){
   observed=capacityBroker.stats().active;controller.abort(new DOMException('Stop','AbortError'));
  }
 }});
 assert.equal(state.result.status,'stopped');assert.equal(observed,0);assert.equal(state.requests.length,0);
});

test('503 exhaustion cools then probes and resumes the same model turn without replaying saved tools',async t=>{
 const directory=path.join(root,'availability-real-loop');let writes=0,loads=0;
 const state=await run(t,[json({tool_calls:[call('edit_file')]},'tool_calls'),
  ...Array.from({length:3},()=>gatewayFailure(503)),json({content:'原进度恢复完成'})],{
  providerCircuitOptions:{directory,cooldownMs:40},tools:[schema('edit_file')],
  runtimeFactory:async()=>{loads++;return {systemPrompt:'fixture',tools:[],hookSources:[],skillCount:0,hooks:async()=>({blocked:false,context:''})};},
  toolHandler:async()=>{writes++;return {ok:true,saved:'checkpoint'};}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(writes,1);assert.equal(loads,1);assert.equal(state.requests.length,5);
 assert.deepEqual(state.requests[1].messages,state.requests[4].messages,'resume inference keeps the saved tool receipt and exact pending conversation');
 assert.ok(state.notifications.some(n=>n.method==='model/continuing'&&n.params.reason==='provider-availability'));
 const sent=state.notifications.filter(n=>n.method==='model/request-sent');
 assert.equal(state.result.timing.rounds.at(-1).attempts.length,1,'half-open recovery is a single probe');
 assert.equal(sent.length,5);
});

test('503 with Retry-After enters shared cooldown immediately instead of occupying a slot for repeated rejections',async t=>{
 const directory=path.join(root,'availability-hinted-loop');let coolingActive;
 const state=await run(t,[new Response('temporarily unavailable',{status:503,headers:{'retry-after':'0'}}),
  ()=>new Response('temporarily unavailable',{status:503,headers:{'retry-after':new Date(Date.now()+2000).toUTCString()}}),
  json({content:'原会话恢复'})],{providerCircuitOptions:{directory,cooldownMs:30},onNotification:n=>{
   if(n.method==='model/continuing'&&n.params.reason==='provider-availability')coolingActive=capacityBroker.stats().active;
  }});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.result.timing.rounds.length,2,'server cooldown hands off before another short retry');
 assert.equal(coolingActive,0);assert.equal(state.requests.length,3);
});

test('independent outages in a long turn each recover in place after a healthy intervening response',async t=>{
 let writes=0;const directory=path.join(root,'availability-separate-outages');
 const state=await run(t,[...Array.from({length:3},()=>gatewayFailure(503)),
  json({tool_calls:[call('edit_file')]},'tool_calls'),
  ...Array.from({length:3},()=>gatewayFailure(503)),json({content:'第二次恢复也完成'})],{
  providerCircuitOptions:{directory,cooldownMs:20},tools:[schema('edit_file')],
  toolHandler:async()=>{writes++;return {ok:true,saved:'once'};}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(writes,1);
 assert.equal(state.requests.length,8);
 assert.equal(state.notifications.filter(n=>n.method==='model/continuing'&&n.params.reason==='provider-availability').length,2);
});

test('a failed availability probe retains retryAt and session instead of a second short retry burst',async t=>{
 const directory=path.join(root,'availability-probe-failed');
 const state=await run(t,[...Array.from({length:4},()=>gatewayFailure(503)),json({content:'must remain unused'})],{
  providerCircuitOptions:{directory,cooldownMs:20}
 });
 assert.equal(state.requests.length,4,'three original attempts and one recovery probe only');
 assert.equal(state.result.error.providerFailureKind,'availability');assert.equal(state.result.error.httpStatus,503);
 assert.ok(state.result.error.retryAt>0);assert.ok(state.result.threadId);
 const resumed=await run(t,[json({content:'继续完成'})],{threadId:state.result.threadId,providerCircuitOptions:{directory,cooldownMs:20}});
 assert.equal(resumed.result.status,'completed',resumed.result.error?.message);assert.equal(resumed.requests.length,1);
 assert.equal(resumed.result.threadId,state.result.threadId);
});

const transportReset=()=>{throw new TypeError('fetch failed',{cause:Object.assign(new Error('connection reset before TLS'),{code:'ECONNRESET'})});};

test('exhausted connection resets cool down and resume the exact request without replaying saved tools',async t=>{
 const directory=path.join(root,'transport-availability-recovered');let writes=0;
 const state=await run(t,[json({tool_calls:[call('edit_file')]},'tool_calls'),transportReset,transportReset,transportReset,
  json({content:'已在原进度恢复'})],{providerCircuitOptions:{directory,cooldownMs:35},tools:[schema('edit_file')],
  toolHandler:async()=>{writes++;return {ok:true,saved:'checkpoint'};}});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.ok(state.notifications.some(n=>n.method==='model/continuing'&&n.params.reason==='provider-availability'),'an exhausted transport burst must enter shared cooldown');
 assert.equal(state.notifications.filter(n=>n.method==='model/continuing'&&n.params.reason==='api-recovery').length,0);
 assert.equal(state.result.timing.rounds.at(-1).attempts.length,1);
 assert.equal(writes,1);assert.equal(state.requests.length,5);
 assert.deepEqual(state.requests[1].messages,state.requests[4].messages);
});

test('a failed transport probe preserves the real cause and eligibility for durable recovery',async t=>{
 const directory=path.join(root,'transport-availability-down');
 const state=await run(t,[transportReset,transportReset,transportReset,transportReset,json({content:'must remain unused'})],
  {providerCircuitOptions:{directory,cooldownMs:25}});
 assert.equal(state.requests.length,4,'three short attempts and one shared recovery probe');
 assert.equal(state.result.error.providerFailureKind,'availability');
 assert.equal(state.result.error.causeCode,'ECONNRESET');
 assert.equal(state.result.error.httpStatus,undefined,'a connection failure did not return HTTP headers');
 assert.ok(state.result.error.retryAt>0);assert.ok(state.result.threadId);
});

test('Stop cancels availability waiting in the real model loop before any new upstream request',async t=>{
 const {createProviderCircuit}=await import('./provider-circuit.js');
 const directory=path.join(root,'availability-real-stop'),controller=new AbortController();let coolingActive;
 const environment={MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model'};
 await createProviderCircuit(loadDeepSeekConfig(root,{environment}),{directory,cooldownMs:10000}).failure({status:503});
 const state=await run(t,[],{environment,signal:controller.signal,providerCircuitOptions:{directory,cooldownMs:10000},
  onNotification:n=>{if(n.method==='model/continuing'&&n.params.reason==='provider-availability'){
   coolingActive=capacityBroker.stats().active;
   controller.abort(new DOMException('Stop','AbortError'));
  }}});
 assert.equal(state.result.status,'stopped');assert.equal(state.requests.length,0);assert.equal(coolingActive,0,'cooldown releases inference capacity');
});

test('availability errors carried inside HTTP 200 SSE retain temporary recovery semantics',async t=>{
 const directory=path.join(root,'availability-stream-fixture');
 const state=await run(t,[sse([{error:{status:503,message:'temporarily unavailable'}}]),json({content:'恢复完成'})],{
  providerCircuitOptions:{directory,cooldownMs:20}
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,2);
 assert.ok(state.notifications.some(n=>n.method==='model/continuing'&&n.params.reason==='provider-availability'));
});


test('a paced request keeps its healthy inference instead of hedging into account pressure',async t=>{
 const {createProviderCircuit}=await import('./provider-circuit.js');
 const directory=path.join(root,'rate-hedge-integration');
 const environment={...fallbackEnvironment};
 const config=loadDeepSeekConfig(root,{environment});
 await createProviderCircuit(config,{directory,rateLimitWindowMs:30,rateLimitSpacingMs:10}).rateLimited();
 t.mock.timers.enable({apis:['setTimeout']});
 const ready=Promise.withResolvers();let release;
 const pending=run(t,[()=>new Promise(resolve=>{release=resolve;ready.resolve();})],{environment,providerCircuitOptions:{directory}});
 await ready.promise;t.mock.timers.tick(45000);await new Promise(resolve=>setImmediate(resolve));
 release(json({content:'原请求完成'}));const state=await pending;
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,1);
});

test('repair completion does not force another Git scan or model round',async t=>{
 const project=await mkdtemp(path.join(os.tmpdir(),'repair-model-loop-'));t.after(()=>rm(project,{recursive:true,force:true}));
 const job={workerPath:project};
 const result=await run(t,[json({tool_calls:[call('structured_result_submit',{event:'completed',evidence:'执行结束'})]},'tool_calls')],{
 cwd:project,outputSchema:WORKER_RESULT_SCHEMA,completionGuard:createWorkerDeliveryGuard(job,{projectRoot:project})});
 assert.equal(result.result.status,'completed',result.result.error?.message);assert.equal(result.requests.length,1);
 assert.equal((result.result.timing.continuations||[]).filter(x=>x.reason==='delivery').length,0);
});

test('worker recovery remembers the failed evidence across unrelated success and command variants without an extra diagnosis round',async t=>{
 const command=cmd=>json({tool_calls:[call('exec_command',{cmd},cmd==='pwd'?'other':cmd.endsWith(' ')?'variant':'first')]},'tool_calls');
 const state=await run(t,[command('check input'),command('pwd'),command('check input '),init=>{
  const request=JSON.parse(init.body),recovery=request.messages.filter(m=>m.role==='system'&&m.content?.startsWith('【执行困难恢复】'));
  assert.equal(recovery.length,1);assert.match(recovery[0].content,/same-failure-evidence/);assert.match(recovery[0].content,/first/);assert.match(recovery[0].content,/variant/);
  assert.ok(request.tools.some(t=>t.function.name==='exec_command'));
  return json({tool_calls:[call('exec_command',{cmd:'apply verified alternative'},'repair')]},'tool_calls');
 },json({content:'真实替代路径完成'})],{tools:[schema('exec_command')],toolHandler:async(name,args)=>args.cmd.startsWith('check input')?{ok:false,exitCode:1,stderr:'ENOENT: required input missing'}:{ok:true,exitCode:0}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,5);
});
test('unrelated success does not hide a repeated read in the real model input',async t=>{
 const read=()=>json({tool_calls:[call('read_file',{path:'entry.js'})]},'tool_calls');
 const state=await run(t,[read(),json({tool_calls:[call('exec_command',{cmd:'pwd'})]},'tool_calls'),read(),init=>{
  assert.ok(JSON.parse(init.body).messages.some(m=>m.content?.startsWith('【重复观察回执】')));return json({content:'使用已有资料继续交付'});
 }],{tools:[schema('read_file'),schema('exec_command')],toolHandler:async name=>name==='read_file'?{ok:true,content:'same source'}:{ok:true,exitCode:0}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,4);
});

test('a command batch preserves all failed child references in one normal request without counting the envelope',async t=>{
 const batch=()=>json({tool_calls:[call('exec_commands',{commands:[{id:'a',command:'check A'},{id:'b',command:'check B'}]},'batch')]},'tool_calls');
 const state=await run(t,[batch(),init=>{
  const notices=JSON.parse(init.body).messages.filter(m=>m.content?.startsWith('【执行困难恢复】'));
  assert.equal(notices.length,1);assert.match(notices[0].content,/batch:a/);assert.match(notices[0].content,/batch:b/);
  assert.doesNotMatch(notices[0].content,/"toolName":"exec_commands"/);assert.doesNotMatch(notices[0].content,/repeatReason/);
  return json({tool_calls:[call('exec_command',{command:'fixed'},'fix')]},'tool_calls');
 },init=>{
  assert.equal(JSON.parse(init.body).messages.filter(m=>m.content?.startsWith('【执行困难恢复】')).length,0);
  return json({content:'替代实现已完成'});
 }],{tools:[schema('exec_command')],toolHandler:async(_name,args)=>args.command==='fixed'?{ok:true,exitCode:0}:{ok:false,exitCode:1,stderr:args.command==='check A'?'missing A':'missing B'}});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,3);
});

test('the next normal worker request offers registered parallel recovery after a consumed repeated blocker',async t=>{
 const fail=id=>json({tool_calls:[call('exec_command',{command:'check missing input'},id)]},'tool_calls');
 const state=await run(t,[fail('first'),fail('again'),init=>{
  const request=JSON.parse(init.body),notices=request.messages.filter(m=>m.content?.startsWith('【执行困难恢复】'));
  assert.equal(notices.length,1);assert.match(notices[0].content,/5/);assert.match(notices[0].content,/task_tree_split_work/);assert.match(notices[0].content,/后继/);
  assert.match(notices[0].content,/不同预测/);assert.match(notices[0].content,/最小区分实验/);
  assert.ok(request.tools.some(x=>x.function.name==='exec_command'));assert.ok(request.tools.some(x=>x.function.name==='task_tree_split_work'));
  return json({content:'已有明确修法，直接修复，不凑五个人'});
 }],{tools:[schema('exec_command'),schema('task_tree_split_work')],toolHandler:async()=>({ok:false,exitCode:1,stderr:'source is missing'})});
 assert.equal(state.result.status,'completed',state.result.error?.message);assert.equal(state.requests.length,3);
 assert.equal(state.requests[1].messages.filter(m=>m.content?.startsWith('【执行困难恢复】')&&m.content.includes('【受阻方法选择】')).length,0);
});

test('a solo recovery really reads the bundled method and repairs a file through its original runtime',async t=>{
 const project=await mkdtemp(path.join(os.tmpdir(),'solo-recovery-method-'));
 t.after(()=>rm(project,{recursive:true,force:true}));
 await writeFile(path.join(project,'app.cjs'),"throw new Error('missing result');\n");
 const command=`"${process.execPath}" app.cjs`;
 let callNumber=0;
 const execute=command=>json({tool_calls:[call('exec_command',{command},`solo-${++callNumber}`)]},'tool_calls');
 const state=await run(t,[execute(command),execute(command),init=>{
  const request=JSON.parse(init.body),notice=request.messages.find(m=>m.content?.includes('【受阻方法选择】'));
  assert.ok(notice?.content.includes('evidence-driven-recovery'));
  assert.ok(!notice.content.includes('task_tree_split_work'));
  return json({tool_calls:[call('skills_read',{name:'evidence-driven-recovery'})]},'tool_calls');
 },init=>{
  const receipts=JSON.parse(init.body).messages.filter(m=>m.role==='tool'&&m.name==='skills_read');
  assert.equal(receipts.length,1);assert.ok(receipts[0].content.includes('## 从失败中找能区分的方法'));
  return execute(`"${process.execPath}" -e "require('node:fs').writeFileSync('app.cjs','console.log(42)')"`);
 },execute(command),json({content:'原入口已实际输出42'})],{
  cwd:project,runtimeToolNames:['exec_command','skills_read'],runtimeFactory:async()=>{
   const {createAgentRuntime}=await import('./agent-runtime.js');
   return createAgentRuntime({cwd:project,homeDir:project,codexHome:path.join(project,'.codex'),
    treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});
  }});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(await readFile(path.join(project,'app.cjs'),'utf8'),'console.log(42)');
 assert.ok(state.notifications.some(n=>n.method==='tool/completed'&&n.params.toolName==='exec_command'&&n.params.result.stdout?.trim()==='42'));
 assert.equal(state.requests.length,6,'only action/receipt turns, no injected reflection requests');
});


test('resuming an unanswered identical worker assignment does not append it twice',async t=>{
 const prompt='【Task Tree · Isolated Parallel Worker】\nTask id: publish\nTask: 切换API，保留成功记录';
 const original=appendHostAssignment([],prompt,{runId:'assignment-run',taskId:'publish',generation:1}),saved=[];
 const before=JSON.stringify(original);
 const state=await run(t,[json({content:'已完成切换'})],{prompt,threadId:'deepseek-00000000-0000-4000-8000-000000000001',
  environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',
   TASK_TREE_DIAGNOSTICS_RUN_ID:'assignment-run',TASK_TREE_DIAGNOSTICS_TASK_ID:'publish',TASK_TREE_CONTEXT_GENERATION:'1'},
  runtime:{loadDialogue:async()=>original,saveDialogue:async(id,messages)=>saved.push(messages)}});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests[0].messages.filter(m=>m.role==='user'&&m.content===prompt).length,1);
 assert.equal(JSON.stringify(original),before);
 assert.equal(saved.at(-1).filter(m=>m.role==='user'&&m.content===prompt).length,1);
});

test('after a completed turn a repeated host contract becomes a short continuation while private provenance stays off wire',async t=>{
 const prompt='FULL_HOST_CONTRACT_'+ '实际分工'.repeat(10000),identity={runId:'run',taskId:'leaf',generation:1};
 const archive=[...appendHostAssignment([],prompt,identity),{role:'assistant',content:'已有代码与验证'},
  {role:'user',content:'保留患者资料，请修复错误'}];
 let saved;
 const state=await run(t,[json({content:'按原成果完成返修'})],{prompt,threadId:'deepseek-00000000-0000-4000-8000-000000000002',historyPolicy:'tree-user-history/v3',
  environment:{MODEL_AGENT_MAIN_BASE_URL:'https://isolated.invalid',MODEL_AGENT_MAIN_API_KEY:'test-only',MODEL_AGENT_MAIN_MODEL:'test-model',
   TASK_TREE_DIAGNOSTICS_RUN_ID:'run',TASK_TREE_DIAGNOSTICS_TASK_ID:'leaf',TASK_TREE_CONTEXT_GENERATION:'1'},
  runtime:{loadDialogue:async()=>archive,saveDialogue:async(_id,messages)=>{saved=messages;}}});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 const wire=state.requests[0].messages;
 assert.equal(wire.filter(m=>m.content===prompt).length,1);
 assert.ok(wire.some(m=>m.content==='保留患者资料，请修复错误'));
 assert.match(wire.filter(m=>m.role==='user').at(-1).content,/宿主续接/);
 assert.ok(wire.every(m=>!Object.hasOwn(m,'hostAssignment')));
 assert.equal(saved.filter(m=>m.content===prompt).length,1);
 assert.equal(saved.find(m=>m.content===prompt).hostAssignment.taskId,'leaf');
});


// DNS failures belong to the connection-attempt boundary, not the whole turn.
const dnsFailure = () => { throw new TypeError('fetch failed', {cause:{code:'ENOTFOUND',syscall:'getaddrinfo',hostname:'missing.invalid'}}); };
test('DNS failure advances to a configured endpoint without replaying a saved write',async t=>{
 let writes=0;
 const state=await run(t,[json({tool_calls:[call('task_tree_write')]},'tool_calls'),dnsFailure,json({content:'完成'})],{
  environment:fallbackEnvironment,tools:[schema('task_tree_write')],toolHandler:async()=>{writes++;return {ok:true,saved:true};}});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(writes,1);assert.equal(state.hooks.filter(h=>h.event==='UserPromptSubmit').length,1);
 assert.deepEqual(state.requestUrls.slice(1),['https://primary.invalid/v1/chat/completions','https://backup-a.invalid/v1/chat/completions']);
 assert.deepEqual(state.requests[1],state.requests[2]);
});

test('DNS failure in a hedge does not cancel the original pending healthy response',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date']});
 let release,started;const ready=new Promise(r=>started=r);
 const pending=run(t,[init=>new Promise(resolve=>{release=()=>resolve(json({content:'原请求完成'}));started();}),dnsFailure],{environment:fallbackEnvironment});
 await ready;t.mock.timers.tick(45000);await new Promise(r=>setImmediate(r));
 release();const state=await pending;
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.result.output,'原请求完成');assert.equal(state.requests.length,2);
});

test('a failed last DNS endpoint cannot suppress the existing single connection recovery burst',async t=>{
 const connect=()=>{throw new TypeError('fetch failed',{cause:{code:'UND_ERR_CONNECT_TIMEOUT'}});};
 const state=await run(t,[connect,connect,dnsFailure,json({content:'恢复完成'})],{environment:fallbackEnvironment});
 assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.requests.length,4);assert.deepEqual(state.requests[0],state.requests[3]);
 assert.deepEqual(state.result.timing.rounds[0].attempts.map(x=>x.errorCode),['UND_ERR_CONNECT_TIMEOUT','UND_ERR_CONNECT_TIMEOUT','ENOTFOUND']);
});

test('persistent DNS errors stop at the existing attempt budget and name every attempted host',async t=>{
 const state=await run(t,Array.from({length:6},()=>dnsFailure),{environment:fallbackEnvironment});
 assert.equal(state.result.status,'failed');assert.equal(state.requests.length,6);
 assert.equal(state.result.error.code,'ENOTFOUND');assert.equal(state.result.error.stage,'model-request');
 for(const host of ['primary.invalid','backup-a.invalid','backup-b.invalid'])assert.ok(state.result.error.message.includes(host),state.result.error.message);
 assert.match(state.result.error.message,/域名解析/);assert.doesNotMatch(state.result.error.message,/test-only|chat\/completions/);
 assert.equal(state.notifications.filter(n=>n.method==='tool/started').length,0);
});

test('the model receives unchanged complete command output once while each tool execution has its own receipt',async t=>{
  const stdout='verified result payload ✓\n'.repeat(250);
  const seen=[];
  const state=await run(t,[
    json({tool_calls:[call('exec_command',{},'check-1')]},'tool_calls'),
    json({tool_calls:[call('exec_command',{},'check-2')]},'tool_calls'),
    json({content:'两次实际检查均通过。'})
  ],{
    tools:[schema('exec_command')],
    toolHandler:async name=>{
      seen.push(name);
      return {ok:true,exitCode:0,stdout,stderr:'',elapsedMs:seen.length};
    }
  });
  assert.equal(state.result.status,'completed',state.result.error?.message);
  assert.equal(state.requests.length,3);
  assert.deepEqual(seen,['exec_command','exec_command']);
  const receipts=state.requests[2].messages.filter(m=>m.role==='tool');
  assert.equal(JSON.parse(receipts[0].content).stdout,stdout);
  assert.equal(receipts[0].content,state.requests[1].messages.find(m=>m.role==='tool').content);
  const latest=JSON.parse(receipts[1].content);
  assert.equal(latest.outputReference?.toolCallId,'check-1');
  assert.equal(latest.exitCode,0);
  assert.equal(latest.elapsedMs,2);
  assert.equal(latest.stdout,undefined);
  assert.ok(Buffer.byteLength(receipts[0].content)-Buffer.byteLength(receipts[1].content)>6000);
});


test('slow dialogue persistence coalesces background flush bursts before projecting full history',async t=>{
 let flush,release,entered,saves=0,snapshots=0;
 const archive=[{role:'user',content:'原始问题'}];
 const ready=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
 const nativeInterval=globalThis.setInterval,nativeStringify=JSON.stringify;
 t.mock.method(globalThis,'setInterval',(callback,ms,...args)=>{
   if(ms===500){flush=callback;return {unref(){}};}return nativeInterval(callback,ms,...args);
 });
 t.mock.method(JSON,'stringify',(value,...args)=>{if(value?.messages&&Object.hasOwn(value,'contextCache'))snapshots++;return nativeStringify(value,...args);});
 const pending=run(t,[async()=>{
   archive[0].content='追加后的完整问题';flush();await ready;
   const before=snapshots;for(let i=0;i<100;i++)flush();
   release();await new Promise(r=>setImmediate(r));await new Promise(r=>setImmediate(r));
   assert.ok(snapshots-before<=2,`background flushes projected history ${snapshots-before} times`);
   return json({content:'最新完整答案'});
 }],{dialogueContext:archive,runtime:{saveDialogue:async()=>{if(++saves===2){entered();await gate;}}}});
 t.after(()=>release());
 const state=await pending;assert.equal(state.result.status,'completed',state.result.error?.message);
 assert.equal(state.result.messages.at(-1).content,'最新完整答案');
});

test('a long quiet stretch does not kill a branch unless its owner enforces it',async t=>{
 // Exploration is allowed to look unproductive: reading, searching and re-reading
 // can be real investigation. The watchdog still measures it, but the default must
 // not turn that into a failed run.
 const project=await mkdtemp(path.join(os.tmpdir(),'watchdog-default-'));t.after(()=>rm(project,{recursive:true,force:true}));
 await writeFile(path.join(project,'notes.txt'),'unchanged');
 const read=()=>json({tool_calls:[call('read_file',{path:'notes.txt'})]},'tool_calls');
 const responses=[...Array.from({length:34},read),json({content:'读完了，文件没有变化。'})];
 const state=await run(t,responses,{
   cwd:project,tools:[schema('read_file')],
   toolHandler:async()=>({ok:true,path:'notes.txt',content:'unchanged'}),
 });
 assert.equal(state.result.status,'completed',state.result.error?.message);
 // Only boundary changes are published, never one notice per round.
 assert.ok(state.notifications.filter(item=>item.method==='execution/progress-evidence').length<=3);
});

