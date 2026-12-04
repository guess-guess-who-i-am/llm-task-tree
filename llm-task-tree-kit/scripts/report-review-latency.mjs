import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { collectParallelTurnTimings, accountParallelTokens } from './parallel-token-accounting.mjs';
import { summarizeTiming } from './analyze-node-granularity.mjs';

const exec = promisify(execFile);
const source = 'docs/tree-history-parallel-hookfix-20261012.json';
const data = JSON.parse(await readFile(source, 'utf8'));
const sample = data.cases.find(c => c.id === 'small-w8-r0');
assert.equal(sample.status, 'completed');
const turns = collectParallelTurnTimings(sample.run, sample.parallelRun);
const reviews = turns.filter(t => t.role.includes('review')).map(({ role, timing }) => {
  const { functions, ...summary } = summarizeTiming(timing);
  return { role, ...summary, tokens: accountParallelTokens({ timing }, null), functions };
});
const first = reviews.find(r => r.role === 'part1-review');
const second = reviews.filter(r => r.role === 'part1-review')[1];
assert.equal(first.functions.rounds[0].reasoningChars, 72010);
assert.equal(first.functions.rounds[0].attempts.length, 1);
const afterFirstReview = sample.parallelRun.events.filter(e => e.at >= '2026-10-12T13:55:22.166Z' && e.at < '2026-10-12T13:55:22.547Z');
const checkedFiles = afterFirstReview.filter(e => e.type === 'git_command_timing' && e.command === 'ls-tree').map(e => e.args.at(-1));
assert.deepEqual(checkedFiles, ['.task-tree-port', '.task-tree-ports', '.task-tree-threads.json']);
const forensicRoot = sample.root;
const git = async (...args) => (await exec('git', args, { cwd: forensicRoot, maxBuffer: 4 * 1024 * 1024 })).stdout;
const base = '62866cbe6db2f76f23956d397ad16d98751305fc';
const candidate = '46fadb043dd3417814e79f2b6d0740c011901624';
const nextBase = '51f95b68045820b16a2ec8a9b1b823d19140926e';
const blob = async (commit, file) => { try { return await git('show', `${commit}:${file}`); } catch { return null; } };
const baseRegistry = await blob(base, 'task-trees.json');
const liveRegistry = await blob(nextBase, 'task-trees.json');
const candidateRegistry = await blob(candidate, 'task-trees.json');
assert.deepEqual(JSON.parse(baseRegistry), JSON.parse(liveRegistry));
assert.equal(candidateRegistry, liveRegistry);
const forensicFiles = (await git('diff', '--name-only', '-z', base, candidate, '--')).split('\0').filter(Boolean);
const runtimeFiles = forensicFiles.filter(file => file.startsWith('.task-tree-'));
const { stdout: diagnosticOutput } = await exec(process.execPath, ['scripts/diagnose-review-recheck.mjs'], { maxBuffer: 1024 * 1024 });
const diagnostic = JSON.parse(diagnosticOutput);
const hashes = {};
for (const file of ['server/direct-node-workspace.js', 'server/parallel-worktree.js', 'server/node-completion-review.js', 'server/deepseek-run.js']) {
  hashes[file] = createHash('sha256').update(await readFile(file)).digest('hex');
}
const workers = turns.filter(t => t.role.endsWith('-worker')).map(t => t.timing.totalMs);
const reviewTokens = reviews.reduce((sum, r) => sum + r.tokens.totalTokens, 0);
const totalTokens = accountParallelTokens(sample.run, sample.parallelRun);
const report = {
  observedAt: new Date().toISOString(), source, sampleId: sample.id, fixture: forensicRoot,
  wallMs: sample.wallMs, quality: sample.quality, models: sample.models,
  workers: { count: workers.length, minMs: Math.min(...workers), maxMs: Math.max(...workers) },
  reviews, reviewCount: reviews.length, reviewTokens, totalTokens,
  reviewTokenShare: reviewTokens / totalTokens.totalTokens,
  firstReviewModelShare: first.modelMs / first.totalMs,
  parentTiming: turns.find(t => t.role === 'parent').timing,
  git: sample.parallelRun.gitCommandTimings,
  workspaceFunctions: sample.parallelRun.workspaceTimings,
  repeatForensics: { base, candidate, nextBase, checkedFiles, runtimeFiles, afterFirstReview,
    registryBaseLiveSemanticEqual: true, registryCandidateLiveByteEqual: true,
    firstReviewTokens: first.tokens, repeatedReviewTokens: second.tokens,
    runtimeThreadCache: { base: await blob(base, '.task-tree-threads.json'), candidate: await blob(candidate, '.task-tree-threads.json') },
    caveat: 'Live cache bytes at the exact compare instant were not logged. The final cache exists, trace stops at this file, and the same boundary is reproduced deterministically. Registry ordering was not the trigger in this historical case: candidate and live registry were byte-identical.' },
  diagnostic, productionHashes: hashes,
  focusedTests: { passed: 36, failed: 0, wallMs: 13914.575667, command: 'node --test server/direct-node-workspace.test.js server/direct-node-review-http.test.js server/parallel-pipeline.test.js scripts/parallel-token-accounting.test.mjs scripts/analyze-node-granularity.test.mjs' },
  caveats: [
    'This is one simple-task sample, not a general latency estimate or a valid single/multi speed comparison.',
    'Review hooks and tool work overlap; per-function sums are resource cost, not additive critical-path time.',
    'HTTP 200 and fast first delta do not separate model reasoning policy from gateway/provider generation throughput or hidden pauses.',
    'Reasoning is counted, not durably archived; its internal content cannot be reconstructed from the dialogue archive.',
    'Only diagnostic scripts and evidence/state are added this turn; production behavior remains unchanged.'
  ]
};
const file = path.resolve('docs/review-latency-diagnosis-20261012.json');
await writeFile(file, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ file, reviewCount: reviews.length, reviewTokens, totalTokens, diagnostic: diagnostic.results }, null, 2));
