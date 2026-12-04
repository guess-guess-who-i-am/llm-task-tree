import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createExecutionDiagnostics} from './execution-diagnostics.js';
import {createHash} from 'node:crypto';

test('tool structure identifies repeated operations without retaining command bodies or arbitrary keys',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'tool-structure'});
 log.record('tool/started',{toolName:'exec_command',arguments:{command:'PRIVATE_COMMAND',cwd:'/safe',apiKey:'PRIVATE_KEY',PRIVATE_KEY_NAME:'hidden'}});
 log.record('tool/started',{toolName:'read_file',arguments:{path:'file.md',offset:2,limit:10,column:0}});
 log.record('tool/started',{toolName:'task_tree_registry',arguments:{action:'create',treeId:'test'}});
 log.record('tool/started',{toolName:'task_tree_registry',arguments:{action:'PRIVATE_ACTION'}});
 await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
 assert.equal(events[0].commandSha256,createHash('sha256').update('PRIVATE_COMMAND').digest('hex'));
 assert.deepEqual(events[0].argumentKeys,['command','cwd']);assert.equal(events[1].offset,2);assert.equal(events[1].limit,10);
 assert.equal(events[2].action,'create');assert.equal(events[3].action,undefined);assert.doesNotMatch(raw,/PRIVATE_|apiKey/);
});

async function fixture(t){const root=await mkdtemp(path.join(os.tmpdir(),'execution-diagnostics-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
test('nonzero command exits are recorded as failed even when no transport error occurred',async t=>{
  const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'exit-status'});
  for(const result of [{exitCode:2,stdout:'PRIVATE_BODY'},{exitCode:0},{sessionId:'still-running'}])
    log.record('tool/completed',{toolName:'exec_command',result});
  await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
  assert.equal(events[0].failed,true);
  assert.equal(events[0].exitCode,2);
  assert.equal(events[1].failed,false);
  assert.equal(events[2].failed,false);
  assert.doesNotMatch(raw,/PRIVATE_BODY/);
});
test('request diagnostics retain offered tool names and phase, not arguments or report bodies',async t=>{
  const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'tool-surface'});
  log.record('model/request-started',{phase:'investigation',availableTools:['read_file','task_tree_inspect_first'],arguments:{path:'PRIVATE_INPUT'},prompt:'PRIVATE_PROMPT'});
  await log.flush();const raw=await readFile(log.file,'utf8'),event=JSON.parse(raw.trim());
  assert.equal(event.phase,'investigation');assert.deepEqual(event.availableTools,['read_file','task_tree_inspect_first']);
  assert.doesNotMatch(raw,/PRIVATE_/);
});
test('scheduling evidence keeps modes and actual intervals without command or decision bodies',async t=>{
  const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'scheduling'});
  log.record('execution/strategy',{mode:'discovery',reason:'PRIVATE_REASON',nextCheckpoint:'PRIVATE_CHECKPOINT',message:'PRIVATE_PROMPT'});
  log.record('tools/read-wave-completed',{round:3,kind:'command-batch',mode:'rolling',width:2,concurrency:4,itemCount:2,failed:1,durationMs:15,
    startedAt:'2026-10-24T00:00:00Z',endedAt:'2026-10-24T00:00:01Z',command:'PRIVATE_COMMAND',
    executions:[{index:0,itemId:'opaque-a',status:'fulfilled',failed:false,durationMs:10,startedAt:'start',endedAt:'end',command:'PRIVATE_CHILD'}]});
  await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
  assert.equal(events.length,2);assert.equal(events[0].mode,'discovery');assert.equal(events[1].width,2);
  assert.equal(events[1].concurrency,4);assert.equal(events[1].executions[0].index,0);
  assert.equal(events[1].executions[0].durationMs,10);assert.equal(events[1].startedAt,'2026-10-24T00:00:00Z');
  assert.doesNotMatch(raw,/PRIVATE_|opaque-a/);
});
test('durable diagnostic events identify a stalled request and failed tool without storing bodies or hashes',async t=>{
  const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'turn-test',role:'review',nodeId:'N3'});
  log.record('model/request-started',{round:3,prompt:'PRIVATE_PROMPT'});
  log.record('tool/started',{toolCallId:'c1',toolName:'read_file',arguments:{path:'inputs',apiKey:'PRIVATE_KEY'}});
  log.record('tool/completed',{toolCallId:'c1',toolName:'read_file',result:{ok:false,error:'EISDIR: PRIVATE_TOOL_BODY'},timing:{executeMs:10,durationMs:12}});
  log.record('hook/completed',{event:'Stop',reports:[{source:'hooks.json',durationMs:30,queueMs:12,resolveMs:3,commandMs:15,blocked:true,contextSha256:'PRIVATE_HASH',stdout:'PRIVATE_HOOK'}]});
  log.record('item/updated',{item:{delta:'PRIVATE_REASONING'}});
  await log.flush();
  const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(e=>e.event),['model/request-started','tool/started','tool/completed','hook/completed']);
  assert.equal(events[0].round,3);assert.equal(events[0].nodeId,'N3');assert.equal(events[0].role,'review');
  assert.equal(events[1].path,'inputs');assert.equal(events[2].errorCode,'EISDIR');assert.equal(events[2].timing.executeMs,10);
  assert.equal(events[3].reports[0].durationMs,30);assert.equal(events[3].reports[0].queueMs,12);assert.equal(events[3].reports[0].resolveMs,3);assert.equal(events[3].reports[0].commandMs,15);assert.equal(events[3].hookEvent,'Stop');assert.doesNotMatch(raw,/PRIVATE_|[Hh]ash|sha256|apiKey/);
  if(process.platform!=='win32')assert.equal((await stat(log.file)).mode&0o777,0o600);
});
test('append is ordered across flushes and resumed instances; detailed diagnostics can be disabled without deleting old evidence',async t=>{
  const root=await fixture(t),options={projectRoot:root,id:'stable'};
  const first=createExecutionDiagnostics(options);first.record('model/request-started',{round:1});await first.flush();
  const second=createExecutionDiagnostics(options);for(let i=2;i<=100;i++)second.record('model/request-started',{round:i});await second.flush();
  const off=createExecutionDiagnostics({...options,enabled:false});off.record('model/request-started',{round:101});await off.flush();
  const events=(await readFile(first.file,'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(e=>e.round),Array.from({length:100},(_,i)=>i+1));
  assert.throws(()=>createExecutionDiagnostics({...options,id:'../outside'}));
});
test('model attempts, summaries and continuation causes retain numeric timings, not response bodies',async t=>{
  const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'summary'});
  log.record('model/round-completed',{round:2,requestMs:100,streamMs:20,totalMs:120,tokenUsage:{inputTokens:42,outputTokens:4},attempts:[{attempt:1,status:502,endpoint:'https://user:PRIVATE_KEY@example.org/v1?key=PRIVATE_KEY',error:'PRIVATE_RESPONSE',headersTimeoutMs:60000}]});
  log.record('context/summary-completed',{purpose:'tool-results',status:'completed',totalMs:300,tokenUsage:{inputTokens:70,outputTokens:10},output:'PRIVATE_SUMMARY'});
  log.record('model/continuing',{reason:'final-format',detail:'PRIVATE_BAD_FORMAT'});
  log.record('review/stage',{role:'review-invalidated',operation:'review.dependencies.validate',durationMs:4,file:'src/a.js',phase:'during-review'});
  await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
  assert.equal(events[0].attempts[0].host,'example.org');assert.equal(events[0].tokenUsage.inputTokens,42);
  assert.equal(events[1].totalMs,300);assert.equal(events[2].reason,'final-format');assert.equal(events[3].file,'src/a.js');
  assert.doesNotMatch(raw,/PRIVATE_/);
});
test('diagnostic storage errors are reported once and never fail execution',async t=>{
  const root=await fixture(t),blocked=path.join(root,'not-directory');await writeFile(blocked,'keep');
  const errors=[],log=createExecutionDiagnostics({projectRoot:blocked,id:'failure',onError:e=>errors.push(e.code)});
  log.record('model/request-started',{round:1});await log.flush();log.record('model/request-started',{round:2});await log.flush();
  assert.equal(errors.length,1);assert.equal(await readFile(blocked,'utf8'),'keep');
});

test('delivery diagnostics retain typed stall codes without copying reports or file contents',async t=>{
  const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'delivery'});
  log.record('execution/delivery',{status:'waiting',issueCodes:['DELIVERY_INVALID_TREE_TARGET','invalid CODE'],message:'PRIVATE_FEEDBACK',
    issues:[{path:'PRIVATE_PATH',reason:'PRIVATE_REASON'}]});
  await log.flush();const raw=await readFile(log.file,'utf8'),event=JSON.parse(raw.trim());
  assert.equal(event.status,'waiting');assert.deepEqual(event.issueCodes,['DELIVERY_INVALID_TREE_TARGET']);
  assert.doesNotMatch(raw,/PRIVATE_/);
});

test('delegation failures retain typed codes and stages without candidate or decision bodies',async t=>{
  const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'delegation'});
  log.record('execution/strategy',{mode:'single',category:'confirmed_dependency',scope:'PRIVATE_SCOPE',evidence:['PRIVATE_EVIDENCE']});
  log.record('tool/completed',{toolName:'task_tree_plan_execute',result:{ok:false,code:'DELEGATION_PREPARATION_FAILED',causeCode:'EACCES',stage:'delegation-checkpoint',error:'PRIVATE_BODY',workspacePath:'PRIVATE_PATH'}});
  log.record('execution/delegation-failed',{code:'DELEGATION_PREPARATION_FAILED',causeCode:'EACCES',stage:'delegation-checkpoint',workspacePath:'PRIVATE_PATH',error:'PRIVATE_BODY'});
  await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
  assert.equal(events.length,3);assert.equal(events[0].category,'confirmed_dependency');
  assert.equal(events[1].errorCode,'DELEGATION_PREPARATION_FAILED');assert.equal(events[1].causeCode,'EACCES');
  assert.equal(events[1].stage,'delegation-checkpoint');assert.equal(events[1].failed,true);
  assert.equal(events[2].errorCode,'DELEGATION_PREPARATION_FAILED');assert.equal(events[2].causeCode,'EACCES');
  assert.equal(events[2].stage,'delegation-checkpoint');assert.doesNotMatch(raw,/PRIVATE_/);
});

test('expert entry read has a durable resource receipt without retaining its role content or claiming execution',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'expert-read'});
 log.record('tool/completed',{toolName:'skills_read',result:{id:'expert:demo:abc',kind:'expert',source:'global-resource',path:'/registered/MODULE.md',content:'PRIVATE_ORIGINAL_ROLE',availability:{state:'unverified'}}});
 await log.flush();const raw=await readFile(log.file,'utf8'),event=JSON.parse(raw.trim());
 assert.deepEqual(event.resource,{id:'expert:demo:abc',kind:'expert',stage:'entry-read'});assert.doesNotMatch(raw,/PRIVATE_|registered|executionVerified/);
});

test('function and Hook timings retain elapsed measurements without task or model bodies',async t=>{
  const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'functions'});
  log.record('execution/function-completed',{operation:'context.prepare',durationMs:17.2,round:4,status:'completed',startedAt:'start',endedAt:'end',messages:['PRIVATE']});
  log.record('hook/completed',{event:'UserPromptSubmit',durationMs:41,context:'PRIVATE'});
  log.record('runtime/ready',{runtimeMs:8,systemPrompt:'PRIVATE'});
  await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
  assert.equal(events[0].operation,'context.prepare');assert.equal(events[0].durationMs,17.2);assert.equal(events[0].endedAt,'end');
  assert.equal(events[1].durationMs,41);assert.equal(events[2].runtimeMs,8);assert.doesNotMatch(raw,/PRIVATE/);
});

test('review model timings survive the nested diagnostic projection without prompts or raw attempts',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'review-round'});
 log.record('review/stage',{role:'review-model-round',timing:{round:2,totalMs:170,requestMs:150,streamMs:20,toolCalls:3,startedAt:'start',prompt:'PRIVATE',attempts:[{endpoint:'PRIVATE'}]}});
 await log.flush();const raw=await readFile(log.file,'utf8'),event=JSON.parse(raw.trim());
 assert.equal(event.stageRole,'review-model-round');assert.equal(event.timing.totalMs,170);
 assert.equal(event.timing.requestMs,150);assert.equal(event.timing.streamMs,20);assert.equal(event.timing.toolCalls,3);
 assert.doesNotMatch(raw,/PRIVATE|endpoint|attempts/);
});

test('output archive diagnostics preserve observation size and identity without source bodies',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'page-archive'});
 log.record('tool/output-archived',{toolCallId:'page',durationMs:2,archive:{receiptPath:'/safe/task-tree-tool-output/page-test/receipt.json',textPath:'/safe/task-tree-tool-output/page-test/content.txt',linksPath:'/safe/task-tree-tool-output/page-test/links.json',bytes:420000,complete:true,sha256:'a'.repeat(64),content:'PRIVATE_PAGE'}});
 await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').filter(Boolean).map(JSON.parse);
 assert.equal(events.length,1);assert.equal(events[0].event,'tool/output-archived');assert.equal(events[0].archive.bytes,420000);assert.equal(events[0].archive.complete,true);assert.equal(events[0].toolCallId,'page');assert.doesNotMatch(raw,/PRIVATE_PAGE|content"/);
});
