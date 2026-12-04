import test from 'node:test';
import assert from 'node:assert/strict';
import {serializeDialogueState,restoreDialogueState} from './dialogue-state.js';

test('parallel cards retain their owning user message across save/restart without guessing legacy ownership',()=>{
  const messages=[{role:'user',content:'首轮'},{role:'assistant',content:'首轮结果'},{role:'user',content:'第二轮'}];
  const roundtrip=parallel=>restoreDialogueState(serializeDialogueState({runs:[{id:'r',messages,status:'completed',parallel}]})).runs[0].parallel;
  assert.equal(roundtrip({id:'p',ownerMessageIndex:0,jobs:[]}).ownerMessageIndex,0);
  assert.equal(roundtrip({id:'p',ownerMessageIndex:2,jobs:[]}).ownerMessageIndex,2);
  for(const invalid of [undefined,-1,1.5,'2']) {
    assert.equal(Object.hasOwn(roundtrip({id:'p',ownerMessageIndex:invalid,jobs:[]}),'ownerMessageIndex'),false);
  }
});
