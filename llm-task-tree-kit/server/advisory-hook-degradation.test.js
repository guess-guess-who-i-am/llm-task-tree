import test from 'node:test';
import assert from 'node:assert/strict';
import {advisoryHookDegradation} from './deepseek-run.js';

test('an advisory hook that cannot answer degrades the turn instead of failing it',()=>{
 for(const event of ['Stop','UserPromptSubmit','SessionStart']){
  const message=advisoryHookDegradation(event,'HOOK_COMMAND_TIMEOUT');
  assert.equal(typeof message,'string');
  assert.ok(message.length>0,`${event} timeout must be reported`);
  assert.match(message,/继续|保留/);
 }
});

test('a non-advisory event or an unknown code still fails the turn',()=>{
 assert.equal(advisoryHookDegradation('PreToolUse','HOOK_COMMAND_FAILED'),'');
 assert.equal(advisoryHookDegradation('PostToolUse','HOOK_COMMAND_TIMEOUT'),'');
 assert.equal(advisoryHookDegradation('UserPromptSubmit','WORKSPACE_DIRECTORY_MISSING'),'');
 assert.equal(advisoryHookDegradation('UserPromptSubmit','EMPTY_PROMPT'),'');
});

test('a start hook that exits non-zero or emits invalid output stays a real failure',()=>{
 for(const event of ['UserPromptSubmit','SessionStart']){
  assert.equal(advisoryHookDegradation(event,'HOOK_COMMAND_FAILED'),'');
  assert.equal(advisoryHookDegradation(event,'HOOK_OUTPUT_INVALID'),'');
 }
 // Stop keeps its wider tolerance: its output is advisory bookkeeping only.
 for(const code of ['HOOK_COMMAND_TIMEOUT','HOOK_COMMAND_FAILED','HOOK_OUTPUT_INVALID']){
  assert.ok(advisoryHookDegradation('Stop',code));
 }
});
