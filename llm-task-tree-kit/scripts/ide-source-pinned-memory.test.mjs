import test from 'node:test';
import assert from 'node:assert/strict';
import { sourcePinnedMemory, guardedCoreMemory } from './ide-source-pinned-memory.mjs';
import { heldoutPlan, heldoutManifest } from './experiment-ide-memory-source-pinned.mjs';
test('exact chronological user sources are retained without model inference or truncation', () => {
  const history = [{role:'user',content:'配置路径x.json；精确标签 Ω'},{role:'assistant',content:'可能x.config.json'},{role:'user',content:'仅更正allowNegative=false'}];
  const text = sourcePinnedMemory(history), lines = text.split('\n').slice(1).map(JSON.parse);
  assert.deepEqual(lines, [{sourceId:'m0',role:'user',content:history[0].content},{sourceId:'m2',role:'user',content:history[2].content}]);
  assert.equal(text.includes('x.config.json'),false); assert.equal(sourcePinnedMemory([{role:'user',content:'Ω'.repeat(140000)}]).split('\n').slice(1).map(JSON.parse)[0].content.length,140000);
});
test('incremental archive changes retain original terms and newer partial updates; no future answer access', () => {
  const old = [{role:'user',content:'dedupe=eventId;allowNegative=false'}], next = [...old,{role:'user',content:'仅dedupe=source+eventId'}];
  assert.equal(sourcePinnedMemory(old).includes('source+eventId'),false); assert.match(sourcePinnedMemory(next),/dedupe=eventId/); assert.match(sourcePinnedMemory(next),/source\+eventId/);
  assert.throws(()=>sourcePinnedMemory([{role:'assistant',content:'claims'}]),/No user/);
});
test('hybrid explicitly separates fallible summary from exact authority, preserves both bytes', () => {
  const archive=[{role:'user',content:'产物为x.json'}], summary='未知文件名'; const result=guardedCoreMemory(archive,summary);
  assert.ok(result.includes(summary)); assert.ok(result.includes('产物为x.json')); assert.ok(result.indexOf(summary)<result.indexOf('产物为x.json')); assert.throws(()=>guardedCoreMemory(archive,''),/Empty/);
});
test('new development methods use declared matched plans and independent frozen source manifest', async () => {
  const plan=heldoutPlan({concurrency:9}); assert.equal(plan.length,9); assert.deepEqual([...new Set(plan.map(j=>j.method))],['full','source-pinned','core-with-source']);
  const manifest=await heldoutManifest(process.cwd()); assert.ok(manifest.files['scripts/ide-source-pinned-memory.mjs']); assert.ok(manifest.files['scripts/experiment-ide-memory-source-pinned.mjs']);
});
