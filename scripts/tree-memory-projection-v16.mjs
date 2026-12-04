// Experimental dialogue projections. Every arm retains the same task tree.
// No conversation text is summarized, rewritten, truncated or deleted here.
import { createHash } from 'node:crypto';
import { memorySimilarity, chainMemorySources } from '../server/handoff-memory-strategies.js';

export const projectionMethods = ['full', 'recent-1', 'recent-2', 'tree-sources', 'tree-provenance', 'tree-chain', 'tree-semantic'];
export const selectorPrompt = `你只选择下一步工作必须携带的历史原文ID，不写摘要、不执行任务。任务树始终保留，保存当前总体思路、有效约定、进度、差异和来源。判断未完成子目标需要哪些原文：精确接口/字符串尚要使用、用户更正/拒绝、不可重复动作、证据不足的结论及未决问题。已完成且树已充分记录的过程旁白不必选；发现树和原文冲突时选双方依据，不自行改合同。输出单个JSON {sourceIds:[真实m编号],openSubgoals:[{goal:string,sourceIds:[真实m编号],reason:string}]}。只选择输入中存在的ID；不能把示例当本任务资料。例：树说明解析已完成，报告待写，m2约定完整标签“验收 空格 Ω”，m7只是未采纳的改接口建议，m9拒绝该建议。选择m2；若下一步涉及接口再选m9及原接口来源，不把m7当新要求。没有依据时不编造，执行模型仍可按需回读归档。`;
const sha = value => createHash('sha256').update(value).digest('hex');
const idOf = index => `m${index}`;
const sourceIndex = id => /^m(?:0|[1-9]\d*)$/.test(id) ? Number(id.slice(1)) : -1;

export function referencedSources(tree, archive) {
  return [...new Set(String(tree).match(/\bm\d+\b/g) || [])]
    .filter(id => sourceIndex(id) < archive.length).sort((a, b) => sourceIndex(a) - sourceIndex(b));
}

export function validateSelection(value, archive) {
  if (!value || !Array.isArray(value.sourceIds) || !Array.isArray(value.openSubgoals)) throw Error('SELECTION_SCHEMA');
  for (const item of value.openSubgoals) {
    if (typeof item.goal !== 'string' || !item.goal.trim() || typeof item.reason !== 'string' || !item.reason.trim() || !Array.isArray(item.sourceIds)) throw Error('SELECTION_SUBGOAL_SCHEMA');
  }
  const ids = [...value.sourceIds, ...value.openSubgoals.flatMap(item => item.sourceIds)];
  if (ids.some(id => typeof id !== 'string' || sourceIndex(id) < 0 || sourceIndex(id) >= archive.length)) throw Error('SELECTION_UNKNOWN_SOURCE');
  return [...new Set(ids)].sort((a, b) => sourceIndex(a) - sourceIndex(b));
}

export function selectionKey({ archive, tree, currentStart }) {
  return sha(JSON.stringify({ archive, tree, currentStart, selectorPrompt }));
}

export function projectTreeDialogue({ archive, stageStarts, stageIndex, tree, method, selectedIds = [] }) {
  if (!projectionMethods.includes(method)) throw Error('UNKNOWN_PROJECTION');
  if (!Array.isArray(archive) || !Array.isArray(stageStarts) || !Number.isInteger(stageIndex) || stageIndex < 0 || stageIndex >= stageStarts.length
    || stageStarts.some((n, i) => !Number.isInteger(n) || n < 0 || n > archive.length || (i && n < stageStarts[i - 1]))) throw Error('INVALID_STAGE_BOUNDARIES');
  const start = stageStarts[stageIndex], chosen = new Set();
  const add = id => { const i = sourceIndex(id); if (i < 0 || i >= archive.length) throw Error('UNKNOWN_SOURCE'); chosen.add(i); };
  if (method === 'full') archive.forEach((_, i) => chosen.add(i));
  else if (method === 'recent-2') for (let i = stageStarts[Math.max(0, stageIndex - 1)]; i < archive.length; i++) chosen.add(i);
  else for (let i = start; i < archive.length; i++) chosen.add(i);
  if (['tree-sources', 'tree-provenance'].includes(method)) referencedSources(tree, archive).forEach(add);
  if (method === 'tree-provenance') {
    // SEEM-style provenance expansion: restore a cited message's coherent turn,
    // not a synthesized replacement. Stop at the next assistant response.
    for (const index of [...chosen]) {
      let left = index; while (left > 0 && archive[left - 1].role === 'user') left--;
      let right = index; while (right + 1 < archive.length && archive[right].role !== 'assistant') right++;
      for (let i = left; i <= right; i++) chosen.add(i);
    }
  }
  if (method === 'tree-chain') {
    const query = tree + '\n' + archive.slice(start).map(m => m.content).join('\n');
    const pool = archive.map((m, i) => ({ ...m, id: idOf(i), time: i }));
    chainMemorySources(pool, query).forEach(m => add(m.id));
    // Parameters inherit the existing CoM adaptation and are NOT an optimum.
  }
  if (method === 'tree-semantic') selectedIds.forEach(add);
  const indexes = [...chosen].sort((a, b) => a - b);
  return { messages: indexes.map(i => ({ role: archive[i].role, content: `[来源 ${idOf(i)}]\n${archive[i].content}` })),
    sourceIds: indexes.map(idOf), omittedIds: archive.flatMap((_, i) => chosen.has(i) ? [] : [idOf(i)]),
    treeSourceIds: referencedSources(tree, archive) };
}

export function retrieveOriginalMessages(archive, { sourceIds = [], query = '' } = {}) {
  if (!Array.isArray(sourceIds) || sourceIds.some(id => sourceIndex(id) < 0 || sourceIndex(id) >= archive.length)) throw Error('UNKNOWN_SOURCE');
  const all = archive.map((m, i) => ({ ...m, id: idOf(i), time: i }));
  if (sourceIds.length) { const wanted = new Set(sourceIds); return all.filter(m => wanted.has(m.id)); }
  // A zero-hit query returns empty, not invented memory. No top-k character cut.
  return all.map(m => ({ m, score: memorySimilarity(query, m.content) })).filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || a.m.time - b.m.time).map(x => x.m);
}
