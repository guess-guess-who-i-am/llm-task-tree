import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createExecutionDiagnostics} from './execution-diagnostics.js';
import {createHash} from 'node:crypto';

test('wire lifecycle records include actual request identity without secret URLs or payloads',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'wire-lifecycle'});
 for(const event of ['model/request-sent','model/request-accepted','model/request-finished'])log.record(event,{
  requestId:'wire-1',round:2,attempt:1,status:200,model:'fixture-model',endpoint:'https://user:PRIVATE_PASSWORD@gateway.example/v1?key=PRIVATE_KEY',
  headers:{authorization:'PRIVATE_BEARER'},body:'PRIVATE_BODY',requestSha256:'PRIVATE_SHA',message:'PRIVATE_MESSAGE'});
 await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
 assert.deepEqual(events.map(e=>e.event),['model/request-sent','model/request-accepted','model/request-finished']);
 for(const event of events){assert.equal(event.requestId,'wire-1');assert.equal(event.host,'gateway.example');assert.equal(event.attempt,1);}
 assert.doesNotMatch(raw,/PRIVATE_|authorization|endpoint|body|headers|requestSha256/);
});

test('research feedback diagnostics expose advisory evidence counts without task or command bodies',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'process-advice'});
 log.record('execution/process-feedback',{enforcement:'advisory',guidance:false,evidenceComplete:false,
  pendingCommands:0,observations:2,publicTests:1,currentPassedTests:0,missingTests:1,
  goal:'PRIVATE_GOAL',tests:[{command:'PRIVATE_COMMAND'}],stdout:'PRIVATE_OUTPUT'});
 await log.flush();const raw=await readFile(log.file,'utf8'),event=JSON.parse(raw.trim());
 assert.equal(event.enforcement,'advisory');assert.equal(event.guidance,false);
 assert.equal(event.evidenceComplete,false);assert.equal(event.publicTests,1);assert.equal(event.missingTests,1);
 assert.doesNotMatch(raw,/PRIVATE_|goal|command|stdout/);
});

test('diagnostic turns retain stable run and task owners across continuation without arbitrary metadata',async t=>{
 const root=await fixture(t);
 for(const id of ['first-turn','next-turn']){
  const log=createExecutionDiagnostics({projectRoot:root,id,runId:'run-1',taskId:'branch.2',instruction:'PRIVATE_TASK'});
  log.record('execution/started',{runId:'WRONG_RUN',taskId:'WRONG_TASK'});await log.flush();
  const raw=await readFile(log.file,'utf8'),row=JSON.parse(raw.trim());
  assert.equal(row.runId,'run-1');assert.equal(row.taskId,'branch.2');
  assert.doesNotMatch(raw,/PRIVATE_|WRONG_/);
 }
});

test('execution and review silence receipts preserve process state without command bodies',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'silence-check'});
 for(const toolName of ['command_session','completion_review_session']){
  log.record('tool/completed',{toolName,result:{ok:true,running:true,wakeReason:'diagnostic',elapsedMs:90000,silenceMs:60000,processExited:true,processExitCode:0,processExitSignal:null,sessionId:'PRIVATE_SESSION',stdout:'PRIVATE_OUTPUT',stderr:'',command:'PRIVATE_COMMAND'}});
 }
 await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
 assert.equal(events.length,2);
 for(const event of events){
  assert.equal(event.running,true);assert.equal(event.wakeReason,'diagnostic');
  assert.equal(event.elapsedMs,90000);assert.equal(event.silenceMs,60000);
  assert.equal(event.processExited,true);assert.equal(event.processExitCode,0);assert.equal(event.processExitSignal,undefined);
  assert.equal(event.stdoutBytes,Buffer.byteLength('PRIVATE_OUTPUT'));assert.equal(event.sessionSha256.length,64);
 }
 assert.doesNotMatch(raw,/PRIVATE_/);
});

test('periodic resource discovery keeps cadence and search identity without storing the query or recommendations',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'resource-discovery'});
 log.record('resources/search-completed',{round:3,querySha256:'a'.repeat(64),queryChars:120,durationMs:21,status:'empty',resultCount:0,purpose:'periodic',query:'PRIVATE_CURRENT_PROBLEM',recommendations:'PRIVATE_CANDIDATES'});
 await log.flush();const raw=await readFile(log.file,'utf8'),event=JSON.parse(raw.trim());
 assert.equal(event.round,3);assert.equal(event.querySha256,'a'.repeat(64));assert.equal(event.resultCount,0);assert.equal(event.status,'empty');
 assert.doesNotMatch(raw,/PRIVATE_/);
});

test('repeated-read feedback diagnostics contain identity and round, never source text',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'read-feedback'});
 log.record('execution/repeated-observation',{round:3,previousRound:1,toolCallId:'read-new',previousToolCallId:'read-old',feedbackQueued:false,toolName:'read_file',argumentSha256:'a'.repeat(64),observationSha256:'b'.repeat(64),content:'PRIVATE_SOURCE'});
 await log.flush();const raw=await readFile(log.file,'utf8'),event=JSON.parse(raw.trim());
 assert.equal(event.round,3);assert.equal(event.observationSha256,'b'.repeat(64));assert.doesNotMatch(raw,/PRIVATE_SOURCE/);
 assert.equal(event.previousRound,1);assert.equal(event.toolCallId,'read-new');assert.equal(event.previousToolCallId,'read-old');assert.equal(event.feedbackQueued,false);
});

test('stream diagnostics retain generated character counts without stream contents',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'stream-stats',role:'supervision'});
 log.record('model/stream-progress',{textChars:0,reasoningChars:10,toolArgumentChars:40,toolCalls:1,delta:'PRIVATE_BODY'});
 await log.flush();const raw=await readFile(log.file,'utf8'),event=JSON.parse(raw.trim());
 assert.equal(event.role,'supervision');assert.equal(event.toolArgumentChars,40);assert.equal(event.reasoningChars,10);
 assert.doesNotMatch(raw,/PRIVATE_BODY/);
});

test('read observations distinguish unchanged evidence from changed content without storing bodies',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'observation-identity'});
 for(const args of [{path:'input.md',offset:1,limit:20},{limit:20,path:'input.md',offset:1},{path:'input.md',offset:21,limit:20}])
  log.record('tool/started',{toolName:'read_file',arguments:args});
 for(const result of [{content:'PRIVATE_SOURCE_A',hookContext:'one'},{content:'PRIVATE_SOURCE_A',hookContext:'two'},
  {content:'PRIVATE_SOURCE_B'},{type:'directory',content:'listing',entries:[{name:'a'}]},
  {type:'directory',content:'listing',entries:[{name:'b'}]},{ok:false,error:'PRIVATE_ERROR'}])
  log.record('tool/completed',{toolName:'read_file',result});
 log.record('tool/completed',{toolName:'exec_command',result:{stdout:'PRIVATE_COMMAND_OUTPUT',exitCode:0}});
 await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
 assert.match(events[0].argumentSha256,/^[a-f0-9]{64}$/);
 assert.equal(events[0].argumentSha256,events[1].argumentSha256);
 assert.notEqual(events[0].argumentSha256,events[2].argumentSha256);
 assert.match(events[3].observationSha256,/^[a-f0-9]{64}$/);
 assert.equal(events[3].observationSha256,events[4].observationSha256,'Hook wording does not change source evidence');
 assert.notEqual(events[3].observationSha256,events[5].observationSha256);
 assert.notEqual(events[6].observationSha256,events[7].observationSha256,'directory entries are actual observations');
 assert.equal(events[8].observationSha256,undefined);assert.equal(events[9].observationSha256,undefined);
 assert.doesNotMatch(raw,/PRIVATE_|hookContext|"entries"/);
});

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
test('command observations identify event waits, running receipts and duplicate bytes without storing output',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'wait-shape'});
 log.record('tool/started',{toolName:'exec_command',arguments:{cmd:'PRIVATE_COMMAND'}});
 log.record('tool/started',{toolName:'command_session',arguments:{action:'wait',sessionId:'session-1',waitMs:2000}});
 for(let i=0;i<2;i++)log.record('tool/completed',{toolName:'command_session',result:{running:true,sessionId:'session-1',wakeReason:'output',stdout:'PRIVATE_OUTPUT',stderr:''}});
 await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
 assert.equal(events[0].commandSha256,createHash('sha256').update('PRIVATE_COMMAND').digest('hex'));
 assert.equal(events[1].action,'wait');assert.equal(events[1].waitMs,2000);
 assert.equal(events[2].running,true);assert.equal(events[2].wakeReason,'output');
 assert.equal(events[2].stdoutBytes,Buffer.byteLength('PRIVATE_OUTPUT'));
 assert.equal(events[2].stdoutSha256,events[3].stdoutSha256);
 assert.equal(events[1].sessionSha256,events[2].sessionSha256);
 assert.doesNotMatch(raw,/PRIVATE_|session-1/);
});

test('delegation diagnostics retain reproducible topology without instructions or reasons',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'plan-shape'});
 log.record('tool/started',{toolName:'task_tree_split_work',arguments:{reason:'PRIVATE_REASON',jobs:[
   {taskId:'a',inputPaths:['inputs'],deliverables:[{path:'inputs/a.json',mode:'update'}],dependsOn:[],instruction:'PRIVATE_PROMPT'},
   {taskId:'b',dependsOn:['a'],instruction:'PRIVATE_PROMPT'}]}});
 await log.flush();const raw=await readFile(log.file,'utf8'),event=JSON.parse(raw.trim());
 assert.equal(event.plan.jobs[0].taskId,'a');assert.deepEqual(event.plan.jobs[1].dependsOn,['a']);
 assert.deepEqual(event.plan.jobs[0].inputPaths,['inputs']);assert.equal(event.plan.jobs[0].deliverables[0].path,'inputs/a.json');
 assert.doesNotMatch(raw,/PRIVATE_|instruction|reason"/);
});
test('verification preparation is visible once without persisting the sandbox path',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'review-prepare'});
 const result={sessionId:'PRIVATE_SESSION',workspaceKind:'readonly-copy',verificationPreparationMs:296,verificationPath:'/PRIVATE_WORKSPACE',stdout:'PRIVATE_OUTPUT'};
 log.record('tool/completed',{toolName:'completion_review_verify',result});
 log.record('tool/completed',{toolName:'completion_review_session',result});
 await log.flush();
 const raw=await readFile(log.file,'utf8'),[started,waited]=raw.trim().split('\n').map(JSON.parse);
 assert.equal(started.verificationPreparationMs,296);
 assert.equal(started.workspaceKind,'readonly-copy');
 assert.equal(waited.verificationPreparationMs,undefined);
 assert.equal(started.sessionSha256,waited.sessionSha256);
 assert.doesNotMatch(raw,/PRIVATE_/);
});

test('in-flight verification preparation preserves attribution but no command or source content',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'review-prepare-live'});
 for(const status of ['started','completed','failed'])log.record('review/verification-preparation',{
  status,toolCallId:'a',workspaceKind:'test-copy',durationMs:3200,startedAt:'start',endedAt:'end',
  path:'PRIVATE_PATH',command:'PRIVATE_COMMAND',error:'PRIVATE_ERROR'
 });
 await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
 assert.equal(events.length,3);
 assert.deepEqual(events.map(event=>event.status),['started','completed','failed']);
 assert.equal(events[0].toolCallId,'a');assert.equal(events[1].durationMs,3200);
 assert.equal(events[1].workspaceKind,'test-copy');assert.doesNotMatch(raw,/PRIVATE_/);
});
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

test('model completion reason survives diagnostics without copying arbitrary provider text',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'finish-reason'});
 log.record('model/round-completed',{round:4,finishReason:'length',outputChars:0,reasoningChars:0,tokenUsage:{outputTokens:128000}});
 log.record('model/round-completed',{round:5,finishReason:'PRIVATE_PROVIDER_TEXT'});
 log.record('review/stage',{role:'review-model-round',timing:{round:2,finishReason:'tool_calls',totalMs:15,prompt:'PRIVATE_PROMPT'}});
 await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
 assert.equal(events[0].finishReason,'length');assert.equal(events[0].tokenUsage.outputTokens,128000);
 assert.equal(events[1].finishReason,undefined);assert.equal(events[2].timing.finishReason,'tool_calls');
 assert.doesNotMatch(raw,/PRIVATE_/);
});

test('coordination diagnostics distinguish a real message batch from dependency assertions without message bodies',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'coordination-shape'});
 log.record('tool/started',{toolName:'task_tree_coordinate',arguments:{reason:'PRIVATE_REASON',messages:[{content:'PRIVATE_GUIDANCE'}],dependencyUpdates:[{taskId:'PRIVATE_TASK'}]}});
 log.record('tool/completed',{toolName:'task_tree_coordinate',result:{ok:true,changed:false,note:'PRIVATE_NOTE'}});
 await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
 assert.deepEqual(events[0].coordination,{messages:1,jobs:0,dependencyUpdates:1});assert.equal(events[1].changed,false);
 assert.doesNotMatch(raw,/PRIVATE_/);
});

test('merge diagnostics retain actual hunk progress without report bodies or selection reasons',async t=>{
 const root=await fixture(t),log=createExecutionDiagnostics({projectRoot:root,id:'merge-progress'});
 log.record('tool/started',{toolName:'merge_conflict_read',arguments:{path:'report.md',hunk:2,side:'incoming',offset:12000,reason:'PRIVATE_REASON'}});
 log.record('tool/started',{toolName:'merge_conflict_resolve_hunk',arguments:{path:'report.md',hunkId:'PRIVATE_ID',take:'incoming',content:'PRIVATE_BODY',reason:'PRIVATE_REASON'}});
 log.record('tool/completed',{toolName:'merge_conflict_read',result:{path:'report.md',current:'PRIVATE_BODY',hunk:{id:'PRIVATE_ID',index:2,count:17,currentChars:50,incomingChars:60}}});
 log.record('tool/completed',{toolName:'merge_conflict_resolve_hunk',result:{path:'report.md',staged:false,remaining:['report.md'],hunksRemaining:16}});
 await log.flush();const raw=await readFile(log.file,'utf8'),events=raw.trim().split('\n').map(JSON.parse);
 assert.equal(events[0].hunk,2);assert.equal(events[1].take,'incoming');assert.equal(events[2].merge.hunkCount,17);
 assert.equal(events[3].merge.staged,false);assert.equal(events[3].merge.remainingFiles,1);assert.equal(events[3].merge.hunksRemaining,16);
 assert.doesNotMatch(raw,/PRIVATE_/);
});
