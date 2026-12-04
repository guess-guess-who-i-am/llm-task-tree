import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {recordAgentActivity} from './agent-activity.js';
import {createExecutionDiagnostics} from './execution-diagnostics.js';
import {createAgentRuntime} from './agent-runtime.js';
import {executionErrorDetails} from './execution-error.js';

test('failed Hook becomes a visible terminal activity',()=>{
 const job={};recordAgentActivity(job,{method:'hook/started',params:{event:'UserPromptSubmit'}});
 const trace=recordAgentActivity(job,{method:'hook/failed',params:{event:'UserPromptSubmit',code:'HOOK_EXECUTION_FAILED',causeCode:'ENOENT'}});
 assert.equal(job.hookActivity.status,'failed');assert.equal(trace.status,'failed');assert.match(job.activity.label,/失败/);
});

test('Hook diagnostic retains structural cause and source, excluding raw output and arbitrary error data',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'hook-diagnostic-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const log=createExecutionDiagnostics({projectRoot:root,id:'failed-hook'});
 log.record('hook/failed',{event:'UserPromptSubmit',code:'HOOK_EXECUTION_FAILED',causeCode:'HOOK_COMMAND_FAILED',hookSource:'/project/.codex/hooks.json',stage:'hook',exitCode:7,timedOut:false,
  cause:{code:'HOOK_COMMAND_FAILED',exitCode:7,timedOut:false,message:'PRIVATE_MESSAGE',request:'PRIVATE_REQUEST'},stderr:'PRIVATE_STDERR',
  reports:[{source:'/project/.codex/hooks.json',event:'UserPromptSubmit',ok:false,errorCode:'HOOK_COMMAND_FAILED',exitCode:7,timedOut:false,durationMs:12,stderr:'PRIVATE_STDERR'}]});
 await log.flush();const raw=await readFile(log.file,'utf8');assert.ok(raw.trim(),'failed Hook event was dropped');const row=JSON.parse(raw.trim());
 assert.equal(row.causeCode,'HOOK_COMMAND_FAILED');assert.equal(row.hookSource,'/project/.codex/hooks.json');assert.equal(row.exitCode,7);
 assert.equal(row.reports[0].errorCode,'HOOK_COMMAND_FAILED');assert.equal(row.cause.code,'HOOK_COMMAND_FAILED');assert.doesNotMatch(raw,/PRIVATE_/);
});

test('nonzero Hook command keeps structured exit reason through error serialization',async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'hook-exit-'));t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(path.join(root,'hooks.json'),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:'exit 7'}]}]}}));
 const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:root,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});t.after(()=>runtime.close());
 await assert.rejects(runtime.hooks('UserPromptSubmit'),error=>{
  const value=executionErrorDetails(error);assert.equal(value.code,'HOOK_COMMAND_FAILED');assert.equal(value.exitCode,7);assert.equal(value.timedOut,false);
  assert.equal(value.hookReports[0].exitCode,7);return true;
 });
});

for(const parallelSafe of [false,true])test(`a failed Hook retains all already executed source reports, parallel=${parallelSafe}`,async t=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'hook-partial-receipts-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const commands=["printf '{}'",'exit 7',...(parallelSafe?["printf '{}'"]:[])];
 await writeFile(path.join(root,'hooks.json'),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:commands.map(command=>({type:'command',command,parallelSafe}))}]}}));
 const runtime=await createAgentRuntime({cwd:root,homeDir:root,codexHome:root,treeBridgeFactory:async()=>({tools:[],instructions:'',close:async()=>{}})});t.after(()=>runtime.close());
 await assert.rejects(runtime.hooks('UserPromptSubmit'),error=>{
  const reports=executionErrorDetails(error).hookReports;
  assert.equal(reports.length,commands.length,'a later failure must not erase earlier or concurrently completed source measurements');
  assert.equal(reports[0].ok,true);assert.equal(reports[1].ok,false);assert.equal(reports[1].exitCode,7);
  if(parallelSafe)assert.equal(reports[2].ok,true);
  assert.ok(reports.every(r=>Number.isFinite(r.durationMs)&&r.startedAt&&r.endedAt));return true;
 });
});
