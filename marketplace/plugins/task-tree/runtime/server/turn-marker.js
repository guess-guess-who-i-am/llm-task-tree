import { gzipSync, gunzipSync } from 'node:zlib';
import { readdir, unlink } from 'node:fs/promises';
import path from 'node:path';

export function compactTurnMarker(marker) {
  const { baseline = {}, ...fields } = marker;
  return {
    ...fields,
    baselineGzip: gzipSync(Buffer.from(JSON.stringify(baseline))).toString('base64')
  };
}

export function expandTurnMarker(marker) {
  // An already-running turn can finish after the runtime is updated.
  if (marker?.baseline && !marker.baselineGzip) return marker;
  const { baselineGzip, ...fields } = marker || {};
  if (typeof baselineGzip !== 'string') throw new Error('任务回合快照缺少压缩基线');
  const baseline = JSON.parse(gunzipSync(Buffer.from(baselineGzip, 'base64')).toString('utf8'));
  return { ...fields, baseline };
}

export async function prunePriorTurnMarkers(dir, sessionPrefix, currentName) {
  const entries = await readdir(dir, { withFileTypes: true });
  const stale = entries.filter(entry => entry.isFile()
    && entry.name !== currentName
    && entry.name.startsWith(sessionPrefix)
    && entry.name.endsWith('.json'));
  await Promise.all(stale.map(entry => unlink(path.join(dir, entry.name))));
  return stale.length;
}
