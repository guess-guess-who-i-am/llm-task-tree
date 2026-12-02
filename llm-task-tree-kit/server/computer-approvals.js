import {mkdir,open,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';

// Destructive GUI work (delete, pay, submit) is approved by the user in chat,
// not by the model. Requests live outside the model so a retry, restart or a
// second worker cannot silently reuse an approval meant for one action.
export const COMPUTER_APPROVAL_TTL_MS = 15 * 60 * 1000;
export const COMPUTER_APPROVAL_FILE = 'computer-approvals.json';
const APPROVAL_WORDS = /确认|同意|批准|可以执行|执行吧|approve|approved|go ahead/i;
const LOCK_RETRY_MS = 50;
const LOCK_ATTEMPTS = 40;

function approvalFile(projectRoot) {
  return path.join(projectRoot, '.task-tree-runs', COMPUTER_APPROVAL_FILE);
}

async function withFileLock(file, work) {
  const lock = `${file}.lock`;
  await mkdir(path.dirname(file), {recursive: true});
  let handle = null;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS && !handle; attempt += 1) {
    try {
      handle = await open(lock, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
  if (!handle) throw Object.assign(new Error('电脑操作确认记录正被其他分支写入，请稍后重试'), {code: 'COMPUTER_APPROVAL_BUSY'});
  try {
    return await work();
  } finally {
    await handle.close().catch(() => {});
    await rm(lock, {force: true}).catch(() => {});
  }
}

async function readRecords(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function writeRecords(file, records) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
  await rename(temporary, file);
}

function expire(record, now = Date.now()) {
  if (record.status === 'pending' || record.status === 'approved') {
    if (Number(record.expiresAt) <= now) return {...record, status: 'expired'};
  }
  return record;
}

function prune(records, now = Date.now()) {
  const kept = records.map(record => expire(record, now)).filter(record => record.status !== 'expired'
    || now - Number(record.createdAt || 0) < COMPUTER_APPROVAL_TTL_MS);
  return kept.slice(-200);
}

export async function requestComputerApproval({projectRoot, taskId, action, why}) {
  const text = String(action || '').trim();
  if (!text) throw Object.assign(new Error('确认请求需要说明具体动作'), {code: 'COMPUTER_APPROVAL_INVALID'});
  const file = approvalFile(projectRoot);
  return withFileLock(file, async () => {
    const now = Date.now();
    const records = prune(await readRecords(file), now);
    const record = {
      id: randomUUID(),
      taskId: String(taskId || ''),
      action: text,
      why: String(why || '').trim(),
      status: 'pending',
      createdAt: now,
      expiresAt: now + COMPUTER_APPROVAL_TTL_MS
    };
    records.push(record);
    await writeRecords(file, records);
    return record;
  });
}

// Called by the host when the user sends guidance to a branch. Only an explicit
// approval word in the user's own message approves; ordinary chat never does.
export async function approveComputerGuidance({projectRoot, taskId, content}) {
  const text = String(content || '').trim();
  if (!text || !APPROVAL_WORDS.test(text)) return [];
  const file = approvalFile(projectRoot);
  return withFileLock(file, async () => {
    const now = Date.now();
    const records = prune(await readRecords(file), now);
    const approved = [];
    for (const record of records) {
      if (record.taskId !== String(taskId || '') || record.status !== 'pending') continue;
      approved.push(record.id);
      record.status = 'approved';
      record.approvedAt = now;
      record.approvedBy = 'user';
      record.approvalText = text.slice(0, 200);
    }
    if (approved.length) await writeRecords(file, records);
    return approved;
  });
}

export async function computerApprovalStatus({projectRoot, id}) {
  const records = prune(await readRecords(approvalFile(projectRoot)));
  return records.find(record => record.id === String(id || '')) || null;
}

export async function consumeComputerApproval({projectRoot, id, taskId}) {
  const approvalId = String(id || '').trim();
  if (!approvalId) {
    throw Object.assign(new Error('破坏性 GUI 动作需要用户确认：先调用 computer_confirm(action="request") 登记动作，然后继续做其他不依赖它的工作，不要停住；用户回复确认后带 confirmationId 重试。'),
      {code: 'COMPUTER_CONFIRMATION_REQUIRED'});
  }
  const file = approvalFile(projectRoot);
  return withFileLock(file, async () => {
    const now = Date.now();
    const records = prune(await readRecords(file), now);
    const record = records.find(item => item.id === approvalId);
    if (!record) throw Object.assign(new Error('确认记录不存在或已过期，请重新请求用户确认'), {code: 'COMPUTER_CONFIRMATION_UNKNOWN'});
    if (record.taskId && record.taskId !== String(taskId || '')) {
      throw Object.assign(new Error('该确认属于其他分支，不能跨分支使用'), {code: 'COMPUTER_CONFIRMATION_FOREIGN'});
    }
    if (record.status !== 'approved') {
      throw Object.assign(new Error(record.status === 'pending'
        ? '用户尚未确认这次破坏性 GUI 动作；先继续其他独立工作，不要空等。用户回复确认后再重试同一个 confirmationId'
        : '该确认已使用或已过期，请重新请求用户确认，期间继续其他独立工作'), {code: 'COMPUTER_CONFIRMATION_REQUIRED'});
    }
    record.status = 'consumed';
    record.consumedAt = now;
    await writeRecords(file, records);
    return record;
  });
}
