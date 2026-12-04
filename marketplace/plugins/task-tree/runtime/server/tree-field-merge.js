import { diffTreeMarkdown } from './tree-diff.js';
import { patchNodeFields } from './tree-node-patch.js';
import { parseTreeNodeFields } from './tree-quality.js';

const executionResults=new Set([
  '尚未执行，结果待工作分支完成后合入。','宿主正在推进本分支，尚未交付。',
  '本分支已实施并整合，待整体最终验收。','本分支已实施并通过适用验收。',
  '本轮未获验收，失败原因与保留成果见并行运行窗口。',
  '本支已交棒，后代有未解决问题；已有成果保留。',
  '本支已交棒，后代成果已交付；整体结论以最终验收为准。',
  '本支仅完成交棒，仍在等待后代交付，不能作为业务完成。'
]);
function hostStateFields(file,versions){
  const run=file?.match(/^trees\/parallel-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.md$/)?.[1];
  if(!run)return ()=>false;
  const prefix=`P_${run.replaceAll('-','')}`;
  const nodes=versions.map(text=>new Map(parseTreeNodeFields(text).map(node=>[node.id,node.fields])));
  const generated=(id,fields)=>fields&&['未开始','进行中','已完成','需重做'].includes(fields.Completion)
    &&(id===prefix
      ?/^(?:本轮 \d+ 个分支；完整进度见并行运行窗口。|本轮已交付 \d+\/\d+ 个执行分支；另有 \d+ 个分支已交棒。(?:结果已整合并通过最终验收。|结果待整体最终验收，宿主运行尚未结束。|整体任务未获验收，失败原因与保留成果见并行运行窗口。))$/.test(fields.CurrentResult)
      :id.startsWith(prefix+'_')&&executionResults.has(fields.CurrentResult));
  return change=>['Completion','CurrentResult'].includes(change.field)&&nodes.every(map=>generated(change.nodeId,map.get(change.nodeId)));
}

function structureWithoutNodeFields(markdown) {
  const text = String(markdown);
  const match = text.match(/^# GraphState\b/m);
  if (!match) return null;
  const split = match.index;
  const beforeState = text.slice(0, split).split('\n');
  const structural = [];
  let insideField = false;
  for (const line of beforeState) {
    if (/^-\s+[A-Za-z][A-Za-z0-9]*:/.test(line)) { insideField = true; continue; }
    if (insideField && (!line.trim() || /^\s+/.test(line))) continue;
    insideField = false;
    if (!line.trim() || line === '> 这个文件是大模型和前端共同维护的任务图。节点保存问题空间，边保存节点之间的关系；每条边只连接两个节点。') continue;
    structural.push(line.trimEnd());
  }
  const tail = text.slice(split);
  const edgesAt = tail.search(/^# Edges\b/m);
  if (edgesAt < 0) return null;
  const stateLines = tail.slice(0, edgesAt).split('\n').filter(line => line.trim());
  if (stateLines.shift() !== '# GraphState') return null;
  const state = [];
  for (const line of stateLines) {
    const field = line.match(/^-\s+([A-Za-z][A-Za-z0-9]*):\s*(.*)$/);
    if (!field) return null;
    if (field[2].trim()) state.push(`${field[1]}:${field[2].trim()}`);
  }
  const edgeLines = tail.slice(edgesAt).split('\n').filter(line => line.trim());
  if (edgeLines.shift() !== '# Edges') return null;
  const edges = [];
  let edgeTitle = '';
  for (const line of edgeLines) {
    const heading = line.match(/^##\s+\S+\s+-\s+(.+)$/);
    if (heading) { edgeTitle = heading[1].trim(); edges.push(line.trimEnd()); continue; }
    const field = line.match(/^-\s+([A-Za-z][A-Za-z0-9]*):\s*(.*)$/);
    if (!field) return null;
    const value = field[2].trim();
    if (value && !(field[1] === 'Label' && value === edgeTitle)) edges.push(`${field[1]}:${value}`);
  }
  return `${structural.join('\n')}\n# GraphState\n${state.sort().join('\n')}\n# Edges\n${edges.join('\n')}`;
}

// Only auto-resolve the narrow case the tree field-patch API can prove safe:
// both branches are exactly reproducible as field patches from the same base,
// and any shared field has the same resulting value. Structural edits and
// competing values are left for the conflict Agent.
export function mergeIndependentTreeFields(base, current, incoming, {file}={}) {
  if(base===null){
    // An add/add conflict has no stage 1. Accept only identical structure and
    // differences confined to exact host receipts; no synthetic business base.
    const ours=String(current).replace(/\r\n/g,'\n'),theirs=String(incoming).replace(/\r\n/g,'\n');
    const structure=structureWithoutNodeFields(ours),changes=diffTreeMarkdown(ours,theirs);
    const hostOwned=hostStateFields(file,[ours,theirs]);
    return structure!==null&&structure===structureWithoutNodeFields(theirs)
      &&changes.every(change=>change.kind==='node-field'&&hostOwned(change))?ours:null;
  }
  const normalized = [base, current, incoming].map(value => String(value).replace(/\r\n/g, '\n'));
  const [ancestor, ours, theirs] = normalized;
  const oursChanges = diffTreeMarkdown(ancestor, ours);
  const theirsChanges = diffTreeMarkdown(ancestor, theirs);
  if (![...oursChanges, ...theirsChanges].every(change => change.kind === 'node-field')) return null;
  const structure = structureWithoutNodeFields(ancestor);
  if (structure === null || structure !== structureWithoutNodeFields(ours) || structure !== structureWithoutNodeFields(theirs)) return null;
  try {
    // Execution status is a projection owned by the live host, not a worker
    // result. Only exact generated receipts in the matching run index qualify;
    // authored prose, business subtrees and structural changes still negotiate.
    const hostOwned=hostStateFields(file,normalized);
    const changedByUs = new Map(oursChanges.map(change => [`${change.nodeId}\0${change.field}`, change.after]));
    let merged = ours;
    for (const change of theirsChanges) {
      if(hostOwned(change))continue;
      const key = `${change.nodeId}\0${change.field}`;
      if (changedByUs.has(key)) {
        if (changedByUs.get(key) !== change.after) return null;
        continue;
      }
      merged = patchNodeFields(merged, change.nodeId, { [change.field]: change.after }).markdown;
    }
    return merged;
  } catch {
    return null;
  }
}
