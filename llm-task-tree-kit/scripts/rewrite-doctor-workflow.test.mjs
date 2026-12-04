import test from 'node:test';
import assert from 'node:assert/strict';
import {applyContentPatches,inspectPlainTree,wrapField,samePersistedTree} from './rewrite-doctor-workflow.mjs';

const fixture='## N1 - 原标题\n- Position: 4,5\n- Completion: 已完成\n- Problem: 旧问题\n- Approach: 旧方法\n- Input: 旧输入\n- Output: 旧输出\n- SelectedSkills: \n\n# GraphState\n- Current: N1\n- Next: N1\n\n# Edges\n';
const fields={Problem:'如何保住没填完的答案？',Approach:'因为填写可能被打断，所以先保存草稿，再回来继续填。',Input:'当前患者、量表和已经填写的答案。',Output:'能够重新打开的草稿。',Metrics:'重开后答案仍在。',Notes:'草稿不是正式提交。',CurrentResult:'草稿和正式提交已区分，保存效果待运行验证。',NextIdea:'打开草稿并完成剩余题目。'};
test('semantic rewrite preserves layout, completion and GraphState',()=>{
  const actual=applyContentPatches(fixture,[{nodeId:'N1',fields:{...fields,Title:'保存草稿'}}]);
  assert.match(actual,/## N1 - 保存草稿/);assert.match(actual,/- Position: 4,5/);assert.match(actual,/- Completion: 已完成/);
  assert.equal(actual.split('# GraphState')[1],fixture.split('# GraphState')[1]);
  assert.deepEqual(inspectPlainTree(actual,'subtrees/doctor-DOC_S01.md').errors,[]);
});
test('concurrent semantic edits are not silently overwritten',()=>{
  assert.throws(()=>applyContentPatches(fixture.replace('旧输入','用户新填内容'),[{nodeId:'N1',fields}],fixture),/其他人修改/);
  assert.doesNotThrow(()=>applyContentPatches(fixture.replace('4,5','40,50'),[{nodeId:'N1',fields}],fixture));
});
test('reflow never removes text and validation catches external dependencies or wrong I/O',()=>{
  const long='因为答案要保存，所以先打开对应记录。'.repeat(30);
  assert.equal(wrapField(long).replace(/\n/g,''),long);
  const actual=applyContentPatches(fixture,[{nodeId:'N1',fields:{...fields,Notes:'详细操作见 docs/other.md。',Input:'原文节选和来源清单。'}}]);
  assert.ok(inspectPlainTree(actual,'x').errors.some(v=>v.includes('Notes')));
  assert.ok(inspectPlainTree(actual,'x').errors.some(v=>v.includes('Input')));
  const legitimate=applyContentPatches(fixture,[{nodeId:'N1',fields:{...fields,NextIdea:'按已保存的共享与操作设置检查可见数据和入口。'}}]);
  assert.deepEqual(inspectPlainTree(legitimate,'x').errors,[]);
});
test('saved Markdown permits trailing-space normalization but no content or structure loss',()=>{
  assert.equal(samePersistedTree(fixture, fixture.replace('- Next: N1','- Next: N1  ')),true);
  assert.equal(samePersistedTree(fixture, fixture.replace('旧输入','用户新输入')),false);
  assert.equal(samePersistedTree(fixture, fixture.replace('- Next: N1','- Next: N2')),false);
  assert.equal(samePersistedTree(fixture, fixture.replace('- Position: 4,5','- Position: 40,50')),false);
  assert.equal(samePersistedTree(fixture, fixture.replace('# Edges','# Edges\nN1 -> N2')),false);
});
