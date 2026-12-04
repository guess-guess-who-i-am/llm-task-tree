import {createHash} from "node:crypto";
import {readLinkedTreeFiles} from "./tree-node-location.js";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

const SKIP_DIR_NAMES = new Set([".git", ".task-tree-maintenance", ".task-tree-runs", "node_modules", "versions", ".next", "dist", "build"]);

function looksLikeProjectRoot(dir) {
  return existsSync(path.join(dir, "task-trees.json"))
    || existsSync(path.join(dir, "task-tree.md"))
    || (existsSync(path.join(dir, "AGENTS.md")) && existsSync(path.join(dir, "server.js")));
}

export function locateProjectRoot({ cwd, fallbackDir = "" } = {}) {
  if (cwd && !existsSync(path.resolve(cwd))) return path.resolve(cwd);
  // An explicit candidate/worktree is the consumer's authority. The inherited
  // owner root supplies defaults only; it must not redirect candidate checks.
  const starts = [cwd, process.env.TASK_TREE_PROJECT_ROOT, process.cwd(), fallbackDir].filter(Boolean);
  for (const start of starts) {
    let current = path.resolve(start);
    while (true) {
      if (looksLikeProjectRoot(current)) return current;
      // A Git worktree/repository is an ownership boundary even before it has
      // a task tree. Missing candidate state must not expose its owner's tree.
      if (existsSync(path.join(current, '.git'))) return current;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return path.resolve(cwd || fallbackDir || process.cwd());
}

function skipDirectory(relative, name) {
  if (SKIP_DIR_NAMES.has(name)) return true;
  const rel = relative.replace(/\\/g, "/");
  // Host-owned sibling worktrees are separate tasks, not this workspace's
  // business artifacts. Keep user backup folders and a worker's own root visible.
  if (rel === '备用/IDE分支') return true;
  return rel === "scripts/versions" || rel.startsWith("scripts/versions/") || rel.endsWith("/node_modules");
}

export async function snapshotWorkspace(root, { maxFiles = 50000 } = {}) {
  const files = {};
  let count = 0;

  async function walk(dir, relativeDir = "") {
    if (count >= maxFiles) return;
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (count >= maxFiles) break;
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!skipDirectory(relative, entry.name)) await walk(path.join(dir, entry.name), relative);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const info = await stat(path.join(dir, entry.name));
        files[relative.replace(/\\/g, "/")] = { mtimeMs: Math.round(info.mtimeMs), size: info.size };
        count += 1;
      } catch {
        // File disappeared while scanning.
      }
    }
  }

  await walk(root);
  return { files, truncated: count >= maxFiles, count };
}

// A turn boundary only needs "which paths differ". Walking and stat-ing tens of
// thousands of files on every turn start and Stop costs more than the audit it
// feeds, and on a large workspace it outlived the hook timeout. Git already
// maintains that answer; read it, and keep the directory walk as the fallback
// for a workspace without a repository.
const STATUS_EXCLUDES = [
  ':(top,exclude)备用/IDE分支',
  ':(top,exclude).task-tree-runs',
  ':(top,exclude).task-tree-maintenance',
  ':(top,exclude,glob)**/node_modules/**'
];
export async function workspaceChangeIndex(root, { signal, maxFiles = 50000 } = {}) {
  try {
    const output = await new Promise((resolve, reject) => {
      execFile('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--no-renames', '--', '.', ...STATUS_EXCLUDES],
        { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, signal }, (error, stdout) => {
          if (error) { error.exitCode = error.code; reject(error); return; }
          resolve(stdout);
        });
    });
    const files = {};
    for (const entry of output.toString('utf8').split('\0')) {
      if (!entry) continue;
      const file = entry.slice(3).replace(/\\/g, '/');
      if (file) files[file] = { sig: entry.slice(0, 2) };
    }
    return { mode: 'git', files, count: Object.keys(files).length, truncated: false };
  } catch (error) {
    if (signal?.aborted) throw error;
    const files = await snapshotWorkspace(root, { maxFiles });
    return { ...files, mode: 'scan' };
  }
}

// Lifecycle maintenance observes the assigned problem tree, not business
// artifacts. Never launch Git or walk asset directories on this critical path.
// Content hashes also distinguish repeated writes to an already dirty tree.
export async function treeChangeIndex(root, { activeTreePath = 'task-tree.md' } = {}) {
  const entries = await readLinkedTreeFiles({ projectRoot: root, treeFile: activeTreePath });
  const files = Object.fromEntries(entries.map(({path: file, markdown}) => [file, {
    sig: createHash('sha256').update(markdown).digest('hex'),
    size: Buffer.byteLength(markdown)
  }]));
  return { mode: 'tree-content', files, count: entries.length, truncated: false };
}

export function diffWorkspaceSnapshots(before = {}, after = {}) {
  const changed = new Set();
  const beforeFiles = before.files || before;
  const afterFiles = after.files || after;
  // A snapshot may come from an older process (mtime/size) or a Git-backed one
  // (status signature). Compare only real objects: a marker written by another
  // version must not turn an advisory diff into a crashed Stop Hook.
  const record = value => (value && typeof value === 'object' ? value : null);
  const same = (previous, current) => {
    const before = record(previous), now = record(current);
    if (!before || !now) return false;
    if (before.sig !== undefined || now.sig !== undefined) {
      if (before.sig === undefined || now.sig === undefined) return false;
      return before.sig === now.sig;
    }
    return before.mtimeMs === now.mtimeMs && before.size === now.size;
  };
  for (const [file, current] of Object.entries(afterFiles)) {
    if (!same(beforeFiles[file], current)) changed.add(file);
  }
  for (const file of Object.keys(beforeFiles)) {
    if (!afterFiles[file]) changed.add(file);
  }
  return [...changed].sort();
}
