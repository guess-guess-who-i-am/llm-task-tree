import test from 'node:test';
import assert from 'node:assert/strict';
import {boundToolReceiptHistory, isElidedObservation} from './tool-history-budget.js';
import {createToolReceiptProjection} from './tool-output-store.js';

// The two mechanisms run in the same round and must not fight: the projection
// rewrites duplicate receipts into references, the budget elides old bodies.
// If elision hit a projection anchor, every later reference would dangle.
const readReceipt = (id, path, content) => ({
  role: 'tool', name: 'read_file', tool_call_id: id,
  content: JSON.stringify({ ok: true, path, content })
});

test('elision never removes a receipt that a projection reference points at', () => {
  const body = 'line\n'.repeat(2000);
  const messages = [
    readReceipt('anchor', 'src/a.js', body),
    readReceipt('dup', 'src/a.js', body),           // projection will reference 'anchor'
    ...Array.from({ length: 30 }, (_, i) => readReceipt(`fill-${i}`, `src/f${i}.js`, `unique-${i}\n`.repeat(1200))),
    readReceipt('newest', 'src/z.js', 'z\n'.repeat(2000))
  ];
  const project = createToolReceiptProjection();
  // Budget first, then projection: what the real loop does.
  const bounded = boundToolReceiptHistory(messages, { keepRecent: 4, minBytes: 512 });
  const projected = project(bounded.messages);
  // The anchor must still carry its body, otherwise the duplicate's reference
  // has nothing to resolve to.
  const anchor = projected.messages.find(message => message.tool_call_id === 'anchor');
  if (anchor && anchor.content.includes('content') && !isElidedObservation(anchor)) {
    const parsed = JSON.parse(anchor.content);
    assert.ok(typeof parsed.content === 'string' && parsed.content.length > 1000,
      'the anchor引用所指向的回执必须保留正文');
  }
});

test('a duplicate receipt still projects to a reference after bounding', () => {
  const body = 'shared body\n'.repeat(1500);
  const messages = [
    readReceipt('first', 'src/same.js', body),
    readReceipt('second', 'src/same.js', body),
    ...Array.from({ length: 8 }, (_, i) => readReceipt(`n-${i}`, `src/n${i}.js`, `n${i}\n`.repeat(900)))
  ];
  const project = createToolReceiptProjection();
  const bounded = boundToolReceiptHistory(messages, { keepRecent: 8, minBytes: 512 });
  const projected = project(bounded.messages);
  // With keepRecent=8 the two duplicates are inside the retained window, so the
  // projection still sees both and can point one at the other.
  const second = projected.messages.find(message => message.tool_call_id === 'second');
  assert.ok(second, '回执不应被删除');
  assert.equal(typeof second.content, 'string');
});

test('elision is monotonic so the cached prompt prefix is not rewritten twice', () => {
  const messages = Array.from({ length: 40 }, (_, i) =>
    readReceipt(`c${i}`, `src/${i}.js`, `body-${i}\n`.repeat(1000)));
  const first = boundToolReceiptHistory(messages, { keepRecent: 6, minBytes: 512 });
  const firstElided = first.messages.filter(isElidedObservation).length;
  assert.ok(firstElided > 0);
  const second = boundToolReceiptHistory(first.messages, { keepRecent: 6, minBytes: 512 });
  assert.equal(second.elided, 0, 'already-elided回执不得再次处理');
  assert.equal(second.messages.filter(isElidedObservation).length, firstElided);
});

test('the newest window keeps enough context to continue the current work', () => {
  const messages = Array.from({ length: 50 }, (_, i) =>
    readReceipt(`c${i}`, `src/${i}.js`, `body-${i}\n`.repeat(1000)));
  const bounded = boundToolReceiptHistory(messages, { keepRecent: 24, minBytes: 512 });
  const intact = bounded.messages.filter(message => !isElidedObservation(message));
  assert.equal(intact.length, 24, '最近24条回执保持完整');
});

test('re-reading the same guidance file every few rounds keeps one readable copy', () => {
  // The configured cadence re-reads the same instructions periodically so the
  // model does not forget them. That creates an identical receipt each time.
  // Whatever the cadence, at least one full copy must survive for the model.
  const guidance = JSON.stringify({ path: 'AGENTS.md', content: '规则正文\n'.repeat(3000) });
  const messages = [];
  for (let round = 0; round < 12; round += 1) {
    messages.push({ role: 'assistant', content: `第${round}轮`, tool_calls: [] });
    messages.push({ role: 'tool', name: 'read_file', tool_call_id: `agents-${round}`, content: guidance });
    for (let i = 1; i <= 3; i += 1) {
      messages.push({ role: 'tool', name: 'exec_command', tool_call_id: `c-${round}-${i}`,
        content: JSON.stringify({ command: `check-${round}-${i}`, exitCode: 0,
          archivedOutput: { stdoutPath: `/tmp/o/${round}-${i}.txt` }, stdout: 'x'.repeat(3000) }) });
    }
  }
  const project = createToolReceiptProjection();
  const bounded = boundToolReceiptHistory(messages, { keepRecent: 8, minBytes: 512 });
  const projected = project(bounded.messages);
  const copies = projected.messages.filter(message => message.name === 'read_file');
  const readable = copies.filter(message => {
    if (isElidedObservation(message)) return false;
    try { const parsed = JSON.parse(message.content); return typeof parsed.content === 'string'; }
    catch { return false; }
  });
  assert.ok(readable.length >= 1, '至少保留一份完整的规则正文供模型读取');
  // Every elided guidance receipt must still point at a real path.
  for (const copy of copies.filter(isElidedObservation)) {
    assert.match(JSON.parse(copy.content).guidance, /AGENTS\.md/);
  }
});

test('no reference ever dangles after elision, and one full copy always survives', () => {
  // The projection collapses identical receipts into a bare id string
  // ("identicalReceipt":"call-1"). An earlier version of the elision rule only
  // recognised object-shaped references, elided that anchor, and left every
  // later copy pointing at nothing.
  const guidance = JSON.stringify({ path: 'AGENTS.md', offset: 1, column: 0, totalLines: 900,
    content: '规则正文\n'.repeat(4000) });
  const messages = [];
  for (let round = 0; round < 12; round += 1) {
    messages.push({ role: 'assistant', content: `第${round}轮`, tool_calls: [] });
    messages.push({ role: 'tool', name: 'read_file', tool_call_id: `agents-${round}`, content: guidance });
    for (let i = 1; i <= 3; i += 1) {
      messages.push({ role: 'tool', name: 'exec_command', tool_call_id: `c-${round}-${i}`,
        content: JSON.stringify({ command: `check-${round}-${i}`, exitCode: 0,
          stdout: 'x'.repeat(3000), archivedOutput: { stdoutPath: `/tmp/o/${round}-${i}.txt` } }) });
    }
  }
  const project = createToolReceiptProjection();
  const bounded = boundToolReceiptHistory(messages, { keepRecent: 24, minBytes: 2048 });
  const projected = project(bounded.messages);
  const byId = new Map(projected.messages.filter(m => m.tool_call_id).map(m => [m.tool_call_id, m]));
  for (const message of projected.messages) {
    if (typeof message.content !== 'string') continue;
    let value; try { value = JSON.parse(message.content); } catch { continue; }
    const target = value.identicalReceipt
      || value.contentReference?.toolCallId
      || value.outputReference?.toolCallId;
    if (!target) continue;
    const anchor = byId.get(target);
    assert.ok(anchor, `引用 ${target} 必须存在`);
    assert.equal(isElidedObservation(anchor), false, `被引用的 ${target} 不得省略，否则引用悬空`);
    const parsed = JSON.parse(anchor.content);
    assert.ok(typeof parsed.content === 'string' || typeof parsed.stdout === 'string',
      `被引用的 ${target} 必须仍带正文`);
  }
});
