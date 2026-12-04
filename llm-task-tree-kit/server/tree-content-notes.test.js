import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectTreeMarkdown} from './tree-quality.js';

// A node is meant to carry the problem, the reasoning and the conclusion, so it
// can stand in for old dialogue. Process traces are advisory notes, never
// violations: a false positive must not block a branch from finishing.
const tree = fields => [
  '# 任务图',
  '## N1 - 示例',
  ...Object.entries(fields).map(([key, value]) => `- ${key}: ${value}`),
  '',
  '# GraphState',
  '- Current: N1',
  '- Next: N1',
  '',
  '# Edges',
  ''
].join('\n');

test('a node written as reasoning and conclusion raises no note', () => {
  const report = inspectTreeMarkdown(tree({
    Problem: '如何让并行分支的结果能互相复用',
    Approach: '先定位真实瓶颈，再按证据修改',
    CurrentResult: '根优先读取已生效，模型只看根与当前节点',
    NextIdea: '在有子树的树上核对读取量'
  }));
  assert.deepEqual(report.contentNotes, []);
  assert.equal(report.violations.length, 0);
});

test('an execution trace in a semantic field is noted, not blocked', () => {
  const report = inspectTreeMarkdown(tree({
    CurrentResult: '本轮清理14.92GiB可重建索引，恢复相关回归162/162通过，14个空闲IDE服务版本一致。'
  }));
  const notes = report.contentNotes.filter(note => note.code === 'NODE_PROCESS_TRACE');
  assert.ok(notes.length >= 1);
  assert.equal(notes[0].field, 'CurrentResult');
  assert.match(notes[0].message, /过程留在对话和运行日志/);
  // Advisory: the gate itself still passes.
  assert.equal(report.violations.length, 0);
});

test('Input and Output may carry engineering facts by design', () => {
  const report = inspectTreeMarkdown(tree({
    Input: '本机 20 个会话；回归 162/162 通过是当前输入状态',
    Output: '本轮产出 73 个人物节点'
  }));
  assert.deepEqual(report.contentNotes, []);
});

test('a plain count in ordinary prose is not a process trace', () => {
  const report = inspectTreeMarkdown(tree({
    Problem: '如何在 3 天内验证这个假设',
    Metrics: '能否用 2 个例子说明'
  }));
  assert.deepEqual(report.contentNotes, []);
});

test('a timestamp is noted because it dates the run, not the idea', () => {
  const report = inspectTreeMarkdown(tree({
    Notes: '2026-11-22T13:27 观察到该现象'
  }));
  assert.equal(report.contentNotes.filter(note => note.code === 'NODE_PROCESS_TRACE').length, 1);
});

test('each field is reported once even with several markers', () => {
  const report = inspectTreeMarkdown(tree({
    CurrentResult: '本轮重启服务；回归 12/12 通过；14 个服务在线。'
  }));
  const notes = report.contentNotes.filter(note => note.code === 'NODE_PROCESS_TRACE' && note.field === 'CurrentResult');
  assert.equal(notes.length, 1);
});

test('the gate result shape still reports style and budget as before', () => {
  const report = inspectTreeMarkdown(tree({CurrentResult: 'x'.repeat(600)}));
  assert.ok(report.budgetViolations >= 1);
  assert.equal(typeof report.styleViolations, 'number');
  assert.ok(Array.isArray(report.contentNotes));
});
