import test from 'node:test';
import assert from 'node:assert/strict';
import {boundToolReceiptHistory, isElidedObservation} from './tool-history-budget.js';

const tool = (id, name = 'read_file', body) => ({
  role: 'tool', name, tool_call_id: id,
  content: body ?? JSON.stringify({ path: 'src/auth.js', content: 'x'.repeat(4000) })
});
const user = text => ({ role: 'user', content: text });
const assistant = text => ({ role: 'assistant', content: text });

test('a short history is left completely untouched', () => {
  const messages = [user('做一件事'), tool('c1'), tool('c2')];
  const result = boundToolReceiptHistory(messages, { keepRecent: 10 });
  assert.equal(result.elided, 0);
  assert.equal(result.messages, messages);
});

test('the newest receipts stay intact so the branch can still read them', () => {
  const messages = [user('u'), tool('old'), tool('mid'), tool('new1'), tool('new2')];
  const intact = messages[3].content;
  const result = boundToolReceiptHistory(messages, { keepRecent: 2, minBytes: 100 });
  assert.equal(isElidedObservation(result.messages[1]), true);
  assert.equal(isElidedObservation(result.messages[2]), true);
  assert.equal(result.messages[3], messages[3]);
  assert.equal(result.messages[4], messages[4]);
  assert.equal(result.messages[3].content, intact);
});

test('an elided receipt still says the tool ran, and says how to get the body', () => {
  const messages = [tool('c0'), tool('c1'), tool('c2')];
  const result = boundToolReceiptHistory(messages, { keepRecent: 1, minBytes: 100 });
  const body = JSON.parse(result.messages[0].content);
  assert.equal(body.observationElided, true);
  assert.equal(body.toolCallId, 'c0');
  assert.match(body.guidance, /确实执行过/);
  assert.match(body.guidance, /不要因省略而重跑/);
  // A readable source is named, so the omission is not information loss.
  assert.match(body.guidance, /src\/auth\.js/);
});

test('an elided command receipt names the archived output path', () => {
  const command = { role: 'tool', name: 'exec_command', tool_call_id: 'cmd1',
    content: JSON.stringify({ exitCode: 0, stdout: 'z'.repeat(6000),
      archivedOutput: { stdoutPath: '/tmp/out/stdout.txt', stderrPath: '/tmp/out/stderr.txt' } }) };
  const result = boundToolReceiptHistory([command, tool('keep')], { keepRecent: 1, minBytes: 100 });
  assert.match(JSON.parse(result.messages[0].content).guidance, /\/tmp\/out\/stdout\.txt/);
});

test('a receipt cited by a later message is never elided', () => {
  const messages = [
    tool('source'),
    tool('second'),
    { role: 'tool', name: 'read_file', tool_call_id: 'third',
      content: JSON.stringify({ contentReference: { toolCallId: 'source' }, note: '见所指回执' }) },
    tool('keep')
  ];
  const result = boundToolReceiptHistory(messages, { keepRecent: 1, minBytes: 100 });
  assert.equal(isElidedObservation(result.messages[0]), false);
  assert.equal(isElidedObservation(result.messages[1]), true);
});

test('a failed receipt keeps its failure facts after elision', () => {
  const failed = { role: 'tool', name: 'exec_command', tool_call_id: 'f1',
    content: JSON.stringify({ ok: false, exitCode: 2, error: 'boom', stdout: 'y'.repeat(4000) }) };
  const result = boundToolReceiptHistory([failed, tool('keep')], { keepRecent: 1, minBytes: 100 });
  const body = JSON.parse(result.messages[0].content);
  assert.equal(body.failed, true);
  assert.equal(body.exitCode, 2);
});

test('a small receipt is not worth an indirection', () => {
  const messages = [tool('tiny', 'read_file', 'abcdef'), tool('keep')];
  const result = boundToolReceiptHistory(messages, { keepRecent: 1, minBytes: 2048 });
  assert.equal(result.elided, 0);
});

test('an already elided receipt is not re-processed on later rounds', () => {
  const messages = [tool('a'), tool('b'), tool('c')];
  const first = boundToolReceiptHistory(messages, { keepRecent: 1, minBytes: 100 });
  const second = boundToolReceiptHistory(first.messages, { keepRecent: 1, minBytes: 100 });
  assert.equal(second.elided, 0);
  // Elision is monotonic: nothing is re-expanded.
  assert.equal(isElidedObservation(second.messages[0]), true);
});

test('non-tool messages are never touched', () => {
  const messages = [user('重要的用户要求'), assistant('我说过的话'), tool('a'), tool('b')];
  const result = boundToolReceiptHistory(messages, { keepRecent: 1, minBytes: 100 });
  assert.equal(result.messages[0].content, '重要的用户要求');
  assert.equal(result.messages[1].content, '我说过的话');
});

test('the array length is preserved so message indices stay stable', () => {
  const messages = [user('u'), tool('a'), assistant('a'), tool('b'), tool('c')];
  const result = boundToolReceiptHistory(messages, { keepRecent: 1, minBytes: 100 });
  assert.equal(result.messages.length, messages.length);
});

test('saved bytes are reported for measurement', () => {
  const messages = [tool('a'), tool('b'), tool('c')];
  const result = boundToolReceiptHistory(messages, { keepRecent: 1, minBytes: 100 });
  assert.ok(result.savedBytes > 4000);
});

test('disabled means no change at all', () => {
  const messages = [tool('a'), tool('b')];
  const result = boundToolReceiptHistory(messages, { keepRecent: 0, enabled: false });
  assert.equal(result.elided, 0);
  assert.equal(result.messages, messages);
});

test('an unknown tool is not elided because its body may not be retrievable', () => {
  const messages = [tool('a', 'some_custom_tool'), tool('b')];
  const result = boundToolReceiptHistory(messages, { keepRecent: 1, minBytes: 100 });
  assert.equal(isElidedObservation(result.messages[0]), false);
});
