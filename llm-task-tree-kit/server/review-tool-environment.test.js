import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createCompletionReviewReadonly} from './completion-review-readonly.js';

test('review shell can use the same bundled ripgrep as execution, in direct and writable-copy modes', {skip:!['darwin','linux'].includes(process.platform)},async t=>{
 const cwd=await mkdtemp(path.join(os.tmpdir(),'review-tools-'));
 await writeFile(path.join(cwd,'evidence.txt'),'verified needle\n');
 const review=await createCompletionReviewReadonly({cwd});
 t.after(async()=>{await review.close();await rm(cwd,{recursive:true,force:true});});
 for(const testWorkspace of [false,true]){
  const result=await review.call('completion_review_verify',{command:'rg --fixed-strings needle evidence.txt',testWorkspace,yieldMs:30000});
  assert.equal(result.exitCode,0,result.stderr);
  assert.equal(result.stdout,'verified needle\n');
 }
});
