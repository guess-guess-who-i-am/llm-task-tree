import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createDirectNodeWorkspace } from '../server/direct-node-workspace.js';
import { createGitWorkspaceManager } from '../server/parallel-worktree.js';
import { startCodexTurn } from '../server/codex-run.js';
import { localNetworkEnvironment } from '../server/network-environment.js';

// Resume only the already-produced parent candidate. Never rerun accepted workers.
const source = path.resolve(import.meta.dirname, '..');
const evidence = JSON.parse(await readFile(path.join(source, 'docs/adaptive-node-deepseek-live.json')));
const parallel = JSON.parse(await readFile(path.join(source, 'docs/adaptive-node-parallel-live.json')));
const projectRoot = evidence.fixture;
const parentState = JSON.parse(await readFile(path.join(projectRoot, '.task-tree-direct-state.json')));
const run = parentState.runs.find(run => run.nodeId === 'LARGE');
const manager = createGitWorkspaceManager({ projectRoot });
const directory = path.join(path.dirname(parallel.workspace.runDir), run.id);
const workerPath = path.join(directory, 'worker-node');
const startTurn = async options => startCodexTurn({ ...options, environment: {
  ...await localNetworkEnvironment(), TASK_TREE_PROJECT_ROOT: projectRoot,
  TASK_TREE_GLOBAL_ENV_FILE: '/Library/hyf/并行ide/.env', TASK_TREE_QUALITY_MODE: 'advisory'
} });
const workspace = createDirectNodeWorkspace({ projectRoot, workspace: manager, startTurn });
const started = Date.now();
const phases = [];
const state = { runId: run.id, workerPath, integrationPath: path.join(directory, 'integration'),
  snapshotCommit: await manager.head(workerPath), delegationBaseCommit: parallel.workspace.snapshotCommit };
const result = { fixture: projectRoot, reusedWorkers: parallel.jobs.map(job => job.taskId), phases };
try {
  result.receipt = await workspace.finish(state, { nodeId: 'LARGE', objective: run.prompt,
    output: run.output || evidence.cases[0].output, status: 'completed', threadId: run.threadId,
    onPhase: (phase, message) => { phases.push({ phase, message, elapsedMs: Date.now() - started }); console.log(phase); } });
  for (const file of ['attachments.md', 'streaming.md', 'history.md']) assert.ok((await readFile(path.join(projectRoot, 'deliverables', file), 'utf8')).length >= 100);
  assert.match(await readFile(path.join(projectRoot, 'task-tree.md'), 'utf8'), /LARGE[\s\S]*CurrentResult:/);
  result.ok = true;
} catch (error) { result.ok = false; result.error = error.message; process.exitCode = 1; }
result.wallMs = Date.now() - started;
await writeFile(path.join(source, 'docs/adaptive-node-finalize-reuse.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
