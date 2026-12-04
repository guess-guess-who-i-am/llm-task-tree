import test from 'node:test';
import assert from 'node:assert/strict';
import {createKeyedQueue, peerRelayLocks} from './keyed-queue.js';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise, resolve}; };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('operations with disjoint keys overlap instead of queueing', async () => {
  const queue = createKeyedQueue();
  const order = [];
  const gate = deferred();
  const first = queue.run(['a'], async () => { order.push('a-start'); await gate.promise; order.push('a-end'); });
  await tick();
  const second = queue.run(['b'], async () => { order.push('b-start'); order.push('b-end'); });
  await second;
  assert.deepEqual(order, ['a-start', 'b-start', 'b-end']);
  gate.resolve();
  await first;
});

test('operations sharing one key are strictly ordered', async () => {
  const queue = createKeyedQueue();
  const order = [];
  const first = queue.run(['a', 'b'], async () => { order.push('1-start'); await new Promise(r => setTimeout(r, 20)); order.push('1-end'); });
  const second = queue.run(['b', 'c'], async () => { order.push('2-start'); });
  await Promise.all([first, second]);
  assert.deepEqual(order, ['1-start', '1-end', '2-start']);
});

test('a failing operation releases its keys for the next holder', async () => {
  const queue = createKeyedQueue();
  await assert.rejects(queue.run(['x'], async () => { throw new Error('boom'); }), /boom/);
  const result = await queue.run(['x'], async () => 'ok');
  assert.equal(result, 'ok');
});

test('no keys means no locking at all', async () => {
  const queue = createKeyedQueue();
  assert.equal(await queue.run([], async () => 7), 7);
});

test('settled keys are not retained forever', async () => {
  const queue = createKeyedQueue();
  for (let i = 0; i < 50; i += 1) await queue.run([`key-${i}`], async () => i);
  await tick();
  assert.equal(queue.size, 0);
});

test('a peer relay touches both endpoint branches', () => {
  assert.deepEqual(peerRelayLocks({source: {taskId: 'a'}, request: {toTaskId: 'b'}}), ['a', 'b']);
});
