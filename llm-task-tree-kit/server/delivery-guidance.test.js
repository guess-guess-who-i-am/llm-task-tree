import test from 'node:test';import assert from 'node:assert/strict';
import {BLOCKER_GUIDANCE} from './delivery-guidance.js';
test('recovery guidance requires relevant evidence without a fixed operation quota',()=>{
 assert.match(BLOCKER_GUIDANCE,/没有固定操作次数要求/);assert.match(BLOCKER_GUIDANCE,/实际尝试及结果/);
 assert.doesNotMatch(BLOCKER_GUIDANCE,/至少五|五种|五项/);
});
