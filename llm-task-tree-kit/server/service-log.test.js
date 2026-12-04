import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBoundedLogSink } from './service-log.js';

test('service logs retain only the bounded current and previous tails', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bounded-service-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'service.log');
  await writeFile(file, 'x'.repeat(5000));
  const log = await createBoundedLogSink(file, { maxBytes: 1024 });
  assert.equal((await stat(file)).size, 1024, 'old active log is trimmed at startup');
  await Promise.all(Array.from({ length: 20 }, (_, index) => log.write(`entry-${index}\n` + 'y'.repeat(300))));
  await log.close();
  assert.ok((await stat(file)).size <= 1024);
  assert.ok((await stat(`${file}.1`)).size <= 1024);
  assert.ok((await readFile(file, 'utf8')).includes('entry-19'));
  assert.ok((await readFile(`${file}.1`, 'utf8')).length <= 1024);
});
