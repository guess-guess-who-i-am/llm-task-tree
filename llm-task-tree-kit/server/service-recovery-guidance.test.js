import test from 'node:test';
import assert from 'node:assert/strict';
import {buildCompletionReviewPrompt,buildReviewRepairPrompt} from './node-completion-review.js';
import {BLOCKER_GUIDANCE} from './delivery-guidance.js';

test('execution and review distinguish host-owned retry waits and output contracts from external blockers',()=>{
 for(const prompt of [BLOCKER_GUIDANCE,buildCompletionReviewPrompt('恢复自动入库'),buildReviewRepairPrompt({objective:'恢复自动入库',review:{issues:[{id:'queue',problem:'自动入库未恢复'}]},attempt:1})]){
  assert.match(prompt,/自身.*输出.*合同/);
  assert.match(prompt,/退避.*外部/);
  assert.match(prompt,/自然.*提交/);
  assert.match(prompt,/不.*清空.*退避/);
 }
});
