// Extracts distinct JavaScript crash signatures from every recorded hook stderr
// and tool error, so each historical defect is found from evidence.
import {createReadStream} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import path from 'node:path';

const root = process.argv[2] || '/Users/pku1727/Desktop/ide';
const patterns = [
  /^TypeError: .+$/m, /^ReferenceError: .+$/m, /^RangeError: .+$/m,
  /^Error: (?:ENOTEMPTY|ENOENT|EACCES|EPERM|EEXIST|ENOTDIR|EMFILE|ENFILE)[^\n]*$/m,
  /^SyntaxError: .+$/m, /^AssertionError[^\n]*$/m,
  /Cannot read propert[^\n]*/m, /is not a function[^\n]*/m
];
const tally = new Map();
const bump = (text, at, project, source) => {
  const key = text.replace(/\/Users\/[^\s)'"]+/g, '<path>').replace(/\b\d{3,}\b/g, 'N').slice(0, 220);
  const row = tally.get(key) || {key, count: 0, first: at, last: at, where: new Set()};
  row.count++;
  if (at && at < row.first) row.first = at;
  if (at && at > row.last) row.last = at;
  row.where.add(`${project}:${source}`);
  tally.set(key, row);
};

for (const project of (await readdir(root, {withFileTypes: true})).filter(d => d.isDirectory()).map(d => d.name)) {
  const dir = path.join(root, project, '.task-tree-diagnostics');
  let files = [];
  try { files = (await readdir(dir)).filter(f => f.endsWith('.jsonl')); } catch { continue; }
  for (const file of files) {
    for await (const line of createInterface({input: createReadStream(path.join(dir, file), {encoding: 'utf8'}), crlfDelay: Infinity})) {
      if (line.length < 40) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      const text = [row.stderr, row.message, row.error, row.failure?.message, row.result?.stderr]
        .filter(value => typeof value === 'string' && value).join('\n');
      if (!text) continue;
      const at = row.at || row.startedAt || '';
      for (const pattern of patterns) {
        const match = text.match(pattern);
        if (match) bump(match[0], at, project, path.basename(file).slice(0, 16));
      }
    }
  }
}

const rows = [...tally.values()].sort((a, b) => b.count - a.count);
console.log(`distinct=${rows.length}`);
for (const row of rows.slice(0, 30)) {
  console.log(`${String(row.count).padStart(4)}  ${row.last?.slice(0, 16)}  ${row.key}`);
  console.log(`      ${[...row.where].slice(0, 2).join('  ')}`);
}
