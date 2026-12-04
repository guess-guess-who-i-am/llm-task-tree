import test from 'node:test';
import assert from 'node:assert/strict';
import { heldoutFixture as original } from './ide-memory-heldout-fixtures.mjs';
import { heldoutFixture, heldoutIds } from './ide-memory-explicit-contract-fixtures.mjs';
test('clarifications are supplied before work and not hidden evaluation-only requirements', () => {
  for (const id of heldoutIds) {
    const f=heldoutFixture(id), prior=original(id);
    assert.ok(f.initial[0].content.includes(`taskId逐字为${JSON.stringify(id)}`)); assert.ok(f.initial[0].content.includes(`配置文件路径逐字为${id}.json`));
    assert.match(f.initial[2].content,/不包含编码语法的首尾双引号/); assert.deepEqual(f.deltas,prior.deltas); assert.deepEqual(f.files,prior.files); assert.deepEqual(f.evaluator,prior.evaluator);
    assert.notEqual(f.initial[0].content,prior.initial[0].content); assert.equal(prior.initial[0].content.includes('明确产物角色'),false);
  }
  assert.match(heldoutFixture('dependency-ready').initial[1].content,/missingDependency=error.*必须抛TypeError/);
});
test('clarification inherits original changes and exact contract; no future delta injected into initial', () => {
  for(const id of heldoutIds) assert.equal(JSON.stringify(heldoutFixture(id).initial).includes('第一处最新更正'),false);
});
