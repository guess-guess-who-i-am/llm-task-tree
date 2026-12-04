import test from 'node:test';
import assert from 'node:assert/strict';
import {buildNextStepPrompt} from './codex-prompts.js';

// The button used to be dead until the user hand-wrote a NextIdea. The node's
// own problem and stage goal already say what is unresolved, so an empty field
// must supply a direction rather than refuse the turn.
test('a node without NextIdea is still executable instead of being refused', () => {
  const result = buildNextStepPrompt({nodeId: 'N4', title: '导出报表', nextIdea: '   '});
  assert.equal(result.blocked, '');
  assert.match(result.prompt, /NextIdea: 按节点「导出报表」尚未解决的问题推进并给出结论/);
});

test('a stage goal supplies the fallback direction when NextIdea is empty', () => {
  const result = buildNextStepPrompt({nodeId: 'N4', title: '导出报表', nextProblem: '把可导出的报表做出来'});
  assert.equal(result.blocked, '');
  assert.match(result.prompt, /按本阶段目标推进并给出结论：把可导出的报表做出来/);
});

test('no Next node at all still refuses, because there is nothing to execute', () => {
  assert.match(buildNextStepPrompt({nextIdea: 'x'}).blocked, /没有 Next 节点/);
});

test('an explicit NextIdea is kept verbatim', () => {
  const result = buildNextStepPrompt({nodeId: 'N1', title: 't', nextIdea: '先量基线再改'});
  assert.match(result.prompt, /NextIdea: 先量基线再改/);
});

// Restating every tree change in a fixed 旧值 → 新值 format was a record-keeping
// tax on each turn; the tool result already carries changes.
test('the per-turn prompt asks for no bookkeeping report format', () => {
  const prompt = buildNextStepPrompt({nodeId: 'N1', title: 't', nextIdea: '做点事'}).prompt;
  assert.doesNotMatch(prompt, /旧值 → 新值/);
  assert.match(prompt, /按需转述/);
});

test('the shared contracts stay compact enough to send every round', async () => {
  const {CONTENT_TREE_OWNERSHIP, CONTENT_TREE_WRITING_GUIDANCE} = await import('./codex-prompts.js');
  assert.ok(Buffer.byteLength(CONTENT_TREE_OWNERSHIP) < 900, '内容归属契约仍需说明规则，但不应再占大段输入');
  assert.ok(Buffer.byteLength(CONTENT_TREE_WRITING_GUIDANCE) < 2200, '写作契约应保持精炼');
});
