import test from 'node:test';
import assert from 'node:assert/strict';
import {executionErrorDetails} from './execution-error.js';
test('execution error boundaries retain all recoverable stage locations',()=>{
  const retainedWorkspaces=[{workspacePath:'/reserve/candidate',role:'review-candidate'},{workspacePath:'/reserve/repair',role:'repair-worker'}];
  assert.deepEqual(executionErrorDetails(Object.assign(new Error('stopped repair'),{retainedWorkspaces})).retainedWorkspaces,retainedWorkspaces);
});
