// Correct evidence addressing without altering old gates or historical scores.
import { parseTreeNodeFields } from '../server/tree-quality.js';
import { memoryGateCases } from './tree-memory-gate.mjs';
export { readerPrompt, reviewerPrompt, calibrationCases, parseGate, scoreReader } from './tree-memory-gate.mjs';
export function nodeEvidence(markdown) {
  const nodes = parseTreeNodeFields(markdown);
  return nodes.map(node => ({ id: node.id, content: `## ${node.id} - ${node.title}\n` + Object.entries(node.fields).map(([key, value]) => `- ${key}: ${value}`).join('\n') }));
}
export function memoryGateCasesV16(row) {
  const cases = memoryGateCases(row); if (!cases) return null;
  return { ...cases,
    treeReader: { ...cases.treeReader, tree: nodeEvidence(cases.treeReader.tree[0].content) },
    review: { ...cases.review, tree: cases.review.tree.length ? nodeEvidence(cases.review.tree[0].content) : [] } };
}
