import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareHeldoutRecovery } from './resume-ide-memory-heldout.mjs';
const idle = { taskId: 'event-idempotency', method: 'full', trial: 1, status: 'failed', failureKind: 'execution', state: 5, error: '模型 API 响应连续 120 秒没有数据', calls: [{ status: 'completed' }, { status: 'failed', timing: { rounds: [{ errorCode: 'MODEL_STREAM_IDLE_TIMEOUT' }] } }] };
test('only receipt-proven transport failure is reclassified; original stages and bytes stay intact', () => {
  const rows = [idle, { ...idle, status: 'completed' }, { ...idle, method: 'minimal-core', error: 'STAGE_CONTRACT_FAILED', calls: [{ status: 'completed' }] }];
  const text = JSON.stringify({ schema: 'ide-memory-heldout/v1', plannedJobs: [{ trial: 1 }], version: 'frozen', rows });
  const result = prepareHeldoutRecovery(text, '/tmp/frozen.json');
  assert.equal(result.rows[0].failureKind, 'transport'); assert.deepEqual(result.rows[0].calls, idle.calls); assert.equal(result.rows[0].state, 5);
  assert.deepEqual(result.rows[1], rows[1]); assert.deepEqual(result.rows[2], rows[2]); assert.equal(JSON.parse(text).rows[0].failureKind, 'execution');
  assert.equal(result.recoverySource.reclassified.length, 1); assert.equal(result.recoverySource.sha256.length, 64);
});
test('unfinished source cannot be forked and earlier idle cannot hide later substantive failure', () => {
  assert.throws(() => prepareHeldoutRecovery(JSON.stringify({ schema: 'ide-memory-heldout/v1', plannedJobs: [1], rows: [{ status: 'running' }] }), '/tmp/a'), /ended/);
  const row = { ...idle, error: 'STAGE_CONTRACT_FAILED', calls: [...idle.calls, { status: 'completed' }] };
  const result = prepareHeldoutRecovery(JSON.stringify({ schema: 'ide-memory-heldout/v1', plannedJobs: [1], rows: [row] }), '/tmp/a');
  assert.equal(result.rows[0].failureKind, 'execution'); assert.equal(result.recoverySource.reclassified.length, 0);
});
