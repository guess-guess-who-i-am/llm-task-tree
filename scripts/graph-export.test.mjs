import assert from 'node:assert/strict';
import test from 'node:test';
import '../public/tree-layout.js';
import * as exporter from '../public/graph-export.js';

const fullNode = {
  id: 'ROOT', title: '完整节点', problem: '要解决的问题', approach: '第一行\n第二行' + '长思路'.repeat(180),
  input: '输入用户资料', output: '输出分析结果', metrics: '验收标准', notes: '当前批注',
  currentResult: '已验证结果', rootCauseAnalysis: '真正原因', caseStudy: '案例完整结尾',
  codeLoc: 'src/example.js:12', completion: '进行中',
  nextIdea: '不要导出执行指令', selectedSkills: '不要导出工具配置', nextPlan: '不要导出用户执行备忘'
};

test('SVG includes every content field even for a folded card, but not agent controls', () => {
  for (const folded of [false, true]) {
    const rows = exporter.getExportNodeRows(fullNode, folded);
    const content = rows.map(row => row.value).join('\n');
    for (const key of ['problem', 'approach', 'input', 'output', 'metrics', 'notes', 'currentResult', 'rootCauseAnalysis', 'caseStudy', 'codeLoc']) {
      assert.ok(content.includes(fullNode[key]), `${key} must be fully exported (folded=${folded})`);
    }
    for (const key of ['nextIdea', 'selectedSkills', 'nextPlan']) assert.ok(!content.includes(fullNode[key]), key);
  }
});

test('screen measurement still accounts for the agent next-step editor', () => {
  assert.ok(exporter.measureNodeContentHeight({ ...fullNode, nextIdea: '执行'.repeat(1000) }, 520, false)
    > exporter.measureNodeContentHeight({ ...fullNode, nextIdea: '' }, 520, false));
});

test('export is standalone SVG text, preserves long fields, and never changes the input graph', () => {
  const graph = { nodes: [fullNode, { id: 'B', title: '第二个', problem: '<script>&测试' }], edges: [{ id: 'E', endpoints: ['ROOT', 'B'], label: '原因与结果' }] };
  const before = structuredClone(graph);
  const svg = exporter.buildTreeGraphSvg(graph);
  assert.ok(svg.includes('<svg'));
  assert.ok(!svg.includes('foreignObject'));
  assert.ok(!svg.includes('不要导出'));
  assert.ok(svg.includes('案例完整结尾'));
  assert.ok(svg.includes('输入用户资料'));
  assert.ok(svg.includes('输出分析结果'));
  assert.ok(svg.includes('&lt;script&gt;&amp;测试'));
  assert.ok(svg.includes('原因与结果'));
  assert.deepEqual(graph, before);
});

test('selectively expand subtrees and nested subtrees without writes or changing the live graph', async () => {
  const graph = { nodes: [{ id: 'ROOT', title: '根' }, { id: 'A', title: '甲', folded: true, subtreeFile: 'subtrees/A.md' }, { id: 'B', title: '乙', subtreeFile: 'subtrees/B.md' }], edges: [{ endpoints: ['ROOT', 'A'] }, { endpoints: ['ROOT', 'B'] }] };
  const before = structuredClone(graph), reads = [];
  const loader = async node => {
    reads.push(node.subtreeFile);
    if (node.id === 'A') return { nodes: [{ id: 'A', title: '甲完整内容', problem: '完整甲问题' }, { id: 'A1', title: '嵌套甲', subtreeFile: 'subtrees/A1.md' }], edges: [{ endpoints: ['A', 'A1'] }] };
    if (node.id === 'A1') return { nodes: [{ id: 'A1', title: '嵌套甲' }, { id: 'A2', title: '甲叶子' }], edges: [{ endpoints: ['A1', 'A2'] }] };
    throw new Error('unchecked subtrees must not be read');
  };
  const collapsed = await exporter.expandExportGraph(graph, new Set(), loader);
  assert.deepEqual(collapsed.nodes.map(n => n.id), ['ROOT', 'A', 'B']);
  assert.equal(reads.length, 0);
  const selected = await exporter.expandExportGraph(graph, new Set(['subtrees/A.md', 'subtrees/A1.md']), loader);
  assert.deepEqual(selected.nodes.map(n => n.id), ['ROOT', 'A', 'A1', 'A2', 'B']);
  assert.equal(selected.nodes.find(n => n.id === 'A').problem, '完整甲问题');
  assert.equal(selected.nodes.find(n => n.id === 'B').subtreeFile, 'subtrees/B.md');
  assert.deepEqual(reads, ['subtrees/A.md', 'subtrees/A1.md']);
  assert.equal(selected.edges.length, 4);
  assert.deepEqual(graph, before);
});

test('missing roots, overlapping IDs and circular subtree files fail visibly rather than silently dropping fields', async () => {
  const graph = { nodes: [{ id: 'ROOT' }, { id: 'A', subtreeFile: 'A.md' }], edges: [] };
  await assert.rejects(() => exporter.expandExportGraph(graph, new Set(['A.md']), async () => ({ nodes: [{ id: 'X' }], edges: [] })), /根节点/);
  await assert.rejects(() => exporter.expandExportGraph(graph, new Set(['A.md']), async () => ({ nodes: [{ id: 'A' }, { id: 'ROOT' }], edges: [] })), /重复/);
  await assert.rejects(() => exporter.expandExportGraph(graph, new Set(['A.md']), async () => ({ nodes: [{ id: 'A' }, { id: 'C', subtreeFile: 'A.md' }], edges: [] })), /循环/);
});

test('empty trees and disconnected or cyclic graphs export without losing nodes', () => {
  assert.equal(exporter.buildTreeGraphSvg({ nodes: [], edges: [] }), null);
  const svg = exporter.buildTreeGraphSvg({ nodes: ['A', 'B', 'C'].map(id => ({ id, title: `节点${id}` })), edges: [{ endpoints: ['A', 'B'] }, { endpoints: ['B', 'A'] }] });
  for (const id of ['A', 'B', 'C']) assert.ok(svg.includes(`data-node-id="${id}"`));
});
