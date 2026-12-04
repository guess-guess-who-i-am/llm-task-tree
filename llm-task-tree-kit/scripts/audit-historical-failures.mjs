// Aggregates every recorded failure across all projects so each historical
// defect can be traced to current code instead of guessed from one report.
import {createReadStream} from 'node:fs';
import {readdir,stat,readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import path from 'node:path';

const root = process.argv[2] || '/Users/pku1727/Desktop/ide';
const tally = new Map();
const bump = (key, at, sample) => {
  const row = tally.get(key) || {key, count: 0, first: at, last: at, samples: []};
  row.count++;
  if (at && at < row.first) row.first = at;
  if (at && at > row.last) row.last = at;
  if (sample && row.samples.length < 2 && !row.samples.includes(sample)) row.samples.push(sample);
  tally.set(key, row);
};
const note = (code, cause, at, message, source) => {
  if (!code) return;
  bump(`${code}${cause ? ' / ' + cause : ''}`, at, `${source}: ${String(message || '').slice(0, 160)}`);
};

const projects = (await readdir(root, {withFileTypes: true})).filter(d => d.isDirectory()).map(d => path.join(root, d.name));
for (const project of projects) {
  const dir = path.join(project, '.task-tree-diagnostics');
  let files = [];
  try { files = (await readdir(dir)).filter(f => f.endsWith('.jsonl')); } catch { continue; }
  for (const file of files) {
    const stream = createReadStream(path.join(dir, file), {encoding: 'utf8'});
    for await (const line of createInterface({input: stream, crlfDelay: Infinity})) {
      if (!line.includes('"ok":false') && !line.includes('"failed":true') && !line.includes('errorCode') && !line.includes('failure')) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      const at = row.at || row.startedAt || '';
      const source = path.basename(file).slice(0, 18);
      if (row.errorCode) note(row.errorCode, row.causeCode, at, row.message || row.error, source);
      if (row.failure?.code) note(row.failure.code, row.failure.causeCode, at, row.failure.message, source);
      if (row.error?.code) note(row.error.code, row.error.causeCode, at, row.error.message, source);
      if (row.event === 'turn/failed' || row.event === 'tool/completed' && row.ok === false) {
        const code = row.failureCategory ? `${row.failureCategory}:${row.errorCode || row.code || ''}` : '';
        if (code && !row.errorCode) note(code, row.causeCode, at, row.message, source);
      }
      if (row.event === 'hook/failed') note('hook:' + (row.causeCode || row.code || 'failed'), '', at, row.message, source);
    }
  }
}

const rows = [...tally.values()].sort((a, b) => b.count - a.count);
console.log(`distinct=${rows.length}`);
for (const row of rows.slice(0, 45)) {
  console.log(`${String(row.count).padStart(5)}  ${row.last?.slice(0, 16)}  ${row.key}`);
  for (const sample of row.samples) console.log(`         ${sample}`);
}
