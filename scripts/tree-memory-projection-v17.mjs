// Conservative source retention: no summaries, no deletion from the archive.
// Experimental until executable paired quality/cost evidence supports rollout.
import { projectTreeDialogue, referencedSources } from './tree-memory-projection-v16.mjs';
export const projectionMethods = ['full', 'user-anchors'];
export function projectContinuation(args) {
  if (!projectionMethods.includes(args.method)) throw Error('UNKNOWN_PROJECTION');
  const base = projectTreeDialogue({ ...args, method: args.method === 'full' ? 'full' : 'recent-1' });
  if (args.method === 'full') return base;
  const { archive, tree, recalledIds = [] } = args;
  const chosen = new Set(base.sourceIds);
  // User decisions cannot be classified as dispensable just by word frequency.
  // Until a typed supersession contract exists, preserve every original user
  // instruction in chronological order, including corrections and rejections.
  archive.forEach((m,i) => { if (m.role === 'user') chosen.add('m'+i); });
  for (const id of [...referencedSources(tree, archive), ...recalledIds]) {
    if (!/^m(?:0|[1-9]\d*)$/.test(id) || Number(id.slice(1)) >= archive.length) throw Error('UNKNOWN_SOURCE');
    chosen.add(id);
  }
  const lastAssistant = archive.findLastIndex(m => m.role === 'assistant');
  if (lastAssistant >= 0) chosen.add('m'+lastAssistant);
  const ids = [...chosen].sort((a,b)=>Number(a.slice(1))-Number(b.slice(1)));
  // Exact duplicate message bodies only; never semantic dedup of contracts.
  const duplicates = [], seen = new Map(), retained = [];
  for (const id of ids.toReversed()) {
    const m = archive[Number(id.slice(1))], key = JSON.stringify([m.role,m.content]);
    if (seen.has(key)) duplicates.push({sourceId:id,equivalentSourceId:seen.get(key)});
    else { seen.set(key,id); retained.push(id); }
  }
  const sourceIds = retained.reverse();
  return { messages: sourceIds.map(id=>({role:archive[Number(id.slice(1))].role,content:`[来源 ${id}]\n${archive[Number(id.slice(1))].content}`})),
    sourceIds, omittedIds: archive.flatMap((_,i)=>sourceIds.includes('m'+i)?[]:['m'+i]),
    treeSourceIds: referencedSources(tree,archive), duplicates,
    limitation:'Conservative user-source baseline, not a learned optimum. No LLM selector call; old source messages stay archived. Assistant evidence is retained when cited or actually recalled.' };
}
