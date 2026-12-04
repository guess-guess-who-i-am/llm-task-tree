import test from 'node:test';
import assert from 'node:assert/strict';
import { patchNodeFields } from './tree-node-patch.js';
import { mergeIndependentTreeFields } from './tree-field-merge.js';

const base = `# LLM Task Graph
## ROOT - 项目
- Problem: 保留两节点
## A - A节点
- CurrentResult:
## B - B节点
- CurrentResult:
# GraphState
- Current: ROOT
- Next: ROOT
# Edges
`;
const patch = (text, nodeId, fields) => patchNodeFields(text, nodeId, fields).markdown;

test('adjacent node fields merge without model negotiation or lost updates', () => {
  const a = patch(base, 'A', { CurrentResult: 'A已完成' });
  const b = patch(base, 'B', { CurrentResult: 'B已完成' });
  const merged = mergeIndependentTreeFields(base, a, b);
  assert.equal(merged, patch(a, 'B', { CurrentResult: 'B已完成' }));
});

test('competing values and structural changes are left to a conflict agent', () => {
  const a = patch(base, 'A', { CurrentResult: 'A版本一' });
  const other = patch(base, 'A', { CurrentResult: 'A版本二' });
  assert.equal(mergeIndependentTreeFields(base, a, other), null);
  assert.equal(mergeIndependentTreeFields(base, a, `${base}\n## E1 - 新关系\n- Endpoints: ROOT, A\n`), null);
});

test('browser layout serialization and an independent node result merge without negotiation', () => {
  const browser = `# LLM Task Graph

> 这个文件是大模型和前端共同维护的任务图。节点保存问题空间，边保存节点之间的关系；每条边只连接两个节点。
## ROOT - 项目
- Position: 40,40
- Size: 520,720
- Problem: 保留两节点

## A - A节点
- Position: 596,40
- Size: 520,720
- CurrentResult:

## B - B节点
- Position: 1152,40
- Size: 520,720
- CurrentResult: B已完成

# GraphState
- Current: ROOT
- Next: ROOT
- NextPlan:

# Edges
`;
  const independent = patch(base, 'A', { CurrentResult: 'A已完成' })
    .replace('# GraphState\n', '# GraphState\n- NextPlan: \n');
  const merged = mergeIndependentTreeFields(base, browser, independent);
  assert.ok(merged, 'the independent field patch must apply onto the browser version');
  assert.match(merged, /- Position: 1152,40/);
  assert.match(merged, /- CurrentResult: A已完成/);
  assert.match(merged, /- CurrentResult: B已完成/);
  const reverse = mergeIndependentTreeFields(base, independent, browser);
  assert.ok(reverse);
  assert.match(reverse, /- Position: 1152,40/);
  assert.match(reverse, /- CurrentResult: A已完成/);
  assert.match(reverse, /- CurrentResult: B已完成/);
});

test('renderer-added empty edge metadata is harmless, but a changed endpoint remains a conflict', () => {
  const withEdge = `${base}## E1 - A\n- Endpoints: ROOT, A\n`;
  const result = patch(withEdge, 'A', { CurrentResult: 'A已完成' });
  const rendered = patch(withEdge, 'B', { CurrentResult: 'B已完成' })
    .replace('## E1 - A\n- Endpoints: ROOT, A', '## E1 - A\n\n- Endpoints: ROOT, A\n- LabelOffset:\n- Label: A\n- Notes:');
  assert.ok(mergeIndependentTreeFields(withEdge, rendered, result));
  assert.equal(mergeIndependentTreeFields(withEdge,
    rendered.replace('Endpoints: ROOT, A', 'Endpoints: ROOT, B'), result), null);
});

const runId='3788ec84-c00e-41df-8cac-54ac24fa1032';
const executionId=`P_${runId.replaceAll('-','')}`;
const executionFile=`trees/parallel-${runId}.md`;
const pending='本分支已实施并整合，待整体最终验收。';
const failed='本轮未获验收，失败原因与保留成果见并行运行窗口。';
const executionBase=base.replaceAll('ROOT',executionId).replaceAll('## A -',`## ${executionId}_a -`)
  .replaceAll('## B -',`## ${executionId}_b -`);

test('generated execution receipts keep the live host state while merging independent business fields',()=>{
 const initial=patch(executionBase,executionId+'_a',{Completion:'未开始',CurrentResult:'宿主正在推进本分支，尚未交付。'});
 const live=patch(initial,executionId+'_a',{Completion:'需重做',CurrentResult:failed});
 const branch=patch(patch(initial,executionId+'_a',{Completion:'进行中',CurrentResult:pending}),executionId+'_b',{Problem:'新需求保留'});
 const merged=mergeIndependentTreeFields(initial,live,branch,{file:executionFile});
 assert.equal(merged,patch(live,executionId+'_b',{Problem:'新需求保留'}));
 assert.equal(mergeIndependentTreeFields(initial,live,branch),null,'ordinary semantic trees keep competing values unresolved');
});

test('a stale execution receipt cannot regress the unchanged live state',()=>{
 const live=patch(executionBase,executionId+'_a',{Completion:'需重做',CurrentResult:failed});
 const stale=patch(live,executionId+'_a',{Completion:'进行中',CurrentResult:pending});
 assert.equal(mergeIndependentTreeFields(live,live,stale,{file:executionFile}),live);
});

test('two separately added execution indexes merge without inventing a Git ancestor',()=>{
 const live=patch(executionBase,executionId+'_a',{Completion:'需重做',CurrentResult:failed});
 const stale=patch(live,executionId+'_a',{Completion:'进行中',CurrentResult:pending});
 assert.equal(mergeIndependentTreeFields(null,live,stale,{file:executionFile}),live);
 assert.equal(mergeIndependentTreeFields(null,live,patch(stale,executionId+'_b',{Problem:'different business requirement'}),{file:executionFile}),null);
 assert.equal(mergeIndependentTreeFields(null,live,stale),null);
});

test('generated-path detection never swallows authored results or another run identity',()=>{
 const initial=patch(executionBase,executionId+'_a',{Completion:'进行中',CurrentResult:pending});
 const live=patch(initial,executionId+'_a',{Completion:'需重做',CurrentResult:failed});
 const authored=patch(initial,executionId+'_a',{CurrentResult:'实测准确率下降，必须保留这项业务结论。'});
 assert.equal(mergeIndependentTreeFields(initial,live,authored,{file:executionFile}),null);
 const branch=patch(initial,executionId+'_a',{CurrentResult:'本分支已实施并通过适用验收。'});
 assert.equal(mergeIndependentTreeFields(initial,live,branch,{file:'task-tree.md'}),null);
 assert.equal(mergeIndependentTreeFields(initial,live,branch,{file:executionFile.replace(runId,'11111111-1111-1111-1111-111111111111')}),null);
});
