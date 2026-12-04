import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

// Exercise the real launcher control flow, with process/OS capabilities injected.
// Never import its top-level executable against the user's launchd services.
async function attemptRefresh(relative, { reachable = true, idle = false } = {}) {
  const filename = path.resolve(import.meta.dirname, '..', relative);
  const source = (await readFile(filename, 'utf8'))
    .replace(/^import .*;\n/gm, '')
    .replaceAll('import.meta.dirname', JSON.stringify(path.dirname(filename)));
  const calls = [], stopped = new Error('fixture finished');
  let idleChecks = 0;
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === 'bootout') throw stopped;
    return { stdout: '' };
  };
  const noWrite = async () => { throw new Error('deferred update must not change service files'); };
  const execute = new AsyncFunction('createHash', 'spawn', 'execFile', 'promisify',
    'mkdir', 'readFile', 'writeFile', 'os', 'path', 'localNetworkEnvironment',
    'runtimeRevision', 'projectServiceIdle', 'process', 'fetch', 'console', source);
  try {
    await execute(createHash, () => { throw new Error('must not spawn'); }, () => {}, () => run,
      noWrite, async () => 'old service definition', noWrite,
      { homedir: () => '/fixture-home' }, path, async value => value,
      async () => 'new-runtime-revision', async () => { idleChecks++; return idle; },
      { argv: ['node', filename, 'start', '/fixture-project/llm-task-tree', '/fixture-project', '5453', '127.0.0.1', '/fixture-env'],
        platform: 'darwin', execPath: '/fixture-node', getuid: () => 501,
        exit: () => { throw stopped; } },
      async () => { if (reachable === 'timeout') throw new Error('request timed out'); return { ok: reachable }; },
      { warn() {} });
  } catch (error) { if (error !== stopped) throw error; }
  return { calls, idleChecks };
}

const launchers = ['scripts/project-service-macos.mjs'];
if (existsSync(path.resolve(import.meta.dirname, '../llm-task-tree-kit/scripts/project-service-macos.mjs'))) {
  launchers.push('llm-task-tree-kit/scripts/project-service-macos.mjs');
}
for (const relative of launchers) {
  for (const reachable of ['timeout', false, true]) {
    test(`${relative}: unreachable, unhealthy or busy service is never booted out (${reachable})`, async () => {
      const result = await attemptRefresh(relative, { reachable, idle: false });
      assert.equal(result.calls.some(call => call[1] === 'bootout'), false,
        'unknown service health is not permission to terminate the existing process');
      assert.equal(result.idleChecks, 1, 'every replacement must pass the idle gate');
    });
  }
  test(`${relative}: confirmed idle service may proceed to managed replacement`, async () => {
    const result = await attemptRefresh(relative, { idle: true });
    assert.equal(result.idleChecks, 1);
    assert.equal(result.calls.filter(call => call[1] === 'bootout').length, 1);
  });
}
