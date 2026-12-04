// Experimental projection only. No fixture/evaluator, filesystem or API import.
// Exact source retains user decisions; task state remains real files + tree.
export function sourcePinnedMemory(archive) {
  if (!Array.isArray(archive)) throw Error('Archive must be an array');
  const sources = archive.flatMap((message, index) => message.role === 'user' ? [{ sourceId: 'm' + index, role: 'user', content: message.content }] : []);
  if (!sources.length) throw Error('No user source to preserve');
  return '用户合同原文（按时间排列，后来的局部更正仅覆盖对应项；未改项继承。原文完整保留，不靠摘要重新命名或解释；当前产物/进度从真实文件与所选节点读取，不能把历史计划当完成。必要时memory_read回读助手讨论）：\n' + sources.map(message => JSON.stringify(message)).join('\n');
}
export function guardedCoreMemory(archive, semanticSummary) {
  if (typeof semanticSummary !== 'string' || !semanticSummary.trim()) throw Error('Empty semantic summary');
  return '过程交接摘要（助手编译，可能有误；精确合同以末尾用户原文为准，摘要的“未知”不得覆盖原文明示项）：\n' + semanticSummary + '\n\n' + sourcePinnedMemory(archive);
}
