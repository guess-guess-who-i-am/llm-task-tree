import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
    const config = JSON.parse(readFileSync(configFile, "utf8").replace(/^\uFEFF/, ""));
    if (config.sharedKitDir) {
      const sharedKit = path.resolve(path.dirname(configFile), String(config.sharedKitDir));
      return import(pathToFileURL(path.join(sharedKit, "server", name)).href);
    }
  }
  const kitPathFile = path.join(root, "llm-task-tree", "setup-task-tree.kitpath");
  if (existsSync(kitPathFile)) candidates.push(path.join(readFileSync(kitPathFile, "utf8").trim(), "server", name));
  const target = candidates.find((candidate) => existsSync(candidate));
  if (!target) throw new Error(`task-tree runtime module not found: ${name}`);
  return import(pathToFileURL(target).href);
}

const input = await readStdinJson();
const root = locateRoot(input.cwd || process.cwd());
const observer = input.execution_mode === 'supervision';
const [{ treeChangeIndex }, { buildTaskTreeCheckpointContext }, { createExecutionScopeStore }, { compactTurnMarker, prunePriorTurnMarkers }] = await Promise.all([
  loadRuntimeModule(root, "turn-tracker.js"),
  loadRuntimeModule(root, "turn-context.js"),
  loadRuntimeModule(root, "execution-scope.js"),
  loadRuntimeModule(root, "turn-marker.js")
]);
const dir = path.join(root, ".task-tree-maintenance", "turns");
const markerName = `${safe(input.session_id)}-${safe(input.turn_id)}.json`;
// Supervision's Stop hook does not audit business artifacts. Scanning workers'
// changing files here creates an expensive baseline with no consumer. Keep the
// real tree context below and run all global/custom hooks normally.
// Business turns baseline only the assigned tree and linked descendants.
let baseline;
if (!observer) {
  await mkdir(dir, { recursive: true });
  await prunePriorTurnMarkers(dir, `${safe(input.session_id)}-`, markerName);

}
const {resolveExecutionTree}=await loadRuntimeModule(root,'execution-tree-context.js');
const activeTree=await resolveExecutionTree({projectRoot:root,
  executionTreeFile:input.execution_tree_file||'',executionNodeId:input.execution_node_id||''});
const activeTreePath = activeTree.path || "task-tree.md";
if (!observer) baseline = await treeChangeIndex(root, { activeTreePath });
let activeTreeMarkdown = "";
try { activeTreeMarkdown = await readFile(path.join(root, activeTreePath), "utf8"); } catch { activeTreeMarkdown = ""; }
const marker = {
  schema: "task-tree-turn/v1",
  sessionId: input.session_id || "",
  turnId: input.turn_id || "",
  cwd: input.cwd || process.cwd(),
  startedAt: new Date().toISOString(),
  startedAtMs: Date.now(),
  baseline,
  activeTreePath,
  activeTreeId: activeTree.id,
  executionMode: input.execution_mode || '',
  activeTreeMarkdown
};
if (!observer) await writeFile(path.join(dir, markerName), `${JSON.stringify(compactTurnMarker(marker), null, 2)}\n`, "utf8");
const scopeId = String(process.env.TASK_TREE_EXECUTION_SCOPE || "").trim();
const executionScope = scopeId ? await createExecutionScopeStore({ projectRoot: root }).get(scopeId) : null;
const nodes = activeTreeMarkdown
  ? (await loadRuntimeModule(root, "tree-quality.js")).parseTreeNodeFields(activeTreeMarkdown)
  : [];
const assignedNodes = (executionScope?.targetNodeIds || []).map((nodeId) => {
  const node = nodes.find((item) => item.id === nodeId);
  return node ? { id: node.id, title: node.title, fields: node.fields } : { id: nodeId, title: "", fields: {} };
});
const additionalContext = buildTaskTreeCheckpointContext({ activeTree, markdown: activeTreeMarkdown, executionScope, assignedNodes });
process.stdout.write(additionalContext ? JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "UserPromptSubmit",
    additionalContext
  }
}) : "{}");
