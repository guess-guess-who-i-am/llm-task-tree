import test from 'node:test';
import assert from 'node:assert/strict';
import {heldoutCases,validateHeldout} from './verify-worker-width-heldout.mjs';
test('held-out evaluator accepts known outputs, detects a degraded module, and checks input mutation',()=>{
  const cases=heldoutCases();
  const functions=cases.map(items=>input=>{
    const item=items.find(i=>JSON.stringify(i.input)===JSON.stringify(input));
    if(!item)throw Error('unknown fixture');if(item.throws)throw Error('expected rejection');return structuredClone(item.expected);
  });
  assert.equal(validateHeldout(functions).passed,8);
  const degraded=[...functions];degraded[6]=()=>0;
  assert.equal(validateHeldout(degraded).passed,7);
  const mutating=[...functions];mutating[7]=input=>{const value=functions[7](input);input.windows.push([100,101]);return value;};
  assert.equal(validateHeldout(mutating).passed,7);
  assert.deepEqual(heldoutCases(),cases,'fixed seed must be reproducible');
});
