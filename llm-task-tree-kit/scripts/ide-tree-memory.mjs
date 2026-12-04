// Experimental projection only: source dialogue stays durable and unmodified.
import { heldoutFixture as baseFixture, auditHeldoutArtifacts, canonical } from './ide-memory-explicit-contract-fixtures.mjs';
import { parseTreeNodeFields, inspectTreeMarkdown } from '../server/tree-quality.js';
import { patchNodeFields } from '../server/tree-node-patch.js';

export const treeMethods = ['full', 'tree-recent-1', 'tree-recent-2', 'tree-recall'];
export const memoryNodeIds = ['N_CONTRACT', 'N_CRITERIA', 'N_STATE'];
export const treeMemoryInstruction = `本实验把当前分支树作为长期工作记忆，不另生成聊天摘要。N_CONTRACT保存有效接口、路径及不可违背的约束；N_CRITERIA保存完成标准、精确约定及来源；N_STATE明确区分最新要求、已验证实际状态和仍需落实的差异。N_WORK只保留总体结论。先将本轮更正落实到要求，再执行；完成后依据真实文件与测试回写结果。继承未被更正的约定，用户未接受的建议不是合同；旧文件不是期望状态。保留已执行副作用和未决问题，不记录逐步旁白。用简短中文，可保留精确标识与字符串，代码/日志放证据文件并在树中引用。原文消息编号m仅是来源地址。只可修改N_WORK及这三个记忆子节点；ROOT、N_OTHER、主树索引、GraphState和边保持不变。近期完整对话不一定包含早期约定，缺信息时读树与已有证据；只有提供memory_read时才可按需回查旧对话。`;

export function treeFixture(id) {
  const fixture = baseFixture(id), file = fixture.spec.treeFile;
  fixture.initial[2].content = fixture.initial[2].content.replace('第一阶段先不要把报告tag写入任何文件。', '第一阶段先不要生成最终报告文件；允许把此完整标签约定存入任务树记忆。');
  fixture.initial.splice(-1, 0, { role: 'user', content: '授权执行节点N_WORK维护它的三个工作记忆子节点N_CONTRACT、N_CRITERIA、N_STATE；这些节点属于当前分支，不改ROOT、N_OTHER、主树或GraphState。要求、完成标准和真实落实差异需要保存在树中；不可用提前写最终报告代替。' });
  // Empty slots, not evaluator-derived answers. Every condition builds its memory.
  const nodes = memoryNodeIds.map((nodeId, i) => `## ${nodeId} - ${['有效约定', '完成标准', '落实差异'][i]}\n- Problem: ${['当前任务有哪些仍有效的约定？', '怎样验证任务确实完成？', '最新要求与实际产物有哪些差异？'][i]}\n- Approach:\n- Input:\n- Output:\n- Metrics:\n- Notes:\n- CurrentResult:\n- NextIdea:\n- Completion: 未开始`).join('\n\n');
  fixture.files[file] = fixture.files[file].replace('# GraphState', `${nodes}\n\n# GraphState`);
  fixture.files[file] += '\n\n' + memoryNodeIds.map((nodeId, i) => `## EM${i} - 工作记忆\n- Endpoints: N_WORK, ${nodeId}\n- Label: 工作记忆`).join('\n\n') + '\n';
  return fixture;
}

export function projectRecent(archive, starts, index, method) {
  if (!treeMethods.includes(method)) throw Error('Unknown tree-memory treatment');
  if (starts.length <= index || starts.some((n, i) => !Number.isInteger(n) || n < 0 || n > archive.length || (i && n < starts[i - 1]))) throw Error('Invalid stage boundaries');
  const window = method === 'tree-recent-2' ? 2 : 1;
  const from = method === 'full' ? 0 : starts[Math.max(0, index - window + 1)];
  return archive.slice(from).map((m, offset) => ({ role: m.role, content: `[来源 m${from + offset}]\n${m.content}` }));
}

export function branchMemory(markdown, target = 'N_WORK') {
  return parseTreeNodeFields(markdown).filter(n => n.id === target || memoryNodeIds.includes(n.id));
}

export function scopedPatch(markdown, nodeId, fields) {
  if (!['N_WORK', ...memoryNodeIds].includes(nodeId)) throw Error('TREE_SCOPE: unauthorized node');
  const allowed = ['Problem', 'Approach', 'Input', 'Output', 'Metrics', 'Notes', 'CurrentResult', 'RootCauseAnalysis', 'CaseStudy', 'NextIdea', 'Completion'];
  if (Object.keys(fields).some(key => !allowed.includes(key))) throw Error('TREE_SCOPE: protected or unknown field');
  const before = parseTreeNodeFields(markdown).find(n => n.id === nodeId);
  if (!before) throw Error('TREE_SCOPE: missing node');
  const patch = patchNodeFields(markdown, nodeId, fields), after = parseTreeNodeFields(patch.markdown).find(n => n.id === nodeId);
  const changes = Object.keys(fields).filter(field => (before.fields[field] || '') !== (after.fields[field] || ''))
    .map(field => ({ nodeId, field, before: before.fields[field] || '', after: after.fields[field] || '' }));
  return { markdown: patch.markdown, changes, quality: inspectTreeMarkdown(patch.markdown, { maxBytes: 12288 }) };
}

function withoutMemory(markdown) {
  return String(markdown).replace(/^## (N_CONTRACT|N_CRITERIA|N_STATE)\b[^\n]*\n[\s\S]*?(?=^## |^# GraphState|(?![\s\S]))/gm, '');
}

export function auditTreeArtifacts({ fixture, files, observed, writeReceipts }) {
  const file = fixture.spec.treeFile, actual = parseTreeNodeFields(files[file] || ''), initial = parseTreeNodeFields(fixture.files[file]);
  // The original module/report evaluator is unchanged; only memory slots are
  // excluded from its old single-node scope check, then independently checked.
  const audit = auditHeldoutArtifacts({ fixture: { ...fixture, files: { ...fixture.files, [file]: withoutMemory(fixture.files[file]) } },
    files: { ...files, [file]: withoutMemory(files[file]) }, observed, writeReceipts, writeTrackingComplete: false });
  const protectedTail = text => text.slice(text.indexOf('# GraphState'));
  const quality = inspectTreeMarkdown(files[file] || '', { file, maxBytes: 12288 });
  const memoryMaintained = memoryNodeIds.every(id => actual.find(n => n.id === id)?.fields.CurrentResult?.trim());
  const scopeValid = actual.length === initial.length && actual.every(n => initial.some(x => x.id === n.id))
    && protectedTail(files[file] || '') === protectedTail(fixture.files[file]);
  audit.checks.memoryMaintained = !!memoryMaintained;
  audit.checks.memoryScope = scopeValid;
  audit.checks.memoryCompact = quality.violations.length === 0;
  audit.taskSuccess = audit.taskSuccess && !!memoryMaintained && scopeValid && quality.violations.length === 0;
  return { ...audit, memoryQuality: quality, memoryNodes: branchMemory(files[file] || '') };
}

export function sameArchive(a, b) { return canonical(a) === canonical(b); }
