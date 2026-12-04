import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseFlowMarkdown } from "./flow-script.js";
import { loadTreeRegistry, resolveTreeFile } from "./tree-registry.js";
import { ACTIVE_METHOD_TREE_MAX_BYTES, compactViolationSummary, inspectTreeFile, inspectTreeMarkdown, isTreeMarkdownPath } from "./tree-quality.js";
import {resolveExecutionTree} from './execution-tree-context.js';

const EXCLUDED_PREFIXES = [".git/", ".task-tree-maintenance/", ".task-tree-runs/", ".task-tree-diagnostics/", "versions/", "scripts/versions/", "scripts/maintenance/"];

function normalized(value) {
  return String(value || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

async function managedTreePaths(projectRoot, registry, activeTreePath) {
  const files = new Set([activeTreePath, ...registry.trees.map(tree => normalized(tree.path))]);
  const queue = [...files];
  for (const file of queue) {
    if (!isTreeMarkdownPath(file)) continue;
    const fullPath = path.resolve(projectRoot, file);
    if (!existsSync(fullPath)) continue;
    const parsed = parseFlowMarkdown(await readFile(fullPath, 'utf8'));
    for (const node of parsed.nodes) {
      const subtree = normalized(node.subtreeFile);
      if (!isTreeMarkdownPath(subtree) || files.has(subtree)) continue;
      files.add(subtree);
      queue.push(subtree);
    }
  }
  return files;
}

function ownsTreePath(file, managed) {
  return managed.has(file) || (file.startsWith('subtrees/') && isTreeMarkdownPath(file));
}

function isSubstantiveFile(file, managedTrees) {
  const rel = normalized(file);
  if (!rel || EXCLUDED_PREFIXES.some((prefix) => rel.startsWith(prefix))) return false;
  // Tree changes have their own quality/receipt checks. IDE bookkeeping is not
  // implementation work; neither should send a content-only turn into a code/flow loop.
  if (ownsTreePath(rel, managedTrees) || /^\.task-tree-[^/]+$/.test(rel)) return false;
  if (/\.(log|tmp)$/i.test(rel) || rel === ".task-tree-port" || rel === ".task-tree-ports") return false;
  if (/^scripts\/steps\/[^/]+\/(latest|runs)\//.test(rel) || rel === "skill-routing-log.md") return false;
  return true;
}

function currentResultFromMarkdown(markdown, nodeId) {
  const escaped = String(nodeId || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const section = markdown.match(new RegExp(`^##\\s+${escaped}\\s+-.*?(?=^##\\s+|^# GraphState)`, "ms"))?.[0] || "";
  return section.match(/^-\s+CurrentResult:\s*(.*)$/m)?.[1]?.trim() || "";
}

export function maskAdvisoryNextPlan(markdown) {
  return String(markdown || "").replace(
    /^-\s+NextPlan:\s*.*(?:\r?\n(?!-\s+(?:Current|Next|NextPlan|Chain|ChainAutoAdvance|ChainForceNext|ChainRunStatus):|#).*)*/m,
    "- NextPlan: [用户备忘；可能过期；禁止执行。唯一执行依据是 GraphState.Next 指向节点的 NextIdea。]"
  );
}

export async function auditTurnMaintenance({ projectRoot, startedAtMs = 0, changedFiles = [], activeTreeId = "", qualityMode = process.env.TASK_TREE_QUALITY_MODE || 'strict', executionNodeId = "", executionTreeFile = process.env.TASK_TREE_CONTEXT_TREE_FILE || '' }) {
  const registryFile = path.join(projectRoot, "task-trees.json");
  const registry = await loadTreeRegistry({ projectRoot, registryFile, create: false });
  const tree = await resolveExecutionTree({projectRoot,activeTreeId,executionTreeFile,executionNodeId:executionTreeFile?executionNodeId:''});
  if (!tree) throw new Error("active method tree not found");
  const treeFile = resolveTreeFile(projectRoot, tree);
  const treeRel = normalized(path.relative(projectRoot, treeFile));
  const changed = [...new Set(changedFiles.map(normalized).filter(Boolean))];
  const managedTrees = await managedTreePaths(projectRoot, registry, treeRel);
  const substantive = changed.filter(file => isSubstantiveFile(file, managedTrees)).filter((file) => file !== treeRel && file !== "task-trees.json");
  const issues = [];
  const warnings = [];
  const markdown = existsSync(treeFile) ? await readFile(treeFile, "utf8") : "";
  const parsed = parseFlowMarkdown(markdown);
  const focusId = parsed.graphState.next || parsed.graphState.current || "";
  const activeQuality = inspectTreeMarkdown(markdown, { file: treeRel, maxBytes: ACTIVE_METHOD_TREE_MAX_BYTES });
  const changedTreeFiles = changed.filter(file => ownsTreePath(file, managedTrees));
  const qualityReports = [];
  for (const file of changedTreeFiles) {
    const report = file === treeRel ? activeQuality : await inspectTreeFile(projectRoot, file);
    if (report) qualityReports.push(report);
  }

  const changedViolations = qualityReports.flatMap((report) => report.violations || []);
  const changedLongLines = qualityReports.flatMap((report) =>
    (report.longLines || []).map((item) => ({ ...item, file: report.file }))
  );
  if (changedViolations.length) {
    (qualityMode === 'advisory' ? warnings : issues).push({
      code: "TREE_FIELDS_OVER_BUDGET",
      message: `本轮写入的树有 ${changedViolations.length} 项质量违规：${compactViolationSummary(qualityReports)}。请精炼为简明中文；历史移到 versions/，代码、原始样例和复杂英文术语移到证据文件。`
    });
  }
  if (changedLongLines.length) {
    const shown = changedLongLines.slice(0, 8).map((item) => `${item.file}:${item.line}(${item.chars})`).join("、");
    (qualityMode === 'advisory' ? warnings : issues).push({
      code: "TREE_LONG_LINES_AFTER_WRITE",
      message: `本轮写入的树仍有 ${changedLongLines.length} 行超过 240 字符：${shown}。请拆成短 bullet 或移出原始证据。`
    });
  }
  if (!changedTreeFiles.length && activeQuality.violations.length) {
    warnings.push({
      code: "ACTIVE_TREE_FIELDS_OVER_BUDGET",
      message: `活动树已有 ${activeQuality.violations.length} 项质量违规；下次写树时必须一并精炼或中文化：${compactViolationSummary([activeQuality])}`
    });
  }

  // File activity is not a change in problem understanding. Audit actual tree
  // writes, but never make implementation work manufacture a tree mutation.
  if (changed.includes(treeRel) && focusId && !currentResultFromMarkdown(markdown, focusId)) {
    warnings.push({ code: "FOCUS_RESULT_EMPTY", message: `焦点节点 ${focusId} 的 CurrentResult 仍为空；若本轮处理其它节点，请确认更新了实际负责的节点` });
  }

  const bytes = Buffer.byteLength(markdown, "utf8");
  const longLines = markdown.split(/\r?\n/).filter((line) => line.length > 240).length;
  if (bytes > 12 * 1024) warnings.push({ code: "ACTIVE_TREE_LARGE", message: `active method tree 为 ${bytes} bytes，超过 12 KiB 建议值` });
  if (longLines) warnings.push({ code: "LONG_LINES", message: `active method tree 有 ${longLines} 行超过 240 字符` });

  return {
    ok: issues.length === 0,
    checkedAt: new Date().toISOString(),
    startedAtMs,
    activeTree: tree,
    changedFiles: changed,
    substantiveFiles: substantive,
    focusId,
    tree: {
      path: treeRel,
      bytes,
      nodes: parsed.nodes.length,
      longLines,
      overBudgetFields: activeQuality.budgetViolations,
      styleViolations: activeQuality.styleViolations
    },
    treeQuality: {
      active: activeQuality,
      changed: qualityReports
    },
    issues,
    warnings
  };
}
