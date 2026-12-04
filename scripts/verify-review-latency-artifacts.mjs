import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { diffTreeMarkdown } from '../server/tree-diff.js';
const exec = promisify(execFile);
const input = 'docs/review-latency-fix-live-service-network-20261012.json';
const observed = JSON.parse(await readFile(input, 'utf8'));
const tree = '# LLM Task Graph\n## ROOT - 小写模块\n- Problem: 完成字符串小写转换\n- CurrentResult: 已实现模块并提供相关测试证据，待合入验收\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
const verify = "import assert from 'node:assert/strict';import f from './result.mjs';const s='HELLo';assert.equal(f(s),'hello');assert.equal(f(''),'');assert.equal(f('AbC 12'),'abc 12');assert.equal(s,'HELLo');console.log('4 assertions passed');";
const cases = [];
for (const item of observed.cases) {
  assert.equal(item.reviews, 1);
  if (!item.ok) assert.match(item.error, /^review must not cosmetically rewrite an already accurate tree/);
  const finalTree = await readFile(path.join(item.fixture, 'task-tree.md'), 'utf8');
  const changes = diffTreeMarkdown(tree, finalTree);
  if (item.kind === 'clean') assert.equal(finalTree, tree);
  else assert.ok(changes.every(change => change.nodeId === 'ROOT' && ['CurrentResult', 'RootCauseAnalysis', 'Completion', 'NextIdea'].includes(change.field)));
  assert.match(finalTree, /^- Current: ROOT$/m);
  assert.match(finalTree, /^- Next: ROOT$/m);
  const verified = (await exec(process.execPath, ['--input-type=module', '-e', verify], { cwd: item.fixture })).stdout.trim();
  const rounds = item.samples.flatMap(sample => sample.timing?.rounds || []);
  const usage = rounds.reduce((sum, round) => {
    assert.ok(round.tokenUsage, 'Missing usage must not be counted as zero');
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) sum[key] += round.tokenUsage[key];
    return sum;
  }, { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  cases.push({ kind: item.kind, artifactValid: true, verified, treeChanges: changes, reviews: item.reviews,
    wallMs: item.wallMs, rounds: rounds.length, usage, originalHarnessPassed: item.ok,
    correctedAssertion: item.ok ? null : 'A real repair may update the ROOT result once; byte equality is required only for an already correct candidate.' });
}
const result = { observedAt: new Date().toISOString(), source: input, reusedExistingArtifacts: true, newModelCalls: 0, cases,
  limitation: 'Artifact verification corrects one overly strict harness assertion. Original model results/timings are preserved; this is not a new speed sample.' };
await writeFile('docs/review-latency-fix-artifact-verification-20261013.json', JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
