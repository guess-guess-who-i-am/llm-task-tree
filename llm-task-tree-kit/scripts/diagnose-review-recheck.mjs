// Diagnostic, not a production fix: reproduce unnecessary rechecks using the
// real Git workspace and completion boundary, with a deterministic model stub.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createDirectNodeWorkspace } from '../server/direct-node-workspace.js';
import { createGitWorkspaceManager } from '../server/parallel-worktree.js';

const tree = '# LLM Task Graph\n## ROOT - 检查复现\n- Problem: 一个模块返回42\n# GraphState\n- Current: ROOT\n- Next: ROOT\n# Edges\n';
const results = [];
for (const variant of ['clean', 'reviewer-runtime-cache', 'registry-order-only']) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'review-recheck-diagnostic-'));
  const started = performance.now();
  const calls = [];
  let checks = 0;
  try {
    await writeFile(path.join(root, 'task-tree.md'), tree);
    if (variant === 'reviewer-runtime-cache') {
      await writeFile(path.join(root, '.task-tree-threads.json'), JSON.stringify({ fetchedAt: 1, threads: [] }));
    }
    if (variant === 'registry-order-only') {
      await writeFile(path.join(root, 'task-trees.json'), JSON.stringify({ version: 1, active: 'main', trees: [] }));
    }
    const workspace = createGitWorkspaceManager({ projectRoot: root, tempRoot: root });
    workspace.setTimingObserver(sample => calls.push(sample));
    const executor = createDirectNodeWorkspace({ projectRoot: root, workspace, reviewTurn: async options => {
      checks++;
      const code = await readFile(path.join(options.cwd, 'result.mjs'), 'utf8');
      assert.equal(code, 'export default () => 42;\n');
      if (checks === 1 && variant === 'reviewer-runtime-cache') {
        // Same kind of cache refresh produced by the real task-tree runtime.
        await writeFile(path.join(options.cwd, '.task-tree-threads.json'), JSON.stringify({ fetchedAt: 2, threads: [] }));
      }
      if (checks === 1 && variant === 'registry-order-only') {
        // Three serializations of the exact same object, without code changes.
        const candidate = { active: 'main', version: 1, trees: [] };
        const live = { trees: [], active: 'main', version: 1 };
        assert.deepEqual(candidate, live);
        await writeFile(path.join(options.cwd, 'task-trees.json'), JSON.stringify(candidate));
        await writeFile(path.join(root, 'task-trees.json'), JSON.stringify(live));
      }
      return { status: 'completed', output: '{"verdict":"pass","reason":"模块实际内容符合任务"}' };
    } });
    const state = await executor.prepare(variant);
    await writeFile(path.join(state.workerPath, 'result.mjs'), 'export default () => 42;\n');
    const receipt = await executor.finish(state, { nodeId: 'ROOT', objective: '模块返回42', status: 'completed' });
    assert.equal(await readFile(path.join(root, 'result.mjs'), 'utf8'), 'export default () => 42;\n');
    if (variant === 'reviewer-runtime-cache') {
      assert.deepEqual(JSON.parse(await readFile(path.join(root, '.task-tree-threads.json'), 'utf8')), { fetchedAt: 1, threads: [] });
    }
    results.push({ variant, checks, desiredChecks: 1, unnecessaryRechecks: checks - 1,
      wallMs: Math.round(performance.now() - started), appliedFiles: receipt.appliedFiles,
      gitCalls: calls.length, gitWorkMs: calls.reduce((sum, call) => sum + call.durationMs, 0),
      baseCheckFiles: calls.filter(call => call.command === 'ls-tree').map(call => call.args.at(-1)) });
  } finally {
    // Only this newly created, exact temporary fixture is removed.
    await rm(root, { recursive: true, force: true });
  }
}
console.log(JSON.stringify({ results, limitation: 'Real workspace boundary; deterministic model stub. Times do not measure real model latency. Unnecessary rechecks are observed defects, not passing functional acceptance.' }, null, 2));
