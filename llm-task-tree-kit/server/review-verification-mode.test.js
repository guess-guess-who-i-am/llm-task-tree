import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {COMPLETION_REVIEW_READONLY_TOOLS,createCompletionReviewReadonly} from './completion-review-readonly.js';
import {validateToolArguments} from './tool-arguments.js';
import {REVIEW_VERIFICATION_BATCH_TOOL,commandBatchCalls} from './parallel-command-tool.js';

test('single and batch review tools require an explicit read-only or writable workspace choice',()=>{
 const single=COMPLETION_REVIEW_READONLY_TOOLS.find(t=>t.function.name==='completion_review_verify').function.parameters;
 const batch=REVIEW_VERIFICATION_BATCH_TOOL.function.parameters.properties.commands.items;
 for(const schema of [single,batch]){
  assert.ok(schema.required.includes('testWorkspace'));
  assert.equal(schema.properties.testWorkspace.type,'boolean');
  assert.match(schema.properties.testWorkspace.description,/false/);
  assert.match(schema.properties.testWorkspace.description,/true/);
 }
 const calls=commandBatchCalls('review',[
  {id:'read',command:'cat report.json',testWorkspace:false},
  {id:'test',command:'node --test',testWorkspace:true}
 ],'completion_review_verify');
 assert.equal(JSON.parse(calls[0].function.arguments).testWorkspace,false);
 assert.equal(JSON.parse(calls[1].function.arguments).testWorkspace,true);
 assert.throws(()=>validateToolArguments(single,{command:'cat report.json'}),/testWorkspace/);
 assert.throws(()=>validateToolArguments(REVIEW_VERIFICATION_BATCH_TOOL.function.parameters,{commands:[{id:'a',command:'true'},{id:'b',command:'true',testWorkspace:false}]}),/testWorkspace/);
});

test('read-only evidence uses original candidate; writable verification remains isolated',{skip:process.platform!=='darwin'},async t=>{
 const cwd=await mkdtemp(path.join(os.tmpdir(),'review-mode-'));
 await writeFile(path.join(cwd,'report.txt'),'verified');
 const review=await createCompletionReviewReadonly({cwd});
 t.after(async()=>{await review.close();await rm(cwd,{recursive:true,force:true});});
 const read=await review.call('completion_review_verify',{command:'pwd; cat report.txt',testWorkspace:false,yieldMs:30000});
 assert.equal(read.exitCode,0,read.stderr);
 assert.match(read.stdout,/verified/);
 assert.equal(review.readRoots().length,0,'read-only evidence must not clone candidate');
 const denied=await review.call('completion_review_verify',{command:'echo bad > report.txt',testWorkspace:false,yieldMs:30000});
 assert.notEqual(denied.exitCode,0);
 const write=await review.call('completion_review_verify',{command:'echo tested > build-output.txt; cat report.txt',testWorkspace:true,yieldMs:30000});
 assert.equal(write.exitCode,0,write.stderr);
 assert.equal(write.workspaceKind,'test-copy');
 assert.ok(write.verificationPreparationMs>=0);
 assert.equal(await readFile(path.join(write.verificationPath,'build-output.txt'),'utf8'),'tested\n');
 await assert.rejects(readFile(path.join(cwd,'build-output.txt')),{code:'ENOENT'});
 assert.equal(await readFile(path.join(cwd,'report.txt'),'utf8'),'verified');
});

test('copy preparation is reported before command execution, with separate concurrent owners',{skip:process.platform!=='darwin'},async t=>{
 const cwd=await mkdtemp(path.join(os.tmpdir(),'review-prepare-progress-')),events=[];
 await writeFile(path.join(cwd,'report.txt'),'verified');
 const review=await createCompletionReviewReadonly({cwd,onProgress:event=>events.push(event)});
 t.after(async()=>{await review.close();await rm(cwd,{recursive:true,force:true});});
 const read=await review.call('completion_review_verify',{command:'cat report.txt',testWorkspace:false,yieldMs:30000},{toolCallId:'read'});
 assert.equal(read.exitCode,0);assert.equal(events.length,0,'original-candidate reads must not prepare a copy');
 const receipts=await Promise.all(['a','b'].map(toolCallId=>review.call('completion_review_verify',{
  command:'echo test > output.txt; cat report.txt',testWorkspace:true,yieldMs:30000
 },{toolCallId})));
 for(const [index,id]of ['a','b'].entries()){
  const own=events.filter(event=>event.toolCallId===id);
  assert.deepEqual(own.map(event=>event.status),['started','completed']);
  assert.equal(own[0].workspaceKind,'test-copy');
  assert.ok(own[1].durationMs>=0);assert.ok(Date.parse(own[1].endedAt)>=Date.parse(own[0].startedAt));
  assert.equal(receipts[index].verificationPreparationMs,own[1].durationMs);
  assert.equal(receipts[index].stdout,'verified');
 }
 assert.notEqual(receipts[0].verificationPath,receipts[1].verificationPath);
 await assert.rejects(readFile(path.join(cwd,'output.txt')),{code:'ENOENT'});
 assert.doesNotMatch(JSON.stringify(events),new RegExp(cwd));
});

test('cancelled preparation reports its failure and never starts the command',{skip:process.platform!=='darwin'},async t=>{
 const cwd=await mkdtemp(path.join(os.tmpdir(),'review-cancel-progress-')),events=[],controller=new AbortController();
 const review=await createCompletionReviewReadonly({cwd,signal:controller.signal,onProgress:event=>{
  events.push(event);if(event.status==='started')controller.abort();
 }});
 t.after(async()=>{await review.close();await rm(cwd,{recursive:true,force:true});});
 await assert.rejects(review.call('completion_review_verify',{command:'echo never > started',testWorkspace:true},{toolCallId:'cancel'}),{name:'AbortError'});
 assert.deepEqual(events.map(event=>event.status),['started','failed']);
 assert.deepEqual(review.pendingCommands(),[]);
 await assert.rejects(readFile(path.join(cwd,'started')),{code:'ENOENT'});
});
