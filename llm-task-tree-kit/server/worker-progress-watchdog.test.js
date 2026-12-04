import test from 'node:test';
import assert from 'node:assert/strict';
import {createProgressWatchdog, classifyCall, PROGRESS_ROUNDS_BEFORE_ADVICE} from './worker-progress-watchdog.js';

const call = (name, args = {}) => ({ function: { name, arguments: JSON.stringify(args) } });
const ok = (extra = {}) => ({ ok: true, ...extra });

test('a read is information, not artifact or verification', () => {
  assert.deepEqual(classifyCall(call('read_file', { path: 'a.js' }), ok()),
    { artifact: false, verification: false, information: true });
});

test('a repeated read carries no new information', () => {
  assert.equal(classifyCall(call('read_file', { path: 'a.js' }), ok(), { observationRepeated: true }).information, false);
});

test('a patch is a workspace artifact', () => {
  assert.equal(classifyCall(call('apply_patch', {}), ok()).artifact, true);
});

test('a tree write counts as an artifact but never as verification', () => {
  const verdict = classifyCall(call('task_tree_write', { file: 'task-tree.md' }), ok());
  assert.equal(verdict.artifact, true);
  assert.equal(verdict.verification, false);
});

test('a passing test command is verification; a failing one is not', () => {
  assert.equal(classifyCall(call('exec_command', { command: 'node --test x.test.js' }), ok({ exitCode: 0 })).verification, true);
  assert.equal(classifyCall(call('exec_command', { command: 'node --test x.test.js' }), ok({ exitCode: 1 })).verification, false);
});

test('a batched command list is recognised the same way', () => {
  const batch = call('exec_commands', { commands: [{ id: 'a', command: 'node --test a.test.js' }] });
  assert.equal(classifyCall(batch, ok({ exitCode: 0 })).verification, true);
  assert.equal(classifyCall(batch, ok({ ok: false })).verification, false);
});

test('a command that is still running is not progress of any kind', () => {
  assert.deepEqual(classifyCall(call('exec_command', { command: 'node --test x' }), ok({ running: true })),
    { artifact: false, verification: false, information: false });
});

test('a non-test command is information at most', () => {
  const verdict = classifyCall(call('exec_command', { command: 'ls -la' }), ok({ exitCode: 0 }));
  assert.equal(verdict.verification, false);
  assert.equal(verdict.information, true);
});

test('an artifact round resets the quiet counter but not a rule violation', () => {
  const w = createProgressWatchdog({ advisoryAfter: 3, stopAfter: 99 });
  for (let i = 0; i < 2; i += 1) w.noteRound([{ call: call('read_file', { path: 'a' }), result: ok() }]);
  w.noteRound([{ call: call('read_file', { path: 'a' }), result: ok() }]);
  assert.equal(w.snapshot().quietRounds, 3);
  w.noteRound([{ call: call('apply_patch', {}), result: ok() }]);
  assert.equal(w.snapshot().quietRounds, 0);
});

test('advice fires once per stall episode, not on every round', () => {
  const w = createProgressWatchdog({ advisoryAfter: 3, stopAfter: 99, repeatsBeforeAdvice: 1 });
  const entry = { call: call('read_file', { path: 'a' }), result: ok({ ok: false, error: 'denied' }), observationRepeated: true };
  const messages = [];
  for (let i = 0; i < 6; i += 1) { w.noteRound([entry]); const advice = w.advice(); if (advice) messages.push(advice); }
  assert.equal(messages.length, 1);
  assert.match(messages[0].content, /没有产生推进/);
});

test('a long stretch of fresh investigation is never nudged', () => {
  // Real traces show 13 consecutive rounds with no file write while reading
  // files, running commands and searching; every round brought new evidence.
  const w = createProgressWatchdog({ advisoryAfter: 3, stopAfter: 6 });
  const messages = [];
  for (let i = 0; i < 15; i += 1) {
    w.noteRound([{ call: call('read_file', { path: `f${i}.js` }), result: ok() }]);
    const advice = w.advice();
    if (advice) messages.push(advice);
  }
  assert.deepEqual(messages, []);
  assert.equal(w.verdict().stalled, false);
});

test('a dry stretch with no repetition is still only investigation', () => {
  const w = createProgressWatchdog({ advisoryAfter: 3, stopAfter: 6 });
  // New information every round but no artifact: quiet grows, repetition does not.
  for (let i = 0; i < 10; i += 1) w.noteRound([{ call: call('exec_command', { command: `rg x${i}` }), result: ok({ exitCode: 0 }) }]);
  assert.equal(w.advice(), null);
  assert.equal(w.verdict().stalled, false);
});

test('circling the same observation does trigger advice', () => {
  const w = createProgressWatchdog({ advisoryAfter: 3, stopAfter: 99 });
  for (let i = 0; i < 3; i += 1) w.noteRound([{ call: call('read_file', { path: 'a' }), result: ok(), observationRepeated: true }]);
  assert.match(w.advice().content, /没有产生推进/);
});

test('an artifact change clears the repetition count for the next episode', () => {
  const w = createProgressWatchdog({ advisoryAfter: 2, stopAfter: 99, repeatsBeforeAdvice: 1 });
  w.noteRound([{ call: call('read_file', { path: 'a' }), result: ok(), observationRepeated: true }]);
  w.noteRound([{ call: call('read_file', { path: 'a' }), result: ok(), observationRepeated: true }]);
  assert.equal(w.advice() !== null, true);
  w.noteRound([{ call: call('apply_patch', {}), result: ok() }]);
  assert.equal(w.snapshot().repeatsInQuiet, 0);
  assert.equal(w.snapshot().quietRounds, 0);
  // A new episode can advise again.
  w.noteRound([{ call: call('read_file', { path: 'a' }), result: ok(), observationRepeated: true }]);
  w.noteRound([{ call: call('read_file', { path: 'a' }), result: ok(), observationRepeated: true }]);
  assert.equal(w.advice() !== null, true);
});

test('a branch that keeps learning new information is never advised', () => {
  const w = createProgressWatchdog({ advisoryAfter: 3, stopAfter: 5 });
  const messages = [];
  for (let i = 0; i < 12; i += 1) {
    // New information every round, but no artifact and no verification.
    w.noteRound([{ call: call('exec_command', { command: `rg pattern-${i}` }), result: ok({ exitCode: 0 }) }]);
    const advice = w.advice();
    if (advice) messages.push(advice);
  }
  assert.deepEqual(messages, []);
  assert.equal(w.verdict().stalled, false);
});

test('a fully silent branch is stopped with a diagnosable code', () => {
  const w = createProgressWatchdog({ advisoryAfter: 2, stopAfter: 4 });
  const dead = { call: call('read_file', { path: 'a' }), result: ok({ ok: false }), observationRepeated: true };
  for (let i = 0; i < 4; i += 1) w.noteRound([dead]);
  const verdict = w.verdict();
  assert.equal(verdict.stalled, true);
  assert.equal(verdict.code, 'WORKER_NO_PROGRESS');
  assert.match(verdict.message, /保留/);
});

test('a disabled watchdog advises and stops nothing', () => {
  const w = createProgressWatchdog({ advisoryAfter: 1, stopAfter: 1, enabled: false });
  for (let i = 0; i < 5; i += 1) w.noteRound([{ call: call('read_file', { path: 'a' }), result: ok({ ok: false }), observationRepeated: true }]);
  assert.equal(w.advice(), null);
  assert.equal(w.verdict().stalled, false);
});

test('an empty round is not a progress question and does not advance counters', () => {
  const w = createProgressWatchdog({ advisoryAfter: 2, stopAfter: 3 });
  for (let i = 0; i < 10; i += 1) w.noteRound([]);
  assert.equal(w.snapshot().rounds, 0);
  assert.equal(w.verdict().stalled, false);
});

test('the default advisory threshold is reachable but not trivial', () => {
  assert.ok(PROGRESS_ROUNDS_BEFORE_ADVICE >= 5);
});

// Regression lock for the diagnosis surface. It used to be emptied entirely,
// which left the model unable to look anything up while diagnosing; the
// rejection is "no write tools", never "no tools".
import {isCompletionReviewReadTool} from './completion-review-readonly.js';
test('a diagnosis surface keeps read capabilities and drops only the broken write', () => {
  const tool = name => ({type: 'function', function: {name}});
  const available = [tool('read_file'), tool('web_search'), tool('exec_command'), tool('task_tree_write')];
  const diagnose = available.filter(candidate => isCompletionReviewReadTool(candidate));
  assert.ok(diagnose.length > 0, '诊断仍可读取与检索');
  assert.ok(diagnose.every(candidate => !/write|patch|delete/.test(candidate.function.name)),
    '诊断阶段不开放写入工具');
  assert.ok(available.some(candidate => candidate.function.name === 'read_file'),
    '只读能力在原始目录中存在，切片不会为空');
});
