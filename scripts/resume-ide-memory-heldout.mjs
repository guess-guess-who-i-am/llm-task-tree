// Separate recovery record: never rewrite frozen evidence or rerun successes.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isHeldoutTransportFailure } from './analyze-ide-memory-heldout.mjs';
import { runHeldout } from './experiment-ide-memory-heldout.mjs';
const hash = value => createHash('sha256').update(value).digest('hex');
export function prepareHeldoutRecovery(sourceText, sourcePath) {
  const source = JSON.parse(sourceText);
  if (source.schema !== 'ide-memory-heldout/v1' || source.rows.some(r => r.status === 'running') || !source.plannedJobs?.length) throw Error('Recovery requires an ended heldout snapshot and declared plan');
  const copy = structuredClone(source), reclassified = [];
  for (const row of copy.rows) if (isHeldoutTransportFailure(row)) {
    reclassified.push({ taskId: row.taskId, method: row.method, trial: row.trial, priorFailureKind: row.failureKind, sourceRowSha256: hash(JSON.stringify(row)), state: row.state, evidence: row.calls?.at(-1)?.timing?.rounds?.at(-1)?.errorCode || row.error });
    row.failureKind = 'transport';
  }
  copy.recoverySource = { source: path.resolve(sourcePath), sha256: hash(sourceText), version: source.version, reclassified, boundary: 'Only transport labels corrected from receipts. Original output remains untouched. Successful and substantive failed stages are not rerun. Cumulative recovery costs are not fresh randomized latency.' };
  return copy;
}
if (process.argv[1] === import.meta.filename) {
  if (!process.argv.includes('--run')) throw Error('Explicit --run required');
  if (!process.argv.includes('--network-ready')) {
    const { localNetworkEnvironment } = await import('../server/network-environment.js');
    const child = spawn(process.execPath, [import.meta.filename, ...process.argv.slice(2), '--network-ready'], { env: await localNetworkEnvironment(), stdio: 'inherit' });
    process.exitCode = await new Promise(resolve => child.once('close', resolve));
  } else {
    const file = process.argv.slice(2).find(a => !a.startsWith('--')), outArg = process.argv.find(a => a.startsWith('--out='))?.slice(6);
    if (!file || !outArg || path.resolve(file) === path.resolve(outArg)) throw Error('Separate source snapshot and --out required');
    const sourceText = await readFile(file, 'utf8'), prepared = prepareHeldoutRecovery(sourceText, file), out = path.resolve(outArg);
    await mkdir(path.dirname(out), { recursive: true });
    try { await writeFile(out, JSON.stringify(prepared, null, 2) + '\n', { flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; const saved = JSON.parse(await readFile(out, 'utf8')); if (saved.recoverySource?.sha256 !== prepared.recoverySource.sha256) throw Error('Different recovery source refused'); }
    const source = JSON.parse(await readFile(out, 'utf8')), jobs = source.plannedJobs;
    await runHeldout({ root: process.cwd(), out, concurrency: Number(process.argv.find(a => a.startsWith('--concurrency='))?.slice(14) || 3), rep: jobs[0].trial,
      only: [...new Set(jobs.map(j => j.method))], taskIds: [...new Set(jobs.map(j => j.taskId))] });
  }
}
