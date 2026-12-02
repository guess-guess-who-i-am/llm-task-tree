import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {approveComputerGuidance,computerApprovalStatus,consumeComputerApproval,requestComputerApproval} from './computer-approvals.js';

const temp = async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'computer-approvals-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
};

test('a destructive action stays blocked until the user actually approves it', async t => {
  const projectRoot = await temp(t);
  const pending = await requestComputerApproval({projectRoot, taskId: 'job-a', action: '点击删除', why: '清理旧文件'});
  assert.equal(pending.status, 'pending');

  await assert.rejects(
    consumeComputerApproval({projectRoot, id: pending.id, taskId: 'job-a'}),
    error => error.code === 'COMPUTER_CONFIRMATION_REQUIRED');

  // Ordinary conversation never approves.
  await approveComputerGuidance({projectRoot, taskId: 'job-a', content: '先看看页面再决定'});
  assert.equal((await computerApprovalStatus({projectRoot, id: pending.id})).status, 'pending');

  await approveComputerGuidance({projectRoot, taskId: 'job-a', content: '确认，可以执行'});
  assert.equal((await computerApprovalStatus({projectRoot, id: pending.id})).status, 'approved');

  const consumed = await consumeComputerApproval({projectRoot, id: pending.id, taskId: 'job-a'});
  assert.equal(consumed.status, 'consumed');
  // Single use: a retry must ask again.
  await assert.rejects(
    consumeComputerApproval({projectRoot, id: pending.id, taskId: 'job-a'}),
    error => error.code === 'COMPUTER_CONFIRMATION_REQUIRED');
});

test('approvals do not leak across branches or past expiry', async t => {
  const projectRoot = await temp(t);
  const pending = await requestComputerApproval({projectRoot, taskId: 'job-a', action: '提交订单'});
  await approveComputerGuidance({projectRoot, taskId: 'job-a', content: '同意'});
  await assert.rejects(
    consumeComputerApproval({projectRoot, id: pending.id, taskId: 'job-b'}),
    error => error.code === 'COMPUTER_CONFIRMATION_FOREIGN');

  const other = await requestComputerApproval({projectRoot, taskId: 'job-a', action: '支付'});
  const file = path.join(projectRoot, '.task-tree-runs', 'computer-approvals.json');
  const records = JSON.parse(await import('node:fs/promises').then(fs => fs.readFile(file, 'utf8')));
  records.find(record => record.id === other.id).expiresAt = Date.now() - 1;
  await writeFile(file, JSON.stringify(records));
  await assert.rejects(
    consumeComputerApproval({projectRoot, id: other.id, taskId: 'job-a'}),
    error => error.code === 'COMPUTER_CONFIRMATION_UNKNOWN' || error.code === 'COMPUTER_CONFIRMATION_REQUIRED');
});

test('a request without a concrete action is refused', async t => {
  const projectRoot = await temp(t);
  await assert.rejects(requestComputerApproval({projectRoot, taskId: 'job-a', action: '   '}),
    error => error.code === 'COMPUTER_APPROVAL_INVALID');
});
