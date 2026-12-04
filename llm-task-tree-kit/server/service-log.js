import { mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

async function trimToTail(file, maxBytes) {
  const info = await stat(file).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!info || info.size <= maxBytes) return;
  const handle = await open(file, 'r');
  const tail = Buffer.alloc(maxBytes);
  try { await handle.read(tail, 0, maxBytes, info.size - maxBytes); }
  finally { await handle.close(); }
  const temporary = `${file}.${process.pid}.trim`;
  await writeFile(temporary, tail, { mode: info.mode & 0o777 });
  await rename(temporary, file);
}

export async function createBoundedLogSink(file, { maxBytes = 1024 * 1024 } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('maxBytes must be a positive integer');
  await mkdir(path.dirname(file), { recursive: true });
  const previous = `${file}.1`;
  await trimToTail(file, maxBytes);
  await trimToTail(previous, maxBytes);
  let handle = await open(file, 'a');
  let size = (await handle.stat()).size;
  let pending = Promise.resolve();
  let closed = false;

  async function append(value) {
    let data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (data.length > maxBytes) data = data.subarray(data.length - maxBytes);
    if (size + data.length > maxBytes) {
      await handle.sync();
      await handle.close();
      await rm(previous, { force: true });
      await rename(file, previous).catch(error => { if (error.code !== 'ENOENT') throw error; });
      handle = await open(file, 'a');
      size = 0;
    }
    await handle.write(data);
    size += data.length;
  }

  return {
    write(value) {
      if (closed) return pending;
      pending = pending.then(() => append(value)).catch(() => {});
      return pending;
    },
    async close() {
      if (closed) return pending;
      closed = true;
      await pending;
      await handle.close();
    }
  };
}
