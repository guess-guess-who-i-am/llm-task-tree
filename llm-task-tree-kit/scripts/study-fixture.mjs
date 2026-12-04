import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Recorded study fixtures are large untracked JSON files. A project keeps them
// under `<root>/docs/agent-context-research/`; the Kit ships without them and
// relies on the enclosing project's copy when it is installed inside one.
//
// A test that only looked at `<root>/docs/...` therefore failed on a missing
// file that is present one directory up, which reads as a broken harness
// rather than "this checkout has no recorded study". Resolve both layouts and
// say plainly when neither exists.
export function studyFixture(root, name) {
  const candidates = [
    path.join(root, 'docs/agent-context-research', name),
    path.resolve(root, '..', 'docs/agent-context-research', name)
  ];
  return candidates.find(file => existsSync(file)) || '';
}

// A study row points at the workspace it ran in. That directory is throwaway
// state and is routinely cleaned up, but the row also records every file write
// and every seed file, so the delivered state can be rebuilt exactly. Rebuilding
// keeps the real regression check meaningful instead of skipping it, and it
// never invents content: only what the row itself recorded is written.
//
// Returns the row's own workspace when it still exists, otherwise a rebuild in
// a temporary directory, or null when the record carries no artifacts at all.
export async function materializeRowWorkspace(study, row, { directory } = {}) {
  if (row?.workspace && existsSync(row.workspace)) return row.workspace;
  const seed = study?.seeds?.[row?.taskId];
  const files = { ...(seed?.files || {}) };
  const root = row?.workspace || '';
  for (const write of row?.writes || []) {
    const content = write?.args?.content;
    if (typeof content !== 'string' || typeof write.path !== 'string') continue;
    // Tree edits were recorded with project-relative paths; everything else was
    // recorded absolute, inside the workspace that no longer exists.
    const name = path.isAbsolute(write.path)
      ? path.relative(root, write.path).replace(/\\/g, '/')
      : write.path.replace(/\\/g, '/');
    if (!name || name.startsWith('..')) continue;
    files[name] = content;
  }
  const names = Object.keys(files);
  if (!names.length) return null;
  const target = directory || await mkdtemp(path.join(os.tmpdir(), 'study-workspace-'));
  for (const name of names) {
    const file = path.join(target, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, files[name]);
  }
  return target;
}
