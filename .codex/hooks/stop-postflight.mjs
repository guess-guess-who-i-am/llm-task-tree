import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

async function readStdinJson() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  try { return JSON.parse(text || "{}"); } catch { return {}; }
}

function safe(value) {
  return String(value || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 100);
}

function locateRoot(start) {
  let current = path.resolve(start || process.cwd());
  while (true) {
    if (existsSync(path.join(current, "task-trees.json")) || existsSync(path.join(current, "task-tree.md"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(start || process.cwd());
    current = parent;
  }
}

async function loadRuntimeModule(root, name) {
  const hookDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(root, "server", name),
    path.join(root, "llm-task-tree", "server", name),
    path.resolve(hookDir, "../../server", name),
    path.resolve(hookDir, "../../../server", name)
  ];
  const configFile = path.join(root, "llm-task-tree", "task-tree.config.json");
  if (existsSync(configFile)) {
    try {
      const config = JSON.parse(readFileSync(configFile, "utf8").replace(/^\uFEFF/, ""));
      if (config.sharedKitDir) {
        const sharedKit = path.resolve(path.dirname(configFile), String(config.sharedKitDir));
        candidates.push(path.join(sharedKit, "server", name));
      }
    } catch {
      // A malformed project config should not hide a valid local runtime candidate.
    }
  }
  const kitPathFile = path.join(root, "llm-task-tree", "setup-task-tree.kitpath");
  if (existsSync(kitPathFile)) candidates.push(path.join(readFileSync(kitPathFile, "utf8").trim(), "server", name));
  const target = candidates.find((candidate) => existsSync(candidate));
  if (!target) throw new Error(`task-tree runtime module not found: ${name}`);
  return import(pathToFileURL(target).href);
}

function reportMarkdown(status) {
  const issueLines = status.issues.length ? status.issues.map((item) => `- ERROR ${item.code}: ${item.message}`) : ["- 无阻塞问题"];
  const warningLines = status.warnings.length ? status.warnings.map((item) => `- WARN ${item.code}: ${item.message}`) : ["- 无警告"];
  return `# Agent postflight\n\n- checkedAt: ${status.checkedAt}\n- activeTree: ${status.activeTree.id} (${status.tree.path})\n- substantiveFiles: ${status.substantiveFiles.length}\n- ok: ${status.ok}\n\n## Issues\n\n${issueLines.join("\n")}\n\n## Warnings\n\n${warningLines.join("\n")}\n`;
}

const input = await readStdinJson();
// An observer owns coordination messages, not concurrent business artifacts.
// This scope belongs to this shipped project-maintenance hook only; global and
// custom Stop hooks still run through the ordinary runtime hook dispatcher.
if (input.execution_mode === 'supervision') {
  process.stdout.write('{}');
  process.exit(0);
}
const root = locateRoot(input.cwd || process.cwd());
const { auditTurnMaintenance } = await loadRuntimeModule(root, "maintenance.js");
const { diffWorkspaceSnapshots, snapshotWorkspace } = await loadRuntimeModule(root, "turn-tracker.js");
const { expandTurnMarker } = await loadRuntimeModule(root, "turn-marker.js");
const markerFile = path.join(root, ".task-tree-maintenance", "turns", `${safe(input.session_id)}-${safe(input.turn_id)}.json`);
const marker = existsSync(markerFile) ? expandTurnMarker(JSON.parse(await readFile(markerFile, "utf8"))) : { startedAtMs: Date.now() - 60_000 };
const activeTreeId = marker.activeTreeId || '';
const mergeConflictMode = input.execution_mode === 'merge-conflict' || marker.executionMode === 'merge-conflict';
const currentSnapshot = await snapshotWorkspace(root);
const changedFiles = marker.baseline
  ? diffWorkspaceSnapshots(marker.baseline, currentSnapshot)
  : Object.entries(currentSnapshot.files).filter(([, info]) => info.mtimeMs >= Number(marker.startedAtMs || 0) - 1000).map(([file]) => file);
const status = mergeConflictMode
  ? { checkedAt: new Date().toISOString(), activeTree: { id: activeTreeId || 'merge-conflict' }, tree: { path: marker.activeTreePath || '' },
      substantiveFiles: [], issues: [], warnings: [], ok: true, bypassed: true }
  : await auditTurnMaintenance({ projectRoot: root, activeTreeId, startedAtMs: marker.startedAtMs, changedFiles,
    executionNodeId: input.execution_node_id || '', executionTreeFile: input.execution_tree_file || '', completionReview: input.completion_review,
    maintenanceOwner: input.maintenance_owner === 'host' ? 'host' : 'worker' });
const outDir = path.join(root, ".task-tree-maintenance", "latest");
await mkdir(outDir, { recursive: true });
await writeFile(path.join(outDir, "status.json"), `${JSON.stringify(status, null, 2)}\n`, "utf8");
await writeFile(path.join(outDir, "report.zh.md"), reportMarkdown(status), "utf8");

// These codes describe supporting records, not missing user delivery. Keep the
// observations without requiring another model turn. Unknown/structural faults
// still block; global and custom hooks retain their independent decisions.
const routineCodes = new Set(['TREE_FIELDS_OVER_BUDGET', 'TREE_LONG_LINES_AFTER_WRITE',
  'ACTIVE_TREE_FIELDS_OVER_BUDGET', 'TREE_NOT_UPDATED']);
const blockers = status.issues.filter(item => !routineCodes.has(item.code));
if (blockers.length) {
  process.stdout.write(JSON.stringify({ decision: 'block',
    taskTreeMaintenance: { schema: 'task-tree-maintenance/v1', issues: blockers },
    reason: blockers.map(item => `${item.code}: ${item.message}`).join('；') }));
} else {
  await rm(markerFile, { force: true });
  process.stdout.write(JSON.stringify(status.ok ? {} : {
    systemMessage: `辅助维护提示（不阻断交付）：${status.issues.map(item => `${item.code}: ${item.message}`).join('；')}`
  }));
}
