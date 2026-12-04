import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compactTurnMarker, expandTurnMarker, prunePriorTurnMarkers } from './turn-marker.js';

test('turn markers compress the workspace baseline and restore it exactly', () => {
  const baseline = { count: 4000, files: Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [
    `skills/repository-${i}/SKILL.md`, { mtimeMs: 1793380900000 + i, size: 16384 }
  ])) };
  const marker = { schema: 'task-tree-turn/v1', sessionId: 'session-1', baseline, activeTreeMarkdown: 'current tree' };
  const compact = compactTurnMarker(marker);
  assert.equal(Object.hasOwn(compact, 'baseline'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(marker)) / 8);
  assert.deepEqual(expandTurnMarker(compact), marker);
});

test('a new turn removes only stale markers from the same session', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'turn-marker-retention-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'nested'));
  await Promise.all([
    writeFile(path.join(dir, 'session-a-turn-old.json'), '{}'),
    writeFile(path.join(dir, 'session-a-turn-current.json'), '{}'),
    writeFile(path.join(dir, 'session-b-turn-live.json'), '{}'),
    writeFile(path.join(dir, 'session-a-not-a-marker.txt'), 'keep')
  ]);
  assert.equal(await prunePriorTurnMarkers(dir, 'session-a-', 'session-a-turn-current.json'), 1);
  await assert.rejects(readFile(path.join(dir, 'session-a-turn-old.json')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(dir, 'session-a-turn-current.json'), 'utf8'), '{}');
  assert.equal(await readFile(path.join(dir, 'session-b-turn-live.json'), 'utf8'), '{}');
  assert.equal(await readFile(path.join(dir, 'session-a-not-a-marker.txt'), 'utf8'), 'keep');
});
