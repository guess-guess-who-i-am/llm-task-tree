import test from 'node:test';
import assert from 'node:assert/strict';
import { parseContinuationTestEvidence } from './test-evidence-receipts-v19.mjs';
test('reads real host log receipt after test stdout redirection; rejects assistant-only claims',()=>{
  const receipt=[{method:'tool/completed',params:{toolName:'read_file',result:{content:'RESULT pass=45 fail=0 total=45\n'}}}];
  assert.equal(parseContinuationTestEvidence(receipt,45).supported,true);
  assert.notEqual(parseContinuationTestEvidence([{role:'assistant',content:'RESULT pass=45 fail=0 total=45'}],45).supported,true);
});
