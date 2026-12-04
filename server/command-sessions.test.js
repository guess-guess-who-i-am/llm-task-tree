import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCommandSessions } from './command-sessions.js';

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const nodeCommand = source => `${quote(process.execPath)} -e ${quote(source)}`;

function sessions(t, options) {
  const commands = createCommandSessions(options);
  t.after(() => commands.close());
  return commands;
}

test('the default tool wait returns control for an infinite command without requiring model opt-in', { timeout: 20000 }, async t => {
  const commands = sessions(t);
  const started = performance.now();
  const receipt = await commands.start(nodeCommand('console.log("default-yield");for(;;){}'));
  assert.equal(receipt.running, true);
  assert.equal(receipt.cancelled, false);
  assert.equal(receipt.timedOut, false);
  assert.match(receipt.stdout, /default-yield/);
  assert.ok(performance.now() - started < 15000, 'default yield must not depend on the command exiting');
  const stopped = await commands.control({ sessionId: receipt.sessionId, action: 'stop', waitMs: 2000 });
  assert.equal(stopped.running, false);
});

test('yielding is not a lifetime limit: a quiet valid command survives repeated polls', { timeout: 5000 }, async t => {
  const commands = sessions(t);
  const first = await commands.start(nodeCommand('setTimeout(()=>console.log("valid-result"),350)'), { yieldMs: 0 });
  assert.equal(first.running, true);
  for (let i = 0; i < 3; i++) {
    const polled = await commands.control({ sessionId: first.sessionId, waitMs: 20 });
    assert.equal(polled.running, true);
    assert.equal(polled.cancelled, false);
    assert.equal(polled.timedOut, false);
  }
  const final = await commands.control({ sessionId: first.sessionId, waitMs: 2000 });
  assert.equal(final.ok, true);
  assert.equal(final.exitCode, 0);
  assert.equal(final.stdout, 'valid-result\n');
  assert.deepEqual(commands.pending(), []);
});

test('a stuck command does not serialize a sibling command, and stopping it preserves the sibling', { timeout: 5000 }, async t => {
  const commands = sessions(t);
  const stuck = await commands.start(nodeCommand('for(;;){}'), { yieldMs: 0 });
  const healthy = await commands.start(nodeCommand('setTimeout(()=>console.log("sibling-ok"),300)'), { yieldMs: 0 });
  const [waiting, stopped] = await Promise.all([
    commands.control({ sessionId: healthy.sessionId, waitMs: 2000 }),
    commands.control({ sessionId: stuck.sessionId, action: 'stop', waitMs: 2000 })
  ]);
  assert.equal(stopped.running, false);
  assert.equal(stopped.cancelled, true);
  assert.equal(waiting.ok, true);
  assert.equal(waiting.cancelled, false);
  assert.equal(waiting.stdout, 'sibling-ok\n');
  assert.equal((await commands.start(nodeCommand('console.log("continue")'))).ok, true);
});

test('inherited stdout cannot trap the caller after the original command process exits', {
  timeout: 5000, skip: process.platform === 'win32'
}, async t => {
  const commands = sessions(t);
  const source = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','console.log("descendant-started");setInterval(()=>{},1000)'],{stdio:['ignore',1,2]});
    child.unref(); console.log('parent-exiting');`;
  const first = await commands.start(nodeCommand(source), { yieldMs: 200 });
  const next = await commands.control({ sessionId: first.sessionId, waitMs: 200 });
  assert.match(first.stdout + next.stdout, /parent-exiting/);
  assert.match(first.stdout + next.stdout, /descendant-started/);
  assert.equal(next.running, true, 'an inherited pipe is still open, not a completed command');
  const stopped = await commands.control({ sessionId: first.sessionId, action: 'stop', waitMs: 2000 });
  assert.equal(stopped.running, false, 'stop closes the descendant pipe too');
  assert.equal(stopped.cancelled, true);
});

test('runtime cancellation releases a pending poll and disallows new subprocesses', { timeout: 5000 }, async t => {
  const controller = new AbortController();
  const commands = sessions(t, { signal: controller.signal });
  const first = await commands.start(nodeCommand('setInterval(()=>{},1000)'), { yieldMs: 0 });
  const pending = commands.control({ sessionId: first.sessionId, waitMs: 3000 });
  controller.abort();
  const result = await pending;
  assert.equal(result.running, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.timedOut, false);
  await assert.rejects(commands.start(nodeCommand('console.log("must-not-start")')), /closed/);
});

test('an already cancelled runtime never launches a command', async t => {
  const controller = new AbortController();
  controller.abort();
  const commands = sessions(t, { signal: controller.signal });
  await assert.rejects(commands.start(nodeCommand('for(;;){}')), /closed/);
  assert.deepEqual(commands.pending(), []);
});

for (const ending of ['close', 'abort', 'stop']) test(`a completed shell's background child is reclaimed on ${ending}`, {
  timeout: 5000, skip: process.platform === 'win32'
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'command-background-'));
  const pidFile = path.join(root, 'child.pid');
  const controller = new AbortController();
  const commands = sessions(t, { signal: controller.signal });
  let backgroundPid;
  t.after(async () => {
    if (backgroundPid) try { process.kill(backgroundPid, 'SIGKILL'); } catch {}
    await rm(root, { recursive: true, force: true });
  });
  const source = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(child.pid));
    child.unref();`;
  const result = await commands.start(nodeCommand(source));
  backgroundPid = Number(await readFile(pidFile, 'utf8'));
  assert.equal(result.running, false);
  assert.equal(result.ok, true);
  process.kill(backgroundPid, 0); // Background commands remain available during the Agent's task.
  if (ending === 'abort') controller.abort();
  else if (ending === 'stop') await commands.control({ sessionId: result.sessionId, action: 'stop', waitMs: 0 });
  else commands.close();
  let alive = true;
  for (let i = 0; i < 60 && alive; i++) {
    try { process.kill(backgroundPid, 0); }
    catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
    if (alive) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(alive, false, 'finished shell must not exempt its surviving process group from cleanup');
  const final = await commands.control({ sessionId: result.sessionId, waitMs: 0 });
  assert.equal(final.ok, true, 'cleanup must preserve the successfully completed shell receipt');
  assert.equal(final.cancelled, false);
});
